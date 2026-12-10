import { addDays } from './util.js';
import { itemErrors } from './xero-client.js';

const STOCK_HEADROOM = 1.3;
const STOCK_MIN_EXTRA = 20;

const priceOf = (item, type, ds, currency) => Math.round((type === 'ACCREC' ? item.salePrice : item.buyPrice) * (ds.currencyScale[currency] ?? 1));

/** Item-based lines: each line references a catalogue item by code at its sale (invoice) or purchase (bill) price. */
export function buildItemLines(rng, ds, catalogue, currency, type) {
  return Array.from({ length: rng.int(...ds.linesPerDocument) }, () => {
    const item = rng.pick(catalogue);
    return { itemCode: item.code, description: item.name, quantity: rng.int(...ds.quantity), unitAmount: priceOf(item, type, ds, currency), accountSlot: rng.int(0, 99) };
  });
}

/**
 * One approved, paid bill on the first day of the window (created before any invoice), buying every tracked item with headroom over
 * planned sales: Xero will not approve an invoice that takes stock on hand below zero.
 */
export function buildStockBills({ ds, org, start, today, invoices, supplier }) {
  const tracked = ds.items.filter((i) => i.tracked);
  if (!tracked.length) return [];
  if (!supplier) throw new Error('Tracked items need at least one supplier for the opening-stock bill (dataset.suppliers is 0).');
  const sold = new Map(tracked.map((i) => [i.code, 0]));
  for (const line of invoices.filter((d) => d.type === 'ACCREC').flatMap((d) => d.lines)) {
    if (sold.has(line.itemCode)) sold.set(line.itemCode, sold.get(line.itemCode) + line.quantity);
  }
  const date = start;
  return [{
    key: 'STOCK-001', type: 'ACCPAY', category: 'paid', status: 'AUTHORISED', contactKey: supplier.key, currency: org.baseCurrency,
    date, dueDate: addDays(date, 14),
    lines: tracked.map((i) => ({
      itemCode: i.code, description: `Opening stock - ${i.name}`, quantity: Math.ceil(sold.get(i.code) * STOCK_HEADROOM) + STOCK_MIN_EXTRA,
      unitAmount: priceOf(i, 'ACCPAY', ds, org.baseCurrency), accountSlot: 0,
    })),
    payments: [{ date: addDays(date, 10) < today ? addDays(date, 10) : today, rest: true }],
  }];
}

function findOrCreateAccount(xero, accounts, match, spec) {
  const found = accounts.find((a) => a.Status === 'ACTIVE' && a.Code && match(a)) ?? accounts.find((a) => a.Code === spec.Code);
  return found ? Promise.resolve(found.Code) : xero.put('Accounts', spec).then((r) => r.Accounts[0].Code);
}

/** Creates catalogue items missing from the org (matched by code). Tracked items need inventory and cost-of-sales accounts. */
export async function ensureItems(xero, catalogue, accounts, log, baseScale) {
  const existing = new Set((await xero.get('Items')).Items.map((i) => i.Code.toLowerCase()));
  const missing = catalogue.filter((i) => !existing.has(i.code.toLowerCase()));
  if (missing.some((i) => i.tracked)) {
    const all = (await xero.get('Accounts')).Accounts;
    accounts.inventory = await findOrCreateAccount(xero, all, (a) => a.Type === 'INVENTORY', { Code: 'SEEDINV', Name: 'Seed Inventory', Type: 'INVENTORY' });
    accounts.cogs = await findOrCreateAccount(xero, all, (a) => a.Type === 'DIRECTCOSTS' && /cost of (goods )?(sold|sales)/i.test(a.Name), { Code: 'SEEDCOGS', Name: 'Seed Cost of Goods Sold', Type: 'DIRECTCOSTS' });
  }
  const scaled = (p) => Math.round(p * baseScale);
  const body = missing.map((i) => ({
    Code: i.code, Name: i.name, Description: i.name, PurchaseDescription: i.name,
    SalesDetails: { UnitPrice: scaled(i.salePrice), AccountCode: accounts.sales },
    ...(i.tracked
      ? { IsTrackedAsInventory: true, InventoryAssetAccountCode: accounts.inventory, PurchaseDetails: { UnitPrice: scaled(i.buyPrice), COGSAccountCode: accounts.cogs } }
      : { PurchaseDetails: { UnitPrice: scaled(i.buyPrice), AccountCode: accounts.expenses[0] } }),
  }));
  log.data.items = [];
  if (body.length) {
    const res = await xero.put('Items?summarizeErrors=false', { Items: body });
    res.Items.forEach((item, idx) => {
      const errs = itemErrors(item);
      if (errs.length) return log.error('item', missing[idx].code, errs);
      log.data.items.push({ code: item.Code, ItemID: item.ItemID, tracked: !!missing[idx].tracked });
    });
  }
  log.save();
  process.stdout.write(`  items: ${catalogue.length} ready (${log.data.items.length} new)\n`);
  if (log.data.items.length < missing.length) throw new Error('Some items could not be created; invoices would reference missing item codes.');
}
