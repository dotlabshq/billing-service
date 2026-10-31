import type { Aggregation, Interval, SubscriptionStatus, Collection } from './events.js'
export type { Aggregation, Interval, SubscriptionStatus, Collection } from './events.js'

// ── read-model rows (snake_case) ──────────────────────────────────────────────

export interface MetricRow {
  id: string
  short_id: string
  code: string
  name: string
  aggregation: Aggregation
  unit: string
  created_at: number
  updated_at: number
}

export interface PlanRow {
  id: string
  short_id: string
  code: string
  name: string
  currency: string
  interval: Interval
  base_amount_cents: number
  charges: string // JSON
  created_at: number
  updated_at: number
}

// ── REST DTOs (camelCase) ─────────────────────────────────────────────────────

export interface Metric {
  id: string
  shortId: string
  code: string
  name: string
  aggregation: Aggregation
  unit: string | null
  createdAt: number
  updatedAt: number
}

/** Standard per-unit charge on a metric (integer cents per aggregated unit). */
export interface Charge {
  metricCode: string
  unitAmountCents: number
}

export interface Plan {
  id: string
  shortId: string
  code: string
  name: string
  currency: string
  interval: Interval
  baseAmountCents: number
  charges: Charge[]
  createdAt: number
  updatedAt: number
}

export interface CreateMetricInput {
  code: string
  name: string
  aggregation: Aggregation
  unit?: string
}
export interface UpdateMetricInput {
  name?: string
  aggregation?: Aggregation
  unit?: string
}

export interface CreatePlanInput {
  code: string
  name: string
  currency: string
  interval?: Interval
  baseAmountCents?: number
  charges?: Charge[]
}
export interface UpdatePlanInput {
  name?: string
  baseAmountCents?: number
  charges?: Charge[]
}

// ── subscriptions ─────────────────────────────────────────────────────────────

export interface SubscriptionRow {
  id: string
  short_id: string
  customer_id: string
  customer_name: string
  plan_id: string
  plan_code: string
  currency: string
  /** NULL on rows folded from events that predate it — read as `active`. */
  status: SubscriptionStatus | null
  /** NULL on rows folded from events that predate it — read as `invoice`. */
  collection: Collection | null
  /** NULL until a provider links it. */
  provider: string | null
  provider_ref: string | null
  cancel_at_period_end: boolean | null
  ended_reason: string | null
  current_period_start: number
  current_period_end: number
  started_at: number
  created_at: number
  updated_at: number
}

export interface Subscription {
  id: string
  shortId: string
  customerId: string
  customerName: string | null
  planId: string
  planCode: string
  currency: string
  status: SubscriptionStatus
  collection: Collection
  /** The payment provider that collects it (`stripe`), once linked. */
  provider: string | null
  /** The provider's own id for it (Stripe `sub_…`), once linked. */
  providerRef: string | null
  /** Asked to stop at the end of the current period; still active until then. */
  cancelAtPeriodEnd: boolean
  /** Why it ended: the cancel reason, `upgraded`, `checkout_expired`, … */
  endedReason: string | null
  currentPeriodStart: number
  currentPeriodEnd: number
  startedAt: number
  createdAt: number
  updatedAt: number
}

export interface CreateSubscriptionInput {
  /** Customer ref (id / short_id / external_id) — resolved via customers-service. */
  customerId: string
  /** Plan ref (id / short_id / code). */
  planId: string
  /**
   * Who collects: `invoice` (default) — this service, at period close; the
   * subscription is `active` at once. `provider` — a payment provider; a paid
   * plan starts `incomplete` until the provider reports the first payment.
   * A free plan is `active` either way.
   */
  collection?: Collection
}

/**
 * A payment provider's view of a subscription, as it is now. The provider
 * sends the whole state, not a change: billing compares it with what it has
 * and records only what differs, so the same state sent twice is a no-op.
 */
export interface ProviderSubscriptionState {
  provider: string
  providerRef: string
  status: 'active' | 'past_due' | 'canceled'
  /** A plan code of this org — the provider's price maps back to it. */
  planCode: string
  currentPeriodStart: number
  currentPeriodEnd: number
  cancelAtPeriodEnd: boolean
  /** Recorded as the reason when `status` is `canceled`. */
  endedReason?: string
}

// ── usage (metering) ──────────────────────────────────────────────────────────

export interface UsageRow {
  id: string
  subscription_id: string
  metric_code: string
  quantity: number
  period: number
  transaction_id: string
  created_at: number
}

export interface Usage {
  id: string
  subscriptionId: string
  metricCode: string
  quantity: number
  period: number
  transactionId: string
  createdAt: number
}

export interface RecordUsageInput {
  /** Subscription ref (id / short_id). */
  subscriptionId: string
  /** Metric code — must be a defined metric. */
  metricCode: string
  /** Metered quantity (decimal-safe). Ignored for `count` metrics. */
  quantity: number
  /** Idempotency key — unique per subscription; re-sending is a no-op. */
  transactionId: string
}

// ── rating (period preview) ───────────────────────────────────────────────────

/** One rated usage line: the aggregated quantity × the plan's per-unit charge. */
export interface RatedLine {
  metricCode: string
  aggregation: Aggregation
  quantity: number
  unitAmountCents: number
  amountCents: number
}

/** What a subscription's period would bill: base fee + rated usage lines. */
export interface PeriodRating {
  subscriptionId: string
  planCode: string
  currency: string
  period: number
  periodStart: number
  periodEnd: number
  baseAmountCents: number
  lines: RatedLine[]
  totalCents: number
}

// ── period close (invoicing) ──────────────────────────────────────────────────

export interface CloseRow {
  id: string
  subscription_id: string
  period: number
  invoice_id: string
  total_cents: number
  currency: string
  created_at: number
}

/** The outcome of closing one subscription-period. */
export interface CloseResult {
  subscriptionId: string
  subscriptionShortId: string
  period: number
  invoiceId: string | null
  invoiceNumber: number | null
  totalCents: number
  currency: string
  /** `closed` = invoiced this run; `skipped` = already closed or not yet due. */
  status: 'closed' | 'skipped'
  reason?: string
}

export interface CloseReport {
  /** Whether a distributed lock was held for the run (false = lock not configured). */
  locked: boolean
  closed: CloseResult[]
  skipped: CloseResult[]
}

export interface ClosePeriodsInput {
  /** Close a single subscription (ref); omit to close every due active subscription. */
  subscriptionId?: string
  /** Close the current period even if it has not ended yet. */
  force?: boolean
  /** Treat this epoch-ms as "now" for the due check (default: now). */
  asOf?: number
  /** Invoice due date, epoch ms. */
  dueAt?: number
}
