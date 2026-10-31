import { Hono, type MiddlewareHandler } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import type { Redis } from 'ioredis'
import { requireOrg } from '@baseworks/org/hono'
import { createCustomersClient, CustomersError } from '@baseworks/customers'
import { createInvoiceClient } from '@baseworks/invoice'
import { requireAuth } from '../lib/auth.js'
import { acquireLock } from '../lib/lock.js'
import { StoreError, type Store, type Invoicer } from '../store.js'

const Agg = z.enum(['count', 'sum', 'max'])
const ChargeSchema = z.object({ metricCode: z.string().min(1), unitAmountCents: z.number().int().min(0) })

const CreateMetric = z.object({ code: z.string().min(1), name: z.string().min(1), aggregation: Agg, unit: z.string().optional() })
const UpdateMetric = z.object({ name: z.string().min(1).optional(), aggregation: Agg.optional(), unit: z.string().optional() }).refine((d) => Object.keys(d).length > 0, { message: 'Provide a field' })
const CreatePlan = z.object({ code: z.string().min(1), name: z.string().min(1), currency: z.string().length(3), interval: z.enum(['monthly']).optional(), baseAmountCents: z.number().int().min(0).optional(), charges: z.array(ChargeSchema).optional() })
const UpdatePlan = z.object({ name: z.string().min(1).optional(), baseAmountCents: z.number().int().min(0).optional(), charges: z.array(ChargeSchema).optional() }).refine((d) => Object.keys(d).length > 0, { message: 'Provide a field' })
const CreateSub = z.object({ customerId: z.string().min(1), planId: z.string().min(1), collection: z.enum(['invoice', 'provider']).optional() })
const CancelSub = z.object({ reason: z.string().optional() })
const ChangePlan = z.object({ planId: z.string().min(1) })
const ProviderState = z.object({
  provider: z.string().min(1),
  providerRef: z.string().min(1),
  status: z.enum(['active', 'past_due', 'canceled']),
  planCode: z.string().min(1),
  currentPeriodStart: z.number().int(),
  currentPeriodEnd: z.number().int(),
  cancelAtPeriodEnd: z.boolean(),
  endedReason: z.string().optional(),
})
const RecordUsage = z.object({
  subscriptionId: z.string().min(1),
  metricCode: z.string().min(1),
  quantity: z.number().nonnegative(),
  transactionId: z.string().min(1),
})
const CloseBody = z.object({
  subscriptionId: z.string().min(1).optional(),
  force: z.boolean().optional(),
  asOf: z.number().int().optional(),
  dueAt: z.number().int().optional(),
})

function fail(err: unknown): never {
  if (err instanceof StoreError) throw err
  throw new StoreError(500, 'internal', (err as Error).message)
}

/** Billing routes (metrics, plans, subscriptions, usage, close). Auth: identity JWT
 *  + X-Org-Id, org membership via org-service. Subscriptions resolve the customer
 *  against customers-service; period-close finalizes invoices via invoice-service
 *  and takes an optional Redis lock. `*BaseUrl` + `kv` are injected. */
/**
 * Routes live at the service ROOT. A gateway publishes the realm at
 * `/v1/billing/...` and strips that prefix (ADR-042 §4), so the service never
 * encodes where it happens to be mounted; app.ts also mounts them under `/v1`
 * for callers that predate the gateway.
 */
export function billingRouter(store: Store, orgBaseUrl: string, customersBaseUrl: string, invoiceBaseUrl: string, kv: Redis | null) {
  const app = new Hono()
  app.use('*', requireAuth)
  // Which org this request is for: `X-Org-Id` resolved through the PDP to the
  // canonical id, membership checked, a narrowed token held to its org — the
  // middleware every service in the realm uses (@baseworks/org/hono). It also
  // lets a service token through as `orgRole: 'service'`, naming the org by id:
  // stripe-service reconciles a Stripe subscription into this service that way.
  // Billing has no sub-scopes, so the scope header is not read.
  app.use('*', requireOrg({ baseUrl: orgBaseUrl, scope: false }))
  // Who may do what. The price list (metrics, plans) and closing a period into
  // invoices are the seller's own decisions, taken by a person who administers
  // the org — a service token is refused there. Subscribing, canceling and
  // metering are the day-to-day writes an integration makes for the seller, so
  // a member or a service token may. Reading is open to everyone the org
  // middleware let in, viewers included.
  const RANK: Record<string, number> = { viewer: 0, member: 1, admin: 2, owner: 3 }
  const gate = (min: 'member' | 'admin', service: boolean): MiddlewareHandler => async (c, next) => {
    const role = c.get('orgRole')
    if (role === 'service') {
      return service ? next() : c.json({ error: 'forbidden', message: 'This is an org admin\'s decision, not a service token\'s' }, 403)
    }
    if ((RANK[role] ?? -1) < RANK[min]!) return c.json({ error: 'forbidden', message: `This needs the ${min} role` }, 403)
    return next()
  }
  const adminOnly = gate('admin', false)
  const writer = gate('member', true)
  // The provider path: what a payment provider reports about a subscription it
  // collects. Only a plane service (stripe-service, from a verified Stripe
  // webhook) may say "the customer paid" — a person or an org's integration
  // saying it would be a free subscription.
  const providerOnly: MiddlewareHandler = async (c, next) =>
    c.get('orgRole') === 'service' ? next() : c.json({ error: 'forbidden', message: 'Only a payment provider service reports provider state' }, 403)

  const orgOf = (c: { get: (k: string) => unknown }) => c.get('orgId') as string
  const bearerOf = (c: { get: (k: string) => unknown }) => c.get('bearer') as string
  const actorOf = (c: { get: (k: string) => unknown }) => (c.get('auth') as { userId: string }).userId

  async function resolveCustomer(orgId: string, bearer: string, ref: string): Promise<{ id: string; name: string }> {
    const customers = createCustomersClient({ baseUrl: customersBaseUrl, token: bearer, orgId })
    try {
      const c = await customers.get(ref)
      return { id: c.id, name: c.name ?? '' }
    } catch (e) {
      if (e instanceof CustomersError && e.status === 404) throw new StoreError(404, 'customer_not_found', `Customer not found: ${ref}`)
      throw new StoreError(502, 'customers_unavailable', (e as Error).message)
    }
  }

  // metrics
  app.get('/metrics', async (c) => c.json({ metrics: await store.listMetrics(orgOf(c)) }))
  app.get('/metrics/:ref', async (c) => {
    const metric = await store.getMetric(orgOf(c), c.req.param('ref'))
    return metric ? c.json({ metric }) : c.json({ error: 'not_found', message: 'Metric not found' }, 404)
  })
  app.post('/metrics', adminOnly, zValidator('json', CreateMetric), async (c) => c.json({ metric: await store.createMetric(orgOf(c), c.req.valid('json'), actorOf(c)).catch(fail) }, 201))
  app.patch('/metrics/:ref', adminOnly, zValidator('json', UpdateMetric), async (c) => c.json({ metric: await store.updateMetric(orgOf(c), c.req.param('ref'), c.req.valid('json'), actorOf(c)).catch(fail) }))
  app.delete('/metrics/:ref', adminOnly, async (c) => { await store.archiveMetric(orgOf(c), c.req.param('ref'), actorOf(c)).catch(fail); return c.body(null, 204) })

  // plans
  app.get('/plans', async (c) => c.json({ plans: await store.listPlans(orgOf(c)) }))
  app.get('/plans/:ref', async (c) => {
    const plan = await store.getPlan(orgOf(c), c.req.param('ref'))
    return plan ? c.json({ plan }) : c.json({ error: 'not_found', message: 'Plan not found' }, 404)
  })
  app.post('/plans', adminOnly, zValidator('json', CreatePlan), async (c) => c.json({ plan: await store.createPlan(orgOf(c), c.req.valid('json'), actorOf(c)).catch(fail) }, 201))
  app.patch('/plans/:ref', adminOnly, zValidator('json', UpdatePlan), async (c) => c.json({ plan: await store.updatePlan(orgOf(c), c.req.param('ref'), c.req.valid('json'), actorOf(c)).catch(fail) }))
  app.delete('/plans/:ref', adminOnly, async (c) => { await store.archivePlan(orgOf(c), c.req.param('ref'), actorOf(c)).catch(fail); return c.body(null, 204) })

  // subscriptions
  app.get('/subscriptions', async (c) => {
    const status = c.req.query('status')
    // `customer` is any reference customers-service resolves — id, short id or
    // the caller's own external id — so an integration asks "what is my
    // customer on" with the id it already has.
    const customerRef = c.req.query('customer')
    const customerId = customerRef ? (await resolveCustomer(orgOf(c), bearerOf(c), customerRef).catch(fail)).id : undefined
    return c.json({ subscriptions: await store.listSubscriptions(orgOf(c), { ...(status ? { status } : {}), ...(customerId ? { customerId } : {}) }) })
  })
  app.get('/subscriptions/:ref', async (c) => {
    const subscription = await store.getSubscription(orgOf(c), c.req.param('ref'))
    return subscription ? c.json({ subscription }) : c.json({ error: 'not_found', message: 'Subscription not found' }, 404)
  })
  app.post('/subscriptions', writer, zValidator('json', CreateSub), async (c) => {
    const body = c.req.valid('json')
    const customer = await resolveCustomer(orgOf(c), bearerOf(c), body.customerId).catch(fail)
    const subscription = await store.createSubscription(orgOf(c), { customerId: customer.id, customerName: customer.name, planRef: body.planId, ...(body.collection ? { collection: body.collection } : {}) }, actorOf(c)).catch(fail)
    return c.json({ subscription }, 201)
  })
  app.post('/subscriptions/:ref/cancel', writer, zValidator('json', CancelSub), async (c) => {
    const subscription = await store.cancelSubscription(orgOf(c), c.req.param('ref'), c.req.valid('json').reason ?? '', actorOf(c)).catch(fail)
    return c.json({ subscription })
  })

  app.post('/subscriptions/:ref/plan', writer, zValidator('json', ChangePlan), async (c) => {
    const subscription = await store.changePlan(orgOf(c), c.req.param('ref'), c.req.valid('json').planId, actorOf(c)).catch(fail)
    return c.json({ subscription })
  })
  app.put('/subscriptions/:ref/provider', providerOnly, zValidator('json', ProviderState), async (c) => {
    const body = c.req.valid('json')
    const r = await store.reconcileProvider(orgOf(c), c.req.param('ref'), {
      provider: body.provider, providerRef: body.providerRef, status: body.status, planCode: body.planCode,
      currentPeriodStart: body.currentPeriodStart, currentPeriodEnd: body.currentPeriodEnd,
      cancelAtPeriodEnd: body.cancelAtPeriodEnd, ...(body.endedReason ? { endedReason: body.endedReason } : {}),
    }, actorOf(c)).catch(fail)
    return c.json(r)
  })

  // rating preview — what a subscription's period would bill (no invoice)
  app.get('/subscriptions/:ref/rating', async (c) => {
    const period = c.req.query('period')
    const rating = await store.rateSubscriptionPeriod(orgOf(c), c.req.param('ref'), period ? { period: Number(period) } : {}).catch(fail)
    return c.json({ rating })
  })

  // usage (metering)
  app.get('/usage', async (c) => {
    const subscriptionId = c.req.query('subscription')
    if (!subscriptionId) return c.json({ error: 'subscription_required', message: 'Missing ?subscription=<ref>' }, 400)
    const period = c.req.query('period')
    const usage = await store.listUsage(orgOf(c), { subscriptionId, ...(period ? { period: Number(period) } : {}) }).catch(fail)
    return c.json({ usage })
  })
  app.post('/usage', writer, zValidator('json', RecordUsage), async (c) => {
    const usage = await store.recordUsage(orgOf(c), c.req.valid('json'), actorOf(c)).catch(fail)
    return c.json({ usage }, 201)
  })

  // period close — rate due subscription-periods → finalized invoices (idempotent, locked)
  app.post('/close', adminOnly, zValidator('json', CloseBody), async (c) => {
    const orgId = orgOf(c); const bearer = bearerOf(c)
    const invoices = createInvoiceClient({ baseUrl: invoiceBaseUrl, token: bearer, orgId })
    const invoicer: Invoicer = async (o) => {
      const draft = await invoices.create({ customerId: o.customerId, currency: o.currency, lines: o.lines })
      const fin = await invoices.finalize(draft.id, o.dueAt !== undefined ? { dueAt: o.dueAt } : {})
      return { id: fin.id, number: fin.number }
    }
    // Fail closed in production: without a lock, two concurrent closes can each
    // pass the marker check and double-invoice. Require KV in prod.
    if (kv === null && process.env['NODE_ENV'] === 'production') {
      return c.json({ error: 'lock_required', message: 'Period close requires a configured lock (KV_CACHE_URL) in production' }, 503)
    }
    const lock = await acquireLock(kv, `billing:close:lock:${orgId}`)
    if (lock.configured && !lock.acquired) return c.json({ error: 'close_in_progress', message: 'Another close is already running for this org' }, 409)
    try {
      const { closed, skipped } = await store.closePeriods(orgId, c.req.valid('json'), actorOf(c), invoicer).catch(fail)
      return c.json({ report: { locked: lock.configured, closed, skipped } })
    } finally {
      await lock.release()
    }
  })

  return app
}
