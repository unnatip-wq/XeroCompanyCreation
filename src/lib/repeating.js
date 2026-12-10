import { makeRng, addDays, addMonths } from './util.js';
import { buildLines } from './plan.js';
import { SALES_ITEMS, PURCHASE_ITEMS } from './catalog.js';
import { applyTracking, trackingField } from './tracking.js';
import { itemErrors } from './xero-client.js';

// Due within one cycle, so a two-weekly schedule never has more than one open copy per template.
const DUE_RULES = [
  { DueDate: 7, DueDateType: 'DAYSAFTERBILLDATE' },
  { DueDate: 14, DueDateType: 'DAYSAFTERBILLDATE' },
];

/** Plans repeating invoices/bills on cfg.schedule (e.g. every 2 weeks) starting `today`; some end on cfg.endDate, the rest never end. */
export function buildRepeating({ plan, ds, today, seed }) {
  const cfg = ds.repeating;
  const rng = makeRng(`${seed}:${plan.org.key}:repeating`);
  // Fixed shares (at least one each) so every org gets never-ending, dated-end and draft templates.
  const atLeastOne = (count, share) => Math.max(1, Math.round(count * share));
  const make = (type, count, contacts, items) => rng.shuffle(contacts).slice(0, count).map((c, i) => ({
    key: `${type === 'ACCREC' ? 'RINV' : 'RBILL'}-${String(i + 1).padStart(2, '0')}`,
    type, contactKey: c.key, currency: c.currency, startDate: today, schedule: cfg.schedule,
    endDate: i < atLeastOne(count, cfg.neverEndingShare) ? null : cfg.endDate,
    status: i >= count - atLeastOne(count, cfg.draftShare) ? 'DRAFT' : 'AUTHORISED',
    due: rng.pick(DUE_RULES),
    lines: buildLines(rng, ds, items, c.currency),
  }));
  const customers = plan.contacts.filter((c) => c.key.startsWith('C'));
  const suppliers = plan.contacts.filter((c) => c.key.startsWith('S'));
  const docs = make('ACCREC', cfg.invoices, customers, SALES_ITEMS);
  // Reuse the plan tracking tagger so templates (and every invoice Xero generates from them) carry tracking.
  return applyTracking({ ...plan, invoices: docs, creditNotes: [], journals: [] }, `${seed}:repeating`).invoices;
}

const NEXT_DATE = {
  WEEKLY: (start, n, period) => addDays(start, 7 * period * n),
  MONTHLY: (start, n, period) => addMonths(start, period * n),
};

/**
 * Xero's API rejects repeating bills ("not of valid type for creation"), so each supplier's bill is
 * created up front as individual future-dated bills on the same schedule, until cfg.endDate.
 */
export function buildScheduledBills({ plan, ds, today, seed }) {
  const cfg = ds.repeating;
  const nextDate = NEXT_DATE[cfg.schedule.unit];
  if (!nextDate) throw new Error(`repeating.schedule.unit must be WEEKLY or MONTHLY, got ${cfg.schedule.unit}`);
  const rng = makeRng(`${seed}:${plan.org.key}:scheduled-bills`);
  const suppliers = rng.shuffle(plan.contacts.filter((c) => c.key.startsWith('S'))).slice(0, cfg.scheduledBillSuppliers);
  const templates = applyTracking({
    ...plan, creditNotes: [], journals: [],
    invoices: suppliers.map((c, i) => ({ key: `RB${i + 1}`, contactKey: c.key, currency: c.currency, lines: buildLines(rng, ds, PURCHASE_ITEMS, c.currency) })),
  }, `${seed}:scheduled-bills`).invoices;
  const draftFrom = templates.length - Math.max(1, Math.round(templates.length * cfg.draftShare));
  return templates.flatMap((t, i) => {
    const terms = rng.pick(DUE_RULES).DueDate;
    const out = [];
    // Each date comes from the start date, so monthly schedules do not drift after a short month.
    for (let n = 0, date = today; date <= cfg.endDate; n++, date = nextDate(today, n, cfg.schedule.period)) {
      out.push({
        key: `${t.key}-${String(n + 1).padStart(3, '0')}`, type: 'ACCPAY', category: i >= draftFrom ? 'draft' : 'current',
        status: i >= draftFrom ? 'DRAFT' : 'AUTHORISED', contactKey: t.contactKey, currency: t.currency,
        date, dueDate: addDays(date, terms), lines: t.lines, payments: [],
      });
    }
    return out;
  });
}

const lineAccount = (doc, i, accounts) => (doc.type === 'ACCREC' ? accounts.sales : accounts.expenses[i % accounts.expenses.length]);

export async function createRepeating(xero, docs, ctx) {
  const { contactIds, accounts, log, runTag } = ctx;
  const ready = docs.filter((d) => contactIds[d.contactKey]);
  const res = await xero.put('RepeatingInvoices?summarizeErrors=false', {
    RepeatingInvoices: ready.map((d) => ({
      Type: d.type,
      Contact: { ContactID: contactIds[d.contactKey] },
      Schedule: { Period: d.schedule.period, Unit: d.schedule.unit, StartDate: d.startDate, ...(d.endDate ? { EndDate: d.endDate } : {}), ...d.due },
      Status: d.status,
      CurrencyCode: d.currency,
      LineAmountTypes: 'Exclusive',
      Reference: `${runTag} ${d.key}`,
      LineItems: d.lines.map((l, i) => ({
        Description: l.description, Quantity: l.quantity, UnitAmount: l.unitAmount, AccountCode: lineAccount(d, i, accounts), ...trackingField(l.tracking),
      })),
    })),
  });
  log.data.repeatingInvoices = [];
  res.RepeatingInvoices.forEach((item, i) => {
    const d = ready[i];
    const errs = itemErrors(item);
    if (errs.length) return log.error('repeating', d.key, errs);
    log.data.repeatingInvoices.push({ key: d.key, type: d.type, RepeatingInvoiceID: item.RepeatingInvoiceID, status: item.Status, endDate: d.endDate });
  });
  log.save();
  process.stdout.write(`  repeating invoices/bills: ${log.data.repeatingInvoices.length}/${docs.length} created\n`);
}

/** Reads each template back so the summary shows the schedule Xero actually holds. */
export async function fetchRepeatingRows(xero, docs, log) {
  const byKey = new Map(docs.map((d) => [d.key, d]));
  const rows = [];
  for (const rec of log.data.repeatingInvoices) {
    const { RepeatingInvoices: [r] } = await xero.get(`RepeatingInvoices/${rec.RepeatingInvoiceID}`);
    const d = byKey.get(rec.key);
    rows.push({
      Key: rec.key, Type: d.type === 'ACCREC' ? 'Invoice' : 'Bill', Contact: r?.Contact?.Name, Currency: r?.CurrencyCode,
      Status: r?.Status, Unit: r?.Schedule?.Unit, Period: r?.Schedule?.Period, DueRule: `${r?.Schedule?.DueDate} ${r?.Schedule?.DueDateType}`, StartDate: r?.Schedule?.StartDate,
      NextScheduledDate: r?.Schedule?.NextScheduledDate, EndDate: r?.Schedule?.EndDate ?? 'never', PlannedEndDate: d.endDate ?? 'never',
      Total: r?.Total, Tracking: (r?.LineItems ?? []).map((l) => (l.Tracking ?? []).map((t) => `${t.Name}=${t.Option}`).join('; ')).join(' | '),
    });
  }
  return rows;
}
