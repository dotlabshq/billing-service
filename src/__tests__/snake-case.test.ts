/**
 * billing-service 0.4.0: payload fields are snake_case (`customer_id`, not `customerId`), and so are the charges
 * inside a plan's `charges`. History is not rewritten, so the log holds both spellings; foldbase reads a snake_case
 * path from a camelCase payload when the snake_case key is absent, and the store, which parses `charges` itself,
 * reads both. For every event type: an old-shaped event appended raw and a new one written through the store fold
 * into the same row; the service carries on from old-shaped streams; the wire answers snake_case only and still reads
 * camelCase bodies.
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'
import { snake } from '../store.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: () => void

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'owner' }, {}, { cus_1: { id: 'cus_1', name: 'Acme GmbH' }, cus_2: { id: 'cus_2', name: 'Globex' } })
})
afterEach(() => restoreOrg())

const json = async <T = Record<string, any>>(res: Response) => (await res.json()) as T
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'billing-service', role: 'admin' })
let n = 0
const uid = (p: string) => `${p}-${++n}-${Math.random().toString(36).slice(2, 8)}`
const append = (stream: string, version: number, type: string, payload: Record<string, unknown>, streamType: string) =>
  raw().append(stream, version, [{ type, streamId: stream, actor: 'test', payload }], { streamType })
const row = async (table: string, id: string) => (await raw().query(table, { where: { id: { eq: id } } })).rows[0] as Record<string, any>
const view = ({ id: _i, short_id: _s, updated_at: _u, ...c }: Record<string, any>) => c

const OLD_CHARGES = JSON.stringify([{ metricCode: 'api_calls', unitAmountCents: 2 }])
const NEW_CHARGES = JSON.stringify([{ metric_code: 'api_calls', unit_amount_cents: 2 }])

describe('every event type folds the same in either spelling', () => {
  it('MetricCreated, MetricUpdated: short_id, and the rest', async () => {
    const a = uid('m'), b = uid('m')
    await append(a, 0, 'MetricCreated', { code: 'calls', name: 'Calls', aggregation: 'sum', unit: 'call', shortId: 'sh0001', at: 5 }, 'metric')
    await append(b, 0, 'MetricCreated', { code: 'calls', name: 'Calls', aggregation: 'sum', unit: 'call', short_id: 'sh0002', at: 5 }, 'metric')
    expect(view(await row('metrics', a))).toEqual(view(await row('metrics', b)))
    expect(await row('metrics', a)).toMatchObject({ short_id: 'sh0001', code: 'calls', created_at: 5 })
    expect(await row('metrics', b)).toMatchObject({ short_id: 'sh0002' })
    await append(a, 1, 'MetricUpdated', { name: 'Calls!', aggregation: 'max', unit: 'c', at: 6 }, 'metric')
    expect(await row('metrics', a)).toMatchObject({ name: 'Calls!', aggregation: 'max' })
    // through the API, an old-shaped metric reads as a snake_case one
    const { metric } = await json(await app.get(`/metrics/${a}`))
    expect(metric).toMatchObject({ id: a, short_id: 'sh0001', created_at: 5 })
    await append(a, 2, 'MetricArchived', {}, 'metric')
    // archived is a state, not a delete (1.2.0): readable, out of the list
    expect((await json(await app.get(`/metrics/${a}`))).metric).toMatchObject({ archived: true })
    expect((await json(await app.get('/metrics'))).metrics.map((m: any) => m.id)).not.toContain(a)
  })

  it('PlanCreated, PlanUpdated: base_amount_cents, short_id, and the charges inside', async () => {
    const a = uid('p'), b = uid('p')
    await append(a, 0, 'PlanCreated', { code: 'std', name: 'Standard', currency: 'EUR', interval: 'monthly', baseAmountCents: 5000, charges: OLD_CHARGES, shortId: 'sh0001', at: 5 }, 'plan')
    await append(b, 0, 'PlanCreated', { code: 'std', name: 'Standard', currency: 'EUR', interval: 'monthly', base_amount_cents: 5000, charges: NEW_CHARGES, short_id: 'sh0002', at: 5 }, 'plan')
    const { plan: pa } = await json(await app.get(`/plans/${a}`))
    const { plan: pb } = await json(await app.get(`/plans/${b}`))
    expect(view(pa)).toEqual(view(pb))
    expect(pa).toMatchObject({ short_id: 'sh0001', base_amount_cents: 5000, charges: [{ metric_code: 'api_calls', unit_amount_cents: 2 }] })
    await append(a, 1, 'PlanUpdated', { name: 'Std', baseAmountCents: 100, charges: OLD_CHARGES, at: 6 }, 'plan')
    expect((await json(await app.get(`/plans/${a}`))).plan).toMatchObject({ name: 'Std', base_amount_cents: 100, charges: [{ metric_code: 'api_calls', unit_amount_cents: 2 }] })
    // the service edits an old-shaped plan and writes the new shape
    expect((await app.patch(`/plans/${b}`, { name: 'Renamed' })).status).toBe(200)
    const last = (await raw().readStream(b) as unknown as Array<{ type: string; payload: Record<string, any> }>).at(-1)!
    expect(last.type).toBe('PlanUpdated')
    expect(Object.keys(last.payload).sort()).toEqual(['at', 'base_amount_cents', 'charges', 'name'])
    expect(JSON.parse(last.payload['charges'])).toEqual(JSON.parse(NEW_CHARGES))
    await append(a, 2, 'PlanArchived', {}, 'plan')
    expect((await json(await app.get(`/plans/${a}`))).plan).toMatchObject({ archived: true })
    expect((await json(await app.get('/plans'))).plans.map((p: any) => p.id)).not.toContain(a)
  })

  const OLD_SUB = (o: Record<string, unknown> = {}) => ({ customerId: 'cus_1', customerName: 'Acme GmbH', planId: 'plan-x', planCode: 'std', currency: 'EUR', currentPeriodStart: 100, currentPeriodEnd: 200, startedAt: 100, shortId: 'sh0001', status: 'active', collection: 'invoice', at: 100, ...o })
  const NEW_SUB = (o: Record<string, unknown> = {}) => ({ customer_id: 'cus_1', customer_name: 'Acme GmbH', plan_id: 'plan-x', plan_code: 'std', currency: 'EUR', current_period_start: 100, current_period_end: 200, started_at: 100, short_id: 'sh0002', status: 'active', collection: 'invoice', at: 100, ...o })
  const sub = async (id: string) => (await json<{ subscription: Record<string, any> }>(await app.get(`/subscriptions/${id}`))).subscription

  it('SubscriptionCreated: customer, plan, period, short_id', async () => {
    const a = uid('s'), b = uid('s')
    await append(a, 0, 'SubscriptionCreated', OLD_SUB(), 'subscription')
    await append(b, 0, 'SubscriptionCreated', NEW_SUB(), 'subscription')
    expect(view(await sub(a))).toEqual(view(await sub(b)))
    expect(await sub(a)).toMatchObject({ short_id: 'sh0001', customer_id: 'cus_1', customer_name: 'Acme GmbH', plan_id: 'plan-x', plan_code: 'std', current_period_start: 100, current_period_end: 200, started_at: 100, created_at: 100, status: 'active' })
  })

  it('SubscriptionPeriodRolled, SubscriptionCanceled, SubscriptionPlanChanged', async () => {
    const a = uid('s'), b = uid('s')
    await append(a, 0, 'SubscriptionCreated', OLD_SUB(), 'subscription')
    await append(b, 0, 'SubscriptionCreated', NEW_SUB(), 'subscription')
    await append(a, 1, 'SubscriptionPeriodRolled', { currentPeriodStart: 200, currentPeriodEnd: 300, at: 200 }, 'subscription')
    await append(b, 1, 'SubscriptionPeriodRolled', { current_period_start: 200, current_period_end: 300, at: 200 }, 'subscription')
    await append(a, 2, 'SubscriptionPlanChanged', { planId: 'plan-y', planCode: 'pro', currency: 'USD', at: 210 }, 'subscription')
    await append(b, 2, 'SubscriptionPlanChanged', { plan_id: 'plan-y', plan_code: 'pro', currency: 'USD', at: 210 }, 'subscription')
    expect(view(await sub(a))).toEqual(view(await sub(b)))
    expect(await sub(a)).toMatchObject({ current_period_start: 200, current_period_end: 300, plan_id: 'plan-y', plan_code: 'pro', currency: 'USD' })
    await append(a, 3, 'SubscriptionCanceled', { reason: 'bye', at: 220 }, 'subscription')
    expect(await sub(a)).toMatchObject({ status: 'canceled', ended_reason: 'bye' })
  })

  it('SubscriptionProviderLinked, SubscriptionStatusChanged, SubscriptionCancelAtPeriodEndSet', async () => {
    const a = uid('s'), b = uid('s')
    await append(a, 0, 'SubscriptionCreated', OLD_SUB({ status: 'incomplete', collection: 'provider' }), 'subscription')
    await append(b, 0, 'SubscriptionCreated', NEW_SUB({ status: 'incomplete', collection: 'provider' }), 'subscription')
    await append(a, 1, 'SubscriptionProviderLinked', { provider: 'stripe', providerRef: 'sub_1', at: 101 }, 'subscription')
    await append(b, 1, 'SubscriptionProviderLinked', { provider: 'stripe', provider_ref: 'sub_1', at: 101 }, 'subscription')
    await append(a, 2, 'SubscriptionStatusChanged', { status: 'past_due', at: 102 }, 'subscription')
    await append(b, 2, 'SubscriptionStatusChanged', { status: 'past_due', at: 102 }, 'subscription')
    await append(a, 3, 'SubscriptionCancelAtPeriodEndSet', { cancelAtPeriodEnd: true, at: 103 }, 'subscription')
    await append(b, 3, 'SubscriptionCancelAtPeriodEndSet', { cancel_at_period_end: true, at: 103 }, 'subscription')
    expect(view(await sub(a))).toEqual(view(await sub(b)))
    expect(await sub(a)).toMatchObject({ provider: 'stripe', provider_ref: 'sub_1', status: 'past_due', cancel_at_period_end: true })
  })

  it('UsageRecorded: subscription_id, metric_code, transaction_id, period', async () => {
    const a = uid('u'), b = uid('u')
    await append(a, 0, 'UsageRecorded', { subscriptionId: 'sub-1', metricCode: 'api_calls', quantity: 3, period: 100, transactionId: 'tx-1', at: 150 }, 'usage')
    await append(b, 0, 'UsageRecorded', { subscription_id: 'sub-1', metric_code: 'api_calls', quantity: 3, period: 100, transaction_id: 'tx-1', at: 150 }, 'usage')
    expect(view(await row('usage', a))).toEqual(view(await row('usage', b)))
    expect(await row('usage', a)).toMatchObject({ subscription_id: 'sub-1', metric_code: 'api_calls', quantity: 3, period: 100, transaction_id: 'tx-1', created_at: 150 })
  })

  it('PeriodClosed: subscription_id, invoice_id, total_cents', async () => {
    const a = uid('c'), b = uid('c')
    await append(a, 0, 'PeriodClosed', { subscriptionId: 'sub-1', period: 100, invoiceId: 'inv-1', totalCents: 5200, currency: 'EUR', at: 150 }, 'close')
    await append(b, 0, 'PeriodClosed', { subscription_id: 'sub-1', period: 100, invoice_id: 'inv-1', total_cents: 5200, currency: 'EUR', at: 150 }, 'close')
    expect(view(await row('closes', a))).toEqual(view(await row('closes', b)))
    expect(await row('closes', a)).toMatchObject({ subscription_id: 'sub-1', period: 100, invoice_id: 'inv-1', total_cents: 5200, currency: 'EUR', created_at: 150 })
  })
})

describe('the service carries on from old-shaped streams', () => {
  async function oldWorld() {
    const metric = uid('m'), plan = uid('p'), sub = uid('s')
    await append(metric, 0, 'MetricCreated', { code: 'api_calls', name: 'API calls', aggregation: 'sum', unit: 'call', shortId: 'shm01', at: 5 }, 'metric')
    await append(plan, 0, 'PlanCreated', { code: 'std', name: 'Standard', currency: 'EUR', interval: 'monthly', baseAmountCents: 5000, charges: OLD_CHARGES, shortId: 'shp01', at: 5 }, 'plan')
    const start = Date.now() - 40 * 86_400_000
    await append(sub, 0, 'SubscriptionCreated', { customerId: 'cus_1', customerName: 'Acme GmbH', planId: plan, planCode: 'std', currency: 'EUR', currentPeriodStart: start, currentPeriodEnd: start + 30 * 86_400_000, startedAt: start, shortId: 'shs01', at: start }, 'subscription')
    return { metric, plan, sub, start }
  }

  it('meters, rates and closes an old-shaped subscription on an old-shaped plan', async () => {
    const { sub, start } = await oldWorld()
    // the period ended ten days ago and was never closed: usage that happened in it is still filed there
    expect((await app.post('/usage', { subscription_id: sub, metric_code: 'api_calls', quantity: 100, transaction_id: 't1', occurred_at: start + 86_400_000 })).status).toBe(201)
    const { rating } = await json(await app.get(`/subscriptions/${sub}/rating`))
    expect(rating).toMatchObject({ subscription_id: sub, plan_code: 'std', base_amount_cents: 5000, total_cents: 5200, lines: [{ metric_code: 'api_calls', quantity: 100, unit_amount_cents: 2, amount_cents: 200 }] })
    const closed = await json(await app.post('/close', { subscription_id: sub }))
    expect(closed.report.closed).toHaveLength(1)
    expect(closed.report.closed[0]).toMatchObject({ subscription_id: sub, total_cents: 5200, invoice_number: 1, status: 'closed' })
    // the marker the close wrote is new-shaped, and the roll too
    const marker = (await raw().query('closes', {})).rows[0] as Record<string, any>
    expect(marker).toMatchObject({ subscription_id: sub, period: start, total_cents: 5200 })
    const events = await raw().readStream(sub) as unknown as Array<{ type: string; payload: Record<string, any> }>
    expect(Object.keys(events.at(-1)!.payload).sort()).toEqual(['at', 'current_period_end', 'current_period_start'])
  })

  it('a close finds the old-shaped marker an older release wrote, and invoices nothing twice', async () => {
    const { sub, start } = await oldWorld()
    const markerId = createHash('sha256').update(`close:${sub}:${start}`).digest('hex')
    await append(markerId, 0, 'PeriodClosed', { subscriptionId: sub, period: start, invoiceId: 'inv-old', totalCents: 5000, currency: 'EUR', at: start }, 'close')
    const closed = await json(await app.post('/close', { subscription_id: sub }))
    expect(closed.report.closed).toEqual([])
    expect(closed.report.skipped[0]).toMatchObject({ status: 'skipped', reason: 'already_closed', invoice_id: 'inv-old', total_cents: 5000 })
  })

  it('changes the plan and cancels an old-shaped subscription, writing new-shaped events', async () => {
    const { sub } = await oldWorld()
    await app.post('/plans', { code: 'pro', name: 'Pro', currency: 'EUR', base_amount_cents: 9000 })
    expect((await app.post(`/subscriptions/${sub}/plan`, { plan_id: 'pro' })).status).toBe(200)
    expect((await app.post(`/subscriptions/${sub}/cancel`, { reason: 'x' })).status).toBe(200)
    const events = await raw().readStream(sub) as unknown as Array<{ type: string; payload: Record<string, any> }>
    expect(Object.keys(events[1]!.payload).sort()).toEqual(['at', 'currency', 'plan_code', 'plan_id'])
  })

  it('an old-shaped customer is found by the one-live-subscription rule', async () => {
    await oldWorld()
    const plan = (await json(await app.post('/plans', { code: 'pro', name: 'Pro', currency: 'EUR' }))).plan.id
    const again = await app.post('/subscriptions', { customer_id: 'cus_1', plan_id: plan })
    expect(again.status).toBe(409)
    expect((await json(again)).error).toBe('already_subscribed')
  })

  it('snake(): camelCase keys become snake_case, snake_case keys stay, both present: the snake_case one', () => {
    expect(snake({ metricCode: 'a', unitAmountCents: 2 })).toEqual({ metric_code: 'a', unit_amount_cents: 2 })
    expect(snake({ metric_code: 'a' })).toEqual({ metric_code: 'a' })
    expect(snake({ unitAmountCents: 1, unit_amount_cents: 2 })).toEqual({ unit_amount_cents: 2 })
    expect(snake({})).toEqual({})
  })
})

describe('the wire is snake_case', () => {
  const keys = (v: unknown): string[] => Array.isArray(v) ? v.flatMap(keys) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...keys(x)]) : []

  async function populated() {
    await app.post('/api/metrics', { code: 'api_calls', name: 'API calls', aggregation: 'sum', unit: 'call' })
    const plan = (await json(await app.post('/api/plans', { code: 'std', name: 'Standard', currency: 'EUR', base_amount_cents: 5000, charges: [{ metric_code: 'api_calls', unit_amount_cents: 2 }] }))).plan
    const sub = (await json(await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: plan.id }))).subscription
    await app.post('/api/usage', { subscription_id: sub.id, metric_code: 'api_calls', quantity: 10, transaction_id: 't1' })
    return { plan, sub }
  }

  it('answers carry no camelCase name, at any depth', async () => {
    const { plan, sub } = await populated()
    const bodies = [
      await json(await app.get('/api/metrics')), await json(await app.get('/api/metrics/api_calls')),
      await json(await app.get('/api/plans')), await json(await app.get(`/api/plans/${plan.id}`)),
      await json(await app.get('/api/subscriptions')), await json(await app.get(`/api/subscriptions/${sub.id}`)),
      await json(await app.get(`/api/subscriptions/${sub.id}/rating`)), await json(await app.get(`/api/usage?subscription=${sub.id}`)),
      await json(await app.post('/api/close', { subscription_id: sub.id, force: true })),
    ]
    for (const b of bodies) expect(keys(b).filter((k) => /[A-Z]/.test(k))).toEqual([])
    expect(bodies[5]!['subscription']).toMatchObject({ short_id: expect.any(String), customer_id: 'cus_1', plan_code: 'std', current_period_end: expect.any(Number) })
    expect(bodies[8]!['report'].closed[0]).toMatchObject({ subscription_short_id: expect.any(String), total_cents: 5020, invoice_number: 1 })
  })

  it('a caller still on camelCase is read the way it meant, and answered in snake_case', async () => {
    await app.post('/api/metrics', { code: 'api_calls', name: 'API calls', aggregation: 'sum' })
    const plan = await app.post('/api/plans', { code: 'std', name: 'Standard', currency: 'EUR', baseAmountCents: 5000, charges: [{ metricCode: 'api_calls', unitAmountCents: 2 }] })
    expect(plan.status).toBe(201)
    const p = (await json(plan)).plan
    expect(p).toMatchObject({ base_amount_cents: 5000, charges: [{ metric_code: 'api_calls', unit_amount_cents: 2 }] })
    const made = await app.post('/api/subscriptions', { customerId: 'cus_1', planId: p.id })
    expect(made.status).toBe(201)
    const s = (await json(made)).subscription
    expect(s).toMatchObject({ customer_id: 'cus_1', plan_code: 'std' })
    expect((await app.post('/api/usage', { subscriptionId: s.id, metricCode: 'api_calls', quantity: 4, transactionId: 'tx' })).status).toBe(201)
    expect((await app.patch(`/api/plans/${p.id}`, { baseAmountCents: 100 })).status).toBe(200)
    expect((await json(await app.get(`/api/plans/${p.id}`))).plan.base_amount_cents).toBe(100)
    expect((await app.post(`/api/subscriptions/${s.id}/plan`, { planId: p.id })).status).toBe(200)
    const closed = await app.post('/api/close', { subscriptionId: s.id, asOf: s.current_period_end + 1, dueAt: s.current_period_end })
    expect((await json(closed)).report.closed).toHaveLength(1)
  })

  it('the provider path reads the old names too', async () => {
    const plan = (await json(await app.post('/api/plans', { code: 'std', name: 'Standard', currency: 'EUR', base_amount_cents: 5000 }))).plan
    const s = (await json(await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: plan.id, collection: 'provider' }))).subscription
    const svc = { token: (await import('./setup.js')).makeServiceToken('stripe-service') }
    const res = await app.put(`/api/subscriptions/${s.id}/provider`, { provider: 'stripe', providerRef: 'sub_1', status: 'active', planCode: 'std', currentPeriodStart: 1, currentPeriodEnd: 2, cancelAtPeriodEnd: false }, svc)
    expect(res.status).toBe(200)
    expect((await json(res)).subscription).toMatchObject({ provider_ref: 'sub_1', status: 'active', current_period_start: 1 })
  })

  it('the new name wins when both are sent', async () => {
    await app.post('/api/metrics', { code: 'api_calls', name: 'API calls', aggregation: 'sum' })
    const made = await app.post('/api/plans', { code: 'std', name: 'S', currency: 'EUR', base_amount_cents: 5, baseAmountCents: 9, charges: [{ metric_code: 'api_calls', metricCode: 'ghost', unit_amount_cents: 1, unitAmountCents: 7 }] })
    expect(made.status).toBe(201)
    expect((await json(made)).plan).toMatchObject({ base_amount_cents: 5, charges: [{ metric_code: 'api_calls', unit_amount_cents: 1 }] })
  })

  it('a body that is neither is a 400, and writes nothing', async () => {
    const before = (await raw().readAll({ limit: 100_000 })).length
    expect((await app.post('/api/metrics', { name: 'no code', aggregation: 'sum' })).status).toBe(400)
    expect((await app.post('/api/plans', { code: 'p', name: 'P', currency: 'EUR', base_amount_cents: 1.5 })).status).toBe(400)
    expect((await app.post('/api/usage', { subscription_id: 's', metric_code: 'm', quantity: -1, transaction_id: 't' })).status).toBe(400)
    expect((await raw().readAll({ limit: 100_000 })).length).toBe(before)
  })
})

// ── nothing in src still speaks the old names ────────────────────────────────
// Not read: the GraphQL schema of the client (camelCase is that contract's own) and compat.ts, where the old names are the point.

const here = dirname(fileURLToPath(import.meta.url))
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f)
    return statSync(p).isDirectory() ? (f === '__tests__' || f === 'node_modules' || f === 'dist' ? [] : walk(p)) : p.endsWith('.ts') ? [p] : []
  })

describe('the source is snake_case', () => {
  const OLDNAMES = new RegExp(
    String.raw`\.(userId|orgId|orgRole|scopeId|tokenType|requestId|realmToken)\b` +
    String.raw`|get\('(orgId|orgRole|scopeId|requestId|realmToken)'\)` +
    String.raw`|\.(customerId|customerName|shortId|planId|planCode|baseAmountCents|unitAmountCents|metricCode|subscriptionId|transactionId|providerRef|cancelAtPeriodEnd|endedReason|currentPeriodStart|currentPeriodEnd|startedAt|createdAt|updatedAt|totalCents|amountCents|invoiceId|invoiceNumber|subscriptionShortId|periodStart|periodEnd|dueAt|asOf)\b` +
    String.raw`|\b(userId|orgId)\b` +
    String.raw`|[Hh]eader\('[Aa]uthorization'\)|headers\.get\('[Aa]uthorization'\)`,
  )
  const files = [
    ...walk(resolve(here, '..')),
    ...walk(resolve(here, '../../clients/ts/src')).filter((f) => !f.endsWith('graphql.ts') && !f.endsWith('compat.ts')),
  ]
  it.each(files.map((f) => [f.slice(resolve(here, '../..').length + 1), f] as const))('%s', (_n, f) => {
    const hits = readFileSync(f, 'utf8').split('\n').map((l, i) => [i + 1, l] as const).filter(([, l]) => OLDNAMES.test(l) && !/deprecated/i.test(l))
    expect(hits).toEqual([])
  })
})
