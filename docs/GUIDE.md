# Billing — end-to-end guide (`dtab billing`)

A copy-paste walkthrough of the whole billing loop, from an empty org to a **paid
invoice**. Every command here is real and was run against the local plane
(`https://dtab.local.dotlabs.dev`). Money is always shown to you as decimals
(`29.00`) and stored internally as **integer cents** — you never deal with cents.

## The mental model

```
  metric        "what you meter"      e.g. api_calls, seats, GB
     │
     ▼
  plan          "how you price it"    base fee + per-metric charges
     │
     ▼
  subscription  "who is on a plan"    a customer + a plan + a monthly period
     │
     ▼
  usage         "what they consumed"  events counted against the period
     │
     ▼
  close         "make the invoice"    rate the period → finalized invoice
     │
     ▼
  invoice       "get paid"            record payments → paid
```

You only ever configure the first two once (metrics, plans). The rest —
subscriptions, usage, close — is the day-to-day loop.

## Run the whole thing in one command

Once you're logged in and have picked an org, this script exercises **every** command
below — metric → plan → customer → subscription → usage (with a duplicate to prove
idempotency) → rating → close → invoice → payment — and asserts each result. It's
safe to run repeatedly (every code is timestamp-suffixed):

```bash
export DTAB_URL="https://dtab.local.dotlabs.dev"
dtab login && dtab use <org>
./projects/billing-service/scripts/billing-demo.sh
# ✔ Billing end-to-end passed.  metric=… plan=… sub=… invoice=…
```

The sections below explain each step so you can run them by hand too.

---

## 0. Prerequisites — log in and pick an org

```bash
export DTAB_URL="https://dtab.local.dotlabs.dev"   # your gateway

dtab login                 # opens the browser, signs you in
dtab whoami                # confirm who you are
dtab org ls                # list your orgs
dtab use <org-slug>        # pick the active org (everything below is org-scoped)
```

All billing data is **per-org**. `dtab use` sets the active org; you don't pass it
on every command.

> **Tip** — add `-o json` (or `-o yaml`, `-o wide`) to almost any command for
> machine-readable output. `ls` is the alias for the bare list command.

---

## 1. Metrics — what you meter

A **metric** is a thing you count. Its `--agg` decides how a period's events combine:

| `--agg` | meaning | example |
|---|---|---|
| `count` | number of events (quantity ignored) | API requests, emails sent |
| `sum`   | add the quantities | GB transferred, tokens used |
| `max`   | the peak quantity in the period | concurrent seats, peak RPS |

```bash
dtab billing metrics create --code api_calls --name "API Calls" --agg sum --unit requests
dtab billing metrics ls
dtab billing metrics get api_calls
```

Update or archive:

```bash
dtab billing metrics update api_calls --name "API requests"
dtab billing metrics rm api_calls      # archive (events remain as the audit trail)
```

---

## 2. Plans — how you price it

A **plan** is a recurring **base fee** plus zero or more **usage charges**. A charge
is `"<metricCode>:<pricePerUnit>"`.

```bash
# flat plan (no metering): $49.00 / month
dtab billing plans create --code starter --name "Starter" --currency USD --base 49.00

# usage plan: $29.00 base + $0.02 per api_call
dtab billing plans create --code pro --name "Pro" --currency USD \
  --base 29.00 --charge api_calls:0.02

dtab billing plans get pro     # shows base + a charges table
dtab billing plans ls
```

Rules that keep you safe:
- A charge must reference a metric that **exists** (else `400 unknown_metric`).
- Prices reject **sub-cent** precision (`--base 1.999` → error).
- `--charge` is repeatable; on `update`, `--charge` **replaces** all charges.

---

## 3. Subscriptions — put a customer on a plan

You need a customer first (from customers-service):

```bash
dtab customers create --name "Acme Inc" --email billing@acme.com
# → note the customer ref, e.g. dy8kn8
```

Then subscribe them. This opens a **one-month billing period** starting now:

```bash
dtab billing subscriptions create --customer dy8kn8 --plan pro
# ✓ Subscribed Acme Inc to pro   period ends 2026-08-19

dtab billing subs ls                 # 'subs' is the alias
dtab billing subs ls --status active
dtab billing subs get <sub-ref>      # shows the period window + status
```

The customer is **validated** at subscribe time (`404 customer_not_found` if the ref
is wrong) and their name is snapshotted onto the subscription for display.

Cancel when they leave (idempotent — a second cancel is `409 already_canceled`):

```bash
dtab billing subs cancel <sub-ref> --reason "downgraded"
```

---

**Anchors, included usage, advance fees (1.4.0).** `create … --anchor-day 1` or `--start-date 2026-10-15` sets the day
periods start on. A plan may include usage (`--included 5.00`), bill its fee when a period opens (`--bill-base advance`) and
name catalog products (`--product`, `--charge-product`). `subs cancel <ref> --at-period-end` ends it with the period; a plain
cancel invoices the days used, except in the first 14 days (the withdrawal window), where no fee is charged and a fee paid
in advance is listed under `billing refunds ls`. `subs resume <ref>` undoes a cancel at period end. `subs plan <ref> <plan>` to a cheaper plan waits for the period to end
(`--now` for an administrator). Dates are UTC. See the
[README](../README.md).

## 4. Usage — record what they consumed

Every usage event carries a `--txn` (transaction id): **your** idempotency key.
Re-sending the same `--txn` is a **no-op**, so you can safely retry on network errors
or replay a queue without double-charging.

```bash
dtab billing usage record --subscription <sub-ref> --metric api_calls --quantity 100 --txn req-1
dtab billing usage record --subscription <sub-ref> --metric api_calls --quantity 250 --txn req-2
dtab billing usage record --subscription <sub-ref> --metric api_calls --quantity 50  --txn req-3

# retry with the SAME txn → ignored, quantity stays 100 (not 9999)
dtab billing usage record --subscription <sub-ref> --metric api_calls --quantity 9999 --txn req-1

dtab billing usage ls --subscription <sub-ref>
```

Guards: `400 unknown_metric`, `404 subscription_not_found`, and you cannot meter a
canceled subscription (`409 subscription_canceled`).

**When it happened (1.5.0).** `--occurred-at 2027-01-31T23:50:00Z` (default now) chooses the period, however late the
reading is sent. A closed period refuses it (`409 period_closed`). `usage ls --from 2027-01-01 --to 2027-01-31` filters by it.

---

## 5. Rating preview — what would this period bill?

Before you invoice, preview the running total. This does **not** create an invoice:

```bash
dtab billing usage rate --subscription <sub-ref>
```

```
  plan    pro
  period  2026-07-19 → 2026-08-19
  base    29.00 USD
  ── usage ──
  METRIC     AGG  QTY  UNIT      AMOUNT
  api_calls  sum  400  0.02 USD  8.00 USD

  total 37.00 USD
```

`400 = 100 + 250 + 50` (the `req-1` retry was ignored), rated at `$0.02` = `$8.00`,
plus the `$29.00` base = **`$37.00`**.

---

## 6. Close — turn the period into an invoice

`close` walks **due** subscriptions and, for each, rates the period → creates and
**finalizes** an invoice → advances the subscription to next month.

```bash
# a real monthly cron — closes every subscription whose period has ended:
dtab billing close

# force-close one subscription's current period right now (e.g. to test):
dtab billing close --subscription <sub-ref> --force

# set an invoice due date 14 days out (or --due-date 2027-02-14):
dtab billing close --subscription <sub-ref> --force --due-in 14
```

```
  SUB     STATUS  INVOICE  TOTAL      NOTE
  kg33px  closed  #1       37.00 USD

  1 closed, 0 skipped
```

**It is safe to run `close` as often as you like** — it is idempotent:

- Each `(subscription, period)` is invoiced **exactly once** (guarded by a marker).
- Re-running without `--force` **skips** periods that haven't ended yet (`not_due`)
  and canceled subs (`canceled`) — no double invoices.
- Only one close runs at a time (a Redis lock); a second concurrent run gets
  `409 close_in_progress`.

So a cron that fires `dtab billing close` hourly or daily is completely safe: it bills
each period once, when it comes due, and does nothing the rest of the time.

**Dates (1.5.0).** An invoice is dated its period's last day, and a run closes every ended period oldest first. An entry
skipped with `date_before_series` means the invoice series already has a later date: run the close soon after periods
end, and see the [README](../README.md#dates-invoices-and-usage-150) for what to do.

---

## 7. Invoices & payments — get paid

Closing lands the invoice in **invoice-service**. From here it is a normal AR flow:

```bash
dtab inv ls                                  # list invoices
dtab inv get <inv-ref>                        # lines, totals, balance

dtab inv pay <inv-ref> --amount 37.00 --method bank --ref TXN-DEMO-1
# ✓ Payment recorded. Invoice is now paid.   balance 0.00 USD

dtab inv payments <inv-ref>                    # the money ledger (one row per payment)
```

Overpayment is rejected (`409 overpayment`), a fully-paid invoice flips to `paid`, and
every payment writes a row to the transaction ledger.

---

## End-to-end scenarios

### A. Flat monthly SaaS (no metering)

A fixed price every month — no usage tracking at all.

```bash
dtab billing plans create --code team --name "Team" --currency USD --base 99.00
dtab customers create --name "Globex" --email ap@globex.com          # → ref globex1
dtab billing subs create --customer globex1 --plan team
# ... a month passes ...
dtab billing close                                                    # → $99.00 invoice
```

### B. Pure usage-based (pay-as-you-go)

No base fee — you bill only for what's consumed.

```bash
dtab billing metrics create --code tokens --name "Tokens" --agg sum --unit tokens
dtab billing plans create --code payg --name "Pay as you go" --currency USD \
  --base 0.00 --charge tokens:0.0001
dtab billing subs create --customer <cust> --plan payg               # → ref s_payg

# meter usage through the month, idempotent by txn
dtab billing usage record --subscription s_payg --metric tokens --quantity 1000000 --txn batch-2026-07-19
dtab billing usage rate --subscription s_payg                        # preview: 1,000,000 × $0.0001 = $100.00
dtab billing close --subscription s_payg                             # → $100.00 invoice
```

### C. Hybrid (base + usage) — the full loop

The `pro` plan above: `$29.00` base + `$0.02`/call. This is the scenario walked in
sections 3–7, producing the `$37.00` invoice that was then paid in full.

---

## Monthly vs. yearly billing

**Today the interval is monthly.** Plans are created with `interval: monthly`
(the default and only value), the subscription period is one **calendar month**, and
`close` rolls it forward one month at a time. A yearly close cadence is **not yet
supported** — `--force`/manual `close` can bill early, but the period math is monthly.

Yearly (or weekly/custom) intervals are a planned extension: it needs the plan
`interval` to accept `yearly`, the subscription period and the close-roll to advance
by the plan's interval, and a matching due check. Until then, model an annual plan as
a monthly plan with the annual price, or track it outside billing.

---

## Operational notes

- **Idempotency everywhere.** Usage dedupes on `--txn`; close dedupes on
  `(subscription, period)`. Retrying is always safe.
- **Cron.** Point a scheduler at `dtab billing close` (hourly/daily). It bills due
  periods once and no-ops otherwise. The Redis lock stops overlapping runs.
- **Auditability.** Nothing is a live counter — every total is re-derived from the
  event log, so figures never drift and are fully auditable.
- **Known edge.** invoice creation and the close marker are not one atomic
  cross-service transaction; a crash in the tiny window between them can, on retry,
  re-invoice a single period. Accepted for now (see ADR-011).

---

## Cheat sheet

```bash
# config (once)
dtab billing metrics create --code <c> --name <n> --agg sum|count|max [--unit <u>]
dtab billing plans   create --code <c> --name <n> --currency USD --base <amt> [--charge <metric>:<price> ...]

# per customer
dtab customers create --name <n> --email <e>
dtab billing subs create --customer <cust> --plan <plan>

# the monthly loop
dtab billing usage record --subscription <sub> --metric <c> --quantity <q> --txn <id>
dtab billing usage rate   --subscription <sub>                 # preview
dtab billing close                                             # cron: bill due periods
dtab inv pay <inv> --amount <amt> --method bank                # get paid

# housekeeping
dtab billing subs cancel <sub> --reason <why>
dtab billing metrics|plans|subs|usage ls
```
