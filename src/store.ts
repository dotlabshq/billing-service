import { createHash } from 'node:crypto'
import { type FoldBase, FoldBaseError } from '@baseworks/foldbase'
import { MetricEvents, PlanEvents, SubscriptionEvents, UsageEvents, CloseEvents } from '@baseworks/billing/events'
import type {
  Metric, MetricRow, CreateMetricInput, UpdateMetricInput,
  Plan, PlanRow, Charge, CreatePlanInput, UpdatePlanInput,
  Subscription, SubscriptionRow, SubscriptionStatus, Collection, ProviderSubscriptionState,
  Usage, UsageRow, RecordUsageInput, PeriodRating, RatedLine, Aggregation,
  CloseRow, CloseResult, ClosePeriodsInput,
} from '@baseworks/billing'
import { generateShortId } from '@baseworks/core'

/** Create + finalize an invoice for a closed period (injected — the HTTP call to
 *  invoice-service lives in the route, the store stays foldbase-only). */
export type Invoicer = (o: {
  customerId: string
  currency: string
  lines: Array<{ description: string; quantity: number; unitPriceCents: number }>
  dueAt?: number
}) => Promise<{ id: string; number: number | null }>

/** Add one calendar month to an epoch-millis timestamp. */
function addMonth(ms: number): number {
  const d = new Date(ms)
  d.setMonth(d.getMonth() + 1)
  return d.getTime()
}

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

function parseCharges(s: string): Charge[] {
  try { const a = JSON.parse(s) as Charge[]; return Array.isArray(a) ? a : [] } catch { return [] }
}
const orNull = (s: string): string | null => (s === '' ? null : s)

const toMetric = (r: MetricRow): Metric => ({
  id: r.id, shortId: r.short_id, code: r.code, name: r.name,
  aggregation: r.aggregation, unit: orNull(r.unit), createdAt: r.created_at, updatedAt: r.updated_at,
})
const toPlan = (r: PlanRow): Plan => ({
  id: r.id, shortId: r.short_id, code: r.code, name: r.name, currency: r.currency,
  interval: r.interval, baseAmountCents: r.base_amount_cents, charges: parseCharges(r.charges),
  createdAt: r.created_at, updatedAt: r.updated_at,
})

export type Store = ReturnType<typeof createStore>

export function createStore(fb: FoldBase) {
  const scoped = (orgId: string) => {
    const t = fb.withTenant(orgId)
    return {
      q: t.withAuth({ uid: 'billing-service', role: 'admin' }),
      metrics: t.catalog(MetricEvents),
      plans: t.catalog(PlanEvents),
      subscriptions: t.catalog(SubscriptionEvents),
      usage: t.catalog(UsageEvents),
      closes: t.catalog(CloseEvents),
      version: (streamId: string) => t.streamVersion(streamId).then((v) => v.version),
    }
  }

  // ── metrics ─────────────────────────────────────────────────────────────────
  async function metricRowByRef(orgId: string, ref: string): Promise<MetricRow | null> {
    const { q } = scoped(orgId)
    for (const field of ['id', 'short_id', 'code'] as const) {
      const res = await q.query<MetricRow>('metrics', { where: { [field]: { eq: ref } }, limit: 1 })
      if (res.rows[0]) return res.rows[0]
    }
    return null
  }
  async function listMetrics(orgId: string): Promise<Metric[]> {
    const { q } = scoped(orgId)
    const res = await q.query<MetricRow>('metrics', { sort: ['-created_at'], limit: 500 })
    return res.rows.map(toMetric)
  }
  async function getMetric(orgId: string, ref: string): Promise<Metric | null> {
    const r = await metricRowByRef(orgId, ref); return r ? toMetric(r) : null
  }
  async function createMetric(orgId: string, input: CreateMetricInput, actor: string): Promise<Metric> {
    if (await getMetric(orgId, input.code)) throw new StoreError(409, 'code_taken', `Metric code '${input.code}' is taken`)
    const { metrics } = scoped(orgId)
    const id = MetricEvents.newId(); const now = Date.now()
    await metrics.emit(id, 0, 'MetricCreated', { code: input.code, name: input.name, aggregation: input.aggregation, unit: input.unit ?? '', shortId: generateShortId(), at: now }, { actor })
    return (await getMetric(orgId, id))!
  }
  async function updateMetric(orgId: string, ref: string, patch: UpdateMetricInput, actor: string): Promise<Metric> {
    const row = await metricRowByRef(orgId, ref); if (!row) throw new StoreError(404, 'not_found')
    const { metrics, version } = scoped(orgId)
    await metrics.emit(row.id, await version(row.id), 'MetricUpdated', { name: patch.name ?? row.name, aggregation: patch.aggregation ?? row.aggregation, unit: patch.unit ?? row.unit, at: Date.now() }, { actor })
    return (await getMetric(orgId, row.id))!
  }
  async function archiveMetric(orgId: string, ref: string, actor: string): Promise<void> {
    const row = await metricRowByRef(orgId, ref); if (!row) throw new StoreError(404, 'not_found')
    const { metrics, version } = scoped(orgId)
    await metrics.emit(row.id, await version(row.id), 'MetricArchived', {}, { actor })
  }

  // ── plans ───────────────────────────────────────────────────────────────────
  async function planRowByRef(orgId: string, ref: string): Promise<PlanRow | null> {
    const { q } = scoped(orgId)
    for (const field of ['id', 'short_id', 'code'] as const) {
      const res = await q.query<PlanRow>('plans', { where: { [field]: { eq: ref } }, limit: 1 })
      if (res.rows[0]) return res.rows[0]
    }
    return null
  }
  /** Validate every charge references an existing metric code. */
  async function validateCharges(orgId: string, charges: Charge[]): Promise<void> {
    for (const c of charges) {
      if (!Number.isInteger(c.unitAmountCents) || c.unitAmountCents < 0) throw new StoreError(400, 'bad_charge', 'charge unitAmountCents must be a non-negative integer')
      if (!(await getMetric(orgId, c.metricCode))) throw new StoreError(400, 'unknown_metric', `Charge references unknown metric '${c.metricCode}'`)
    }
  }
  async function listPlans(orgId: string): Promise<Plan[]> {
    const { q } = scoped(orgId)
    const res = await q.query<PlanRow>('plans', { sort: ['-created_at'], limit: 500 })
    return res.rows.map(toPlan)
  }
  async function getPlan(orgId: string, ref: string): Promise<Plan | null> {
    const r = await planRowByRef(orgId, ref); return r ? toPlan(r) : null
  }
  async function createPlan(orgId: string, input: CreatePlanInput, actor: string): Promise<Plan> {
    if (await getPlan(orgId, input.code)) throw new StoreError(409, 'code_taken', `Plan code '${input.code}' is taken`)
    const charges = input.charges ?? []
    await validateCharges(orgId, charges)
    const { plans } = scoped(orgId)
    const id = PlanEvents.newId(); const now = Date.now()
    await plans.emit(id, 0, 'PlanCreated', { code: input.code, name: input.name, currency: input.currency, interval: input.interval ?? 'monthly', baseAmountCents: input.baseAmountCents ?? 0, charges: JSON.stringify(charges), shortId: generateShortId(), at: now }, { actor })
    return (await getPlan(orgId, id))!
  }
  async function updatePlan(orgId: string, ref: string, patch: UpdatePlanInput, actor: string): Promise<Plan> {
    const row = await planRowByRef(orgId, ref); if (!row) throw new StoreError(404, 'not_found')
    const charges = patch.charges ?? parseCharges(row.charges)
    if (patch.charges) await validateCharges(orgId, patch.charges)
    const { plans, version } = scoped(orgId)
    await plans.emit(row.id, await version(row.id), 'PlanUpdated', { name: patch.name ?? row.name, baseAmountCents: patch.baseAmountCents ?? row.base_amount_cents, charges: JSON.stringify(charges), at: Date.now() }, { actor })
    return (await getPlan(orgId, row.id))!
  }
  async function archivePlan(orgId: string, ref: string, actor: string): Promise<void> {
    const row = await planRowByRef(orgId, ref); if (!row) throw new StoreError(404, 'not_found')
    const { plans, version } = scoped(orgId)
    await plans.emit(row.id, await version(row.id), 'PlanArchived', {}, { actor })
  }

  // ── subscriptions ─────────────────────────────────────────────────────────--
  // A row folded from an event that predates `status` has NULL there, and was
  // an active subscription when it was written. Statuses are compared through
  // this, never on the raw column, so those rows are not lost to a filter.
  const statusOf = (r: SubscriptionRow): SubscriptionStatus => r.status ?? 'active'
  /** A plan with nothing to charge: no base fee, no metered charge. */
  const isFree = (p: Plan): boolean => p.baseAmountCents === 0 && p.charges.length === 0
  const toSubscription = (r: SubscriptionRow): Subscription => ({
    id: r.id, shortId: r.short_id, customerId: r.customer_id, customerName: orNull(r.customer_name),
    planId: r.plan_id, planCode: r.plan_code, currency: r.currency,
    status: statusOf(r), collection: r.collection ?? 'invoice',
    provider: r.provider || null, providerRef: r.provider_ref || null,
    cancelAtPeriodEnd: !!r.cancel_at_period_end, endedReason: r.ended_reason || null,
    currentPeriodStart: r.current_period_start, currentPeriodEnd: r.current_period_end,
    startedAt: r.started_at, createdAt: r.created_at, updatedAt: r.updated_at,
  })
  async function subRowByRef(orgId: string, ref: string): Promise<SubscriptionRow | null> {
    const { q } = scoped(orgId)
    for (const field of ['id', 'short_id'] as const) {
      const res = await q.query<SubscriptionRow>('subscriptions', { where: { [field]: { eq: ref } }, limit: 1 })
      if (res.rows[0]) return res.rows[0]
    }
    return null
  }
  async function listSubscriptions(orgId: string, opts: { status?: string; customerId?: string } = {}): Promise<Subscription[]> {
    const rows = await listSubscriptionRows(orgId, opts)
    return rows.slice(0, 500).map(toSubscription)
  }
  async function getSubscription(orgId: string, ref: string): Promise<Subscription | null> {
    const r = await subRowByRef(orgId, ref); return r ? toSubscription(r) : null
  }
  /** Create with a pre-resolved customer (via customers-service) + a plan ref. */
  const LIVE: readonly SubscriptionStatus[] = ['incomplete', 'active', 'past_due']
  /** A customer's subscriptions that are not over: incomplete, active, past_due. */
  async function liveRowsOf(orgId: string, customerId: string): Promise<SubscriptionRow[]> {
    const { q } = scoped(orgId)
    const res = await q.query<SubscriptionRow>('subscriptions', { where: { customer_id: { eq: customerId } }, limit: 200 })
    return res.rows.filter((r) => LIVE.includes(statusOf(r)))
  }
  /** Whether a row is on a free plan. A plan that no longer exists is not assumed free. */
  async function onFreePlan(orgId: string, r: SubscriptionRow): Promise<boolean> {
    const plan = await getPlan(orgId, r.plan_id)
    return !!plan && isFree(plan)
  }

  async function createSubscription(orgId: string, input: { customerId: string; customerName: string; planRef: string; collection?: Collection }, actor: string): Promise<Subscription> {
    const plan = await getPlan(orgId, input.planRef)
    if (!plan) throw new StoreError(404, 'plan_not_found', `Plan not found: ${input.planRef}`)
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
    const live = await liveRowsOf(orgId, input.customerId)
    if (live.length > 0) {
      const upgrading = status === 'incomplete' && live.every((r) => statusOf(r) === 'active')
        && (await Promise.all(live.map((r) => onFreePlan(orgId, r)))).every(Boolean)
      if (!upgrading) {
        throw new StoreError(409, 'already_subscribed', 'This customer already has a live subscription — change its plan, or end it first',
          { subscriptionId: live[0]!.id })
      }
    }
    const { subscriptions } = scoped(orgId)
    const id = SubscriptionEvents.newId()
    const now = Date.now()
    await subscriptions.emit(id, 0, 'SubscriptionCreated', {
      customerId: input.customerId, customerName: input.customerName,
      planId: plan.id, planCode: plan.code, currency: plan.currency,
      currentPeriodStart: now, currentPeriodEnd: addMonth(now), startedAt: now,
      shortId: generateShortId(), status, collection, at: now,
    }, { actor })
    return (await getSubscription(orgId, id))!
  }
  /** A subscription whose plan and end belong to the payment provider that collects it. */
  const managedByProvider = (r: SubscriptionRow): boolean => !!r.provider_ref
  const providerManaged = (r: SubscriptionRow) => new StoreError(409, 'managed_by_provider',
    `Collected by ${r.provider}: change or end it through the provider, which reports back here`)

  async function cancelSubscription(orgId: string, ref: string, reason: string, actor: string): Promise<Subscription> {
    const row = await subRowByRef(orgId, ref); if (!row) throw new StoreError(404, 'not_found')
    if (statusOf(row) === 'canceled') throw new StoreError(409, 'already_canceled', 'Subscription is already canceled')
    // Ending it here while the provider keeps charging would be a customer
    // billed for nothing. An attempt the provider never linked has nobody
    // charging it and may be ended here (an abandoned or expired checkout).
    if (managedByProvider(row)) throw providerManaged(row)
    const { subscriptions, version } = scoped(orgId)
    await subscriptions.emit(row.id, await version(row.id), 'SubscriptionCanceled', { reason, at: Date.now() }, { actor })
    return (await getSubscription(orgId, row.id))!
  }

  // ── usage (metering, ADR-011) ─────────────────────────────────────────────--
  const toUsage = (r: UsageRow): Usage => ({
    id: r.id, subscriptionId: r.subscription_id, metricCode: r.metric_code,
    quantity: r.quantity, period: r.period, transactionId: r.transaction_id, createdAt: r.created_at,
  })
  /** Deterministic usage stream id = the idempotency key. Re-ingest → same id → conflict. */
  function usageStreamId(subscriptionId: string, transactionId: string): string {
    return createHash('sha256').update(`${subscriptionId}:${transactionId}`).digest('hex')
  }
  async function getUsageById(orgId: string, id: string): Promise<Usage | null> {
    const { q } = scoped(orgId)
    const res = await q.query<UsageRow>('usage', { where: { id: { eq: id } }, limit: 1 })
    return res.rows[0] ? toUsage(res.rows[0]) : null
  }
  /** Append-only, idempotent ingest. A repeated transactionId is a no-op (ADR-011 §1). */
  async function recordUsage(orgId: string, input: RecordUsageInput, actor: string): Promise<Usage> {
    const sub = await subRowByRef(orgId, input.subscriptionId)
    if (!sub) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${input.subscriptionId}`)
    if (statusOf(sub) === 'canceled') throw new StoreError(409, 'subscription_canceled', 'Cannot record usage on a canceled subscription')
    const metric = await getMetric(orgId, input.metricCode)
    if (!metric) throw new StoreError(400, 'unknown_metric', `Unknown metric '${input.metricCode}'`)
    if (!Number.isFinite(input.quantity) || input.quantity < 0) throw new StoreError(400, 'bad_quantity', 'quantity must be a non-negative number')
    const id = usageStreamId(sub.id, input.transactionId)
    const { usage } = scoped(orgId)
    try {
      await usage.emit(id, 0, 'UsageRecorded', {
        subscriptionId: sub.id, metricCode: metric.code, quantity: input.quantity,
        period: sub.current_period_start, transactionId: input.transactionId, at: Date.now(),
      }, { actor })
    } catch (e) {
      // Duplicate transactionId → version-0 conflict → idempotent no-op.
      if (!(e instanceof FoldBaseError && e.status === 409)) throw e
    }
    return (await getUsageById(orgId, id))!
  }
  async function listUsage(orgId: string, opts: { subscriptionId: string; period?: number }): Promise<Usage[]> {
    const sub = await subRowByRef(orgId, opts.subscriptionId)
    if (!sub) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${opts.subscriptionId}`)
    const { q } = scoped(orgId)
    const res = opts.period !== undefined
      ? await q.query<UsageRow>('usage', { where: { subscription_id: { eq: sub.id }, period: { eq: opts.period } }, sort: ['-created_at'], limit: 1000 })
      : await q.query<UsageRow>('usage', { where: { subscription_id: { eq: sub.id } }, sort: ['-created_at'], limit: 1000 })
    return res.rows.map(toUsage)
  }
  function aggregate(rows: UsageRow[], agg: Aggregation): number {
    if (!rows.length) return 0
    if (agg === 'count') return rows.length
    if (agg === 'max') return rows.reduce((m, r) => Math.max(m, r.quantity), 0)
    return rows.reduce((s, r) => s + r.quantity, 0) // sum
  }
  /** Rate a subscription's period: base fee + Σ(aggregated usage × charge). Read-only. */
  async function rateSubscriptionPeriod(orgId: string, ref: string, opts: { period?: number } = {}): Promise<PeriodRating> {
    const sub = await subRowByRef(orgId, ref)
    if (!sub) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${ref}`)
    const plan = await getPlan(orgId, sub.plan_id)
    if (!plan) throw new StoreError(404, 'plan_not_found', `Plan not found: ${sub.plan_id}`)
    const period = opts.period ?? sub.current_period_start
    const { q } = scoped(orgId)
    const lines: RatedLine[] = []
    for (const charge of plan.charges) {
      const metric = await getMetric(orgId, charge.metricCode)
      const agg: Aggregation = metric?.aggregation ?? 'sum'
      const res = await q.query<UsageRow>('usage', { where: { subscription_id: { eq: sub.id }, metric_code: { eq: charge.metricCode }, period: { eq: period } }, limit: 5000 })
      const quantity = aggregate(res.rows, agg)
      const amountCents = Math.round(quantity * charge.unitAmountCents)
      lines.push({ metricCode: charge.metricCode, aggregation: agg, quantity, unitAmountCents: charge.unitAmountCents, amountCents })
    }
    const totalCents = plan.baseAmountCents + lines.reduce((s, l) => s + l.amountCents, 0)
    return {
      subscriptionId: sub.id, planCode: plan.code, currency: plan.currency,
      period, periodStart: sub.current_period_start, periodEnd: sub.current_period_end,
      baseAmountCents: plan.baseAmountCents, lines, totalCents,
    }
  }

  /**
   * Bring a provider-collected subscription in line with the provider's view
   * of it. The provider sends its whole current state; this records only what
   * differs, in the order a reader would expect (linked, plan, period,
   * cancel-at-period-end, status), so a redelivered or out-of-order webhook
   * that carries the same state writes nothing.
   */
  async function reconcileProvider(orgId: string, ref: string, state: ProviderSubscriptionState, actor: string): Promise<{ subscription: Subscription; changed: string[] }> {
    const row = await subRowByRef(orgId, ref); if (!row) throw new StoreError(404, 'not_found', `Subscription not found: ${ref}`)
    if ((row.collection ?? 'invoice') !== 'provider') {
      throw new StoreError(409, 'not_provider_collected', 'This subscription is collected by invoice, not by a payment provider')
    }
    if (row.provider_ref && row.provider_ref !== state.providerRef) {
      throw new StoreError(409, 'provider_ref_mismatch', `Subscription is linked to ${row.provider_ref}, not ${state.providerRef}`)
    }
    const current = statusOf(row)
    if (current === 'canceled') {
      // An ended subscription does not come back; a provider that says it is
      // still canceled is only repeating itself.
      if (state.status === 'canceled') return { subscription: toSubscription(row), changed: [] }
      throw new StoreError(409, 'already_canceled', 'Subscription is canceled; a new one has to be opened')
    }

    const { subscriptions, version } = scoped(orgId)
    const changed: string[] = []
    const emit = async (type: string, payload: Record<string, unknown>) => {
      await subscriptions.emit(row.id, await version(row.id), type as never, { ...payload, at: Date.now() } as never, { actor }).catch((e: unknown) => {
        if (e instanceof FoldBaseError && e.status === 409) throw new StoreError(409, 'conflict', 'Subscription changed concurrently — retry')
        throw e
      })
      changed.push(type)
    }

    if (!row.provider_ref) await emit('SubscriptionProviderLinked', { provider: state.provider, providerRef: state.providerRef })
    if (state.planCode !== row.plan_code) {
      const plan = await getPlan(orgId, state.planCode)
      if (!plan) throw new StoreError(422, 'plan_not_found', `The provider names plan '${state.planCode}', which this org does not have`)
      await emit('SubscriptionPlanChanged', { planId: plan.id, planCode: plan.code, currency: plan.currency })
    }
    if (state.currentPeriodStart !== row.current_period_start || state.currentPeriodEnd !== row.current_period_end) {
      await emit('SubscriptionPeriodRolled', { currentPeriodStart: state.currentPeriodStart, currentPeriodEnd: state.currentPeriodEnd })
    }
    if (state.cancelAtPeriodEnd !== !!row.cancel_at_period_end) {
      await emit('SubscriptionCancelAtPeriodEndSet', { cancelAtPeriodEnd: state.cancelAtPeriodEnd })
    }
    if (state.status === 'canceled') {
      await emit('SubscriptionCanceled', { reason: state.endedReason || 'provider_canceled' })
    } else if (state.status !== current) {
      await emit('SubscriptionStatusChanged', { status: state.status })
    }
    // The first payment of an upgrade ends the free plan it upgrades from.
    if (current === 'incomplete' && state.status !== 'canceled') {
      for (const other of await liveRowsOf(orgId, row.customer_id)) {
        if (other.id === row.id || !(await onFreePlan(orgId, other))) continue
        await subscriptions.emit(other.id, await version(other.id), 'SubscriptionCanceled', { reason: 'upgraded', at: Date.now() }, { actor })
          .catch((e: unknown) => { if (!(e instanceof FoldBaseError && e.status === 409)) throw e })
      }
    }
    return { subscription: (await getSubscription(orgId, row.id))!, changed }
  }

  /**
   * Move an invoice-collected subscription to another plan. From the next
   * close on, the period is rated at the new plan. A provider-collected one
   * changes plan at the provider (which prorates and charges), never here —
   * otherwise a free subscription could be "changed" to a paid plan unpaid.
   */
  async function changePlan(orgId: string, ref: string, planRef: string, actor: string): Promise<Subscription> {
    const row = await subRowByRef(orgId, ref); if (!row) throw new StoreError(404, 'not_found')
    if (statusOf(row) === 'canceled') throw new StoreError(409, 'already_canceled', 'Subscription is canceled')
    if ((row.collection ?? 'invoice') === 'provider') {
      if (managedByProvider(row)) throw providerManaged(row)
      throw new StoreError(409, 'managed_by_provider', 'A provider collects this subscription: open the paid plan through the provider instead')
    }
    const plan = await getPlan(orgId, planRef)
    if (!plan) throw new StoreError(404, 'plan_not_found', `Plan not found: ${planRef}`)
    if (plan.id === row.plan_id) return toSubscription(row)
    const { subscriptions, version } = scoped(orgId)
    await subscriptions.emit(row.id, await version(row.id), 'SubscriptionPlanChanged', {
      planId: plan.id, planCode: plan.code, currency: plan.currency, at: Date.now(),
    }, { actor }).catch((e: unknown) => {
      if (e instanceof FoldBaseError && e.status === 409) throw new StoreError(409, 'conflict', 'Subscription changed concurrently — retry')
      throw e
    })
    return (await getSubscription(orgId, row.id))!
  }

  // ── period close (ADR-011 §3) ─────────────────────────────────────────────--
  /** Deterministic per-(subscription, period) marker id → idempotent close. */
  function closeStreamId(subscriptionId: string, period: number): string {
    return createHash('sha256').update(`close:${subscriptionId}:${period}`).digest('hex')
  }
  async function getCloseMarker(orgId: string, id: string): Promise<CloseRow | null> {
    const { q } = scoped(orgId)
    const res = await q.query<CloseRow>('closes', { where: { id: { eq: id } }, limit: 1 })
    return res.rows[0] ?? null
  }
  /** Filtered here rather than in the query: a NULL status is `active`. */
  async function listSubscriptionRows(orgId: string, opts: { status?: string; customerId?: string } = {}): Promise<SubscriptionRow[]> {
    const { q } = scoped(orgId)
    const res = await q.query<SubscriptionRow>('subscriptions', {
      ...(opts.customerId ? { where: { customer_id: { eq: opts.customerId } } } : {}),
      sort: ['-created_at'], limit: 2000,
    })
    return opts.status ? res.rows.filter((r) => statusOf(r) === opts.status) : res.rows
  }
  /** Close one subscription's current period: rate → invoice → marker → roll. Each
   *  step is guarded so a re-run (or a resumed crash) converges to one invoice. */
  async function closeOne(orgId: string, sub: SubscriptionRow, opts: { dueAt?: number; asOf: number }, actor: string, invoicer: Invoicer): Promise<CloseResult> {
    const period = sub.current_period_start
    const markerId = closeStreamId(sub.id, period)
    const existing = await getCloseMarker(orgId, markerId)
    const { closes, subscriptions, version } = scoped(orgId)
    let invoiceId: string | null = existing ? (existing.invoice_id || null) : null
    let invoiceNumber: number | null = null
    let totalCents = existing?.total_cents ?? 0
    let currency = existing?.currency ?? sub.currency
    let wasClosed = !!existing

    if (!existing) {
      const rating = await rateSubscriptionPeriod(orgId, sub.id, { period })
      totalCents = rating.totalCents; currency = rating.currency
      if (rating.totalCents > 0) {
        const lines: Array<{ description: string; quantity: number; unitPriceCents: number }> = []
        if (rating.baseAmountCents > 0) lines.push({ description: `${rating.planCode} base fee`, quantity: 1, unitPriceCents: rating.baseAmountCents })
        for (const l of rating.lines) if (l.amountCents > 0) lines.push({ description: `${l.metricCode} (${l.quantity} ${l.aggregation})`, quantity: l.quantity, unitPriceCents: l.unitAmountCents })
        const inv = await invoicer({ customerId: sub.customer_id, currency: rating.currency, lines, ...(opts.dueAt !== undefined ? { dueAt: opts.dueAt } : {}) })
        invoiceId = inv.id; invoiceNumber = inv.number
      }
      try {
        await closes.emit(markerId, 0, 'PeriodClosed', { subscriptionId: sub.id, period, invoiceId: invoiceId ?? '', totalCents, currency, at: Date.now() }, { actor })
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
    if (sub.current_period_end <= opts.asOf && sub.current_period_start === period && statusOf(sub) === 'active') {
      try {
        await subscriptions.emit(sub.id, await version(sub.id), 'SubscriptionPeriodRolled', { currentPeriodStart: sub.current_period_end, currentPeriodEnd: addMonth(sub.current_period_end), at: Date.now() }, { actor })
      } catch (e) {
        if (!(e instanceof FoldBaseError && e.status === 409)) throw e
      }
    }
    return { subscriptionId: sub.id, subscriptionShortId: sub.short_id, period, invoiceId, invoiceNumber, totalCents, currency, status: wasClosed ? 'skipped' : 'closed', ...(wasClosed ? { reason: 'already_closed' } : {}) }
  }
  /** Walk due active subscriptions and close each period. Idempotent + resumable. */
  async function closePeriods(orgId: string, opts: ClosePeriodsInput, actor: string, invoicer: Invoicer): Promise<{ closed: CloseResult[]; skipped: CloseResult[] }> {
    const asOf = opts.asOf ?? Date.now()
    let subs: SubscriptionRow[]
    if (opts.subscriptionId) {
      const s = await subRowByRef(orgId, opts.subscriptionId)
      if (!s) throw new StoreError(404, 'subscription_not_found', `Subscription not found: ${opts.subscriptionId}`)
      subs = [s]
    } else {
      subs = await listSubscriptionRows(orgId, { status: 'active' })
    }
    const closed: CloseResult[] = []; const skipped: CloseResult[] = []
    for (const sub of subs) {
      // A provider charges these itself; invoicing them here too would bill
      // the customer twice for one period.
      if ((sub.collection ?? 'invoice') === 'provider') { skipped.push({ subscriptionId: sub.id, subscriptionShortId: sub.short_id, period: sub.current_period_start, invoiceId: null, invoiceNumber: null, totalCents: 0, currency: sub.currency, status: 'skipped', reason: 'provider_collected' }); continue }
      if (statusOf(sub) !== 'active') { skipped.push({ subscriptionId: sub.id, subscriptionShortId: sub.short_id, period: sub.current_period_start, invoiceId: null, invoiceNumber: null, totalCents: 0, currency: sub.currency, status: 'skipped', reason: statusOf(sub) }); continue }
      const due = opts.force || sub.current_period_end <= asOf
      if (!due) { skipped.push({ subscriptionId: sub.id, subscriptionShortId: sub.short_id, period: sub.current_period_start, invoiceId: null, invoiceNumber: null, totalCents: 0, currency: sub.currency, status: 'skipped', reason: 'not_due' }); continue }
      const r = await closeOne(orgId, sub, { asOf, ...(opts.dueAt !== undefined ? { dueAt: opts.dueAt } : {}) }, actor, invoicer)
      ;(r.status === 'closed' ? closed : skipped).push(r)
    }
    return { closed, skipped }
  }

  return {
    listMetrics, getMetric, createMetric, updateMetric, archiveMetric,
    listPlans, getPlan, createPlan, updatePlan, archivePlan,
    listSubscriptions, getSubscription, createSubscription, cancelSubscription, changePlan, reconcileProvider,
    recordUsage, listUsage, rateSubscriptionPeriod,
    closePeriods,
  }
}
