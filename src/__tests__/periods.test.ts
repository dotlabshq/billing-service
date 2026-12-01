/**
 * billing-service 1.4.0: billing anchors and start dates (and what they mean for attached invoices), included usage, the
 * fee in advance, product ids on invoice lines, cancel at period end and the plan code rule. The clock is set per test
 * (`Date` only).
 */
import { createHash } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, invoiceService, invoicesRaised, makeServiceToken, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'
import { addMonth, boundaryBeforeDate, nextBoundary, previousBoundary } from '../lib/period.js'
import { splitIncluded } from '../store.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: ReturnType<typeof fakeOrgService>

const CUSTOMERS = { cus_1: { id: 'cus_1', name: 'Acme' }, cus_2: { id: 'cus_2', name: 'Globex' } }
const arrange = (role = 'owner') => fakeOrgService({ [orgId]: role }, {}, CUSTOMERS)

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  at('2027-01-20T12:00:00Z')
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = arrange()
})
afterEach(() => { restoreOrg(); vi.useRealTimers() })

const json = async <T = Record<string, any>>(res: Response) => (await res.json()) as T
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'billing-service', role: 'admin' })
const ms = (iso: string) => Date.parse(iso)
const day = (iso: string) => ms(`${iso}T00:00:00Z`)
function at(iso: string) { vi.setSystemTime(new Date(iso)) }

const metric = (code: string, aggregation = 'sum') => app.post('/api/metrics', { code, name: code, aggregation })
async function plan(code: string, extra: Record<string, unknown> = {}) {
  const res = await app.post('/api/plans', { code, name: code, currency: 'EUR', base_amount_cents: 5000, ...extra })
  expect(res.status, code).toBe(201)
  return (await json(res)).plan
}
async function subscribe(plan_id: string, extra: Record<string, unknown> = {}, customer_id = 'cus_1') {
  const res = await app.post('/api/subscriptions', { customer_id, plan_id, ...extra })
  const body = await json(res)
  expect(res.status, JSON.stringify(body)).toBe(201)
  return body.subscription
}
const getSub = async (id: string) => (await json(await app.get(`/api/subscriptions/${id}`))).subscription
const close = async (id: string, extra: Record<string, unknown> = {}) => (await json(await app.post('/api/close', { subscription_id: id, ...extra }))).report
const rate = async (id: string) => (await json(await app.get(`/api/subscriptions/${id}/rating`))).rating
const use = (subscription_id: string, metric_code: string, quantity: number, transaction_id: string) =>
  app.post('/api/usage', { subscription_id, metric_code, quantity, transaction_id })
const invoices = async (id: string, query = '') => (await json(await app.get(`/api/subscriptions/${id}/invoices${query}`))).invoices
const cancel = (id: string, body: Record<string, unknown> = {}) => app.post(`/api/subscriptions/${id}/cancel`, body)
const lines = (i: number) => invoicesRaised[i]!.lines as Array<Record<string, any>>
const money = (i: number) => lines(i).map((l) => Math.round(l['quantity'] * l['unit_price_cents']))
const total = (i: number) => money(i).reduce((a, b) => a + b, 0)

// ── anchors ──────────────────────────────────────────────────────────────────

describe('anchor arithmetic', () => {
  it('31 clamps through February and comes back', () => {
    const a = { day: 31, time_zone: 'UTC' }
    let t = day('2027-01-31')
    const seen = [1, 2, 3, 4].map(() => (t = nextBoundary(a, t)))
    expect(seen).toEqual(['2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31'].map(day))
    expect(nextBoundary(a, day('2028-01-31'))).toBe(day('2028-02-29'))
    expect(previousBoundary(a, day('2027-03-30'))).toBe(day('2027-02-28'))
    expect(previousBoundary(a, day('2027-03-31'))).toBe(day('2027-03-31'))
  })

  it('boundaries are local midnight, across a DST change too', () => {
    const berlin = { day: 1, time_zone: 'Europe/Berlin' }
    expect(nextBoundary(berlin, day('2027-03-15'))).toBe(ms('2027-03-31T22:00:00Z'))
    expect(nextBoundary(berlin, ms('2027-03-31T22:00:00Z'))).toBe(ms('2027-04-30T22:00:00Z'))
    expect(previousBoundary(berlin, day('2027-03-15'))).toBe(ms('2027-02-28T23:00:00Z'))
    expect(nextBoundary({ day: 1, time_zone: 'Europe/Istanbul' }, day('2027-01-20'))).toBe(ms('2027-01-31T21:00:00Z'))
  })

  it('without an anchor a month is added at the same time of day and clamps; one already drifted stays on its day', () => {
    const t = ms('2027-01-31T09:30:00Z')
    const feb = addMonth(t, 31), mar = addMonth(feb, 31)
    expect([feb, mar]).toEqual([ms('2027-02-28T09:30:00Z'), ms('2027-03-31T09:30:00Z')])
    expect(addMonth(ms('2027-03-03T09:30:00Z'), 31)).toBe(ms('2027-04-03T09:30:00Z'))
    // going back from a first period that did not start on its anchor
    expect(boundaryBeforeDate({ day: 1, time_zone: 'UTC' }, ms('2027-01-20T12:00:00Z'))).toBe(day('2027-01-01'))
    expect(boundaryBeforeDate({ day: 31, time_zone: 'UTC' }, day('2027-03-31'))).toBe(day('2027-02-28'))
  })
})

describe('subscriptions and their periods', () => {
  it('anchor 31: Jan 31 → Feb 28 → Mar 31 → Apr 30, and the anchor stays 31', async () => {
    at('2027-01-31T12:00:00Z')
    await plan('std')
    const s = await subscribe('std', { billing_anchor_day: 31 })
    expect(s).toMatchObject({ billing_anchor_day: 31, time_zone: 'UTC', current_period_start: ms('2027-01-31T12:00:00Z'), current_period_end: day('2027-02-28') })
    expect((await rate(s.id)).proration).toBeNull() // the anchor is today: a full first period
    for (const [now, start, end] of [['2027-02-28', '2027-02-28', '2027-03-31'], ['2027-03-31', '2027-03-31', '2027-04-30']] as const) {
      at(`${now}T01:00:00Z`)
      expect((await close(s.id)).closed[0]).toMatchObject({ total_cents: 5000 })
      expect(await getSub(s.id)).toMatchObject({ current_period_start: day(start), current_period_end: day(end), billing_anchor_day: 31 })
    }
  })

  it('a subscription with no anchor, made on Jan 31, no longer overflows into March', async () => {
    at('2027-01-31T12:00:00Z')
    await plan('std')
    const s = await subscribe('std')
    expect(s).toMatchObject({ billing_anchor_day: null, time_zone: null, current_period_end: ms('2027-02-28T12:00:00Z') })
    at('2027-02-28T13:00:00Z')
    await close(s.id)
    expect((await getSub(s.id)).current_period_end).toBe(ms('2027-03-31T12:00:00Z'))
  })

  it('a start date in the past: the current period is the one containing now, and nothing earlier is created or invoiced', async () => {
    await plan('std')
    const s = await subscribe('std', { start_date: '2026-09-15' })
    expect(s).toMatchObject({ started_at: day('2026-09-15'), current_period_start: day('2027-01-15'), current_period_end: day('2027-02-15'), billing_anchor_day: 15 })
    expect(invoicesRaised).toHaveLength(0)
    at('2027-02-15T01:00:00Z')
    const report = await close(s.id)
    expect(report.closed).toHaveLength(1)
    expect(report.closed[0]).toMatchObject({ period: day('2027-01-15'), total_cents: 5000 })
    expect(invoicesRaised).toHaveLength(1)
  })

  it('a short first period is charged by days of the full period containing it', async () => {
    await plan('std')
    const s = await subscribe('std', { billing_anchor_day: 1 })
    expect(s.current_period_end).toBe(day('2027-02-01'))
    const r = await rate(s.id)
    // Jan 20 … Jan 31 = 12 of January's 31 days: 5000 × 12/31 = 1935.48…
    expect(r).toMatchObject({ proration: { days: 12, of_days: 31 }, base_amount_cents: 1935, total_cents: 1935 })
    at('2027-02-01T01:00:00Z')
    await close(s.id)
    expect(lines(0)).toEqual([{ description: 'std base fee (12/31 days)', quantity: 1, unit_price_cents: 1935 }])
    expect((await rate(s.id)).base_amount_cents).toBe(5000) // the next period is whole
  })

  it('rounds once, half up', async () => {
    at('2027-04-16T12:00:00Z')
    await plan('odd', { base_amount_cents: 1001 })
    const s = await subscribe('odd', { billing_anchor_day: 1 })
    expect(await rate(s.id)).toMatchObject({ proration: { days: 15, of_days: 30 }, base_amount_cents: 501 })
  })

  it('counts in the organization\'s time zone, as invoice-service numbers it; a plan change keeps the anchor', async () => {
    at('2027-01-31T22:30:00Z') // already Feb 1 in Istanbul
    invoiceService.numbering = { time_zone: 'Europe/Istanbul' }
    await plan('std'); await plan('big', { base_amount_cents: 9000 })
    const s = await subscribe('std', { billing_anchor_day: 1 })
    expect(s).toMatchObject({ time_zone: 'Europe/Istanbul', current_period_end: ms('2027-02-28T21:00:00Z') })
    expect((await rate(s.id)).proration).toBeNull()
    const moved = (await json(await app.post(`/api/subscriptions/${s.id}/plan`, { plan_id: 'big' }))).subscription
    expect(moved).toMatchObject({ billing_anchor_day: 1, current_period_end: s.current_period_end })
  })

  it('refuses both fields, a day or date that is none, a future date and a provider-collected one; nothing is created', async () => {
    await plan('std')
    for (const extra of [
      { billing_anchor_day: 1, start_date: '2027-01-01' }, { billing_anchor_day: 0 }, { billing_anchor_day: 32 },
      { start_date: '2027-02-30' }, { start_date: '01.01.2027' }, { start_date: '2027-01-21' }, { billing_anchor_day: 1, collection: 'provider' },
    ]) {
      const res = await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: 'std', ...extra })
      expect(res.status, JSON.stringify(extra)).toBe(400)
    }
    expect((await json(await app.get('/api/subscriptions'))).subscriptions).toEqual([])
  })

  it('with invoice-service down an anchored subscription is not guessed at; one without needs nothing from it', async () => {
    await plan('std')
    invoiceService.down = true
    const res = await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: 'std', billing_anchor_day: 1 })
    expect(res.status).toBe(502)
    expect((await json(res)).error).toBe('invoice_unavailable')
    await subscribe('std')
  })
})

// ── attached invoices and anchors ────────────────────────────────────────────

const held = (id: string, over: Record<string, unknown> = {}) =>
  invoiceService.book.set(id, { id, status: 'finalized', customer_id: 'cus_1', currency: 'EUR', total_cents: 4200, number: 77, number_text: 'BSF2026000000077', payment_status: 'paid', ...over })
const attach = (sub: string, invoice_id: string, period_start: unknown) =>
  app.post(`/api/subscriptions/${sub}/invoices`, { invoice_id, period_start })
const attached = async (sub: string, invoice_id: string, period_start: unknown) => {
  held(invoice_id)
  const res = await attach(sub, invoice_id, period_start)
  const body = await json(res)
  expect(res.status, `${String(period_start)} ${JSON.stringify(body)}`).toBe(201)
  return [body.invoice.period_start, body.invoice.period_end]
}

describe('a start date and attached invoices', () => {
  it('months since the start date and up to 60 before it take an invoice, and none of them is ever invoiced', async () => {
    await plan('std')
    const s = await subscribe('std', { start_date: '2026-10-15' })
    expect(await attached(s.id, 'oct', '2026-10-15')).toEqual([day('2026-10-15'), day('2026-11-15')])
    expect(await attached(s.id, 'dec', '2027-01-14')).toEqual([day('2026-12-15'), day('2027-01-15')])
    // before the start date: anchor to anchor
    expect(await attached(s.id, 'sep', '2026-09-20')).toEqual([day('2026-09-15'), day('2026-10-15')])
    expect(await attached(s.id, 'oldest', day('2021-10-15'))).toEqual([day('2021-10-15'), day('2021-11-15')])
    held('older')
    const refusal = await json(await attach(s.id, 'older', '2021-10-14'))
    expect(refusal).toMatchObject({ error: 'unknown_period', earliest_period_start: day('2021-10-15') })
    // November was not attached and is still not invoiced by anything
    expect(refusal.period_starts).toEqual(['2027-01-15', '2026-12-15', '2026-11-15', '2026-10-15'].map(day))
    expect(invoicesRaised).toHaveLength(0)
    at('2027-02-15T01:00:00Z')
    await close(s.id)
    at('2027-02-15T02:00:00Z')
    expect((await close(s.id)).closed).toEqual([])
    expect(invoicesRaised.map((i) => i.metadata!['billing_period_start'])).toEqual([day('2027-01-15')])
    expect((await invoices(s.id)).map((i: any) => i.invoice_id)).toEqual(['inv_1', 'dec', 'oct', 'sep', 'oldest'])
  })

  it('a start date on the 31st goes back through February and returns to the 31st', async () => {
    at('2027-03-31T10:00:00Z')
    await plan('std')
    const s = await subscribe('std', { start_date: '2027-01-31' })
    expect(await attached(s.id, 'feb', '2027-03-30')).toEqual([day('2027-02-28'), day('2027-03-31')])
    expect(await attached(s.id, 'jan', '2027-01-31')).toEqual([day('2027-01-31'), day('2027-02-28')])
    expect(await attached(s.id, 'dec', '2027-01-30')).toEqual([day('2026-12-31'), day('2027-01-31')])
    expect(await attached(s.id, 'lastfeb', '2026-02-28')).toEqual([day('2026-02-28'), day('2026-03-31')])
  })

  it('a short first period keeps its start; the part of the anchor period before it is history', async () => {
    await plan('std')
    const s = await subscribe('std', { billing_anchor_day: 1 })
    expect(await attached(s.id, 'before', '2027-01-19')).toEqual([day('2027-01-01'), ms('2027-01-20T12:00:00Z')])
    expect(await attached(s.id, 'dec', '2026-12-01')).toEqual([day('2026-12-01'), day('2027-01-01')])
    expect(await attached(s.id, 'first', '2027-01-20')).toEqual([ms('2027-01-20T12:00:00Z'), day('2027-02-01')])
  })

  it('dates are read in the organization\'s time zone', async () => {
    invoiceService.numbering = { time_zone: 'Europe/Istanbul' }
    await plan('std')
    const s = await subscribe('std', { start_date: '2026-12-01' })
    expect(s.started_at).toBe(ms('2026-11-30T21:00:00Z'))
    expect(await attached(s.id, 'dec', '2026-12-31')).toEqual([ms('2026-11-30T21:00:00Z'), ms('2026-12-31T21:00:00Z')])
  })

  it('lists the first advance fee as `fee`; a period whose fee billing invoiced takes no attachment', async () => {
    await plan('pro', { bill_base: 'advance' })
    const s = await subscribe('pro')
    held('x')
    expect((await json(await attach(s.id, 'x', s.current_period_start))).error).toBe('period_already_invoiced')
    at('2027-02-20T13:00:00Z')
    await close(s.id)
    // the new period's fee travelled on that close
    const next = await getSub(s.id)
    expect((await json(await attach(s.id, 'x', next.current_period_start))).error).toBe('period_already_invoiced')
    expect((await invoices(s.id)).map((i: any) => [i.kind, i.period_start, i.total_cents])).toEqual([
      ['close', s.current_period_start, 5000], ['fee', s.current_period_start, 5000],
    ])
  })

  it('on a plan billed in advance, an attached period still gets the next fee invoiced', async () => {
    await plan('later'); await plan('ahead', { bill_base: 'advance' })
    const s = await subscribe('later')
    await app.post(`/api/subscriptions/${s.id}/plan`, { plan_id: 'ahead' })
    await attached(s.id, 'by_hand', s.current_period_start)
    expect(await rate(s.id)).toMatchObject({ invoice_attached: true, base_amount_cents: 0, advance_fee_cents: 5000, total_cents: 5000 })
    at('2027-02-20T13:00:00Z')
    const [done] = (await close(s.id)).closed
    expect(done).toMatchObject({ total_cents: 5000 })
    expect(done.reason).toBeUndefined()
    expect(money(0)).toEqual([5000])
  })
})

// ── included usage ───────────────────────────────────────────────────────────

describe('included usage', () => {
  /** greenbar's Hobby: 5.00 a month with 5.00 of usage included; an IPv4 address is 3.00 on top. */
  async function hobby() {
    await metric('compute'); await metric('ipv4', 'max')
    await plan('hobby', { base_amount_cents: 500, included_usage_cents: 500, charges: [{ metric_code: 'compute', unit_amount_cents: 1 }, { metric_code: 'ipv4', unit_amount_cents: 300, draws_on_included: false }] })
    return subscribe('hobby')
  }

  it.each([
    ['3.99 of usage → 5.00', 399, 0, [500], 500],
    ['7.40 of usage → 5.00 + 2.40', 740, 0, [500, 240], 740],
    ['3.99 of usage and an IPv4 address → 5.00 + 3.00', 399, 1, [500, 300], 800],
    ['7.40 of usage and an IPv4 address → 5.00 + 2.40 + 3.00', 740, 1, [500, 240, 300], 1040],
    ['no usage at all → the fee alone', 0, 0, [500], 500],
  ])('%s', async (_name, compute, ipv4, amounts, sum) => {
    const s = await hobby()
    if (compute) await use(s.id, 'compute', compute, 'c')
    if (ipv4) await use(s.id, 'ipv4', ipv4, 'i')
    const preview = await rate(s.id)
    expect(preview.total_cents).toBe(sum)
    await close(s.id, { force: true })
    expect(money(0)).toEqual(amounts)
    expect(total(0)).toBe(sum)
  })

  it('the overage line says so, and the close records total, covered and overage per metric', async () => {
    const s = await hobby()
    await use(s.id, 'compute', 740, 'c'); await use(s.id, 'ipv4', 1, 'i')
    await close(s.id, { force: true })
    expect(lines(0).map((l) => l['description'])).toEqual(['hobby base fee', 'compute (740 sum) usage above the included @ 0.01 EUR per compute', 'ipv4 (1 max)'])
    const [row] = (await raw().query('closes', { where: { subscription_id: { eq: s.id } } })).rows as Array<{ usage: string }>
    expect(JSON.parse(row!.usage)).toEqual([
      { metric_code: 'compute', total_cents: 740, covered_cents: 500, overage_cents: 240 },
      { metric_code: 'ipv4', total_cents: 300, covered_cents: 0, overage_cents: 300 },
    ])
  })

  it('splits pro rata across several metrics, the remainder to the largest amount, ties by charge order', () => {
    expect(splitIncluded(500, [300, 600])).toEqual([166, 334])
    expect(splitIncluded(100, [100, 100, 100])).toEqual([34, 33, 33])
    expect(splitIncluded(500, [100, 200])).toEqual([100, 200]) // all of it fits
    expect(splitIncluded(500, [0, 0])).toEqual([0, 0])
    expect(splitIncluded(0, [10, 20])).toEqual([0, 0])
    const many = splitIncluded(9, Array.from({ length: 10 }, () => 1))
    expect(many.reduce((a, b) => a + b, 0)).toBe(9)
    expect(Math.max(...many)).toBe(1) // never more than the amount itself
  })

  it('several metrics: the covered parts sum exactly to what is included', async () => {
    await metric('cpu'); await metric('ram'); await metric('disk')
    await plan('team', { base_amount_cents: 1000, included_usage_cents: 1000, charges: ['cpu', 'ram', 'disk'].map((metric_code) => ({ metric_code, unit_amount_cents: 1 })) })
    const s = await subscribe('team')
    await use(s.id, 'cpu', 700, 'a'); await use(s.id, 'ram', 500, 'b'); await use(s.id, 'disk', 100, 'c')
    // 1000 of 1300: 538.46, 384.61, 76.92 rounded down, and the 2 cents left over to the largest
    const r = await rate(s.id)
    expect(r.lines.map((l: any) => [l.covered_cents, l.overage_cents])).toEqual([[540, 160], [384, 116], [76, 24]])
    expect(r).toMatchObject({ covered_cents: 1000, total_cents: 1300 })
    await close(s.id, { force: true })
    expect(money(0)).toEqual([1000, 160, 116, 24])
  })

  it('a metered charge draws on it unless it says otherwise; a plan edit sets and clears it', async () => {
    await metric('compute')
    const made = await plan('free_tier', { base_amount_cents: 0, included_usage_cents: 100, charges: [{ metric_code: 'compute', unit_amount_cents: 1 }] })
    expect(made).toMatchObject({ included_usage_cents: 100, bill_base: 'arrears', charges: [{ draws_on_included: true }] })
    expect((await json(await app.patch('/api/plans/free_tier', { name: 'Free' }))).plan.included_usage_cents).toBe(100)
    expect((await json(await app.patch('/api/plans/free_tier', { included_usage_cents: 0 }))).plan.included_usage_cents).toBe(0)
    expect((await app.patch('/api/plans/free_tier', { included_usage_cents: -1 })).status).toBe(400)
  })
})

// ── fee in advance ───────────────────────────────────────────────────────────

describe('the fee in advance', () => {
  async function advance(extra: Record<string, unknown> = {}, sub: Record<string, unknown> = {}) {
    await metric('compute')
    await plan('pro', { bill_base: 'advance', charges: [{ metric_code: 'compute', unit_amount_cents: 2 }], ...extra })
    return subscribe('pro', sub)
  }
  const nextPeriod = () => at('2027-02-20T13:00:00Z')

  it('invoices the first fee once, when the subscription starts', async () => {
    const s = await advance()
    expect(invoicesRaised).toHaveLength(1)
    expect(lines(0)).toEqual([{ description: 'pro base fee in advance, 2027-01-20 to 2027-02-20', quantity: 1, unit_price_cents: 5000 }])
    expect(invoicesRaised[0]!.metadata).toEqual({ billing_subscription_id: s.id, billing_period_start: s.current_period_start })
    expect(await invoices(s.id)).toMatchObject([{ kind: 'fee', total_cents: 5000, period_start: s.current_period_start }])
    invoiceService.book.set('x', { id: 'x', status: 'finalized', customer_id: 'cus_1', currency: 'EUR', total_cents: 1, number: 9, number_text: '9', payment_status: 'unpaid' })
    expect((await app.post(`/api/subscriptions/${s.id}/invoices`, { invoice_id: 'x', period_start: s.current_period_start })).status).toBe(409)
  })

  it('each roll-over is one invoice, the closed period\'s usage and the next fee, however often it is run', async () => {
    const s = await advance()
    await use(s.id, 'compute', 100, 'a')
    expect(await rate(s.id)).toMatchObject({ base_amount_cents: 0, advance_fee_cents: 5000, total_cents: 5200 })
    nextPeriod()
    expect((await close(s.id)).closed[0]).toMatchObject({ total_cents: 5200 })
    expect((await close(s.id)).closed).toEqual([])
    expect(invoicesRaised).toHaveLength(2)
    expect(lines(1)).toEqual([
      { description: 'compute (100 sum)', quantity: 100, unit_price_cents: 2 },
      { description: 'pro base fee in advance, 2027-02-20 to 2027-03-20', quantity: 1, unit_price_cents: 5000 },
    ])
    at('2027-03-20T13:00:00Z')
    expect((await close(s.id)).closed[0]).toMatchObject({ total_cents: 5000 }) // March's fee; February's was on the last one
    expect(invoicesRaised).toHaveLength(3)
  })

  it('a forced close before the end and the natural one after it raise one invoice between them', async () => {
    const s = await advance()
    await close(s.id, { force: true })
    await close(s.id, { force: true })
    nextPeriod()
    await close(s.id)
    expect(invoicesRaised).toHaveLength(2)
    expect((await getSub(s.id)).current_period_start).toBe(s.current_period_end)
  })

  it('cancel at period end: the last roll-over invoices the overage only, and ends it', async () => {
    const s = await advance({ included_usage_cents: 100 })
    await use(s.id, 'compute', 80, 'a')
    const asked = (await json(await cancel(s.id, { at_period_end: true, reason: 'too dear' }))).subscription
    expect(asked).toMatchObject({ status: 'active', cancel_at_period_end: true, ended_reason: null })
    expect((await cancel(s.id, { at_period_end: true })).status).toBe(200)
    nextPeriod()
    expect((await close(s.id)).closed[0]).toMatchObject({ total_cents: 60 })
    expect(money(1)).toEqual([60])
    expect(await getSub(s.id)).toMatchObject({ status: 'canceled', ended_reason: 'too dear', current_period_start: s.current_period_start })
    expect((await close(s.id)).closed).toEqual([])
    expect(invoicesRaised).toHaveLength(2)
  })

  it('an immediate cancel invoices the usage; the fee already invoiced is not billed or credited again', async () => {
    const s = await advance()
    await use(s.id, 'compute', 10, 'a')
    expect((await cancel(s.id)).status).toBe(200)
    expect(invoicesRaised).toHaveLength(2)
    expect(money(1)).toEqual([20])
  })

  it('a short first period is prorated in advance too; the next fee is whole', async () => {
    const s = await advance({}, { billing_anchor_day: 1 })
    expect(lines(0)).toEqual([{ description: 'pro base fee in advance, 2027-01-20 to 2027-02-01 (12/31 days)', quantity: 1, unit_price_cents: 1935 }])
    at('2027-02-01T01:00:00Z')
    await close(s.id)
    expect(money(1)).toEqual([5000])
  })

  it('a start date in the past invoices the current period\'s fee and nothing earlier', async () => {
    await advance({}, { start_date: '2026-06-10' })
    expect(invoicesRaised).toHaveLength(1)
    expect(lines(0)[0]!['description']).toBe('pro base fee in advance, 2027-01-10 to 2027-02-10')
  })

  it('a first fee that could not be invoiced is said so, and the first close bills it', async () => {
    await plan('pro', { bill_base: 'advance' })
    invoiceService.down = true
    const res = await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: 'pro' })
    expect(res.status).toBe(201)
    const body = await json(res)
    expect(body.warning).toMatch(/first fee was not invoiced/)
    invoiceService.down = false
    nextPeriod()
    await close(body.subscription.id)
    expect(money(0)).toEqual([5000, 5000])
  })

  it('a provider-collected subscription is invoiced nothing here', async () => {
    await advance({}, { collection: 'provider' })
    expect(invoicesRaised).toHaveLength(0)
  })

  it('moving from arrears to advance bills each period\'s fee exactly once', async () => {
    await plan('later'); await plan('ahead', { bill_base: 'advance', base_amount_cents: 7000 })
    const s = await subscribe('later')
    await app.post(`/api/subscriptions/${s.id}/plan`, { plan_id: 'ahead' })
    nextPeriod()
    await close(s.id)
    expect(money(0)).toEqual([7000, 7000]) // the period just ended, and the one that opens
    at('2027-03-20T13:00:00Z')
    await close(s.id)
    expect(money(1)).toEqual([7000])
  })
})

// ── product ids ──────────────────────────────────────────────────────────────

describe('product_id', () => {
  it('is on every line billing raises: first fee, next fee, usage above the included and flat charges', async () => {
    await metric('compute'); await metric('ipv4', 'max'); await metric('build')
    const made = await plan('hobby', {
      base_amount_cents: 500, included_usage_cents: 500, bill_base: 'advance', product_id: 'prod_plan',
      charges: [
        { metric_code: 'compute', unit_amount_cents: 1, product_id: 'prod_compute' },
        { metric_code: 'ipv4', unit_amount_cents: 300, draws_on_included: false, product_id: 'prod_ip' },
        { metric_code: 'build', unit_price: { amount_cents: 100, per_units: 3 }, draws_on_included: false, product_id: 'prod_build' },
      ],
    })
    expect(made.product_id).toBe('prod_plan')
    const s = await subscribe('hobby')
    await use(s.id, 'compute', 740, 'a'); await use(s.id, 'ipv4', 1, 'b'); await use(s.id, 'build', 6, 'c')
    at('2027-02-20T13:00:00Z')
    await close(s.id)
    expect(lines(0).map((l) => l['product_id'])).toEqual(['prod_plan'])
    expect(lines(1).map((l) => l['product_id'])).toEqual(['prod_compute', 'prod_ip', 'prod_build', 'prod_plan'])
  })

  it('is on the lines an immediate cancel raises', async () => {
    await metric('compute')
    await plan('std', { product_id: 'prod_plan', charges: [{ metric_code: 'compute', unit_amount_cents: 2, product_id: 'prod_compute' }] })
    const s = await subscribe('std')
    await use(s.id, 'compute', 5, 'a')
    await cancel(s.id)
    expect(lines(0).map((l) => l['product_id'])).toEqual(['prod_plan', 'prod_compute'])
  })

  it('is on the arrears fee line, survives an edit of something else, and null clears it', async () => {
    await plan('std', { product_id: 'prod_1' })
    const s = await subscribe('std')
    await close(s.id, { force: true })
    expect(lines(0)).toEqual([{ description: 'std base fee', quantity: 1, unit_price_cents: 5000, product_id: 'prod_1' }])
    expect((await json(await app.patch('/api/plans/std', { name: 'Standard' }))).plan.product_id).toBe('prod_1')
    expect((await json(await app.patch('/api/plans/std', { product_id: null }))).plan.product_id).toBeNull()
  })
})

// ── cancel and plan codes ────────────────────────────────────────────────────

describe('canceling an invoice-collected subscription', () => {
  it('now: the current period is invoiced up to the cancel, by days', async () => {
    await metric('compute')
    await plan('std', { base_amount_cents: 3100, charges: [{ metric_code: 'compute', unit_amount_cents: 2 }] })
    const s = await subscribe('std', { billing_anchor_day: 1 })
    await use(s.id, 'compute', 5, 'a')
    at('2027-01-24T08:00:00Z') // Jan 20–24 = 5 of 31 days
    expect((await cancel(s.id, { reason: 'bye' })).status).toBe(200)
    expect(money(0)).toEqual([500, 10])
    expect(await invoices(s.id)).toMatchObject([{ kind: 'close', total_cents: 510, period_end: ms('2027-01-24T08:00:00Z') }])
    expect(await getSub(s.id)).toMatchObject({ status: 'canceled', ended_reason: 'bye' })
    expect((await cancel(s.id)).status).toBe(409)
    expect(invoicesRaised).toHaveLength(1)
  })

  it('with invoice-service down nothing is canceled, so it can be asked again', async () => {
    await plan('std')
    const s = await subscribe('std')
    invoiceService.down = true
    const res = await cancel(s.id)
    expect(res.status).toBe(502)
    expect((await json(res)).error).toBe('invoice_failed')
    expect((await getSub(s.id)).status).toBe('active')
    invoiceService.down = false
    expect((await cancel(s.id)).status).toBe(200)
    expect(invoicesRaised).toHaveLength(1)
  })

  it('at period end, in arrears: the whole period is invoiced by the close that ends it', async () => {
    await plan('std')
    const s = await subscribe('std')
    await cancel(s.id, { at_period_end: true })
    expect(invoicesRaised).toHaveLength(0)
    at('2027-02-20T13:00:00Z')
    expect((await close(s.id)).closed[0]).toMatchObject({ total_cents: 5000 })
    expect(await getSub(s.id)).toMatchObject({ status: 'canceled', ended_reason: 'canceled_at_period_end' })
  })

  it('without an anchor: the days used out of the period\'s days, counting the day of the cancel', async () => {
    await plan('std', { base_amount_cents: 3100 })
    const s = await subscribe('std') // Jan 20 → Feb 20, 31 days
    at('2027-01-29T23:00:00Z')
    await cancel(s.id)
    expect(lines(0)).toEqual([{ description: 'std base fee (10/31 days)', quantity: 1, unit_price_cents: 1000 }])
  })

  it('periods that ended and were never closed are invoiced whole first', async () => {
    await plan('std', { base_amount_cents: 2800 })
    const s = await subscribe('std', { billing_anchor_day: 1 }) // a short first period, to Feb 1
    at('2027-03-07T12:00:00Z') // January's part and February ran out without a close
    expect((await cancel(s.id)).status).toBe(200)
    expect(invoicesRaised.map((_, i) => total(i))).toEqual([1084, 2800, 632]) // 12/31, all of February, 7/31
    expect(await getSub(s.id)).toMatchObject({ status: 'canceled', current_period_start: day('2027-03-01') })
  })

  it('on a plan billed in advance, an overdue cancel charges each period once and nothing past the cancel', async () => {
    await plan('pro', { bill_base: 'advance', base_amount_cents: 3100 })
    const s = await subscribe('pro', { billing_anchor_day: 1 })
    at('2027-02-07T12:00:00Z')
    await cancel(s.id)
    // the first fee at the start (12/31), nothing more for January, then 7 of February's 28 days
    expect(invoicesRaised.map((_, i) => total(i))).toEqual([1200, 775])
  })

  it('asked at period end and cancelled after that end passed, it is invoiced to that end and no further', async () => {
    await plan('std')
    const s = await subscribe('std')
    await cancel(s.id, { at_period_end: true })
    at('2027-04-01T00:00:00Z')
    await cancel(s.id)
    expect(invoicesRaised.map((_, i) => total(i))).toEqual([5000])
    expect((await getSub(s.id)).status).toBe('canceled')
  })

  it('after a forced close nothing more is invoiced; an integration\'s service token may cancel', async () => {
    await plan('std')
    const s = await subscribe('std')
    await close(s.id, { force: true })
    const res = await app.post(`/api/subscriptions/${s.id}/cancel`, {}, { token: makeServiceToken('stripe-service') })
    expect(res.status).toBe(200)
    expect(invoicesRaised).toHaveLength(1)
  })

  it('a forced close before the end of one asked to stop does not end it; the close after the end does', async () => {
    await plan('std')
    const s = await subscribe('std')
    await cancel(s.id, { at_period_end: true, reason: 'moving' })
    await close(s.id, { force: true })
    expect((await getSub(s.id)).status).toBe('active')
    at('2027-02-20T13:00:00Z')
    expect((await close(s.id)).skipped[0]).toMatchObject({ reason: 'already_closed' })
    expect(await getSub(s.id)).toMatchObject({ status: 'canceled', ended_reason: 'moving' })
    expect(invoicesRaised).toHaveLength(1)
  })

  it('a free one needs no invoice-service to be canceled', async () => {
    await plan('free', { base_amount_cents: 0 })
    const s = await subscribe('free')
    invoiceService.down = true
    expect((await cancel(s.id)).status).toBe(200)
  })

  it('a provider-collected one has no cancel at period end here, and an immediate cancel of an unpaid one invoices nothing', async () => {
    await plan('std')
    const s = await subscribe('std', { collection: 'provider' })
    expect((await json(await cancel(s.id, { at_period_end: true }))).error).toBe('not_invoice_collected')
    expect((await cancel(s.id)).status).toBe(200)
    expect(invoicesRaised).toHaveLength(0)
  })
})

describe('plan codes', () => {
  it.each(['pro', 'ab', 'pro_2027', 'team-eu', 'a'.repeat(40), 'hobby1'])('%s is a code', async (code) => {
    await plan(code)
  })
  it.each(['p', 'Pro', '-pro', '_pro', 'pro plan', 'a'.repeat(41), 'bcdfgh', 'x2k7mn'])('%s is not', async (code) => {
    const res = await app.post('/api/plans', { code, name: 'n', currency: 'EUR' })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe('bad_code')
  })
})

// ── what was written before ──────────────────────────────────────────────────

describe('events from before 1.3.0', () => {
  it('fold, rate, list and close as they did', async () => {
    const append = (stream: string, type: string, payload: Record<string, unknown>, streamType: string) =>
      raw().append(stream, 0, [{ type, streamId: stream, actor: 'test', payload }], { streamType })
    await append('p-old', 'PlanCreated', { code: 'Old Plan', name: 'Old', currency: 'EUR', interval: 'monthly', base_amount_cents: 1000, charges: '[]', short_id: 'shpold', at: 1 }, 'plan')
    const start = ms('2026-12-31T10:00:00Z'), end = ms('2027-01-31T10:00:00Z')
    await append('s-old', 'SubscriptionCreated', { customer_id: 'cus_1', customer_name: 'Acme', plan_id: 'p-old', plan_code: 'Old Plan', currency: 'EUR', current_period_start: start, current_period_end: end, started_at: ms('2026-10-31T10:00:00Z'), short_id: 'shsold', status: 'active', collection: 'invoice', at: 1 }, 'subscription')
    const earlier = ms('2026-10-31T10:00:00Z')
    await append(createHash('sha256').update(`close:s-old:${earlier}`).digest('hex'), 'PeriodClosed', { subscription_id: 's-old', period: earlier, invoice_id: 'inv_old', total_cents: 1000, currency: 'EUR', at: 2 }, 'close')

    // an existing code that today's rule would refuse still works
    expect((await json(await app.get('/api/plans/p-old'))).plan).toMatchObject({ code: 'Old Plan', included_usage_cents: 0, bill_base: 'arrears', product_id: null })
    expect(await getSub('s-old')).toMatchObject({ billing_anchor_day: null, time_zone: null, cancel_at_period_end: false })
    // a close that recorded no end shows the one it had then (setMonth: Oct 31 → Dec 1)
    expect(await invoices('s-old')).toEqual([{ period_start: earlier, period_end: ms('2026-12-01T10:00:00Z'), invoice_id: 'inv_old', total_cents: 1000, currency: 'EUR', kind: 'close' }])
    expect(await rate('s-old')).toMatchObject({ base_amount_cents: 1000, total_cents: 1000, proration: null })
    at('2027-01-31T11:00:00Z')
    expect((await close('s-old')).closed[0]).toMatchObject({ total_cents: 1000 })
    expect(await getSub('s-old')).toMatchObject({ current_period_start: end, current_period_end: ms('2027-02-28T10:00:00Z') })
  })

  it('a charge and a cancel-at-period-end written before 1.4.0: the charge draws, the reason is the default', async () => {
    const append = (stream: string, version: number, type: string, payload: Record<string, unknown>, streamType: string) =>
      raw().append(stream, version, [{ type, streamId: stream, actor: 'test', payload }], { streamType })
    await metric('cpu')
    await append('p-old', 0, 'PlanCreated', { code: 'old', name: 'Old', currency: 'EUR', interval: 'monthly', base_amount_cents: 0, charges: '[{"metricCode":"cpu","unitAmountCents":2}]', short_id: 'shpold', at: 1 }, 'plan')
    await append('s-old', 0, 'SubscriptionCreated', { customer_id: 'cus_1', customer_name: 'Acme', plan_id: 'p-old', plan_code: 'old', currency: 'EUR', current_period_start: ms('2027-01-01T00:00:00Z'), current_period_end: ms('2027-02-01T00:00:00Z'), started_at: ms('2027-01-01T00:00:00Z'), short_id: 'shsold', status: 'active', collection: 'invoice', at: 1 }, 'subscription')
    await append('s-old', 1, 'SubscriptionCancelAtPeriodEndSet', { cancel_at_period_end: true, at: 2 }, 'subscription')
    expect((await json(await app.get('/api/plans/old'))).plan.charges).toMatchObject([{ draws_on_included: true, product_id: null }])
    await use('s-old', 'cpu', 5, 'a')
    at('2027-02-01T01:00:00Z')
    await close('s-old')
    expect(money(0)).toEqual([10])
    expect(await getSub('s-old')).toMatchObject({ status: 'canceled', ended_reason: 'canceled_at_period_end' })
  })
})
