import { chunk, toCents, fromCents } from './util.js';
import { itemErrors } from './xero-client.js';
import { trackingField } from './tracking.js';

const BATCH = 50;

async function allContacts(xero) {
  const out = [];
  for (let page = 1; ; page++) {
    const { Contacts } = await xero.get(`Contacts?page=${page}&summaryOnly=true&includeArchived=false`);
    out.push(...Contacts);
    if (Contacts.length < 100) return out;
  }
}

/** Reuses contacts that already exist by name, so a re-run in the same org does not duplicate them. */
export async function ensureContacts(xero, plan, log) {
  const existing = new Map((await allContacts(xero)).map((c) => [c.Name.toLowerCase(), c.ContactID]));
  const ids = {};
  const missing = [];
  for (const c of plan.contacts) {
    const id = existing.get(c.name.toLowerCase());
    if (id) ids[c.key] = id;
    else missing.push(c);
  }
  for (const group of chunk(missing, BATCH)) {
    const res = await xero.post('Contacts?summarizeErrors=false', {
      Contacts: group.map((c) => ({ Name: c.name, DefaultCurrency: c.currency })),
    });
    res.Contacts.forEach((item, i) => {
      const errs = itemErrors(item);
      if (errs.length) return log.error('contact', group[i].name, errs);
      ids[group[i].key] = item.ContactID;
      log.data.contacts.push({ key: group[i].key, name: group[i].name, ContactID: item.ContactID });
    });
  }
  log.save();
  process.stdout.write(`  contacts: ${plan.contacts.length} ready (${missing.length} new)\n`);
  return ids;
}

function lineAccount(doc, line, accounts) {
  return doc.type === 'ACCREC' ? accounts.sales : accounts.expenses[line.accountSlot % accounts.expenses.length];
}

export async function createInvoices(xero, plan, ctx) {
  const { contactIds, accounts, log, runTag } = ctx;
  const docs = plan.invoices.filter((d) => contactIds[d.contactKey]);
  const state = {};
  for (const group of chunk(docs, BATCH)) {
    const payload = group.map((d) => ({
      Type: d.type,
      Contact: { ContactID: contactIds[d.contactKey] },
      Date: d.date,
      DueDate: d.dueDate,
      Status: d.status,
      CurrencyCode: d.currency,
      LineAmountTypes: 'Exclusive',
      Reference: `${runTag} ${d.key}`,
      ...(d.type === 'ACCPAY' ? { InvoiceNumber: `${runTag}-${d.key}` } : {}),
      // Item lines take their account from the item (tracked stock posts to the inventory account).
      LineItems: d.lines.map((l) => ({
        Description: l.description, Quantity: l.quantity, UnitAmount: l.unitAmount,
        ...(l.itemCode ? { ItemCode: l.itemCode } : { AccountCode: lineAccount(d, l, accounts) }), ...trackingField(l.tracking),
      })),
    }));
    const res = await xero.put('Invoices?summarizeErrors=false', { Invoices: payload });
    res.Invoices.forEach((item, i) => {
      const d = group[i];
      const errs = itemErrors(item);
      if (errs.length) return log.error('invoice', d.key, errs);
      state[d.key] = { id: item.InvoiceID, number: item.InvoiceNumber, totalCents: toCents(item.Total), dueCents: toCents(item.AmountDue), currency: d.currency };
      log.data.invoices.push({ key: d.key, type: d.type, category: d.category, status: item.Status, InvoiceID: item.InvoiceID, InvoiceNumber: item.InvoiceNumber });
    });
    log.save();
  }
  process.stdout.write(`  invoices + bills: ${Object.keys(state).length}/${plan.invoices.length} created\n`);
  return state;
}

export async function createPayments(xero, plan, ctx, state) {
  const { accounts, log, runTag } = ctx;
  const planned = [];
  for (const d of plan.invoices) {
    const s = state[d.key];
    if (!s) continue;
    for (const p of d.payments) {
      // Partial payments always leave at least one cent owing so they stay "part paid".
      const cents = p.rest ? s.dueCents : Math.min(s.dueCents - 1, Math.round((s.totalCents * p.pct) / 100));
      if (cents <= 0) continue;
      s.dueCents -= cents;
      planned.push({ key: d.key, cents, body: {
        Invoice: { InvoiceID: s.id }, Account: { AccountID: accounts.banks[s.currency] },
        Date: p.date, Amount: fromCents(cents), Reference: `${runTag} ${d.key}`,
      } });
    }
  }
  let ok = 0;
  for (const group of chunk(planned, BATCH)) {
    const res = await xero.put('Payments?summarizeErrors=false', { Payments: group.map((p) => p.body) });
    res.Payments.forEach((item, i) => {
      const errs = itemErrors(item);
      if (errs.length) {
        state[group[i].key].dueCents += group[i].cents;
        return log.error('payment', group[i].key, errs);
      }
      ok++;
      log.data.payments.push({ invoiceKey: group[i].key, PaymentID: item.PaymentID, amount: fromCents(group[i].cents), date: group[i].body.Date });
    });
    log.save();
  }
  process.stdout.write(`  payments: ${ok}/${planned.length} created\n`);
}

function creditNotePayload(cn, ctx, state) {
  const { contactIds, accounts, runTag } = ctx;
  const account = cn.type === 'ACCRECCREDIT' ? accounts.sales : accounts.expenses[0];
  const base = { Type: cn.type, Contact: { ContactID: contactIds[cn.contactKey] }, Date: cn.date, Status: 'AUTHORISED', CurrencyCode: cn.currency, Reference: `${runTag} ${cn.key}` };
  if (!cn.against) {
    return { ...base, LineAmountTypes: 'Exclusive', LineItems: cn.lines.map((l) => ({ Description: `Credit - ${l.description}`, Quantity: l.quantity, UnitAmount: l.unitAmount, AccountCode: account, ...trackingField(l.tracking) })) };
  }
  const target = state[cn.against];
  if (!target || target.dueCents <= 0) return null;
  // Tax-inclusive so the credit total equals the amount we allocate.
  const cents = Math.max(100, Math.round((target.dueCents * cn.pctOfDue) / 100));
  return { ...base, LineAmountTypes: 'Inclusive', LineItems: [{ Description: `Credit against ${target.number}`, Quantity: 1, UnitAmount: fromCents(Math.min(cents, target.dueCents)), AccountCode: account, ...trackingField(cn.tracking) }] };
}

export async function createCreditNotes(xero, plan, ctx, state) {
  const { log } = ctx;
  const items = plan.creditNotes
    .map((cn) => ({ cn, body: ctx.contactIds[cn.contactKey] ? creditNotePayload(cn, ctx, state) : null }))
    .filter((x) => x.body);
  const created = [];
  for (const group of chunk(items, BATCH)) {
    const res = await xero.put('CreditNotes?summarizeErrors=false', { CreditNotes: group.map((x) => x.body) });
    res.CreditNotes.forEach((item, i) => {
      const { cn } = group[i];
      const errs = itemErrors(item);
      if (errs.length) return log.error('credit note', cn.key, errs);
      created.push({ cn, id: item.CreditNoteID, totalCents: toCents(item.Total) });
      log.data.creditNotes.push({ key: cn.key, type: cn.type, CreditNoteID: item.CreditNoteID, CreditNoteNumber: item.CreditNoteNumber, against: cn.against ?? null, total: item.Total, currency: cn.currency });
    });
    log.save();
  }
  let allocated = 0;
  for (const { cn, id, totalCents } of created.filter((c) => c.cn.against)) {
    const target = state[cn.against];
    const cents = Math.min(totalCents, target.dueCents);
    if (cents <= 0) continue;
    try {
      const res = await xero.put(`CreditNotes/${id}/Allocations`, { Allocations: [{ Invoice: { InvoiceID: target.id }, Amount: fromCents(cents), Date: cn.date }] });
      target.dueCents -= cents;
      allocated++;
      log.data.allocations.push({ CreditNoteID: id, AllocationID: res.Allocations?.[0]?.AllocationID ?? null, invoiceKey: cn.against, amount: fromCents(cents) });
    } catch (e) {
      log.error('allocation', cn.key, [e.message]);
    }
    log.save();
  }
  process.stdout.write(`  credit notes: ${created.length}/${plan.creditNotes.length} created, ${allocated} allocated\n`);
}

export async function createJournals(xero, plan, ctx) {
  const { accounts, log, runTag } = ctx;
  const payload = plan.journals.map((j) => {
    const sign = j.kind === 'reversal' ? -1 : 1;
    return {
      Narration: `${j.narration} [${runTag}]`, Date: j.date, Status: j.status, LineAmountTypes: 'NoTax',
      JournalLines: [
        { LineAmount: sign * j.amount, AccountCode: accounts.expenses[0], Description: j.narration, ...trackingField(j.tracking) },
        { LineAmount: -sign * j.amount, AccountCode: accounts.accruals, Description: j.narration, ...trackingField(j.tracking) },
      ],
    };
  });
  let ok = 0;
  for (const [g, group] of chunk(payload, BATCH).entries()) {
    const res = await xero.put('ManualJournals?summarizeErrors=false', { ManualJournals: group });
    res.ManualJournals.forEach((item, i) => {
      const j = plan.journals[g * BATCH + i];
      const errs = itemErrors(item);
      if (errs.length) return log.error('journal', j.key, errs);
      ok++;
      log.data.journals.push({ key: j.key, ManualJournalID: item.ManualJournalID, status: item.Status, date: j.date });
    });
    log.save();
  }
  process.stdout.write(`  manual journals: ${ok}/${plan.journals.length} created\n`);
}

const describeTracking = (lines = []) => lines.map((l) => (l.Tracking ?? []).map((t) => `${t.Name}=${t.Option}`).join('; ')).join(' | ');

/** Reads the final state back from Xero so the summary shows what Xero actually holds. */
export async function fetchSummaryRows(xero, plan, log) {
  const byKey = new Map(plan.invoices.map((d) => [d.key, d]));
  const rows = [];
  for (const group of chunk(log.data.invoices, 40)) {
    const { Invoices } = await xero.get(`Invoices?IDs=${group.map((x) => x.InvoiceID).join(',')}&page=1`);
    const byId = new Map(Invoices.map((inv) => [inv.InvoiceID, inv]));
    for (const rec of group) {
      const inv = byId.get(rec.InvoiceID);
      const d = byKey.get(rec.key);
      rows.push({
        Key: rec.key, Type: d.type === 'ACCREC' ? 'Invoice' : 'Bill', Number: inv?.InvoiceNumber, Contact: inv?.Contact?.Name,
        Date: d.date, DueDate: d.dueDate, Currency: d.currency, Total: inv?.Total, AmountPaid: inv?.AmountPaid,
        AmountCredited: inv?.AmountCredited, AmountDue: inv?.AmountDue, XeroStatus: inv?.Status, PlannedCategory: d.category,
        Tracking: describeTracking(inv?.LineItems), Items: (inv?.LineItems ?? []).map((l) => l.ItemCode ?? '').join(' | '), PlannedItems: d.lines.map((l) => l.itemCode ?? '').join(' | '), PlannedTracking: d.lines.map((l) => (l.tracking ?? []).map((t) => `${t.name}=${t.option}`).join('; ')).join(' | '),
      });
    }
  }
  return rows;
}
