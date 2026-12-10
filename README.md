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

Seed options: `--seed <text>` reproduces an identical dataset; `--today YYYY-MM-DD` shifts the period;
`--from YYYY-MM-DD` sets the start date instead of "6 months before `--today`" (volumes scale with the length).

**Back-filling older history** without overlapping an existing run: end the window the day before the
existing data starts. If the window ends before today, `historicalStatusMix` is used (mostly paid, some
part paid/overdue, a few awaiting approval/draft, nothing "not yet due") and no draft journal is added.

```bash
npm run seed -- --all --from 2024-01-01 --today 2026-06-07 --seed backfill2024
```

`--volume <factor>` multiplies the document counts (e.g. `0.25` for a lighter run over a long window).

## Item-based invoices and bills

```bash
npm run seed -- --all --from 2024-01-01 --volume 0.25 --items --seed items
```

`--items` first creates the catalogue in `config/dataset.json` (`items`: code, name, sale and purchase
price; `tracked: true` = tracked inventory) in each org, then uses item codes on every invoice and bill
line. Tracked items need an inventory and a cost-of-sales account; the org's own are used, else
`Seed Inventory` / `Seed Cost of Goods Sold` are created. Xero will not approve a sale that takes stock
below zero, so an approved, paid opening-stock bill (`STOCK-001`) is created first on the window's start
date with more units than the plan sells. Cleanup voids in reverse order so that bill goes last.

## Repeating invoices and bills

```bash
npm run repeating -- --all            # or --org uk; add --dry-run to preview
```

Creates Xero repeating templates starting today: 5 sales invoices per org, every 2 weeks
(`repeating.schedule` in `config/dataset.json`: unit `WEEKLY`/`MONTHLY`, period N). About 40% never end,
the rest end on `repeating.endDate` (2028-12-31); about 20% generate drafts, the rest approved invoices.
Lines carry tracking, so every generated invoice is tracked. Xero itself creates each copy on its date;
a trial org that has expired (read-only) stops generating. Cleanup deletes the templates, which stops
future copies; copies already generated stay (search Xero for the run tag to find them).

Xero's API cannot create repeating **bills** ("Repeating invoice not of valid type for creation"), so the
same command pre-creates bills instead: `repeating.scheduledBillSuppliers` (4) suppliers each get the same
bill on the same schedule from today until `repeating.endDate`, as individual future-dated bills (one
supplier's are drafts). They cannot be never-ending. `--only invoices` or `--only bills` runs one half.

## Tracking categories

Each org in `config/orgs.json` has two tracking categories (Xero's maximum): **Region** (its own regions)
and **Department** (shared). The seed creates any category or option that is missing, then tags
invoice/bill lines, credit-note lines and both lines of each manual journal. `trackingShare` (0.85) is the
chance each category is set on a line, so some lines carry one category or none ("Unassigned" in reports).
`summary.csv` shows the tracking Xero holds next to the planned tracking.

Paid invoices and bills cannot be edited in Xero, so older runs cannot be re-tagged; tracked data comes
from new runs, for example:

```bash
npm run seed -- --all --from 2024-01-01 --volume 0.25 --seed tracking
```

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
  journals, and keeps contacts, seed accounts and tracking categories.
- Rate limit: about 60 calls a minute per org; one org takes about 1–2 minutes.
