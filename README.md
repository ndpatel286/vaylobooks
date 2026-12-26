# VayloBooks

Canada-first accounting for small businesses — a Wave-style rival built to deploy on **Railway** the same way as VayloChat. Invoices with correct provincial tax, expenses with GST/HST credits, and reports that tell you what you earned and what you owe the CRA.

**Status: v1 built and tested locally. Not yet deployed.**

## What v1 does

- **Accounts** — email + password signup, login, logout, change password. Email verification and password reset by token link (via Resend when configured; dev mode otherwise — see below).
- **Business profile** — one business per account: name, owner, contact details, province (drives the tax rates), GST/HST number, invoice prefix and starting number. Currency is CAD.
- **Customers** — full add / edit / delete.
- **Invoices** — auto numbers (INV-1001…), line items with per-line tax chosen from your province's rate table (or 0%), totals in exact cents with per-line tax rounding. Statuses: draft, sent, paid, overdue (automatic once past due and unpaid), cancelled. Record full or partial payments (amount, date, method). Duplicate any invoice. Clean print / save-as-PDF page at `/invoice/<id>/print`.
- **Expenses** — date, vendor, category (13 presets + your own), amount before tax, GST/HST paid (your input tax credit), total, note, optional linked customer.
- **Other income** — non-invoice income with tax collected; counts in all reports.
- **Tax rate table (2026, all 13 provinces & territories)** — AB GST 5 · BC GST 5 + PST 7 · MB GST 5 + RST 7 · NB HST 15 · NL HST 15 · NS HST 14 · NT GST 5 · NU GST 5 · ON HST 13 · PE HST 15 · QC GST 5 + QST 9.975 · SK GST 5 + PST 6 · YT GST 5. Every rate keeps its federal vs provincial split for reporting.
- **Reports** — for this month / this quarter / this year / any custom range:
  - *Profit & Loss* — issued-invoice revenue + other income, expenses by category, net profit (pre-tax amounts; drafts and cancelled invoices excluded).
  - *GST/HST report* — GST/HST collected on sales, minus GST/HST paid on expenses (ITC), = net to remit (or refund). PST/RST/QST collected is shown separately, since it is filed separately.
  - *Exports* — transactions CSV and a full JSON backup download.
- **Dashboard** — money in / out this month and this quarter, open invoice balances, overdue count and total, estimated net GST/HST owing for the current quarter, recent activity.

## Run it locally

```bash
node server.js          # needs Node 18+ (tested on Node 24)
# open http://localhost:3000
```

No `npm install` needed — the app has **zero external dependencies** (Node built-ins only), so a deploy can never fail on a package install.

Run the tests:

```bash
npm test                # 22 checks: tax vectors, report vectors, auth, full HTTP smoke test
```

## Environment variables

| Variable | Purpose | Default |
|---|---|---|
| `PORT` | Port the server listens on (Railway sets this) | `3000` |
| `DATA_DIR` | Where the data file lives — point this at the Railway volume | `./data` |
| `APP_URL` | Public URL, used in verification / reset email links | `http://localhost:<PORT>` |
| `RESEND_API_KEY` | Resend API key for sending email | — |
| `MAIL_FROM` | From address for those emails, e.g. `hello@vaylobooks.com` | — |

**Email / dev mode:** if `RESEND_API_KEY` and `MAIL_FROM` are both set, verification and password-reset emails are sent through the Resend API. If either is missing, the app runs in **dev mode**: links are printed to the server console and new accounts are auto-verified. The server log says clearly which mode it is in. Do not run dev mode in production.

## How deployment to Railway will work (when approved)

Modelled on the VayloChat project:

1. Push this folder to a GitHub repo and create a Railway service from it (the included `Dockerfile` and `railway.json` are already set up; Railway can also run `node server.js` directly).
2. Attach a **volume** mounted at `/data` and set `DATA_DIR=/data` so the books survive redeploys.
3. Set `APP_URL` to the public domain, plus `RESEND_API_KEY` and `MAIL_FROM` once the sending domain is verified in Resend.
4. Point the domain's DNS at Railway, the same pattern as vaylochat.com.

## How the data is stored

A single JSON file (`db.json`) in `DATA_DIR`, written atomically (temp file + rename) through a serialized write queue. Every record is partitioned by user ID. Passwords are scrypt-hashed with a per-user salt — never stored in plain text. Sessions are random tokens in an httpOnly cookie, stored server-side hashed, expiring after 30 days. Verification tokens last 24 hours; reset tokens are hashed and expire after 1 hour.

## What v1 does not do (on purpose)

- No online card payments on invoices (payments are recorded, not processed)
- No bank feeds or receipt scanning
- One business per account; no team members or accountant access
- No recurring invoices, estimates/quotes, or multi-currency
- Email sending needs Resend configured (dev mode is local-only)
- Single-file JSON store — right-sized for early users; a real database is the v2 step if signups grow
- Tax table is the 2026 table and is updated in code (`lib/tax.js`), not from a live feed

## Layout

```
server.js            HTTP server, auth, API, invoice print page
lib/tax.js           Canada tax table + invoice money math (integer cents)
lib/reports.js       Profit & loss, GST/HST report, dashboard, CSV
lib/store.js         JSON store (atomic writes, per-user partitions)
lib/auth.js          scrypt password hashing, session/token helpers
public/index.html    The single-page app + landing page (no external assets)
test/run-tests.js    Unit vectors + HTTP smoke test
Dockerfile           Node 20 image
railway.json         Railway build/deploy config
```
