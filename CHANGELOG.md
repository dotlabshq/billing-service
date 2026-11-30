# Changelog

billing-service and `@baseworks/billing` are versioned together (one number, both packages).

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
