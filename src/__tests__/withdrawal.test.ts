/**
 * billing-service 1.4.0: who may cancel, what a withdrawal waives and records as owed back, undoing "cancel at period
 * end", and the limits against abuse. The clock is set per test (`Date` only).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, invoiceService, invoicesRaised, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'
import { cancelPolicy, DEFAULT_POLICY, type CancelPolicy } from '../lib/policy.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: ReturnType<typeof fakeOrgService>

const CUSTOMERS = { cus_1: { id: 'cus_1', name: 'Acme' }, cus_2: { id: 'cus_2', name: 'Globex' } }
const arrange = (role = 'owner') => fakeOrgService({ [orgId]: role }, {}, CUSTOMERS)
/** The caller from here on: a member, or back to an administrator. What was raised stays counted. */
function as(role: 'member' | 'owner') {
  const raised = [...invoicesRaised], book = [...invoiceService.book]
  restoreOrg(); restoreOrg = arrange(role)
  invoicesRaised.push(...raised); for (const [k, v] of book) invoiceService.book.set(k, v)
}
async function boot(policy?: Partial<CancelPolicy>) { app = await makeTestApp(fb, orgId, policy ? { ...DEFAULT_POLICY, ...policy } : undefined) }

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  at(START)
  orgId = newOrgId()
  await boot()
  restoreOrg = arrange()
})
afterEach(() => { restoreOrg(); vi.useRealTimers() })

const START = '2027-01-01T12:00:00Z'
/** `days` calendar days after the day of `START`: the last second of that day. */
const onDay = (days: number, from = '2027-01-01') => at(new Date(Date.parse(`${from}T23:59:59Z`) + days * 86_400_000).toISOString())
function at(iso: string) { vi.setSystemTime(new Date(iso)) }
const json = async <T = Record<string, any>>(res: Response) => (await res.json()) as T
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'billing-service', role: 'admin' })

async function plan(code: string, extra: Record<string, unknown> = {}) {
  const res = await app.post('/api/plans', { code, name: code, currency: 'EUR', base_amount_cents: 3100, ...extra })
  expect(res.status, code).toBe(201)
}
async function subscribe(plan_id: string, extra: Record<string, unknown> = {}, customer_id = 'cus_1') {
  const res = await app.post('/api/subscriptions', { customer_id, plan_id, ...extra })
  const body = await json(res)
  expect(res.status, JSON.stringify(body)).toBe(201)
  return body.subscription
}
const getSub = async (id: string) => (await json(await app.get(`/api/subscriptions/${id}`))).subscription
const close = async (id: string, extra: Record<string, unknown> = {}) => (await json(await app.post('/api/close', { subscription_id: id, ...extra }))).report
const cancel = (id: string, body: Record<string, unknown> = {}, o?: { token?: string }) => app.post(`/api/subscriptions/${id}/cancel`, body, o)
const resume = (id: string, o?: { token?: string }) => app.post(`/api/subscriptions/${id}/resume`, {}, o)
const refunds = async (query = '') => (await json(await app.get(`/api/refunds${query}`))).refunds
const total = (i: number) => (invoicesRaised[i]!.lines as Array<{ quantity: number; unit_price_cents: number }>).reduce((a, l) => a + Math.round(l.quantity * l.unit_price_cents), 0)
const use = (subscription_id: string, quantity: number, transaction_id: string) => app.post('/api/usage', { subscription_id, metric_code: 'compute', quantity, transaction_id })
const metered = async (extra: Record<string, unknown> = {}) => {
  await app.post('/api/metrics', { code: 'compute', name: 'compute', aggregation: 'sum' })
  await plan('std', { charges: [{ metric_code: 'compute', unit_amount_cents: 1 }], ...extra })
}

describe('who may cancel', () => {
  it('a member cancels at once on day 14, not on day 15; an administrator any time', async () => {
    await plan('std')
    const first = await subscribe('std')
    const second = await subscribe('std', {}, 'cus_2')
    as('member')
    onDay(15)
    const refused = await cancel(first.id)
    expect(refused.status).toBe(403)
    expect(await json(refused)).toMatchObject({ error: 'forbidden', permission: 'billing.subscription.manage' })
    expect((await getSub(first.id)).status).toBe('active')
    expect(invoicesRaised).toHaveLength(0)
    onDay(14)
    expect((await cancel(first.id)).status).toBe(200)
    as('owner'); onDay(200)
    expect((await cancel(second.id)).status).toBe(200)
  })

  it('a member may set cancel at period end at any time', async () => {
    await plan('std')
    const s = await subscribe('std', { start_date: '2026-03-10' })
    as('member')
    expect((await cancel(s.id, { at_period_end: true })).status).toBe(200)
    expect((await getSub(s.id)).cancel_at_period_end).toBe(true)
    expect((await cancel(s.id)).status).toBe(403)
  })

  it('the window counts from the start date, not from when billing was told', async () => {
    await plan('std')
    const old = await subscribe('std', { start_date: '2026-12-17' }) // 15 days before today
    const recent = await subscribe('std', { start_date: '2026-12-18' }, 'cus_2')
    as('member')
    expect((await cancel(old.id)).status).toBe(403)
    expect((await cancel(recent.id)).status).toBe(200)
  })

  it('a service token is not an administrator: inside the window only', async () => {
    await plan('std')
    const s = await subscribe('std')
    onDay(15)
    expect((await cancel(s.id, {}, { token: makeServiceToken('shop') })).status).toBe(403)
    onDay(2)
    expect((await cancel(s.id, {}, { token: makeServiceToken('shop') })).status).toBe(200)
  })

  it('an unpaid provider attempt is nobody\'s money: any subscriber ends it, any time', async () => {
    await plan('std')
    const s = await subscribe('std', { collection: 'provider' })
    onDay(60)
    expect((await cancel(s.id, { reason: 'checkout_expired' }, { token: makeServiceToken('stripe-service') })).status).toBe(200)
    expect(invoicesRaised).toHaveLength(0)
    expect(await refunds()).toEqual([])
  })

  it('BILLING_SELF_CANCEL_DAYS moves the window; 0 leaves a member none', async () => {
    await boot({ self_cancel_days: 30 })
    await plan('std')
    const s = await subscribe('std')
    as('member'); onDay(30)
    expect((await cancel(s.id)).status).toBe(200)
    await boot({ self_cancel_days: 0 })
    as('owner'); at(START)
    const t = await subscribe('std', {}, 'cus_2')
    as('member')
    expect((await cancel(t.id)).status).toBe(403)
  })
})

describe('what an immediate cancel charges and owes back', () => {
  it('arrears: no fee for the days used on day 14, the fee by days on day 15; usage is invoiced either way', async () => {
    await metered()
    const inside = await subscribe('std')
    const outside = await subscribe('std', {}, 'cus_2')
    await use(inside.id, 70, 'a'); await use(outside.id, 70, 'b')
    onDay(14)
    await cancel(inside.id)
    expect(total(0)).toBe(70)
    onDay(15)
    await cancel(outside.id)
    expect(total(1)).toBe(1600 + 70) // 16 of 31 days
    expect(await refunds()).toEqual([])
  })

  it('arrears with no usage inside the window: nothing is invoiced', async () => {
    await plan('std')
    const s = await subscribe('std')
    invoiceService.down = true
    expect((await cancel(s.id)).status).toBe(200)
    expect(invoicesRaised).toHaveLength(0)
  })

  it('usage the included amount covers is still not charged', async () => {
    await metered({ included_usage_cents: 100 })
    const s = await subscribe('std')
    await use(s.id, 130, 'a')
    await cancel(s.id)
    expect(total(0)).toBe(30)
  })

  it('advance: on day 14 the whole fee is recorded as due, with its invoice; billing moves no money', async () => {
    await plan('pro', { bill_base: 'advance' })
    const s = await subscribe('pro')
    onDay(14)
    expect((await cancel(s.id)).status).toBe(200)
    expect(invoicesRaised).toHaveLength(1) // the advance invoice only: no credit note, no second invoice
    expect(await refunds()).toEqual([{
      id: expect.any(String), subscription_id: s.id, customer_id: 'cus_1', period_start: s.current_period_start, invoice_id: 'inv_1', amount_cents: 3100, currency: 'EUR',
      reason: 'withdrawal', status: 'due', note: null, created_at: Date.now(), settled_at: null,
    }])
    const events = (await raw().readAll({ limit: 1000 })) as unknown as Array<{ type: string; actor: string; payload: Record<string, unknown> }>
    expect(events.find((e) => e.type === 'RefundDue')).toMatchObject({ actor: 'user:user-test-001', payload: { subscription_id: s.id, customer_id: 'cus_1', invoice_id: 'inv_1', amount_cents: 3100, currency: 'EUR', reason: 'withdrawal' } })
  })

  it('advance: on day 15 nothing is owed back', async () => {
    await plan('pro', { bill_base: 'advance' })
    const s = await subscribe('pro')
    onDay(15)
    await cancel(s.id)
    expect(await refunds()).toEqual([])
    expect(invoicesRaised).toHaveLength(1)
  })

  it('advance: after a roll-over inside the window it is the current period\'s fee, not the whole invoice', async () => {
    at('2027-01-30T12:00:00Z')
    await metered({ bill_base: 'advance' })
    const s = await subscribe('std', { billing_anchor_day: 1 })
    await use(s.id, 50, 'a')
    at('2027-02-01T01:00:00Z')
    await close(s.id) // 50 of usage and February's 3100
    await cancel(s.id)
    expect(await refunds()).toMatchObject([{ period_start: Date.parse('2027-02-01T00:00:00Z'), invoice_id: 'inv_2', amount_cents: 3100 }])
  })

  it('advance: a forced close\'s fee for the period that now never comes is owed back too', async () => {
    await plan('pro', { bill_base: 'advance' })
    const s = await subscribe('pro')
    await close(s.id, { force: true })
    await cancel(s.id)
    expect((await refunds()).map((r: any) => [r.period_start, r.amount_cents]).sort()).toEqual([[s.current_period_start, 3100], [s.current_period_end, 3100]])
  })

  it('advance with an overdue first period inside the window: no further fee, and the one invoiced is owed back', async () => {
    at('2027-01-30T12:00:00Z')
    await plan('pro', { bill_base: 'advance' })
    const s = await subscribe('pro', { billing_anchor_day: 1 })
    at('2027-02-03T12:00:00Z') // January's two days ran out without a close
    await cancel(s.id)
    expect(invoicesRaised).toHaveLength(1)
    expect(await refunds()).toMatchObject([{ amount_cents: 200 }]) // 2 of 31 days
  })

  it('at period end owes nothing back, and BILLING_REFUND_DAYS is its own window', async () => {
    await boot({ refund_days: 3 })
    await plan('pro', { bill_base: 'advance' })
    const a = await subscribe('pro')
    await cancel(a.id, { at_period_end: true })
    expect(await refunds()).toEqual([])
    const b = await subscribe('pro', {}, 'cus_2')
    onDay(4)
    as('member')
    expect((await cancel(b.id)).status).toBe(200) // still a member's to cancel, no longer refundable
    as('owner')
    expect(await refunds()).toEqual([])
  })
})

describe('once per customer per cooldown', () => {
  async function withdrawn(planExtra: Record<string, unknown> = { bill_base: 'advance' }) {
    await plan('pro', planExtra)
    const s = await subscribe('pro')
    as('member')
    expect((await cancel(s.id)).status).toBe(200)
    as('owner')
  }

  it('a later subscription inside it has no window: administrator only, nothing refundable, days used charged', async () => {
    await withdrawn()
    expect(await refunds()).toHaveLength(1)
    const again = await subscribe('pro')
    as('member')
    expect((await cancel(again.id)).status).toBe(403)
    as('owner')
    expect((await cancel(again.id)).status).toBe(200)
    expect(await refunds()).toHaveLength(1)
  })

  it('is per customer', async () => {
    await withdrawn()
    const other = await subscribe('pro', {}, 'cus_2')
    as('member')
    expect((await cancel(other.id)).status).toBe(200)
    as('owner')
    expect((await refunds()).map((r: any) => r.customer_id).sort()).toEqual(['cus_1', 'cus_2'])
  })

  it.each([[365, 403], [366, 200]])('a subscription started %i days after has the status %i for a member', async (days, status) => {
    await withdrawn({})
    at(new Date(Date.parse('2027-01-01T08:00:00Z') + days * 86_400_000).toISOString())
    const again = await subscribe('pro')
    as('member')
    expect((await cancel(again.id)).status).toBe(status)
  })

  it('in arrears the waived fee uses it up too: the next one pays for its days', async () => {
    await withdrawn({})
    expect(invoicesRaised).toHaveLength(0)
    const again = await subscribe('pro')
    onDay(1)
    await cancel(again.id)
    expect(total(0)).toBe(200) // 2 of 31 days
  })

  it('an administrator\'s cancel with a refund uses it up as well', async () => {
    await plan('pro', { bill_base: 'advance' })
    const s = await subscribe('pro')
    await cancel(s.id)
    const again = await subscribe('pro')
    as('member')
    expect((await cancel(again.id)).status).toBe(403)
  })

  it('canceling a free plan, or at period end, does not use it up', async () => {
    await plan('free', { base_amount_cents: 0 }); await plan('pro')
    const free = await subscribe('free')
    as('member')
    expect((await cancel(free.id)).status).toBe(200)
    as('owner')
    const ending = await subscribe('pro')
    await cancel(ending.id, { at_period_end: true })
    at('2027-02-01T13:00:00Z')
    await close(ending.id)
    const next = await subscribe('pro')
    as('member')
    expect((await cancel(next.id)).status).toBe(200)
  })

  it('BILLING_WITHDRAWAL_COOLDOWN_DAYS 0 is no cooldown', async () => {
    await boot({ withdrawal_cooldown_days: 0 })
    await withdrawn({})
    const again = await subscribe('pro')
    as('member')
    expect((await cancel(again.id)).status).toBe(200)
  })
})

describe('undoing cancel at period end', () => {
  it('a member undoes it before the period ends, and it goes on as before', async () => {
    await plan('std')
    const s = await subscribe('std')
    as('member')
    await cancel(s.id, { at_period_end: true, reason: 'maybe' })
    const res = await resume(s.id)
    expect(res.status).toBe(200)
    expect((await json(res)).subscription).toMatchObject({ status: 'active', cancel_at_period_end: false, ended_reason: null })
    expect((await resume(s.id)).status).toBe(200) // nothing to undo
    as('owner')
    at('2027-02-01T13:00:00Z')
    await close(s.id)
    expect(await getSub(s.id)).toMatchObject({ status: 'active', current_period_start: s.current_period_end })
    expect(total(0)).toBe(3100)
  })

  it('refuses once the period has ended, a canceled one, a provider-collected one and an unknown one', async () => {
    await plan('std')
    const s = await subscribe('std')
    await cancel(s.id, { at_period_end: true })
    at('2027-02-01T12:00:00Z')
    expect((await json(await resume(s.id))).error).toBe('period_ended')
    await close(s.id)
    expect((await json(await resume(s.id))).error).toBe('already_canceled')
    const p = await subscribe('std', { collection: 'provider' }, 'cus_2')
    expect((await json(await resume(p.id))).error).toBe('not_invoice_collected')
    expect((await resume('nope')).status).toBe(404)
    expect((await resume(p.id, { token: makeToken('user-test-001') })).status).toBe(409)
    as('owner')
    restoreOrg(); restoreOrg = arrange('viewer')
    expect((await resume(p.id)).status).toBe(403)
  })

  it('three changes a period, then 429 until the next one; an administrator is not limited nor counted', async () => {
    await plan('std')
    const s = await subscribe('std')
    const set = () => cancel(s.id, { at_period_end: true })
    as('member')
    expect((await set()).status).toBe(200)
    expect((await set()).status).toBe(200) // already so: not a change
    expect((await resume(s.id)).status).toBe(200)
    expect((await set()).status).toBe(200)
    const fourth = await resume(s.id)
    expect(fourth.status).toBe(429)
    expect((await json(fourth)).error).toBe('too_many_changes')
    expect((await getSub(s.id)).cancel_at_period_end).toBe(true)
    as('owner')
    expect((await resume(s.id)).status).toBe(200)
    expect((await set()).status).toBe(200)
    expect((await resume(s.id)).status).toBe(200)
    as('member')
    expect((await set()).status).toBe(429)
    as('owner')
    at('2027-02-01T13:00:00Z')
    await close(s.id) // a new period
    as('member')
    expect((await set()).status).toBe(200)
    expect((await resume(s.id)).status).toBe(200)
    expect((await set()).status).toBe(200)
    expect((await resume(s.id)).status).toBe(429)
  })

  it('BILLING_CANCEL_TOGGLES_PER_PERIOD sets the number; a service token is limited', async () => {
    await boot({ cancel_toggles_per_period: 1 })
    await plan('std')
    const s = await subscribe('std')
    const o = { token: makeServiceToken('shop') }
    expect((await cancel(s.id, { at_period_end: true }, o)).status).toBe(200)
    expect((await resume(s.id, o)).status).toBe(429)
  })
})

describe('refunds', () => {
  async function two() {
    await plan('pro', { bill_base: 'advance' })
    const a = await subscribe('pro')
    await cancel(a.id)
    at('2027-01-02T12:00:00Z')
    const b = await subscribe('pro', {}, 'cus_2')
    await cancel(b.id)
    return refunds()
  }

  it('lists newest first, by status and in pages; settling records the note once', async () => {
    const [second, first] = await two()
    expect([second.customer_id, first.customer_id]).toEqual(['cus_2', 'cus_1'])
    const res = await app.post(`/api/refunds/${first.id}/settle`, { note: 'bank ref 42' })
    expect(res.status).toBe(200)
    expect((await json(res)).refund).toEqual({ ...first, status: 'settled', note: 'bank ref 42', settled_at: Date.now() })
    expect((await json(await app.post(`/api/refunds/${first.id}/settle`, { note: 'again' }))).error).toBe('already_settled')
    expect((await refunds('?status=due')).map((r: any) => r.id)).toEqual([second.id])
    expect((await refunds('?status=settled')).map((r: any) => [r.id, r.note])).toEqual([[first.id, 'bank ref 42']])
    expect(await json(await app.get('/api/refunds?limit=1'))).toMatchObject({ refunds: [{ id: second.id }], next_offset: 1 })
    expect(await json(await app.get('/api/refunds?limit=1&offset=1'))).toMatchObject({ refunds: [{ id: first.id }], next_offset: null })
    expect((await app.get('/api/refunds?status=paid')).status).toBe(400)
    expect((await app.get('/api/refunds?limit=501')).status).toBe(400)
  })

  it('settle needs a note and a refund that is there', async () => {
    const [r] = await two()
    for (const body of [{}, { note: '' }, { note: '   ' }, { note: 'x'.repeat(1001) }]) expect((await app.post(`/api/refunds/${r.id}/settle`, body)).status).toBe(400)
    expect((await app.post('/api/refunds/nope/settle', { note: 'x' })).status).toBe(404)
  })

  it('are an administrator\'s: not a member\'s, a viewer\'s or a service\'s; another organization sees none', async () => {
    const [r] = await two()
    const service = { token: makeServiceToken('shop') }
    expect((await app.get('/api/refunds', service)).status).toBe(403)
    expect((await app.post(`/api/refunds/${r.id}/settle`, { note: 'x' }, service)).status).toBe(403)
    as('member')
    expect(await json(await app.get('/api/refunds'))).toMatchObject({ error: 'forbidden', permission: 'billing.refund.read' })
    expect(await json(await app.post(`/api/refunds/${r.id}/settle`, { note: 'x' }))).toMatchObject({ permission: 'billing.subscription.manage' })
    as('owner')
    expect((await refunds('?status=due'))).toHaveLength(2)
    orgId = newOrgId(); await boot(); as('owner')
    expect(await refunds()).toEqual([])
    expect((await app.post(`/api/refunds/${r.id}/settle`, { note: 'x' })).status).toBe(404)
  })
})

describe('the settings', () => {
  it('read non-negative whole numbers; anything else leaves the default', () => {
    expect(cancelPolicy(() => undefined)).toEqual({ self_cancel_days: 14, refund_days: 14, withdrawal_cooldown_days: 365, cancel_toggles_per_period: 3 })
    const env: Record<string, string> = { BILLING_SELF_CANCEL_DAYS: '7', BILLING_REFUND_DAYS: '0', BILLING_WITHDRAWAL_COOLDOWN_DAYS: '-1', BILLING_CANCEL_TOGGLES_PER_PERIOD: 'many' }
    expect(cancelPolicy((n) => env[n])).toEqual({ self_cancel_days: 7, refund_days: 0, withdrawal_cooldown_days: 365, cancel_toggles_per_period: 3 })
  })
})
