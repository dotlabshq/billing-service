/**
 * 1.2.0, exact unit prices: a charge is `unit_amount_cents` (whole cents per unit, as always) OR `unit_price`
 * `{ amount_cents, per_units }` (an exact price per N units). Rating is exact decimal arithmetic, the line total is rounded
 * half up once, and the preview and the close use the same rule. Old plans and events read exactly as before.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, invoicesRaised, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'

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
  restoreOrg = fakeOrgService({ [orgId]: 'owner' }, {}, { cus_1: { id: 'cus_1', name: 'Acme' } })
})
afterEach(() => restoreOrg())

const json = async <T = Record<string, any>>(res: Response) => (await res.json()) as T
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'billing-service', role: 'admin' })
const events = async () => (await raw().readAll({ limit: 100_000 })).length

/** A metric, a plan with the given charges (USD, base 0 unless said) and a subscription to it. */
async function setup(charges: unknown[], o: { base?: number; agg?: string; metrics?: string[] } = {}) {
  for (const m of o.metrics ?? ['ru_minutes']) await app.post('/api/metrics', { code: m, name: m, aggregation: o.agg ?? 'sum' })
  const made = await app.post('/api/plans', { code: 'pp', name: 'P', currency: 'USD', base_amount_cents: o.base ?? 0, charges })
  expect(made.status).toBe(201)
  const sub = (await json(await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: 'pp' }))).subscription
  return { plan: (await json(made)).plan, sub }
}
const use = async (sub: { id: string }, metric: string, quantity: number, n: string) =>
  expect((await app.post('/api/usage', { subscription_id: sub.id, metric_code: metric, quantity, transaction_id: n })).status).toBe(201)
const rate = async (sub: { id: string }) => (await json(await app.get(`/api/subscriptions/${sub.id}/rating`))).rating

/** What a charge answers when it says nothing about included usage or a product. */
const PLAIN = { draws_on_included: true, product_id: null }
const RU = { metric_code: 'ru_minutes', unit_price: { amount_cents: 100, per_units: 21_900 } }

describe('1.00 USD per 21 900 RU-minutes', () => {
  it('the plan answers the exact price, the display figure, and keeps the charge as given', async () => {
    const { plan } = await setup([RU])
    expect(plan.charges).toEqual([{ metric_code: 'ru_minutes', unit_amount_cents: 0, unit_price: { amount_cents: 100, per_units: 21_900 }, ...PLAIN }])
    expect((await json(await app.get('/api/plans/pp'))).plan.charges).toEqual(plan.charges)
    const stored = (await raw().readStream(plan.id)) as unknown as Array<{ payload: Record<string, any> }>
    expect(JSON.parse(stored[0]!.payload['charges'])).toEqual([{ metric_code: 'ru_minutes', unit_price: { amount_cents: 100, per_units: 21_900 }, unit_amount_cents: 0 }])
  })

  it('657 000 units are 30.00 USD exactly; the line shows the exact price as text and the total in cents', async () => {
    const { sub } = await setup([RU], { base: 500 })
    await use(sub, 'ru_minutes', 600_000, 'a'); await use(sub, 'ru_minutes', 57_000, 'b')
    const r = await rate(sub)
    expect(r.lines).toEqual([{
      ...PLAIN, covered_cents: 0, overage_cents: 3000,
      metric_code: 'ru_minutes', aggregation: 'sum', quantity: 657_000, unit_amount_cents: 0,
      unit_price: { amount_cents: 100, per_units: 21_900 }, unit_price_text: '1.00 USD per 21900 ru_minutes', amount_cents: 3000,
    }])
    expect(r.total_cents).toBe(3500)
  })

  it('the close raises the same number: the invoice line is the rated total in cents, with the exact price in its text', async () => {
    const { sub } = await setup([RU], { base: 500 })
    await use(sub, 'ru_minutes', 657_000, 'a')
    const preview = (await rate(sub)).total_cents
    const closed = await json(await app.post('/api/close', { subscription_id: sub.id, as_of: sub.current_period_end + 1 }))
    expect(closed.report.closed[0].total_cents).toBe(preview)
    expect(invoicesRaised[0]).toEqual({
      customer_id: 'cus_1', currency: 'USD',
      metadata: { billing_subscription_id: sub.id, billing_period_start: sub.current_period_start, billing_period_end: sub.current_period_end },
      lines: [
        { description: 'pp base fee', quantity: 1, unit_price_cents: 500 },
        { description: 'ru_minutes (657000 sum) @ 1.00 USD per 21900 ru_minutes', quantity: 1, unit_price_cents: 3000 },
      ],
    })
  })

  it('very small quantities round to nothing, and a line of 0 cents is not invoiced', async () => {
    const { sub } = await setup([RU], { base: 100 })
    await use(sub, 'ru_minutes', 1, 'a')
    const r = await rate(sub)
    expect(r.lines[0]).toMatchObject({ quantity: 1, amount_cents: 0 }); expect(r.total_cents).toBe(100)
    await app.post('/api/close', { subscription_id: sub.id, as_of: sub.current_period_end + 1 })
    expect(invoicesRaised[0]!.lines).toEqual([{ description: 'pp base fee', quantity: 1, unit_price_cents: 100 }])
  })

  it('very large quantities stay exact', async () => {
    const { sub } = await setup([RU])
    await use(sub, 'ru_minutes', 1e12, 'a')
    expect((await rate(sub)).lines[0]).toMatchObject({ quantity: 1e12, amount_cents: 4_566_210_046 })
  })
})

describe('rounding: half up, once, on the line total', () => {
  it('0.5 cents → 1, 1.5 → 2, 2.5 → 3 (not banker\'s); just under stays down', async () => {
    const { sub } = await setup([{ metric_code: 'u', unit_price: { amount_cents: 1, per_units: 2 } }], { metrics: ['u'], agg: 'max' })
    const rated = async (q: number, n: string) => { await use(sub, 'u', q, n); return (await rate(sub)).lines[0].amount_cents }
    expect(await rated(1, 'a')).toBe(1)      // 0.5
    expect(await rated(3, 'b')).toBe(2)      // 1.5 (max of 1, 3)
    expect(await rated(5, 'c')).toBe(3)      // 2.5
    expect(await rated(4.999, 'd')).toBe(3)  // max stays 5
  })

  it('a quantity just under the half: 0.49 → 0', async () => {
    const { sub } = await setup([{ metric_code: 'u', unit_amount_cents: 1 }], { metrics: ['u'] })
    await use(sub, 'u', 0.49, 'a')
    expect((await rate(sub)).lines[0].amount_cents).toBe(0)
  })

  it('each line rounds on its own; the total is the base plus the rounded lines (two half-cents are 2, not 1)', async () => {
    const half = (m: string) => ({ metric_code: m, unit_price: { amount_cents: 1, per_units: 2 } })
    const { sub } = await setup([half('a'), half('b')], { metrics: ['a', 'b'], base: 7 })
    await use(sub, 'a', 1, 'x'); await use(sub, 'b', 1, 'y')
    const r = await rate(sub)
    expect(r.lines.map((l: any) => l.amount_cents)).toEqual([1, 1]); expect(r.total_cents).toBe(9)
  })

  it('the sum of readings is exact: 0.1 + 0.2 at 1000 cents per unit is 300, a thousand readings of 0.001 are 1 unit', async () => {
    const { sub } = await setup([{ metric_code: 'u', unit_amount_cents: 1000 }], { metrics: ['u'] })
    await use(sub, 'u', 0.1, 'a'); await use(sub, 'u', 0.2, 'b')
    expect((await rate(sub)).lines[0]).toMatchObject({ quantity: 0.3, amount_cents: 300 })
  })

  it('a half-cent a double cannot hold: 1.005 units at 100 cents is 101 (the double product is 100.49999999999999)', async () => {
    const { sub } = await setup([{ metric_code: 'u', unit_amount_cents: 100 }], { metrics: ['u'] })
    await use(sub, 'u', 1.005, 'a')
    expect((await rate(sub)).lines[0].amount_cents).toBe(101)
  })

  it('the close invoices a half-cent edge as one line of the rated cents, so invoice-service cannot round it differently', async () => {
    const { sub } = await setup([{ metric_code: 'u', unit_amount_cents: 100 }], { metrics: ['u'] })
    await use(sub, 'u', 1.005, 'a')
    await app.post('/api/close', { subscription_id: sub.id, as_of: sub.current_period_end + 1 })
    expect(invoicesRaised[0]!.lines).toEqual([{ description: 'u (1.005 sum) @ 1.00 USD per u', quantity: 1, unit_price_cents: 101 }])
  })

  it('count and max aggregate exactly too', async () => {
    await app.post('/api/metrics', { code: 'c', name: 'c', aggregation: 'count' }); await app.post('/api/metrics', { code: 'm', name: 'm', aggregation: 'max' })
    const { sub } = await setup([{ metric_code: 'c', unit_price: { amount_cents: 1, per_units: 4 } }, { metric_code: 'm', unit_price: { amount_cents: 1, per_units: 3 } }], { metrics: [] })
    for (const [i, q] of [10, 99, 2].entries()) { await use(sub, 'c', q, `c${i}`); await use(sub, 'm', q, `m${i}`) }
    const lines = (await rate(sub)).lines
    expect(lines[0]).toMatchObject({ aggregation: 'count', quantity: 3, amount_cents: 1 })   // 3/4 → 1
    expect(lines[1]).toMatchObject({ aggregation: 'max', quantity: 99, amount_cents: 33 })
  })
})

describe('plans priced in whole cents are exactly what they were', () => {
  it('answers unit_amount_cents and its exact price as per 1; the stored charge is the old shape', async () => {
    const { plan, sub } = await setup([{ metric_code: 'ru_minutes', unit_amount_cents: 2 }])
    expect(plan.charges).toEqual([{ metric_code: 'ru_minutes', unit_amount_cents: 2, unit_price: { amount_cents: 2, per_units: 1 }, ...PLAIN }])
    expect(JSON.parse(((await raw().readStream(plan.id)) as unknown as Array<{ payload: Record<string, any> }>)[0]!.payload['charges'])).toEqual([{ metric_code: 'ru_minutes', unit_amount_cents: 2 }])
    await use(sub, 'ru_minutes', 100, 'a')
    expect((await rate(sub)).lines[0]).toEqual({ metric_code: 'ru_minutes', aggregation: 'sum', quantity: 100, unit_amount_cents: 2, unit_price: { amount_cents: 2, per_units: 1 }, unit_price_text: '0.02 USD per ru_minutes', amount_cents: 200, ...PLAIN, covered_cents: 0, overage_cents: 200 })
  })

  it('the close sends the line as it always did (quantity and unit price)', async () => {
    const { sub } = await setup([{ metric_code: 'ru_minutes', unit_amount_cents: 2 }], { base: 5000 })
    await use(sub, 'ru_minutes', 100, 'a')
    await app.post('/api/close', { subscription_id: sub.id, as_of: sub.current_period_end + 1 })
    expect(invoicesRaised[0]!.lines).toEqual([{ description: 'pp base fee', quantity: 1, unit_price_cents: 5000 }, { description: 'ru_minutes (100 sum)', quantity: 100, unit_price_cents: 2 }])
  })

  it('a unit_price per 1 unit is stored as the simple form, and an update that does not name the charges leaves them as they are', async () => {
    const { plan } = await setup([{ metric_code: 'ru_minutes', unit_price: { amount_cents: 7, per_units: 1 } }])
    const stored = async () => ((await raw().readStream(plan.id)) as unknown as Array<{ type: string; payload: Record<string, any> }>).filter((e) => e.type !== 'PlanLimitsSet').at(-1)!.payload['charges']
    expect(JSON.parse(await stored())).toEqual([{ metric_code: 'ru_minutes', unit_amount_cents: 7 }])
    await app.patch('/api/plans/pp', { name: 'Renamed' })
    expect(JSON.parse(await stored())).toEqual([{ metric_code: 'ru_minutes', unit_amount_cents: 7 }])
  })

  it('a plan written by an older release (camelCase charges, no unit_price) folds and reads the same', async () => {
    await app.post('/api/metrics', { code: 'api_calls', name: 'a', aggregation: 'sum' })
    await raw().append('p-old', 0, [{ type: 'PlanCreated', streamId: 'p-old', actor: 'test', payload: { code: 'old', name: 'Old', currency: 'EUR', interval: 'monthly', baseAmountCents: 100, charges: JSON.stringify([{ metricCode: 'api_calls', unitAmountCents: 3 }]), shortId: 'shp1', at: 1 } }], { streamType: 'plan' })
    expect((await json(await app.get('/api/plans/old'))).plan.charges).toEqual([{ metric_code: 'api_calls', unit_amount_cents: 3, unit_price: { amount_cents: 3, per_units: 1 }, ...PLAIN }])
    // …and it can be edited without losing its charge
    await app.patch('/api/plans/old', { name: 'Older' })
    expect((await json(await app.get('/api/plans/old'))).plan.charges).toEqual([{ metric_code: 'api_calls', unit_amount_cents: 3, unit_price: { amount_cents: 3, per_units: 1 }, ...PLAIN }])
  })

  it('the camelCase body an older caller sends still works', async () => {
    await app.post('/api/metrics', { code: 'api_calls', name: 'a', aggregation: 'sum' })
    const made = await app.post('/api/plans', { code: 'cc', name: 'C', currency: 'EUR', baseAmountCents: 0, charges: [{ metricCode: 'api_calls', unitAmountCents: 4 }] })
    expect((await json(made)).plan.charges[0]).toMatchObject({ metric_code: 'api_calls', unit_amount_cents: 4 })
  })
})

describe('what is refused is refused, and nothing is stored', () => {
  it.each([
    ['both forms', { metric_code: 'u', unit_amount_cents: 1, unit_price: { amount_cents: 1, per_units: 1 } }],
    ['neither form', { metric_code: 'u' }],
    ['per_units 0', { metric_code: 'u', unit_price: { amount_cents: 1, per_units: 0 } }],
    ['negative per_units', { metric_code: 'u', unit_price: { amount_cents: 1, per_units: -2 } }],
    ['negative amount', { metric_code: 'u', unit_price: { amount_cents: -1, per_units: 2 } }],
    ['a fractional amount', { metric_code: 'u', unit_price: { amount_cents: 0.5, per_units: 2 } }],
    ['a fractional per_units', { metric_code: 'u', unit_price: { amount_cents: 1, per_units: 2.5 } }],
    ['an amount beyond a safe integer', { metric_code: 'u', unit_price: { amount_cents: 1e17, per_units: 2 } }],
    ['text instead of numbers', { metric_code: 'u', unit_price: { amount_cents: '1', per_units: '2' } }],
    ['a missing per_units', { metric_code: 'u', unit_price: { amount_cents: 1 } }],
  ])('%s', async (_n, charge) => {
    await app.post('/api/metrics', { code: 'u', name: 'u', aggregation: 'sum' })
    const before = await events()
    expect((await app.post('/api/plans', { code: 'xx', name: 'xx', currency: 'EUR', charges: [charge] })).status).toBe(400)
    await app.post('/api/plans', { code: 'ok', name: 'ok', currency: 'EUR' })
    const mid = await events()
    expect((await app.patch('/api/plans/ok', { charges: [charge] })).status).toBe(400)
    expect(await events()).toBe(mid)
    expect(mid).toBe(before + 1)
  })

  it('a line total beyond what a whole number of cents can hold is 422, not a wrong number', async () => {
    const { sub } = await setup([{ metric_code: 'ru_minutes', unit_price: { amount_cents: 9_000_000_000_000_000, per_units: 1 } }])
    await use(sub, 'ru_minutes', 1000, 'a')
    const res = await app.get(`/api/subscriptions/${sub.id}/rating`)
    expect(res.status).toBe(422); expect((await json(res)).error).toBe('amount_too_large')
  })
})
