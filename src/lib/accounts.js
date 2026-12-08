// Resolves the chart-of-accounts codes the seed needs, creating seed-owned accounts where none fit.
const usable = (a) => a.Status === 'ACTIVE' && a.Code && !a.SystemAccount;
const EXPENSE_EXCLUDE = /depreciation|amortis|interest|income tax|rounding|bank|unrealised|realised|suspense|superannuation|payroll|wages|salar/i;

async function ensureCurrencies(xero, currencies, base, log) {
  const foreign = currencies.filter((c) => c !== base);
  if (!foreign.length) return;
  const have = new Set((await xero.get('Currencies')).Currencies.map((c) => c.Code));
  for (const code of foreign.filter((c) => !have.has(c))) {
    await xero.put('Currencies', { Code: code });
    process.stdout.write(`  enabled currency ${code}\n`);
  }
  log.save();
}

async function ensureAccount(xero, accounts, spec) {
  const found = accounts.find((a) => a.Code === spec.Code || a.Name === spec.Name);
  if (found) return { account: found, created: false };
  const res = await xero.put('Accounts', spec);
  return { account: res.Accounts[0], created: true };
}

export async function prepareOrg(xero, plan, log) {
  await ensureCurrencies(xero, plan.currencies, plan.org.baseCurrency, log);
  const accounts = (await xero.get('Accounts')).Accounts;

  const revenue = accounts.filter((a) => usable(a) && ['REVENUE', 'SALES'].includes(a.Type));
  const sales = revenue.find((a) => /^sales$/i.test(a.Name)) ?? revenue.find((a) => /sales/i.test(a.Name)) ?? revenue[0];
  const expenses = accounts
    .filter((a) => usable(a) && ['EXPENSE', 'DIRECTCOSTS', 'OVERHEADS'].includes(a.Type) && !EXPENSE_EXCLUDE.test(a.Name))
    .slice(0, 8);
  if (!sales || !expenses.length) throw new Error('Could not find a sales account and expense accounts in this chart of accounts.');

  const banks = {};
  for (const [i, cur] of plan.currencies.entries()) {
    const { account, created } = await ensureAccount(xero, accounts, {
      Code: `SB${cur}`, Name: `Seed Bank ${cur}`, Type: 'BANK', CurrencyCode: cur, BankAccountNumber: `9000000${i + 1}`,
    });
    banks[cur] = account.AccountID;
    log.data.banks.push({ currency: cur, AccountID: account.AccountID, created });
  }
  const { account: accruals, created } = await ensureAccount(xero, accounts, {
    Code: 'SEEDACR', Name: 'Seed Accrued Expenses', Type: 'CURRLIAB',
  });
  if (created) log.data.banks.push({ accrualAccount: accruals.AccountID, created });
  log.save();

  return { sales: sales.Code, expenses: expenses.map((a) => a.Code), accruals: accruals.Code, banks };
}
