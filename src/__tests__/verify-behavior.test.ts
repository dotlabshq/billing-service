/**
 * VERIFY ONLY (1.2.0, request 2026-11-21-tallyroll-first-use-findings, item 5). These tests state what billing-service does
 * TODAY about three things the first real use asked about. They do not endorse it and the code was not changed for them:
 * when one of the behaviours is decided differently, the matching test is the one to rewrite.
 *
 *   A. back-dated period closes: one period per subscription per run; usage lands in the period the subscription is in;
 *   B. product references: a subscription's invoice lines carry none;
 *   C. VAT: the plan's price goes to invoice-service as is, with no tax field, no rate, no inclusive/exclusive flag.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, finalizesSent, invoicesRaised, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'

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
const DAY = 86_400_000
const sub = async (id: string) => (await json(await app.get(`/api/subscriptions/${id}`))).subscription

/** A metered plan and a subscription whose current period began `daysAgo` days ago (as an older stream would hold one). */
async function backDated(daysAgo: number) {
  await app.post('/api/metrics', { code: 'calls', name: 'calls', aggregation: 'sum' })
  const plan = (await json(await app.post('/api/plans', { code: 'std', name: 'Std', currency: 'EUR', base_amount_cents: 5000, charges: [{ metric_code: 'calls', unit_amount_cents: 2 }] }))).plan
  const start = new Date(Date.now() - daysAgo * DAY)
  const end = new Date(start); end.setMonth(end.getMonth() + 1)
  const id = `sub-back-${daysAgo}`
  await raw().append(id, 0, [{ type: 'SubscriptionCreated', streamId: id, actor: 'test', payload: {
    customer_id: 'cus_1', customer_name: 'Acme', plan_id: plan.id, plan_code: 'std', currency: 'EUR',
    current_period_start: start.getTime(), current_period_end: end.getTime(), started_at: start.getTime(), short_id: 'shsb', status: 'active', collection: 'invoice', at: start.getTime(),
  } }], { streamType: 'subscription' })
  return { id, start: start.getTime(), end: end.getTime() }
}

describe('A. back-dated period closes', () => {
  it('a close with no `as_of` closes ONE period per subscription per run and rolls forward by one month: catching up takes one run per period', async () => {
    const s = await backDated(100)
    const periods: number[] = []
    let runs = 0
    for (;;) {
      const now = await sub(s.id)
      if (now.current_period_end > Date.now()) break
      const r = await json(await app.post('/api/close', { subscription_id: s.id }))
      expect(r.report.closed).toHaveLength(1) // exactly one, whatever the backlog
      periods.push(r.report.closed[0].period)
      runs++
      expect(runs).toBeLessThan(10)
    }
    // 100 days ago: the periods that ended before now are 3 (about 30 days each), each its own invoice, each run advanced one month
    expect(runs).toBe(periods.length)
    expect(runs).toBeGreaterThanOrEqual(3)
    expect(new Set(periods).size).toBe(runs)
    expect(invoicesRaised).toHaveLength(runs)
    expect((await sub(s.id)).current_period_end).toBeGreaterThan(Date.now())
  })

  it('a close for every subscription (no subscription_id) behaves the same: one period each', async () => {
    const s = await backDated(100)
    const r = await json(await app.post('/api/close', {}))
    expect(r.report.closed.map((c: any) => c.subscription_id)).toEqual([s.id])
    expect((await sub(s.id)).current_period_start).toBe(s.end)
  })

  it('`as_of` only moves "now" for the due check; it does not loop either', async () => {
    const s = await backDated(10)
    const far = Date.now() + 400 * DAY
    const r = await json(await app.post('/api/close', { subscription_id: s.id, as_of: far }))
    expect(r.report.closed).toHaveLength(1)
    expect((await sub(s.id)).current_period_start).toBe(s.end) // one month, not to `far`
  })

  it('usage recorded today lands in the period the subscription is in, which can have ended long ago; it is billed with that period', async () => {
    const s = await backDated(100)
    const u = (await json(await app.post('/api/usage', { subscription_id: s.id, metric_code: 'calls', quantity: 10, transaction_id: 't1' }))).usage
    expect(u.period).toBe(s.start) // 100 days ago, not "now"
    const r = await json(await app.post('/api/close', { subscription_id: s.id }))
    expect(r.report.closed[0]).toMatchObject({ period: s.start, total_cents: 5020 })
    // the next run closes the following period, which has none of it
    const next = await json(await app.post('/api/close', { subscription_id: s.id }))
    expect(next.report.closed[0]).toMatchObject({ total_cents: 5000 })
  })

  it('`force` on a period that has not ended invoices it WITHOUT rolling; repeating it is skipped (already_closed): one invoice', async () => {
    const s = await backDated(5)
    const first = await json(await app.post('/api/close', { subscription_id: s.id, force: true }))
    expect(first.report.closed).toHaveLength(1)
    expect((await sub(s.id)).current_period_start).toBe(s.start) // did not roll
    const again = await json(await app.post('/api/close', { subscription_id: s.id, force: true }))
    expect(again.report.closed).toEqual([])
    expect(again.report.skipped[0]).toMatchObject({ status: 'skipped', reason: 'already_closed' })
    expect(invoicesRaised).toHaveLength(1)
    // and once the period has really ended, the natural close finds the marker, skips, and rolls (no second invoice)
    const later = await json(await app.post('/api/close', { subscription_id: s.id, as_of: s.end + 1 }))
    expect(later.report.closed).toEqual([])
    expect(invoicesRaised).toHaveLength(1)
    expect((await sub(s.id)).current_period_start).toBe(s.end)
  })

  it('`force` on a period that ended long ago behaves like the natural close: that period is invoiced and the subscription rolls one month', async () => {
    const s = await backDated(100)
    const r = await json(await app.post('/api/close', { subscription_id: s.id, force: true }))
    expect(r.report.closed).toHaveLength(1)
    expect((await sub(s.id)).current_period_start).toBe(s.end)
  })

  it('the invoice is issued when the close runs: only `due_at` (when given) is sent, never an issue date or the period', async () => {
    const s = await backDated(100)
    await app.post('/api/close', { subscription_id: s.id })
    await app.post('/api/close', { subscription_id: s.id, due_at: 12345 })
    expect(finalizesSent).toEqual([{}, { due_at: 12345 }])
    expect(invoicesRaised.every((b) => !('issued_at' in b) && !('period' in b))).toBe(true)
  })
})

describe('B. catalog product references on subscription invoice lines', () => {
  it('there are none: the lines carry a description, a quantity and a unit price, and a plan or a charge has no product field', async () => {
    const s = await backDated(40)
    await app.post('/api/usage', { subscription_id: s.id, metric_code: 'calls', quantity: 10, transaction_id: 't' })
    await app.post('/api/close', { subscription_id: s.id })
    const lines = invoicesRaised[0]!.lines as Array<Record<string, unknown>>
    expect(lines.length).toBe(2)
    for (const l of lines) expect(Object.keys(l).sort()).toEqual(['description', 'quantity', 'unit_price_cents'])
    expect(lines.map((l) => l['description'])).toEqual(['std base fee', 'calls (10 sum)'])
    const plan = (await json(await app.get('/api/plans/std'))).plan
    expect(Object.keys(plan).some((k) => /product/.test(k))).toBe(false)
    expect(plan.charges.every((c: Record<string, unknown>) => !Object.keys(c).some((k) => /product/.test(k)))).toBe(true)
    // a body that names one is not read: it is ignored, not stored
    const made = await app.post('/api/plans', { code: 'with_product', name: 'W', currency: 'EUR', product_id: 'prod_1', charges: [] })
    expect(made.status).toBe(201)
    expect((await json(made)).plan.product_id).toBeUndefined()
  })
})

describe('C. VAT on a subscription invoice', () => {
  it('the plan\'s price is sent as is: no tax field, no rate and no inclusive/exclusive flag on the invoice or its lines', async () => {
    const s = await backDated(40)
    await app.post('/api/close', { subscription_id: s.id })
    const body = invoicesRaised[0]!
    expect(Object.keys(body).sort()).toEqual(['currency', 'customer_id', 'lines', 'metadata'])
    expect(JSON.stringify(body)).not.toMatch(/tax|vat|inclusive|exclusive|rate/i)
    // 50.00 base fee goes out as 5000 cents, unchanged
    expect(body.lines).toEqual([{ description: 'std base fee', quantity: 1, unit_price_cents: 5000 }])
    expect(finalizesSent).toEqual([{}])
  })

  it('a plan has no tax field to set either: one named in the body is not stored', async () => {
    const made = await app.post('/api/plans', { code: 'vat', name: 'V', currency: 'EUR', base_amount_cents: 10000, tax_rate: 20, tax_inclusive: true })
    expect(made.status).toBe(201)
    const plan = (await json(made)).plan
    expect(Object.keys(plan).some((k) => /tax|vat/.test(k))).toBe(false)
  })
})
