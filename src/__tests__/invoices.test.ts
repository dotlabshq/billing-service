/**
 * billing-service 1.3.0: a subscription's invoices (list, attach, metadata on what billing raises), the month-end clamp
 * and paged lists. The clock is set per test (`Date` only).
 */
import { createHash } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, invoiceService, invoicesRaised, makeServiceToken, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'
import { addMonth } from '../store.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: () => void

const arrange = (role = 'owner') => fakeOrgService({ [orgId]: role }, {}, { cus_1: { id: 'cus_1', name: 'Acme' }, cus_2: { id: 'cus_2', name: 'Globex' } })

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
function at(iso: string) { vi.setSystemTime(new Date(iso)) }

async function subscribed(customer_id = 'cus_1') {
  await app.post('/api/plans', { code: 'std', name: 'Std', currency: 'EUR', base_amount_cents: 5000 })
  const res = await app.post('/api/subscriptions', { customer_id, plan_id: 'std' })
  expect(res.status).toBe(201)
  return (await json(res)).subscription
}
const getSub = async (id: string) => (await json(await app.get(`/api/subscriptions/${id}`))).subscription
const close = async (id: string, extra: Record<string, unknown> = {}) => (await json(await app.post('/api/close', { subscription_id: id, ...extra }))).report
const invoices = async (id: string, query = '') => (await json(await app.get(`/api/subscriptions/${id}/invoices${query}`))).invoices
const attach = (sub: string, invoice_id: string, period_start: unknown, o?: { token?: string }) =>
  app.post(`/api/subscriptions/${sub}/invoices`, { invoice_id, period_start }, o)
const held = (id: string, over: Record<string, unknown> = {}) =>
  invoiceService.book.set(id, { id, status: 'finalized', customer_id: 'cus_1', currency: 'EUR', total_cents: 4200, number: 77, number_text: 'BSF2026000000077', payment_status: 'paid', ...over })

/** A subscription made before 1.3.0, with a period it closed then (no `period_end` on the close). */
async function fromBefore() {
  const append = (stream: string, type: string, payload: Record<string, unknown>, streamType: string) =>
    raw().append(stream, 0, [{ type, streamId: stream, actor: 'test', payload }], { streamType })
  await append('p-old', 'PlanCreated', { code: 'old', name: 'Old', currency: 'EUR', interval: 'monthly', base_amount_cents: 1000, charges: '[]', short_id: 'shpold', at: 1 }, 'plan')
  const started = ms('2026-10-31T10:00:00Z'), start = ms('2026-12-31T10:00:00Z'), end = ms('2027-01-31T10:00:00Z')
  await append('s-old', 'SubscriptionCreated', { customer_id: 'cus_1', customer_name: 'Acme', plan_id: 'p-old', plan_code: 'old', currency: 'EUR', current_period_start: start, current_period_end: end, started_at: started, short_id: 'shsold', status: 'active', collection: 'invoice', at: 1 }, 'subscription')
  await append(createHash('sha256').update(`close:s-old:${started}`).digest('hex'), 'PeriodClosed', { subscription_id: 's-old', period: started, invoice_id: 'inv_old', total_cents: 1000, currency: 'EUR', at: 2 }, 'close')
  return { started, start, end }
}

describe('the month-end clamp', () => {
  it('clamps to the last day and comes back to the cycle\'s own day', () => {
    const jan = ms('2027-01-31T09:30:00Z')
    const feb = addMonth(jan, 31), mar = addMonth(feb, 31)
    expect([feb, mar, addMonth(mar, 31)]).toEqual([ms('2027-02-28T09:30:00Z'), ms('2027-03-31T09:30:00Z'), ms('2027-04-30T09:30:00Z')])
    expect(addMonth(ms('2028-01-31T00:00:00Z'), 31)).toBe(ms('2028-02-29T00:00:00Z'))
    expect(addMonth(ms('2027-12-15T00:00:00Z'), 15)).toBe(ms('2028-01-15T00:00:00Z'))
    // one that had already overflowed into March stays on that day rather than jumping
    expect(addMonth(ms('2027-03-03T09:30:00Z'), 31)).toBe(ms('2027-04-03T09:30:00Z'))
  })

  it('a subscription made on Jan 31 rolls Feb 28 → Mar 31', async () => {
    at('2027-01-31T12:00:00Z')
    const s = await subscribed()
    expect(s.current_period_end).toBe(ms('2027-02-28T12:00:00Z'))
    at('2027-02-28T13:00:00Z')
    await close(s.id)
    expect(await getSub(s.id)).toMatchObject({ current_period_start: ms('2027-02-28T12:00:00Z'), current_period_end: ms('2027-03-31T12:00:00Z') })
  })
})

describe('invoices billing raises', () => {
  it('say which subscription and period they are for, and are listed with where the period ends', async () => {
    const s = await subscribed()
    at('2027-02-20T13:00:00Z')
    await close(s.id)
    expect(invoicesRaised[0]!.metadata).toEqual({ billing_subscription_id: s.id, billing_period_start: s.current_period_start, billing_period_end: s.current_period_end })
    expect(await invoices(s.id)).toEqual([{ period_start: s.current_period_start, period_end: s.current_period_end, invoice_id: 'inv_1', total_cents: 5000, currency: 'EUR', kind: 'close' }])
  })

  it('a close that raised nothing is not a row', async () => {
    await app.post('/api/plans', { code: 'free', name: 'Free', currency: 'EUR' })
    const s = (await json(await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: 'free' }))).subscription
    await close(s.id, { force: true })
    expect(await invoices(s.id)).toEqual([])
  })
})

describe('attaching an invoice issued elsewhere', () => {
  it('takes a period by date or by its start, once; the close then raises none and the next period is billed', async () => {
    const s = await subscribed()
    held('by_hand'); held('second')
    const res = await attach(s.id, 'by_hand', '2027-01-20')
    expect(res.status).toBe(201)
    expect((await json(res)).invoice).toEqual({ period_start: s.current_period_start, period_end: s.current_period_end, invoice_id: 'by_hand', total_cents: 4200, currency: 'EUR', kind: 'attached' })
    const again = await attach(s.id, 'second', s.current_period_start)
    expect(again.status).toBe(409)
    expect((await json(again)).error).toBe('period_already_invoiced')

    expect((await json(await app.get(`/api/subscriptions/${s.id}/rating`))).rating).toMatchObject({ invoice_attached: true, total_cents: 0 })
    at('2027-02-20T13:00:00Z')
    expect((await close(s.id)).closed[0]).toMatchObject({ invoice_id: null, total_cents: 0, reason: 'invoice_attached' })
    expect(invoicesRaised).toHaveLength(0)
    expect((await attach(s.id, 'second', s.current_period_start)).status).toBe(409) // closed now, and still taken

    at('2027-03-20T13:00:00Z')
    expect((await close(s.id)).closed[0]).toMatchObject({ total_cents: 5000 })
    expect((await invoices(s.id)).map((i: any) => [i.kind, i.invoice_id])).toEqual([['close', 'inv_1'], ['attached', 'by_hand']])
  })

  it('a period billing already invoiced is refused', async () => {
    const s = await subscribed()
    held('by_hand')
    await close(s.id, { force: true })
    const res = await attach(s.id, 'by_hand', s.current_period_start)
    expect(res.status).toBe(409)
    expect((await json(res)).error).toBe('period_already_invoiced')
  })

  it('refuses a draft, a void, another customer\'s and an unknown invoice, and a period there is none of', async () => {
    const s = await subscribed()
    held('draft', { status: 'draft' }); held('void', { status: 'void' }); held('theirs', { customer_id: 'cus_2' }); held('fine')
    for (const [id, status, error] of [['draft', 409, 'invoice_is_draft'], ['void', 409, 'invoice_void'], ['theirs', 409, 'invoice_customer_mismatch'], ['ghost', 404, 'invoice_not_found']] as const) {
      const res = await attach(s.id, id, s.current_period_start)
      expect(res.status, id).toBe(status)
      expect((await json(res)).error).toBe(error)
    }
    for (const bad of ['2022-01-19', '2027-02-20', '2027-01-32', '2026-02-30', 5]) {
      const res = await attach(s.id, 'fine', bad)
      expect(res.status, String(bad)).toBe(400)
      expect(await json(res)).toMatchObject({ error: 'unknown_period', period_starts: [s.current_period_start] })
    }
    expect((await attach(s.id, 'fine', 'January')).status).toBe(400)
    invoiceService.down = true
    expect((await attach(s.id, 'fine', s.current_period_start)).status).toBe(502)
    expect(await invoices(s.id)).toEqual([])
  })

  it('is billing.invoice.attach: not a member\'s, not a service\'s', async () => {
    const s = await subscribed()
    expect((await attach(s.id, 'fine', s.current_period_start, { token: makeServiceToken('stripe-service') })).status).toBe(403)
    restoreOrg(); restoreOrg = arrange('member')
    expect(await json(await attach(s.id, 'fine', s.current_period_start))).toMatchObject({ error: 'forbidden', permission: 'billing.invoice.attach' })
    expect(await invoices(s.id)).toEqual([])
  })
})

describe('attaching to a month before the subscription\'s first period', () => {
  const T = 'T12:00:00Z' // the time of day of the subscriptions made here

  it('takes it by date or by its start and lists it by period_start; a later close leaves it alone', async () => {
    const s = await subscribed() // Jan 20 → Feb 20
    held('nov', { total_cents: 100 }); held('dec', { total_cents: 200 }); held('now')
    // any date inside the month picks it
    const nov = await attach(s.id, 'nov', '2026-12-19')
    expect(nov.status).toBe(201)
    const novRow = { period_start: ms('2026-11-20' + T), period_end: ms('2026-12-20' + T), invoice_id: 'nov', total_cents: 100, currency: 'EUR', kind: 'attached' }
    expect((await json(nov)).invoice).toEqual(novRow)
    expect((await attach(s.id, 'now', s.current_period_start)).status).toBe(201)
    const dec = await attach(s.id, 'dec', ms('2026-12-20' + T))
    expect(dec.status).toBe(201)
    const decRow = { period_start: ms('2026-12-20' + T), period_end: s.current_period_start, invoice_id: 'dec', total_cents: 200, currency: 'EUR', kind: 'attached' }
    expect((await json(dec)).invoice).toEqual(decRow)
    const before = await invoices(s.id)
    expect(before.map((i: any) => i.invoice_id)).toEqual(['now', 'dec', 'nov'])
    expect(before.slice(1)).toEqual([decRow, novRow])

    at('2027-02-20T13:00:00Z')
    expect((await close(s.id)).closed[0]).toMatchObject({ period: s.current_period_start, reason: 'invoice_attached' })
    at('2027-03-20T13:00:00Z')
    expect((await close(s.id)).closed[0]).toMatchObject({ total_cents: 5000 })
    expect(invoicesRaised).toHaveLength(1)
    const after = await invoices(s.id)
    expect(after.map((i: any) => [i.kind, i.invoice_id])).toEqual([['close', 'inv_1'], ['attached', 'now'], ['attached', 'dec'], ['attached', 'nov']])
    expect(after.slice(2)).toEqual([decRow, novRow])
  })

  it('a second invoice for the same month is 409, however it is named; the same checks hold', async () => {
    const s = await subscribed()
    held('first'); held('second'); held('draft', { status: 'draft' }); held('void', { status: 'void' }); held('theirs', { customer_id: 'cus_2' })
    for (const [id, status, error] of [['draft', 409, 'invoice_is_draft'], ['void', 409, 'invoice_void'], ['theirs', 409, 'invoice_customer_mismatch'], ['ghost', 404, 'invoice_not_found']] as const) {
      const res = await attach(s.id, id, '2026-12-20')
      expect(res.status, id).toBe(status)
      expect((await json(res)).error).toBe(error)
    }
    expect((await attach(s.id, 'first', '2026-12-20')).status).toBe(201)
    for (const same of ['2026-12-20', '2027-01-19', ms('2026-12-20' + T)]) {
      const res = await attach(s.id, 'second', same)
      expect(res.status, String(same)).toBe(409)
      expect((await json(res)).error).toBe('period_already_invoiced')
    }
    expect(await invoices(s.id)).toHaveLength(1)
  })

  it('goes back 60 months and no further, and says where it ends', async () => {
    const s = await subscribed()
    held('oldest'); held('older')
    const earliest = ms('2022-01-20' + T)
    for (const tooOld of ['2022-01-19', '2021-12-20', ms('2021-12-20' + T)]) {
      const res = await attach(s.id, 'older', tooOld)
      expect(res.status, String(tooOld)).toBe(400)
      const refusal = await json(res)
      expect(refusal).toMatchObject({ error: 'unknown_period', earliest_period_start: earliest, period_starts: [s.current_period_start] })
      expect(refusal.message).toContain('back to the one starting 2022-01-20')
    }
    // epoch ms is a start, never a moment inside a period
    expect((await attach(s.id, 'oldest', earliest + 1)).status).toBe(400)
    const res = await attach(s.id, 'oldest', earliest)
    expect(res.status).toBe(201)
    expect((await json(res)).invoice).toMatchObject({ period_start: earliest, period_end: ms('2022-02-20' + T) })
  })

  it('a Mar 31 start clamps going back through February and returns to the 31st', async () => {
    at('2027-03-31' + T)
    const s = await subscribed()
    const months = [['2027-02-28', '2027-03-31'], ['2027-01-31', '2027-02-28'], ['2026-12-31', '2027-01-31'], ['2024-02-29', '2024-03-31'], ['2024-01-31', '2024-02-29']] as const
    for (const [from, to] of months) {
      held(from)
      const res = await attach(s.id, from, ms(from + T))
      expect(res.status, from).toBe(201)
      expect((await json(res)).invoice).toMatchObject({ period_start: ms(from + T), period_end: ms(to + T) })
    }
    held('again')
    // Mar 30 is still in the period that starts Feb 28
    expect((await attach(s.id, 'again', '2027-03-30')).status).toBe(409)
  })

  it('counts from the first period of a subscription that has since closed and rolled', async () => {
    const { started } = await fromBefore() // started Oct 31, now in Dec 31 → Jan 31
    held('sep')
    const res = await attach('s-old', 'sep', '2026-10-15')
    expect(res.status).toBe(201)
    expect((await json(res)).invoice).toMatchObject({ period_start: ms('2026-09-30T10:00:00Z'), period_end: started })
  })
})

describe('the list', () => {
  it('expand=invoice reads number and payment status; with invoice-service down the rows still come, marked', async () => {
    const { started, start } = await fromBefore()
    held('inv_old'); held('by_hand', { number: 78, number_text: 'BSF2027000000078', payment_status: 'unpaid' })
    expect((await attach('s-old', 'by_hand', start)).status).toBe(201)
    const rows = await invoices('s-old', '?expand=invoice')
    expect(rows.map((r: any) => [r.invoice_id, r.number, r.number_text, r.payment_status])).toEqual([['by_hand', 78, 'BSF2027000000078', 'unpaid'], ['inv_old', 77, 'BSF2026000000077', 'paid']])
    expect(rows.map((r: any) => r.period_start)).toEqual([start, started])
    invoiceService.down = true
    const down = await app.get('/api/subscriptions/s-old/invoices?expand=invoice')
    expect(down.status).toBe(200)
    expect((await json(down)).invoices.map((i: any) => [i.invoice_id, i.invoice_unavailable, i.number])).toEqual([['by_hand', true, undefined], ['inv_old', true, undefined]])
    expect(await invoices('s-old')).toHaveLength(2)
  })

  it('refuses another expand, and an unknown subscription is 404', async () => {
    const s = await subscribed()
    expect((await app.get(`/api/subscriptions/${s.id}/invoices?expand=customer`)).status).toBe(400)
    expect((await app.get('/api/subscriptions/nope/invoices')).status).toBe(404)
  })
})

describe('events from before 1.3.0', () => {
  it('fold, list and close as before; only the roll uses the clamp', async () => {
    const { started, end } = await fromBefore()
    // a close that recorded no end shows the one it had then (setMonth: Oct 31 → Dec 1)
    expect(await invoices('s-old')).toEqual([{ period_start: started, period_end: ms('2026-12-01T10:00:00Z'), invoice_id: 'inv_old', total_cents: 1000, currency: 'EUR', kind: 'close' }])
    at('2027-01-31T11:00:00Z')
    expect((await close('s-old')).closed[0]).toMatchObject({ total_cents: 1000 })
    expect(await getSub('s-old')).toMatchObject({ current_period_start: end, current_period_end: ms('2027-02-28T10:00:00Z') })
  })
})

describe('paged lists', () => {
  /** Walk a list one row at a time by `next_offset`; the pages together are the unpaged list. */
  async function walk(path: string, key: string) {
    const join = path.includes('?') ? '&' : '?'
    const whole = await json(await app.get(path))
    expect(whole).not.toHaveProperty('next_offset') // unpaged answers are what they were
    const seen: any[] = []
    for (let offset: number | null = 0; offset !== null;) {
      const page: Record<string, any> = await json(await app.get(`${path}${join}limit=1&offset=${offset}`))
      expect(page[key].length).toBeLessThanOrEqual(1)
      seen.push(...page[key]); offset = page['next_offset']
    }
    expect(seen).toEqual(whole[key])
    return seen.length
  }

  it('metrics, plans, subscriptions, usage and a subscription\'s invoices', async () => {
    for (const code of ['aa', 'bb', 'cc']) {
      await app.post('/api/metrics', { code, name: code, aggregation: 'sum' })
      await app.post('/api/plans', { code, name: code, currency: 'EUR', base_amount_cents: 100 })
    }
    const s = (await json(await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: 'aa' }))).subscription
    await app.post('/api/subscriptions', { customer_id: 'cus_2', plan_id: 'bb' })
    for (const t of ['t1', 't2', 't3']) await app.post('/api/usage', { subscription_id: s.id, metric_code: 'aa', quantity: 1, transaction_id: t })
    at('2027-02-20T13:00:00Z'); await close(s.id)
    at('2027-03-20T13:00:00Z'); await close(s.id)
    expect(await walk('/api/metrics', 'metrics')).toBe(3)
    expect(await walk('/api/plans', 'plans')).toBe(3)
    expect(await walk('/api/subscriptions', 'subscriptions')).toBe(2)
    expect(await walk(`/api/usage?subscription=${s.id}`, 'usage')).toBe(3)
    expect(await walk(`/api/subscriptions/${s.id}/invoices`, 'invoices')).toBe(2)
    for (const bad of ['limit=0', 'limit=501', 'offset=-1', 'limit=x']) expect((await app.get(`/api/plans?${bad}`)).status, bad).toBe(400)
  })
})
