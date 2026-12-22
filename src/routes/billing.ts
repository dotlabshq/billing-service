import { Hono, type MiddlewareHandler } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import type { Redis } from 'ioredis'
import { requireOrg } from '@baseworks/org/hono'
import { createCustomersClient, CustomersError } from '@baseworks/customers'
import { createInvoiceClient, InvoiceError } from '@baseworks/invoice'
import { auditOf, requireAuth } from '../lib/auth.js'
import { acquireLock } from '../lib/lock.js'
import { may, permit, type OrgAccess } from '../lib/org.js'
import { alwaysReady, type Readiness } from '../lib/ready.js'
import { invoiceRaiser } from '../lib/invoicer.js'
import { StoreError, pageOfList, type Store, type Invoicer, type FoundInvoice, type PageInput } from '../store.js'

const Agg = z.enum(['count', 'sum', 'max'])
const UnitPrice = z.object({ amount_cents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), per_units: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) })
// A price in whole cents per unit, or an exact price per N units: one of the two, never both (the store checks it again).
const ChargeSchema = z.object({ metric_code: z.string().min(1), unit_amount_cents: z.number().int().min(0).optional(), unit_price: UnitPrice.optional(), draws_on_included: z.boolean().optional(), product_id: z.string().min(1).max(200).optional() })
  .refine((c) => (c.unit_amount_cents === undefined) !== (c.unit_price === undefined), { message: 'Give unit_amount_cents or unit_price, not both and not neither' })

/** Limits as data: free-form keys, non-negative integers, null = unlimited (the store checks the same, and stores nothing otherwise). */
const Limits = z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), z.number().int().min(0).nullable())
  .refine((l) => Object.keys(l).length <= 32, { message: 'At most 32 limits' })
/** A catalog product id. billing passes it onto invoice lines and does not check it against a catalog. */
const ProductId = z.string().min(1).max(200)
const BillBase = z.enum(['arrears', 'advance'])
const SubLimits = z.object({ limits_override: Limits.nullable() })

const CreateMetric = z.object({ code: z.string().min(1), name: z.string().min(1), aggregation: Agg, unit: z.string().optional() })
const UpdateMetric = z.object({ name: z.string().min(1).optional(), aggregation: Agg.optional(), unit: z.string().optional() }).refine((d) => Object.keys(d).length > 0, { message: 'Provide a field' })
const CreatePlan = z.object({ code: z.string().min(1), name: z.string().min(1), currency: z.string().length(3), interval: z.enum(['monthly', 'yearly']).optional(), base_amount_cents: z.number().int().min(0).optional(), charges: z.array(ChargeSchema).optional(), limits: Limits.optional(), included_usage_cents: z.number().int().min(0).optional(), bill_base: BillBase.optional(), product_id: ProductId.optional() })
const UpdatePlan = z.object({ name: z.string().min(1).optional(), base_amount_cents: z.number().int().min(0).optional(), charges: z.array(ChargeSchema).optional(), limits: Limits.optional(), included_usage_cents: z.number().int().min(0).optional(), bill_base: BillBase.optional(), product_id: ProductId.nullable().optional() }).refine((d) => Object.keys(d).length > 0, { message: 'Provide a field' })
const CreateSub = z.object({
  customer_id: z.string().min(1), plan_id: z.string().min(1), collection: z.enum(['invoice', 'provider']).optional(),
  billing_anchor_day: z.number().int().min(1).max(31).optional(), start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).refine((d) => d.billing_anchor_day === undefined || d.start_date === undefined, { message: 'Give billing_anchor_day or start_date, not both' })
// The reason is checked by the store against its closed list (`bad_reason`), so the refusal names the reasons.
const ReleaseSub = z.object({ reason: z.string().optional() })
const CancelSub = z.object({ reason: z.string().optional(), at_period_end: z.boolean().optional() })
const ChangePlan = z.object({ plan_id: z.string().min(1), effective: z.literal('now').optional() })
const SettleRefund = z.object({ note: z.string().trim().min(1).max(1000) })
const AttachInvoice = z.object({ invoice_id: z.string().min(1), period_start: z.union([z.number().int(), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]) })
const ProviderState = z.object({
  provider: z.string().min(1),
  provider_ref: z.string().min(1),
  status: z.enum(['active', 'past_due', 'canceled']),
  plan_code: z.string().min(1),
  current_period_start: z.number().int(),
  current_period_end: z.number().int(),
  cancel_at_period_end: z.boolean(),
  ended_reason: z.string().optional(),
})
const RecordUsage = z.object({
  subscription_id: z.string().min(1),
  metric_code: z.string().min(1),
  quantity: z.number().nonnegative(),
  transaction_id: z.string().min(1),
  // Epoch ms or an ISO instant; the store reads it (`bad_occurred_at`).
  occurred_at: z.union([z.number(), z.string()]).optional(),
})
const CloseBody = z.object({
  subscription_id: z.string().min(1).optional(),
  force: z.boolean().optional(),
  as_of: z.number().int().optional(),
  due_date: z.string().optional(),
  // The old spelling (epoch ms, read as its UTC day); not together with due_date.
  due_at: z.number().int().optional(),
})

/**
 * The wire is snake_case (ADR-0003). Until 0.4.0 this service spoke camelCase, and callers that still do
 * (stripe-service, through an older client) are read the way they meant: the old names of every field a body
 * can carry are renamed on the way in. Answers are snake_case only. To be removed once no caller sends them.
 */
const OLD_NAMES: Record<string, string> = {
  baseAmountCents: 'base_amount_cents', customerId: 'customer_id', planId: 'plan_id', providerRef: 'provider_ref',
  planCode: 'plan_code', currentPeriodStart: 'current_period_start', currentPeriodEnd: 'current_period_end',
  cancelAtPeriodEnd: 'cancel_at_period_end', endedReason: 'ended_reason', subscriptionId: 'subscription_id',
  metricCode: 'metric_code', transactionId: 'transaction_id', asOf: 'as_of', dueAt: 'due_at',
  unitAmountCents: 'unit_amount_cents',
}
function renamed(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(renamed)
  if (!body || typeof body !== 'object') return body
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    const key = OLD_NAMES[k] ?? k
    if (key in out && key !== k) continue // the new name wins when both are sent
    out[key] = k === 'charges' ? renamed(v) : v
  }
  return out
}
const body = <T extends z.ZodTypeAny>(schema: T) => zValidator('json', z.preprocess(renamed, schema) as unknown as T)

/** `?limit` (1-500) and `?offset` of a list. Without either, a list answers as it always did. */
const Page = z.object({ limit: z.coerce.number().int().min(1).max(500).optional(), offset: z.coerce.number().int().min(0).optional() })
function pageQuery(c: { req: { query: (k: string) => string | undefined } }): PageInput {
  const parsed = Page.safeParse({ limit: c.req.query('limit'), offset: c.req.query('offset') })
  if (!parsed.success) throw new StoreError(400, 'bad_page', 'limit is 1 to 500 and offset a non-negative integer')
  return parsed.data
}
const isPaged = (p: PageInput): boolean => p.limit !== undefined || p.offset !== undefined
/** `rows` under `key`; a paged request also gets `next_offset` (null on the last page). */
function paged<T>(key: string, all: T[], p: PageInput): Record<string, unknown> {
  if (!isPaged(p)) return { [key]: all }
  const end = p.limit === undefined ? all.length : (p.offset ?? 0) + p.limit
  return { [key]: pageOfList(all, p), next_offset: end < all.length ? end : null }
}

function fail(err: unknown): never {
  if (err instanceof StoreError) throw err
  throw new StoreError(500, 'internal', (err as Error).message)
}

/**
 * billing-service routes. They are the API: app.ts mounts them under `/api`, and a gateway publishes that at
 * `/v1/billing` by replacing the prefix (workspace ADR 0003), so the service never encodes where it is published.
 *
 * Every request is:
 *   1. authenticated (`requireAuth`: a session, an API token exchanged at auth-service, an agent, a key, a service),
 *   2. bound to an org by `requireOrg`: `X-Org-Id` resolved through the PDP to the canonical id (the storage
 *      tenant), membership checked, a narrowed token held to its org, then
 *   3. allowed or refused by permission: org-service says which of this service's actions the caller may do
 *      there, and the route names the one it needs. No role is named here.
 *
 * Subscriptions resolve the customer against customers-service; period close raises invoices at invoice-service
 * and takes an optional Redis lock. Both are called with the REALM token of the request (never the raw
 * `Authorization` header: an API token must not travel past the first service). `*BaseUrl` + `kv` are injected.
 */
export function billingRouter(store: Store, orgBaseUrl: string, customersBaseUrl: string, invoiceBaseUrl: string, kv: Redis | null, org: OrgAccess, ready: Readiness = alwaysReady('billing-service')) {
  const app = new Hono()
  // Every route here reads or writes foldbase: until the projections are registered, 503 not_ready (never a 500).
  app.use('*', ready.gate())
  app.use('*', requireAuth)
  // Which org this request is for: `X-Org-Id` resolved through the PDP to the canonical id, membership checked, a
  // narrowed token held to its org — the middleware every service in the realm uses (@baseworks/org/hono). It also
  // lets a service token through as `org_role: 'service'`, naming the org by id: stripe-service reconciles a Stripe
  // subscription into this service that way. Billing has no sub-scopes, so the scope header is not read.
  app.use('*', requireOrg({ base_url: orgBaseUrl, scope: false }))

  // The price list (metrics, plans) and closing a period into invoices are the seller's own decisions, taken by a
  // person who administers the org: a service token is refused there (`service: false`). Subscribing, canceling and
  // metering are the day-to-day writes an integration makes for the seller, so a service token may. Reading is open
  // to everyone the permission lets in, viewers included.
  const read = permit(org, 'billing.read')
  const subscribe = permit(org, 'billing.subscribe')
  const meter = permit(org, 'billing.meter')
  const configure = permit(org, 'billing.configure', { service: false })
  const close = permit(org, 'billing.close', { service: false })
  // Attaching an invoice decides that a period is not invoiced again: the seller's own decision.
  const attach = permit(org, 'billing.invoice.attach', { service: false })
  // What is owed back to customers, and saying it was paid back: an administrator's.
  const refundRead = permit(org, 'billing.refund.read', { service: false })
  const manage = permit(org, 'billing.subscription.manage', { service: false })
  // The provider path: what a payment provider reports about a subscription it collects. Only a plane service
  // (stripe-service, from a verified Stripe webhook) may say "the customer paid" — a person or an org's integration
  // saying it would be a free subscription. No permission names it: it is a service's, or nobody's.
  // Which service, the store decides: only the one of the provider that collects the subscription (1.6.0).
  const providerOnly: MiddlewareHandler = async (c, next) =>
    (c.get('principal') as { kind?: string } | undefined)?.kind === 'service' && c.get('org_role') === 'service'
      ? next() : c.json({ error: 'forbidden', message: 'Only a payment provider service reports provider state' }, 403)

  // A service's own identity, nothing acting for anyone: an org key says `type: service` too, but is a `machine`.
  const serviceOnly: MiddlewareHandler = async (c, next) =>
    (c.get('principal') as { kind?: string } | undefined)?.kind === 'service' && c.get('org_role') === 'service'
      ? next() : c.json({ error: 'forbidden', message: 'Only the service of the payment provider that manages a subscription releases it' }, 403)

  const orgOf = (c: { get: (k: string) => unknown }) => c.get('org_id') as string
  const realmOf = (c: { get: (k: string) => unknown }) => c.get('realm_token') as string

  async function resolveCustomer(org_id: string, token: string, ref: string): Promise<{ id: string; name: string }> {
    const customers = createCustomersClient({ base_url: customersBaseUrl, token, org_id })
    try {
      const c = await customers.get(ref)
      return { id: c.id, name: c.name ?? '' }
    } catch (e) {
      if (e instanceof CustomersError && e.status === 404) throw new StoreError(404, 'customer_not_found', `Customer not found: ${ref}`)
      throw new StoreError(502, 'customers_unavailable', (e as Error).message)
    }
  }

  /** invoice-service as the caller, with the request's realm token. */
  const invoicesFor = (org_id: string, token: string) => createInvoiceClient({ base_url: invoiceBaseUrl, token, org_id })
  async function findInvoice(org_id: string, token: string, ref: string): Promise<FoundInvoice> {
    try {
      const i = await invoicesFor(org_id, token).get(ref)
      return { id: i.id, status: i.status, customer_id: i.customer_id, total_cents: i.total_cents, currency: i.currency }
    } catch (e) {
      if (e instanceof InvoiceError && e.status === 404) throw new StoreError(404, 'invoice_not_found', `Invoice not found: ${ref}`)
      throw new StoreError(502, 'invoice_unavailable', (e as Error).message)
    }
  }
  /** Raise and finalize one invoice, as the caller. */
  const invoicerFor = (org_id: string, token: string): Invoicer => invoiceRaiser(invoiceBaseUrl, token, org_id)
  /** Who a cancel or a resume is by: someone who may manage subscriptions, or not. Cannot ask is not "yes" and not "no". */
  const callerOf = async (c: Parameters<typeof may>[1]) => ({
    admin: await may(org, c, 'billing.subscription.manage').catch((e: unknown) => { throw new StoreError(502, 'authz_unavailable', (e as Error).message) }),
  })
  /** The close's lock, also taken by a cancel and an attach: no two of them decide one period's invoice at once. */
  async function locked<T>(org_id: string, run: (configured: boolean) => Promise<T>): Promise<T> {
    // No cache means no lock, in production too: the close still runs and its
    // report says `locked: false`. The marker keeps a re-run from invoicing twice;
    // what the lock adds is keeping two closes started at the same moment apart.
    const lock = await acquireLock(kv, `billing:close:lock:${org_id}`)
    if (lock.configured && !lock.acquired) throw new StoreError(409, 'close_in_progress', 'Another close is already running for this org')
    try { return await run(lock.configured) } finally { await lock.release() }
  }

  // metrics
  app.get('/metrics', read, async (c) => {
    const page = pageQuery(c)
    return c.json(paged('metrics', await store.listMetrics(orgOf(c), { include_archived: c.req.query('include_archived') === 'true', all: isPaged(page) }), page))
  })
  app.get('/metrics/:ref', read, async (c) => {
    const metric = await store.getMetric(orgOf(c), c.req.param('ref'))
    return metric ? c.json({ metric }) : c.json({ error: 'not_found', message: 'Metric not found' }, 404)
  })
  app.post('/metrics', configure, body(CreateMetric), async (c) => c.json({ metric: await store.createMetric(orgOf(c), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail) }, 201))
  app.patch('/metrics/:ref', configure, body(UpdateMetric), async (c) => c.json({ metric: await store.updateMetric(orgOf(c), c.req.param('ref'), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail) }))
  app.delete('/metrics/:ref', configure, async (c) => { await store.archiveMetric(orgOf(c), c.req.param('ref'), auditOf(c, { org_id: orgOf(c) })).catch(fail); return c.body(null, 204) })

  // plans
  app.get('/plans', read, async (c) => {
    const page = pageQuery(c)
    return c.json(paged('plans', await store.listPlans(orgOf(c), { include_archived: c.req.query('include_archived') === 'true', all: isPaged(page) }), page))
  })
  app.get('/plans/:ref', read, async (c) => {
    const plan = await store.getPlan(orgOf(c), c.req.param('ref'))
    return plan ? c.json({ plan }) : c.json({ error: 'not_found', message: 'Plan not found' }, 404)
  })
  app.post('/plans', configure, body(CreatePlan), async (c) => c.json({ plan: await store.createPlan(orgOf(c), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail) }, 201))
  app.patch('/plans/:ref', configure, body(UpdatePlan), async (c) => c.json({ plan: await store.updatePlan(orgOf(c), c.req.param('ref'), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail) }))
  app.delete('/plans/:ref', configure, async (c) => { await store.archivePlan(orgOf(c), c.req.param('ref'), auditOf(c, { org_id: orgOf(c) })).catch(fail); return c.body(null, 204) })

  // subscriptions
  app.get('/subscriptions', read, async (c) => {
    const status = c.req.query('status')
    // `customer` is any reference customers-service resolves — id, short id or
    // the caller's own external id — so an integration asks "what is my
    // customer on" with the id it already has.
    const customerRef = c.req.query('customer')
    const page = pageQuery(c)
    const customer_id = customerRef ? (await resolveCustomer(orgOf(c), realmOf(c), customerRef).catch(fail)).id : undefined
    return c.json(paged('subscriptions', await store.listSubscriptions(orgOf(c), { ...(status ? { status } : {}), ...(customer_id ? { customer_id } : {}), all: isPaged(page) }), page))
  })
  app.get('/subscriptions/:ref', read, async (c) => {
    const subscription = await store.getSubscription(orgOf(c), c.req.param('ref'))
    return subscription ? c.json({ subscription }) : c.json({ error: 'not_found', message: 'Subscription not found' }, 404)
  })
  app.post('/subscriptions', subscribe, body(CreateSub), async (c) => {
    const input = c.req.valid('json')
    const customer = await resolveCustomer(orgOf(c), realmOf(c), input.customer_id).catch(fail)
    const created = await store.createSubscription(orgOf(c), {
      customer_id: customer.id, customer_name: customer.name, plan_ref: input.plan_id, collection: input.collection,
      billing_anchor_day: input.billing_anchor_day, start_date: input.start_date,
    }, auditOf(c, { org_id: orgOf(c) }), invoicerFor(orgOf(c), realmOf(c))).catch(fail)
    // `{ subscription }`, and `warning` when a first advance fee could not be invoiced.
    return c.json(created, 201)
  })
  // A deal with one customer: limits that win over the plan's. The price list's permission, not the member's.
  app.patch('/subscriptions/:ref', configure, body(SubLimits), async (c) => {
    const subscription = await store.setSubscriptionLimits(orgOf(c), c.req.param('ref'), c.req.valid('json').limits_override, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ subscription })
  })
  app.post('/subscriptions/:ref/cancel', subscribe, body(CancelSub), async (c) => {
    const org_id = orgOf(c)
    const { reason, at_period_end } = c.req.valid('json')
    const raise = invoicerFor(org_id, realmOf(c))
    // An immediate cancel invoices first: invoice-service failing leaves the subscription as it was, to be retried.
    const invoicer: Invoicer = (o) => raise(o).catch((e: unknown) => {
      if (e instanceof StoreError) throw new StoreError(e.status, e.code, `Nothing was canceled: ${e.message}`, e.extra)
      throw new StoreError(502, 'invoice_failed', `The current period could not be invoiced, so nothing was canceled: ${(e as Error).message}`)
    })
    const caller = await callerOf(c)
    const subscription = await locked(org_id, () => store.cancelSubscription(org_id, c.req.param('ref'), { reason: reason ?? '', at_period_end }, caller, auditOf(c, { org_id }), invoicer).catch(fail))
    return c.json({ subscription })
  })
  // The provider's own service ends a subscription it manages but can no longer see (1.6.0). Not a cancel: no invoice,
  // no withdrawal, nothing owed back. Only a service, and only the one of the provider recorded on the subscription
  // (the store checks the name); a person, an admin, an API token, an agent or an org key is refused here.
  app.post('/subscriptions/:ref/release', serviceOnly, body(ReleaseSub), async (c) => {
    const org_id = orgOf(c)
    const p = c.get('principal') as { id: string; actor: string }
    const subscription = await locked(org_id, () => store.releaseByProvider(org_id, c.req.param('ref'), c.req.valid('json').reason ?? '',
      { name: p.id, actor: p.actor }, auditOf(c, { org_id })).catch(fail))
    return c.json({ subscription })
  })
  // Undo "cancel at period end".
  app.post('/subscriptions/:ref/resume', subscribe, async (c) => {
    const org_id = orgOf(c)
    const subscription = await store.resumeSubscription(org_id, c.req.param('ref'), await callerOf(c), auditOf(c, { org_id })).catch(fail)
    return c.json({ subscription })
  })

  // Fees owed back after a withdrawal. billing refunds nothing: somebody does, and says so here.
  app.get('/refunds', refundRead, async (c) => {
    const status = c.req.query('status')
    if (status !== undefined && status !== 'due' && status !== 'settled') return c.json({ error: 'bad_status', message: 'status is due or settled' }, 400)
    const page = pageQuery(c)
    const of = status ? { status: status as 'due' | 'settled' } : {}
    if (!isPaged(page)) return c.json({ refunds: await store.listRefunds(orgOf(c), of).catch(fail) })
    const limit = page.limit ?? 500, offset = page.offset ?? 0
    const rows = await store.listRefunds(orgOf(c), { ...of, page: { limit: limit + 1, offset } }).catch(fail)
    return c.json({ refunds: rows.slice(0, limit), next_offset: rows.length > limit ? offset + limit : null })
  })
  app.post('/refunds/:id/settle', manage, body(SettleRefund), async (c) => {
    const org_id = orgOf(c)
    const refund = await store.settleRefund(org_id, c.req.param('id'), c.req.valid('json').note, auditOf(c, { org_id })).catch(fail)
    return c.json({ refund })
  })

  app.post('/subscriptions/:ref/plan', subscribe, body(ChangePlan), async (c) => {
    const org_id = orgOf(c)
    const { plan_id, effective } = c.req.valid('json')
    const caller = effective ? await callerOf(c) : { admin: false }
    // The close's lock: a change must not land between a period's invoice and its roll.
    const subscription = await locked(org_id, () => store.changePlan(org_id, c.req.param('ref'), plan_id, { effective, caller }, auditOf(c, { org_id })).catch(fail))
    return c.json({ subscription })
  })
  app.put('/subscriptions/:ref/provider', providerOnly, body(ProviderState), async (c) => {
    const p = c.get('principal') as { id: string; actor: string }
    const r = await store.reconcileProvider(orgOf(c), c.req.param('ref'), c.req.valid('json'), { name: p.id, actor: p.actor }, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json(r)
  })

  // a subscription's invoices: those its closes raised, and ones issued elsewhere and attached
  app.get('/subscriptions/:ref/invoices', read, async (c) => {
    const page = pageQuery(c)
    const expand = c.req.query('expand')
    if (expand !== undefined && expand !== 'invoice') return c.json({ error: 'bad_expand', message: 'expand is invoice' }, 400)
    const all = await store.listSubscriptionInvoices(orgOf(c), c.req.param('ref')).catch(fail)
    const answer = paged('invoices', all, page) as { invoices: typeof all; next_offset?: number | null }
    if (!expand) return c.json(answer)
    // Number and payment status as invoice-service has them now; the rows come even when it cannot be asked.
    const invoices = invoicesFor(orgOf(c), realmOf(c))
    const expanded: typeof all = []
    for (let i = 0; i < answer.invoices.length; i += 10) {
      expanded.push(...await Promise.all(answer.invoices.slice(i, i + 10).map(async (row) => {
        try {
          const inv = await invoices.get(row.invoice_id)
          return { ...row, number: inv.number, number_text: inv.number_text, display_number: inv.display_number, payment_status: inv.payment_status }
        } catch {
          return { ...row, invoice_unavailable: true }
        }
      })))
    }
    return c.json({ ...answer, invoices: expanded })
  })
  app.post('/subscriptions/:ref/invoices', attach, body(AttachInvoice), async (c) => {
    const org_id = orgOf(c)
    const invoice = await locked(org_id, () => store.attachInvoice(org_id, c.req.param('ref'), c.req.valid('json'), auditOf(c, { org_id }),
      (ref) => findInvoice(org_id, realmOf(c), ref)).catch(fail))
    return c.json({ invoice }, 201)
  })

  // rating preview — what a subscription's period would bill (no invoice)
  app.get('/subscriptions/:ref/rating', read, async (c) => {
    const period = c.req.query('period')
    const rating = await store.rateSubscriptionPeriod(orgOf(c), c.req.param('ref'), period ? { period: Number(period) } : {}).catch(fail)
    return c.json({ rating })
  })

  // usage (metering)
  app.get('/usage', read, async (c) => {
    const subscription_id = c.req.query('subscription')
    if (!subscription_id) return c.json({ error: 'subscription_required', message: 'Missing ?subscription=<ref>' }, 400)
    const period = c.req.query('period')
    const page = pageQuery(c)
    const from = c.req.query('from'), to = c.req.query('to')
    const of = { subscription_id, ...(period ? { period: Number(period) } : {}), ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) }
    if (!isPaged(page)) return c.json({ usage: await store.listUsage(orgOf(c), of).catch(fail) })
    // One row more than asked only says there is another page.
    const limit = page.limit ?? 500, offset = page.offset ?? 0
    const rows = await store.listUsage(orgOf(c), { ...of, page: { limit: limit + 1, offset } }).catch(fail)
    return c.json({ usage: rows.slice(0, limit), next_offset: rows.length > limit ? offset + limit : null })
  })
  app.post('/usage', meter, body(RecordUsage), async (c) => {
    const usage = await store.recordUsage(orgOf(c), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ usage }, 201)
  })

  // period close — rate due subscription-periods → finalized invoices (idempotent, locked)
  app.post('/close', close, body(CloseBody), async (c) => {
    const org_id = orgOf(c)
    const invoicer = invoicerFor(org_id, realmOf(c))
    const report = await locked(org_id, async (configured) => {
      const { closed, skipped } = await store.closePeriods(org_id, c.req.valid('json'), auditOf(c, { org_id }), invoicer).catch(fail)
      return { locked: configured, closed, skipped }
    })
    return c.json({ report })
  })

  return app
}
