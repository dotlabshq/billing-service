import {
  newNamesOnClose, newNamesOnPlan, newNamesOnProviderState, newNamesOnSubscription, newNamesOnUsage,
  oldNamesOnCloseReport, oldNamesOnMetric, oldNamesOnPlan, oldNamesOnRating, oldNamesOnSubscription, oldNamesOnUsage,
} from './compat.js'
import type {
  Metric, Plan, Subscription, Usage, PeriodRating, CloseReport, ClosePeriodsInput, Limits,
  CreateMetricInput, UpdateMetricInput,
  CreatePlanInput, UpdatePlanInput,
  CreateSubscriptionInput, RecordUsageInput, ProviderSubscriptionState,
  PageOptions, SubscriptionInvoice, ListSubscriptionInvoicesOptions, AttachInvoiceInput, CancelSubscriptionOptions, ReleaseReason, CreatedSubscription,
  Refund, ListRefundsOptions, ChangePlanOptions,
} from './types.js'

export type {
  Metric, MetricDto, MetricDeprecated,
  Plan, PlanDto, PlanDeprecated,
  Charge, ChargeDto, ChargeDeprecated, ChargeInput, UnitPrice,
  Subscription, SubscriptionDto, SubscriptionDeprecated,
  Usage, UsageDto, UsageDeprecated,
  RatedLine, RatedLineDto, RatedLineDeprecated,
  PeriodRating, PeriodRatingDto, PeriodRatingDeprecated,
  CloseResult, CloseResultDto, CloseResultDeprecated, CloseReport, CloseReportDto, ClosePeriodsInput,
  Aggregation, Interval, SubscriptionStatus, Collection, Limits,
  MetricRow, PlanRow, SubscriptionRow, UsageRow, CloseRow,
  CreateMetricInput, UpdateMetricInput, CreatePlanInput, UpdatePlanInput,
  CreateSubscriptionInput, RecordUsageInput, ProviderSubscriptionState,
  AttachmentRow, PageOptions, SubscriptionInvoice, ListSubscriptionInvoicesOptions, AttachInvoiceInput,
  BillBase, CoveredUsage, FeeRow, CancelSubscriptionOptions, ReleaseReason, CreatedSubscription,
  Refund, RefundRow, RefundStatus, RefundReason, ListRefundsOptions, ChangePlanOptions,
} from './types.js'

export interface BillingClientOptions {
  /** Base URL of billing-service (e.g. BILLING_SERVICE_URL). */
  base_url?: string
  /** Bearer token — the caller's token (a service forwards its request's `realm_token`). */
  token?: string
  /** Active org id — sent as X-Org-Id (billing is org-scoped, tenant = org). */
  org_id?: string
  /** @deprecated Read `base_url`. Accepted until the last caller has moved. */
  baseUrl?: string // deprecated
  /** @deprecated Read `org_id`. Accepted until the last caller has moved. */
  orgId?: string // deprecated
  fetch?: typeof fetch
}

/** Thrown on any non-2xx response from billing-service. */
export class BillingError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message ?? code)
    this.name = 'BillingError'
  }
}

export interface HttpClient {
  api<T>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T>
  get<T>(path: string, headers?: Record<string, string>): Promise<T>
  post<T>(path: string, body: unknown, headers?: Record<string, string>): Promise<T>
  patch<T>(path: string, body: unknown, headers?: Record<string, string>): Promise<T>
  del<T>(path: string, headers?: Record<string, string>): Promise<T>
}

/** `?a=1&b=2` from what is given; nothing for what is undefined. */
function query(params: Record<string, string | number | boolean | undefined>): string {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined) p.set(k, String(v))
  return p.size ? `?${p}` : ''
}

export interface ListUsageOptions extends PageOptions {
  subscription_id?: string
  /** @deprecated Send `subscription_id`. */
  subscriptionId?: string
  /** One period only, by its start in epoch ms. */
  period?: number
  /** Only what occurred in this window, both ends included: epoch ms, an ISO instant, or a day `YYYY-MM-DD` (UTC). */
  from?: number | string
  to?: number | string
}

/** Typed HTTP client for billing-service (billing config: metrics + plans). */
/**
 * Paths here are the service's own — `/plans`, not `/v1/plans`. A gateway
 * publishes the service at `/v1/<name>` and strips that prefix (ADR-042 §4), so
 * the client says what the service serves and `base_url` says where it is.
 */
export class BillingClient {
  private readonly root: string
  private readonly fetchImpl: typeof fetch
  constructor(private readonly opts: BillingClientOptions) {
    const base = opts.base_url ?? opts.baseUrl // deprecated spelling, read until the last caller has moved
    if (!base) throw new Error('BillingClient needs base_url')
    this.root = base.replace(/\/$/, '')
    this.fetchImpl = opts.fetch ?? globalThis.fetch
  }

  withOrg(org_id: string): BillingClient {
    return new BillingClient({ ...this.opts, org_id, orgId: org_id }) // orgId: deprecated spelling, kept in step
  }

  private headers(json: boolean, extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = {}
    if (json) h['Content-Type'] = 'application/json'
    if (this.opts.token) h['Authorization'] = `Bearer ${this.opts.token}`
    const org = this.opts.org_id ?? this.opts.orgId // deprecated spelling, read until the last caller has moved
    if (org) h['X-Org-Id'] = org
    return { ...h, ...extra }
  }

  async api<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.root}${path}`, {
      method,
      headers: this.headers(body !== undefined, extra),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    if (res.status === 204) return null as T
    const text = await res.text()
    const data = text ? (JSON.parse(text) as unknown) : undefined
    if (!res.ok) {
      const e = (data ?? {}) as { error?: string | { code?: string; message?: string }; message?: string }
      const code = typeof e.error === 'string' ? e.error : e.error?.code ?? 'error'
      const msg = typeof e.error === 'object' ? e.error?.message : e.message
      throw new BillingError(res.status, code, msg)
    }
    return data as T
  }

  get http(): HttpClient {
    return {
      api: this.api.bind(this),
      get: <T>(p: string, h?: Record<string, string>) => this.api<T>('GET', p, undefined, h),
      post: <T>(p: string, b: unknown, h?: Record<string, string>) => this.api<T>('POST', p, b, h),
      patch: <T>(p: string, b: unknown, h?: Record<string, string>) => this.api<T>('PATCH', p, b, h),
      del: <T>(p: string, h?: Record<string, string>) => this.api<T>('DELETE', p, undefined, h),
    }
  }

  // ── metrics ─────────────────────────────────────────────────────────────────
  /** Archived metrics are left out unless `include_archived`. */
  async listMetrics(opts: { include_archived?: boolean } & PageOptions = {}): Promise<Metric[]> {
    return (await this.listMetricsPage(opts)).metrics
  }
  /** One page and `next_offset` (null on the last page): pass it back as `offset` to read on. */
  async listMetricsPage(opts: { include_archived?: boolean } & PageOptions = {}): Promise<{ metrics: Metric[]; next_offset?: number | null }> {
    const r = await this.api<{ metrics: Metric[]; next_offset?: number | null }>('GET', `/metrics${query({ include_archived: opts.include_archived || undefined, limit: opts.limit, offset: opts.offset })}`)
    return { ...r, metrics: r.metrics.map(oldNamesOnMetric) }
  }
  async getMetric(ref: string): Promise<Metric> {
    return oldNamesOnMetric((await this.api<{ metric: Metric }>('GET', `/metrics/${ref}`)).metric)
  }
  async createMetric(input: CreateMetricInput): Promise<Metric> {
    return oldNamesOnMetric((await this.api<{ metric: Metric }>('POST', '/metrics', input)).metric)
  }
  async updateMetric(ref: string, input: UpdateMetricInput): Promise<Metric> {
    return oldNamesOnMetric((await this.api<{ metric: Metric }>('PATCH', `/metrics/${ref}`, input)).metric)
  }
  /**
   * Archive a metric (the same call as `deleteMetric`: the service archives). It is hidden from lists and new plans, and its
   * history stays. `409 metric_in_use` (with `plans`) while a live plan still charges for it.
   */
  async archiveMetric(ref: string): Promise<void> {
    await this.deleteMetric(ref)
  }
  async deleteMetric(ref: string): Promise<void> {
    await this.api('DELETE', `/metrics/${ref}`)
  }

  // ── plans ───────────────────────────────────────────────────────────────────
  /** Archived plans are left out unless `include_archived`. */
  async listPlans(opts: { include_archived?: boolean } & PageOptions = {}): Promise<Plan[]> {
    return (await this.listPlansPage(opts)).plans
  }
  async listPlansPage(opts: { include_archived?: boolean } & PageOptions = {}): Promise<{ plans: Plan[]; next_offset?: number | null }> {
    const r = await this.api<{ plans: Plan[]; next_offset?: number | null }>('GET', `/plans${query({ include_archived: opts.include_archived || undefined, limit: opts.limit, offset: opts.offset })}`)
    return { ...r, plans: r.plans.map(oldNamesOnPlan) }
  }
  async getPlan(ref: string): Promise<Plan> {
    return oldNamesOnPlan((await this.api<{ plan: Plan }>('GET', `/plans/${ref}`)).plan)
  }
  async createPlan(input: CreatePlanInput): Promise<Plan> {
    return oldNamesOnPlan((await this.api<{ plan: Plan }>('POST', '/plans', newNamesOnPlan(input))).plan)
  }
  async updatePlan(ref: string, input: UpdatePlanInput): Promise<Plan> {
    return oldNamesOnPlan((await this.api<{ plan: Plan }>('PATCH', `/plans/${ref}`, newNamesOnPlan(input))).plan)
  }
  /** REPLACES the plan's limits (`{}` clears them). Needs `billing.configure`. Applies to its subscriptions at once. */
  async setPlanLimits(ref: string, limits: Limits): Promise<Plan> {
    return this.updatePlan(ref, { limits })
  }
  /** Archive a plan (the same call as `deletePlan`): hidden from lists and new subscriptions; the ones it has stay and are still rated. */
  async archivePlan(ref: string): Promise<void> {
    await this.deletePlan(ref)
  }
  async deletePlan(ref: string): Promise<void> {
    await this.api('DELETE', `/plans/${ref}`)
  }

  // ── subscriptions ─────────────────────────────────────────────────────────--
  /** `customer` takes any customers-service reference: id, short id, or your own external id. */
  async listSubscriptions(opts: { status?: string; customer?: string } & PageOptions = {}): Promise<Subscription[]> {
    return (await this.listSubscriptionsPage(opts)).subscriptions
  }
  async listSubscriptionsPage(opts: { status?: string; customer?: string } & PageOptions = {}): Promise<{ subscriptions: Subscription[]; next_offset?: number | null }> {
    const r = await this.api<{ subscriptions: Subscription[]; next_offset?: number | null }>('GET', `/subscriptions${query({ status: opts.status || undefined, customer: opts.customer || undefined, limit: opts.limit, offset: opts.offset })}`)
    return { ...r, subscriptions: r.subscriptions.map(oldNamesOnSubscription) }
  }

  // ── a subscription's invoices ─────────────────────────────────────────────--
  /** The subscription's invoices, the newest period first. */
  async listSubscriptionInvoices(ref: string, opts: ListSubscriptionInvoicesOptions = {}): Promise<SubscriptionInvoice[]> {
    return (await this.listSubscriptionInvoicesPage(ref, opts)).invoices
  }
  listSubscriptionInvoicesPage(ref: string, opts: ListSubscriptionInvoicesOptions = {}): Promise<{ invoices: SubscriptionInvoice[]; next_offset?: number | null }> {
    return this.api('GET', `/subscriptions/${ref}/invoices${query({ expand: opts.expand, limit: opts.limit, offset: opts.offset })}`)
  }
  /** Attach an invoice issued elsewhere to one of the subscription's periods, or to a month before its first; one invoice per period. */
  async attachSubscriptionInvoice(ref: string, input: AttachInvoiceInput): Promise<SubscriptionInvoice> {
    return (await this.api<{ invoice: SubscriptionInvoice }>('POST', `/subscriptions/${ref}/invoices`, input)).invoice
  }

  async getSubscription(ref: string): Promise<Subscription> {
    return oldNamesOnSubscription((await this.api<{ subscription: Subscription }>('GET', `/subscriptions/${ref}`)).subscription)
  }
  /** `warning` is set when the plan bills its fee in advance and the first invoice could not be raised. */
  async createSubscription(input: CreateSubscriptionInput): Promise<CreatedSubscription> {
    const r = await this.api<{ subscription: Subscription; warning?: string }>('POST', '/subscriptions', newNamesOnSubscription(input))
    const subscription: CreatedSubscription = oldNamesOnSubscription(r.subscription)
    if (r.warning) subscription.warning = r.warning
    return subscription
  }
  /**
   * End a subscription. An immediate cancel of an invoice-collected one invoices the current period up to now first
   * (`invoice_failed`: nothing was canceled); `at_period_end` keeps it active until the period ends.
   */
  async cancelSubscription(ref: string, reason?: string, opts: CancelSubscriptionOptions = {}): Promise<Subscription> {
    const body = { reason: reason ?? '', ...(opts.at_period_end ? { at_period_end: true } : {}) }
    return oldNamesOnSubscription((await this.api<{ subscription: Subscription }>('POST', `/subscriptions/${ref}/cancel`, body)).subscription)
  }
  /**
   * End a subscription a payment provider manages, as that provider's own service (1.6.0), when the provider can no
   * longer report it (`provider_mode_switched`). Service tokens only, and only the managing provider's: everyone else
   * gets 403. Nothing is invoiced or owed back; an ended subscription answers as it is.
   */
  async releaseSubscription(ref: string, reason: ReleaseReason): Promise<Subscription> {
    return oldNamesOnSubscription((await this.api<{ subscription: Subscription }>('POST', `/subscriptions/${ref}/release`, { reason })).subscription)
  }
  /** Undo "cancel at period end", before the period ends (`too_many_changes`: wait for the next period). */
  async resumeSubscription(ref: string): Promise<Subscription> {
    return oldNamesOnSubscription((await this.api<{ subscription: Subscription }>('POST', `/subscriptions/${ref}/resume`, {})).subscription)
  }
  /** Fees owed back after a withdrawal, newest first (`billing.refund.read`). */
  async listRefunds(opts: ListRefundsOptions = {}): Promise<Refund[]> {
    return (await this.listRefundsPage(opts)).refunds
  }
  listRefundsPage(opts: ListRefundsOptions = {}): Promise<{ refunds: Refund[]; next_offset?: number | null }> {
    return this.api('GET', `/refunds${query({ status: opts.status, limit: opts.limit, offset: opts.offset })}`)
  }
  /** Say a refund was paid back, with how (`billing.subscription.manage`). billing moves no money. */
  async settleRefund(id: string, note: string): Promise<Refund> {
    return (await this.api<{ refund: Refund }>('POST', `/refunds/${id}/settle`, { note })).refund
  }
  /**
   * Set what is different for one customer: `limits_override` wins over the plan's limits per key (`null` for a key is
   * unlimited), `null` or `{}` clears the override. Needs `billing.configure`.
   */
  async setSubscriptionLimits(ref: string, limits_override: Limits | null): Promise<Subscription> {
    return oldNamesOnSubscription((await this.api<{ subscription: Subscription }>('PATCH', `/subscriptions/${ref}`, { limits_override })).subscription)
  }
  /**
   * Move an invoice-collected subscription to another plan (id / short id / code). A downgrade (a lower base price, or
   * another currency) waits for the period to end: the answer's `pending_plan_*` say so.
   */
  async changeSubscriptionPlan(ref: string, plan_id: string, opts: ChangePlanOptions = {}): Promise<Subscription> {
    const body = { plan_id, ...(opts.effective ? { effective: opts.effective } : {}) }
    return oldNamesOnSubscription((await this.api<{ subscription: Subscription }>('POST', `/subscriptions/${ref}/plan`, body)).subscription)
  }
  /**
   * Report a payment provider's current state of a subscription (service
   * token only). Idempotent: billing records only what differs.
   */
  async reconcileProviderSubscription(ref: string, state: ProviderSubscriptionState): Promise<{ subscription: Subscription; changed: string[] }> {
    const r = await this.api<{ subscription: Subscription; changed: string[] }>('PUT', `/subscriptions/${ref}/provider`, newNamesOnProviderState(state))
    return { ...r, subscription: oldNamesOnSubscription(r.subscription) }
  }

  // ── usage (metering) ──────────────────────────────────────────────────────--
  /** Idempotent usage ingest — re-sending the same `transaction_id` is a no-op. */
  async recordUsage(input: RecordUsageInput): Promise<Usage> {
    return oldNamesOnUsage((await this.api<{ usage: Usage }>('POST', '/usage', newNamesOnUsage(input))).usage)
  }
  async listUsage(opts: ListUsageOptions): Promise<Usage[]> {
    return (await this.listUsagePage(opts)).usage
  }
  async listUsagePage(opts: ListUsageOptions): Promise<{ usage: Usage[]; next_offset?: number | null }> {
    const subscription = opts.subscription_id ?? opts.subscriptionId // deprecated spelling
    if (!subscription) throw new Error('listUsage needs subscription_id')
    const r = await this.api<{ usage: Usage[]; next_offset?: number | null }>('GET', `/usage${query({ subscription, period: opts.period, from: opts.from, to: opts.to, limit: opts.limit, offset: opts.offset })}`)
    return { ...r, usage: r.usage.map(oldNamesOnUsage) }
  }
  /** Preview what a subscription's period would bill (base + rated usage). No invoice. */
  async rateSubscription(ref: string, opts: { period?: number } = {}): Promise<PeriodRating> {
    const q = opts.period !== undefined ? `?period=${opts.period}` : ''
    return oldNamesOnRating((await this.api<{ rating: PeriodRating }>('GET', `/subscriptions/${ref}/rating${q}`)).rating)
  }

  // ── period close ──────────────────────────────────────────────────────────--
  /** Close due subscription-periods → finalized invoices. Idempotent + locked (ADR-011 §3). */
  async closePeriods(input: ClosePeriodsInput = {}): Promise<CloseReport> {
    return oldNamesOnCloseReport((await this.api<{ report: CloseReport }>('POST', '/close', newNamesOnClose(input))).report)
  }
}

export function createBillingClient(opts: BillingClientOptions): BillingClient {
  return new BillingClient(opts)
}
