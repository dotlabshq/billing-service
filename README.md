# billing-service

The **usage-based billing core** capability service (ADR-010). Foldbase-backed,
org-scoped (tenant = org id). Membership via org-service; subscriptions reference a
customer, resolved + validated against customers-service.

- **Client / CLI**: [`@baseworks/billing`](./clients/ts) (npm).
- **Runtime**: Hono + `@baseworks/sdk` over the shared foldbase.

**In the local realm:** port 3012, published by the gateway at `/v1/billing`.
From the workspace root: `just start billing` · `just logs billing` · `just restart billing`.
See the workspace [README](../../README.md) for the whole map and
[AGENTS.md](../../AGENTS.md) for the rules every service here follows.

## Model

Three domains, all per-org, all with unique codes:

- **Metrics** — billable meters (`aggregation`: `count | sum | max`, a `unit`).
- **Plans** — a `currency`, a `monthly` interval, a `base_amount_cents`, and a list of
  per-metric **charges** (`unit_amount_cents`, integer cents). Charges reference metric
  codes that must exist.
- **Subscriptions** — bind a customer to a plan. Snapshot `plan_code` + `currency` and
  a **billing period** (`current_period_start → current_period_end`, one calendar month).
  Status `active → canceled`.
- **Usage** — append-only metering (ADR-011). Each event is its own stream keyed by
  `sha256(subscription_id:transaction_id)`, so re-sending a `transaction_id` is an
  idempotent no-op — no live counter, no single-writer. **Rating** aggregates usage
  per (subscription, metric, period) using the metric's aggregation and rates it
  against the plan's charges.
- **Period close** — `POST /api/close` walks due active subscriptions; for each period
  with no close marker yet it rates → creates + finalizes an invoice (invoice-service)
  → records a **`PeriodClosed`** marker (deterministic stream = `sha256(close:sub:period)`)
  → advances the subscription's period. **Idempotent + resumable** (re-runnable → one
  invoice per subscription-period) and guarded by an optional **Redis lock**.

Money is **integer cents** everywhere.

## Surfaces

The mounts follow the workspace ADR 0003:

| Mount | What |
|---|---|
| `/api` | The API, discovery (`/api/.well-known/service`) and the contract (`/api/openapi.yaml`). A gateway publishes it at `/v1/billing`, replacing that prefix with `/api`. |
| `/healthz` | Liveness, at the root only: 200 while the process runs; `ready: true\|false` (1.7.0). |
| `/readyz` | Readiness (1.7.0), at the root only: 200 once the projections are registered with foldbase, else `503 not_ready` with `Retry-After`. Until then the API answers the same 503. |
| `/ui`, `/_` | Not mounted: this service has no pages and no service-to-service routes yet. |
| `/` and `/v1` | **Legacy aliases** of the same routes, with the same gates, for callers that predate `/api` (stripe-service through the published client, a gateway that strips `/v1/billing` without adding `/api`). They go once every caller names `/api`. |

`Authorization: Bearer <realm token | bwt_ API token>` + `X-Org-Id: <org>` (an id, a slug or a short id). Paths below are
under `/api`.

| Method | Path | Needs |
|---|---|---|
| `GET` | `/metrics`, `/metrics/:ref` | `billing.read` (`?include_archived=true` on the list) |
| `POST` | `/metrics` | `billing.configure` — define a meter |
| `PATCH` | `/metrics/:ref` | `billing.configure` |
| `DELETE` | `/metrics/:ref` | `billing.configure` — **archive** (see below); `409 metric_in_use` while a live plan charges for it |
| `GET` | `/plans`, `/plans/:ref` | `billing.read` (`?include_archived=true` on the list) |
| `POST` | `/plans` | `billing.configure` |
| `PATCH` | `/plans/:ref` | `billing.configure` (`limits` included) |
| `DELETE` | `/plans/:ref` | `billing.configure` — **archive** (see below) |
| `GET` | `/subscriptions` | `billing.read` — list (`?status`, `?customer=<id / short id / external id>`) |
| `GET` | `/subscriptions/:ref` | `billing.read` |
| `POST` | `/subscriptions` | `billing.subscribe` — subscribe a customer to a plan (`collection: invoice \| provider`); one live subscription per customer |
| `POST` | `/subscriptions/:ref/plan` | `billing.subscribe` — move an invoice-collected subscription to another plan; a downgrade waits for the period to end (`effective: "now"`: `billing.subscription.manage`) |
| `PATCH` | `/subscriptions/:ref` | `billing.configure` — set `limits_override`, a deal with one customer |
| `POST` | `/subscriptions/:ref/cancel` | `billing.subscribe` — cancel now (invoicing the current period up to today) or `at_period_end` (a provider-linked one ends at the provider) |
| `PUT` | `/subscriptions/:ref/provider` | a payment provider's **service token only**, no permission names it; idempotent |
| `POST` | `/subscriptions/:ref/release` | the **managing provider's own service only** (1.6.0) — end a provider-managed subscription the provider can no longer see; `{ reason: "provider_mode_switched" }`; no invoice, no refund due |
| `POST` | `/subscriptions/:ref/resume` | `billing.subscribe` — undo cancel at period end |
| `GET` | `/refunds` | `billing.refund.read` — fees owed back (`?status=due\|settled`, paged) |
| `POST` | `/refunds/:id/settle` | `billing.subscription.manage` — `{ note }`: it was paid back |
| `GET` | `/subscriptions/:ref/rating` | `billing.read` — rate the period (`?period`): base + usage, no invoice |
| `GET` | `/usage` | `billing.read` — list usage (`?subscription`, `?period`, `?from`, `?to`) |
| `POST` | `/usage` | `billing.meter` — record a usage event (idempotent by `transaction_id`; `occurred_at?`) |
| `POST` | `/close` | `billing.close` — close due periods → invoices (`{subscription_id?, force?, as_of?, due_date?}`) |

Every field is **snake_case** (`short_id`, `customer_id`, `plan_id`, `base_amount_cents`, `metric_code`,
`unit_amount_cents`, `current_period_end`, `transaction_id`, …). A request body that still uses the old camelCase names
(`customerId`, `planId`, `baseAmountCents`, `metricCode`, `unitAmountCents`, `subscriptionId`, `transactionId`,
`providerRef`, `planCode`, `currentPeriodStart`, `currentPeriodEnd`, `cancelAtPeriodEnd`, `endedReason`, `asOf`, `dueAt`)
is read the way it was meant; answers are snake_case only. The contract is [`openapi.yaml`](./openapi.yaml).

## Dates: invoices and usage (1.5.0)

Workspace [ADR 0010](../../docs/adr/0010-document-dates-and-numbers.md). **Needs invoice-service ≥ 2.0.0.**

**Invoices billing raises** carry a `document_date`, a UTC calendar day: the **later** of the day the invoice belongs to
and the latest `document_date` in its series (ADR 0010 D8; invoice-service numbers a series in date order).

| Invoice | belongs to |
|---|---|
| a period close | the period's last day (the day its last instant falls on) |
| a fee in advance on its own invoice (the first, or one in a new currency) | the period's first day |
| an immediate cancel | the cancel day (periods that had ended and were never closed first, each its last day) |

Never after today: a period closed before it ended (`force`, or an `as_of` ahead of the clock) belongs to today.

**When the series is already later** (an invoice made by hand, a cancel, a first fee), billing finalizes with the day it
belongs to, reads `latest_document_date` from invoice-service's `409 date_before_series`, and finalizes the same draft
with that, so a period is not left unclosable. The invoice says so: `metadata.date_shifted_from` (the day it belonged
to), beside `billing_period_start` / `billing_period_end`, which stay the service period. The close entry has
`date_shifted_from`, or `fee_date_shifted_from` when it was the next period's fee on an invoice of its own. "The series"
is invoice-service's: with a **yearly** series a December period closed after a 2 January invoice stays on 31 December in
December's year; with one series across years it is dated 2 January and numbered in the new year.

**Close order.** `POST /close` over the whole organization closes **every** period that has ended, oldest first across the
subscriptions (a subscription can have several entries; periods that have not ended get at most the one `force` / `as_of`
asked for), so a run's own order moves nothing later. With `subscription_id` it closes one period, that subscription's
oldest; the others' older periods are then dated no earlier than it, so close the organization, and soon after periods
end: a date moved into the next month moves the revenue and VAT there.

**What is still skipped.** `date_before_series`: other invoices took later dates on all 4 attempts (run it again), or the
series holds a date after today (numbered before invoice 2.0: it clears on that day). No close or fee marker is written,
the subscription does not roll, the others go on; an immediate cancel answers the `409` and cancels nothing.
`due_before_document_date`: the close's `due_date` is before the invoice's date; send a later one. Each of these leaves
one unfinalized draft at invoice-service, except a `due_date` that was already before the day the invoice belongs to.

**Usage** takes `occurred_at` (epoch ms, or an ISO instant with a zone; default now; at most 5 minutes ahead,
`400 occurred_at_in_future`). It chooses the period, whenever the reading is sent:

- the current period, or one after it when the current one has ended and is not closed yet;
- `409 period_closed`: the period is closed (also by `force`, before it ended) or lies before the current one;
- `400 occurred_before_start`; `409 subscription_ended` after the end of one set to cancel at period end;
- provider-collected: anything since its current period began (billing does not know the provider's later periods).

A repeated `transaction_id` answers the reading it made, whatever has closed since. `GET /usage` answers `occurred_at` and
takes `from` / `to` (both included; epoch ms, ISO instant, or a day: its whole UTC day); the list stays newest recorded
first. A reading from before 1.5.0 reads as its recorded time. A reading that arrives while its period's close is being
invoiced can miss that invoice, as before.

**No rollback** once 1.5.0 has written `occurred_at`.

## A subscription's invoices (1.3.0)

`GET /subscriptions/:id/invoices` (`billing.read`; `?expand=invoice`, `limit`, `offset`) and `POST /subscriptions/:id/invoices`
`{ invoice_id, period_start }` (`billing.invoice.attach`). One invoice per period, no detach; the close raises none for a period
that has an attached one. Invoices billing raises carry `metadata.billing_subscription_id` and `billing_period_start`; the link is
kept here only, invoice-service knows no subscription. All lists take `limit`/`offset` and then answer `next_offset`.

Besides the periods billing closed and the current one, an invoice can be attached to a month before the subscription's first
period, so old invoices show there too: whole calendar months stepped back from the first start on its day (clamped to the month
end), at most 60. `period_start` in epoch ms names a start; a UTC date picks the period that contains it. Further back is
`unknown_period`, which gives `earliest_period_start`. Billing never closes or invoices those months.

Without an anchor (1.4.0), periods are calendar months in UTC. A day the month lacks clamps to its last day and the cycle returns to the day the
subscription started: Jan 31 → Feb 28 → Mar 31.

## Anchors, included usage, advance fees, cancel (1.4.0)

**All times are UTC** (a UI converts for the viewer).

**Anchor.** `POST /subscriptions` takes `billing_anchor_day` (1-31) or `start_date` (`YYYY-MM-DD`, its day is the anchor, not
in the future); not for provider collection. Periods run from one anchor day to the next; a day the month lacks clamps and the
anchor does not drift. With an anchor day other than today the first period is short and its fee is prorated by days over the full
anchor period containing it, rounded half up once. With a past `start_date` the current period is the one containing now;
nothing earlier is created or invoiced, and those months (and up to 60 before the start date) take attached invoices. Without
either field periods run as before. A plan change keeps the anchor.

**Included usage.** A plan's `included_usage_cents` pays for the charges with `draws_on_included` (default true; false for a
flat charge). Covered = `min(included, Σ drawing amounts)`, split pro rata, the leftover cents to the largest amount. The
invoice carries the fee, one "usage above the included" line per drawing metric with an overage, and the other charges as
usual. It is not prorated for a short period.

**Fee in advance.** `bill_base: 'advance'`: the first fee is invoiced at subscribe (event `FeeInvoiced`; if it fails the
answer has `warning` and the first close bills it). Each close then invoices the ended period's usage and the next period's
fee together. Default `arrears`.

**Product.** `product_id` on a plan and on each charge goes onto every invoice line raised for it. No catalog check.

**Cancel.** `{ "at_period_end": true }`: stays active, and the close that ends the period invoices it (overage only on an
advance plan) and cancels. Without it an invoice-collected subscription is invoiced up to today (days used, the day of the
cancel included, plus usage) and ended; `502 invoice_failed` leaves it as it was.

**Who may cancel, and what is owed back** (invoice collection).

- At period end: `billing.subscribe`, any time. `POST /subscriptions/:id/resume` undoes it before the period ends. A caller
  without `billing.subscription.manage` may change it `BILLING_CANCEL_TOGGLES_PER_PERIOD` (3) times a period, then
  `429 too_many_changes`.
- At once: `billing.subscribe` only up to day `BILLING_SELF_CANCEL_DAYS` (14) after `started_at`, counted in calendar days;
  later `billing.subscription.manage` (`403`).
- Up to day `BILLING_REFUND_DAYS` (14) an immediate cancel charges **no fee for the days used** (usage above the included
  still is) and records the fee invoiced in advance for the current period as a **refund due** (`RefundDue`). billing refunds
  and credits nothing itself: `GET /refunds?status=due|settled` (`billing.refund.read`), then
  `POST /refunds/:id/settle { note }` (`billing.subscription.manage`). Later nothing is credited.
- Once used (a refund, or a member's own cancel, of a plan with a fee), a customer's subscriptions started within
  `BILLING_WITHDRAWAL_COOLDOWN_DAYS` (365) have no window: admin-only, nothing waived or refundable.
- A provider-collected subscription nobody charges yet (an abandoned checkout) is held to none of this.

**Plan changes.** A plan with an equal or higher base price applies at once (no proration: the next close rates the whole
period at it). A **downgrade** (a lower base price, or another currency) waits: the subscription shows `pending_plan_code`
and `pending_plan_at` (the period's end), the current period is rated, limited and invoiced on the old plan, and the roll
applies it. On a plan billed in advance the close invoices the new plan's fee for the new period (in another currency, on an
invoice of its own). Another change replaces the waiting one, the current plan clears it, cancel at period end wins over
it. `effective: "now"` applies a downgrade at once (`billing.subscription.manage`). Provider-collected subscriptions change
at the provider, as before.

**Plan codes** (new ones): `^[a-z0-9][a-z0-9_-]{1,39}$`, and not shaped like a short id.

## Archiving meters and plans (1.2.0)

`DELETE /metrics/:ref` and `DELETE /plans/:ref` **archive**; nothing is deleted (before 1.2.0 the read-model row was removed, so a
subscription on an archived plan could no longer be rated). An archived metric or plan:

- is **hidden** from `GET /metrics` and `GET /plans` unless `?include_archived=true`, and answers `archived: true` (`false` otherwise);
- is **refused** on anything new: a charge on a new or edited plan (`409 metric_archived`), a new subscription or a move onto it
  (`409 plan_archived`); it cannot be edited (`409 archived`); archiving twice is `409 already_archived`; its code stays taken (`409 code_taken`);
- stays **readable** by ref, and keeps its history;
- is **still rated, closed and invoiced** on the subscriptions that already have it, with its limits (the usual preview and close);
- a metric a **live plan still charges for cannot be archived**: `409 metric_in_use`, the body's `plans` lists the plan codes. Archive or change those plans first (a subscription on an archived plan does not block it).

There is no un-archive. The MCP tools are `billing_archive_metric` and `billing_archive_plan`. Rows archived by an older release are gone from the read model (the old projection deleted them) and stay so until foldbase's `POST /admin/rebuild` is run for billing's `metrics` and `plans` projections in each organization's tenant: registering a projection at boot does not re-fold events. See the CHANGELOG.

## Exact unit prices (1.2.0)

A charge is priced in **one** of two ways, never both:

- `unit_amount_cents` — whole cents per unit, as always;
- `unit_price: { amount_cents, per_units }` — an **exact price per N units**: `{ amount_cents: 100, per_units: 21900 }` is 1.00 per 21 900 units
  (RU-minutes). Both integers (`amount_cents` ≥ 0, `per_units` ≥ 1).

*Why this form:* it is exact for any price. A decimal string with at most 12 places cannot hold 1.00 ÷ 21 900 (0.0000456621004566…), so 657 000 units would
be 29.99999… rather than exactly 30.00; a price per N units holds it as the two integers it is, and any decimal price is one of them
(0.0952 per unit is `{ 952, 10000 }`), so there is no decimal-places limit either. `unit_amount_cents` keeps working and a charge that only has it
behaves as before: its stored shape in the log is unchanged, and old plans and events read exactly as before (they answer a `unit_price` of `per_units: 1`).

Charges answer both fields: `unit_price` (exact) and `unit_amount_cents` (the price of ONE unit rounded half up to a cent — a display figure, never used to rate).

**Rating is exact decimal arithmetic** (bigint, no floats): a usage quantity is read as the decimal its text says (0.1 is 0.1), sums and peaks are exact, and
a line is `quantity × amount_cents ÷ per_units`, **rounded half up to whole cents, once**, on the line (0.5 → 1, 1.5 → 2, 2.5 → 3; amounts are never negative).
The total is the base fee plus the rounded lines. The preview (`GET /subscriptions/:ref/rating`) and the close are the same function, so they agree to the cent. A
line beyond 2^53 cents is `422 amount_too_large`, never a silently wrong number.

A rated line answers `unit_price`, `unit_price_text` (`1.00 USD per 21900 ru_minutes`, in the currency's major unit, exact) and `amount_cents`. The **invoice line**
for a price per N units is one line for the rated total — `quantity: 1`, `unit_price_cents` = the rounded total — whose description carries the exact price:
`ru_minutes (657000 sum) @ 1.00 USD per 21900 ru_minutes`. A whole-cent charge is invoiced as before (`quantity`, `unit_price_cents`, description `metric (qty agg)`), except where
invoice-service's own rounding of quantity × price would not land on the cents billing rated (a fractional quantity at a half-cent edge): that line is sent as the rated total too.

## What billing does today about back-dated closes, products and VAT (verified in 1.2.0, not changed)

Stated by `src/__tests__/verify-behavior.test.ts`; none of this was changed in 1.2.0 and each point is open to its own decision.

- **Back-dated closes** (changed in 1.5.0, see [Dates](#dates-invoices-and-usage-150)). A close of one subscription closes **one** period per run and rolls it forward
  **one month**; a close of the organization closes every period that has ended, each its own invoice (`as_of` ahead of the clock reaches only one that has not).
  `force` on a period that has not ended invoices it without rolling (repeating it is skipped as `already_closed`); on a period that ended long ago it is the natural close.
- **Products.** Since 1.4.0 a line carries `product_id` when its plan or charge has one; without one it is as before.
- **VAT.** The plan's price goes to invoice-service **as is** (`50.00` is `unit_price_cents: 5000`): the draft body is `{ customer_id, currency, lines }`, with no tax field, rate or
  inclusive/exclusive flag, and the invoice's total equals its subtotal with no tax. In effect the price is the whole amount invoiced; whether it is VAT-inclusive is not said anywhere.

## Limits as data (1.1.0)

A plan may carry `limits`, and a subscription a `limits_override`: `{ key: integer | null }` with free-form keys
(`^[a-z][a-z0-9_]{0,31}$`, at most 32), a non-negative integer, `null` for unlimited; an absent key says nothing, the
product decides. **billing only stores and answers: it enforces nothing and names no product.**

- Plan: `limits` on `POST /plans` and `PATCH /plans/:ref` (`billing.configure`); the whole map is replaced, `{}` clears it. Answered on every plan (`{}` when none).
- Subscription: `PATCH /subscriptions/:ref` `{ "limits_override": {…} | null }` (`billing.configure`, not `billing.subscribe`: limits are part of the price list); replaced whole, `null`/`{}` clears.
- Every subscription answer carries `limits` = the plan's **current** limits with `limits_override` over them, per key (an override of `null` is unlimited), and `limits_override` itself. There is no snapshot: a plan change applies to its subscriptions at once, and a plan change of the subscription moves the base under its override. A plan that no longer exists contributes none.
- A bad key, a negative or non-integer value, more than 32 keys, or a non-object is `400 bad_limits` and nothing is stored.
- Events: two **new** events, `PlanLimitsSet { limits, at }` and `SubscriptionLimitsSet { limits_override, at }` (the map as a JSON string), not fields of the existing ones, so an edit of a plan's name or charges never touches them. Streams written before have none and read as no limits. A plan created with `limits` writes `PlanCreated` then `PlanLimitsSet` (two events; a crash between leaves the plan without limits, and setting them again repairs it). Not rolled back below 1.1.0: older services refuse the unknown event types.

## The org is resolved, not taken at its word

`X-Org-Id` may name an organization by id, slug or short id (ADR-042 §3). The
org id is also the storage tenant, so taking the header verbatim would give one
organization two sets of plans and two sets of close markers — and a close
marker that cannot be found is a second invoice.

The PDP answers with the scope it resolved, and that canonical id is what this
service stores against.
Resolution is `requireOrg` from `@baseworks/org/hono`, the same middleware the
other services use. A service token (`type: service`) is a plane caller: no
membership is asked and it must name the org by its id.

## Who collects, and what a payment provider owns

How a seller's backend uses this with customers-service and stripe-service end
to end is written down as a contract in
[stripe-service/docs/SELLING.md](../stripe-service/docs/SELLING.md).

A subscription is always opened here first; a payment provider mirrors it and
reports back, it never creates one.

- `collection: invoice` (default) — active at once, billed by `POST /close`.
- `collection: provider` — a paid plan starts `incomplete`; stripe-service
  opens the checkout for it and, on Stripe's webhooks, calls
  `PUT /api/subscriptions/:ref/provider` with the whole current state (linked,
  plan, period, cancel-at-period-end, `active` ⇄ `past_due`, `canceled`).
  Billing records only what differs, at the version it read: a write in
  between (a release) makes the report read again, so it never revives an
  ended subscription. Only the provider's own service may report (`403`
  otherwise; `409 provider_mismatch` for a report naming another provider). The close skips these
  (`provider_collected`), and once linked their plan and end change at the
  provider (`409 managed_by_provider` here).
- **A provider release** (1.6.0). When the provider can no longer see a
  subscription it manages — an org that moved from Stripe test keys to live
  keys: test-mode subscriptions are invisible to live calls and test webhooks
  are ignored — nothing would ever end it, and the customer could not buy
  again. The provider's own service then calls
  `POST /api/subscriptions/:ref/release` `{ reason }`:
  - only a service token (`kind: service`) whose name is the subscription's
    `provider` (`stripe`, or `stripe-service` as the legacy token says it, or a
    name in `BILLING_PROVIDER_SERVICES`).
    People, administrators, API tokens, agents, org keys and every other
    service get `403 forbidden`;
  - `reason` from a closed list, today only `provider_mode_switched`
    (`400 bad_reason`, naming the list);
  - it ends the subscription at once: `status: canceled`, `ended_reason` the
    reason. No invoice, no withdrawal, no refund due — the provider collected.
    Event `SubscriptionReleasedByProvider { reason, provider, provider_ref, by, at }`;
  - already ended: `200`, the subscription as it is, nothing written. No
    `provider_ref`: `409 not_provider_managed` (cancel it instead). It takes
    the close's lock (`409 close_in_progress`);
  - a later report for it does not bring it back (`409 already_canceled`, or
    nothing written if it says `canceled`), and the customer may be subscribed
    again: a new subscription, linked by the provider's next checkout.
- One live (`incomplete | active | past_due`) subscription per customer
  (`409 already_subscribed`, naming it). From an active free plan, a paid
  provider-collected one may open beside it; the free one ends as `upgraded`
  when the payment is reported.
- What to do with a `past_due` customer is the seller's decision; billing only
  reports the status.

## Who may do what

This service decides nothing by role. At boot it tells org-service what its actions ask for (the app `billing`,
`POST /_/apps/register`, retried in the background; until it succeeds everybody is refused), and for each request it
asks org-service, with the caller's own token, which of them the caller has in that organization. Each route names the
one it needs; no route is open by default, and when org-service cannot be asked the answer is `502 authz_unavailable`, not
yes. A permission answer is remembered for a few seconds **per credential** (`credentialKey(principal)`), never per person:
the same person's session, read-only token and agent get different answers.

| Action | Minimum role | Access | For |
|---|---|---|---|
| `billing.read` | viewer | read | reading metrics, plans, subscriptions, usage and ratings |
| `billing.subscribe` | member | write | subscribing a customer, changing a plan, canceling |
| `billing.meter` | member | write | recording usage |
| `billing.configure` | admin | write | the price list: creating, changing and archiving metrics and plans, and their limits (a plan's, a customer's override) |
| `billing.close` | admin | write | closing periods into invoices |
| `billing.subscription.manage` | admin | write | cancelling past the withdrawal window, unlimited cancel-at-period-end changes, settling a refund |
| `billing.refund.read` | admin | read | listing refunds due |
| `billing.invoice.attach` | admin | write | attaching an invoice issued elsewhere to a period (not for service tokens) |

A read-only credential (a read-only API token, an agent or key with read access) can read and never write.

A **service token** is a realm caller acting as itself: org-service is not asked about it. It is **refused the price list and the close** with `403 forbidden` naming the permission (they are an
organization's own decisions, `permit(org, action, { service: false })`), and it alone may report a payment provider's
state on `PUT /api/subscriptions/:ref/provider` — and only the service of the provider that collects that subscription
(1.6.0: before the first link, the provider the report names, which must be one billing knows, `stripe`). Only the managing
provider's own service may release a subscription (`POST /api/subscriptions/:ref/release`).

Elsewhere (1.7.0, workspace ADR 0013 D6) billing checks a service against its own manifest,
`BILLING_ACTIONS[action].services`, locally (`@baseworks/auth/service-callers`):

| Action | Services that may call it as themselves | Why (the callers' code, 2026-12-11) |
|---|---|---|
| `billing.read` | `product` | driptab's billing page and shops read the plans and a customer's subscriptions (`GET /plans`, `GET /subscriptions?customer=`), and its token reaches `GET /subscriptions/:ref` through stripe-service |
| `billing.subscribe` | `stripe`, `product` | stripe-service ends a subscription whose checkout expired unpaid (`POST /subscriptions/:ref/cancel`, `webhook.ts`); driptab subscribes, changes the plan, cancels and resumes |
| `billing.meter` | none | no service meters today |
| `billing.configure`, `billing.close`, `billing.invoice.attach` | none | an organization's own decisions; refused to every service by name, as before |
| `billing.subscription.manage`, `billing.refund.read` | none | an administrator's |

A name matches the caller's `sub` (its client id at auth) when it is the same, when it is the name with `-service`, or
when the realm maps it: `SERVICE_CALLERS=<name>:<client id>,…`. **`product`** is a role, not a name: billing serves
every product, so the realm says which clients are its product backends, `SERVICE_CALLERS=product:driptab` (several:
repeat the entry); it matches nothing else. **1.7.0 does not refuse**: a service call the list does not name is allowed
and logged as one JSON line
`{"level":"warn","event":"service_call_not_listed","service":"billing","caller":…,"action":…,"route":…,"org_id":…,"enforced":false}`,
so a realm sees its real callers first. `ENFORCE_SERVICE_ACTIONS=1` makes it
`403 { error: "forbidden", reason: "service_not_allowed", permission }`; the next major refuses by default. A product's
organization key is a `machine`, not a service: org-service answers for it as before.

**`BILLING_PROVIDER_SERVICES` and `SERVICE_CALLERS` are separate.** The provider routes above are not manifest actions:
`SERVICE_CALLERS` does not open them, and `BILLING_PROVIDER_SERVICES` opens nothing else. A realm whose stripe-service
client id is neither `stripe` nor `stripe-service` sets both, to the same id: `BILLING_PROVIDER_SERVICES=stripe:<id>`
and `SERVICE_CALLERS=stripe:<id>`.

Who is acting is on every event: each emit carries the audit envelope of the request (`auditOf(c, { org_id })`), and the
event's `actor` is `user:<id>`, `agent:<name>@<handle>`, `machine:<key>@<org>` or `service:<name>`.

## Customers and invoices

A subscription references a customer. On create (and on `GET /subscriptions?customer=`) the reference (id, short id or
external id) is resolved against customers-service with `@baseworks/customers` (snake_case options). Closing a period
raises its invoice at invoice-service with `@baseworks/invoice` (`customer_id`, `lines[].unit_price_cents`, then
`document_date` and `due_date`): a draft, then a finalize. Both calls **forward the request's realm token** and the
organization it resolved: an API token never travels past this service. Needs `@baseworks/invoice` 2.0.0 /
invoice-service 2.0.0.

## Env

| Variable | |
|---|---|
| `FOLDBASE_SERVICE_URL` | the shared foldbase |
| `FOLDBASE_TOKEN` | **deprecated (1.7.0), removed in the next major.** A fixed foldbase token. Set: used as before, and the boot logs one deprecation line. Unset: billing asks auth for a token for audience `foldbase` with its own credential (below), renewed before it ends; auth must list its client in `AUTH_SERVICE_AUDIENCES=foldbase=…,billing` (auth-service 2.9.0 or later) and foldbase must verify through auth's JWKS (`FOLDBASE_JWKS_URI`, foldbase 0.6.0) |
| `ORG_SERVICE_URL` | org-service's own address (membership, permissions, registration) |
| `CUSTOMERS_SERVICE_URL` | customers-service (its `/` mount or `/api`) |
| `INVOICE_SERVICE_URL` | invoice-service (its `/` mount or `/api`) |
| `AUTH_URL` | auth-service's API: accepts `bwt_` API tokens (the exchange) and gives this service its own token to register with |
| `BILLING_SERVICE_CLIENT_ID` | the name it registers as; default `billing` |
| `SERVICE_PRIVATE_KEY` | (1.7.0) its key pair's private half (method B, workspace ADR 0013 D4): EC P-256, PKCS#8 PEM or base64 of it, from `keygen service billing` in auth-service, whose public half goes in auth's `AUTH_SERVICE_KEYS`. Set, the secret below is not sent. Needs `AUTH_ISSUER` |
| `BILLING_SERVICE_CLIENT_SECRET` | its secret at auth-service (method A, `AUTH_SERVICE_CLIENTS`); without it or a key pair the service cannot register and everybody is refused. The one credential for registering and its foldbase token |
| `BILLING_PROVIDER_SERVICES` | further service names per payment provider, `stripe:<client id>,…`, when stripe-service's `AUTH_CLIENT_ID` is neither `stripe` nor `stripe-service`; only these report a provider's state or release (1.6.0). Unchanged in 1.7.0, and separate from `SERVICE_CALLERS` |
| `SERVICE_CALLERS` | (1.7.0) `<name>:<client id>,…`: `product:<client id>` for the realm's product backend (driptab: `product:driptab`), and a calling service whose client id is neither its name nor `<name>-service`; the same value in every service |
| `ENFORCE_SERVICE_ACTIONS` | (1.7.0) `1`: refuse a service call `BILLING_ACTIONS` does not list (403). Unset: allow and log `service_call_not_listed` |
| `BILLING_PERMISSION_CACHE_SECONDS` | how long a permission answer is kept; default 15 |
| `BILLING_SELF_CANCEL_DAYS` | days after the start a member may cancel at once; default 14, 0 never |
| `BILLING_REFUND_DAYS` | days after the start an immediate cancel waives the fee and records a refund; default 14, 0 never |
| `BILLING_WITHDRAWAL_COOLDOWN_DAYS` | how long before a customer has that again; default 365, 0 none |
| `BILLING_CANCEL_TOGGLES_PER_PERIOD` | non-admin changes of cancel-at-period-end per period; default 3 |
| `APP_PUBLIC_URL` | the origin it tells org-service it lives at (optional) |
| `KV_CACHE_URL` / `BILLING_KV_BINDING` | optional `redis://…` cache for the period-close lock — absent, close still runs (marker idempotency holds), just without the extra guard |
| `PORT` | default 3000 |

## Stored events

Payload fields are snake_case since 0.4.0 (`customer_id`, `base_amount_cents`, `short_id`, `current_period_end`, …), and so
are the charges inside a plan's `charges` JSON (`metric_code`, `unit_amount_cents`). Events written before are camelCase and
stay so in the log: foldbase reads a snake_case path from a camelCase payload, and the store reads old charges. **A release
that writes snake_case cannot be rolled back**: 0.3.x reads the new events as if their fields were missing. Deploy it after
foldbase 0.5.1 (the version with the fallback), after org-service (which must know how to register apps) and after
invoice-service 0.3.0 (the period close sends it snake_case).

## MCP tools

`@baseworks/billing/mcp` exports `billingTools()` for an MCP server built with `@baseworks/mcp` (`billing_list_metrics`,
`billing_list_plans`, `billing_get_plan`, `billing_list_subscriptions`, `billing_get_subscription`, `billing_list_usage`,
`billing_list_subscription_invoices`, `billing_attach_subscription_invoices`,
`billing_rate_subscription`, `billing_create_subscription`, `billing_change_plan`, `billing_cancel_subscription`,
`billing_resume_subscription`, `billing_list_refunds`, `billing_settle_refund`, `billing_record_usage`, `billing_create_metric`, `billing_create_plan`, `billing_update_plan`, `billing_archive_metric`, `billing_archive_plan`, `billing_set_plan_limits`, `billing_set_subscription_limits`, `billing_close_periods`). See
the [client README](./clients/ts/README.md). mcp-service has not composed them yet.

## Tests

`pnpm test`: the principal matrix (every write route × every kind of principal, refused writes store nothing), the audit
envelope per kind, old-shaped events beside new ones, the surfaces and permission cache, the source grep, and
`src/__tests__/e2e/realm.e2e.test.ts`: real auth, iam, org, customers and invoice in one process. Since 1.7.0 that
foldbase (the Go binary) verifies through auth's JWKS only (`FOLDBASE_REQUIRE_JWKS=1`; auth is also served on a local
port for it), and billing has no `FOLDBASE_TOKEN`: it gets its foldbase token from auth, once with its client secret and
once (a second billing) with a key pair, and foldbase refuses a realm-audience token, a session and an HS256 one. The
unit suite verifies tokens through a local JWKS (`@baseworks/auth/testing`); its foldbase still runs on its own HS256
secret (foldbase's standalone mode). `service-callers.test.ts` covers the D6 list, stage 1's log, enforcement, and
`BILLING_PROVIDER_SERVICES` beside `SERVICE_CALLERS`.

## Run

From the workspace root: `just start billing` (see the workspace
[README](../../README.md)). A container image is built with this repo's own
justfile — `just build-docker <tag>` → `ghcr.io/dotlabshq/billing-service:<tag>` — but the
local cluster manifests in `deploy/local` do not carry this service yet; only
auth, org and iam are published there.

## CI, images and releases (this repo on its own)

GitHub runs `.github/workflows/ci.yml` on every push and PR, without the monorepo:
`.github/scripts/standalone-deps.mjs` rewrites the `workspace:` deps of the checkout to
their published npm versions (one version per `@baseworks` package), the service uses
the client of the same commit, and the tests run against foldbase built from
`dotlabshq/foldbase` at the commit in `FOLDBASE_REF`. The e2e needs the private sibling
services and runs only in the monorepo. The `image` job builds `Dockerfile` (which builds
from this repo alone, as the non-root user `svc`, with no npm, npx, corepack or yarn at
runtime) and fails on a HIGH or CRITICAL vulnerability that has a fix. Since 1.7.0 the
service needs `@baseworks/auth` 3.0 and `@baseworks/foldbase` 0.3, so the standalone install
and image build fail until those are published to npm. `Dockerfile.workspace` builds from
the monorepo root with the same hardening.

`@baseworks/billing` is published by `.github/workflows/release.yml` on a tag
`client-v<version of clients/ts/package.json>`, with npm trusted publishing and
provenance (no npm token). Dependabot proposes minor and patch updates only. Report
vulnerabilities as `SECURITY.md` says.
