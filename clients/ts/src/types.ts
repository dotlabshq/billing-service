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
