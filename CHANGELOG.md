# Changelog

billing-service and `@baseworks/billing` are versioned together (one number, both packages).

## 1.9.2

- The node:22-alpine base image moves to digest `83d923b`.
- No change to the service.

## 1.9.1

- The image upgrades busybox (CVE-2026-124747 in the base image's 1.38.0-r9). No change to the service.

## 1.9.0

Yearly plans. A minor: monthly plans and subscriptions are unchanged. Client `@baseworks/billing` 1.7.0.

- **`interval: "yearly"`** on `POST /plans` (and `billing_create_plan`); `GET /plans` answers it. A plan's interval is
  fixed once it exists. The base fee is the price of a period: of a year on a yearly plan.
- **A yearly period is a calendar year** from the day the subscription starts, at the same time of day (`addYear`). A
  start on 29 February runs to 28 February in a common year and comes back to the 29th in a leap year.
- **A subscription carries its interval** (`interval` on the subscription; NULL on rows from before, read as monthly),
  taken from its plan when it is made. Renewal at the close, a fee in advance, cancel at the period's end and the
  withdrawal's refund work on the year; a provider's yearly period is stored as reported.
- A yearly subscription takes `start_date` (the year that contains now is the first period, as for months), not
  `billing_anchor_day`, which is a day of the month: `400 bad_anchor`.
- Moving between a monthly and a yearly plan is refused, `409 interval_mismatch`: end the subscription and start one
  on the other plan. Between two plans of the same interval nothing changes.
- Usage charges on a yearly plan are rated over the year and billed at its close.

## 1.8.1

- **The image says its own version.** `/.well-known/service` answered `"version": "0.0.0"`, because the image did not
  hold the service's `package.json`; it does now.
- **`/openapi.yaml` is served from the image.** It answered 404 for the same reason.
- CI and the image release start the image and check both before it is pushed.
- Dependency updates since 1.8.0: `@hono/zod-validator` 0.9.1, `ioredis` 5.11.1.

## 1.8.0

Workspace ADR 0014 and Flect RFC-0023: inside a realm a service is reached by its name. A minor: a
deployment that sets its addresses keeps working unchanged. The client `@baseworks/billing` is unchanged.

**Needs:** `@baseworks/auth` 3.1.0.

- **The image defaults the other services to their names**: `AUTH_SERVICE_URL=http://auth:3000`, `ORG_SERVICE_URL=http://org:3000`, `CUSTOMERS_SERVICE_URL=http://customers:3000`, `INVOICE_SERVICE_URL=http://invoice:3000`, `FOLDBASE_SERVICE_URL=http://foldbase:3001`. In a compose file
  and in a Flect scope (RFC-0023) the service name is the host name, so a realm sets no addresses. Any of them
  can still be set; a value that is present but empty means that service is not there.
- **auth's settings have defaults** (from `@baseworks/auth` 3.1): `AUTH_URL` is `<AUTH_SERVICE_URL>/api`,
  `AUTH_JWKS_URI` is under it, `AUTH_ISSUER` is `APP_PUBLIC_URL`. Set `APP_PUBLIC_URL`, or the issuer is not
  checked (a warning at boot says so).

- Tried locally in containers on 2026-12-14 with no address settings at all.

## 1.7.0

Workspace ADR 0013, step 3, stage 1: no shared secret in billing-service, its foldbase token from auth, and service
callers named per action. A minor: billing has registered with client credentials since 0.x (every realm on record gives
it `BILLING_SERVICE_CLIENT_SECRET`: driptab's `infra/realm`); what is deprecated goes in the next major. The client
`@baseworks/billing` is unchanged (1.6.0).

**Needs:** `@baseworks/auth` 3.0 (realm tokens are verified through `AUTH_JWKS_URI` only); org-service 0.12 or later
(the manifest now carries `services`). Only without `FOLDBASE_TOKEN`: auth-service 2.9.0 or later listing billing's
client for the foldbase audience (`AUTH_SERVICE_AUDIENCES=foldbase=…,billing`), and foldbase 0.6.0 verifying through
auth's JWKS (`FOLDBASE_JWKS_URI`, `FOLDBASE_JWT_ISSUER`). Only with `SERVICE_PRIVATE_KEY`: auth-service 2.10.0 with
billing's public key in `AUTH_SERVICE_KEYS`.

- **Identity.** `billingIdentity()` (`src/lib/org.ts`) builds the one credential through `serviceIdentity()` of
  `@baseworks/auth/service-token`: `AUTH_URL`, `BILLING_SERVICE_CLIENT_ID` (default `billing`), and
  `SERVICE_PRIVATE_KEY` (a key pair, method B; needs `AUTH_ISSUER`) when set, else `BILLING_SERVICE_CLIENT_SECRET`
  (method A), as before. The same credential registers the actions with org-service and gets the foldbase token. No
  code reads `JWT_SECRET` (a test checks); the README's "only in a realm still on the shared secret" row is gone.
  Without an identity the service still starts and everybody is refused until one is given, as before.
- **foldbase token.** `FOLDBASE_TOKEN` is **deprecated**: set, it is used as before and the boot logs one line saying
  so. Unset, billing asks auth for a token for audience `foldbase` with the same credential, per request through the
  foldbase client and renewed before it ends (five minutes at most).
- **Boot.** The projections are registered with foldbase in the background, retried (1 s doubling to 30 s) until it
  works, instead of awaited before serving: a realm starts in no fixed order and auth may not be up yet. Until then
  the API answers `503 { error: "not_ready" }` with `Retry-After: 5`, never a 500. `/healthz` stays 200 (liveness) and
  adds `ready: true|false`; the new `/readyz` answers 200 when ready and the same 503 before.
- **Service callers (ADR 0013 D6).** A service calling as itself is no longer passed on every action it was before
  (`subscribe`, `meter`, `read`, …). Each action in `BILLING_ACTIONS` names who may: `billing.read` names `product`;
  `billing.subscribe` names `stripe` (ending a subscription whose checkout expired unpaid) and `product`; the others
  name nobody. `product` is the realm's product backend (today driptab's api acting as itself for its billing page and
  shops) and matches only what the realm maps to it (`SERVICE_CALLERS=product:driptab`). billing decides it locally,
  asking nobody. A name matches the caller's client id, the name with `-service`, or a realm mapping
  `SERVICE_CALLERS=<name>:<client id>,…`. **Stage 1:** a call the list does not name is still allowed, and logged as
  one JSON line `event: service_call_not_listed` (`caller`, `action`, `route`, `org_id`). `ENFORCE_SERVICE_ACTIONS=1`
  refuses it: `403 { error: "forbidden", reason: "service_not_allowed", permission }`. The next major refuses by
  default. The price list, the close and the invoice attach stay refused to every service as before (`service: false`).
  The manifest sent to org-service carries the same `services`.
- **`BILLING_PROVIDER_SERVICES` is unchanged.** The provider routes (`PUT /subscriptions/:ref/provider`,
  `POST /subscriptions/:ref/release`) are not manifest actions and `SERVICE_CALLERS` does not reach them: only the
  service of the provider that collects the subscription may call them, named `stripe`, `stripe-service`, or as
  `BILLING_PROVIDER_SERVICES=stripe:<client id>` says, exactly as in 1.6.0. A realm whose stripe client id is neither
  name sets both: `BILLING_PROVIDER_SERVICES=stripe:<id>` for the provider routes and `SERVICE_CALLERS=stripe:<id>` for
  `billing.subscribe` (a test checks that a `SERVICE_CALLERS` mapping alone does not open the provider routes).
- **Removed in the next major** (not now): `FOLDBASE_TOKEN`; allowing an unlisted service call.
- Tests: tokens are ES256, verified through a local JWKS (`@baseworks/auth/testing`); the realm e2e boots foldbase
  0.6.0 with `FOLDBASE_REQUIRE_JWKS=1` against the real auth-service and gives billing no `FOLDBASE_TOKEN`: billing
  reads and writes with a token from auth, once on a client secret and once (a second billing) on a key pair, and
  foldbase refuses a realm-audience token, a session and an HS256 one. Scenario 7 shows stripe metering usage logged as
  not listed.

## 1.6.1

- Security: hono 4.13.24, @hono/node-server 1.19.19; advisories GHSA-h7mg-cq63-vhpq (RegExpRouter skips wildcard middleware), GHSA-4m76-xfj5-7975 (`mount()` bypass), GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-hxh3-vqpv-xpqv, GHSA-5r4p-p66f-jhc7, GHSA-3gg2-335m-rxc6 (hono); GHSA-jpvv-r467-5p4w (@hono/node-server, backslash as a path separator). No API change; a request whose path holds a raw backslash is now answered 400.

## 1.6.0 — 2026-12-10

A payment provider's own service may end a subscription it manages but can no longer see. Additive. **No rollback once
1.6.0 has written `SubscriptionReleasedByProvider`**: an earlier release does not know the event and would fold the
subscription as still live.

### Added
- `POST /subscriptions/:ref/release` `{ reason }`: the service of the provider that manages the subscription (its
  `provider`; `stripe` or `stripe-service` for `stripe`) ends it at once without a report of its own, for an org that
  moved from Stripe test keys to live keys. `reason` is from a closed list, `provider_mode_switched` (`400 bad_reason`).
  Everyone else — people, administrators, API tokens, agents, org keys, other services — is `403 forbidden`. No invoice,
  no withdrawal handling, no `RefundDue`. The answer is the subscription, `status: canceled`, `ended_reason` the reason.
  Already ended: `200`, nothing written. No `provider_ref`: `409 not_provider_managed`. Takes the close's lock.
- Event `SubscriptionReleasedByProvider { reason, provider, provider_ref, by, at }` (`by`: the service's actor).
- Client `releaseSubscription(ref, reason)` and type `ReleaseReason`. No MCP tool and no CLI command: a service-only route.

### Fixed
- **A provider report racing a release no longer revives the subscription.** `PUT /subscriptions/:ref/provider` read the
  row once and wrote each event at a freshly read version, so a release committed in between was followed by
  `SubscriptionPeriodRolled` / `SubscriptionStatusChanged`, un-canceling it. Each write is now made at the version read
  before the row; a conflict reads the row again and decides again (`409 already_canceled` for an ended one; `409
  conflict` after 3 tries).

### Changed
- **Only the provider's own service reports its state.** `PUT /subscriptions/:ref/provider` took any service token, so
  any realm service could end a provider-linked subscription by reporting `canceled`. The caller must now be the service
  of the subscription's `provider` (`stripe` or `stripe-service`); before the first link, of the provider the report
  names, which must be one billing knows (`stripe`). Otherwise `403 forbidden`, nothing written. A report naming another
  provider than the linked one is `409 provider_mismatch`. stripe-service's reports and checkout link pass unchanged.
- `BILLING_PROVIDER_SERVICES` (`stripe:<client id>,…`): further names for a provider's service, for a stripe-service whose
  `AUTH_CLIENT_ID` is neither `stripe` nor `stripe-service`. **Set it before deploying 1.6.0 if that is so**, or its reports
  are refused. Applies to the release too.

### Unchanged
- A provider's later report for a released subscription does not revive it (`409 already_canceled`; a `canceled` report
  writes nothing). The customer may be subscribed again.
- `POST /subscriptions/:ref/cancel` still refuses a provider-linked subscription (`409 managed_by_provider`) for everyone.

## 1.5.0 — 2026-12-04

Workspace [ADR 0010](../../docs/adr/0010-document-dates-and-numbers.md), step 3: the invoices billing raises have a
business date, and usage is filed by when it happened. **Needs invoice-service ≥ 2.0.0, deployed first** (a 1.x service
ignores `document_date` and answers no `display_number`). **No rollback once 1.5.0 has written `occurred_at`.**

### Added
- `POST /usage` takes `occurred_at` (epoch ms, or an ISO instant with a zone; default now, at most 5 minutes ahead:
  `400 occurred_at_in_future`). `GET /usage` answers it and takes `from` / `to` (epoch ms, ISO instant or a UTC day),
  compared with it. A reading recorded before 1.5.0 answers, and is filtered by, the time it was recorded.
- `POST /close` takes `due_date` (`YYYY-MM-DD`). `due_at` (epoch ms, read as its UTC day) is still accepted, not together
  with it.
- Close results have `display_number` and, when refused, `message`; `?expand=invoice` answers `display_number`.
- Client (`occurred_at`, `listUsage({ from, to })`, `due_date`), CLI (`usage record --occurred-at`, `usage ls --from --to`,
  `close --due-date`) and MCP (`billing_record_usage` `occurred_at`, `billing_list_usage` `from` / `to`,
  `billing_close_periods` `due_date`; `due_at` deprecated). `@baseworks/billing` depends on `@baseworks/core` ^0.6.0.

### Changed
- **Invoices are dated by what they are for, never before their series' latest** (D8): `document_date` is the later of the
  day the invoice belongs to (a period close: the period's last day; a fee in advance: its first day; an immediate cancel:
  the cancel day) and the series' latest `document_date`; never after today (a forced close before the period ended is
  dated today). billing finalizes with the day it belongs to and, on `409 date_before_series`, finalizes the same draft
  again with the refusal's `latest_document_date`, at most 3 times. A moved invoice has `metadata.date_shifted_from`
  (the day it belonged to), and the close entry `date_shifted_from` (`fee_date_shifted_from` for a next period's fee on
  its own invoice). billing sends `document_date` and `due_date`, no longer `due_at`.
- Invoice metadata has `billing_period_end` beside `billing_period_start`.
- **A close over the whole organization closes every ended period, oldest first**, not one per subscription, so it never
  dates backwards. A close of one named subscription still closes one period, its oldest.
- If a date still cannot be had (other invoices took later ones on all 4 attempts, or the series holds a date after today,
  from before invoice 2.0), that subscription is skipped with `date_before_series`: no close marker or fee marker, no roll,
  the others go on, and a later run tries again. An immediate cancel answers the `409` and cancels nothing. invoice-service
  keeps that one unfinalized draft.
- A `due_date` before the day an invoice belongs to skips it (`due_before_document_date`) and drafts nothing; one before the
  day the series moves it to skips it too, leaving the draft.
- **The usage period is chosen by `occurred_at`.** A closed period, one before the current period, and a period closed by
  `force` refuse (`409 period_closed`); `400 occurred_before_start`; `409 subscription_ended` after the end of one set to
  cancel at period end. Usage sent after a period ended now goes into the following period unless `occurred_at` says it
  happened earlier. A repeated `transaction_id` still answers the reading it made, closed period or not.

## 1.4.0 — 2026-12-01

Billing anchor and start date (tallyroll B2), included usage, the fee in advance and `product_id` on invoice lines
(greenbar items 1, 2, 4), cancel at period end and the plan code rule. Events and requests are additive; **two behaviours
change** (see Changed).

### Added
- `POST /subscriptions` takes `billing_anchor_day` (1-31) or `start_date` (`YYYY-MM-DD`, not in the future), invoice
  collection only. Periods run from anchor to anchor (a short month clamps, the anchor does not drift). **All times are
  UTC**; a UI converts for the viewer. A short first period's fee is prorated by days. A past start date invoices no past period; its months, and up to 60 before it, take attached invoices.
- Plans: `included_usage_cents`, `bill_base: 'arrears' | 'advance'`, `product_id`. Charges: `draws_on_included`
  (default true), `product_id`. Included usage is split pro rata; only the overage is invoiced.
- Advance: the first fee is invoiced when the subscription starts (`warning` in the answer if that fails), then each close
  invoices the ended period's usage and the next period's fee on one invoice. The invoices list has `kind: 'fee'`.
- `product_id` is put on every invoice line billing raises. It is not checked against a catalog.
- `POST /subscriptions/:id/cancel` takes `at_period_end` (invoice collection); `POST /subscriptions/:id/resume` undoes it
  before the period ends. A non-admin may set or undo it 3 times a period (`429 too_many_changes`).
- **Withdrawal:** an immediate cancel within 14 days of the start charges no fee for the days used (usage still is), and a
  fee invoiced in advance is recorded as `RefundDue`. billing refunds nothing: `GET /refunds`, `POST /refunds/:id/settle`
  (`RefundSettled`). Once per customer per 365 days.
- New actions `billing.subscription.manage` and `billing.refund.read` (admin). Settings `BILLING_SELF_CANCEL_DAYS`,
  `BILLING_REFUND_DAYS`, `BILLING_WITHDRAWAL_COOLDOWN_DAYS`, `BILLING_CANCEL_TOGGLES_PER_PERIOD`.
- MCP `billing_resume_subscription`, `billing_list_refunds`, `billing_settle_refund`; CLI `subscriptions resume`,
  `refunds ls | settle`.
- Ratings answer `covered_cents`, `advance_fee_cents`, `proration`, `included_usage_cents`, and `covered_cents` /
  `overage_cents` per line. `PeriodClosed` records `usage` per metric (total, covered, overage).
- Client, CLI (`--anchor-day`, `--start-date`, `--included`, `--bill-base`, `--product`, `--flat-charge`,
  `--charge-product`, `cancel --at-period-end`) and MCP tools take the new fields.

### Changed
- **An immediate cancel of an invoice-collected subscription now invoices**: the current period up to today (fee by days,
  plus usage; no fee inside the withdrawal window), after any ended period never closed. If the invoice cannot be raised
  nothing is canceled (`502 invoice_failed`). It takes the close's lock (`409 close_in_progress`).
- **A downgrade waits for the period to end** (invoice collection): a plan with a lower base price, or another currency,
  is kept as `pending_plan_id` / `pending_plan_code` / `pending_plan_at` and applied when the period rolls; the current
  period is rated, limited and invoiced on the old plan. Equal or higher applies at once, as before.
  `effective: 'now'` (`billing.subscription.manage`; CLI `--now`) applies a downgrade at once. The change now takes the
  close's lock (`409 close_in_progress`). Event `SubscriptionPendingPlanSet`.
- **Cancelling at once is a member's only inside the withdrawal window**; later, or inside the cooldown, it takes
  `billing.subscription.manage` (`403`). A service token counts as a member. Provider-collected subscriptions are unchanged.
- **New plan codes are checked**: `^[a-z0-9][a-z0-9_-]{1,39}$` and not shaped like a short id (`400 bad_code`). Existing
  codes keep working.
- An attach is refused for a period whose fee billing invoiced in advance. For an anchored subscription an attach date is
  a UTC date, and the months before its first period run from anchor to anchor.

### Upgrade notes
- Deploy billing-service before the MCP host takes this client: an older service **silently ignores** the new fields.
- New read models `fees` and `refunds` and new columns, registered at boot; no rebuild. The two new actions are
  registered with org-service at boot.
- **No rollback once a plan or subscription uses a 1.4.0 field**: an older service bills usage without the included amount,
  bills an advance fee a second time at close, and does not end a subscription canceled at period end.

## 1.3.0 — 2026-12-01

A subscription's invoices (tallyroll B1), the month-end clamp, and paged lists. Additive.

### Added
- `GET /subscriptions/:id/invoices`: `{ period_start, period_end, invoice_id, total_cents, currency, kind: 'close' | 'attached' }`, newest period first. `?expand=invoice`
  adds `number`, `number_text` and `payment_status` from invoice-service with the request's token; a row it cannot answer for is marked `invoice_unavailable`.
- `POST /subscriptions/:id/invoices` `{ invoice_id, period_start }` attaches an invoice issued elsewhere to a period (event `PeriodInvoiceAttached`). New permission
  `billing.invoice.attach` (admin, write; refused to service tokens). `period_start` names a period billing closed, the current one, or a historical one (below): epoch ms is its start, a UTC date picks the period containing it. The invoice
  must exist, be neither draft nor void, and be the subscription's customer's. One invoice per period (`409 period_already_invoiced`). There is no detach.
- **Historical attach:** an invoice can also be attached to a month before the subscription's first period: whole calendar months stepped back from its start on its
  day, clamped to the month end (a Mar 31 start has Feb 28–Mar 31, Jan 31–Feb 28, …), at most 60. Billing never closes or invoices those months. `unknown_period`
  names the earliest attachable start (`earliest_period_start`).
- The close raises no invoice for a period with an attached one (total 0, reason `invoice_attached`); the rating preview says `invoice_attached` and totals 0.
- Invoices billing creates carry `metadata: { billing_subscription_id, billing_period_start }`.
- `PeriodClosed` records `period_end`.
- Paging: `limit` (1-500) and `offset` on `/metrics`, `/plans`, `/subscriptions`, `/usage` and a subscription's invoices, answering `next_offset`. Without them the
  lists answer as before. Client: `limit`/`offset` options and `list…Page` methods. Usage is paged by the database; the other
  lists are cut by the service (of at most 10 000 rows).
- MCP: `billing_list_subscription_invoices`, `billing_attach_subscription_invoices`; every `billing_list_*` tool takes `limit` and `cursor` and returns `next`.
- CLI: `billing subscriptions invoices <ref> [--expand]`, `billing subscriptions attach <ref> <period_start=invoice...>`.

### Fixed
- **Month-end overflow**: a period starting Jan 31 ended Mar 3. It now ends on the month's last day, and the cycle returns to the day the subscription started
  (Jan 31 → Feb 28 → Mar 31). A subscription that had already drifted stays on the day it is on. Months are counted in UTC.

### Upgrade notes
- Deploy billing-service before the MCP host takes this client: against an older service the list tools answer everything with `next: null`.
- The new action `billing.invoice.attach` is registered with org-service at boot.
- Two read models are new or wider (`attachments`, `closes.period_end`); closes written earlier show the end `setMonth` gave them.
- Moved to 1.4.0: billing anchor and start date, included usage, the fee in advance, `product_id`, cancel at period end for invoice collection, the plan code rule.

## 1.2.1

- `@baseworks/billing` takes `@baseworks/mcp` 0.3.0: every `billing_*` MCP tool refuses an unknown argument, top-level and nested,
  with a "did you mean" message, where it used to drop it. No API or tool change otherwise; the service code is unchanged.

## 1.2.0 — 2026-11-21

From tallyroll's first real use (request `2026-11-21-tallyroll-first-use-findings`, items 2, 3 and part of 5). Additive; releases from here cannot be
rolled back below 1.1.0 (older services do not read the new projection state or charge shape).

### Added
- **Archiving meters and plans from the agent.** MCP tools `billing_archive_metric` and `billing_archive_plan` (write, `billing.configure`); `include_archived` on the
  plan and metric lists (HTTP, client, MCP); `archived` on metric and plan answers; client `archiveMetric` / `archivePlan`.
- **Exact unit prices.** A charge may carry `unit_price: { amount_cents, per_units }` (an exact price per N units) instead of `unit_amount_cents`; 1.00 per 21 900 units
  is `{ 100, 21900 }`. Charges answer both `unit_price` and `unit_amount_cents`; rated lines gain `unit_price` and `unit_price_text`. CLI: `--charge metric:price/per_units`.
- MCP `billing_create_plan` / `billing_update_plan` inputs and descriptions take the new charge form.
- `CHANGELOG.md`.

### Changed
- **Archiving no longer deletes the read-model row** (`MetricArchived`, `PlanArchived` now set `archived`). An archived metric or plan is hidden from lists and refused on
  anything new (`metric_archived`, `plan_archived`), cannot be edited, keeps its code, and **is still rated, closed and invoiced on the subscriptions that have it** — a
  subscription on an archived plan used to fail its close with `plan_not_found`.
- A metric a live plan still charges for cannot be archived: `409 metric_in_use`, naming the plans.
- **Rating is exact decimal arithmetic** (bigint, no floats): quantities are read as the decimal their text says, and each line total is rounded **half up** to whole cents
  once. The preview and the close are the same function. For whole-cent prices the result is what it was, except at half-cent edges a double could not hold
  (1.005 × 100 cents was 100.49999999999999 → 100, is now 101).
- Invoice lines for a price per N units (and for a whole-cent line that invoice-service would round differently) are one line for the rated total, with the exact price in the description.
- Lines are sent to invoice-service with `unit_price_cents` (snake_case), no longer through the deprecated alias.

### Verified, not changed (see the service README and `src/__tests__/verify-behavior.test.ts`)
- A close handles one period per subscription per run (back-dated subscriptions catch up one run per period); `force` does not roll an unended period; usage recorded today lands in the current period even if long over.
- Subscription invoice lines carry no catalog product reference.
- The plan's price is sent to invoice-service as is: no tax field, rate or inclusive/exclusive flag; the invoice has no tax.

### Upgrade notes
- A plan or metric archived by an older release has no row in the read model, because the old projection deleted it. Registering the new projection at boot does **not** re-fold
  existing events (foldbase has no migration or rebuild on `putProjection`; it has `POST /admin/rebuild`, per tenant). To bring those rows back as `archived: true` — and to let a
  subscription still on such a plan be rated and closed again — run foldbase's rebuild for billing's projections (`metrics`, `plans`) in each organization's tenant after deploying 1.2.0.
  Not done or tested here; do it on a copy first. Until then, such a plan behaves as before 1.2.0.
- `code_taken` now also covers the code of an archived metric or plan (it used to be free again after archiving).

## 1.1.0 — 2026-11-16
Plan limits as data: `limits` on plans, `limits_override` on subscriptions, `PATCH /subscriptions/:ref`, MCP set tools, events `PlanLimitsSet` / `SubscriptionLimitsSet`.

## 1.0.0 — 2026-11-15
The first major on the November 2026 realm: `/api`, permissions from org-service, the audit envelope, snake_case on the wire, MCP tools (0.4.0 → 1.0.0).
