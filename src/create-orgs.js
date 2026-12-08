import path from 'node:path';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { ROOT, readJson } from './lib/util.js';

// Assisted: Xero has no API for creating organisations, and its sign-up page changes, so every
// automated step falls back to asking you to finish it by hand in the open browser.
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const ADD_ORG_URL = 'https://my.xero.com/!xkcD/Dashboard';

const ask = async (rl, msg) => rl.question(`\n>> ${msg}\n   Press Enter when done... `);

async function tryStep(label, fn) {
  try { await fn(); return true; } catch { process.stdout.write(`   (could not ${label} automatically)\n`); return false; }
}

async function createOrg(page, rl, org) {
  process.stdout.write(`\n== ${org.name} | country: ${org.country} | base currency: ${org.baseCurrency}\n`);
  await page.goto(ADD_ORG_URL);
  const opened = await tryStep('open "Add an organisation"', async () => {
    await page.getByRole('link', { name: /add (a new|an) organisation/i }).or(page.getByRole('button', { name: /add (a new|an) organisation/i })).first().click({ timeout: 15000 });
  });
  if (opened) {
    await tryStep('fill the organisation name', () => page.getByLabel(/organi[sz]ation name|business name/i).first().fill(org.name, { timeout: 15000 }));
    await tryStep('choose the country', async () => {
      const country = page.getByLabel(/country|where is your business/i).first();
      await country.click({ timeout: 10000 });
      await country.fill(org.country);
      await page.getByRole('option', { name: new RegExp(`^${org.country}`, 'i') }).first().click({ timeout: 10000 });
    });
  }
  await ask(rl, `In the browser, check the details for "${org.name}" (country ${org.country}, currency ${org.baseCurrency}), fill anything still empty, and start the trial.`);
}

async function main() {
  const { values } = parseArgs({ options: { org: { type: 'string' } } });
  const orgs = readJson('config/orgs.json').organisations
    .filter((o) => !values.org || o.key === values.org.toLowerCase() || o.name.toLowerCase() === values.org.toLowerCase());
  if (!orgs.length) throw new Error(`No organisation matches "${values.org}" in config/orgs.json`);

  const context = await chromium.launchPersistentContext(path.join(ROOT, '.browser-profile'), {
    channel: 'chrome', headless: false, viewport: null,
  });
  const page = context.pages()[0] ?? (await context.newPage());
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    await page.goto('https://login.xero.com/');
    process.stdout.write('Sign in to Xero in the browser window (including 2FA). Waiting...\n');
    await page.waitForURL(/(go|my)\.xero\.com/, { timeout: LOGIN_TIMEOUT_MS });
    for (const org of orgs) await createOrg(page, rl, org);
    process.stdout.write('\nAll organisations handled. Next: npm run connect\n');
  } finally {
    rl.close();
    await context.close();
  }
}

main().catch((e) => {
  process.stderr.write(`\nERROR: ${e.message}\n`);
  process.exit(1);
});
