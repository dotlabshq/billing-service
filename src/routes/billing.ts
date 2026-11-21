import { Hono, type MiddlewareHandler } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import type { Redis } from 'ioredis'
import { requireOrg } from '@baseworks/org/hono'
import { createCustomersClient, CustomersError } from '@baseworks/customers'
import { createInvoiceClient } from '@baseworks/invoice'
import { auditOf, requireAuth } from '../lib/auth.js'
import { acquireLock } from '../lib/lock.js'
import { permit, type OrgAccess } from '../lib/org.js'
import { StoreError, type Store, type Invoicer } from '../store.js'

const Agg = z.enum(['count', 'sum', 'max'])
const UnitPrice = z.object({ amount_cents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), per_units: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) })
// A price in whole cents per unit, or an exact price per N units: one of the two, never both (the store checks it again).
const ChargeSchema = z.object({ metric_code: z.string().min(1), unit_amount_cents: z.number().int().min(0).optional(), unit_price: UnitPrice.optional() })
  .refine((c) => (c.unit_amount_cents === undefined) !== (c.unit_price === undefined), { message: 'Give unit_amount_cents or unit_price, not both and not neither' })

/** Limits as data: free-form keys, non-negative integers, null = unlimited (the store checks the same, and stores nothing otherwise). */
const Limits = z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), z.number().int().min(0).nullable())
  .refine((l) => Object.keys(l).length <= 32, { message: 'At most 32 limits' })
const SubLimits = z.object({ limits_override: Limits.nullable() })

const CreateMetric = z.object({ code: z.string().min(1), name: z.string().min(1), aggregation: Agg, unit: z.string().optional() })
const UpdateMetric = z.object({ name: z.string().min(1).optional(), aggregation: Agg.optional(), unit: z.string().optional() }).refine((d) => Object.keys(d).length > 0, { message: 'Provide a field' })
const CreatePlan = z.object({ code: z.string().min(1), name: z.string().min(1), currency: z.string().length(3), interval: z.enum(['monthly']).optional(), base_amount_cents: z.number().int().min(0).optional(), charges: z.array(ChargeSchema).optional(), limits: Limits.optional() })
const UpdatePlan = z.object({ name: z.string().min(1).optional(), base_amount_cents: z.number().int().min(0).optional(), charges: z.array(ChargeSchema).optional(), limits: Limits.optional() }).refine((d) => Object.keys(d).length > 0, { message: 'Provide a field' })
const CreateSub = z.object({ customer_id: z.string().min(1), plan_id: z.string().min(1), collection: z.enum(['invoice', 'provider']).optional() })
const CancelSub = z.object({ reason: z.string().optional() })
const ChangePlan = z.object({ plan_id: z.string().min(1) })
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
})
const CloseBody = z.object({
  subscription_id: z.string().min(1).optional(),
  force: z.boolean().optional(),
  as_of: z.number().int().optional(),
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
export function billingRouter(store: Store, orgBaseUrl: string, customersBaseUrl: string, invoiceBaseUrl: string, kv: Redis | null, org: OrgAccess) {
  const app = new Hono()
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
  // The provider path: what a payment provider reports about a subscription it collects. Only a plane service
  // (stripe-service, from a verified Stripe webhook) may say "the customer paid" — a person or an org's integration
  // saying it would be a free subscription. No permission names it: it is a service's, or nobody's.
  const providerOnly: MiddlewareHandler = async (c, next) =>
    c.get('org_role') === 'service' ? next() : c.json({ error: 'forbidden', message: 'Only a payment provider service reports provider state' }, 403)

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

  // metrics
  app.get('/metrics', read, async (c) => c.json({ metrics: await store.listMetrics(orgOf(c), { include_archived: c.req.query('include_archived') === 'true' }) }))
  app.get('/metrics/:ref', read, async (c) => {
    const metric = await store.getMetric(orgOf(c), c.req.param('ref'))
    return metric ? c.json({ metric }) : c.json({ error: 'not_found', message: 'Metric not found' }, 404)
  })
  app.post('/metrics', configure, body(CreateMetric), async (c) => c.json({ metric: await store.createMetric(orgOf(c), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail) }, 201))
  app.patch('/metrics/:ref', configure, body(UpdateMetric), async (c) => c.json({ metric: await store.updateMetric(orgOf(c), c.req.param('ref'), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail) }))
  app.delete('/metrics/:ref', configure, async (c) => { await store.archiveMetric(orgOf(c), c.req.param('ref'), auditOf(c, { org_id: orgOf(c) })).catch(fail); return c.body(null, 204) })

  // plans
  app.get('/plans', read, async (c) => c.json({ plans: await store.listPlans(orgOf(c), { include_archived: c.req.query('include_archived') === 'true' }) }))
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
    const customer_id = customerRef ? (await resolveCustomer(orgOf(c), realmOf(c), customerRef).catch(fail)).id : undefined
    return c.json({ subscriptions: await store.listSubscriptions(orgOf(c), { ...(status ? { status } : {}), ...(customer_id ? { customer_id } : {}) }) })
  })
  app.get('/subscriptions/:ref', read, async (c) => {
    const subscription = await store.getSubscription(orgOf(c), c.req.param('ref'))
    return subscription ? c.json({ subscription }) : c.json({ error: 'not_found', message: 'Subscription not found' }, 404)
  })
  app.post('/subscriptions', subscribe, body(CreateSub), async (c) => {
    const input = c.req.valid('json')
    const customer = await resolveCustomer(orgOf(c), realmOf(c), input.customer_id).catch(fail)
    const subscription = await store.createSubscription(orgOf(c), { customer_id: customer.id, customer_name: customer.name, plan_ref: input.plan_id, ...(input.collection ? { collection: input.collection } : {}) }, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ subscription }, 201)
  })
  // A deal with one customer: limits that win over the plan's. The price list's permission, not the member's.
  app.patch('/subscriptions/:ref', configure, body(SubLimits), async (c) => {
    const subscription = await store.setSubscriptionLimits(orgOf(c), c.req.param('ref'), c.req.valid('json').limits_override, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ subscription })
  })
  app.post('/subscriptions/:ref/cancel', subscribe, body(CancelSub), async (c) => {
    const subscription = await store.cancelSubscription(orgOf(c), c.req.param('ref'), c.req.valid('json').reason ?? '', auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ subscription })
  })

  app.post('/subscriptions/:ref/plan', subscribe, body(ChangePlan), async (c) => {
    const subscription = await store.changePlan(orgOf(c), c.req.param('ref'), c.req.valid('json').plan_id, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ subscription })
  })
  app.put('/subscriptions/:ref/provider', providerOnly, body(ProviderState), async (c) => {
    const r = await store.reconcileProvider(orgOf(c), c.req.param('ref'), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json(r)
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
    const usage = await store.listUsage(orgOf(c), { subscription_id, ...(period ? { period: Number(period) } : {}) }).catch(fail)
    return c.json({ usage })
  })
  app.post('/usage', meter, body(RecordUsage), async (c) => {
    const usage = await store.recordUsage(orgOf(c), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ usage }, 201)
  })

  // period close — rate due subscription-periods → finalized invoices (idempotent, locked)
  app.post('/close', close, body(CloseBody), async (c) => {
    const org_id = orgOf(c)
    const invoices = createInvoiceClient({ base_url: invoiceBaseUrl, token: realmOf(c), org_id })
    const invoicer: Invoicer = async (o) => {
      const draft = await invoices.create({ customer_id: o.customer_id, currency: o.currency, lines: o.lines })
      const fin = await invoices.finalize(draft.id, o.due_at !== undefined ? { due_at: o.due_at } : {})
      return { id: fin.id, number: fin.number }
    }
    // No cache means no lock, in production too: the close still runs and its
    // report says `locked: false`. The marker keeps a re-run from invoicing twice;
    // what the lock adds is keeping two closes started at the same moment apart.
    const lock = await acquireLock(kv, `billing:close:lock:${org_id}`)
    if (lock.configured && !lock.acquired) return c.json({ error: 'close_in_progress', message: 'Another close is already running for this org' }, 409)
    try {
      const { closed, skipped } = await store.closePeriods(org_id, c.req.valid('json'), auditOf(c, { org_id }), invoicer).catch(fail)
      return c.json({ report: { locked: lock.configured, closed, skipped } })
    } finally {
      await lock.release()
    }
  })

  return app
}
