import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readJson, todayIso } from './lib/util.js';
import { buildPlan } from './lib/plan.js';
import { buildRepeating, buildScheduledBills, createRepeating, fetchRepeatingRows } from './lib/repeating.js';
import { createRunLog, writeCsv } from './lib/run-log.js';
import { findTenant } from './lib/xero-auth.js';
import { createXeroClient } from './lib/xero-client.js';
import { prepareOrg } from './lib/accounts.js';
import { ensureTracking } from './lib/tracking.js';
import { ensureContacts, createInvoices, fetchSummaryRows } from './lib/seed-steps.js';
import { selectOrgs } from './lib/orgs.js';

async function runOrg(org, ds, opts) {
  const today = todayIso();
  const runTag = `REP${today.replace(/-/g, '').slice(2)}${opts.seed.slice(-4).toUpperCase()}`;
  const plan = buildPlan({ org, ds, today, seed: opts.seed });
  const docs = opts.only === 'bills' ? [] : buildRepeating({ plan, ds, today, seed: opts.seed });
  const bills = opts.only === 'invoices' ? [] : buildScheduledBills({ plan, ds, today, seed: opts.seed });
  process.stdout.write(`\n== ${org.name} run ${runTag}\n`);
  for (const d of docs) process.stdout.write(`  ${d.key} ${d.currency} every ${d.schedule.period} ${d.schedule.unit.toLowerCase().replace(/ly$/, 's')} from ${d.startDate} until ${d.endDate ?? 'never'} (${d.status})\n`);
  if (bills.length) process.stdout.write(`  ${bills.length} scheduled bills: ${bills[0].date} -> ${bills.at(-1).date} (${new Set(bills.map((b) => b.contactKey)).size} suppliers)
`);
  const log = createRunLog(org, opts.dryRun ? `${runTag}_dryrun` : runTag, today);
  fs.writeFileSync(path.join(log.dir, 'plan.json'), JSON.stringify({ org, today, seed: opts.seed, repeating: docs, scheduledBills: bills }, null, 2));
  if (opts.dryRun) return process.stdout.write(`  dry run: plan written to ${log.dir}\n`);

  const tenant = await findTenant(org.name);
  log.data.tenantId = tenant.tenantId;
  log.save();
  const xero = createXeroClient(tenant.tenantId);
  const accounts = await prepareOrg(xero, plan, log);
  await ensureTracking(xero, org.tracking, log);
  const contactIds = await ensureContacts(xero, plan, log);
  const ctx = { accounts, contactIds, log, runTag };
  if (docs.length) {
    await createRepeating(xero, docs, ctx);
    writeCsv(path.join(log.dir, 'summary.csv'), await fetchRepeatingRows(xero, docs, log));
  }
  if (bills.length) {
    await createInvoices(xero, { invoices: bills }, ctx);
    writeCsv(path.join(log.dir, 'scheduled-bills.csv'), await fetchSummaryRows(xero, { invoices: bills }, log));
  }
  log.data.finishedAt = new Date().toISOString();
  log.save();
  process.stdout.write(`  done: ${log.data.errors.length} error(s). Output: ${log.dir}\n`);
}

async function main() {
  const { values } = parseArgs({ options: { org: { type: 'string' }, all: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, seed: { type: 'string' }, only: { type: 'string' } } });
  if (values.only && !['invoices', 'bills'].includes(values.only)) throw new Error('--only must be invoices or bills');
  const orgs = selectOrgs(readJson('config/orgs.json').organisations, values);
  const ds = readJson('config/dataset.json');
  const opts = { dryRun: !!values['dry-run'], seed: values.seed ?? Date.now().toString(36), only: values.only };
  for (const org of orgs) await runOrg(org, ds, opts);
}

main().catch((e) => {
  process.stderr.write(`\nERROR: ${e.message}\n`);
  process.exit(1);
});
