/**
 * 1.2.0, archiving meters and plans: archived is a state, not a delete. Hidden from lists (unless asked) and from new
 * plans and subscriptions, still readable, still rated and invoiced on the subscriptions that have them; a metric a live
 * plan still charges for cannot be archived (409 metric_in_use, naming the plans).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, invoicesRaised, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: ReturnType<typeof fakeOrgService>

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'owner' }, {}, { cus_1: { id: 'cus_1', name: 'Acme' }, cus_2: { id: 'cus_2', name: 'Globex' } })
})
afterEach(() => restoreOrg())

const json = async <T = Record<string, any>>(res: Response) => (await res.json()) as T
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'billing-service', role: 'admin' })
const events = async () => (await raw().readAll({ limit: 100_000 })).length
const metric = (code: string) => app.post('/api/metrics', { code, name: code, aggregation: 'sum' })
const plan = async (code: string, charges: unknown[] = [], extra: Record<string, unknown> = {}) =>
  json(await app.post('/api/plans', { code, name: code, currency: 'EUR', base_amount_cents: 1000, charges, ...extra }))

describe('archiving a metric', () => {
  it('hides it from the list, keeps it readable, and keeps the row (an archived flag, not a delete)', async () => {
    await metric('cpu'); await metric('ram')
    expect((await app.del('/api/metrics/cpu')).status).toBe(204)
    expect((await json(await app.get('/api/metrics'))).metrics.map((m: any) => m.code)).toEqual(['ram'])
    expect((await json(await app.get('/api/metrics?include_archived=true'))).metrics.map((m: any) => [m.code, m.archived]).sort()).toEqual([['cpu', true], ['ram', false]])
    expect((await json(await app.get('/api/metrics/cpu'))).metric).toMatchObject({ code: 'cpu', archived: true })
    expect((await raw().query('metrics', { where: { code: { eq: 'cpu' } } })).rows).toHaveLength(1)
  })

  it('is refused while a live plan still charges for it: 409 metric_in_use, naming the plans; nothing stored', async () => {
    await metric('cpu')
    await plan('small', [{ metric_code: 'cpu', unit_amount_cents: 2 }]); await plan('big', [{ metric_code: 'cpu', unit_price: { amount_cents: 1, per_units: 3 } }]); await plan('flat')
    const before = await events()
    const res = await app.del('/api/metrics/cpu')
    expect(res.status).toBe(409)
    const body = await json(res)
    expect(body).toMatchObject({ error: 'metric_in_use' })
    expect([...body['plans']].sort()).toEqual(['big', 'small'])
    expect(body['message']).toMatch(/small/)
    expect(await events()).toBe(before)
    // archive the plans (or move them off the metric) and it goes
    await app.del('/api/plans/small'); expect((await app.del('/api/metrics/cpu')).status).toBe(409)
    await app.del('/api/plans/big')
    expect((await app.del('/api/metrics/cpu')).status).toBe(204)
  })

  it('a plan changed to stop charging for it frees it', async () => {
    await metric('cpu'); await plan('pp', [{ metric_code: 'cpu', unit_amount_cents: 2 }])
    expect((await app.del('/api/metrics/cpu')).status).toBe(409)
    await app.patch('/api/plans/pp', { charges: [] })
    expect((await app.del('/api/metrics/cpu')).status).toBe(204)
  })

  it('is refused on a new plan, and its code stays taken; archiving twice is 409; it cannot be edited', async () => {
    await metric('cpu'); await app.del('/api/metrics/cpu')
    const before = await events()
    const onPlan = await app.post('/api/plans', { code: 'xx', name: 'xx', currency: 'EUR', charges: [{ metric_code: 'cpu', unit_amount_cents: 1 }] })
    expect(onPlan.status).toBe(409); expect((await json(onPlan)).error).toBe('metric_archived')
    await plan('yy'); expect((await app.patch('/api/plans/yy', { charges: [{ metric_code: 'cpu', unit_amount_cents: 1 }] })).status).toBe(409)
    const again = await metric('cpu'); expect(again.status).toBe(409); expect((await json(again)).error).toBe('code_taken')
    const twice = await app.del('/api/metrics/cpu'); expect(twice.status).toBe(409); expect((await json(twice)).error).toBe('already_archived')
    expect((await app.patch('/api/metrics/cpu', { name: 'x' })).status).toBe(409)
    expect(await events()).toBe(before + 1) // only plan y
  })

  it('an unknown metric is 404', async () => { expect((await app.del('/api/metrics/nope')).status).toBe(404) })
})

describe('archiving a plan', () => {
  it('hides it from the list, keeps it readable, refuses new subscriptions and a move onto it', async () => {
    await plan('old'); await plan('new')
    const s = (await json(await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: 'old' }))).subscription
    expect((await app.del('/api/plans/old')).status).toBe(204)
    expect((await json(await app.get('/api/plans'))).plans.map((p: any) => p.code)).toEqual(['new'])
    expect((await json(await app.get('/api/plans?include_archived=true'))).plans.map((p: any) => [p.code, p.archived]).sort()).toEqual([['new', false], ['old', true]])
    expect((await json(await app.get('/api/plans/old'))).plan).toMatchObject({ code: 'old', archived: true })
    const before = await events()
    const fresh = await app.post('/api/subscriptions', { customer_id: 'cus_2', plan_id: 'old' })
    expect(fresh.status).toBe(409); expect((await json(fresh)).error).toBe('plan_archived')
    await app.post('/api/subscriptions', { customer_id: 'cus_2', plan_id: 'new' })
    expect((await app.post(`/api/subscriptions/${(await json(await app.get('/api/subscriptions?customer=cus_2'))).subscriptions[0].id}/plan`, { plan_id: 'old' })).status).toBe(409)
    expect(await events()).toBe(before + 1) // only the subscription to `new`
    // the subscription it has is untouched, may stay, and may leave
    expect((await json(await app.get(`/api/subscriptions/${s.id}`))).subscription).toMatchObject({ plan_code: 'old', status: 'active' })
    expect((await app.post(`/api/subscriptions/${s.id}/plan`, { plan_id: 'old' })).status).toBe(200)
    expect((await app.post(`/api/subscriptions/${s.id}/plan`, { plan_id: 'new' })).status).toBe(200)
  })

  it('an archived plan cannot be edited, nor archived twice; its code stays taken', async () => {
    await plan('pp'); await app.del('/api/plans/pp')
    expect((await app.patch('/api/plans/pp', { name: 'x' })).status).toBe(409)
    expect((await json(await app.del('/api/plans/pp'))).error).toBe('already_archived')
    expect((await json(await app.post('/api/plans', { code: 'pp', name: 'pp', currency: 'EUR' }))).error).toBe('code_taken')
  })

  it('subscriptions on it are still rated, closed and invoiced, and still answer the plan\'s limits and charges', async () => {
    await metric('cpu')
    await plan('old', [{ metric_code: 'cpu', unit_amount_cents: 2 }], { limits: { seats: 3 } })
    const s = (await json(await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: 'old' }))).subscription
    await app.post('/api/usage', { subscription_id: s.id, metric_code: 'cpu', quantity: 50, transaction_id: 't1' })
    await app.del('/api/plans/old')
    // the metric can go now: no live plan charges for it; the archived plan's subscription keeps being rated at it
    expect((await app.del('/api/metrics/cpu')).status).toBe(204)
    const rating = (await json(await app.get(`/api/subscriptions/${s.id}/rating`))).rating
    expect(rating).toMatchObject({ plan_code: 'old', total_cents: 1100, lines: [{ metric_code: 'cpu', aggregation: 'sum', quantity: 50, amount_cents: 100 }] })
    expect((await json(await app.get(`/api/subscriptions/${s.id}`))).subscription.limits).toEqual({ seats: 3 })
    const closed = await app.post('/api/close', { subscription_id: s.id, as_of: s.current_period_end + 1 })
    expect(closed.status).toBe(200)
    expect((await json(closed)).report.closed[0]).toMatchObject({ total_cents: 1100, invoice_number: 1 })
    expect(invoicesRaised).toHaveLength(1)
    expect(invoicesRaised[0]).toMatchObject({ customer_id: 'cus_1' })
  })

  it('an unknown plan is 404', async () => { expect((await app.del('/api/plans/nope')).status).toBe(404) })
})

describe('events and old data', () => {
  it('MetricArchived and PlanArchived folded from an old stream mark the row, the same way', async () => {
    const append = (stream: string, version: number, type: string, payload: Record<string, unknown>, streamType: string) =>
      raw().append(stream, version, [{ type, streamId: stream, actor: 'test', payload }], { streamType })
    await append('m-old', 0, 'MetricCreated', { code: 'old_m', name: 'o', aggregation: 'sum', unit: '', shortId: 'shm', at: 1 }, 'metric')
    await append('m-old', 1, 'MetricArchived', {}, 'metric')
    await append('p-old', 0, 'PlanCreated', { code: 'old_p', name: 'o', currency: 'EUR', interval: 'monthly', baseAmountCents: 0, charges: '[]', shortId: 'shp', at: 1 }, 'plan')
    await append('p-old', 1, 'PlanArchived', {}, 'plan')
    expect((await json(await app.get('/api/metrics/old_m'))).metric.archived).toBe(true)
    expect((await json(await app.get('/api/plans/old_p'))).plan.archived).toBe(true)
    expect((await json(await app.get('/api/plans'))).plans).toEqual([])
  })

  it('the archive writes carry the writer\'s envelope', async () => {
    await metric('cpu'); await plan('pp'); await app.del('/api/plans/pp'); await app.del('/api/metrics/cpu')
    const all = (await raw().readAll({ limit: 100 })) as unknown as Array<{ type: string; actor?: string; metadata?: { audit?: Record<string, unknown> } }>
    for (const t of ['PlanArchived', 'MetricArchived']) {
      const e = all.find((x) => x.type === t)!
      expect(e.actor).toMatch(/^user:/)
      expect(e.metadata?.audit).toMatchObject({ kind: 'human', org_id: orgId, client: 'api' })
    }
  })
})
