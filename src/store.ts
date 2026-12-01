import { createHash } from 'node:crypto'
import { type FoldBase, FoldBaseError } from '@baseworks/foldbase'
import { MetricEvents, PlanEvents, SubscriptionEvents, UsageEvents, CloseEvents, AttachmentEvents } from '@baseworks/billing/events'
import type { EmitAudit } from '@baseworks/auth/principal'
import type {
  MetricDto, MetricRow, PlanDto, PlanRow, ChargeDto,
  SubscriptionDto, SubscriptionRow, SubscriptionStatus, Collection,
  UsageDto, UsageRow, PeriodRatingDto, RatedLineDto, Aggregation, Limits,
  CloseRow, CloseResultDto, UnitPrice, AttachmentRow, SubscriptionInvoice,
} from '@baseworks/billing'
import * as dec from './lib/decimal.js'
import { generateShortId } from '@baseworks/core'

/** What a caller sends, as the routes hand it over: snake_case, the old names already renamed. */
export interface CreateMetricInput { code: string; name: string; aggregation: Aggregation; unit?: string | undefined }
export interface UpdateMetricInput { name?: string | undefined; aggregation?: Aggregation | undefined; unit?: string | undefined }
/** A charge as the routes hand it over: a price in whole cents per unit, OR an exact price per N units. */
export interface ChargeIn { metric_code: string; unit_amount_cents?: number | undefined; unit_price?: UnitPrice | undefined }
export interface CreatePlanInput { code: string; name: string; currency: string; interval?: 'monthly' | undefined; base_amount_cents?: number | undefined; charges?: ChargeIn[] | undefined; limits?: Limits | undefined }
export interface UpdatePlanInput { name?: string | undefined; base_amount_cents?: number | undefined; charges?: ChargeIn[] | undefined; limits?: Limits | undefined }
export interface RecordUsageInput { subscription_id: string; metric_code: string; quantity: number; transaction_id: string }
export interface ProviderSubscriptionState {
  provider: string; provider_ref: string; status: 'active' | 'past_due' | 'canceled'; plan_code: string
  current_period_start: number; current_period_end: number; cancel_at_period_end: boolean; ended_reason?: string | undefined
}
export interface ClosePeriodsInput { subscription_id?: string | undefined; force?: boolean | undefined; as_of?: number | undefined; due_at?: number | undefined }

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

/** Create + finalize an invoice for a closed period (injected — the HTTP call to
 *  invoice-service lives in the route, the store stays foldbase-only). */
export type Invoicer = (o: {
  customer_id: string
  currency: string
  lines: Array<{ description: string; quantity: number; unit_price_cents: number }>
  /** Which subscription and period it is for: generic metadata, so the invoice can be traced from its own side. */
  metadata: { billing_subscription_id: string; billing_period_start: number }
  due_at?: number
}) => Promise<{ id: string; number: number | null }>

export interface AttachInput { invoice_id: string; period_start: number | string }
export interface PageInput { limit?: number | undefined; offset?: number | undefined }
/** What invoice-service says about an invoice somebody wants to attach. */
export interface FoundInvoice { id: string; status: string; customer_id: string; total_cents: number; currency: string }

const daysInMonth = (year: number, month: number): number => new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
/**
 * A calendar month after `ms`, in UTC, at the same time of day. A day the month lacks clamps to its last day, and the
 * cycle's own day (`anchorDay`, the day the subscription started) comes back after it: Jan 31 → Feb 28 → Mar 31. A cycle
 * that had already drifted before the clamp (Jan 31 → Mar 3) stays on the day it is on: moving it would make one period
 * much longer or shorter than a month.
 */
export function addMonth(ms: number, anchorDay: number = new Date(ms).getUTCDate()): number {
  const d = new Date(ms)
  const [year, month, day] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]
  const onCycle = day === Math.min(anchorDay, daysInMonth(year, month))
  const [toYear, toMonth] = month === 11 ? [year + 1, 0] : [year, month + 1]
  return Date.UTC(toYear, toMonth, Math.min(onCycle ? anchorDay : day, daysInMonth(toYear, toMonth)),
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds())
}
/** How many months before a subscription's first period an invoice can still be attached to. */
const HISTORY_MONTHS = 60
/** `months` calendar months before `ms`, in UTC, on the day `ms` is on (clamped to a shorter month's end), same time of day. */
function monthsBefore(ms: number, months: number): number {
  const d = new Date(ms)
  const to = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - months, 1))
  const [year, month] = [to.getUTCFullYear(), to.getUTCMonth()]
  return Date.UTC(year, month, Math.min(d.getUTCDate(), daysInMonth(year, month)),
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds())
}
/** The end a close before 1.3.0 gave a period (`setMonth`, which overflows): only to show what such a close did not record. */
function overflowingMonth(ms: number): number {
  const d = new Date(ms)
  d.setUTCMonth(d.getUTCMonth() + 1)
  return d.getTime()
}
const dateOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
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
  return c.unit_price.per_units === 1
    ? { metric_code: c.metric_code, unit_amount_cents: c.unit_price.amount_cents }
    : { metric_code: c.metric_code, unit_price: c.unit_price, unit_amount_cents: c.unit_amount_cents }
}
function normalizeCharge(raw: Record<string, unknown>): Charge {
  const up = raw['unit_price'] as UnitPrice | undefined
  const whole = raw['unit_amount_cents'] as number | undefined
  const unit_price: UnitPrice = up ? { amount_cents: up.amount_cents, per_units: up.per_units } : { amount_cents: whole ?? 0, per_units: 1 }
  return { metric_code: raw['metric_code'] as string, unit_amount_cents: whole ?? dec.perUnitCents(unit_price.amount_cents, unit_price.per_units), unit_price } as Charge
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
  created_at: r.created_at, updated_at: r.updated_at,
})

export type Store = ReturnType<typeof createStore>

export function createStore(fb: FoldBase) {
  const scoped = (org_id: string) => {
    const t = fb.withTenant(org_id)
    return {
      q: t.withAuth({ uid: 'billing-service', role: 'admin' }),
      metrics: t.catalog(MetricEvents),
      plans: t.catalog(PlanEvents),
      subscriptions: t.catalog(SubscriptionEvents),
      usage: t.catalog(UsageEvents),
      closes: t.catalog(CloseEvents),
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
      out.push(normalizeCharge({ metric_code: c.metric_code, ...(whole ? { unit_amount_cents: c.unit_amount_cents } : { unit_price: c.unit_price }) }))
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
    const taken = await getPlan(org_id, input.code)
    if (taken) throw new StoreError(409, 'code_taken', `Plan code '${input.code}' is taken${taken.archived ? ' (by an archived plan: its subscriptions keep the code)' : ''}`)
    const limits = input.limits === undefined ? undefined : checkLimits(input.limits)
    const charges = await validateCharges(org_id, input.charges ?? [])
    const { plans, version } = scoped(org_id)
    const id = PlanEvents.newId(); const now = Date.now()
    await plans.emit(id, 0, 'PlanCreated', { code: input.code, name: input.name, currency: input.currency, interval: input.interval ?? 'monthly', base_amount_cents: input.base_amount_cents ?? 0, charges: JSON.stringify(charges.map(storeCharge)), short_id: generateShortId(), at: now }, audit)
    if (limits && Object.keys(limits).length > 0) await plans.emit(id, await version(id), 'PlanLimitsSet', { limits: JSON.stringify(limits), at: now }, audit)
    return (await getPlan(org_id, id))!
  }
  async function updatePlan(org_id: string, ref: string, patch: UpdatePlanInput, audit: Audit): Promise<Plan> {
    const row = await planRowByRef(org_id, ref); if (!row) throw new StoreError(404, 'not_found')
    if (row.archived) throw new StoreError(409, 'archived', 'An archived plan cannot be changed')
    const limits = patch.limits === undefined ? undefined : checkLimits(patch.limits)
    const charges = patch.charges ? await validateCharges(org_id, patch.charges) : parseCharges(row.charges)
    const { plans, version } = scoped(org_id)
    if (patch.name !== undefined || patch.base_amount_cents !== undefined || patch.charges !== undefined) {
      await plans.emit(row.id, await version(row.id), 'PlanUpdated', { name: patch.name ?? row.name, base_amount_cents: patch.base_amount_cents ?? row.base_amount_cents, charges: JSON.stringify(charges.map(storeCharge)), at: Date.now() }, audit)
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

  async function createSubscription(org_id: string, input: { customer_id: string; customer_name: string; plan_ref: string; collection?: Collection }, audit: Audit): Promise<Subscription> {
    const plan = await getPlan(org_id, input.plan_ref)
    if (!plan) throw new StoreError(404, 'plan_not_found', `Plan not found: ${input.plan_ref}`)
    if (plan.archived) throw new StoreError(409, 'plan_archived', `Plan '${plan.code}' is archived: new subscriptions cannot be put on it`)
    const collection = input.collection ?? 'invoice'
    // Nothing to collect means nothing to wait for: a free plan is active
    // whoever would have collected. A paid plan a provider collects waits for
    // the provider to report the first payment.
    const status = collection === 'provider' && !isFree(plan) ? 'incomplete' : 'active'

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
    const now = Date.now()
    await subscriptions.emit(id, 0, 'SubscriptionCreated', {
      customer_id: input.customer_id, customer_name: input.customer_name,
      plan_id: plan.id, plan_code: plan.code, currency: plan.currency,
      current_period_start: now, current_period_end: addMonth(now), started_at: now,
      short_id: generateShortId(), status, collection, at: now,
    }, audit)
    return (await getSubscription(org_id, id))!
  }
  /** A subscription whose plan and end belong to the payment provider that collects it. */
  const managedByProvider = (r: SubscriptionRow): boolean => !!r.provider_ref
  const providerManaged = (r: SubscriptionRow) => new StoreError(409, 'managed_by_provider',
    `Collected by ${r.provider}: change or end it through the provider, which reports back here`)

  async function cancelSubscription(org_id: string, ref: string, reason: string, audit: Audit): Promise<Subscription> {
    const row = await subRowByRef(org_id, ref); if (!row) throw new StoreError(404, 'not_found')
    if (statusOf(row) === 'canceled') throw new StoreError(409, 'already_canceled', 'Subscription is already canceled')
    // Ending it here while the provider keeps charging would be a customer
    // billed for nothing. An attempt the provider never linked has nobody
    // charging it and may be ended here (an abandoned or expired checkout).
    if (managedByProvider(row)) throw providerManaged(row)
    const { subscriptions, version } = scoped(org_id)
    await subscriptions.emit(row.id, await version(row.id), 'SubscriptionCanceled', { reason, at: Date.now() }, audit)
    return (await getSubscription(org_id, row.id))!
  }

  // ── usage (metering, ADR-011) ─────────────────────────────────────────────--
  const toUsage = (r: UsageRow): Usage => ({
    id: r.id, subscription_id: r.subscription_id, metric_code: r.metric_code,
    quantity: r.quantity, period: r.period, transaction_id: r.transaction_id, created_at: r.created_at,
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
  /** Append-only, idempotent ingest. A repeated transaction_id is a no-op (ADR-011 §1). */
  async function recordUsage(org_id: string, input: RecordUsageInput, audit: Audit): Promise<Usage> {
    const sub = await subRowByRef(org_id, input.subscription_id)
    if (!sub) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${input.subscription_id}`)
    if (statusOf(sub) === 'canceled') throw new StoreError(409, 'subscription_canceled', 'Cannot record usage on a canceled subscription')
    const metric = await getMetric(org_id, input.metric_code)
    if (!metric) throw new StoreError(400, 'unknown_metric', `Unknown metric '${input.metric_code}'`)
    if (!Number.isFinite(input.quantity) || input.quantity < 0) throw new StoreError(400, 'bad_quantity', 'quantity must be a non-negative number')
    const id = usageStreamId(sub.id, input.transaction_id)
    const { usage } = scoped(org_id)
    try {
      await usage.emit(id, 0, 'UsageRecorded', {
        subscription_id: sub.id, metric_code: metric.code, quantity: input.quantity,
        period: sub.current_period_start, transaction_id: input.transaction_id, at: Date.now(),
      }, audit)
    } catch (e) {
      // Duplicate transaction_id → version-0 conflict → idempotent no-op.
      if (!(e instanceof FoldBaseError && e.status === 409)) throw e
    }
    return (await getUsageById(org_id, id))!
  }
  /** Newest first. With `page`, the database cuts it: usage is the list that grows without bound. */
  async function listUsage(org_id: string, opts: { subscription_id: string; period?: number; page?: { limit: number; offset: number } }): Promise<Usage[]> {
    const sub = await subRowByRef(org_id, opts.subscription_id)
    if (!sub) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${opts.subscription_id}`)
    const { q } = scoped(org_id)
    const res = await q.query<UsageRow>('usage', {
      where: { subscription_id: { eq: sub.id }, ...(opts.period !== undefined ? { period: { eq: opts.period } } : {}) },
      sort: ['-created_at', '-id'], ...(opts.page ?? { limit: 1000 }),
    })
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
   * Rate a subscription's period: base fee + Σ(aggregated usage × charge). Read-only. The preview and the close are this one
   * function. Each line is quantity × price computed exactly and rounded half up to whole cents once; the total is the base
   * fee plus the rounded lines, so a line is what the invoice says it is. An archived plan or metric still rates the
   * subscriptions that have it.
   */
  async function rateSubscriptionPeriod(org_id: string, ref: string, opts: { period?: number } = {}): Promise<PeriodRating> {
    const sub = await subRowByRef(org_id, ref)
    if (!sub) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${ref}`)
    const plan = await getPlan(org_id, sub.plan_id)
    if (!plan) throw new StoreError(404, 'plan_not_found', `Plan not found: ${sub.plan_id}`)
    const period = opts.period ?? sub.current_period_start
    const { q } = scoped(org_id)
    const lines: RatedLine[] = []
    for (const charge of plan.charges) {
      const metric = await getMetric(org_id, charge.metric_code)
      const agg: Aggregation = metric?.aggregation ?? 'sum'
      const res = await q.query<UsageRow>('usage', { where: { subscription_id: { eq: sub.id }, metric_code: { eq: charge.metric_code }, period: { eq: period } }, limit: 5000 })
      const quantity = aggregate(res.rows, agg)
      let amount_cents: number
      try { amount_cents = dec.lineCents(quantity, charge.unit_price.amount_cents, charge.unit_price.per_units) } catch (e) {
        throw new StoreError(422, 'amount_too_large', `${charge.metric_code}: ${(e as Error).message}`)
      }
      lines.push({
        metric_code: charge.metric_code, aggregation: agg, quantity: dec.toNumber(quantity),
        unit_amount_cents: charge.unit_amount_cents, unit_price: charge.unit_price, unit_price_text: priceText(charge, plan.currency), amount_cents,
      } as RatedLine)
    }
    const invoice_attached = !!(await rowById(org_id, 'attachments', periodStreamId('attach', sub.id, period)))
    const total_cents = invoice_attached ? 0 : plan.base_amount_cents + lines.reduce((s, l) => s + l.amount_cents, 0)
    return {
      subscription_id: sub.id, plan_code: plan.code, currency: plan.currency,
      period, period_start: sub.current_period_start, period_end: sub.current_period_end,
      base_amount_cents: plan.base_amount_cents, lines, total_cents, invoice_attached,
    }
  }

  /**
   * Bring a provider-collected subscription in line with the provider's view
   * of it. The provider sends its whole current state; this records only what
   * differs, in the order a reader would expect (linked, plan, period,
   * cancel-at-period-end, status), so a redelivered or out-of-order webhook
   * that carries the same state writes nothing.
   */
  async function reconcileProvider(org_id: string, ref: string, state: ProviderSubscriptionState, audit: Audit): Promise<{ subscription: Subscription; changed: string[] }> {
    const row = await subRowByRef(org_id, ref); if (!row) throw new StoreError(404, 'not_found', `Subscription not found: ${ref}`)
    if ((row.collection ?? 'invoice') !== 'provider') {
      throw new StoreError(409, 'not_provider_collected', 'This subscription is collected by invoice, not by a payment provider')
    }
    if (row.provider_ref && row.provider_ref !== state.provider_ref) {
      throw new StoreError(409, 'provider_ref_mismatch', `Subscription is linked to ${row.provider_ref}, not ${state.provider_ref}`)
    }
    const current = statusOf(row)
    if (current === 'canceled') {
      // An ended subscription does not come back; a provider that says it is
      // still canceled is only repeating itself.
      if (state.status === 'canceled') return { subscription: (await getSubscription(org_id, row.id))!, changed: [] }
      throw new StoreError(409, 'already_canceled', 'Subscription is canceled; a new one has to be opened')
    }

    const { subscriptions, version } = scoped(org_id)
    const changed: string[] = []
    const emit = async (type: string, payload: Record<string, unknown>) => {
      await subscriptions.emit(row.id, await version(row.id), type as never, { ...payload, at: Date.now() } as never, audit).catch((e: unknown) => {
        if (e instanceof FoldBaseError && e.status === 409) throw new StoreError(409, 'conflict', 'Subscription changed concurrently — retry')
        throw e
      })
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
    if (current === 'incomplete' && state.status !== 'canceled') {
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
  async function changePlan(org_id: string, ref: string, plan_ref: string, audit: Audit): Promise<Subscription> {
    const row = await subRowByRef(org_id, ref); if (!row) throw new StoreError(404, 'not_found')
    if (statusOf(row) === 'canceled') throw new StoreError(409, 'already_canceled', 'Subscription is canceled')
    if ((row.collection ?? 'invoice') === 'provider') {
      if (managedByProvider(row)) throw providerManaged(row)
      throw new StoreError(409, 'managed_by_provider', 'A provider collects this subscription: open the paid plan through the provider instead')
    }
    const plan = await getPlan(org_id, plan_ref)
    if (!plan) throw new StoreError(404, 'plan_not_found', `Plan not found: ${plan_ref}`)
    if (plan.archived && plan.id !== row.plan_id) throw new StoreError(409, 'plan_archived', `Plan '${plan.code}' is archived: a subscription cannot be moved onto it`)
    if (plan.id === row.plan_id) return (await getSubscription(org_id, row.id))!
    const { subscriptions, version } = scoped(org_id)
    await subscriptions.emit(row.id, await version(row.id), 'SubscriptionPlanChanged', {
      plan_id: plan.id, plan_code: plan.code, currency: plan.currency, at: Date.now(),
    }, audit).catch((e: unknown) => {
      if (e instanceof FoldBaseError && e.status === 409) throw new StoreError(409, 'conflict', 'Subscription changed concurrently — retry')
      throw e
    })
    return (await getSubscription(org_id, row.id))!
  }

  // ── period close (ADR-011 §3) ─────────────────────────────────────────────--
  /** Deterministic per-(subscription, period) stream ids → one close, and one attached invoice, per period. */
  function periodStreamId(kind: 'close' | 'attach', subscription_id: string, period: number): string {
    return createHash('sha256').update(`${kind}:${subscription_id}:${period}`).digest('hex')
  }
  async function rowById<T>(org_id: string, table: 'closes' | 'attachments', id: string): Promise<T | null> {
    const { q } = scoped(org_id)
    const res = await q.query<T>(table, { where: { id: { eq: id } }, limit: 1 })
    return res.rows[0] ?? null
  }
  async function rowsOf<T>(org_id: string, table: 'closes' | 'attachments', subscription_id: string): Promise<T[]> {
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
  /** Close one subscription's current period: rate → invoice → marker → roll. Each
   *  step is guarded so a re-run (or a resumed crash) converges to one invoice. */
  async function closeOne(org_id: string, sub: SubscriptionRow, opts: { due_at?: number; as_of: number }, audit: Audit, invoicer: Invoicer): Promise<CloseResult> {
    const period = sub.current_period_start
    const markerId = periodStreamId('close', sub.id, period)
    const existing = await rowById<CloseRow>(org_id, 'closes', markerId)
    const { closes, subscriptions, version } = scoped(org_id)
    let invoice_id: string | null = existing ? (existing.invoice_id || null) : null
    let invoice_number: number | null = null
    let total_cents = existing?.total_cents ?? 0
    let currency = existing?.currency ?? sub.currency
    let wasClosed = !!existing
    let attached = false

    if (!existing) {
      const rating = await rateSubscriptionPeriod(org_id, sub.id, { period })
      total_cents = rating.total_cents; currency = rating.currency
      attached = rating.invoice_attached // the period has its invoice: total 0, none is raised
      if (rating.total_cents > 0) {
        const lines: Array<{ description: string; quantity: number; unit_price_cents: number }> = []
        if (rating.base_amount_cents > 0) lines.push({ description: `${rating.plan_code} base fee`, quantity: 1, unit_price_cents: rating.base_amount_cents })
        for (const l of rating.lines) {
          if (l.amount_cents <= 0) continue
          const label = `${l.metric_code} (${l.quantity} ${l.aggregation})`
          if (l.unit_price.per_units === 1) {
            // A price in whole cents per unit: the line as it always was, unless invoice-service's own rounding of
            // quantity × price would not land on the cents billing rated (a fractional quantity at a half-cent edge).
            if (Math.round(l.quantity * l.unit_price.amount_cents) === l.amount_cents) {
              lines.push({ description: label, quantity: l.quantity, unit_price_cents: l.unit_price.amount_cents })
              continue
            }
          }
          // A price per N units, or an edge: one line for the rated total in whole cents, with the exact price in its text.
          lines.push({ description: `${label} @ ${l.unit_price_text}`, quantity: 1, unit_price_cents: l.amount_cents })
        }
        const inv = await invoicer({
          customer_id: sub.customer_id, currency: rating.currency, lines, metadata: { billing_subscription_id: sub.id, billing_period_start: period },
          ...(opts.due_at !== undefined ? { due_at: opts.due_at } : {}),
        })
        invoice_id = inv.id; invoice_number = inv.number
      }
      try {
        await closes.emit(markerId, 0, 'PeriodClosed', { subscription_id: sub.id, period, invoice_id: invoice_id ?? '', total_cents, currency, period_end: sub.current_period_end, at: Date.now() }, audit)
      } catch (e) {
        if (!(e instanceof FoldBaseError && e.status === 409)) throw e
        wasClosed = true // a concurrent run closed it first
      }
    }

    // Roll forward ONLY once the period has actually ended. This keeps `--force`
    // idempotent: a forced close of a not-yet-ended period invoices it but does NOT
    // advance, so a repeat force hits the existing marker and skips (no second invoice,
    // no double month-jump). A naturally-due period (end ≤ now) still rolls, and the
    // resumable-crash case (marker committed, roll didn't) re-rolls on the next run.
    if (sub.current_period_end <= opts.as_of && sub.current_period_start === period && statusOf(sub) === 'active') {
      try {
        await subscriptions.emit(sub.id, await version(sub.id), 'SubscriptionPeriodRolled', { current_period_start: sub.current_period_end, current_period_end: addMonth(sub.current_period_end, new Date(sub.started_at).getUTCDate()), at: Date.now() }, audit)
      } catch (e) {
        if (!(e instanceof FoldBaseError && e.status === 409)) throw e
      }
    }
    return { subscription_id: sub.id, subscription_short_id: sub.short_id, period, invoice_id, invoice_number, total_cents, currency, status: wasClosed ? 'skipped' : 'closed', ...(wasClosed ? { reason: 'already_closed' } : attached ? { reason: 'invoice_attached' } : {}) }
  }
  /** Walk due active subscriptions and close each period. Idempotent + resumable. */
  async function closePeriods(org_id: string, opts: ClosePeriodsInput, audit: Audit, invoicer: Invoicer): Promise<{ closed: CloseResult[]; skipped: CloseResult[] }> {
    const as_of = opts.as_of ?? Date.now()
    let subs: SubscriptionRow[]
    if (opts.subscription_id) {
      const s = await subRowByRef(org_id, opts.subscription_id)
      if (!s) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${opts.subscription_id}`)
      subs = [s]
    } else {
      subs = await listSubscriptionRows(org_id, { status: 'active' })
    }
    const closed: CloseResult[] = []; const skipped: CloseResult[] = []
    for (const sub of subs) {
      // A provider charges these itself; invoicing them here too would bill
      // the customer twice for one period.
      if ((sub.collection ?? 'invoice') === 'provider') { skipped.push({ subscription_id: sub.id, subscription_short_id: sub.short_id, period: sub.current_period_start, invoice_id: null, invoice_number: null, total_cents: 0, currency: sub.currency, status: 'skipped', reason: 'provider_collected' }); continue }
      if (statusOf(sub) !== 'active') { skipped.push({ subscription_id: sub.id, subscription_short_id: sub.short_id, period: sub.current_period_start, invoice_id: null, invoice_number: null, total_cents: 0, currency: sub.currency, status: 'skipped', reason: statusOf(sub) }); continue }
      const due = opts.force || sub.current_period_end <= as_of
      if (!due) { skipped.push({ subscription_id: sub.id, subscription_short_id: sub.short_id, period: sub.current_period_start, invoice_id: null, invoice_number: null, total_cents: 0, currency: sub.currency, status: 'skipped', reason: 'not_due' }); continue }
      const r = await closeOne(org_id, sub, { as_of, ...(opts.due_at !== undefined ? { due_at: opts.due_at } : {}) }, audit, invoicer)
      ;(r.status === 'closed' ? closed : skipped).push(r)
    }
    return { closed, skipped }
  }

  // ── a subscription's invoices (1.3.0) ─────────────────────────────────────--
  /** The invoices of a subscription's periods, the newest period first: those its closes raised and the attached ones. */
  async function listSubscriptionInvoices(org_id: string, ref: string, page: PageInput = {}): Promise<SubscriptionInvoice[]> {
    const sub = await subRowByRef(org_id, ref)
    if (!sub) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${ref}`)
    const closed: SubscriptionInvoice[] = (await rowsOf<CloseRow>(org_id, 'closes', sub.id))
      .filter((c) => c.invoice_id)
      .map((c) => ({
        period_start: c.period,
        // A close from before 1.3.0 does not say where its period ended.
        period_end: c.period_end ?? (c.period === sub.current_period_start ? sub.current_period_end : overflowingMonth(c.period)),
        invoice_id: c.invoice_id, total_cents: c.total_cents, currency: c.currency, kind: 'close',
      }))
    const attached: SubscriptionInvoice[] = (await rowsOf<AttachmentRow>(org_id, 'attachments', sub.id))
      .map((r) => ({ period_start: r.period, period_end: r.period_end, invoice_id: r.invoice_id, total_cents: r.total_cents, currency: r.currency, kind: 'attached' }))
    return pageOfList([...closed, ...attached].sort((a, b) => b.period_start - a.period_start || a.kind.localeCompare(b.kind)), page)
  }
  /** Attach an invoice issued elsewhere to one of the subscription's periods, or to a month before the first. One invoice per period. */
  async function attachInvoice(org_id: string, ref: string, input: AttachInput, audit: Audit, find: (ref: string) => Promise<FoundInvoice>): Promise<SubscriptionInvoice> {
    const sub = await subRowByRef(org_id, ref)
    if (!sub) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${ref}`)
    // The periods billing knows: those it closed and the current one. Start → end.
    const periods = new Map((await rowsOf<CloseRow>(org_id, 'closes', sub.id)).map((c) => [c.period, c.period_end ?? overflowingMonth(c.period)]))
    periods.set(sub.current_period_start, sub.current_period_end)
    const known = [...periods.keys()].sort((a, b) => b - a)
    // And the months before the first one, stepped back from its start on its day. No close ever reaches them.
    // The first is where the subscription started (a provider may report a current period from before that).
    const first = Math.min(sub.started_at, ...known)
    let earliest = first
    for (let n = 1; n <= HISTORY_MONTHS; n++) {
      const s = monthsBefore(first, n)
      periods.set(s, earliest)
      earliest = s
    }
    // Epoch ms names a period by its start; a date, the period that contains it (the one starting that day first).
    const wanted = input.period_start
    let start: number | undefined
    if (typeof wanted === 'number') start = periods.has(wanted) ? wanted : undefined
    else if (!Number.isNaN(Date.parse(wanted)) && dateOf(Date.parse(wanted)) === wanted) { // 2027-02-30 is no date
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
    if (close?.invoice_id || (await rowById(org_id, 'attachments', id))) throw taken()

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
    listSubscriptions, getSubscription, createSubscription, cancelSubscription, changePlan, reconcileProvider,
    recordUsage, listUsage, rateSubscriptionPeriod, setSubscriptionLimits,
    closePeriods,
  }
}
