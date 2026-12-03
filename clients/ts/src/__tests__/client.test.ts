/**
 * @baseworks/billing 0.4.0: the wire is snake_case. Options are `base_url` and `org_id` (`baseUrl`, `orgId`
 * still read, deprecated). A caller that still speaks camelCase (stripe-service) is sent as snake_case, and
 * reads the old names on what comes back, without the old names appearing in the data.
 */
import { describe, expect, it } from 'vitest'
import { BillingClient, createBillingClient } from '../client.js'

const seen: Array<{ method: string; url: string; org: string | null; auth: string | null; body: unknown }> = []
const METRIC = { id: 'm1', short_id: 'shm', code: 'api_calls', name: 'API', aggregation: 'sum', unit: null, created_at: 1, updated_at: 2 }
const PLAN = { id: 'p1', short_id: 'shp', code: 'std', name: 'Standard', currency: 'EUR', interval: 'monthly', base_amount_cents: 5000, charges: [{ metric_code: 'api_calls', unit_amount_cents: 2 }], limits: { projects: 3, seats: null }, created_at: 1, updated_at: 2 }
const SUB = {
  id: 's1', short_id: 'shs', customer_id: 'c1', customer_name: 'Acme', plan_id: 'p1', plan_code: 'std', currency: 'EUR', status: 'active', collection: 'provider',
  provider: 'stripe', provider_ref: 'sub_1', cancel_at_period_end: false, ended_reason: null, current_period_start: 10, current_period_end: 20, started_at: 10, limits: { projects: 3, seats: 10 }, limits_override: { seats: 10 }, created_at: 10, updated_at: 11,
}
const USAGE = { id: 'u1', subscription_id: 's1', metric_code: 'api_calls', quantity: 3, period: 10, transaction_id: 'tx', created_at: 12 }
const RATING = { subscription_id: 's1', plan_code: 'std', currency: 'EUR', period: 10, period_start: 10, period_end: 20, base_amount_cents: 5000, lines: [{ metric_code: 'api_calls', aggregation: 'sum', quantity: 3, unit_amount_cents: 2, amount_cents: 6 }], total_cents: 5006 }
const CLOSED = { subscription_id: 's1', subscription_short_id: 'shs', period: 10, invoice_id: 'inv', invoice_number: 4, total_cents: 5006, currency: 'EUR', status: 'closed' }
const REPORT = { locked: false, closed: [CLOSED], skipped: [] }

const f = (async (url: string, init?: RequestInit) => {
  const h = new Headers(init?.headers)
  seen.push({ method: init?.method ?? 'GET', url: String(url), org: h.get('x-org-id'), auth: h.get('authorization'), body: init?.body ? JSON.parse(String(init.body)) : undefined })
  const path = new URL(String(url)).pathname
  const ok = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status })
  if (path.endsWith('/metrics')) return init?.method === 'GET' ? ok({ metrics: [METRIC] }) : ok({ metric: METRIC }, 201)
  if (path.includes('/metrics/')) return ok({ metric: METRIC })
  if (path.endsWith('/plans')) return init?.method === 'GET' ? ok({ plans: [PLAN] }) : ok({ plan: PLAN }, 201)
  if (path.includes('/plans/')) return ok({ plan: PLAN })
  if (path.endsWith('/rating')) return ok({ rating: RATING })
  if (path.endsWith('/provider')) return ok({ subscription: SUB, changed: ['SubscriptionProviderLinked'] })
  if (path.endsWith('/subscriptions')) return init?.method === 'GET' ? ok({ subscriptions: [SUB] }) : ok({ subscription: SUB }, 201)
  if (path.includes('/subscriptions/')) return ok({ subscription: SUB })
  if (path.endsWith('/usage')) return init?.method === 'GET' ? ok({ usage: [USAGE] }) : ok({ usage: USAGE }, 201)
  if (path.endsWith('/close')) return ok({ report: REPORT })
  return ok({}, 404)
}) as unknown as typeof fetch

describe('options', () => {
  it.each([
    ['snake_case', { base_url: 'http://b.test/api/', org_id: 'org-1' }],
    ['deprecated camelCase', { baseUrl: 'http://b.test/api/', orgId: 'org-1' }],
  ])('%s: the base, the org header and the token are the same', async (_n, o) => {
    seen.length = 0
    await createBillingClient({ ...o, token: 't', fetch: f }).listPlans()
    expect(seen).toEqual([{ method: 'GET', url: 'http://b.test/api/plans', org: 'org-1', auth: 'Bearer t', body: undefined }])
  })
  it('withOrg moves to another org, whichever spelling the client was built with', async () => {
    for (const o of [{ base_url: 'http://b.test' }, { baseUrl: 'http://b.test' }]) {
      seen.length = 0
      await new BillingClient({ ...o, org_id: 'org-1', fetch: f }).withOrg('org-2').listPlans()
      expect(seen[0]!.org).toBe('org-2')
    }
  })
  it('needs a base', () => { expect(() => new BillingClient({})).toThrow(/base_url/) })
})

describe('what comes back', () => {
  const c = () => new BillingClient({ base_url: 'http://b.test', fetch: f })
  it('is the service\'s snake_case, and the old names read the same values', async () => {
    const sub = await c().getSubscription('s1')
    expect(sub.plan_code).toBe('std')
    expect([sub.planCode, sub.shortId, sub.customerId, sub.customerName, sub.planId, sub.providerRef, sub.cancelAtPeriodEnd, sub.endedReason, sub.currentPeriodStart, sub.currentPeriodEnd, sub.startedAt, sub.createdAt, sub.updatedAt])
      .toEqual(['std', 'shs', 'c1', 'Acme', 'p1', 'sub_1', false, null, 10, 20, 10, 10, 11])
    expect((await c().listSubscriptions())[0]!.planCode).toBe('std')
    const plan = await c().getPlan('p1')
    expect([plan.baseAmountCents, plan.shortId, plan.charges[0]!.metricCode, plan.charges[0]!.unitAmountCents]).toEqual([5000, 'shp', 'api_calls', 2])
    expect((await c().listPlans())[0]!.baseAmountCents).toBe(5000)
    expect((await c().createPlan({ code: 'std', name: 'S', currency: 'EUR' })).shortId).toBe('shp')
    expect((await c().getMetric('m1')).shortId).toBe('shm')
    expect((await c().listMetrics())[0]!.createdAt).toBe(1)
    const [u] = await c().listUsage({ subscription_id: 's1' })
    expect([u!.subscriptionId, u!.metricCode, u!.transactionId, u!.createdAt]).toEqual(['s1', 'api_calls', 'tx', 12])
    const r = await c().rateSubscription('s1')
    expect([r.totalCents, r.planCode, r.periodStart, r.baseAmountCents, r.lines[0]!.unitAmountCents, r.lines[0]!.amountCents, r.lines[0]!.metricCode]).toEqual([5006, 'std', 10, 5000, 2, 6, 'api_calls'])
    const rep = await c().closePeriods()
    expect([rep.closed[0]!.invoiceNumber, rep.closed[0]!.invoiceId, rep.closed[0]!.totalCents, rep.closed[0]!.subscriptionShortId]).toEqual([4, 'inv', 5006, 'shs'])
    const rec = await c().reconcileProviderSubscription('s1', { provider: 'stripe', status: 'active' })
    expect(rec.subscription.providerRef).toBe('sub_1')
  })
  it('the old names are not data: JSON and equality see the snake_case object only', async () => {
    const sub = await c().getSubscription('s1')
    expect(JSON.parse(JSON.stringify(sub))).toEqual(SUB)
    expect(sub).toEqual(SUB)
    expect(Object.keys(sub).some((k) => /[A-Z]/.test(k))).toBe(false)
    expect(await c().getPlan('p1')).toEqual(PLAN)
    expect(await c().closePeriods()).toEqual(REPORT)
  })
})

describe('what goes out', () => {
  const c = () => new BillingClient({ base_url: 'http://b.test', fetch: f })
  it('camelCase input is sent as snake_case', async () => {
    seen.length = 0
    await c().createPlan({ code: 'std', name: 'S', currency: 'EUR', baseAmountCents: 5000, charges: [{ metricCode: 'api_calls', unitAmountCents: 2 }] })
    await c().updatePlan('p1', { baseAmountCents: 1, charges: [{ metricCode: 'api_calls', unitAmountCents: 3 }] })
    await c().createSubscription({ customerId: 'c1', planId: 'p1', collection: 'provider' })
    await c().recordUsage({ subscriptionId: 's1', metricCode: 'api_calls', quantity: 3, transactionId: 'tx' })
    await c().reconcileProviderSubscription('s1', { provider: 'stripe', providerRef: 'sub_1', status: 'active', planCode: 'std', currentPeriodStart: 1, currentPeriodEnd: 2, cancelAtPeriodEnd: true, endedReason: 'x' })
    await c().closePeriods({ subscriptionId: 's1', force: true, asOf: 5, dueAt: 9 })
    await c().listUsage({ subscriptionId: 's1', period: 3 })
    expect(seen.map((s) => s.body)).toEqual([
      { code: 'std', name: 'S', currency: 'EUR', base_amount_cents: 5000, charges: [{ metric_code: 'api_calls', unit_amount_cents: 2 }] },
      { base_amount_cents: 1, charges: [{ metric_code: 'api_calls', unit_amount_cents: 3 }] },
      { customer_id: 'c1', plan_id: 'p1', collection: 'provider' },
      { subscription_id: 's1', metric_code: 'api_calls', quantity: 3, transaction_id: 'tx' },
      { provider: 'stripe', provider_ref: 'sub_1', status: 'active', plan_code: 'std', current_period_start: 1, current_period_end: 2, cancel_at_period_end: true, ended_reason: 'x' },
      { subscription_id: 's1', force: true, as_of: 5, due_at: 9 },
      undefined,
    ])
    expect(seen.at(-1)!.url).toBe('http://b.test/usage?subscription=s1&period=3')
  })
  it('snake_case input is sent as it is, and the new name wins when both are given', async () => {
    seen.length = 0
    await c().createSubscription({ customer_id: 'c1', customerId: 'old', plan_id: 'p1' })
    await c().createPlan({ code: 'x', name: 'X', currency: 'EUR', base_amount_cents: 7, baseAmountCents: 8, charges: [{ metric_code: 'a', metricCode: 'b', unit_amount_cents: 1 }] })
    await c().changeSubscriptionPlan('s1', 'pro')
    expect(seen.map((s) => s.body)).toEqual([
      { customer_id: 'c1', plan_id: 'p1' },
      { code: 'x', name: 'X', currency: 'EUR', base_amount_cents: 7, charges: [{ metric_code: 'a', unit_amount_cents: 1 }] },
      { plan_id: 'pro' },
    ])
  })
  it('listUsage needs a subscription', async () => {
    await expect(c().listUsage({})).rejects.toThrow(/subscription_id/)
  })
})

describe('archiving and exact prices', () => {
  const c = () => new BillingClient({ base_url: 'http://b.test', fetch: f })
  it('archiveMetric and archivePlan are the delete calls; lists ask for archived ones only when told', async () => {
    seen.length = 0
    await c().archiveMetric('cpu'); await c().archivePlan('pro')
    await c().listMetrics(); await c().listMetrics({ include_archived: true }); await c().listPlans(); await c().listPlans({ include_archived: true })
    expect(seen.map((x) => `${x.method} ${new URL(x.url).pathname}${new URL(x.url).search}`)).toEqual([
      'DELETE /metrics/cpu', 'DELETE /plans/pro', 'GET /metrics', 'GET /metrics?include_archived=true', 'GET /plans', 'GET /plans?include_archived=true',
    ])
  })
  it('a charge is sent as given: whole cents or unit_price; camelCase whole cents still renamed', async () => {
    seen.length = 0
    await c().createPlan({ code: 'x', name: 'X', currency: 'USD', charges: [{ metric_code: 'a', unit_price: { amount_cents: 100, per_units: 21900 } }, { metric_code: 'b', unit_amount_cents: 2 }, { metricCode: 'c', unitAmountCents: 3 }] })
    expect(seen[0]!.body).toEqual({ code: 'x', name: 'X', currency: 'USD', charges: [
      { metric_code: 'a', unit_price: { amount_cents: 100, per_units: 21900 } }, { metric_code: 'b', unit_amount_cents: 2 }, { metric_code: 'c', unit_amount_cents: 3 },
    ] })
  })
})

describe('limits', () => {
  const c = () => new BillingClient({ base_url: 'http://b.test', fetch: f })
  it('come back on plans and subscriptions, and are set through the plan and the subscription', async () => {
    expect((await c().getPlan('p1')).limits).toEqual({ projects: 3, seats: null })
    const s = await c().getSubscription('s1')
    expect([s.limits, s.limits_override]).toEqual([{ projects: 3, seats: 10 }, { seats: 10 }])
    seen.length = 0
    await c().createPlan({ code: 'x', name: 'X', currency: 'EUR', limits: { a: 1, b: null } })
    await c().updatePlan('p1', { limits: { a: 2 } })
    await c().setPlanLimits('p1', {})
    await c().setSubscriptionLimits('s1', { seats: 5 })
    await c().setSubscriptionLimits('s1', null)
    expect(seen.map((x) => [x.method, new URL(x.url).pathname, x.body])).toEqual([
      ['POST', '/plans', { code: 'x', name: 'X', currency: 'EUR', limits: { a: 1, b: null } }],
      ['PATCH', '/plans/p1', { limits: { a: 2 } }],
      ['PATCH', '/plans/p1', { limits: {} }],
      ['PATCH', '/subscriptions/s1', { limits_override: { seats: 5 } }],
      ['PATCH', '/subscriptions/s1', { limits_override: null }],
    ])
  })
})

describe('the source is snake_case', () => {
  it('compat.ts is the only place the old names live', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const { resolve, join, dirname } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const src = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const OLD = /\.(customerId|customerName|shortId|planId|planCode|baseAmountCents|unitAmountCents|metricCode|subscriptionId|transactionId|providerRef|cancelAtPeriodEnd|endedReason|currentPeriodStart|currentPeriodEnd|startedAt|createdAt|updatedAt|totalCents|amountCents|invoiceId|invoiceNumber|subscriptionShortId|periodStart|periodEnd|dueAt|asOf|userId|orgId|baseUrl)\b/
    for (const f of readdirSync(src).filter((x) => x.endsWith('.ts') && !['compat.ts', 'graphql.ts'].includes(x))) {
      const hits = readFileSync(join(src, f), 'utf8').split('\n').map((l, i) => [i + 1, l] as const).filter(([, l]) => OLD.test(l) && !/deprecated|Deprecated/i.test(l))
      expect(hits, f).toEqual([])
    }
  })
})

describe('1.5.0', () => {
  it('recordUsage sends occurred_at; listUsage sends from / to', async () => {
    const seen: Array<{ url: string; body: unknown }> = []
    const client = createBillingClient({ base_url: 'http://x.test', org_id: 'o', fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null })
      return new Response(JSON.stringify(init?.method === 'POST' ? { usage: {} } : { usage: [] }), { headers: { 'content-type': 'application/json' } })
    }) as typeof fetch })
    await client.recordUsage({ subscription_id: 's', metric_code: 'm', quantity: 1, transaction_id: 't', occurred_at: '2027-01-01T00:00:00Z' })
    await client.listUsage({ subscription_id: 's', from: '2027-01-01', to: 5 })
    expect(seen[0]!.body).toMatchObject({ occurred_at: '2027-01-01T00:00:00Z' })
    expect(seen[1]!.url).toBe('http://x.test/usage?subscription=s&from=2027-01-01&to=5')
  })
})
