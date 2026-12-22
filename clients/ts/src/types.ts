import type { Aggregation, Interval, SubscriptionStatus, Collection, BillBase, RefundReason } from './events.js'
export type { Aggregation, Interval, SubscriptionStatus, Collection, BillBase, RefundReason } from './events.js'

// ── read-model rows (snake_case) ──────────────────────────────────────────────

export interface MetricRow {
  id: string
  short_id: string
  code: string
  name: string
  aggregation: Aggregation
  unit: string
  /** NULL until archived: an archived metric keeps its row (history, existing plans and subscriptions). */
  archived: boolean | null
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
  /** JSON `{ key: integer | null }`; NULL on plans written before limits existed. */
  limits: string | null
  /** NULL reads as 0. */
  included_usage_cents: number | null
  /** NULL reads as `arrears`. */
  bill_base: BillBase | null
  product_id: string | null
  /** NULL until archived: an archived plan keeps its row and is still rated on the subscriptions it has. */
  archived: boolean | null
  created_at: number
  updated_at: number
}

// ── REST DTOs (snake_case, as every service in the realm speaks: ADR-0003) ───
//
// Until 0.4.0 the wire was camelCase. The service now answers snake_case only;
// this client puts the old camelCase names back on what it returns, as
// non-enumerable properties (readable, but `JSON.stringify` and `toEqual` do
// not see them), so a caller that has not moved still builds and runs. Every
// such name is marked @deprecated and listed in the README.

export interface MetricDto {
  id: string
  short_id: string
  code: string
  name: string
  aggregation: Aggregation
  unit: string | null
  /** Archived: hidden from lists (unless asked) and refused by new plans; still readable. */
  archived: boolean
  created_at: number
  updated_at: number
}
export interface MetricDeprecated {
  /** @deprecated Read `short_id`. */
  shortId: string
  /** @deprecated Read `created_at`. */
  createdAt: number
  /** @deprecated Read `updated_at`. */
  updatedAt: number
}
export type Metric = MetricDto & MetricDeprecated

/** Standard per-unit charge on a metric (integer cents per aggregated unit). */
export interface ChargeDto {
  metric_code: string
  /**
   * Whole cents per unit. For a charge priced with `unit_price` it is the price per ONE unit rounded half up to a cent,
   * a display figure: rating uses `unit_price`, exactly.
   */
  unit_amount_cents: number
  /** The exact price: `amount_cents` per `per_units` units. `{ amount_cents: unit_amount_cents, per_units: 1 }` for a charge priced in whole cents. */
  unit_price: UnitPrice
  /** Whether the plan's `included_usage_cents` pays for this charge. Default true; false for a flat charge such as an address. */
  draws_on_included: boolean
  /** The catalog product its invoice lines carry; null when none. billing does not check it against a catalog. */
  product_id: string | null
}

/**
 * A price per N units, exact: `{ amount_cents: 100, per_units: 21900 }` is 1.00 per 21 900 units. Both are integers
 * (`amount_cents` ≥ 0, `per_units` ≥ 1). Any decimal price is one of these (0.0952 per unit is 952 per 10 000), so there
 * is no limit on decimal places and nothing is rounded until the line total.
 */
export interface UnitPrice {
  amount_cents: number
  per_units: number
}
export interface ChargeDeprecated {
  /** @deprecated Read `metric_code`. */
  metricCode: string
  /** @deprecated Read `unit_amount_cents`. */
  unitAmountCents: number
}
export type Charge = ChargeDto & ChargeDeprecated

/** A charge as supplied by the caller. */
export interface ChargeInput {
  metric_code?: string
  /** Whole cents per unit. Give this OR `unit_price`, not both. */
  unit_amount_cents?: number
  /** An exact price per N units (see `UnitPrice`). Give this OR `unit_amount_cents`, not both. */
  unit_price?: UnitPrice
  /** Whether the plan's included usage pays for this charge (default true; false for a flat charge). */
  draws_on_included?: boolean
  /** A catalog product id, put on this charge's invoice lines. */
  product_id?: string
  /** @deprecated Send `metric_code`. */
  metricCode?: string
  /** @deprecated Send `unit_amount_cents`. */
  unitAmountCents?: number
}

/**
 * Limits as data (1.1.0): free-form keys (`^[a-z][a-z0-9_]{0,31}$`, at most 32), a non-negative integer, or `null`
 * for unlimited. A key that is absent says nothing: the product decides. billing stores and answers; it enforces
 * nothing and names no product.
 */
export type Limits = Record<string, number | null>

export interface PlanDto {
  id: string
  short_id: string
  code: string
  name: string
  currency: string
  interval: Interval
  base_amount_cents: number
  charges: ChargeDto[]
  /** The plan's limits; `{}` when it has none. */
  limits: Limits
  /** Usage up to this amount a period is included in the fee (the charges with `draws_on_included`); 0 for none. */
  included_usage_cents: number
  /** When the base fee is invoiced: at the period's close (`arrears`) or when it opens (`advance`). */
  bill_base: BillBase
  /** The catalog product the base fee's invoice lines carry; null when none. */
  product_id: string | null
  /** Archived: hidden from lists (unless asked) and refused by new subscriptions; still readable and rated on the ones it has. */
  archived: boolean
  created_at: number
  updated_at: number
}
export interface PlanDeprecated {
  /** @deprecated Read `short_id`. */
  shortId: string
  /** @deprecated Read `base_amount_cents`. */
  baseAmountCents: number
  /** @deprecated Read `created_at`. */
  createdAt: number
  /** @deprecated Read `updated_at`. */
  updatedAt: number
}
export type Plan = Omit<PlanDto, 'charges'> & { charges: Charge[] } & PlanDeprecated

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
  base_amount_cents?: number
  charges?: ChargeInput[]
  /** Optional limits of the plan (needs `billing.configure`, as the rest of the plan). */
  limits?: Limits
  /** Usage up to this amount a period is included in the fee; default 0. */
  included_usage_cents?: number
  /** `arrears` (default) or `advance`. */
  bill_base?: BillBase
  /** A catalog product id for the base fee's invoice line. */
  product_id?: string
  /** @deprecated Send `base_amount_cents`. */
  baseAmountCents?: number
}
export interface UpdatePlanInput {
  name?: string
  base_amount_cents?: number
  charges?: ChargeInput[]
  /** REPLACES the plan's limits (`{}` clears them). Applies to its subscriptions at once. */
  limits?: Limits
  included_usage_cents?: number
  bill_base?: BillBase
  /** `null` clears it. */
  product_id?: string | null
  /** @deprecated Send `base_amount_cents`. */
  baseAmountCents?: number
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
  /** JSON `{ key: integer | null }`; NULL when the subscription has no override. */
  limits_override: string | null
  /** NULL when the subscription is not anchored. */
  billing_anchor_day: number | null
  /** NULL for monthly (every subscription before 1.9.0); `yearly` when its plan is yearly. */
  interval: Interval | null
  /** The reason given with a cancel at period end. */
  cancel_reason: string | null
  /** The changes of "cancel at period end" counted in the period starting at `toggle_period`. */
  toggle_period: number | null
  toggle_count: number | null
  /** When this subscription's cancel used the customer's withdrawal right. */
  withdrawn_at: number | null
  /** A downgrade waiting for the period to end; '' or NULL when none. */
  pending_plan_id: string | null
  pending_plan_code: string | null
  pending_plan_at: number | null
  current_period_start: number
  current_period_end: number
  started_at: number
  created_at: number
  updated_at: number
}

export interface SubscriptionDto {
  id: string
  short_id: string
  customer_id: string
  customer_name: string | null
  plan_id: string
  plan_code: string
  currency: string
  status: SubscriptionStatus
  collection: Collection
  /** The payment provider that collects it (`stripe`), once linked. */
  provider: string | null
  /** The provider's own id for it (Stripe `sub_…`), once linked. */
  provider_ref: string | null
  /** Asked to stop at the end of the current period; still active until then. */
  cancel_at_period_end: boolean
  /** Why it ended: the cancel reason, `upgraded`, `checkout_expired`, … */
  ended_reason: string | null
  /** The plan's current limits with `limits_override` over them, per key (an override of `null` is unlimited). */
  limits: Limits
  /** What was set for this customer alone; `{}` when nothing was. */
  limits_override: Limits
  /** The day of the month its periods start on (1-31, UTC), when created with one; a shorter month clamps to its last day. */
  billing_anchor_day: number | null
  /** How long a period is: the plan's interval when the subscription was made (`monthly`, `yearly`). */
  interval: Interval
  /** A downgrade waiting for the current period to end: the plan it moves to then, and when. Null when none. */
  pending_plan_id: string | null
  pending_plan_code: string | null
  pending_plan_at: number | null
  current_period_start: number
  current_period_end: number
  started_at: number
  created_at: number
  updated_at: number
}
export interface SubscriptionDeprecated {
  /** @deprecated Read `short_id`. */
  shortId: string
  /** @deprecated Read `customer_id`. */
  customerId: string
  /** @deprecated Read `customer_name`. */
  customerName: string | null
  /** @deprecated Read `plan_id`. */
  planId: string
  /** @deprecated Read `plan_code`. */
  planCode: string
  /** @deprecated Read `provider_ref`. */
  providerRef: string | null
  /** @deprecated Read `cancel_at_period_end`. */
  cancelAtPeriodEnd: boolean
  /** @deprecated Read `ended_reason`. */
  endedReason: string | null
  /** @deprecated Read `current_period_start`. */
  currentPeriodStart: number
  /** @deprecated Read `current_period_end`. */
  currentPeriodEnd: number
  /** @deprecated Read `started_at`. */
  startedAt: number
  /** @deprecated Read `created_at`. */
  createdAt: number
  /** @deprecated Read `updated_at`. */
  updatedAt: number
}
export type Subscription = SubscriptionDto & SubscriptionDeprecated

export interface CreateSubscriptionInput {
  /** Customer ref (id / short_id / external_id) — resolved via customers-service. */
  customer_id?: string
  /** Plan ref (id / short_id / code). */
  plan_id?: string
  /**
   * Who collects: `invoice` (default) — this service, at period close; the
   * subscription is `active` at once. `provider` — a payment provider; a paid
   * plan starts `incomplete` until the provider reports the first payment.
   * A free plan is `active` either way.
   */
  collection?: Collection
  /**
   * The day of the month periods start on (1-31, a shorter month clamps). The first period runs from now to the next one,
   * its fee prorated by days. Give this OR `start_date`. Invoice collection only.
   */
  billing_anchor_day?: number
  /**
   * `YYYY-MM-DD` (UTC), not in the future; its day is the anchor. With a past date the current
   * period is the anchor period containing now, and no earlier period is invoiced.
   */
  start_date?: string
  /** @deprecated Send `customer_id`. */
  customerId?: string
  /** @deprecated Send `plan_id`. */
  planId?: string
}

/**
 * A payment provider's view of a subscription, as it is now. The provider
 * sends the whole state, not a change: billing compares it with what it has
 * and records only what differs, so the same state sent twice is a no-op.
 */
export interface ProviderSubscriptionState {
  provider: string
  provider_ref?: string
  status: 'active' | 'past_due' | 'canceled'
  /** A plan code of this org — the provider's price maps back to it. */
  plan_code?: string
  current_period_start?: number
  current_period_end?: number
  cancel_at_period_end?: boolean
  /** Recorded as the reason when `status` is `canceled`. */
  ended_reason?: string
  /** @deprecated Send `provider_ref`. */
  providerRef?: string
  /** @deprecated Send `plan_code`. */
  planCode?: string
  /** @deprecated Send `current_period_start`. */
  currentPeriodStart?: number
  /** @deprecated Send `current_period_end`. */
  currentPeriodEnd?: number
  /** @deprecated Send `cancel_at_period_end`. */
  cancelAtPeriodEnd?: boolean
  /** @deprecated Send `ended_reason`. */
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
  /** NULL on readings recorded before 1.5.0. */
  occurred_at: number | null
  created_at: number
}

export interface UsageDto {
  id: string
  subscription_id: string
  metric_code: string
  quantity: number
  period: number
  transaction_id: string
  /** When it happened, epoch ms; it chose `period`. A reading recorded before 1.5.0 answers when it was recorded. */
  occurred_at: number
  /** When it was recorded (audit). */
  created_at: number
}
export interface UsageDeprecated {
  /** @deprecated Read `subscription_id`. */
  subscriptionId: string
  /** @deprecated Read `metric_code`. */
  metricCode: string
  /** @deprecated Read `transaction_id`. */
  transactionId: string
  /** @deprecated Read `created_at`. */
  createdAt: number
}
export type Usage = UsageDto & UsageDeprecated

export interface RecordUsageInput {
  /** Subscription ref (id / short_id). */
  subscription_id?: string
  /** Metric code — must be a defined metric. */
  metric_code?: string
  /** Metered quantity (decimal-safe). Ignored for `count` metrics. */
  quantity: number
  /** Idempotency key — unique per subscription; re-sending is a no-op. */
  transaction_id?: string
  /**
   * When it happened: epoch ms or an ISO instant with a zone. Default now; at most 5 minutes ahead. It chooses the
   * period; a closed one refuses (`period_closed`).
   */
  occurred_at?: number | string
  /** @deprecated Send `subscription_id`. */
  subscriptionId?: string
  /** @deprecated Send `metric_code`. */
  metricCode?: string
  /** @deprecated Send `transaction_id`. */
  transactionId?: string
}

// ── rating (period preview) ───────────────────────────────────────────────────

/** One rated usage line: the aggregated quantity × the plan's per-unit charge. */
export interface RatedLineDto {
  metric_code: string
  aggregation: Aggregation
  quantity: number
  /** Cents per ONE unit rounded half up to a cent: a display figure. The exact price is `unit_price`. */
  unit_amount_cents: number
  /** The exact price the line was rated at. */
  unit_price: UnitPrice
  /** The exact price as text, in the currency's major unit: `1.00 USD per 21900 ru_minutes`, `0.02 EUR per api_calls`. */
  unit_price_text: string
  /** The line total in whole cents: quantity × unit price computed exactly and rounded half up, once. */
  amount_cents: number
  draws_on_included: boolean
  product_id: string | null
  /** The part of `amount_cents` the plan's included usage pays for. */
  covered_cents: number
  /** `amount_cents` − `covered_cents`: what is invoiced for this line. */
  overage_cents: number
}
export interface RatedLineDeprecated {
  /** @deprecated Read `metric_code`. */
  metricCode: string
  /** @deprecated Read `unit_amount_cents`. */
  unitAmountCents: number
  /** @deprecated Read `amount_cents`. */
  amountCents: number
}
export type RatedLine = RatedLineDto & RatedLineDeprecated

/** What a subscription's period close would bill. */
export interface PeriodRatingDto {
  subscription_id: string
  plan_code: string
  currency: string
  period: number
  period_start: number
  period_end: number
  /** This period's own fee as the close would invoice it: prorated for a short period, 0 when it was invoiced in advance. */
  base_amount_cents: number
  lines: RatedLineDto[]
  /** What the close would invoice: `base_amount_cents` + the lines' `overage_cents` + `advance_fee_cents`. */
  total_cents: number
  included_usage_cents: number
  /** How much of the usage the included amount pays for. */
  covered_cents: number
  /** The next period's fee the close would invoice in advance (`bill_base: 'advance'`), else 0. */
  advance_fee_cents: number
  /** Days charged out of the days of a full period, for a short period; null for a full one. */
  proration: { days: number; of_days: number } | null
  /** An invoice issued elsewhere is attached to the period: the close invoices neither its fee nor its usage. */
  invoice_attached: boolean
}
export interface PeriodRatingDeprecated {
  /** @deprecated Read `subscription_id`. */
  subscriptionId: string
  /** @deprecated Read `plan_code`. */
  planCode: string
  /** @deprecated Read `period_start`. */
  periodStart: number
  /** @deprecated Read `period_end`. */
  periodEnd: number
  /** @deprecated Read `base_amount_cents`. */
  baseAmountCents: number
  /** @deprecated Read `total_cents`. */
  totalCents: number
}
export type PeriodRating = Omit<PeriodRatingDto, 'lines'> & { lines: RatedLine[] } & PeriodRatingDeprecated

// ── period close (invoicing) ──────────────────────────────────────────────────

export interface CloseRow {
  id: string
  subscription_id: string
  period: number
  invoice_id: string
  total_cents: number
  currency: string
  /** NULL on closes written before 1.3.0. */
  period_end: number | null
  /** JSON `CoveredUsage[]`; NULL on closes written before 1.4.0 and on a plan with no charges. */
  usage: string | null
  /** The next period whose fee this close's invoice carries in advance, and that fee; NULL when none. */
  advance_period: number | null
  advance_fee_cents: number | null
  created_at: number
}

/** What the close recorded per metric: the rated total, the part the included usage paid for, and the rest. */
export interface CoveredUsage {
  metric_code: string
  total_cents: number
  covered_cents: number
  overage_cents: number
}

/** The first advance fee of a subscription on a `bill_base: 'advance'` plan. */
export interface FeeRow {
  id: string
  subscription_id: string
  period: number
  period_end: number
  invoice_id: string
  total_cents: number
  currency: string
  created_at: number
}

/** An invoice attached to a period. */
export interface AttachmentRow {
  id: string
  subscription_id: string
  period: number
  period_end: number
  invoice_id: string
  total_cents: number
  currency: string
  created_at: number
}

/**
 * One invoice of a subscription: raised by a period close or a cancel (`close`), the first fee of an advance plan (`fee`),
 * or issued elsewhere and attached (`attached`).
 */
export interface SubscriptionInvoice {
  period_start: number
  period_end: number
  invoice_id: string
  total_cents: number
  currency: string
  kind: 'close' | 'fee' | 'attached'
  /** With `expand: 'invoice'`: the series' counter, the printed number and the payment status from invoice-service. */
  number?: number | null
  number_text?: string | null
  /** With `expand: 'invoice'`: the number to show — the external one if the invoice has one, else `number_text`. */
  display_number?: string | null
  payment_status?: string
  /** With `expand: 'invoice'`, when invoice-service could not be asked about this one. */
  invoice_unavailable?: boolean
}

/** One page of a list: `limit` 1 to 500. */
export interface PageOptions {
  limit?: number
  offset?: number
}

export interface ListSubscriptionInvoicesOptions extends PageOptions {
  expand?: 'invoice'
}

export interface AttachInvoiceInput {
  /** The invoice's id or short id at invoice-service: not a draft, not void, the subscription's customer's. */
  invoice_id: string
  /** The period it covers (closed, current, or up to 60 months before the first): its start in epoch ms, or a date (UTC) inside it, `YYYY-MM-DD`. */
  period_start: number | string
}

export interface ChangePlanOptions {
  /** Apply a downgrade at once instead of at the period's end (`billing.subscription.manage`). */
  effective?: 'now'
}

export interface CancelSubscriptionOptions {
  /** Keep it active until the current period ends; the close then invoices that period and ends it. Invoice collection only. */
  at_period_end?: boolean
}

/** Why a provider's own service released a subscription it manages (1.6.0). A closed list. */
export type ReleaseReason = 'provider_mode_switched'

export type RefundStatus = 'due' | 'settled'

/** A fee invoiced in advance and withdrawn from, to be paid back by a person. */
export interface Refund {
  id: string
  subscription_id: string
  customer_id: string
  /** The period the fee was for. */
  period_start: number
  /** The invoice that charged it (it may carry other lines too: `amount_cents` is the fee alone). */
  invoice_id: string
  amount_cents: number
  currency: string
  reason: RefundReason
  status: RefundStatus
  /** What whoever settled it wrote. */
  note: string | null
  created_at: number
  settled_at: number | null
}

export interface RefundRow {
  id: string
  subscription_id: string
  customer_id: string
  period: number
  invoice_id: string
  amount_cents: number
  currency: string
  reason: RefundReason
  status: RefundStatus
  note: string | null
  created_at: number
  settled_at: number | null
}

export interface ListRefundsOptions extends PageOptions {
  status?: RefundStatus
}

/** What a create answers: the subscription, and `warning` when a first advance fee could not be invoiced. */
export type CreatedSubscription = Subscription & { warning?: string }

/** The outcome of closing one subscription-period. */
export interface CloseResultDto {
  subscription_id: string
  subscription_short_id: string
  period: number
  invoice_id: string | null
  invoice_number: number | null
  /** The raised invoice's number as it is to be shown; null when this run raised none. */
  display_number: string | null
  total_cents: number
  currency: string
  /** `closed` = invoiced this run; `skipped` = already closed, not due, or refused (`reason`). */
  status: 'closed' | 'skipped'
  /** E.g. `not_due`, `already_closed`, `date_before_series`, `due_before_document_date`. */
  reason?: string
  /** What a refusal said. */
  message?: string
  /**
   * The invoice is dated later than the day it belongs to, which this is (`YYYY-MM-DD`): its series already held a later
   * date, and numbers and dates rise together.
   */
  date_shifted_from?: string
  /** The same, for the next period's fee in advance when it got an invoice of its own (a plan in another currency). */
  fee_date_shifted_from?: string
}
export interface CloseResultDeprecated {
  /** @deprecated Read `subscription_id`. */
  subscriptionId: string
  /** @deprecated Read `subscription_short_id`. */
  subscriptionShortId: string
  /** @deprecated Read `invoice_id`. */
  invoiceId: string | null
  /** @deprecated Read `invoice_number`. */
  invoiceNumber: number | null
  /** @deprecated Read `total_cents`. */
  totalCents: number
}
export type CloseResult = CloseResultDto & CloseResultDeprecated

export interface CloseReportDto {
  /** Whether a distributed lock was held for the run (false = lock not configured). */
  locked: boolean
  closed: CloseResultDto[]
  skipped: CloseResultDto[]
}
export type CloseReport = { locked: boolean; closed: CloseResult[]; skipped: CloseResult[] }

export interface ClosePeriodsInput {
  /** Close a single subscription (ref); omit to close every due active subscription. */
  subscription_id?: string
  /** Close the current period even if it has not ended yet. */
  force?: boolean
  /** Treat this epoch-ms as "now" for the due check (default: now). */
  as_of?: number
  /** Due date of the invoices, `YYYY-MM-DD`. */
  due_date?: string
  /** @deprecated Send `due_date`. Epoch ms, read as its UTC day; not together with `due_date`. */
  due_at?: number
  /** @deprecated Send `subscription_id`. */
  subscriptionId?: string
  /** @deprecated Send `as_of`. */
  asOf?: number
  /** @deprecated Send `due_at`. */
  dueAt?: number
}
