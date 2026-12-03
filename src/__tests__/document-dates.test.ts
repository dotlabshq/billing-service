/**
 * billing-service 1.5.0, workspace ADR 0010: the dates of the invoices billing raises, a close run that never dates
 * backwards and what it does when invoice-service refuses all the same, and usage filed by `occurred_at`. The clock is
 * set per test (`Date` only). The fake invoice-service refuses an earlier date than its latest, as the real one does.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, finalizesSent, invoiceService, invoicesRaised, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: ReturnType<typeof fakeOrgService>

const CUSTOMERS = Object.fromEntries([1, 2, 3, 4].map((n) => [`cus_${n}`, { id: `cus_${n}`, name: `C${n}` }]))

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  at('2027-01-20T12:00:00Z')
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'owner' }, {}, CUSTOMERS)
})
afterEach(() => { restoreOrg(); vi.useRealTimers() })

const json = async <T = Record<string, any>>(res: Response) => (await res.json()) as T
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'billing-service', role: 'admin' })
const ms = (iso: string) => Date.parse(iso)
function at(iso: string) { vi.setSystemTime(new Date(iso)) }

async function plan(code: string, extra: Record<string, unknown> = {}) {
  const res = await app.post('/api/plans', { code, name: code, currency: 'EUR', base_amount_cents: 5000, ...extra })
  expect(res.status, code).toBe(201)
}
async function metered(code = 'std', extra: Record<string, unknown> = {}) {
  await app.post('/api/metrics', { code: 'calls', name: 'calls', aggregation: 'sum' })
  await plan(code, { charges: [{ metric_code: 'calls', unit_amount_cents: 2 }], ...extra })
}
async function subscribe(plan_id: string, extra: Record<string, unknown> = {}, customer_id = 'cus_1') {
  const res = await app.post('/api/subscriptions', { customer_id, plan_id, ...extra })
  const body = await json(res)
  expect(res.status, JSON.stringify(body)).toBe(201)
  return { ...body.subscription, warning: body.warning as string | undefined }
}
const getSub = async (id: string) => (await json(await app.get(`/api/subscriptions/${id}`))).subscription
const closeAll = async (body: Record<string, unknown> = {}) => (await json(await app.post('/api/close', body))).report
const close = (id: string, extra: Record<string, unknown> = {}) => closeAll({ subscription_id: id, ...extra })
const use = (subscription_id: string, transaction_id: string, extra: Record<string, unknown> = {}) =>
  app.post('/api/usage', { subscription_id, metric_code: 'calls', quantity: 10, transaction_id, ...extra })
const usageOf = async (id: string, query = '') => (await json(await app.get(`/api/usage?subscription=${id}${query}`))).usage as Array<Record<string, any>>
const markers = async () => (await raw().query('closes', {})).rows as Array<Record<string, any>>
const dates = () => finalizesSent.map((f) => f['document_date'])
const refused = async (res: Response, status: number, code: string) => {
  const body = await json(res)
  expect([res.status, body.error], JSON.stringify(body)).toEqual([status, code])
  return body
}

describe('the dates of the invoices billing raises', () => {
  it('a period close: the period\'s last day; the due date as a day', async () => {
    await plan('std')
    const anchored = await subscribe('std', { billing_anchor_day: 1 })
    const rolling = await subscribe('std', {}, 'cus_2')
    at('2027-02-25T09:00:00Z')
    const r = await closeAll({ due_date: '2027-03-10' })
    expect(r.closed.map((c: any) => [c.subscription_id, c.display_number])).toEqual([[anchored.id, '1'], [rolling.id, '2']])
    expect(finalizesSent).toEqual([{ document_date: '2027-01-31', due_date: '2027-03-10' }, { document_date: '2027-02-20', due_date: '2027-03-10' }])
  })

  it('`due_at` (the old spelling) is read as its day; not with `due_date`; a due date before the invoice\'s date drafts nothing', async () => {
    await plan('std')
    const s = await subscribe('std')
    at('2027-02-25T09:00:00Z')
    await refused(await app.post('/api/close', { due_date: '2027-03-10', due_at: 1 }), 400, 'bad_request')
    await refused(await app.post('/api/close', { due_date: '2027-02-30' }), 400, 'invalid_document_date')
    const early = await close(s.id, { due_date: '2027-02-01' })
    expect(early.skipped[0]).toMatchObject({ reason: 'due_before_document_date', invoice_id: null })
    expect(invoicesRaised).toHaveLength(0)
    expect(await markers()).toEqual([])
    await close(s.id, { due_at: ms('2027-03-10T23:00:00Z') })
    expect(finalizesSent).toEqual([{ document_date: '2027-02-20', due_date: '2027-03-10' }])
  })

  it('a forced close before the period ended is dated today, not a day to come', async () => {
    await plan('std')
    const s = await subscribe('std')
    at('2027-01-25T09:00:00Z')
    await close(s.id, { force: true })
    expect(dates()).toEqual(['2027-01-25'])
  })

  it('the fee in advance: the period\'s first day; the close after it: the closed period\'s last day', async () => {
    await plan('adv', { bill_base: 'advance' })
    const s = await subscribe('adv', { billing_anchor_day: 1 })
    at('2027-02-01T08:00:00Z')
    await close(s.id)
    expect(dates()).toEqual(['2027-01-20', '2027-01-31'])
  })

  it('an immediate cancel: ended periods their last day, then the cancel day', async () => {
    await plan('std')
    const s = await subscribe('std')
    at('2027-03-05T09:00:00Z')
    expect((await app.post(`/api/subscriptions/${s.id}/cancel`, {})).status).toBe(200)
    expect(dates()).toEqual(['2027-02-20', '2027-03-05'])
  })

  it('the expanded invoice list answers display_number', async () => {
    await plan('std')
    const s = await subscribe('std')
    at('2027-02-25T09:00:00Z')
    await close(s.id)
    const rows = (await json(await app.get(`/api/subscriptions/${s.id}/invoices?expand=invoice`))).invoices
    expect(rows[0]).toMatchObject({ display_number: '1', number_text: '1', number: 1 })
  })
})

describe('a close run never dates backwards', () => {
  it('closes every ended period of every subscription, oldest first', async () => {
    await plan('std')
    const a = await subscribe('std') // 20th to 20th
    at('2027-02-05T12:00:00Z')
    const b = await subscribe('std', {}, 'cus_2') // 5th to 5th
    at('2027-04-25T12:00:00Z')
    const r = await closeAll()
    expect(dates()).toEqual(['2027-02-20', '2027-03-05', '2027-03-20', '2027-04-05', '2027-04-20'])
    expect(r.closed.map((c: any) => c.subscription_id)).toEqual([a.id, b.id, a.id, b.id, a.id])
    expect(r.skipped).toEqual([])
    expect((await getSub(a.id)).current_period_start).toBe(ms('2027-04-20T12:00:00Z'))
    expect((await getSub(b.id)).current_period_start).toBe(ms('2027-04-05T12:00:00Z'))
    expect((await closeAll()).closed).toEqual([])
  })

  it('an `as_of` ahead of the clock reaches one period that has not ended, no more', async () => {
    await plan('std')
    await subscribe('std')
    const r = await closeAll({ as_of: ms('2028-01-01T00:00:00Z') })
    expect(r.closed).toHaveLength(1)
    expect(dates()).toEqual(['2027-01-20'])
  })

  it('a fee in a new currency takes its own turn, after every period ending before the next one starts', async () => {
    await plan('eur')
    await plan('usd', { currency: 'USD', bill_base: 'advance' })
    const a = await subscribe('eur', { billing_anchor_day: 1 })
    await subscribe('eur', { billing_anchor_day: 1 }, 'cus_2')
    expect((await app.post(`/api/subscriptions/${a.id}/plan`, { plan_id: 'usd' })).status).toBe(200)
    at('2027-02-02T08:00:00Z')
    const r = await closeAll()
    expect(r.skipped).toEqual([])
    expect(dates()).toEqual(['2027-01-31', '2027-01-31', '2027-02-01'])
    expect(await getSub(a.id)).toMatchObject({ plan_code: 'usd', current_period_start: ms('2027-02-01T00:00:00Z') })
  })
})

describe('409 date_before_series', () => {
  it('stops that subscription with the reason: no marker, no roll, one attempt a run; the others are closed', async () => {
    await plan('std')
    const a = await subscribe('std') // ends 02-20
    at('2027-02-05T12:00:00Z')
    const b = await subscribe('std', {}, 'cus_2') // ends 03-05
    at('2027-03-25T12:00:00Z')
    invoiceService.latest_date = '2027-03-01' // somebody else numbered an invoice of the series on 1 March
    const r = await closeAll()
    expect(r.closed.map((c: any) => c.subscription_id)).toEqual([b.id])
    expect(r.skipped).toHaveLength(1)
    expect(r.skipped[0]).toMatchObject({ subscription_id: a.id, status: 'skipped', reason: 'date_before_series', invoice_id: null, total_cents: 0, period: a.current_period_start })
    expect(r.skipped[0].message).toMatch(/nothing invoiced.*dated 2027-03-01.*draft inv_1 is left/s)
    expect(finalizesSent).toHaveLength(2) // a once, b once
    expect((await markers()).map((m) => m['subscription_id'])).toEqual([b.id])
    expect((await getSub(a.id)).current_period_start).toBe(a.current_period_start)
    // the next run asks once more and says the same (b is not due again yet)
    const again = await closeAll()
    expect(again.skipped.map((c: any) => c.reason).sort()).toEqual(['date_before_series', 'not_due'])
    expect(finalizesSent).toHaveLength(3)
  })

  it('a stuck period of a plan billed in arrears is closed once an invoice issued elsewhere is attached to it', async () => {
    await plan('std')
    const a = await subscribe('std')
    at('2027-03-01T12:00:00Z')
    invoiceService.latest_date = '2027-03-01'
    expect((await close(a.id)).skipped[0].reason).toBe('date_before_series')
    invoiceService.book.set('by_hand', { id: 'by_hand', status: 'finalized', customer_id: 'cus_1', currency: 'EUR', total_cents: 5000, number: 2, number_text: '2', payment_status: 'unpaid' })
    expect((await app.post(`/api/subscriptions/${a.id}/invoices`, { invoice_id: 'by_hand', period_start: a.current_period_start })).status).toBe(201)
    expect((await close(a.id)).closed[0]).toMatchObject({ reason: 'invoice_attached', total_cents: 0 })
    expect((await getSub(a.id)).current_period_start).toBe(a.current_period_end)
  })

  it('an immediate cancel is refused with it, and nothing is canceled', async () => {
    await plan('std')
    const s = await subscribe('std')
    at('2027-03-05T09:00:00Z')
    invoiceService.latest_date = '2027-03-01'
    const body = await refused(await app.post(`/api/subscriptions/${s.id}/cancel`, {}), 409, 'date_before_series')
    expect(body.message).toMatch(/^Nothing was canceled/)
    expect((await getSub(s.id)).status).toBe('active')
    expect(await markers()).toEqual([])
  })

  it('a first fee dated before the series: the subscription stands with a warning', async () => {
    await plan('adv', { bill_base: 'advance' })
    invoiceService.latest_date = '2027-01-15'
    const s = await subscribe('adv', { start_date: '2026-12-01' }) // the current period began on 01-01
    expect(s.warning).toMatch(/first fee was not invoiced/)
    expect(dates()).toEqual(['2027-01-01'])
  })

  it('a fee in a new currency refused: the closed period stays closed, the subscription moves on and that period\'s close bills the fee', async () => {
    await plan('eur')
    await plan('usd', { currency: 'USD', bill_base: 'advance' })
    const s = await subscribe('eur', { billing_anchor_day: 1 })
    await app.post(`/api/subscriptions/${s.id}/plan`, { plan_id: 'usd' })
    at('2027-02-02T08:00:00Z')
    // the close's own invoice (01-31) passes; then the series moves past 02-01
    const realFetch = globalThis.fetch
    let finalized = 0
    globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      const res = await realFetch(i, init)
      if (String(i).endsWith('/finalize') && ++finalized === 1) invoiceService.latest_date = '2027-02-02'
      return res
    }) as typeof fetch
    const r = await close(s.id)
    globalThis.fetch = realFetch
    expect(r.closed).toHaveLength(1)
    expect(r.skipped[0]).toMatchObject({ reason: 'date_before_series', period: ms('2027-02-01T00:00:00Z'), currency: 'USD' })
    expect((await raw().query('fees', {})).rows).toEqual([])
    expect(await getSub(s.id)).toMatchObject({ plan_code: 'usd', current_period_start: ms('2027-02-01T00:00:00Z') })
    at('2027-03-02T08:00:00Z')
    expect((await close(s.id)).closed[0]).toMatchObject({ total_cents: 10000, currency: 'USD' }) // February's fee and March's in advance
  })
})

describe('usage occurred_at', () => {
  async function calls() { await metered(); return subscribe('std') } // 01-20T12:00 to 02-20T12:00

  it('defaults to now; takes epoch ms or an ISO instant; GET answers it', async () => {
    const s = await calls()
    at('2027-01-25T10:00:00Z')
    expect((await json(await use(s.id, 'now'))).usage).toMatchObject({ occurred_at: ms('2027-01-25T10:00:00Z'), period: s.current_period_start })
    expect((await json(await use(s.id, 'ms', { occurred_at: ms('2027-01-21T00:00:00Z') }))).usage.occurred_at).toBe(ms('2027-01-21T00:00:00Z'))
    expect((await json(await use(s.id, 'iso', { occurred_at: '2027-01-22T03:00:00+03:00' }))).usage.occurred_at).toBe(ms('2027-01-22T00:00:00Z'))
    for (const bad of ['2027-01-22', '2027-01-22T00:00:00', '2027-02-30T00:00:00Z', 'yesterday', 1.5, -1]) {
      await refused(await use(s.id, 'bad', { occurred_at: bad }), 400, 'bad_occurred_at')
    }
    await refused(await use(s.id, 'before', { occurred_at: s.started_at - 1 }), 400, 'occurred_before_start')
    expect(await usageOf(s.id)).toHaveLength(3)
  })

  it('the future is refused beyond five minutes of clock skew', async () => {
    const s = await calls()
    expect((await use(s.id, 'a', { occurred_at: Date.now() + 5 * 60_000 })).status).toBe(201)
    await refused(await use(s.id, 'b', { occurred_at: Date.now() + 5 * 60_000 + 1 }), 400, 'occurred_at_in_future')
  })

  it('chooses the period by when it happened: an ended one not yet closed, and the ones after it', async () => {
    const s = await calls()
    at('2027-03-25T12:00:00Z') // two periods have ended, neither is closed
    expect((await json(await use(s.id, 'jan', { occurred_at: '2027-02-01T00:00:00Z' }))).usage.period).toBe(s.current_period_start)
    expect((await json(await use(s.id, 'feb', { occurred_at: s.current_period_end }))).usage.period).toBe(s.current_period_end)
    expect((await json(await use(s.id, 'mar'))).usage.period).toBe(ms('2027-03-20T12:00:00Z'))
    const r = await closeAll()
    expect(r.closed.map((c: any) => c.total_cents)).toEqual([5020, 5020])
    expect((await getSub(s.id)).current_period_start).toBe(ms('2027-03-20T12:00:00Z'))
  })

  it('a closed period refuses; a retry of what was recorded before the close is still a no-op', async () => {
    const s = await calls()
    expect((await use(s.id, 'one', { occurred_at: s.current_period_start })).status).toBe(201)
    at('2027-02-21T12:00:00Z')
    await close(s.id)
    const body = await refused(await use(s.id, 'late', { occurred_at: '2027-02-01T00:00:00Z' }), 409, 'period_closed')
    expect(body.period_start).toBe(s.current_period_end)
    expect((await use(s.id, 'one', { occurred_at: s.current_period_start })).status).toBe(201)
    expect((await use(s.id, 'new', { occurred_at: s.current_period_end })).status).toBe(201)
    expect(await usageOf(s.id)).toHaveLength(2)
  })

  it('a period closed by force before its end takes nothing more', async () => {
    const s = await calls()
    await close(s.id, { force: true })
    await refused(await use(s.id, 'x'), 409, 'period_closed')
    at('2027-02-21T12:00:00Z') // ended, the marker is there, not rolled yet
    await refused(await use(s.id, 'y', { occurred_at: '2027-02-01T00:00:00Z' }), 409, 'period_closed')
    expect((await json(await use(s.id, 'z'))).usage.period).toBe(s.current_period_end)
  })

  it('nothing is filed after the end of a subscription set to cancel there', async () => {
    const s = await calls()
    await app.post(`/api/subscriptions/${s.id}/cancel`, { at_period_end: true })
    at('2027-02-21T12:00:00Z')
    await refused(await use(s.id, 'after'), 409, 'subscription_ended')
    expect((await use(s.id, 'within', { occurred_at: '2027-02-01T00:00:00Z' })).status).toBe(201)
  })

  it('a provider-collected one takes what happened since its current period began', async () => {
    await metered()
    const s = await subscribe('std', { collection: 'provider' })
    at('2027-04-01T00:00:00Z')
    expect((await json(await use(s.id, 'a'))).usage.period).toBe(s.current_period_start)
    await refused(await use(s.id, 'b', { occurred_at: s.current_period_start - 10 * 60_000 }), 409, 'period_closed')
  })

  it('from / to compare occurred_at; a reading from before 1.5.0 reads as, and is filtered by, when it was recorded', async () => {
    const s = await calls()
    await raw().append('u-old', 0, [{ type: 'UsageRecorded', streamId: 'u-old', actor: 'test', payload: {
      subscription_id: s.id, metric_code: 'calls', quantity: 1, period: s.current_period_start, transaction_id: 'old', at: ms('2027-01-23T10:00:00Z'),
    } }], { streamType: 'usage' })
    at('2027-01-30T12:00:00Z')
    await use(s.id, 'a', { occurred_at: '2027-01-21T00:00:00Z' })
    await use(s.id, 'b', { occurred_at: '2027-01-24T23:59:59.999Z' })
    await use(s.id, 'c', { occurred_at: '2027-01-25T00:00:00Z' })
    const txns = async (q: string) => (await usageOf(s.id, q)).map((u) => u['transaction_id']).sort()
    expect((await usageOf(s.id)).find((u) => u['transaction_id'] === 'old')).toMatchObject({ occurred_at: ms('2027-01-23T10:00:00Z'), created_at: ms('2027-01-23T10:00:00Z') })
    expect(await txns('&from=2027-01-22&to=2027-01-24')).toEqual(['b', 'old'])
    expect(await txns('&from=2027-01-25')).toEqual(['c'])
    expect(await txns('&to=2027-01-23T09:00:00Z')).toEqual(['a'])
    expect(await txns(`&from=${ms('2027-01-24T00:00:00Z')}&period=${s.current_period_start}&limit=10`)).toEqual(['b', 'c'])
    await refused(await app.get(`/api/usage?subscription=${s.id}&from=soon`), 400, 'bad_from')
    await refused(await app.get(`/api/usage?subscription=${s.id}&from=2027-01-25&to=2027-01-24`), 400, 'bad_range')
  })
})
