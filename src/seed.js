import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readJson, todayIso } from './lib/util.js';
import { selectOrgs } from './lib/orgs.js';
import { buildPlan } from './lib/plan.js';
import { createRunLog, writeCsv } from './lib/run-log.js';
import { findTenant } from './lib/xero-auth.js';
import { createXeroClient } from './lib/xero-client.js';
import { prepareOrg } from './lib/accounts.js';
import { ensureTracking } from './lib/tracking.js';
import { ensureContacts, createInvoices, createPayments, createCreditNotes, createJournals, fetchSummaryRows } from './lib/seed-steps.js';

const USAGE = `Usage: npm run seed -- (--org <key|name> | --all) [--dry-run] [--seed <text>] [--from YYYY-MM-DD] [--today YYYY-MM-DD] [--volume <factor>]`;
const isIsoDate = (v) => {
  const d = new Date(`${v}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};


function describePlan(plan) {
  const count = (arr, f) => arr.reduce((m, x) => ({ ...m, [f(x)]: (m[f(x)] ?? 0) + 1 }), {});
  const fmt = (o) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(', ');
  const inv = plan.invoices.filter((d) => d.type === 'ACCREC');
  const bills = plan.invoices.filter((d) => d.type === 'ACCPAY');
  return [
    `  period: ${plan.start} -> ${plan.today}; currencies: ${plan.currencies.join(', ')}`,
    `  invoices (${inv.length}): ${fmt(count(inv, (d) => d.category))}`,
    `  bills (${bills.length}): ${fmt(count(bills, (d) => d.category))}`,
    `  by currency: ${fmt(count(plan.invoices, (d) => d.currency))}`,
    `  credit notes: ${plan.creditNotes.length} (${plan.creditNotes.filter((c) => c.against).length} to allocate); journals: ${plan.journals.length}`,
  ].join('\n');
}

async function seedOrg(org, ds, opts) {
  const today = opts.today ?? todayIso();
  const runTag = `SEED${today.replace(/-/g, '').slice(2)}${opts.seed.slice(-4).toUpperCase()}`;
  const plan = buildPlan({ org, ds, today, seed: opts.seed, from: opts.from, historical: today < todayIso(), volume: opts.volume });
  process.stdout.write(`\n== ${org.name} (${org.baseCurrency}) run ${runTag}\n${describePlan(plan)}\n`);
  const log = createRunLog(org, opts.dryRun ? `${runTag}_dryrun` : runTag, today);
  fs.writeFileSync(path.join(log.dir, 'plan.json'), JSON.stringify(plan, null, 2));
  if (opts.dryRun) return process.stdout.write(`  dry run: plan written to ${log.dir}\n`);

  const tenant = await findTenant(org.name);
  log.data.tenantId = tenant.tenantId;
  log.save();
  const xero = createXeroClient(tenant.tenantId);
  const accounts = await prepareOrg(xero, plan, log);
  await ensureTracking(xero, org.tracking, log);
  const contactIds = await ensureContacts(xero, plan, log);
  const ctx = { accounts, contactIds, log, runTag };
  const state = await createInvoices(xero, plan, ctx);
  await createPayments(xero, plan, ctx, state);
  await createCreditNotes(xero, plan, ctx, state);
  await createJournals(xero, plan, ctx);
  writeCsv(path.join(log.dir, 'summary.csv'), await fetchSummaryRows(xero, plan, log));
  log.data.finishedAt = new Date().toISOString();
  log.save();
  process.stdout.write(`  done: ${log.data.errors.length} error(s). Output: ${log.dir}\n`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      org: { type: 'string' }, all: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      seed: { type: 'string' }, today: { type: 'string' }, from: { type: 'string' }, volume: { type: 'string' },
    },
  });
  for (const k of ['from', 'today']) {
    if (values[k] && !isIsoDate(values[k])) throw new Error(`--${k} must be YYYY-MM-DD, got "${values[k]}"`);
  }
  const volume = Number(values.volume ?? 1);
  if (!(volume > 0 && volume <= 10)) throw new Error(`--volume must be a number above 0 and up to 10, got "${values.volume}"`);
  if (values.from && values.from >= (values.today ?? todayIso())) throw new Error('--from must be before --today');
  const orgs = selectOrgs(readJson('config/orgs.json').organisations, values);
  const ds = readJson('config/dataset.json');
  const opts = { dryRun: !!values['dry-run'], seed: values.seed ?? Date.now().toString(36), today: values.today, from: values.from, volume };
  for (const org of orgs) await seedOrg(org, ds, opts);
}

main().catch((e) => {
  process.stderr.write(`\nERROR: ${e.message}\n`);
  process.exit(1);
});
