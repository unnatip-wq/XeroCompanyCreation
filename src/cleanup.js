import { parseArgs } from 'node:util';
import fs from 'node:fs';
import { loadRunLog } from './lib/run-log.js';
import { createXeroClient, itemErrors } from './lib/xero-client.js';
import { chunk } from './lib/util.js';

// Removes what one seed run created, in dependency order. Contacts, bank and accrual accounts are kept for reuse.
const report = (label, ok, total) => process.stdout.write(`  ${label}: ${ok}/${total}\n`);

async function each(items, fn, label) {
  let ok = 0;
  for (const it of items) {
    try { await fn(it); ok++; } catch (e) { process.stdout.write(`  ! ${label}: ${e.message}\n`); }
  }
  report(label, ok, items.length);
}

async function setStatus(xero, path, key, records, idField, statusFor) {
  let ok = 0;
  for (const group of chunk(records, 50)) {
    let res;
    try {
      res = await xero.post(`${path}?summarizeErrors=false`, { [key]: group.map((r) => ({ [idField]: r[idField], Status: statusFor(r) })) });
    } catch (e) {
      process.stdout.write(`  ! ${path} batch failed: ${e.message}
`);
      continue;
    }
    res[key].forEach((item, i) => {
      const errs = itemErrors(item);
      if (errs.length) process.stdout.write(`  ! ${group[i][idField]}: ${errs.join('; ')}\n`);
      else ok++;
    });
  }
  report(path, ok, records.length);
}

async function main() {
  const { values } = parseArgs({ options: { run: { type: 'string' } } });
  if (!values.run) throw new Error('Usage: npm run cleanup -- --run runs/<folder>');
  const { file, data } = loadRunLog(values.run);
  if (!data.tenantId) throw new Error('This run never reached Xero (dry run?) - nothing to clean up.');
  const xero = createXeroClient(data.tenantId);
  process.stdout.write(`Cleaning run ${data.runTag} in ${data.org}\n`);

  // Allocation IDs are read back from Xero rather than trusted from the create response.
  const allocations = [];
  for (const cnId of new Set((data.allocations ?? []).map((a) => a.CreditNoteID))) {
    const { CreditNotes: [cn] } = await xero.get(`CreditNotes/${cnId}`);
    for (const a of cn?.Allocations ?? []) if (a.AllocationID) allocations.push({ cnId, id: a.AllocationID });
  }
  await each(allocations, (a) => xero.del(`CreditNotes/${a.cnId}/Allocations/${a.id}`), 'allocations removed');
  await each(data.payments ?? [], (p) => xero.post(`Payments/${p.PaymentID}`, { Status: 'DELETED' }), 'payments deleted');
  if (data.creditNotes?.length) {
    await setStatus(xero, 'CreditNotes', 'CreditNotes', data.creditNotes, 'CreditNoteID', () => 'VOIDED');
  }
  if (data.invoices?.length) {
    // Reverse order: opening-stock bills go last, after the invoices that sold the stock are voided.
    await setStatus(xero, 'Invoices', 'Invoices', [...data.invoices].reverse(), 'InvoiceID',
      (r) => (r.status === 'AUTHORISED' ? 'VOIDED' : 'DELETED'));
  }
  // Xero needs the full journal body to change its status.
  await each(data.journals ?? [], async (j) => {
    const { ManualJournals: [mj] } = await xero.get(`ManualJournals/${j.ManualJournalID}`);
    await xero.post(`ManualJournals/${j.ManualJournalID}`, {
      ManualJournals: [{ ...mj, Status: mj.Status === 'POSTED' ? 'VOIDED' : 'DELETED' }],
    });
  }, 'journals voided/deleted');

  if (data.repeatingInvoices?.length) {
    // Deleting a template stops future generation; invoices Xero already generated stay.
    await setStatus(xero, 'RepeatingInvoices', 'RepeatingInvoices', data.repeatingInvoices, 'RepeatingInvoiceID', () => 'DELETED');
  }

  data.cleanedAt = new Date().toISOString();
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  process.stdout.write('Done. Contacts and Seed Bank/Accrual accounts were left in place for reuse.\n');
}

main().catch((e) => {
  process.stderr.write(`\nERROR: ${e.message}\n`);
  process.exit(1);
});
