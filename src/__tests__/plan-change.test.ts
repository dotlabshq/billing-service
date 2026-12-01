/**
 * billing-service 1.4.0: when a plan change takes effect. An upgrade at once; a downgrade when the period rolls, so the
 * period is rated, limited and invoiced on the old plan. The clock is set per test (`Date` only).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, invoiceService, invoicesRaised, makeServiceToken, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: ReturnType<typeof fakeOrgService>

const arrange = (role = 'owner') => fakeOrgService({ [orgId]: role }, {}, { cus_1: { id: 'cus_1', name: 'Acme' } })
function as(role: 'member' | 'owner') {
  const raised = [...invoicesRaised], book = [...invoiceService.book]
  restoreOrg(); restoreOrg = arrange(role)
  invoicesRaised.push(...raised); for (const [k, v] of book) invoiceService.book.set(k, v)
}

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  at('2027-01-01T12:00:00Z')
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = arrange()
  await app.post('/api/metrics', { code: 'compute', name: 'compute', aggregation: 'sum' })
  const charges = (cents: number) => [{ metric_code: 'compute', unit_amount_cents: cents }]
  await plan('big', { base_amount_cents: 5000, included_usage_cents: 1000, charges: charges(2), limits: { projects: 10 } })
  await plan('small', { base_amount_cents: 1000, charges: charges(5), limits: { projects: 1 } })
  await plan('mid', { base_amount_cents: 3000 })
})
afterEach(() => { restoreOrg(); vi.useRealTimers() })

function at(iso: string) { vi.setSystemTime(new Date(iso)) }
const ms = (iso: string) => Date.parse(iso)
const json = async <T = Record<string, any>>(res: Response) => (await res.json()) as T
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'billing-service', role: 'admin' })
const changes = async () => ((await raw().readAll({ limit: 1000 })) as unknown as Array<{ type: string }>).filter((e) => e.type === 'SubscriptionPlanChanged').length

async function plan(code: string, extra: Record<string, unknown> = {}) {
  expect((await app.post('/api/plans', { code, name: code, currency: 'EUR', ...extra })).status, code).toBe(201)
}
async function subscribe(plan_id: string, extra: Record<string, unknown> = {}) {
  const res = await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id, ...extra })
  expect(res.status).toBe(201)
  return (await json(res)).subscription
}
const getSub = async (id: string) => (await json(await app.get(`/api/subscriptions/${id}`))).subscription
const rate = async (id: string) => (await json(await app.get(`/api/subscriptions/${id}/rating`))).rating
const close = async (id: string, extra: Record<string, unknown> = {}) => (await json(await app.post('/api/close', { subscription_id: id, ...extra }))).report
const move = (id: string, plan_id: string, extra: Record<string, unknown> = {}, o?: { token?: string }) => app.post(`/api/subscriptions/${id}/plan`, { plan_id, ...extra }, o)
const moved = async (id: string, plan_id: string, extra: Record<string, unknown> = {}) => {
  const res = await move(id, plan_id, extra)
  const body = await json(res)
  expect(res.status, JSON.stringify(body)).toBe(200)
  return body.subscription
}
const use = (subscription_id: string, quantity: number, transaction_id: string) => app.post('/api/usage', { subscription_id, metric_code: 'compute', quantity, transaction_id })
const lines = (i: number) => (invoicesRaised[i]!.lines as Array<{ description: string; quantity: number; unit_price_cents: number }>).map((l) => [l.description, Math.round(l.quantity * l.unit_price_cents)])
const NONE = { pending_plan_id: null, pending_plan_code: null, pending_plan_at: null }

describe('a downgrade waits for the period to end', () => {
  it('made just before the close, it leaves that period rated, limited and invoiced on the old plan', async () => {
    const s = await subscribe('big')
    expect(s).toMatchObject(NONE)
    await use(s.id, 800, 'a')
    at('2027-02-01T11:59:59Z')
    const after = await moved(s.id, 'small')
    expect(after).toMatchObject({ plan_code: 'big', pending_plan_code: 'small', pending_plan_at: s.current_period_end, limits: { projects: 10 } })
    expect(after.pending_plan_id).toEqual(expect.any(String))
    expect(await rate(s.id)).toMatchObject({ plan_code: 'big', base_amount_cents: 5000, included_usage_cents: 1000, total_cents: 5600 })

    at('2027-02-01T13:00:00Z')
    await close(s.id)
    expect(lines(0)).toEqual([['big base fee', 5000], ['compute (800 sum) usage above the included @ 0.02 EUR per compute', 600]])
    expect(await getSub(s.id)).toMatchObject({ plan_code: 'small', limits: { projects: 1 }, current_period_start: s.current_period_end, ...NONE })

    await use(s.id, 10, 'b')
    at('2027-03-01T13:00:00Z')
    await close(s.id)
    expect(lines(1)).toEqual([['small base fee', 1000], ['compute (10 sum)', 50]])
  })

  it('asked after the period ended but before the close ran, it still leaves that period alone', async () => {
    const s = await subscribe('big')
    at('2027-02-03T00:00:00Z')
    expect(await moved(s.id, 'small')).toMatchObject({ plan_code: 'big', pending_plan_at: s.current_period_end })
    await close(s.id)
    expect(lines(0)).toEqual([['big base fee', 5000]])
    expect((await getSub(s.id)).plan_code).toBe('small')
  })

  it('is applied once, however often the close runs; a forced close before the end applies nothing', async () => {
    const s = await subscribe('big')
    await moved(s.id, 'small')
    await close(s.id, { force: true })
    await close(s.id, { force: true })
    expect(await getSub(s.id)).toMatchObject({ plan_code: 'big', pending_plan_code: 'small' })
    expect(await changes()).toBe(0)
    at('2027-02-01T13:00:00Z')
    await close(s.id)
    await close(s.id)
    await close(s.id)
    expect(await changes()).toBe(1)
    expect(invoicesRaised).toHaveLength(1)
    expect(await getSub(s.id)).toMatchObject({ plan_code: 'small', current_period_start: s.current_period_end })
  })

  it('on a plan billed in advance the close carries the old usage and the new plan\'s fee', async () => {
    await plan('pro', { base_amount_cents: 4000, bill_base: 'advance', charges: [{ metric_code: 'compute', unit_amount_cents: 2 }], product_id: 'prod_pro' })
    await plan('lite', { base_amount_cents: 900, bill_base: 'advance', product_id: 'prod_lite' })
    const s = await subscribe('pro')
    await use(s.id, 100, 'a')
    await moved(s.id, 'lite')
    expect(await rate(s.id)).toMatchObject({ advance_fee_cents: 900, total_cents: 1100 })
    at('2027-02-01T13:00:00Z')
    await close(s.id)
    expect(lines(1)).toEqual([['compute (100 sum)', 200], ['lite base fee in advance, 2027-02-01 to 2027-03-01', 900]])
    expect((invoicesRaised[1]!.lines[1] as { product_id: string }).product_id).toBe('prod_lite')
  })

  it('from advance to arrears no fee is invoiced ahead; the new period\'s is billed at its close', async () => {
    await plan('pro', { base_amount_cents: 4000, bill_base: 'advance' })
    const s = await subscribe('pro')
    await moved(s.id, 'small')
    at('2027-02-01T13:00:00Z')
    await close(s.id)
    expect(invoicesRaised).toHaveLength(1) // January's fee, at the start
    at('2027-03-01T13:00:00Z')
    await close(s.id)
    expect(lines(1)).toEqual([['small base fee', 1000]])
  })

  it('another currency counts as a downgrade; its advance fee comes on an invoice of its own at the roll, once', async () => {
    await plan('usd', { currency: 'USD', base_amount_cents: 9000, bill_base: 'advance' })
    const s = await subscribe('big')
    expect(await moved(s.id, 'usd')).toMatchObject({ plan_code: 'big', currency: 'EUR', pending_plan_code: 'usd' })
    expect(await rate(s.id)).toMatchObject({ advance_fee_cents: 0, total_cents: 5000 })
    at('2027-02-01T13:00:00Z')
    await close(s.id)
    await close(s.id)
    expect(invoicesRaised.map((i, n) => [i.currency, lines(n)])).toEqual([
      ['EUR', [['big base fee', 5000]]],
      ['USD', [['usd base fee in advance, 2027-02-01 to 2027-03-01', 9000]]],
    ])
    expect(await getSub(s.id)).toMatchObject({ plan_code: 'usd', currency: 'USD', ...NONE })
    at('2027-03-01T13:00:00Z')
    await close(s.id)
    expect(invoicesRaised).toHaveLength(3) // March's fee, and February's not again
  })

  it('keeps the anchor', async () => {
    const s = await subscribe('big', { billing_anchor_day: 15 })
    await moved(s.id, 'small')
    at('2027-01-15T01:00:00Z')
    await close(s.id)
    expect(await getSub(s.id)).toMatchObject({ plan_code: 'small', billing_anchor_day: 15, current_period_end: ms('2027-02-15T00:00:00Z') })
  })
})

describe('what applies at once', () => {
  it('a higher or equal base price', async () => {
    await plan('also', { base_amount_cents: 1000 })
    const s = await subscribe('small')
    expect(await moved(s.id, 'also')).toMatchObject({ plan_code: 'also', ...NONE })
    expect(await moved(s.id, 'big')).toMatchObject({ plan_code: 'big', ...NONE })
    expect(await rate(s.id)).toMatchObject({ base_amount_cents: 5000 })
  })

  it('an upgrade drops a waiting downgrade', async () => {
    await plan('top', { base_amount_cents: 8000 })
    const s = await subscribe('big')
    await moved(s.id, 'small')
    expect(await moved(s.id, 'top')).toMatchObject({ plan_code: 'top', ...NONE })
  })

  it('a downgrade an administrator asks for with effective: now; nobody else may', async () => {
    const s = await subscribe('big')
    as('member')
    const refused = await move(s.id, 'small', { effective: 'now' })
    expect(refused.status).toBe(403)
    expect(await json(refused)).toMatchObject({ permission: 'billing.subscription.manage' })
    expect((await move(s.id, 'small', { effective: 'now' }, { token: makeServiceToken('shop') })).status).toBe(403)
    expect(await getSub(s.id)).toMatchObject({ plan_code: 'big', ...NONE })
    expect((await move(s.id, 'small')).status).toBe(200) // waiting: a member's
    expect((await move(s.id, 'small', { effective: 'later' })).status).toBe(400)
    as('owner')
    expect(await moved(s.id, 'small', { effective: 'now' })).toMatchObject({ plan_code: 'small', ...NONE })
  })

  it('effective: now on an upgrade needs nothing more', async () => {
    const s = await subscribe('small')
    as('member')
    expect(await moved(s.id, 'big', { effective: 'now' })).toMatchObject({ plan_code: 'big' })
  })
})

describe('replacing, clearing and cancelling', () => {
  it('a new change replaces the waiting one; the current plan clears it', async () => {
    const s = await subscribe('big')
    await moved(s.id, 'small')
    expect(await moved(s.id, 'mid')).toMatchObject({ plan_code: 'big', pending_plan_code: 'mid' })
    expect(await moved(s.id, 'big')).toMatchObject({ plan_code: 'big', ...NONE })
    expect(await moved(s.id, 'big')).toMatchObject({ plan_code: 'big', ...NONE })
    at('2027-02-01T13:00:00Z')
    await close(s.id)
    expect((await getSub(s.id)).plan_code).toBe('big')
    expect(await changes()).toBe(0)
  })

  it('cancel at period end wins: the period is invoiced on the old plan and it ends there', async () => {
    await plan('lite', { base_amount_cents: 900, bill_base: 'advance' })
    const s = await subscribe('big')
    await moved(s.id, 'lite')
    await app.post(`/api/subscriptions/${s.id}/cancel`, { at_period_end: true })
    expect(await rate(s.id)).toMatchObject({ advance_fee_cents: 0, total_cents: 5000 })
    at('2027-02-01T13:00:00Z')
    await close(s.id)
    expect(invoicesRaised).toHaveLength(1)
    expect(await getSub(s.id)).toMatchObject({ status: 'canceled', plan_code: 'big', ...NONE })
    expect(await changes()).toBe(0)
  })

  it('undoing the cancel leaves the change waiting', async () => {
    const s = await subscribe('big')
    await moved(s.id, 'small')
    await app.post(`/api/subscriptions/${s.id}/cancel`, { at_period_end: true })
    await app.post(`/api/subscriptions/${s.id}/resume`, {})
    at('2027-02-01T13:00:00Z')
    await close(s.id)
    expect(await getSub(s.id)).toMatchObject({ status: 'active', plan_code: 'small' })
  })

  it('an immediate cancel charges the old plan for the current period; periods that ran out use the plan that took over', async () => {
    const s = await subscribe('big', { billing_anchor_day: 1 })
    await moved(s.id, 'small')
    at('2027-03-31T12:00:00Z') // January's part and February ran out unclosed; March is the whole of its days
    await app.post(`/api/subscriptions/${s.id}/cancel`, {})
    expect(invoicesRaised.map((_, n) => lines(n)[0])).toEqual([
      ['big base fee', 5000], // the anchor is the 1st and the start was too: a whole January
      ['small base fee', 1000],
      ['small base fee', 1000],
    ])
  })

  it('a canceled subscription takes no change', async () => {
    const s = await subscribe('big')
    await app.post(`/api/subscriptions/${s.id}/cancel`, {})
    expect((await json(await move(s.id, 'small'))).error).toBe('already_canceled')
  })
})

describe('events from before', () => {
  it('a plan change written without a pending plan folds with none waiting', async () => {
    const append = (version: number, type: string, payload: Record<string, unknown>) =>
      raw().append('s-old', version, [{ type, streamId: 's-old', actor: 'test', payload }], { streamType: 'subscription' })
    await append(0, 'SubscriptionCreated', { customer_id: 'cus_1', customer_name: 'Acme', plan_id: 'p', plan_code: 'p', currency: 'EUR', current_period_start: ms('2027-01-01T00:00:00Z'), current_period_end: ms('2027-02-01T00:00:00Z'), started_at: ms('2027-01-01T00:00:00Z'), short_id: 'shsold', status: 'active', collection: 'invoice', at: 1 })
    expect(await getSub('s-old')).toMatchObject(NONE)
    await append(1, 'SubscriptionPlanChanged', { plan_id: 'q', plan_code: 'q', currency: 'EUR', at: 2 })
    expect(await getSub('s-old')).toMatchObject({ plan_code: 'q', ...NONE })
  })
})
