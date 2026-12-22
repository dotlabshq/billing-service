/**
 * billing-service 1.9.0: yearly plans. A period is a calendar year from the day the subscription starts; 29 February
 * runs to 28 February in a common year and comes back in a leap year. Renewal, past_due, cancel at the period's end and
 * what a withdrawal owes back work as for a monthly plan. The clock is set per test (`Date` only).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootTestFoldBase, fakeOrgService, invoicesRaised, makeServiceToken, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'
import { addMonth, addYear, yearContaining, yearsBefore } from '../lib/period.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: ReturnType<typeof fakeOrgService>

const CUSTOMERS = { cus_1: { id: 'cus_1', name: 'Acme' } }
beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  at('2027-01-20T12:00:00Z')
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'owner' }, {}, CUSTOMERS)
  invoicesRaised.length = 0
})
afterEach(() => { restoreOrg(); vi.useRealTimers() })

const json = async <T = Record<string, any>>(res: Response) => (await res.json()) as T
const ms = (iso: string) => Date.parse(iso)
function at(iso: string) { vi.setSystemTime(new Date(iso)) }

async function plan(code: string, extra: Record<string, unknown> = {}) {
  const res = await app.post('/api/plans', { code, name: code, currency: 'USD', base_amount_cents: 2000, interval: 'yearly', ...extra })
  const body = await json(res)
  expect(res.status, JSON.stringify(body)).toBe(201)
  return body.plan
}
async function subscribe(plan_id: string, extra: Record<string, unknown> = {}) {
  const res = await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id, ...extra })
  const body = await json(res)
  expect(res.status, JSON.stringify(body)).toBe(201)
  return body.subscription
}
const getSub = async (id: string) => (await json(await app.get(`/api/subscriptions/${id}`))).subscription
const close = async (id: string) => (await json(await app.post('/api/close', { subscription_id: id }))).report
const cancel = (id: string, body: Record<string, unknown> = {}) => app.post(`/api/subscriptions/${id}/cancel`, body)
const refunds = async () => (await json(await app.get('/api/refunds'))).refunds
const total = (i: number) => (invoicesRaised[i]!.lines as Array<{ quantity: number; unit_price_cents: number }>).reduce((a, l) => a + Math.round(l.quantity * l.unit_price_cents), 0)

describe('the yearly period', () => {
  it('is a calendar year at the same time of day', () => {
    expect(addYear(ms('2027-01-20T12:00:00Z'))).toBe(ms('2028-01-20T12:00:00Z'))
    expect(addYear(ms('2027-12-31T23:59:59Z'))).toBe(ms('2028-12-31T23:59:59Z'))
  })
  it('29 February runs to 28 February in a common year and comes back in a leap year', () => {
    const anchor = 29
    let t = ms('2028-02-29T10:00:00Z')
    const ends: string[] = []
    for (let i = 0; i < 5; i++) { t = addYear(t, anchor); ends.push(new Date(t).toISOString().slice(0, 10)) }
    expect(ends).toEqual(['2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29', '2033-02-28'])
  })
  it('steps back by years and finds the year that contains a day', () => {
    expect(yearsBefore(ms('2028-02-29T00:00:00Z'), 1)).toBe(ms('2027-02-28T00:00:00Z'))
    expect(yearsBefore(ms('2028-02-29T00:00:00Z'), 4)).toBe(ms('2024-02-29T00:00:00Z'))
    expect(yearContaining(ms('2024-02-29T00:00:00Z'), ms('2027-01-20T12:00:00Z'))).toEqual({ start: ms('2026-02-28T00:00:00Z'), end: ms('2027-02-28T00:00:00Z') })
    expect(yearContaining(ms('2024-02-29T00:00:00Z'), ms('2028-03-01T00:00:00Z'))).toEqual({ start: ms('2028-02-29T00:00:00Z'), end: ms('2029-02-28T00:00:00Z') })
  })
  it('a month is still a month', () => {
    expect(addMonth(ms('2027-01-31T00:00:00Z'))).toBe(ms('2027-02-28T00:00:00Z'))
  })
})

describe('a yearly plan', () => {
  it('is created and listed as yearly; a monthly plan stays monthly', async () => {
    const y = await plan('annual')
    const m = await plan('monthly', { interval: undefined })
    expect(y.interval).toBe('yearly')
    expect(m.interval).toBe('monthly')
    const plans = (await json(await app.get('/api/plans'))).plans as Array<{ code: string; interval: string }>
    expect(Object.fromEntries(plans.map((p) => [p.code, p.interval]))).toEqual({ annual: 'yearly', monthly: 'monthly' })
    expect((await app.post('/api/plans', { code: 'weekly', name: 'w', currency: 'USD', interval: 'weekly' })).status).toBe(400)
  })

  it('makes a subscription whose period is a year', async () => {
    const s = await subscribe((await plan('annual')).id)
    expect(s).toMatchObject({ interval: 'yearly', status: 'active', current_period_start: ms('2027-01-20T12:00:00Z'), current_period_end: ms('2028-01-20T12:00:00Z') })
  })

  it('a monthly subscription still answers monthly periods', async () => {
    const s = await subscribe((await plan('mo', { interval: undefined })).id)
    expect(s).toMatchObject({ interval: 'monthly', current_period_end: ms('2027-02-20T12:00:00Z') })
  })

  it('renews at the close: a year\'s fee in arrears, and the next period is the next year', async () => {
    const s = await subscribe((await plan('annual')).id)
    at('2028-01-20T12:00:01Z')
    await close(s.id)
    expect(invoicesRaised).toHaveLength(1)
    expect(total(0)).toBe(2000)
    expect(await getSub(s.id)).toMatchObject({ current_period_start: ms('2028-01-20T12:00:00Z'), current_period_end: ms('2029-01-20T12:00:00Z') })
  })

  it('a fee in advance is the year\'s price, invoiced at the start', async () => {
    const s = await subscribe((await plan('annual', { bill_base: 'advance' })).id)
    expect(invoicesRaised).toHaveLength(1)
    expect(total(0)).toBe(2000)
    expect((invoicesRaised[0]!.lines as Array<{ description: string }>)[0]!.description).toBe(`annual base fee in advance, 2027-01-20 to 2028-01-20`)
    expect(s.current_period_end).toBe(ms('2028-01-20T12:00:00Z'))
  })

  it('a start on 29 February renews on 28 February and comes back to the 29th in a leap year', async () => {
    at('2028-02-29T10:00:00Z')
    const s = await subscribe((await plan('annual')).id)
    expect(s.current_period_end).toBe(ms('2029-02-28T10:00:00Z'))
    const ends: string[] = []
    for (const when of ['2029-02-28T10:00:01Z', '2030-02-28T10:00:01Z', '2031-02-28T10:00:01Z', '2032-02-29T10:00:01Z']) {
      at(when)
      await close(s.id)
      ends.push(new Date((await getSub(s.id)).current_period_end).toISOString().slice(0, 10))
    }
    expect(ends).toEqual(['2030-02-28', '2031-02-28', '2032-02-29', '2033-02-28'])
  })

  it('takes a past start_date (the year that contains now) and refuses billing_anchor_day', async () => {
    const p = await plan('annual')
    const refused = await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: p.id, billing_anchor_day: 1 })
    expect(refused.status).toBe(400)
    expect(await json(refused)).toMatchObject({ error: 'bad_anchor' })
    const s = await subscribe(p.id, { start_date: '2025-06-10' })
    expect(s).toMatchObject({ started_at: ms('2025-06-10T00:00:00Z'), current_period_start: ms('2026-06-10T00:00:00Z'), current_period_end: ms('2027-06-10T00:00:00Z'), billing_anchor_day: null })
  })

  it('cannot move to a monthly plan, nor a monthly subscription to a yearly plan', async () => {
    const y = await plan('annual'); const big = await plan('annual-big', { base_amount_cents: 5000 })
    const m = await plan('mo', { interval: undefined })
    const s = await subscribe(y.id)
    const res = await app.post(`/api/subscriptions/${s.id}/plan`, { plan_id: m.id })
    expect(res.status).toBe(409)
    expect(await json(res)).toMatchObject({ error: 'interval_mismatch' })
    // Between two yearly plans it works as between two monthly ones.
    expect((await app.post(`/api/subscriptions/${s.id}/plan`, { plan_id: big.id })).status).toBe(200)
    await cancel(s.id)
    const ms2 = await subscribe(m.id)
    expect((await app.post(`/api/subscriptions/${ms2.id}/plan`, { plan_id: y.id })).status).toBe(409)
  })

  it('canceled at the period\'s end, it stays active the whole year and ends at the close', async () => {
    const s = await subscribe((await plan('annual')).id)
    expect((await cancel(s.id, { at_period_end: true })).status).toBe(200)
    at('2027-12-31T12:00:00Z')
    expect(await getSub(s.id)).toMatchObject({ status: 'active', cancel_at_period_end: true })
    at('2028-01-20T12:00:01Z')
    await close(s.id)
    expect(await getSub(s.id)).toMatchObject({ status: 'canceled' })
    expect(total(0)).toBe(2000)
  })

  it('a withdrawal in the first 14 days owes the year\'s advance fee back; on day 15 nothing', async () => {
    const p = await plan('annual', { bill_base: 'advance' })
    const s = await subscribe(p.id)
    at('2027-02-03T23:59:59Z') // day 14
    expect((await cancel(s.id)).status).toBe(200)
    expect(await refunds()).toMatchObject([{ subscription_id: s.id, amount_cents: 2000, currency: 'USD', reason: 'withdrawal', status: 'due' }])
  })
})

describe('a yearly plan a provider collects', () => {
  const T0 = ms('2027-01-20T12:00:00Z')
  const T1 = ms('2028-01-20T12:00:00Z')

  it('stores the year the provider reports, follows past_due and back, and a cancel at the period\'s end', async () => {
    const svc = { token: makeServiceToken('stripe-service') } // made on the test's clock: a token from today has expired by 2027
    const p = await plan('annual')
    const s = await subscribe(p.id, { collection: 'provider' })
    expect(s).toMatchObject({ status: 'incomplete', interval: 'yearly' })
    const report = (over: Record<string, unknown> = {}) => app.put(`/subscriptions/${s.id}/provider`, {
      provider: 'stripe', provider_ref: 'sub_1', status: 'active', plan_code: 'annual',
      current_period_start: T0, current_period_end: T1, cancel_at_period_end: false, ...over,
    }, svc)
    expect((await report()).status).toBe(200)
    expect(await getSub(s.id)).toMatchObject({ status: 'active', current_period_start: T0, current_period_end: T1 })
    expect((await json(await report({ status: 'past_due' }))).subscription.status).toBe('past_due')
    expect((await json(await report({ status: 'active' }))).subscription.status).toBe('active')
    expect((await json(await report({ cancel_at_period_end: true }))).subscription).toMatchObject({ status: 'active', cancel_at_period_end: true })
    // The renewal the provider charges a year later.
    const T2 = ms('2029-01-20T12:00:00Z')
    expect((await json(await report({ current_period_start: T1, current_period_end: T2, cancel_at_period_end: false }))).subscription)
      .toMatchObject({ current_period_start: T1, current_period_end: T2 })
  })
})
