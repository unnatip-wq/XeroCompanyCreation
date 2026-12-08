# Xero test-data seeder

Creates three Xero test organisations and fills each with six months of realistic data
(dated from 6 months ago up to the day you run it), for testing GATHER.nexus.

| Org (config key) | Base | Contents |
|---|---|---|
| Nexus Holdings UK Ltd (`uk`) | GBP | Multi-currency: ~40% of contacts trade in USD / EUR / INR |
| Nexus Trading US Inc (`us`) | USD | Base currency only |
| Nexus Services India Pvt Ltd (`in`) | INR | Base currency only |

Each org gets: 15 customers, 10 suppliers, 60 invoices, 45 bills, payments, 10 credit notes
(half allocated to open invoices/bills) and 13 manual journals.

**Invoice/bill status mix:** paid in full (some in two instalments) · partly paid · unpaid overdue ·
unpaid not yet due · awaiting approval · draft. Change counts and mix in `config/dataset.json`;
change names, countries and currencies in `config/orgs.json`.

## One-time setup

1. `npm install` (needs Node 20.12+ and Google Chrome installed).
2. Create a Xero developer app at <https://developer.xero.com/app/manage>:
   *Web app*, redirect URI `http://localhost:5050/callback`.
3. `copy .env.example .env` and paste the app's Client ID and Client Secret.
   If Xero rejects the scopes, set `XERO_SCOPES` to the scopes your app shows.

`.env`, `tokens.json`, `.browser-profile/` and `runs/` are gitignored. Never commit them.

## Every time

```bash
npm run create-orgs                 # only for NEW orgs (all, or: -- --org uk)
npm run connect                     # once PER org: the consent page allows one org at a time
npm run plan                        # optional: preview counts, writes nothing to Xero
npm run seed -- --org uk            # one org (key or full name)
npm run seed -- --all               # all three
npm run cleanup -- --run "runs/2026-12-08_uk_SEED261208AB12"
```

`connect` prints the organisations connected so far. Earlier connections are kept, so run it
again for each organisation not yet listed. Don't run two `connect`s at once: they share port 5050.

Scopes: Xero apps created since March 2026 must use granular scopes
(`accounting.invoices accounting.payments accounting.manualjournals`). The old
`accounting.transactions` scope is rejected with "invalid_scope".

Seed options: `--seed <text>` reproduces an identical dataset; `--today YYYY-MM-DD` shifts the period.

## What a run leaves behind

`runs/<date>_<org>_<runTag>/`
- `plan.json`: what was planned
- `created.json`: every Xero ID created plus any errors (cleanup reads this)
- `summary.csv`: each invoice/bill as Xero holds it after the run (status, paid, credited, due)

Every record carries the run tag (e.g. `SEED261208AB12`) in its reference or narration, so
it can be searched for in Xero.

## Notes and limits

- **New orgs are 30-day Xero trials** and become read-only after that unless subscribed.
- **`create-orgs` is assisted, not fully automatic.** Xero has no API to create
  organisations. The script signs in (you type the password/2FA), tries to fill the name
  and country, and waits for you to finish each sign-up in the browser.
- The seed adds `Seed Bank <CUR>` bank accounts (one per currency) and a
  `Seed Accrued Expenses` liability account. It reuses them and existing contacts on re-runs.
- Taxes use each account's default tax rate. Journals are no-tax accruals with reversals.
- Foreign-currency rates come from Xero's own daily rates.
- Cleanup removes allocations and payments, voids or deletes credit notes, invoices and
  journals, and keeps contacts and seed accounts.
- Rate limit: about 60 calls a minute per org; one org takes about 1–2 minutes.
