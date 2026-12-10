import { makeRng, addDays, addMonths, endOfMonth, daysBetween, minIso } from './util.js';
import { applyTracking } from './tracking.js';
import { buildItemLines, buildStockBills } from './items.js';
import { CUSTOMER_NAMES, SUPPLIER_NAMES, SALES_ITEMS, PURCHASE_ITEMS, nameList } from './catalog.js';

// Plan category -> Xero invoice status. Paid/overdue/current are all AUTHORISED; payments and dates make the difference.
export const XERO_STATUS = {
  paid: 'AUTHORISED',
  partPaid: 'AUTHORISED',
  overdue: 'AUTHORISED',
  current: 'AUTHORISED',
  awaitingApproval: 'SUBMITTED',
  draft: 'DRAFT',
};

export function splitCounts(total, mix) {
  const keys = Object.keys(mix);
  const weight = keys.reduce((s, k) => s + mix[k], 0);
  const exact = keys.map((k) => ({ k, x: (total * mix[k]) / weight }));
  const counts = Object.fromEntries(exact.map(({ k, x }) => [k, Math.floor(x)]));
  let left = total - Object.values(counts).reduce((s, n) => s + n, 0);
  for (const { k } of [...exact].sort((a, b) => (b.x % 1) - (a.x % 1))) {
    if (left-- <= 0) break;
    counts[k] += 1;
  }
  return counts;
}

function dateIn(rng, from, to) {
  const span = daysBetween(from, to);
  return addDays(from, span <= 0 ? 0 : rng.int(0, span));
}

function pickDate(rng, category, start, today, terms) {
  switch (category) {
    case 'overdue': return dateIn(rng, start, addDays(today, -terms - 1));
    case 'current': return dateIn(rng, addDays(today, -terms + 1), today);
    case 'paid': return dateIn(rng, start, addDays(today, -3));
    case 'partPaid': return dateIn(rng, start, addDays(today, -7));
    default: return dateIn(rng, start, today);
  }
}

// Payment amounts are resolved at run time from Xero's own totals (tax is applied by Xero).
function buildPayments(rng, category, date, dueDate, today) {
  const latest = minIso(addDays(dueDate, 20), today);
  const first = dateIn(rng, addDays(date, 1), latest);
  if (category === 'paid') {
    if (rng.next() < 0.25) return [{ date: first, pct: rng.int(40, 60) }, { date: dateIn(rng, first, latest), rest: true }];
    return [{ date: first, rest: true }];
  }
  if (category === 'partPaid') {
    const a = rng.int(20, 50);
    if (rng.next() < 0.3) return [{ date: first, pct: a }, { date: dateIn(rng, first, today), pct: rng.int(10, 80 - a) }];
    return [{ date: first, pct: a + rng.int(0, 25) }];
  }
  return [];
}

export function buildLines(rng, ds, items, currency) {
  const scale = ds.currencyScale[currency] ?? 1;
  return Array.from({ length: rng.int(...ds.linesPerDocument) }, () => ({
    description: rng.pick(items),
    quantity: rng.int(...ds.quantity),
    unitAmount: Math.round(rng.int(...ds.unitPrice) * scale),
    accountSlot: rng.int(0, 99),
  }));
}

function buildContacts(rng, org, names, count, prefix) {
  const contacts = nameList(names, count).map((name, i) => ({ key: `${prefix}${i + 1}`, name, currency: org.baseCurrency }));
  const foreign = org.foreignCurrencies ?? [];
  if (!foreign.length) return contacts;
  const n = Math.round(count * (org.foreignContactShare ?? 0));
  rng.shuffle(contacts).slice(0, n).forEach((c, i) => { c.currency = foreign[i % foreign.length]; });
  return contacts;
}

function buildDocs(rng, { type, total, contacts, ds, statusMix, start, today, items, lineBuilder = buildLines }) {
  const counts = splitCounts(total, statusMix);
  const categories = rng.shuffle(Object.entries(counts).flatMap(([k, n]) => Array(n).fill(k)));
  const prefix = type === 'ACCREC' ? 'INV' : 'BILL';
  return categories
    .map((category) => {
      const contact = rng.pick(contacts);
      const terms = rng.pick(ds.paymentTermsDays);
      const date = pickDate(rng, category, start, today, terms);
      const dueDate = addDays(date, terms);
      return {
        type, category, status: XERO_STATUS[category], contactKey: contact.key, currency: contact.currency,
        date, dueDate, lines: lineBuilder(rng, ds, items, contact.currency, type),
        payments: buildPayments(rng, category, date, dueDate, today),
      };
    })
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d, i) => ({ key: `${prefix}-${String(i + 1).padStart(3, '0')}`, ...d }));
}

function buildCreditNotes(rng, { type, count, share, docs, contacts, ds, start, today, items }) {
  const open = docs.filter((d) => ['overdue', 'current', 'partPaid'].includes(d.category));
  const linkedCount = Math.min(Math.round(count * share), open.length);
  const linked = rng.shuffle(open).slice(0, linkedCount).map((d) => ({
    type, against: d.key, contactKey: d.contactKey, currency: d.currency,
    date: dateIn(rng, d.date, today), pctOfDue: rng.int(10, 30),
  }));
  const unlinked = Array.from({ length: count - linkedCount }, () => {
    const c = rng.pick(contacts);
    return { type, contactKey: c.key, currency: c.currency, date: dateIn(rng, start, today), lines: buildLines(rng, ds, items, c.currency).slice(0, 1) };
  });
  const prefix = type === 'ACCRECCREDIT' ? 'CN' : 'SCN';
  return [...linked, ...unlinked]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((c, i) => ({ key: `${prefix}-${String(i + 1).padStart(3, '0')}`, ...c }));
}

function buildJournals(rng, ds, org, start, today, historical) {
  const cfg = ds.manualJournals;
  const scale = ds.currencyScale[org.baseCurrency] ?? 1;
  const out = [];
  if (cfg.monthlyAccrualWithReversal) {
    for (let monthEnd = endOfMonth(start); monthEnd <= today; monthEnd = endOfMonth(addDays(monthEnd, 1))) {
      const amount = Math.round(rng.int(...cfg.accrualRange) * scale);
      const period = monthEnd.slice(0, 7);
      out.push({ kind: 'accrual', status: 'POSTED', date: monthEnd, amount, narration: `Month-end expense accrual ${period}` });
      const reversal = addDays(monthEnd, 1);
      if (reversal <= today) out.push({ kind: 'reversal', status: 'POSTED', date: reversal, amount, narration: `Reversal of accrual ${period}` });
    }
  }
  if (cfg.draftAtEnd && !historical) {
    out.push({ kind: 'accrual', status: 'DRAFT', date: today, amount: Math.round(rng.int(...cfg.accrualRange) * scale), narration: 'Draft accrual (pending review)' });
  }
  return out.map((j, i) => ({ key: `MJ-${String(i + 1).padStart(3, '0')}`, ...j }));
}

const AVG_DAYS_PER_MONTH = 30.44;

/**
 * `from` overrides the default window of `monthsBack`; volumes scale with the window length.
 * `historical` (window ends before the real today) uses `historicalStatusMix`: nothing can be "not yet due".
 */
export function buildPlan({ org, ds, today, seed, from, historical = false, volume = 1, itemMode = false }) {
  const rng = makeRng(`${seed}:${org.key}`);
  const start = from ?? addMonths(today, -ds.monthsBack);
  const scale = (from ? daysBetween(start, today) / AVG_DAYS_PER_MONTH / ds.monthsBack : 1) * volume;
  const scaled = (n) => Math.max(1, Math.round(n * scale));
  const statusMix = historical ? ds.historicalStatusMix : ds.statusMix;
  // Contact currencies must not change between runs: existing contacts are reused by name.
  const contactRng = makeRng(`contacts:${org.key}`);
  const customers = buildContacts(contactRng, org, CUSTOMER_NAMES, ds.customers, 'C');
  const suppliers = buildContacts(contactRng, org, SUPPLIER_NAMES, ds.suppliers, 'S');
  const common = { ds, start, today, ...(itemMode ? { lineBuilder: buildItemLines } : {}) };
  const invoices = buildDocs(rng, { ...common, statusMix, type: 'ACCREC', total: scaled(ds.invoicesPerOrg), contacts: customers, items: itemMode ? ds.items : SALES_ITEMS });
  const bills = buildDocs(rng, { ...common, statusMix, type: 'ACCPAY', total: scaled(ds.billsPerOrg), contacts: suppliers, items: itemMode ? ds.items : PURCHASE_ITEMS });
  const creditNotes = [
    ...buildCreditNotes(rng, { ...common, type: 'ACCRECCREDIT', count: scaled(ds.creditNotes.customer), share: ds.creditNotes.allocatedShare, docs: invoices, contacts: customers, items: SALES_ITEMS }),
    ...buildCreditNotes(rng, { ...common, type: 'ACCPAYCREDIT', count: scaled(ds.creditNotes.supplier), share: ds.creditNotes.allocatedShare, docs: bills, contacts: suppliers, items: PURCHASE_ITEMS }),
  ];
  const journals = buildJournals(rng, ds, org, start, today, historical);
  const currencies = [...new Set([org.baseCurrency, ...customers.map((c) => c.currency), ...suppliers.map((c) => c.currency)])];
  const baseSupplier = suppliers.find((c) => c.currency === org.baseCurrency) ?? suppliers[0];
  const stockBills = itemMode ? buildStockBills({ ds, org, start, today, invoices, supplier: baseSupplier }) : [];
  return applyTracking({ org, start, today, seed, currencies, contacts: [...customers, ...suppliers], stockBills, invoices: [...invoices, ...bills], creditNotes, journals }, seed);
}
