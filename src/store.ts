import { createHash } from 'node:crypto'
import { type FoldBase, FoldBaseError } from '@baseworks/foldbase'
import { MetricEvents, PlanEvents, SubscriptionEvents, UsageEvents, CloseEvents, FeeEvents, AttachmentEvents, RefundEvents } from '@baseworks/billing/events'
import type { EmitAudit } from '@baseworks/auth/principal'
import type {
  MetricDto, MetricRow, PlanDto, PlanRow, ChargeDto,
  SubscriptionDto, SubscriptionRow, SubscriptionStatus, Collection,
  UsageDto, UsageRow, PeriodRatingDto, RatedLineDto, Aggregation, Limits,
  CloseRow, CloseResultDto, UnitPrice, AttachmentRow, FeeRow, SubscriptionInvoice, BillBase, CoveredUsage, Refund, RefundRow, RefundStatus,
} from '@baseworks/billing'
import * as dec from './lib/decimal.js'
import * as per from './lib/period.js'
import { DEFAULT_POLICY, type CancelPolicy } from './lib/policy.js'
import {
  generateShortId, parseDocumentDate, documentDateFromMs, compareDocumentDate, todayUtc, DocumentDateError, type DocumentDate,
} from '@baseworks/core'
import { parseInstant } from './lib/instant.js'

export { addMonth } from './lib/period.js'

/** What a caller sends, as the routes hand it over: snake_case, the old names already renamed. */
export interface CreateMetricInput { code: string; name: string; aggregation: Aggregation; unit?: string | undefined }
export interface UpdateMetricInput { name?: string | undefined; aggregation?: Aggregation | undefined; unit?: string | undefined }
/** A charge as the routes hand it over: a price in whole cents per unit, OR an exact price per N units. */
export interface ChargeIn { metric_code: string; unit_amount_cents?: number | undefined; unit_price?: UnitPrice | undefined; draws_on_included?: boolean | undefined; product_id?: string | undefined }
export interface CreatePlanInput { code: string; name: string; currency: string; interval?: 'monthly' | 'yearly' | undefined; base_amount_cents?: number | undefined; charges?: ChargeIn[] | undefined; limits?: Limits | undefined; included_usage_cents?: number | undefined; bill_base?: BillBase | undefined; product_id?: string | undefined }
export interface UpdatePlanInput { name?: string | undefined; base_amount_cents?: number | undefined; charges?: ChargeIn[] | undefined; limits?: Limits | undefined; included_usage_cents?: number | undefined; bill_base?: BillBase | undefined; product_id?: string | null | undefined }
export interface CreateSubscriptionData {
  customer_id: string; customer_name: string; plan_ref: string; collection?: Collection | undefined
  /** An anchor day, or a start date (`YYYY-MM-DD`, UTC). */
  billing_anchor_day?: number | undefined; start_date?: string | undefined
}
export interface CancelInput { reason: string; at_period_end?: boolean | undefined }
/** Why a provider's own service ends a subscription it manages without a report of its own. A closed list. */
export const RELEASE_REASONS = ['provider_mode_switched'] as const
export type ReleaseReason = typeof RELEASE_REASONS[number]
/** The payment providers billing knows: the only names a provider report may link a subscription to. */
export const PROVIDERS = ['stripe'] as const
/** The service a release comes from: its name as the token says it (`stripe`, or `stripe-service`) and its actor. */
export interface ProviderService { name: string; actor: string }
/** Whether the caller may `billing.subscription.manage`: not held to the withdrawal window or the toggle limit. */
export interface Caller { admin: boolean }
export interface RecordUsageInput {
  subscription_id: string; metric_code: string; quantity: number; transaction_id: string
  /** When it happened: epoch ms or an ISO instant. Default now. */
  occurred_at?: number | string | undefined
}
export interface ProviderSubscriptionState {
  provider: string; provider_ref: string; status: 'active' | 'past_due' | 'canceled'; plan_code: string
  current_period_start: number; current_period_end: number; cancel_at_period_end: boolean; ended_reason?: string | undefined
}
export interface ClosePeriodsInput {
  subscription_id?: string | undefined; force?: boolean | undefined; as_of?: number | undefined
  /** The invoices' due date, a calendar day. */
  due_date?: string | undefined
  /** @deprecated Send `due_date`. Epoch ms, read as its UTC day (0: none). */
  due_at?: number | undefined
}

/**
 * Who caused a write, and the request it belongs to: `auditOf(c, { org_id })` from `@baseworks/auth/hono` in a
 * route (`serviceAudit('billing')` where no request is behind it). Every store function that writes takes one;
 * none invents an actor (workspace ADR 0004 §6).
 */
export type Audit = EmitAudit

// Aliases the rest of the file reads by their old names.
type Metric = MetricDto
type Plan = Omit<PlanDto, 'charges'> & { charges: ChargeDto[] }
type Charge = ChargeDto
type Subscription = SubscriptionDto
type Usage = UsageDto
type PeriodRating = Omit<PeriodRatingDto, 'lines'> & { lines: RatedLineDto[] }
type RatedLine = RatedLineDto
type CloseResult = CloseResultDto

/** One line as invoice-service takes it. */
export interface InvoiceLine { description: string; quantity: number; unit_price_cents: number; product_id?: string }

/** Create + finalize an invoice for a subscription-period (injected — the HTTP call to
 *  invoice-service lives in the route, the store stays foldbase-only). */
export type Invoicer = (o: {
  customer_id: string
  currency: string
  lines: InvoiceLine[]
  /** Which subscription and period it is for: generic metadata, so the invoice can be traced from its own side. */
  metadata: { billing_subscription_id: string; billing_period_start: number; billing_period_end: number }
  /** The day the invoice belongs to (workspace ADR 0010 D8): from the period it is for. The series may move it later. */
  document_date: DocumentDate
  due_date?: DocumentDate
}) => Promise<{ id: string; number: number | null; display_number: string | null; date_shifted_from?: DocumentDate }>

export interface AttachInput { invoice_id: string; period_start: number | string }
export interface PageInput { limit?: number | undefined; offset?: number | undefined }
/** What invoice-service says about an invoice somebody wants to attach. */
export interface FoundInvoice { id: string; status: string; customer_id: string; total_cents: number; currency: string }

/** How many months before a subscription's first period an invoice can still be attached to. */
const HISTORY_MONTHS = 60
/** The day `ms` falls on as an invoice's `document_date`: never a day after today (a close before the period ended). */
function datedOn(ms: number): DocumentDate {
  const day = documentDateFromMs(ms), today = todayUtc()
  return compareDocumentDate(day, today) > 0 ? today : day
}
/** A period's invoice belongs to its last day: the day the last instant of `[start, end)` falls on. */
const lastDayOf = (end: number): DocumentDate => datedOn(end - 1)
/** A refusal to raise one invoice that leaves the others of a close run to be raised. */
const REFUSALS: readonly string[] = ['date_before_series', 'due_before_document_date']
const refusalOf = (e: unknown): StoreError | null => (e instanceof StoreError && REFUSALS.includes(e.code) ? e : null)
/** The due date a close was given, in either spelling. */
function dueDateOf(o: ClosePeriodsInput): DocumentDate | undefined {
  if (o.due_date !== undefined && o.due_at !== undefined) throw new StoreError(400, 'bad_request', 'Give due_date or due_at, not both')
  try {
    if (o.due_date !== undefined) return parseDocumentDate(o.due_date)
    return o.due_at ? documentDateFromMs(o.due_at) : undefined
  } catch (e) {
    if (e instanceof DocumentDateError) throw new StoreError(400, e.code, e.message)
    throw e
  }
}
/** How far ahead of this service's clock a caller's `occurred_at` may be. */
const CLOCK_SKEW_MS = 5 * 60_000
/** `occurred_at`, `from` or `to` as a caller wrote it, in epoch ms. */
function instantOf(field: string, v: number | string, edge?: 'start' | 'end'): number {
  const ms = parseInstant(v, edge)
  if (ms === null) throw new StoreError(400, `bad_${field}`, `${field} is epoch milliseconds or an ISO instant with a zone, e.g. 2027-01-31T23:00:00Z${edge ? ', or a day YYYY-MM-DD' : ''}`)
  return ms
}
/** The page asked for; everything when nothing was. */
export const pageOfList = <T>(all: T[], p: PageInput): T[] =>
  all.slice(p.offset ?? 0, p.limit === undefined ? undefined : (p.offset ?? 0) + p.limit)
/** The newest first, ties by id, so a page boundary falls in the same place every time. */
const newestFirst = <T extends { id: string; created_at: number }>(rows: T[]): T[] =>
  rows.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1))
/** What a paged read looks at (foldbase's own maximum); an unpaged one keeps the cap it had. */
const ALL = 10_000

/**
 * The billing config domain over foldbase (metrics + plans). Per-org (tenant =
 * org id). Codes are unique per org. Charges are a JSON array on the plan; money
 * is integer cents. Reads run as the service's own `admin` identity.
 */

export class StoreError extends Error {
  /** `extra` is merged into the error body — what a caller needs to act on it. */
  constructor(readonly status: number, readonly code: string, message?: string, readonly extra: Record<string, unknown> = {}) {
    super(message ?? code); this.name = 'StoreError'
  }
}

/**
 * A raw event payload, or a charge inside one, with its field names in snake_case. Events and `charges` written
 * before 0.4.0 say `metricCode`, `unitAmountCents`; newer ones say `metric_code`, … History is not rewritten, so
 * whatever reads a payload itself reads both. Where both are there, the snake_case one is the one.
 */
export function snake(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(payload)) {
    const key = k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
    if (key !== k && key in payload) continue
    out[key] = v
  }
  return out
}

/**
 * A charge as the plan stores it. One priced in whole cents is `{ metric_code, unit_amount_cents }`, exactly as before 1.2.0;
 * one priced per N units is `{ metric_code, unit_price: { amount_cents, per_units }, unit_amount_cents }` (the last a rounded
 * display figure). Old charges stay as they are in the log.
 */
function storeCharge(c: ChargeDto): Record<string, unknown> {
  // `draws_on_included` and `product_id` (1.4.0) are written only when they say something other than the default.
  const extra = { ...(c.draws_on_included ? {} : { draws_on_included: false }), ...(c.product_id ? { product_id: c.product_id } : {}) }
  return c.unit_price.per_units === 1
    ? { metric_code: c.metric_code, unit_amount_cents: c.unit_price.amount_cents, ...extra }
    : { metric_code: c.metric_code, unit_price: c.unit_price, unit_amount_cents: c.unit_amount_cents, ...extra }
}
function normalizeCharge(raw: Record<string, unknown>): Charge {
  const up = raw['unit_price'] as UnitPrice | undefined
  const whole = raw['unit_amount_cents'] as number | undefined
  const unit_price: UnitPrice = up ? { amount_cents: up.amount_cents, per_units: up.per_units } : { amount_cents: whole ?? 0, per_units: 1 }
  return {
    metric_code: raw['metric_code'] as string, unit_amount_cents: whole ?? dec.perUnitCents(unit_price.amount_cents, unit_price.per_units), unit_price,
    draws_on_included: raw['draws_on_included'] !== false, product_id: (raw['product_id'] as string | undefined) || null,
  }
}

/** The charges of a plan as stored (a JSON string), in snake_case whichever release wrote them, each with its exact price. */
function parseCharges(s: string): Charge[] {
  try {
    const a = JSON.parse(s) as Array<Record<string, unknown>>
    return Array.isArray(a) ? a.map((c) => normalizeCharge(snake(c))) : []
  } catch { return [] }
}
/** What a limits map may hold: free-form keys, non-negative integers or null (unlimited). The routes check the same. */
export const LIMIT_KEY = /^[a-z][a-z0-9_]{0,31}$/
export const MAX_LIMIT_KEYS = 32
export function checkLimits(l: unknown): Limits {
  const bad = (m: string) => new StoreError(400, 'bad_limits', m)
  if (!l || typeof l !== 'object' || Array.isArray(l)) throw bad('limits must be an object of key: integer | null')
  const entries = Object.entries(l as Record<string, unknown>)
  if (entries.length > MAX_LIMIT_KEYS) throw bad(`limits take at most ${MAX_LIMIT_KEYS} keys`)
  for (const [k, v] of entries) {
    if (!LIMIT_KEY.test(k)) throw bad(`limit key '${k}' must match ${LIMIT_KEY.source}`)
    if (v !== null && !(typeof v === 'number' && Number.isInteger(v) && v >= 0)) throw bad(`limit '${k}' must be a non-negative integer or null`)
  }
  return Object.fromEntries(entries) as Limits
}
/** Limits as stored (a JSON string, NULL before the feature): whatever is not a valid map reads as none. */
function parseLimits(s: string | null | undefined): Limits {
  if (!s) return {}
  try { return checkLimits(JSON.parse(s)) } catch { return {} }
}
const orNull = (s: string): string | null => (s === '' ? null : s)

const toMetric = (r: MetricRow): Metric => ({
  id: r.id, short_id: r.short_id, code: r.code, name: r.name,
  aggregation: r.aggregation, unit: orNull(r.unit), archived: !!r.archived, created_at: r.created_at, updated_at: r.updated_at,
})
const toPlan = (r: PlanRow): Plan => ({
  id: r.id, short_id: r.short_id, code: r.code, name: r.name, currency: r.currency,
  interval: r.interval, base_amount_cents: r.base_amount_cents, charges: parseCharges(r.charges), limits: parseLimits(r.limits), archived: !!r.archived,
  included_usage_cents: r.included_usage_cents ?? 0, bill_base: r.bill_base ?? 'arrears', product_id: r.product_id || null,
  created_at: r.created_at, updated_at: r.updated_at,
})

/**
 * A new plan code (1.4.0). Existing codes keep working: lookups are unchanged, only new ones are checked. A code that could
 * be a short id would be shadowed by one in a lookup by reference.
 */
export const PLAN_CODE = /^[a-z0-9][a-z0-9_-]{1,39}$/
/** The shape `generateShortId` makes. */
const SHORT_ID = /^[bcdfghjkmnpqrstvwxyz2-8]{6}$/
function checkPlanCode(code: string): void {
  if (!PLAN_CODE.test(code)) throw new StoreError(400, 'bad_code', `Plan code '${code}' must match ${PLAN_CODE.source}`)
  if (SHORT_ID.test(code)) throw new StoreError(400, 'bad_code', `Plan code '${code}' looks like a short id: use a code with a vowel, another length or a separator`)
}
function checkProductId(v: string): string {
  if (!v.trim() || v.length > 200) throw new StoreError(400, 'bad_product_id', 'product_id is a non-empty string of at most 200 characters')
  return v
}
/** The 1.4.0 plan fields as an event carries them: only what is not the default. */
function planExtras(p: { included_usage_cents: number; bill_base: BillBase; product_id: string | null }) {
  if (!Number.isSafeInteger(p.included_usage_cents) || p.included_usage_cents < 0) throw new StoreError(400, 'bad_included_usage', 'included_usage_cents must be a non-negative integer')
  return {
    ...(p.included_usage_cents ? { included_usage_cents: p.included_usage_cents } : {}),
    ...(p.bill_base === 'advance' ? { bill_base: p.bill_base } : {}),
    ...(p.product_id !== null ? { product_id: checkProductId(p.product_id) } : {}),
  }
}

/**
 * What the included amount pays of each drawing amount (cents): min(included, their sum), split pro rata. Each share is
 * rounded down and the cents left over go to the largest amount (ties: charge order), spilling to the next largest only
 * where the largest has no room, so the shares sum exactly to the covered total and none exceeds its amount.
 */
export function splitIncluded(included: number, amounts: number[]): number[] {
  const sum = amounts.reduce((a, b) => a + BigInt(b), 0n)
  const covered = BigInt(included) < sum ? BigInt(included) : sum
  if (covered <= 0n) return amounts.map(() => 0)
  const shares = amounts.map((a) => Number(covered * BigInt(a) / sum))
  let rest = Number(covered) - shares.reduce((a, b) => a + b, 0)
  for (const i of amounts.map((_, i) => i).sort((a, b) => amounts[b]! - amounts[a]! || a - b)) {
    const take = Math.min(rest, amounts[i]! - shares[i]!)
    shares[i]! += take
    rest -= take
  }
  return shares
}

export type Store = ReturnType<typeof createStore>

/** The operator's further service names per provider, `BILLING_PROVIDER_SERVICES=stripe:stripe-prod,stripe:other`. Read when asked. */
export function extraProviderServices(provider: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return (env['BILLING_PROVIDER_SERVICES'] ?? '').split(',').map((e) => e.trim().split(':'))
    .filter((p) => p.length === 2 && p[0] === provider && !!p[1]).map((p) => p[1]!)
}

/** A write that lost to another one made since the row was read. */
class Conflict extends Error {}

export function createStore(fb: FoldBase, policy: CancelPolicy = DEFAULT_POLICY) {
  const scoped = (org_id: string) => {
    const t = fb.withTenant(org_id)
    return {
      q: t.withAuth({ uid: 'billing-service', role: 'admin' }),
      metrics: t.catalog(MetricEvents),
      plans: t.catalog(PlanEvents),
      subscriptions: t.catalog(SubscriptionEvents),
      usage: t.catalog(UsageEvents),
      closes: t.catalog(CloseEvents),
      fees: t.catalog(FeeEvents),
      refunds: t.catalog(RefundEvents),
      attachments: t.catalog(AttachmentEvents),
      version: (streamId: string) => t.streamVersion(streamId).then((v) => v.version),
    }
  }

  // ── metrics ─────────────────────────────────────────────────────────────────
  async function metricRowByRef(org_id: string, ref: string): Promise<MetricRow | null> {
    const { q } = scoped(org_id)
    for (const field of ['id', 'short_id', 'code'] as const) {
      const res = await q.query<MetricRow>('metrics', { where: { [field]: { eq: ref } }, limit: 1 })
      if (res.rows[0]) return res.rows[0]
    }
    return null
  }
  /** Archived metrics are left out unless asked for: they are history, not something to put on a new plan. */
  async function listMetrics(org_id: string, opts: { include_archived?: boolean; all?: boolean } = {}): Promise<Metric[]> {
    const { q } = scoped(org_id)
    const res = await q.query<MetricRow>('metrics', { sort: ['-created_at'], limit: opts.all ? ALL : 500 })
    return newestFirst(res.rows).filter((r) => opts.include_archived || !r.archived).map(toMetric)
  }
  async function getMetric(org_id: string, ref: string): Promise<Metric | null> {
    const r = await metricRowByRef(org_id, ref); return r ? toMetric(r) : null
  }
  async function createMetric(org_id: string, input: CreateMetricInput, audit: Audit): Promise<Metric> {
    const taken = await getMetric(org_id, input.code)
    if (taken) throw new StoreError(409, 'code_taken', `Metric code '${input.code}' is taken${taken.archived ? ' (by an archived metric: its usage history keeps the code)' : ''}`)
    const { metrics } = scoped(org_id)
    const id = MetricEvents.newId(); const now = Date.now()
    await metrics.emit(id, 0, 'MetricCreated', { code: input.code, name: input.name, aggregation: input.aggregation, unit: input.unit ?? '', short_id: generateShortId(), at: now }, audit)
    return (await getMetric(org_id, id))!
  }
  async function updateMetric(org_id: string, ref: string, patch: UpdateMetricInput, audit: Audit): Promise<Metric> {
    const row = await metricRowByRef(org_id, ref); if (!row) throw new StoreError(404, 'not_found')
    if (row.archived) throw new StoreError(409, 'archived', 'An archived metric cannot be changed')
    const { metrics, version } = scoped(org_id)
    await metrics.emit(row.id, await version(row.id), 'MetricUpdated', { name: patch.name ?? row.name, aggregation: patch.aggregation ?? row.aggregation, unit: patch.unit ?? row.unit, at: Date.now() }, audit)
    return (await getMetric(org_id, row.id))!
  }
  async function archiveMetric(org_id: string, ref: string, audit: Audit): Promise<void> {
    const row = await metricRowByRef(org_id, ref); if (!row) throw new StoreError(404, 'not_found')
    if (row.archived) throw new StoreError(409, 'already_archived', 'Metric is already archived')
    // A live plan still charging for it would rate nothing for it from now on, silently: name the plans instead.
    const using = (await listPlans(org_id)).filter((p) => p.charges.some((c) => c.metric_code === row.code))
    if (using.length > 0) {
      throw new StoreError(409, 'metric_in_use', `Plans still charge for '${row.code}': ${using.map((p) => p.code).join(', ')} — change or archive them first`,
        { plans: using.map((p) => p.code) })
    }
    // Kept, not deleted: its usage history, the plans already archived and the subscriptions on them still read it.
    const { metrics, version } = scoped(org_id)
    await metrics.emit(row.id, await version(row.id), 'MetricArchived', {}, audit)
  }

  // ── plans ───────────────────────────────────────────────────────────────────
  async function planRowByRef(org_id: string, ref: string): Promise<PlanRow | null> {
    const { q } = scoped(org_id)
    for (const field of ['id', 'short_id', 'code'] as const) {
      const res = await q.query<PlanRow>('plans', { where: { [field]: { eq: ref } }, limit: 1 })
      if (res.rows[0]) return res.rows[0]
    }
    return null
  }
  /**
   * Check every charge and give it its exact price: a whole-cent `unit_amount_cents` OR a `unit_price` per N units, never
   * both. Each must name a metric that exists and is not archived (an archived metric is not put on a new charge).
   */
  async function validateCharges(org_id: string, charges: ChargeIn[]): Promise<Charge[]> {
    const out: Charge[] = []
    for (const c of charges) {
      const whole = c.unit_amount_cents !== undefined
      if (whole === (c.unit_price !== undefined)) throw new StoreError(400, 'bad_charge', 'a charge needs unit_amount_cents or unit_price, not both and not neither')
      if (whole && (!Number.isInteger(c.unit_amount_cents) || c.unit_amount_cents! < 0)) throw new StoreError(400, 'bad_charge', 'charge unit_amount_cents must be a non-negative integer')
      if (c.unit_price) {
        const { amount_cents, per_units } = c.unit_price
        if (!Number.isSafeInteger(amount_cents) || amount_cents < 0) throw new StoreError(400, 'bad_charge', 'unit_price.amount_cents must be a non-negative integer')
        if (!Number.isSafeInteger(per_units) || per_units < 1) throw new StoreError(400, 'bad_charge', 'unit_price.per_units must be a positive integer')
      }
      const metric = await getMetric(org_id, c.metric_code)
      if (!metric) throw new StoreError(400, 'unknown_metric', `Charge references unknown metric '${c.metric_code}'`)
      if (metric.archived) throw new StoreError(409, 'metric_archived', `Metric '${c.metric_code}' is archived and cannot be charged on a plan`)
      out.push(normalizeCharge({
        metric_code: c.metric_code, ...(whole ? { unit_amount_cents: c.unit_amount_cents } : { unit_price: c.unit_price }),
        ...(c.draws_on_included === undefined ? {} : { draws_on_included: c.draws_on_included }),
        ...(c.product_id === undefined ? {} : { product_id: checkProductId(c.product_id) }),
      }))
    }
    return out
  }
  /** Archived plans are left out unless asked for. They stay readable by ref and are still rated on the subscriptions they have. */
  async function listPlans(org_id: string, opts: { include_archived?: boolean; all?: boolean } = {}): Promise<Plan[]> {
    const { q } = scoped(org_id)
    const res = await q.query<PlanRow>('plans', { sort: ['-created_at'], limit: opts.all ? ALL : 500 })
    return newestFirst(res.rows).filter((r) => opts.include_archived || !r.archived).map(toPlan)
  }
  async function getPlan(org_id: string, ref: string): Promise<Plan | null> {
    const r = await planRowByRef(org_id, ref); return r ? toPlan(r) : null
  }
  async function createPlan(org_id: string, input: CreatePlanInput, audit: Audit): Promise<Plan> {
    checkPlanCode(input.code)
    const extras = planExtras({ included_usage_cents: input.included_usage_cents ?? 0, bill_base: input.bill_base ?? 'arrears', product_id: input.product_id ?? null })
    const taken = await getPlan(org_id, input.code)
    if (taken) throw new StoreError(409, 'code_taken', `Plan code '${input.code}' is taken${taken.archived ? ' (by an archived plan: its subscriptions keep the code)' : ''}`)
    const limits = input.limits === undefined ? undefined : checkLimits(input.limits)
    const charges = await validateCharges(org_id, input.charges ?? [])
    const { plans, version } = scoped(org_id)
    const id = PlanEvents.newId(); const now = Date.now()
    await plans.emit(id, 0, 'PlanCreated', { code: input.code, name: input.name, currency: input.currency, interval: input.interval ?? 'monthly', base_amount_cents: input.base_amount_cents ?? 0, charges: JSON.stringify(charges.map(storeCharge)), short_id: generateShortId(), ...extras, at: now }, audit)
    if (limits && Object.keys(limits).length > 0) await plans.emit(id, await version(id), 'PlanLimitsSet', { limits: JSON.stringify(limits), at: now }, audit)
    return (await getPlan(org_id, id))!
  }
  async function updatePlan(org_id: string, ref: string, patch: UpdatePlanInput, audit: Audit): Promise<Plan> {
    const row = await planRowByRef(org_id, ref); if (!row) throw new StoreError(404, 'not_found')
    if (row.archived) throw new StoreError(409, 'archived', 'An archived plan cannot be changed')
    const limits = patch.limits === undefined ? undefined : checkLimits(patch.limits)
    const charges = patch.charges ? await validateCharges(org_id, patch.charges) : parseCharges(row.charges)
    const { plans, version } = scoped(org_id)
    // PlanUpdated carries the plan's whole state: what the patch does not name is written as it is.
    const current = toPlan(row)
    const extras = planExtras({
      included_usage_cents: patch.included_usage_cents ?? current.included_usage_cents,
      bill_base: patch.bill_base ?? current.bill_base,
      product_id: patch.product_id === undefined ? current.product_id : patch.product_id,
    })
    if ([patch.name, patch.base_amount_cents, patch.charges, patch.included_usage_cents, patch.bill_base, patch.product_id].some((v) => v !== undefined)) {
      await plans.emit(row.id, await version(row.id), 'PlanUpdated', { name: patch.name ?? row.name, base_amount_cents: patch.base_amount_cents ?? row.base_amount_cents, charges: JSON.stringify(charges.map(storeCharge)), ...extras, at: Date.now() }, audit)
    }
    // Its own event: the limits are replaced whole, and what a plan change did not name stays as it was.
    if (limits) await plans.emit(row.id, await version(row.id), 'PlanLimitsSet', { limits: JSON.stringify(limits), at: Date.now() }, audit)
    return (await getPlan(org_id, row.id))!
  }
  async function archivePlan(org_id: string, ref: string, audit: Audit): Promise<void> {
    const row = await planRowByRef(org_id, ref); if (!row) throw new StoreError(404, 'not_found')
    if (row.archived) throw new StoreError(409, 'already_archived', 'Plan is already archived')
    // Subscriptions on it keep it: they are still rated, closed and invoiced at it. Only new ones are refused.
    const { plans, version } = scoped(org_id)
    await plans.emit(row.id, await version(row.id), 'PlanArchived', {}, audit)
  }

  // ── subscriptions ─────────────────────────────────────────────────────────--
  // A row folded from an event that predates `status` has NULL there, and was
  // an active subscription when it was written. Statuses are compared through
  // this, never on the raw column, so those rows are not lost to a filter.
  const statusOf = (r: SubscriptionRow): SubscriptionStatus => r.status ?? 'active'
  /** A plan with nothing to charge: no base fee, no metered charge. */
  const isFree = (p: Plan): boolean => p.base_amount_cents === 0 && p.charges.length === 0
  const toSubscription = (r: SubscriptionRow, plan_limits: Limits = {}): Subscription => ({
    id: r.id, short_id: r.short_id, customer_id: r.customer_id, customer_name: orNull(r.customer_name),
    plan_id: r.plan_id, plan_code: r.plan_code, currency: r.currency,
    status: statusOf(r), collection: r.collection ?? 'invoice',
    provider: r.provider || null, provider_ref: r.provider_ref || null,
    cancel_at_period_end: !!r.cancel_at_period_end, ended_reason: r.ended_reason || null,
    limits: { ...plan_limits, ...parseLimits(r.limits_override) }, limits_override: parseLimits(r.limits_override),
    billing_anchor_day: r.billing_anchor_day ?? null,
    interval: r.interval ?? 'monthly',
    pending_plan_id: r.pending_plan_id || null, pending_plan_code: r.pending_plan_code || null, pending_plan_at: r.pending_plan_id ? r.pending_plan_at : null,
    current_period_start: r.current_period_start, current_period_end: r.current_period_end,
    started_at: r.started_at, created_at: r.created_at, updated_at: r.updated_at,
  })
  async function subRowByRef(org_id: string, ref: string): Promise<SubscriptionRow | null> {
    const { q } = scoped(org_id)
    for (const field of ['id', 'short_id'] as const) {
      const res = await q.query<SubscriptionRow>('subscriptions', { where: { [field]: { eq: ref } }, limit: 1 })
      if (res.rows[0]) return res.rows[0]
    }
    return null
  }
  async function listSubscriptions(org_id: string, opts: { status?: string; customer_id?: string; all?: boolean } = {}): Promise<Subscription[]> {
    const rows = newestFirst(await listSubscriptionRows(org_id, opts))
    const limits = await planLimitsById(org_id)
    return (opts.all ? rows : rows.slice(0, 500)).map((r) => toSubscription(r, limits.get(r.plan_id)))
  }
  async function getSubscription(org_id: string, ref: string): Promise<Subscription | null> {
    const r = await subRowByRef(org_id, ref)
    if (!r) return null
    const plan = await planRowByRef(org_id, r.plan_id) // no snapshot: the plan's limits as they are now
    return toSubscription(r, plan ? parseLimits(plan.limits) : {})
  }
  /** Every plan's current limits by plan id; a plan that no longer exists has none. */
  async function planLimitsById(org_id: string): Promise<Map<string, Limits>> {
    const { q } = scoped(org_id)
    const res = await q.query<PlanRow>('plans', { limit: 500 })
    return new Map(res.rows.map((p) => [p.id, parseLimits(p.limits)]))
  }
  /** Set (or clear, with `{}`/null) what is different for this customer alone. */
  async function setSubscriptionLimits(org_id: string, ref: string, limits_override: unknown, audit: Audit): Promise<Subscription> {
    const row = await subRowByRef(org_id, ref); if (!row) throw new StoreError(404, 'not_found')
    const checked = limits_override === null ? {} : checkLimits(limits_override)
    const { subscriptions, version } = scoped(org_id)
    await subscriptions.emit(row.id, await version(row.id), 'SubscriptionLimitsSet', { limits_override: JSON.stringify(checked), at: Date.now() }, audit).catch((e: unknown) => {
      if (e instanceof FoldBaseError && e.status === 409) throw new StoreError(409, 'conflict', 'Subscription changed concurrently — retry')
      throw e
    })
    return (await getSubscription(org_id, row.id))!
  }
  /** Create with a pre-resolved customer (via customers-service) + a plan ref. */
  const LIVE: readonly SubscriptionStatus[] = ['incomplete', 'active', 'past_due']
  /** A customer's subscriptions that are not over: incomplete, active, past_due. */
  async function liveRowsOf(org_id: string, customer_id: string): Promise<SubscriptionRow[]> {
    const { q } = scoped(org_id)
    const res = await q.query<SubscriptionRow>('subscriptions', { where: { customer_id: { eq: customer_id } }, limit: 200 })
    return res.rows.filter((r) => LIVE.includes(statusOf(r)))
  }
  /** Whether a row is on a free plan. A plan that no longer exists is not assumed free. */
  async function onFreePlan(org_id: string, r: SubscriptionRow): Promise<boolean> {
    const plan = await getPlan(org_id, r.plan_id)
    return !!plan && isFree(plan)
  }

  // ── periods ───────────────────────────────────────────────────────────────
  const collectionOf = (r: SubscriptionRow): Collection => r.collection ?? 'invoice'
  const anchorOf = (r: SubscriptionRow): number | null => r.billing_anchor_day || null
  const yearly = (r: SubscriptionRow): boolean => r.interval === 'yearly'
  /** The end of the period that starts at `start`, on this subscription's own cycle. */
  const periodEndFrom = (r: SubscriptionRow, start: number): number => {
    if (yearly(r)) return per.addYear(start, new Date(r.started_at).getUTCDate())
    const a = anchorOf(r)
    return a ? per.nextBoundary(a, start) : per.addMonth(start, new Date(r.started_at).getUTCDate())
  }
  /**
   * How much of a full period a period `[start, end)` charges for, in calendar days, or null for all of it (D1). Short at
   * the front: the first period of an anchored subscription that did not start on its anchor, counted against the full
   * anchor period that contains it. Short at the back: canceled at `until`, which counts the day it happens on.
   */
  function shortPeriod(r: SubscriptionRow, start: number, end: number, until?: number): { days: number; of_days: number } | null {
    const a = anchorOf(r)
    const of_days = a ? per.daysBetween(per.previousBoundary(a, start), per.nextBoundary(a, start)) : per.daysBetween(start, end)
    let days = a ? per.daysBetween(start, per.nextBoundary(a, start)) : of_days
    if (until !== undefined && until < end) days = Math.min(days, per.daysBetween(start, until) + 1)
    days = Math.max(0, Math.min(days, of_days))
    return days >= of_days ? null : { days, of_days }
  }
  /** Rounded once, half up to the cent. */
  const prorate = (cents: number, part: { days: number; of_days: number } | null): number =>
    part ? Number(dec.divRoundHalfUp(BigInt(cents) * BigInt(part.days), BigInt(part.of_days))) : cents

  /** `product_id` goes on a line only when there is one. */
  const product = (product_id: string | null): { product_id?: string } => (product_id ? { product_id } : {})
  /** A base fee invoiced before its period: says which period it is for. */
  const advanceLine = (plan: Plan, cents: number, start: number, end: number, part: { days: number; of_days: number } | null): InvoiceLine => ({
    description: `${plan.code} base fee in advance, ${per.dateOf(start)} to ${per.dateOf(end)}${part ? ` (${part.days}/${part.of_days} days)` : ''}`,
    quantity: 1, unit_price_cents: cents, ...product(plan.product_id),
  })

  /** Whether a period's own fee was invoiced before its close: by its first-fee marker, or on the previous period's close. */
  async function feeInvoiced(org_id: string, subscription_id: string, period: number): Promise<boolean> {
    if (await rowById(org_id, 'fees', periodStreamId('fee', subscription_id, period))) return true
    return (await rowsOf<CloseRow>(org_id, 'closes', subscription_id)).some((c) => c.advance_period === period)
  }

  /**
   * Create with a pre-resolved customer (via customers-service) + a plan ref. On a `bill_base: 'advance'` plan collected by
   * invoice the first fee is invoiced here; if that fails the subscription stands, `warning` says so, and the first close
   * bills the fee.
   */
  async function createSubscription(org_id: string, input: CreateSubscriptionData, audit: Audit, invoicer: Invoicer): Promise<{ subscription: Subscription; warning?: string }> {
    const plan = await getPlan(org_id, input.plan_ref)
    if (!plan) throw new StoreError(404, 'plan_not_found', `Plan not found: ${input.plan_ref}`)
    if (plan.archived) throw new StoreError(409, 'plan_archived', `Plan '${plan.code}' is archived: new subscriptions cannot be put on it`)
    const collection = input.collection ?? 'invoice'
    // Nothing to collect means nothing to wait for: a free plan is active
    // whoever would have collected. A paid plan a provider collects waits for
    // the provider to report the first payment.
    const status = collection === 'provider' && !isFree(plan) ? 'incomplete' : 'active'

    const now = Date.now()
    const isYearly = plan.interval === 'yearly'
    let period = { start: now, end: isYearly ? per.addYear(now) : per.addMonth(now), started_at: now }
    let anchor: number | null = null
    if (isYearly && input.billing_anchor_day !== undefined) {
      throw new StoreError(400, 'bad_anchor', `Plan '${plan.code}' is yearly: its periods run from the day the subscription starts, so there is no billing_anchor_day (give start_date for a past start)`)
    }
    if (isYearly && input.start_date !== undefined) {
      if (collection === 'provider') throw new StoreError(400, 'anchor_not_applicable', 'A payment provider sets the periods of what it collects: no anchor or start date')
      const date = per.parseDate(input.start_date)
      if (!date) throw new StoreError(400, 'bad_start_date', `start_date is a date, YYYY-MM-DD (got '${input.start_date}')`)
      const started_at = per.startOfDate(date)
      if (started_at > now) throw new StoreError(400, 'start_date_in_future', `start_date ${input.start_date} is in the future`)
      // The yearly period that contains now: nothing before it is created or invoiced.
      period = { ...per.yearContaining(started_at, now), started_at }
    } else if (input.billing_anchor_day !== undefined || input.start_date !== undefined) {
      if (input.billing_anchor_day !== undefined && input.start_date !== undefined) {
        throw new StoreError(400, 'bad_anchor', 'Give billing_anchor_day or start_date, not both')
      }
      if (collection === 'provider') throw new StoreError(400, 'anchor_not_applicable', 'A payment provider sets the periods of what it collects: no anchor or start date')
      if (input.start_date !== undefined) {
        const date = per.parseDate(input.start_date)
        if (!date) throw new StoreError(400, 'bad_start_date', `start_date is a date, YYYY-MM-DD (got '${input.start_date}')`)
        const started_at = per.startOfDate(date)
        if (started_at > now) throw new StoreError(400, 'start_date_in_future', `start_date ${input.start_date} is in the future`)
        anchor = date.day
        // The anchor period that contains now: nothing before it is created or invoiced.
        period = { start: per.previousBoundary(anchor, now), end: per.nextBoundary(anchor, now), started_at }
      } else {
        const day = input.billing_anchor_day!
        if (!Number.isInteger(day) || day < 1 || day > 31) throw new StoreError(400, 'bad_anchor', 'billing_anchor_day is a day of the month, 1 to 31')
        anchor = day
        period = { start: now, end: per.nextBoundary(anchor, now), started_at: now }
      }
    }

    // One live subscription per customer. The single exception is the way up
    // from a free plan to a paid one a provider collects: that opens
    // `incomplete` beside the free one, and the free one is ended as
    // `upgraded` only once the provider reports the payment — so a customer who
    // abandons the checkout is still on the free plan, not on nothing.
    const live = await liveRowsOf(org_id, input.customer_id)
    if (live.length > 0) {
      const upgrading = status === 'incomplete' && live.every((r) => statusOf(r) === 'active')
        && (await Promise.all(live.map((r) => onFreePlan(org_id, r)))).every(Boolean)
      if (!upgrading) {
        throw new StoreError(409, 'already_subscribed', 'This customer already has a live subscription — change its plan, or end it first',
          { subscription_id: live[0]!.id })
      }
    }
    const { subscriptions } = scoped(org_id)
    const id = SubscriptionEvents.newId()
    await subscriptions.emit(id, 0, 'SubscriptionCreated', {
      customer_id: input.customer_id, customer_name: input.customer_name,
      plan_id: plan.id, plan_code: plan.code, currency: plan.currency,
      current_period_start: period.start, current_period_end: period.end, started_at: period.started_at,
      short_id: generateShortId(), status, collection,
      ...(anchor ? { billing_anchor_day: anchor } : {}), ...(isYearly ? { interval: 'yearly' as const } : {}), at: now,
    }, audit)

    let warning: string | undefined
    if (collection === 'invoice' && plan.bill_base === 'advance') {
      try {
        const made = (await subRowByRef(org_id, id))!
        const { current_period_start: start, current_period_end: end } = made
        await invoiceFee(org_id, made, plan, { start, end, part: shortPeriod(made, start, end) }, audit, invoicer)
      } catch (e) {
        warning = `The subscription was created, but its first fee was not invoiced (${(e as Error).message}). The first period close will invoice it.`
      }
    }
    return { subscription: (await getSubscription(org_id, id))!, ...(warning ? { warning } : {}) }
  }
  /** A period's advance fee on an invoice of its own, with its marker: a first fee, or one in a new currency. */
  async function invoiceFee(org_id: string, sub: SubscriptionRow, plan: Plan, period: { start: number; end: number; part: { days: number; of_days: number } | null; due_date?: DocumentDate | undefined }, audit: Audit, invoicer: Invoicer): Promise<DocumentDate | undefined> {
    const { start, end, part } = period
    const cents = prorate(plan.base_amount_cents, part)
    if (cents <= 0) return undefined
    // A fee in advance belongs to its period's first day.
    const inv = await raise(invoicer, {
      customer_id: sub.customer_id, currency: plan.currency, lines: [advanceLine(plan, cents, start, end, part)],
      metadata: { billing_subscription_id: sub.id, billing_period_start: start, billing_period_end: end },
      document_date: datedOn(start),
    }, period.due_date)
    const { fees } = scoped(org_id)
    await fees.emit(periodStreamId('fee', sub.id, start), 0, 'FeeInvoiced', { subscription_id: sub.id, period: start, period_end: end, invoice_id: inv.id, total_cents: cents, currency: plan.currency, at: Date.now() }, audit)
    return inv.date_shifted_from
  }
  /** Raise one invoice, refusing a due date before its document date before anything is drafted. */
  function raise(invoicer: Invoicer, o: Parameters<Invoicer>[0], due_date: DocumentDate | undefined): ReturnType<Invoicer> {
    if (due_date && compareDocumentDate(due_date, o.document_date) < 0) {
      throw new StoreError(409, 'due_before_document_date', `due_date ${due_date} is before the invoice's document_date ${o.document_date}`)
    }
    return invoicer({ ...o, ...(due_date ? { due_date } : {}) })
  }
  /** A subscription whose plan and end belong to the payment provider that collects it. */
  const managedByProvider = (r: SubscriptionRow): boolean => !!r.provider_ref
  const providerManaged = (r: SubscriptionRow) => new StoreError(409, 'managed_by_provider',
    `Collected by ${r.provider}: change or end it through the provider, which reports back here`)

  // ── the withdrawal right ──────────────────────────────────────────────────
  /** Day 0 is the start date; `days` after it is still inside, the next one is not. 0 days: no window at all. */
  const within = (days: number, from: number, now: number): boolean => days > 0 && per.daysBetween(from, now) <= days
  /**
   * What the right still allows on this subscription: `self_cancel` (a member may cancel at once) and `refund` (no fee
   * for the days used, and what was invoiced in advance is owed back). A customer who used it, on any subscription here,
   * has neither on one that started within the cooldown.
   */
  async function withdrawalRight(org_id: string, sub: SubscriptionRow, now: number): Promise<{ self_cancel: boolean; refund: boolean }> {
    const self_cancel = within(policy.self_cancel_days, sub.started_at, now)
    const refund = within(policy.refund_days, sub.started_at, now)
    if (!self_cancel && !refund) return { self_cancel, refund }
    const { q } = scoped(org_id)
    const res = await q.query<SubscriptionRow>('subscriptions', { where: { customer_id: { eq: sub.customer_id } }, limit: ALL })
    const used = res.rows.some((r) => r.id !== sub.id && !!r.withdrawn_at && within(policy.withdrawal_cooldown_days, r.withdrawn_at, sub.started_at))
    return used ? { self_cancel: false, refund: false } : { self_cancel, refund }
  }

  /**
   * Record what was invoiced in advance for the periods from the current one on, as owed back. billing refunds nothing
   * itself. One record per period, written before the cancel, so a retried cancel records it once.
   */
  async function recordRefunds(org_id: string, sub: SubscriptionRow, from: number, audit: Audit): Promise<boolean> {
    const owed: Array<{ period: number; invoice_id: string; amount_cents: number; currency: string }> = []
    for (const f of await rowsOf<FeeRow>(org_id, 'fees', sub.id)) owed.push({ period: f.period, invoice_id: f.invoice_id, amount_cents: f.total_cents, currency: f.currency })
    for (const c of await rowsOf<CloseRow>(org_id, 'closes', sub.id)) {
      if (c.advance_period && c.advance_fee_cents) owed.push({ period: c.advance_period, invoice_id: c.invoice_id, amount_cents: c.advance_fee_cents, currency: c.currency })
    }
    const due = owed.filter((o) => o.period >= from)
    const { refunds } = scoped(org_id)
    for (const o of due) {
      try {
        await refunds.emit(periodStreamId('refund', sub.id, o.period), 0, 'RefundDue', {
          subscription_id: sub.id, customer_id: sub.customer_id, period: o.period, invoice_id: o.invoice_id,
          amount_cents: o.amount_cents, currency: o.currency, reason: 'withdrawal', at: Date.now(),
        }, audit)
      } catch (e) {
        if (!(e instanceof FoldBaseError && e.status === 409)) throw e
      }
    }
    return due.length > 0
  }

  /**
   * Set or undo "cancel at period end". Each change a non-admin makes counts against the period's limit; asking for what
   * is already so changes and counts nothing.
   */
  async function setCancelAtPeriodEnd(org_id: string, id: string, value: boolean, reason: string, caller: Caller, audit: Audit): Promise<void> {
    const { subscriptions, version } = scoped(org_id)
    const at_version = await version(id) // read before the row: a concurrent change makes this write conflict
    const row = (await subRowByRef(org_id, id))!
    if (!!row.cancel_at_period_end === value) return
    const used = row.toggle_period === row.current_period_start ? row.toggle_count ?? 0 : 0
    if (!caller.admin && used >= policy.cancel_toggles_per_period) {
      throw new StoreError(429, 'too_many_changes', `Cancel at period end was changed ${used} times this period: try again in the next one, or ask an administrator`)
    }
    await subscriptions.emit(id, at_version, 'SubscriptionCancelAtPeriodEndSet', {
      cancel_at_period_end: value, ...(value ? { reason } : {}),
      toggle_period: row.current_period_start, toggle_count: used + (caller.admin ? 0 : 1), at: Date.now(),
    }, audit).catch((e: unknown) => {
      if (e instanceof FoldBaseError && e.status === 409) throw new StoreError(409, 'conflict', 'Subscription changed concurrently — retry')
      throw e
    })
  }

  /** Undo "cancel at period end", before the period ends. */
  async function resumeSubscription(org_id: string, ref: string, caller: Caller, audit: Audit): Promise<Subscription> {
    const row = await subRowByRef(org_id, ref); if (!row) throw new StoreError(404, 'not_found')
    if (statusOf(row) === 'canceled') throw new StoreError(409, 'already_canceled', 'Subscription is already canceled')
    if (managedByProvider(row)) throw providerManaged(row)
    if (collectionOf(row) !== 'invoice') throw new StoreError(409, 'not_invoice_collected', 'A provider collects this subscription: resume it there')
    if (row.cancel_at_period_end && row.current_period_end <= Date.now()) {
      throw new StoreError(409, 'period_ended', 'The period has ended: the cancel can no longer be undone')
    }
    await setCancelAtPeriodEnd(org_id, row.id, false, '', caller, audit)
    return (await getSubscription(org_id, row.id))!
  }

  // ── refunds due ───────────────────────────────────────────────────────────
  const toRefund = (r: RefundRow): Refund => ({
    id: r.id, subscription_id: r.subscription_id, customer_id: r.customer_id, period_start: r.period, invoice_id: r.invoice_id,
    amount_cents: r.amount_cents, currency: r.currency, reason: r.reason, status: r.status, note: r.note || null,
    created_at: r.created_at, settled_at: r.settled_at ?? null,
  })
  /** Newest first, cut by the database. */
  async function listRefunds(org_id: string, opts: { status?: RefundStatus; page?: { limit: number; offset: number } } = {}): Promise<Refund[]> {
    const { q } = scoped(org_id)
    const res = await q.query<RefundRow>('refunds', {
      ...(opts.status ? { where: { status: { eq: opts.status } } } : {}),
      sort: ['-created_at', '-id'], ...(opts.page ?? { limit: 500 }),
    })
    return res.rows.map(toRefund)
  }
  /** Say that somebody gave the money back, and how. */
  async function settleRefund(org_id: string, id: string, note: string, audit: Audit): Promise<Refund> {
    const { q, refunds, version } = scoped(org_id)
    const find = async () => (await q.query<RefundRow>('refunds', { where: { id: { eq: id } }, limit: 1 })).rows[0]
    const at_version = await version(id)
    const row = await find()
    if (!row) throw new StoreError(404, 'not_found', `Refund not found: ${id}`)
    if (row.status === 'settled') throw new StoreError(409, 'already_settled', 'This refund is already settled')
    await refunds.emit(id, at_version, 'RefundSettled', { note, at: Date.now() }, audit).catch((e: unknown) => {
      if (e instanceof FoldBaseError && e.status === 409) throw new StoreError(409, 'already_settled', 'This refund is already settled')
      throw e
    })
    return toRefund((await find())!)
  }

  /**
   * End a subscription. An invoice-collected one either stops at the end of its period (`at_period_end`: the close that
   * ends the period invoices it and cancels) or now, in which case the current period is closed and invoiced up to now
   * first.
   *
   * Cancelling at once is a member's only inside the withdrawal window; later it takes `billing.subscription.manage`.
   * Inside the refund window no fee is charged for the days used (usage still is) and a fee invoiced in advance is
   * recorded as owed back; outside it nothing is credited. A provider-collected subscription nobody charges yet is not
   * held to any of this.
   */
  async function cancelSubscription(org_id: string, ref: string, input: CancelInput, caller: Caller, audit: Audit, invoicer: Invoicer): Promise<Subscription> {
    const row = await subRowByRef(org_id, ref); if (!row) throw new StoreError(404, 'not_found')
    if (statusOf(row) === 'canceled') throw new StoreError(409, 'already_canceled', 'Subscription is already canceled')
    // Ending it here while the provider keeps charging would be a customer
    // billed for nothing. An attempt the provider never linked has nobody
    // charging it and may be ended here (an abandoned or expired checkout).
    if (managedByProvider(row)) throw providerManaged(row)
    const { subscriptions, version } = scoped(org_id)
    if (input.at_period_end) {
      if (collectionOf(row) !== 'invoice') throw new StoreError(409, 'not_invoice_collected', 'A provider collects this subscription: cancel at period end is the provider\'s to report')
      await setCancelAtPeriodEnd(org_id, row.id, true, input.reason, caller, audit)
      return (await getSubscription(org_id, row.id))!
    }
    let withdrawn_at: number | undefined
    if (collectionOf(row) === 'invoice' && statusOf(row) === 'active') {
      const now = Date.now()
      const right = await withdrawalRight(org_id, row, now)
      if (!caller.admin && !right.self_cancel) {
        throw new StoreError(403, 'forbidden', 'Past the withdrawal window an administrator cancels at once; you can cancel at period end',
          { permission: 'billing.subscription.manage' })
      }
      const plan = await getPlan(org_id, row.plan_id)
      await closeForCancel(org_id, row, { waive_fee: right.refund }, audit, invoicer)
      const refunded = right.refund && await recordRefunds(org_id, row, row.current_period_start, audit)
      // Used, and so not to be had again for a while: a refund, or a member's own cancel, of a plan that has a fee.
      const used = refunded || (!!plan && plan.base_amount_cents > 0 && (right.refund || (right.self_cancel && !caller.admin)))
      if (used) withdrawn_at = now
    }
    await subscriptions.emit(row.id, await version(row.id), 'SubscriptionCanceled', { reason: input.reason, ...(withdrawn_at ? { withdrawn_at } : {}), at: Date.now() }, audit)
    return (await getSubscription(org_id, row.id))!
  }

  /**
   * Whether a service is the provider's own: `stripe` for provider `stripe`, also when it signs as `stripe-service`, and
   * any further name the operator gives it in `BILLING_PROVIDER_SERVICES` (`stripe:<client id>,…`) when its client id is
   * something else.
   */
  const isProvidersService = (provider: string, name: string): boolean => !!provider && !!name
    && (name === provider || name === `${provider}-service` || extraProviderServices(provider).includes(name))
  /**
   * The provider's own service ends a subscription it manages without a report: the provider can no longer see it
   * (`provider_mode_switched`). It ends at once. Nothing is invoiced, no withdrawal is weighed and nothing is recorded as
   * owed back: the provider collected. Ending one that has ended already writes nothing.
   */
  async function releaseByProvider(org_id: string, ref: string, reason: string, service: ProviderService, audit: Audit): Promise<Subscription> {
    if (!(RELEASE_REASONS as readonly string[]).includes(reason)) {
      throw new StoreError(400, 'bad_reason', `reason is one of: ${RELEASE_REASONS.join(', ')}`, { reasons: [...RELEASE_REASONS] })
    }
    const { subscriptions, version } = scoped(org_id)
    const found = await subRowByRef(org_id, ref); if (!found) throw new StoreError(404, 'not_found', `Subscription not found: ${ref}`)
    const at_version = await version(found.id) // read before the row: a concurrent change makes this write conflict
    const row = (await subRowByRef(org_id, found.id))!
    if (!managedByProvider(row)) throw new StoreError(409, 'not_provider_managed', 'No payment provider manages this subscription: cancel it instead')
    if (!isProvidersService(row.provider ?? '', service.name)) {
      throw new StoreError(403, 'forbidden', `Only the service of ${row.provider}, the provider that manages this subscription, may release it`)
    }
    if (statusOf(row) === 'canceled') return (await getSubscription(org_id, row.id))!
    await subscriptions.emit(row.id, at_version, 'SubscriptionReleasedByProvider', {
      reason: reason as ReleaseReason, provider: row.provider!, provider_ref: row.provider_ref!, by: service.actor, at: Date.now(),
    }, audit).catch((e: unknown) => {
      if (e instanceof FoldBaseError && e.status === 409) throw new StoreError(409, 'conflict', 'Subscription changed concurrently — retry')
      throw e
    })
    return (await getSubscription(org_id, row.id))!
  }

  // ── usage (metering, ADR-011) ─────────────────────────────────────────────--
  const toUsage = (r: UsageRow): Usage => ({
    id: r.id, subscription_id: r.subscription_id, metric_code: r.metric_code,
    quantity: r.quantity, period: r.period, transaction_id: r.transaction_id,
    // Recorded before 1.5.0: all that is known of when it happened is when it was recorded.
    occurred_at: r.occurred_at ?? r.created_at,
    created_at: r.created_at,
  })
  /** Deterministic usage stream id = the idempotency key. Re-ingest → same id → conflict. */
  function usageStreamId(subscription_id: string, transaction_id: string): string {
    return createHash('sha256').update(`${subscription_id}:${transaction_id}`).digest('hex')
  }
  async function getUsageById(org_id: string, id: string): Promise<Usage | null> {
    const { q } = scoped(org_id)
    const res = await q.query<UsageRow>('usage', { where: { id: { eq: id } }, limit: 1 })
    return res.rows[0] ? toUsage(res.rows[0]) : null
  }
  /**
   * The start of the period a reading that happened at `t` belongs to (workspace ADR 0010 D4): chosen by when it
   * happened, never by when it was sent. A period that was closed, or lies before the current one, takes nothing more.
   * A period that has ended and is not closed yet still does; so do the ones after it.
   */
  async function usagePeriodOf(org_id: string, sub: SubscriptionRow, t: number): Promise<number> {
    const closedAlready = (start: number) => new StoreError(409, 'period_closed',
      `The period ${per.dateOf(t)} falls in is closed: usage that happened then can no longer be billed`, { period_start: start })
    // A provider sets and charges its own periods: billing knows only the current one. Its start is by the provider's clock.
    if (collectionOf(sub) === 'provider') {
      if (t < sub.current_period_start - CLOCK_SKEW_MS) throw closedAlready(sub.current_period_start)
      return sub.current_period_start
    }
    if (t < sub.started_at) throw new StoreError(400, 'occurred_before_start', `occurred_at ${new Date(t).toISOString()} is before the subscription started`)
    // billing moves past a period only by closing it (or never made it: before an anchored subscription's current one).
    if (t < sub.current_period_start) throw closedAlready(sub.current_period_start)
    let start = sub.current_period_start, end = sub.current_period_end
    if (t >= end && sub.cancel_at_period_end) throw new StoreError(409, 'subscription_ended', `The subscription ends on ${per.dateOf(end)}: nothing after it is billed`)
    while (t >= end) { start = end; end = periodEndFrom(sub, start) }
    if (await rowById(org_id, 'closes', periodStreamId('close', sub.id, start))) throw closedAlready(start)
    return start
  }
  /** Append-only, idempotent ingest. A repeated transaction_id is a no-op (ADR-011 §1), whenever it is repeated. */
  async function recordUsage(org_id: string, input: RecordUsageInput, audit: Audit): Promise<Usage> {
    const sub = await subRowByRef(org_id, input.subscription_id)
    if (!sub) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${input.subscription_id}`)
    const id = usageStreamId(sub.id, input.transaction_id)
    // Already recorded: the retry of a reading whose period has closed since is not a new reading.
    const known = await getUsageById(org_id, id)
    if (known) return known
    if (statusOf(sub) === 'canceled') throw new StoreError(409, 'subscription_canceled', 'Cannot record usage on a canceled subscription')
    const metric = await getMetric(org_id, input.metric_code)
    if (!metric) throw new StoreError(400, 'unknown_metric', `Unknown metric '${input.metric_code}'`)
    if (!Number.isFinite(input.quantity) || input.quantity < 0) throw new StoreError(400, 'bad_quantity', 'quantity must be a non-negative number')
    const now = Date.now()
    const occurred_at = input.occurred_at === undefined ? now : instantOf('occurred_at', input.occurred_at)
    if (occurred_at > now + CLOCK_SKEW_MS) throw new StoreError(400, 'occurred_at_in_future', 'occurred_at is in the future')
    const period = await usagePeriodOf(org_id, sub, occurred_at)
    const { usage } = scoped(org_id)
    try {
      await usage.emit(id, 0, 'UsageRecorded', {
        subscription_id: sub.id, metric_code: metric.code, quantity: input.quantity,
        period, transaction_id: input.transaction_id, occurred_at, at: now,
      }, audit)
    } catch (e) {
      // Duplicate transaction_id → version-0 conflict → idempotent no-op.
      if (!(e instanceof FoldBaseError && e.status === 409)) throw e
    }
    return (await getUsageById(org_id, id))!
  }
  /**
   * Newest recorded first. With `page`, the database cuts it: usage is the list that grows without bound. `from` / `to`
   * (both included) are compared with `occurred_at`; a reading from before 1.5.0 has none and is compared by when it was
   * recorded.
   */
  async function listUsage(org_id: string, opts: { subscription_id: string; period?: number; from?: string; to?: string; page?: { limit: number; offset: number } }): Promise<Usage[]> {
    const sub = await subRowByRef(org_id, opts.subscription_id)
    if (!sub) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${opts.subscription_id}`)
    const from = opts.from === undefined ? undefined : instantOf('from', opts.from, 'start')
    const to = opts.to === undefined ? undefined : instantOf('to', opts.to, 'end')
    if (from !== undefined && to !== undefined && from > to) throw new StoreError(400, 'bad_range', 'from is after to')
    const within = (column: 'occurred_at' | 'created_at') => [
      ...(from === undefined ? [] : [{ [column]: { gte: from } }]),
      ...(to === undefined ? [] : [{ [column]: { lte: to } }]),
    ]
    const of: Record<string, unknown> = { subscription_id: { eq: sub.id }, ...(opts.period !== undefined ? { period: { eq: opts.period } } : {}) }
    const where = from === undefined && to === undefined ? of
      : { and: [of, { or: [{ and: within('occurred_at') }, { and: [{ occurred_at: { eq: null } }, ...within('created_at')] }] }] }
    const { q } = scoped(org_id)
    const res = await q.query<UsageRow>('usage', { where: where as never, sort: ['-created_at', '-id'], ...(opts.page ?? { limit: 1000 }) })
    return res.rows.map(toUsage)
  }
  /** Aggregate usage readings exactly (decimals, not doubles): count the readings, add them, or take the peak. */
  function aggregate(rows: UsageRow[], agg: Aggregation): dec.Dec {
    if (!rows.length) return dec.ZERO
    if (agg === 'count') return { int: BigInt(rows.length), scale: 0 }
    const values = rows.map((r) => dec.fromNumber(r.quantity))
    return values.reduce(agg === 'max' ? dec.max : dec.add, dec.ZERO)
  }
  /** The exact price as text in the currency's major unit: `1.00 USD per 21900 ru_minutes`, `0.02 EUR per api_calls`. */
  const priceText = (c: Charge, currency: string): string =>
    `${dec.major(c.unit_price.amount_cents)} ${currency} per ${c.unit_price.per_units === 1 ? '' : `${c.unit_price.per_units} `}${c.metric_code}`
  /**
   * What closing a subscription's period invoices. Read-only; the preview, the close and an immediate cancel are this one
   * function. Each line is quantity × price computed exactly and rounded half up to whole cents once; the included usage
   * is taken off the charges that draw on it. The fee is this period's own (prorated for a short period, nothing when it
   * was invoiced in advance) plus, on an advance plan that goes on, the next period's. An archived plan or metric still
   * rates the subscriptions that have it.
   *
   * `until`: the subscription ends then, so only that part of the period is charged. `last`: nothing follows this period.
   * `waive_fee`: the period's own fee is not charged (a withdrawal).
   */
  async function computePeriod(org_id: string, sub: SubscriptionRow, plan: Plan, period: number, opts: { until?: number; last?: boolean; waive_fee?: boolean } = {}) {
    const current = period === sub.current_period_start
    const end = current ? sub.current_period_end : periodEndFrom(sub, period)
    const { q } = scoped(org_id)
    const rated: Array<Omit<RatedLine, 'covered_cents' | 'overage_cents'>> = []
    for (const charge of plan.charges) {
      const metric = await getMetric(org_id, charge.metric_code)
      const agg: Aggregation = metric?.aggregation ?? 'sum'
      const res = await q.query<UsageRow>('usage', { where: { subscription_id: { eq: sub.id }, metric_code: { eq: charge.metric_code }, period: { eq: period } }, limit: 5000 })
      const quantity = aggregate(res.rows, agg)
      let amount_cents: number
      try { amount_cents = dec.lineCents(quantity, charge.unit_price.amount_cents, charge.unit_price.per_units) } catch (e) {
        throw new StoreError(422, 'amount_too_large', `${charge.metric_code}: ${(e as Error).message}`)
      }
      rated.push({
        metric_code: charge.metric_code, aggregation: agg, quantity: dec.toNumber(quantity),
        unit_amount_cents: charge.unit_amount_cents, unit_price: charge.unit_price, unit_price_text: priceText(charge, plan.currency), amount_cents,
        draws_on_included: charge.draws_on_included, product_id: charge.product_id,
      })
    }
    const drawing = rated.filter((l) => l.draws_on_included)
    const shares = splitIncluded(plan.included_usage_cents, drawing.map((l) => l.amount_cents))
    const lines: RatedLine[] = rated.map((l) => {
      const covered_cents = l.draws_on_included ? shares[drawing.indexOf(l)]! : 0
      return { ...l, covered_cents, overage_cents: l.amount_cents - covered_cents }
    })

    const invoice_attached = !!(await rowById(org_id, 'attachments', periodStreamId('attach', sub.id, period)))
    const proration = shortPeriod(sub, period, end, opts.until)
    const base_amount_cents = opts.waive_fee || invoice_attached || (await feeInvoiced(org_id, sub.id, period)) ? 0 : prorate(plan.base_amount_cents, proration)
    // The next period's fee, in advance: only for a subscription that goes on.
    const goesOn = !opts.last && opts.until === undefined && current && collectionOf(sub) === 'invoice' && statusOf(sub) === 'active' && !sub.cancel_at_period_end
    // The next period is on the plan waiting to take over, if one is. In another currency its fee cannot be on this
    // invoice: the close raises it on its own when the period rolls.
    const next = (goesOn ? await pendingPlan(org_id, sub) : null) ?? plan
    const advance_fee_cents = goesOn && next.bill_base === 'advance' && next.currency === plan.currency ? next.base_amount_cents : 0
    const overage = invoice_attached ? 0 : lines.reduce((s, l) => s + l.overage_cents, 0)
    return {
      subscription_id: sub.id, plan_code: plan.code, currency: plan.currency,
      period, period_start: sub.current_period_start, period_end: sub.current_period_end,
      base_amount_cents, lines, total_cents: base_amount_cents + overage + advance_fee_cents,
      included_usage_cents: plan.included_usage_cents, covered_cents: lines.reduce((s, l) => s + l.covered_cents, 0),
      advance_fee_cents, proration, invoice_attached, end, next,
    }
  }
  type Computed = Awaited<ReturnType<typeof computePeriod>>

  /** The preview of what a period's close would bill. */
  async function rateSubscriptionPeriod(org_id: string, ref: string, opts: { period?: number } = {}): Promise<PeriodRating> {
    const sub = await subRowByRef(org_id, ref)
    if (!sub) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${ref}`)
    const plan = await getPlan(org_id, sub.plan_id)
    if (!plan) throw new StoreError(404, 'plan_not_found', `Plan not found: ${sub.plan_id}`)
    const { end: _end, next: _next, ...rating } = await computePeriod(org_id, sub, plan, opts.period ?? sub.current_period_start)
    return rating
  }

  /** The invoice lines of a computed period: the fee, the usage (above what is included) and the next fee in advance. */
  function invoiceLines(sub: SubscriptionRow, plan: Plan, r: Computed): InvoiceLine[] {
    const out: InvoiceLine[] = []
    if (r.base_amount_cents > 0) {
      const part = r.proration ? ` (${r.proration.days}/${r.proration.of_days} days)` : ''
      out.push({ description: `${plan.code} base fee${part}`, quantity: 1, unit_price_cents: r.base_amount_cents, ...product(plan.product_id) })
    }
    for (const l of r.invoice_attached ? [] : r.lines) {
      if (l.overage_cents <= 0) continue
      const label = `${l.metric_code} (${l.quantity} ${l.aggregation})`
      const included = r.included_usage_cents > 0 && l.draws_on_included
      // A price in whole cents per unit: the line as it always was, unless invoice-service's own rounding of
      // quantity × price would not land on the cents billing rated (a fractional quantity at a half-cent edge).
      if (!included && l.unit_price.per_units === 1 && Math.round(l.quantity * l.unit_price.amount_cents) === l.amount_cents) {
        out.push({ description: label, quantity: l.quantity, unit_price_cents: l.unit_price.amount_cents, ...product(l.product_id) })
        continue
      }
      // Otherwise (a price per N units, an edge, or usage above the included): one line for the amount in whole cents,
      // with the exact price in its text.
      out.push({ description: `${label}${included ? ' usage above the included' : ''} @ ${l.unit_price_text}`, quantity: 1, unit_price_cents: l.overage_cents, ...product(l.product_id) })
    }
    if (r.advance_fee_cents > 0) out.push(advanceLine(r.next, r.advance_fee_cents, r.end, periodEndFrom(sub, r.end), null))
    return out
  }
  /** What the close records per metric. */
  const coveredUsage = (r: Computed): CoveredUsage[] =>
    r.lines.map((l) => ({ metric_code: l.metric_code, total_cents: l.amount_cents, covered_cents: l.covered_cents, overage_cents: l.overage_cents }))

  /**
   * Bring a provider-collected subscription in line with the provider's view
   * of it. The provider sends its whole current state; this records only what
   * differs, in the order a reader would expect (linked, plan, period,
   * cancel-at-period-end, status), so a redelivered or out-of-order webhook
   * that carries the same state writes nothing.
   */
  async function reconcileProvider(org_id: string, ref: string, state: ProviderSubscriptionState, service: ProviderService, audit: Audit): Promise<{ subscription: Subscription; changed: string[] }> {
    const found = await subRowByRef(org_id, ref); if (!found) throw new StoreError(404, 'not_found', `Subscription not found: ${ref}`)
    // Only the service of the provider that manages it reports on it. Before the first link that is the provider the
    // report names, which must be one billing knows: any other realm service could otherwise end it by saying `canceled`.
    const provider = found.provider || state.provider
    if (!(PROVIDERS as readonly string[]).includes(provider) || !isProvidersService(provider, service.name)) {
      throw new StoreError(403, 'forbidden', `Only the service of ${provider || 'the provider that manages it'} reports on this subscription`)
    }
    if (state.provider !== provider) {
      throw new StoreError(409, 'provider_mismatch', `Subscription is collected by ${provider}, not ${state.provider}`)
    }
    if ((found.collection ?? 'invoice') !== 'provider') {
      throw new StoreError(409, 'not_provider_collected', 'This subscription is collected by invoice, not by a payment provider')
    }
    // Every write is made at the version the row was read at, so nothing written in between (a release, another report)
    // is written over: a conflict reads the row again and decides again, an ended one included.
    const changed: string[] = []
    const wasIncomplete = statusOf(found) === 'incomplete'
    for (let attempt = 1; ; attempt++) {
      try {
        return await reconcileOnce(org_id, found.id, state, wasIncomplete, changed, audit)
      } catch (e) {
        if (!(e instanceof Conflict) || attempt >= 3) throw e instanceof Conflict ? new StoreError(409, 'conflict', 'Subscription changed concurrently — retry') : e
      }
    }
  }
  /** One pass of a report: read the version, then the row, and write what differs at that version. */
  async function reconcileOnce(org_id: string, id: string, state: ProviderSubscriptionState, wasIncomplete: boolean, changed: string[], audit: Audit): Promise<{ subscription: Subscription; changed: string[] }> {
    const { subscriptions, version } = scoped(org_id)
    let at_version = await version(id) // read before the row: a change in between makes the first write conflict
    const row = (await subRowByRef(org_id, id))!
    if (row.provider_ref && row.provider_ref !== state.provider_ref) {
      throw new StoreError(409, 'provider_ref_mismatch', `Subscription is linked to ${row.provider_ref}, not ${state.provider_ref}`)
    }
    const current = statusOf(row)
    if (current === 'canceled') {
      // An ended subscription does not come back; a provider that says it is
      // still canceled is only repeating itself.
      if (state.status === 'canceled') return { subscription: (await getSubscription(org_id, row.id))!, changed }
      throw new StoreError(409, 'already_canceled', 'Subscription is canceled; a new one has to be opened')
    }

    const emit = async (type: string, payload: Record<string, unknown>) => {
      await subscriptions.emit(row.id, at_version, type as never, { ...payload, at: Date.now() } as never, audit).catch((e: unknown) => {
        if (e instanceof FoldBaseError && e.status === 409) throw new Conflict()
        throw e
      })
      at_version += 1
      changed.push(type)
    }

    if (!row.provider_ref) await emit('SubscriptionProviderLinked', { provider: state.provider, provider_ref: state.provider_ref })
    if (state.plan_code !== row.plan_code) {
      const plan = await getPlan(org_id, state.plan_code)
      if (!plan) throw new StoreError(422, 'plan_not_found', `The provider names plan '${state.plan_code}', which this org does not have`)
      await emit('SubscriptionPlanChanged', { plan_id: plan.id, plan_code: plan.code, currency: plan.currency })
    }
    if (state.current_period_start !== row.current_period_start || state.current_period_end !== row.current_period_end) {
      await emit('SubscriptionPeriodRolled', { current_period_start: state.current_period_start, current_period_end: state.current_period_end })
    }
    if (state.cancel_at_period_end !== !!row.cancel_at_period_end) {
      await emit('SubscriptionCancelAtPeriodEndSet', { cancel_at_period_end: state.cancel_at_period_end })
    }
    if (state.status === 'canceled') {
      await emit('SubscriptionCanceled', { reason: state.ended_reason || 'provider_canceled' })
    } else if (state.status !== current) {
      await emit('SubscriptionStatusChanged', { status: state.status })
    }
    // The first payment of an upgrade ends the free plan it upgrades from.
    if (wasIncomplete && state.status !== 'canceled') {
      for (const other of await liveRowsOf(org_id, row.customer_id)) {
        if (other.id === row.id || !(await onFreePlan(org_id, other))) continue
        await subscriptions.emit(other.id, await version(other.id), 'SubscriptionCanceled', { reason: 'upgraded', at: Date.now() }, audit)
          .catch((e: unknown) => { if (!(e instanceof FoldBaseError && e.status === 409)) throw e })
      }
    }
    return { subscription: (await getSubscription(org_id, row.id))!, changed }
  }

  /**
   * Move an invoice-collected subscription to another plan. From the next
   * close on, the period is rated at the new plan. A provider-collected one
   * changes plan at the provider (which prorates and charges), never here —
   * otherwise a free subscription could be "changed" to a paid plan unpaid.
   */
  async function changePlan(org_id: string, ref: string, plan_ref: string, opts: { effective?: 'now' | undefined; caller: Caller }, audit: Audit): Promise<Subscription> {
    const row = await subRowByRef(org_id, ref); if (!row) throw new StoreError(404, 'not_found')
    if (statusOf(row) === 'canceled') throw new StoreError(409, 'already_canceled', 'Subscription is canceled')
    if ((row.collection ?? 'invoice') === 'provider') {
      if (managedByProvider(row)) throw providerManaged(row)
      throw new StoreError(409, 'managed_by_provider', 'A provider collects this subscription: open the paid plan through the provider instead')
    }
    const plan = await getPlan(org_id, plan_ref)
    if (!plan) throw new StoreError(404, 'plan_not_found', `Plan not found: ${plan_ref}`)
    if (plan.archived && plan.id !== row.plan_id) throw new StoreError(409, 'plan_archived', `Plan '${plan.code}' is archived: a subscription cannot be moved onto it`)
    // A period's length is the subscription's own: moving between a monthly and a yearly plan would need a rule for the
    // money of the period already paid, which there is not yet (1.9.0).
    if ((plan.interval ?? 'monthly') !== (row.interval ?? 'monthly')) {
      throw new StoreError(409, 'interval_mismatch', `Plan '${plan.code}' is ${plan.interval ?? 'monthly'} and this subscription is ${row.interval ?? 'monthly'}: end it and start a new one on that plan`)
    }
    const { subscriptions, version } = scoped(org_id)
    const emit = async (type: string, payload: Record<string, unknown>) => {
      await subscriptions.emit(row.id, await version(row.id), type as never, { ...payload, at: Date.now() } as never, audit).catch((e: unknown) => {
        if (e instanceof FoldBaseError && e.status === 409) throw new StoreError(409, 'conflict', 'Subscription changed concurrently — retry')
        throw e
      })
    }
    const setPending = (p: Plan | null) => emit('SubscriptionPendingPlanSet', {
      pending_plan_id: p?.id ?? '', pending_plan_code: p?.code ?? '', pending_plan_at: p ? row.current_period_end : 0,
    })
    if (plan.id === row.plan_id) {
      if (row.pending_plan_id) await setPending(null) // changing back to what it is on: nothing is waiting any more
      return (await getSubscription(org_id, row.id))!
    }
    // A downgrade waits for the period to end, so that period is not priced at the cheaper plan: a lower base price, or
    // another currency, which cannot be compared.
    const current = await getPlan(org_id, row.plan_id)
    const downgrade = !!current && (plan.currency !== current.currency || plan.base_amount_cents < current.base_amount_cents)
    if (downgrade && opts.effective === 'now' && !opts.caller.admin) {
      throw new StoreError(403, 'forbidden', 'An administrator applies a downgrade at once; without effective it waits for the period to end',
        { permission: 'billing.subscription.manage' })
    }
    if (downgrade && opts.effective !== 'now') {
      if (row.pending_plan_id !== plan.id) await setPending(plan)
    } else {
      await emit('SubscriptionPlanChanged', { plan_id: plan.id, plan_code: plan.code, currency: plan.currency })
    }
    return (await getSubscription(org_id, row.id))!
  }
  /** The plan waiting to take over at the period's end, if one is. */
  async function pendingPlan(org_id: string, sub: SubscriptionRow): Promise<Plan | null> {
    return sub.pending_plan_id ? getPlan(org_id, sub.pending_plan_id) : null
  }

  // ── period close (ADR-011 §3) ─────────────────────────────────────────────--
  /** Deterministic per-(subscription, period) stream ids → one close, one first fee and one attached invoice per period. */
  function periodStreamId(kind: 'close' | 'fee' | 'attach' | 'refund', subscription_id: string, period: number): string {
    return createHash('sha256').update(`${kind}:${subscription_id}:${period}`).digest('hex')
  }
  async function rowById<T>(org_id: string, table: 'closes' | 'fees' | 'attachments', id: string): Promise<T | null> {
    const { q } = scoped(org_id)
    const res = await q.query<T>(table, { where: { id: { eq: id } }, limit: 1 })
    return res.rows[0] ?? null
  }
  async function rowsOf<T>(org_id: string, table: 'closes' | 'fees' | 'attachments', subscription_id: string): Promise<T[]> {
    const { q } = scoped(org_id)
    const res = await q.query<T>(table, { where: { subscription_id: { eq: subscription_id } }, limit: ALL })
    return res.rows
  }
  /** Filtered here rather than in the query: a NULL status is `active`. */
  async function listSubscriptionRows(org_id: string, opts: { status?: string; customer_id?: string } = {}): Promise<SubscriptionRow[]> {
    const { q } = scoped(org_id)
    const res = await q.query<SubscriptionRow>('subscriptions', {
      ...(opts.customer_id ? { where: { customer_id: { eq: opts.customer_id } } } : {}),
      sort: ['-created_at'], limit: ALL,
    })
    return opts.status ? res.rows.filter((r) => statusOf(r) === opts.status) : res.rows
  }
  /**
   * Invoice a computed period and write its close marker. `period_end` is where what was billed ends. `raced`: a
   * concurrent run wrote the marker first.
   */
  async function invoicePeriod(org_id: string, sub: SubscriptionRow, plan: Plan, r: Computed, o: { period_end: number; document_date: DocumentDate; due_date?: DocumentDate | undefined }, audit: Audit, invoicer: Invoicer) {
    let invoice_id = ''
    let invoice_number: number | null = null
    let display_number: string | null = null
    let date_shifted_from: DocumentDate | undefined
    if (r.total_cents > 0) {
      // A refusal throws here, before the marker: the period stays open, whole.
      const inv = await raise(invoicer, {
        customer_id: sub.customer_id, currency: r.currency, lines: invoiceLines(sub, plan, r),
        metadata: { billing_subscription_id: sub.id, billing_period_start: r.period, billing_period_end: o.period_end },
        document_date: o.document_date,
      }, o.due_date)
      invoice_id = inv.id; invoice_number = inv.number; display_number = inv.display_number; date_shifted_from = inv.date_shifted_from
    }
    const { closes } = scoped(org_id)
    let raced = false
    try {
      await closes.emit(periodStreamId('close', sub.id, r.period), 0, 'PeriodClosed', {
        subscription_id: sub.id, period: r.period, invoice_id, total_cents: r.total_cents, currency: r.currency,
        period_end: o.period_end,
        ...(r.lines.length ? { usage: JSON.stringify(coveredUsage(r)) } : {}),
        ...(r.advance_fee_cents > 0 ? { advance_period: r.end, advance_fee_cents: r.advance_fee_cents } : {}),
        at: Date.now(),
      }, audit)
    } catch (e) {
      if (!(e instanceof FoldBaseError && e.status === 409)) throw e
      raced = true
    }
    return { invoice_id: invoice_id || null, invoice_number, display_number, date_shifted_from, raced }
  }
  /**
   * Move a subscription whose current period has ended on: to its end if it asked for that, else to the next period, on
   * the plan that was waiting if one was. The plan goes first: a run that stopped in between finds nothing waiting and
   * only rolls.
   */
  async function rollOrEnd(org_id: string, closed: SubscriptionRow, audit: Audit): Promise<void> {
    const { subscriptions, version } = scoped(org_id)
    const sub = (await subRowByRef(org_id, closed.id))!
    if (sub.current_period_start !== closed.current_period_start) return // already moved on
    try {
      if (sub.cancel_at_period_end) {
        await subscriptions.emit(sub.id, await version(sub.id), 'SubscriptionCanceled', { reason: sub.cancel_reason || 'canceled_at_period_end', at: Date.now() }, audit)
      } else {
        const next = await pendingPlan(org_id, sub)
        if (next) await subscriptions.emit(sub.id, await version(sub.id), 'SubscriptionPlanChanged', { plan_id: next.id, plan_code: next.code, currency: next.currency, at: Date.now() }, audit)
        await subscriptions.emit(sub.id, await version(sub.id), 'SubscriptionPeriodRolled', { current_period_start: sub.current_period_end, current_period_end: periodEndFrom(sub, sub.current_period_end), at: Date.now() }, audit)
      }
    } catch (e) {
      if (!(e instanceof FoldBaseError && e.status === 409)) throw e
    }
  }
  /**
   * An immediate cancel closes the current period up to now. Periods that ended and were never closed are invoiced whole
   * first (nothing in advance for what follows). A period already closed (a forced close) stays as it was.
   */
  async function closeForCancel(org_id: string, row: SubscriptionRow, o: { waive_fee: boolean }, audit: Audit, invoicer: Invoicer): Promise<void> {
    let plan = await getPlan(org_id, row.plan_id)
    if (!plan) return // nothing to rate it with (a plan deleted before 1.2.0): it can still be ended
    const closed = (sub: SubscriptionRow) => rowById(org_id, 'closes', periodStreamId('close', sub.id, sub.current_period_start))
    let sub = row
    const now = Date.now()
    while (sub.current_period_end <= now) {
      if (!(await closed(sub))) {
        const r = await computePeriod(org_id, sub, plan, sub.current_period_start, { last: true, waive_fee: o.waive_fee })
        await invoicePeriod(org_id, sub, plan, r, { period_end: sub.current_period_end, document_date: lastDayOf(sub.current_period_end) }, audit, invoicer)
      }
      if (sub.cancel_at_period_end) return // it ended there
      await rollOrEnd(org_id, sub, audit)
      const next = (await subRowByRef(org_id, sub.id))!
      if (next.current_period_start === sub.current_period_start) throw new StoreError(409, 'conflict', 'Subscription changed concurrently — retry')
      sub = next
      plan = (await getPlan(org_id, sub.plan_id)) ?? plan // a waiting plan may have taken over
    }
    if (await closed(sub)) return
    const r = await computePeriod(org_id, sub, plan, sub.current_period_start, { until: now, waive_fee: o.waive_fee })
    // It belongs to the day it is canceled.
    await invoicePeriod(org_id, sub, plan, r, { period_end: Math.max(sub.current_period_start, now), document_date: datedOn(now) }, audit, invoicer)
  }
  /** The plan whose advance fee the next period needs on an invoice of its own: another currency, so not on the close. */
  async function newCurrencyFeeDue(org_id: string, sub: SubscriptionRow): Promise<Plan | null> {
    if (sub.cancel_at_period_end) return null
    const next = await pendingPlan(org_id, sub)
    if (!next || next.bill_base !== 'advance' || next.currency === sub.currency) return null
    return (await feeInvoiced(org_id, sub.id, sub.current_period_end)) ? null : next
  }
  /** One result of a close run, nothing invoiced unless `of` says so. */
  const resultOf = (sub: SubscriptionRow, of: Partial<CloseResult> & Pick<CloseResult, 'status'>): CloseResult => ({
    subscription_id: sub.id, subscription_short_id: sub.short_id, period: sub.current_period_start,
    invoice_id: null, invoice_number: null, display_number: null, total_cents: 0, currency: sub.currency, ...of,
  })
  /** Close one subscription's current period: rate → invoice → marker. The roll is the run's next step. Each step is
   *  guarded so a re-run (or a resumed crash) converges to one invoice. */
  async function closeOne(org_id: string, sub: SubscriptionRow, due_date: DocumentDate | undefined, audit: Audit, invoicer: Invoicer): Promise<CloseResult> {
    const existing = await rowById<CloseRow>(org_id, 'closes', periodStreamId('close', sub.id, sub.current_period_start))
    if (existing) {
      return resultOf(sub, { invoice_id: existing.invoice_id || null, total_cents: existing.total_cents, currency: existing.currency, status: 'skipped', reason: 'already_closed' })
    }
    const plan = await getPlan(org_id, sub.plan_id)
    if (!plan) throw new StoreError(404, 'plan_not_found', `Plan not found: ${sub.plan_id}`)
    const r = await computePeriod(org_id, sub, plan, sub.current_period_start)
    const done = await invoicePeriod(org_id, sub, plan, r, { period_end: sub.current_period_end, document_date: lastDayOf(sub.current_period_end), due_date }, audit, invoicer)
    const attached = r.invoice_attached && !done.invoice_id // the period has its invoice: none is raised for it
    return resultOf(sub, {
      invoice_id: done.invoice_id, invoice_number: done.invoice_number, display_number: done.display_number,
      total_cents: r.total_cents, currency: r.currency,
      ...(done.date_shifted_from ? { date_shifted_from: done.date_shifted_from } : {}),
      ...(done.raced ? { status: 'skipped', reason: 'already_closed' } : { status: 'closed', ...(attached ? { reason: 'invoice_attached' } : {}) }),
    })
  }
  /** One invoice a close run may still raise, and the day it belongs to. A fee's step knows its close's result. */
  interface Step { kind: 'close' | 'fee'; sub: SubscriptionRow; document_date: DocumentDate; closed?: CloseResult }
  const closeStep = (sub: SubscriptionRow): Step => ({ kind: 'close', sub, document_date: lastDayOf(sub.current_period_end) })
  const oldestFirst = (a: Step, b: Step): number =>
    compareDocumentDate(a.document_date, b.document_date) || a.sub.current_period_end - b.sub.current_period_end || (a.sub.id < b.sub.id ? -1 : 1)
  /**
   * Walk due active subscriptions and close each period. Idempotent + resumable.
   *
   * An invoice that belongs before the series' latest one is dated that day instead (D8), so a run raises what it raises
   * oldest first across all the subscriptions, a fee in a new currency (it belongs to the next period's first day) in its
   * own turn: no invoice is moved later because of this run's own order. A run over the whole organization therefore
   * closes every period that has ended; a run for one named subscription closes one period, its oldest.
   * A refusal stops that subscription alone, in the report.
   */
  async function closePeriods(org_id: string, opts: ClosePeriodsInput, audit: Audit, invoicer: Invoicer): Promise<{ closed: CloseResult[]; skipped: CloseResult[] }> {
    const now = Date.now()
    const as_of = opts.as_of ?? now
    const due_date = dueDateOf(opts)
    let subs: SubscriptionRow[]
    if (opts.subscription_id) {
      const s = await subRowByRef(org_id, opts.subscription_id)
      if (!s) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${opts.subscription_id}`)
      subs = [s]
    } else {
      subs = await listSubscriptionRows(org_id, { status: 'active' })
    }
    const closed: CloseResult[] = []; const skipped: CloseResult[] = []
    const steps: Step[] = []
    for (const sub of subs) {
      // A provider charges these itself; invoicing them here too would bill
      // the customer twice for one period.
      if ((sub.collection ?? 'invoice') === 'provider') { skipped.push(resultOf(sub, { status: 'skipped', reason: 'provider_collected' })); continue }
      if (statusOf(sub) !== 'active') { skipped.push(resultOf(sub, { status: 'skipped', reason: statusOf(sub) })); continue }
      if (!(opts.force || sub.current_period_end <= as_of)) { skipped.push(resultOf(sub, { status: 'skipped', reason: 'not_due' })); continue }
      steps.push(closeStep(sub))
    }
    /** Roll (or end) a subscription whose period is closed; the period it rolls into is closed too if it has ended. */
    const moveOn = async (sub: SubscriptionRow): Promise<void> => {
      await rollOrEnd(org_id, sub, audit)
      if (opts.subscription_id) return
      const next = (await subRowByRef(org_id, sub.id))!
      if (next.current_period_start === sub.current_period_start || statusOf(next) !== 'active') return
      // `force`, or an `as_of` ahead of the clock, reaches one period only: after it, only what has really ended.
      if (next.current_period_end <= Math.min(as_of, now)) steps.push(closeStep(next))
    }
    while (steps.length) {
      const { kind, sub, closed: result } = steps.sort(oldestFirst).shift()!
      if (kind === 'close') {
        let r: CloseResult
        try {
          r = await closeOne(org_id, sub, due_date, audit, invoicer)
          ;(r.status === 'closed' ? closed : skipped).push(r)
        } catch (e) {
          const refused = refusalOf(e)
          if (!refused) throw e
          skipped.push(resultOf(sub, { status: 'skipped', reason: refused.code, message: `Not closed, nothing invoiced for this period: ${refused.message}` }))
          continue
        }
        // Roll forward (or end it) ONLY once the period has actually ended. This keeps `--force`
        // idempotent: a forced close of a not-yet-ended period invoices it but does NOT
        // advance, so a repeat force hits the existing marker and skips (no second invoice,
        // no double month-jump). A naturally-due period (end ≤ now) still rolls, and the
        // resumable-crash case (marker committed, roll didn't) re-rolls on the next run.
        if (!(sub.current_period_end <= as_of && statusOf(sub) === 'active')) continue
        if (await newCurrencyFeeDue(org_id, sub)) steps.push({ kind: 'fee', sub, document_date: datedOn(sub.current_period_end), closed: r })
        else await moveOn(sub)
      } else {
        const next = await newCurrencyFeeDue(org_id, sub)
        const start = sub.current_period_end
        try {
          const from = next ? await invoiceFee(org_id, sub, next, { start, end: periodEndFrom(sub, start), part: null, due_date }, audit, invoicer) : undefined
          if (from) result!.fee_date_shifted_from = from
        } catch (e) {
          const refused = refusalOf(e)
          if (!refused) throw e
          // No marker and no roll: the next run finds the period closed and raises the fee.
          skipped.push(resultOf(sub, {
            period: start, currency: next!.currency, status: 'skipped', reason: refused.code,
            message: `The fee in advance of the next period was not invoiced: ${refused.message}`,
          }))
          continue
        }
        await moveOn(sub)
      }
    }
    return { closed, skipped }
  }

  // ── a subscription's invoices (1.3.0) ─────────────────────────────────────--
  /** The invoices of a subscription's periods, the newest period first: its closes', its first advance fee, the attached. */
  async function listSubscriptionInvoices(org_id: string, ref: string, page: PageInput = {}): Promise<SubscriptionInvoice[]> {
    const sub = await subRowByRef(org_id, ref)
    if (!sub) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${ref}`)
    const closed: SubscriptionInvoice[] = (await rowsOf<CloseRow>(org_id, 'closes', sub.id))
      .filter((c) => c.invoice_id)
      .map((c) => ({
        period_start: c.period,
        // A close from before 1.3.0 does not say where its period ended.
        period_end: c.period_end ?? (c.period === sub.current_period_start ? sub.current_period_end : per.overflowingMonth(c.period)),
        invoice_id: c.invoice_id, total_cents: c.total_cents, currency: c.currency, kind: 'close',
      }))
    const marked = (r: AttachmentRow | FeeRow, kind: 'fee' | 'attached'): SubscriptionInvoice =>
      ({ period_start: r.period, period_end: r.period_end, invoice_id: r.invoice_id, total_cents: r.total_cents, currency: r.currency, kind })
    const fees = (await rowsOf<FeeRow>(org_id, 'fees', sub.id)).map((r) => marked(r, 'fee'))
    const attached = (await rowsOf<AttachmentRow>(org_id, 'attachments', sub.id)).map((r) => marked(r, 'attached'))
    return pageOfList([...closed, ...fees, ...attached].sort((a, b) => b.period_start - a.period_start || a.kind.localeCompare(b.kind)), page)
  }
  /** Attach an invoice issued elsewhere to one of the subscription's periods, or to a month before the first. One invoice per period. */
  async function attachInvoice(org_id: string, ref: string, input: AttachInput, audit: Audit, find: (ref: string) => Promise<FoundInvoice>): Promise<SubscriptionInvoice> {
    const sub = await subRowByRef(org_id, ref)
    if (!sub) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${ref}`)
    // The periods billing knows: those it closed, the one its first advance fee is for and the current one. Start → end.
    const periods = new Map((await rowsOf<CloseRow>(org_id, 'closes', sub.id)).map((c) => [c.period, c.period_end ?? per.overflowingMonth(c.period)]))
    for (const f of await rowsOf<FeeRow>(org_id, 'fees', sub.id)) if (!periods.has(f.period)) periods.set(f.period, f.period_end)
    periods.set(sub.current_period_start, sub.current_period_end)
    // The first period is where the subscription started (a provider may report a current period from before that).
    const first = Math.min(sub.started_at, ...periods.keys())
    const anchor = anchorOf(sub)
    // An anchored subscription with a start date in the past has periods between it and the current one that were never
    // created or invoiced: its cycle names them all the same.
    if (anchor) {
      for (let t = first; t < sub.current_period_start; t = periodEndFrom(sub, t)) if (!periods.has(t)) periods.set(t, periodEndFrom(sub, t))
    }
    const known = [...periods.keys()].sort((a, b) => b - a)
    // And the months before the first one, stepped back from it: on its day, or from anchor to anchor. No close ever
    // reaches them.
    let earliest = first
    for (let n = 1; n <= HISTORY_MONTHS; n++) {
      const s = yearly(sub) ? per.yearsBefore(first, n, new Date(sub.started_at).getUTCDate())
        : anchor ? per.boundaryBeforeDate(anchor, earliest) : per.monthsBefore(first, n)
      periods.set(s, earliest)
      earliest = s
    }
    const dateOf = per.dateOf
    // Epoch ms names a period by its start; a date, the period that contains it (the one starting that day first).
    const wanted = input.period_start
    let start: number | undefined
    if (typeof wanted === 'number') start = periods.has(wanted) ? wanted : undefined
    else if (per.parseDate(wanted)) { // 2027-02-30 is no date
      const p = [...periods.keys()].sort((a, b) => b - a).find((s) => dateOf(s) <= wanted)
      if (p !== undefined && (dateOf(p) === wanted || wanted < dateOf(periods.get(p)!))) start = p
    }
    if (start === undefined) {
      const listed = known.slice(0, 36)
      throw new StoreError(400, 'unknown_period',
        `The subscription has no period for ${wanted}. Its periods start on: ${listed.map(dateOf).join(', ')}. Earlier months can be attached back to the one starting ${dateOf(earliest)}`,
        { period_starts: listed, earliest_period_start: earliest })
    }
    const taken = () => new StoreError(409, 'period_already_invoiced', `The period starting ${dateOf(start)} already has an invoice`)
    const close = await rowById<CloseRow>(org_id, 'closes', periodStreamId('close', sub.id, start))
    const id = periodStreamId('attach', sub.id, start)
    if (close?.invoice_id || (await rowById(org_id, 'attachments', id)) || (await feeInvoiced(org_id, sub.id, start))) throw taken()

    const invoice = await find(input.invoice_id)
    if (invoice.status === 'draft') throw new StoreError(409, 'invoice_is_draft', 'A draft is not an invoice yet: finalize it first')
    // There is no detach: a void invoice would hold the period's one place for good.
    if (invoice.status === 'void') throw new StoreError(409, 'invoice_void', 'A void invoice cannot be attached')
    if (invoice.customer_id !== sub.customer_id) throw new StoreError(409, 'invoice_customer_mismatch', 'The invoice belongs to another customer')

    const row = { period_end: periods.get(start)!, invoice_id: invoice.id, total_cents: invoice.total_cents, currency: invoice.currency }
    const { attachments } = scoped(org_id)
    try {
      await attachments.emit(id, 0, 'PeriodInvoiceAttached', { subscription_id: sub.id, period: start, ...row, at: Date.now() }, audit)
    } catch (e) {
      if (e instanceof FoldBaseError && e.status === 409) throw taken()
      throw e
    }
    return { period_start: start, ...row, kind: 'attached' }
  }

  return {
    listSubscriptionInvoices, attachInvoice,
    listMetrics, getMetric, createMetric, updateMetric, archiveMetric,
    listPlans, getPlan, createPlan, updatePlan, archivePlan,
    listSubscriptions, getSubscription, createSubscription, cancelSubscription, releaseByProvider, changePlan, reconcileProvider,
    recordUsage, listUsage, rateSubscriptionPeriod, setSubscriptionLimits,
    resumeSubscription, listRefunds, settleRefund,
    closePeriods,
  }
}
