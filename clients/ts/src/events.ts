import { z } from 'zod'
import { defineAggregate } from '@baseworks/foldbase'

/**
 * Event catalogs for billing-service (the billing product core) — the config
 * layer this slice: `metric` (a billable metric definition) and `plan` (a plan
 * with per-metric charges). Later slices add `subscription` and `usage`.
 *
 * MONEY IS INTEGER CENTS (never a float). Optional strings default to `''` and
 * JSON blobs are serialized, keeping foldbase columns stable. Tenant = org id.
 *
 * Payload fields are snake_case (0.4.0). Events written before are camelCase
 * (`shortId`, `baseAmountCents`, `customerId`, …) and stay so in the log:
 * foldbase reads a snake_case path from a camelCase payload when the snake_case
 * key is absent, so the projections fold both. The `charges` JSON inside a plan
 * event is the same: old charges carry `metricCode` and `unitAmountCents`; the
 * service reads both.
 */

// ── metric ──────────────────────────────────────────────────────────────────
// How usage is aggregated over a period. `count` ignores the event quantity;
// `sum` adds it; `max` takes the peak.
export const Aggregation = z.enum(['count', 'sum', 'max'])
export type Aggregation = z.infer<typeof Aggregation>

export const MetricEvents = defineAggregate('metric', {
  MetricCreated: z.object({
    code: z.string().min(1),       // unique per org, referenced by charges + usage
    name: z.string().min(1),
    aggregation: Aggregation,
    unit: z.string(),              // display unit, e.g. 'requests', 'GB'
    short_id: z.string().min(1),
    at: z.number().int(),
  }),
  MetricUpdated: z.object({
    name: z.string().min(1),
    aggregation: Aggregation,
    unit: z.string(),
    at: z.number().int(),
  }),
  MetricArchived: z.object({ reason: z.string().optional() }),
})

// ── plan ────────────────────────────────────────────────────────────────────
// A plan = a recurring base fee + usage charges. A charge is standard per-unit
// pricing on a metric: `unit_amount_cents` per aggregated unit. Charges are carried
// as a serialized JSON array (foldbase single-model); the service rates them.
// `yearly` (billing 1.9.0): a period is a calendar year from the day the subscription started.
export const Interval = z.enum(['monthly', 'yearly'])
export type Interval = z.infer<typeof Interval>

/** When a plan's base fee is invoiced: `arrears` (at the close of the period, the default) or `advance` (when it opens). */
export const BillBase = z.enum(['arrears', 'advance'])
export type BillBase = z.infer<typeof BillBase>

// The 1.4.0 plan fields. Written only when they are not the default, so a plain plan's events look as before; an event
// without them folds to NULL, which reads as the default (included 0, arrears, no product).
const PlanExtras = {
  included_usage_cents: z.number().int().optional(),
  bill_base: BillBase.optional(),
  product_id: z.string().optional(),
}

export const PlanEvents = defineAggregate('plan', {
  PlanCreated: z.object({
    code: z.string().min(1),        // unique per org
    name: z.string().min(1),
    currency: z.string().length(3),
    interval: Interval,
    base_amount_cents: z.number().int(),  // recurring base fee (0 = usage-only)
    charges: z.string(),                // JSON: [{ metric_code, unit_amount_cents }]
    short_id: z.string().min(1),
    ...PlanExtras,
    at: z.number().int(),
  }),
  PlanUpdated: z.object({
    name: z.string().min(1),
    base_amount_cents: z.number().int(),
    charges: z.string(),
    ...PlanExtras,
    at: z.number().int(),
  }),
  // The plan's limits (1.1.0): a JSON object { key: integer | null } as a string, '{}' for none. A plan's own
  // event rather than a field of PlanCreated/PlanUpdated, so an edit of the name or the charges never touches
  // them and an old event (which has no limits) folds to none.
  PlanLimitsSet: z.object({ limits: z.string(), at: z.number().int() }),
  PlanArchived: z.object({ reason: z.string().optional() }),
})

// ── subscription ──────────────────────────────────────────────────────────────
// A customer on a plan, billed each period. The current period bounds are carried
// on the row so period-close (F4d) knows what to bill and can advance them.
// `customer_name` / `plan_code` are snapshots for display (ADR-008: reference by id).
//
// `incomplete` — opened for a plan a payment provider collects, not paid yet;
// `past_due` — the provider could not collect a renewal and is retrying.
// Both are set only by the provider path; an invoice-collected subscription is
// `active` from the start and billed at period close.
export const SubscriptionStatus = z.enum(['incomplete', 'active', 'past_due', 'canceled'])
export type SubscriptionStatus = z.infer<typeof SubscriptionStatus>

// Who collects the money: `invoice` — this service, at period close (the
// default, and the only behaviour before payment providers); `provider` — a
// payment provider (stripe-service) charges the customer and reports back.
export const Collection = z.enum(['invoice', 'provider'])
export type Collection = z.infer<typeof Collection>

export const SubscriptionEvents = defineAggregate('subscription', {
  SubscriptionCreated: z.object({
    customer_id: z.string().min(1),
    customer_name: z.string(),
    plan_id: z.string().min(1),
    plan_code: z.string(),
    currency: z.string().length(3),
    current_period_start: z.number().int(),
    current_period_end: z.number().int(),
    started_at: z.number().int(),
    short_id: z.string().min(1),
    // Required from now on, but absent on events written before payment
    // providers existed; those fold to NULL and are read as `active` /
    // `invoice`, which is what those subscriptions were.
    status: z.enum(['incomplete', 'active']),
    collection: Collection,
    // An anchored subscription (1.4.0): its periods run from anchor day to anchor day, in UTC. Absent otherwise.
    billing_anchor_day: z.number().int().optional(),
    // The plan's interval when it is not monthly (1.9.0): a yearly subscription's periods are years. Absent: monthly.
    interval: Interval.optional(),
    at: z.number().int(),
  }),
  // Advance to the next period (period-close, F4d).
  SubscriptionPeriodRolled: z.object({
    current_period_start: z.number().int(),
    current_period_end: z.number().int(),
    at: z.number().int(),
  }),
  SubscriptionCanceled: z.object({
    reason: z.string(),
    // Set when this cancel used the customer's withdrawal right (1.4.0): the cooldown counts from here.
    withdrawn_at: z.number().int().optional(),
    at: z.number().int(),
  }),
  // The provider that manages a subscription ended it without a report of its own (1.6.0): it can no longer see the
  // subscription (`provider_mode_switched`: the org moved from test to live keys). Ends it like a cancel; nothing is
  // invoiced and nothing is owed back, the provider collected. `by` is the service's actor (`service:<name>`).
  SubscriptionReleasedByProvider: z.object({
    reason: z.enum(['provider_mode_switched']),
    provider: z.string().min(1),
    provider_ref: z.string().min(1),
    by: z.string().min(1),
    at: z.number().int(),
  }),
  // ── written only by the provider path (PUT /subscriptions/:ref/provider) ──
  // The provider's own id for this subscription, set once.
  SubscriptionProviderLinked: z.object({
    provider: z.string().min(1),
    provider_ref: z.string().min(1),
    at: z.number().int(),
  }),
  // active ⇄ past_due as the provider collects, fails, and recovers.
  SubscriptionStatusChanged: z.object({
    status: z.enum(['active', 'past_due']),
    at: z.number().int(),
  }),
  SubscriptionPlanChanged: z.object({
    plan_id: z.string().min(1),
    plan_code: z.string(),
    currency: z.string().length(3),
    at: z.number().int(),
  }),
  // A downgrade waiting for the period to end (1.4.0). '' and 0: nothing is waiting any more.
  SubscriptionPendingPlanSet: z.object({
    pending_plan_id: z.string(),
    pending_plan_code: z.string(),
    pending_plan_at: z.number().int(),
    at: z.number().int(),
  }),
  // A deal with one customer (1.1.0): limits that win over the plan's, per key. Same shape as a plan's
  // `limits` ('{}' clears it). Absent on every earlier event: no override.
  SubscriptionLimitsSet: z.object({ limits_override: z.string(), at: z.number().int() }),
  // The customer asked to stop at the end of the period (still active until then), or took that back.
  SubscriptionCancelAtPeriodEndSet: z.object({
    cancel_at_period_end: z.boolean(),
    // Why (1.4.0, invoice-collected): becomes `ended_reason` when the last period is closed.
    reason: z.string().optional(),
    // How many changes non-admins made in the period starting at `toggle_period` (1.4.0); absent from a provider's report.
    toggle_period: z.number().int().optional(),
    toggle_count: z.number().int().optional(),
    at: z.number().int(),
  }),
})

// ── usage ───────────────────────────────────────────────────────────────────
// Metering is append-only (ADR-011): each usage event is its OWN stream whose id
// is deterministic from the caller's idempotency key —
// `usage_id = sha256(subscription_id + ':' + transaction_id)`. Re-ingesting the same
// transaction_id re-targets the same stream and the version-0 append conflicts →
// idempotent no-op. No live counter, no single-writer. The counter for a
// (subscription, metric, period) is SUM/COUNT/MAX over `read_usage` at read time.
export const UsageEvents = defineAggregate('usage', {
  UsageRecorded: z.object({
    subscription_id: z.string().min(1),   // subscription stream id
    metric_code: z.string().min(1),       // the metered metric (must exist)
    quantity: z.number(),                // decimal-safe; count ignores it, sum/max use it
    period: z.number().int(),            // the subscription period start this belongs to
    transaction_id: z.string().min(1),    // caller idempotency key (unique per subscription)
    // When it happened, epoch ms: it chose `period` (1.5.0). Absent on earlier events, which have only `at`.
    occurred_at: z.number().int().optional(),
    at: z.number().int(),
  }),
})

// ── close (period-close markers) ──────────────────────────────────────────────
// Period-close is idempotent (ADR-011 §3): closing a (subscription, period) emits
// `PeriodClosed` on a deterministic stream — id = sha256('close:' + subscription_id
// + ':' + period). A re-run (or a resumed crash) re-targets the same stream, the
// version-0 append conflicts, and the close is skipped → exactly one invoice per
// subscription-period. `invoice_id` is '' when nothing was billable.
export const CloseEvents = defineAggregate('close', {
  PeriodClosed: z.object({
    subscription_id: z.string().min(1),
    period: z.number().int(),
    invoice_id: z.string(),
    total_cents: z.number().int(),
    currency: z.string(),
    // Where the billed period ends (1.3.0); absent on earlier events.
    period_end: z.number().int().optional(),
    // 1.4.0, absent on earlier events. `usage` is JSON [{ metric_code, total_cents, covered_cents, overage_cents }];
    // `advance_period` is the start of the next period when this close's invoice carries that period's fee in advance.
    usage: z.string().optional(),
    advance_period: z.number().int().optional(),
    advance_fee_cents: z.number().int().optional(),
    at: z.number().int(),
  }),
})

// ── fee (the first advance fee, 1.4.0) ───────────────────────────────────────
// A subscription on a `bill_base: 'advance'` plan is invoiced for its first period when it starts (and for the first period
// on a plan in another currency). The marker's stream is
// sha256('fee:' + subscription_id + ':' + period). Later periods' fees travel on the previous period's close.
export const FeeEvents = defineAggregate('fee', {
  FeeInvoiced: z.object({
    subscription_id: z.string().min(1),
    period: z.number().int(),
    period_end: z.number().int(),
    invoice_id: z.string().min(1),
    total_cents: z.number().int(),
    currency: z.string(),
    at: z.number().int(),
  }),
})

// ── refund due (1.4.0) ───────────────────────────────────────────────────────
// A fee invoiced in advance and withdrawn from: owed back to the customer. billing refunds nothing; a person does and
// settles it. Stream sha256('refund:' + subscription_id + ':' + period): one per subscription-period.
export const RefundReason = z.enum(['withdrawal'])
export type RefundReason = z.infer<typeof RefundReason>
export const RefundEvents = defineAggregate('refund', {
  RefundDue: z.object({
    subscription_id: z.string().min(1),
    customer_id: z.string().min(1),
    period: z.number().int(),
    invoice_id: z.string().min(1),
    amount_cents: z.number().int(),
    currency: z.string(),
    reason: RefundReason,
    at: z.number().int(),
  }),
  RefundSettled: z.object({ note: z.string(), at: z.number().int() }),
})

// ── attachment (an invoice issued elsewhere, 1.3.0) ──────────────────────────
// Stream sha256('attach:' + subscription_id + ':' + period): one attached invoice per subscription-period.
export const AttachmentEvents = defineAggregate('attachment', {
  PeriodInvoiceAttached: z.object({
    subscription_id: z.string().min(1),
    period: z.number().int(),
    period_end: z.number().int(),
    invoice_id: z.string().min(1),
    total_cents: z.number().int(),
    currency: z.string(),
    at: z.number().int(),
  }),
})
