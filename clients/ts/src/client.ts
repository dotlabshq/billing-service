import type {
  Metric, Plan, Subscription, Usage, PeriodRating, CloseReport, ClosePeriodsInput,
  CreateMetricInput, UpdateMetricInput,
  CreatePlanInput, UpdatePlanInput,
  CreateSubscriptionInput, RecordUsageInput, ProviderSubscriptionState,
} from './types.js'

export type {
  Metric, Plan, Subscription, Charge, Aggregation, Interval, SubscriptionStatus, Collection,
  Usage, RatedLine, PeriodRating, CloseResult, CloseReport, ClosePeriodsInput,
  MetricRow, PlanRow, SubscriptionRow, UsageRow, CloseRow,
  CreateMetricInput, UpdateMetricInput, CreatePlanInput, UpdatePlanInput,
  CreateSubscriptionInput, RecordUsageInput, ProviderSubscriptionState,
} from './types.js'

export interface BillingClientOptions {
  /** Base URL of billing-service (e.g. BILLING_SERVICE_URL). */
  baseUrl: string
  /** Bearer token — the caller's identity JWT. */
  token?: string
  /** Active org id — sent as X-Org-Id (billing is org-scoped, tenant = org). */
  orgId?: string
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

/** Typed HTTP client for billing-service (billing config: metrics + plans). */
/**
 * Paths here are the service's own — `/plans`, not `/v1/plans`. A gateway
 * publishes the service at `/v1/<name>` and strips that prefix (ADR-042 §4), so
 * the client says what the service serves and `baseUrl` says where it is.
 */
export class BillingClient {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  constructor(private readonly opts: BillingClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '')
    this.fetchImpl = opts.fetch ?? globalThis.fetch
  }

  withOrg(orgId: string): BillingClient {
    return new BillingClient({ ...this.opts, orgId })
  }

  private headers(json: boolean, extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = {}
    if (json) h['Content-Type'] = 'application/json'
    if (this.opts.token) h['Authorization'] = `Bearer ${this.opts.token}`
    if (this.opts.orgId) h['X-Org-Id'] = this.opts.orgId
    return { ...h, ...extra }
  }

  async api<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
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
  async listMetrics(): Promise<Metric[]> {
    return (await this.api<{ metrics: Metric[] }>('GET', '/metrics')).metrics
  }
  async getMetric(ref: string): Promise<Metric> {
    return (await this.api<{ metric: Metric }>('GET', `/metrics/${ref}`)).metric
  }
  async createMetric(input: CreateMetricInput): Promise<Metric> {
    return (await this.api<{ metric: Metric }>('POST', '/metrics', input)).metric
  }
  async updateMetric(ref: string, input: UpdateMetricInput): Promise<Metric> {
    return (await this.api<{ metric: Metric }>('PATCH', `/metrics/${ref}`, input)).metric
  }
  async deleteMetric(ref: string): Promise<void> {
    await this.api('DELETE', `/metrics/${ref}`)
  }

  // ── plans ───────────────────────────────────────────────────────────────────
  async listPlans(): Promise<Plan[]> {
    return (await this.api<{ plans: Plan[] }>('GET', '/plans')).plans
  }
  async getPlan(ref: string): Promise<Plan> {
    return (await this.api<{ plan: Plan }>('GET', `/plans/${ref}`)).plan
  }
  async createPlan(input: CreatePlanInput): Promise<Plan> {
    return (await this.api<{ plan: Plan }>('POST', '/plans', input)).plan
  }
  async updatePlan(ref: string, input: UpdatePlanInput): Promise<Plan> {
    return (await this.api<{ plan: Plan }>('PATCH', `/plans/${ref}`, input)).plan
  }
  async deletePlan(ref: string): Promise<void> {
    await this.api('DELETE', `/plans/${ref}`)
  }

  // ── subscriptions ─────────────────────────────────────────────────────────--
  /** `customer` takes any customers-service reference: id, short id, or your own external id. */
  async listSubscriptions(opts: { status?: string; customer?: string } = {}): Promise<Subscription[]> {
    const p = new URLSearchParams()
    if (opts.status) p.set('status', opts.status)
    if (opts.customer) p.set('customer', opts.customer)
    const q = p.size ? `?${p}` : ''
    return (await this.api<{ subscriptions: Subscription[] }>('GET', `/subscriptions${q}`)).subscriptions
  }

  async getSubscription(ref: string): Promise<Subscription> {
    return (await this.api<{ subscription: Subscription }>('GET', `/subscriptions/${ref}`)).subscription
  }
  async createSubscription(input: CreateSubscriptionInput): Promise<Subscription> {
    return (await this.api<{ subscription: Subscription }>('POST', '/subscriptions', input)).subscription
  }
  async cancelSubscription(ref: string, reason?: string): Promise<Subscription> {
    return (await this.api<{ subscription: Subscription }>('POST', `/subscriptions/${ref}/cancel`, { reason: reason ?? '' })).subscription
  }
  /** Move an invoice-collected subscription to another plan (id / short id / code). */
  async changeSubscriptionPlan(ref: string, planId: string): Promise<Subscription> {
    return (await this.api<{ subscription: Subscription }>('POST', `/subscriptions/${ref}/plan`, { planId })).subscription
  }
  /**
   * Report a payment provider's current state of a subscription (service
   * token only). Idempotent: billing records only what differs.
   */
  async reconcileProviderSubscription(ref: string, state: ProviderSubscriptionState): Promise<{ subscription: Subscription; changed: string[] }> {
    return await this.api<{ subscription: Subscription; changed: string[] }>('PUT', `/subscriptions/${ref}/provider`, state)
  }

  // ── usage (metering) ──────────────────────────────────────────────────────--
  /** Idempotent usage ingest — re-sending the same transactionId is a no-op. */
  async recordUsage(input: RecordUsageInput): Promise<Usage> {
    return (await this.api<{ usage: Usage }>('POST', '/usage', input)).usage
  }
  async listUsage(opts: { subscriptionId: string; period?: number }): Promise<Usage[]> {
    const p = new URLSearchParams({ subscription: opts.subscriptionId })
    if (opts.period !== undefined) p.set('period', String(opts.period))
    return (await this.api<{ usage: Usage[] }>('GET', `/usage?${p.toString()}`)).usage
  }
  /** Preview what a subscription's period would bill (base + rated usage). No invoice. */
  async rateSubscription(ref: string, opts: { period?: number } = {}): Promise<PeriodRating> {
    const q = opts.period !== undefined ? `?period=${opts.period}` : ''
    return (await this.api<{ rating: PeriodRating }>('GET', `/subscriptions/${ref}/rating${q}`)).rating
  }

  // ── period close ──────────────────────────────────────────────────────────--
  /** Close due subscription-periods → finalized invoices. Idempotent + locked (ADR-011 §3). */
  async closePeriods(input: ClosePeriodsInput = {}): Promise<CloseReport> {
    return (await this.api<{ report: CloseReport }>('POST', '/close', input)).report
  }
}

export function createBillingClient(opts: BillingClientOptions): BillingClient {
  return new BillingClient(opts)
}
