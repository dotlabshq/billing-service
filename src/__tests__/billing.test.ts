import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import {
  bootTestFoldBase, fakeOrgService, invoicesRaised, makeServiceToken, makeTestApp, newOrgId, type TestFoldBase,
} from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type Metric = { id: string; short_id: string; code: string; aggregation: string }
type Plan = { id: string; short_id: string; code: string; currency: string; base_amount_cents: number }
type Sub = {
  id: string; short_id: string; customer_id: string; customer_name: string | null
  plan_code: string; currency: string; status: string; collection: string
  provider: string | null; provider_ref: string | null
  cancel_at_period_end: boolean; ended_reason: string | null
  current_period_start: number; current_period_end: number
}
type Rating = { total_cents: number; base_amount_cents: number; lines: { metric_code: string; quantity: number; amount_cents: number }[] }
type CloseReport = {
  report: {
    locked: boolean
    closed: { status: string; total_cents: number; invoice_number: number | null }[]
    skipped: { status: string; reason: string | null }[]
  }
}

let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: () => void

const CUSTOMER = { id: 'cus_1', name: 'Acme GmbH' }
const OTHER = { id: 'cus_2', name: 'Globex' }
const json = <T>(res: Response) => res.json() as Promise<T>

const arrange = (extra: Record<string, string> = {}) =>
  // `acme-in-our-app` is how an integration names cus_1: its own external id,
  // which customers-service resolves like any other reference.
  fakeOrgService({ [orgId]: 'owner', ...extra }, {}, { cus_1: CUSTOMER, cus_2: OTHER, 'acme-in-our-app': CUSTOMER })

/** A meter, a plan that rates it, and a customer subscribed to that plan. */
async function scaffold(over: { base?: number; rate?: number; agg?: string } = {}) {
  await app.post('/metrics', { code: 'api_calls', name: 'API calls', aggregation: over.agg ?? 'sum', unit: 'call' })
  const { plan } = await json<{ plan: Plan }>(await app.post('/plans', {
    code: 'standard', name: 'Standard', currency: 'EUR',
    base_amount_cents: over.base ?? 5000,
    charges: [{ metric_code: 'api_calls', unit_amount_cents: over.rate ?? 2 }],
  }))
  const { subscription } = await json<{ subscription: Sub }>(
    await app.post('/subscriptions', { customer_id: 'cus_1', plan_id: plan.id }),
  )
  return { plan, subscription }
}

const meter = (subscription_id: string, quantity: number, transaction_id: string) =>
  app.post('/usage', { subscription_id, metric_code: 'api_calls', quantity, transaction_id })

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = arrange()
})
afterEach(() => restoreOrg())

// ── the two gates every request passes ───────────────────────────────────────

describe('a request needs an identity and an org', () => {
  it('no token is 401', async () => {
    expect((await app.unauth('/plans')).status).toBe(401)
  })

  it('no X-Org-Id is 400', async () => {
    const res = await app.get('/plans', { org: null })
    expect(res.status).toBe(400)
    expect((await json<{ error: string }>(res)).error).toBe('org_required')
  })

  it('an org the caller is not a member of is 403', async () => {
    expect((await app.get('/plans', { org: 'org-somebody-elses' })).status).toBe(403)
  })

  it('a service token is a plane caller: no membership asked, the org named by its id', async () => {
    await app.post('/plans', { code: 'standard', name: 'Standard', currency: 'EUR' })
    // No role arranged for the service — the PDP is never asked about it.
    const res = await app.get('/plans', { token: makeServiceToken('stripe-service') })
    expect(res.status).toBe(200)
    expect((await json<{ plans: Plan[] }>(res)).plans.map((p) => p.code)).toEqual(['standard'])
  })
})

describe('who may do what', () => {
  it('the price list and the close are an admin\'s, so a member is refused them', async () => {
    restoreOrg(); restoreOrg = arrange({ [orgId]: 'member' })
    const tries = [
      await app.post('/metrics', { code: 'm', name: 'M', aggregation: 'sum' }),
      await app.post('/plans', { code: 'p', name: 'P', currency: 'EUR' }),
      await app.patch('/plans/p', { name: 'Q' }),
      await app.del('/plans/p'),
      await app.post('/close', {}),
    ]
    for (const res of tries) expect(res.status).toBe(403)
  })

  it('a service token may subscribe, cancel and meter, but not set prices or close', async () => {
    const { plan } = await scaffold()
    const token = makeServiceToken('stripe-service')
    const res = await app.post('/subscriptions', { customer_id: 'cus_2', plan_id: plan.id }, { token })
    expect(res.status).toBe(201)
    const { subscription } = await json<{ subscription: Sub }>(res)
    expect((await app.post('/usage', { subscription_id: subscription.id, metric_code: 'api_calls', quantity: 1, transaction_id: 't1' }, { token })).status).toBe(201)
    expect((await app.post(`/subscriptions/${subscription.id}/cancel`, {}, { token })).status).toBe(200)

    expect((await app.post('/plans', { code: 'p', name: 'P', currency: 'EUR' }, { token })).status).toBe(403)
    expect((await app.post('/close', {}, { token })).status).toBe(403)
  })

  it('a viewer reads but does not subscribe', async () => {
    const { plan } = await scaffold()
    restoreOrg(); restoreOrg = arrange({ [orgId]: 'viewer' })
    expect((await app.get('/subscriptions')).status).toBe(200)
    expect((await app.post('/subscriptions', { customer_id: 'cus_1', plan_id: plan.id })).status).toBe(403)
  })
})

// ── what you can charge for ──────────────────────────────────────────────────

describe('metrics and plans', () => {
  it('a metric says how its readings combine', async () => {
    const res = await app.post('/metrics', { code: 'seats', name: 'Seats', aggregation: 'max', unit: 'seat' })
    expect(res.status).toBe(201)
    expect((await json<{ metric: Metric }>(res)).metric).toMatchObject({ code: 'seats', aggregation: 'max' })
  })

  it('a plan cannot rate a metric that does not exist', async () => {
    const res = await app.post('/plans', {
      code: 'bad', name: 'Bad', currency: 'EUR',
      charges: [{ metric_code: 'nothing_meters_this', unit_amount_cents: 5 }],
    })
    // Otherwise it is a rate that silently never applies.
    expect([400, 404, 409]).toContain(res.status)
  })

  it('a duplicate code is refused', async () => {
    await app.post('/metrics', { code: 'dup', name: 'One', aggregation: 'count' })
    expect((await app.post('/metrics', { code: 'dup', name: 'Two', aggregation: 'count' })).status).toBe(409)
  })
})

// ── who is subscribed to what ────────────────────────────────────────────────

describe('subscriptions', () => {
  it('binds a resolved customer to a plan and snapshots the plan', async () => {
    const { subscription } = await scaffold()
    expect(subscription).toMatchObject({
      customer_id: 'cus_1', customer_name: 'Acme GmbH',
      plan_code: 'standard', currency: 'EUR', status: 'active',
    })
    expect(subscription.current_period_end).toBeGreaterThan(subscription.current_period_start)
  })

  it('a customer nobody has is refused', async () => {
    await app.post('/metrics', { code: 'api_calls', name: 'API calls', aggregation: 'sum' })
    const { plan } = await json<{ plan: Plan }>(await app.post('/plans', {
      code: 'standard', name: 'Standard', currency: 'EUR', base_amount_cents: 1000,
    }))
    expect((await app.post('/subscriptions', { customer_id: 'cus_ghost', plan_id: plan.id })).status).toBe(404)
  })
})

describe('who collects the money', () => {
  const plan = async (code: string, base: number) =>
    (await json<{ plan: Plan }>(await app.post('/plans', { code, name: code, currency: 'EUR', base_amount_cents: base }))).plan
  const subscribe = async (plan_id: string, collection?: string) =>
    json<{ subscription: Sub }>(await app.post('/subscriptions', { customer_id: 'cus_1', plan_id, ...(collection ? { collection } : {}) }))

  it('by default this service does, at period close, so the subscription is active at once', async () => {
    const { subscription } = await subscribe((await plan('pro', 1900)).id)
    expect(subscription).toMatchObject({ status: 'active', collection: 'invoice' })
  })

  it('a paid plan a provider collects waits, incomplete, for the first payment', async () => {
    const { subscription } = await subscribe((await plan('pro', 1900)).id, 'provider')
    expect(subscription).toMatchObject({ status: 'incomplete', collection: 'provider' })
  })

  it('a free plan has nothing to wait for, whoever would collect', async () => {
    const { subscription } = await subscribe((await plan('hobby', 0)).id, 'provider')
    expect(subscription.status).toBe('active')
  })

  it('an incomplete subscription is listed under its own status, and never closed', async () => {
    const { subscription } = await subscribe((await plan('pro', 1900)).id, 'provider')
    const listed = await json<{ subscriptions: Sub[] }>(await app.get('/subscriptions?status=incomplete'))
    expect(listed.subscriptions.map((s) => s.id)).toEqual([subscription.id])
    const { report } = await json<CloseReport>(await app.post('/close', { force: true }))
    expect(report.closed).toHaveLength(0)
    expect(invoicesRaised).toHaveLength(0)
  })
})

describe('what a payment provider reports', () => {
  const svc = { token: makeServiceToken('stripe-service') }
  const T0 = 1_760_000_000_000
  const T1 = T0 + 30 * 86_400_000
  let pro: Plan
  let team: Plan
  let sub: Sub
  const state = (over: Record<string, unknown> = {}) => ({
    provider: 'stripe', provider_ref: 'sub_1', status: 'active', plan_code: 'pro',
    current_period_start: T0, current_period_end: T1, cancel_at_period_end: false, ...over,
  })
  const report = (over: Record<string, unknown> = {}, o: { token?: string } = svc) =>
    app.put(`/subscriptions/${sub.id}/provider`, state(over), o)
  const body = async (res: Response) => json<{ subscription: Sub; changed: string[] }>(res)

  beforeEach(async () => {
    pro = (await json<{ plan: Plan }>(await app.post('/plans', { code: 'pro', name: 'Pro', currency: 'EUR', base_amount_cents: 1900 }))).plan
    team = (await json<{ plan: Plan }>(await app.post('/plans', { code: 'team', name: 'Team', currency: 'EUR', base_amount_cents: 4900 }))).plan
    sub = (await json<{ subscription: Sub }>(await app.post('/subscriptions', { customer_id: 'cus_1', plan_id: pro.id, collection: 'provider' }))).subscription
  })

  it('the first payment links the subscription and makes it active', async () => {
    const r = await body(await report())
    expect(r.subscription).toMatchObject({ status: 'active', provider: 'stripe', provider_ref: 'sub_1', current_period_start: T0, current_period_end: T1 })
    expect(r.changed).toEqual(['SubscriptionProviderLinked', 'SubscriptionPeriodRolled', 'SubscriptionStatusChanged'])
  })

  it('the same state reported twice writes nothing the second time, because webhooks are redelivered', async () => {
    await report()
    expect((await body(await report())).changed).toEqual([])
  })

  it('follows the provider through a failed renewal and back', async () => {
    await report()
    expect((await body(await report({ status: 'past_due' }))).subscription.status).toBe('past_due')
    expect((await body(await report({ status: 'active' }))).subscription.status).toBe('active')
  })

  it('records a plan change and a cancel-at-period-end, and stays active until the end', async () => {
    await report()
    const r = await body(await report({ plan_code: 'team', cancel_at_period_end: true }))
    expect(r.subscription).toMatchObject({ plan_id: team.id, plan_code: 'team', cancel_at_period_end: true, status: 'active' })
  })

  it('ends it with the reason the provider gives, and an ended subscription does not come back', async () => {
    await report()
    const r = await body(await report({ status: 'canceled', ended_reason: 'payment_failed' }))
    expect(r.subscription).toMatchObject({ status: 'canceled', ended_reason: 'payment_failed' })
    expect((await body(await report({ status: 'canceled' }))).changed).toEqual([])
    expect((await report({ status: 'active' })).status).toBe(409)
  })

  it('refuses a second provider id for a linked subscription', async () => {
    await report()
    const res = await report({ provider_ref: 'sub_other' })
    expect(res.status).toBe(409)
    expect((await json<{ error: string }>(res)).error).toBe('provider_ref_mismatch')
  })

  it('refuses a plan code this org does not have, rather than inventing one', async () => {
    expect((await report({ plan_code: 'enterprise' })).status).toBe(422)
  })

  it('refuses to report on a subscription this service invoices', async () => {
    const own = (await json<{ subscription: Sub }>(await app.post('/subscriptions', { customer_id: 'cus_2', plan_id: team.id }))).subscription
    const res = await app.put(`/subscriptions/${own.id}/provider`, state(), svc)
    expect(res.status).toBe(409)
  })

  it('takes this only from a plane service: a member saying "paid" would be a free subscription', async () => {
    expect((await report({}, {})).status).toBe(403)
  })

  it('a provider-collected subscription is never invoiced by the close', async () => {
    await report({ current_period_start: 1_000, current_period_end: 2_000 })
    const { report: closeReport } = await json<CloseReport>(await app.post('/close', {}))
    expect(closeReport.closed).toHaveLength(0)
    expect(closeReport.skipped.map((s) => s.reason)).toContain('provider_collected')
    expect(invoicesRaised).toHaveLength(0)
  })
})

describe('one live subscription per customer', () => {
  const svc = { token: makeServiceToken('stripe-service') }
  const plan = async (code: string, base: number) =>
    (await json<{ plan: Plan }>(await app.post('/plans', { code, name: code, currency: 'EUR', base_amount_cents: base }))).plan
  const subscribe = (plan_id: string, collection?: string) =>
    app.post('/subscriptions', { customer_id: 'cus_1', plan_id, ...(collection ? { collection } : {}) })
  const sub = async (res: Response | Promise<Response>) => (await json<{ subscription: Sub }>(await res)).subscription
  const paid = (ref: string) => app.put(`/subscriptions/${ref}/provider`, {
    provider: 'stripe', provider_ref: `sub_${ref}`, status: 'active', plan_code: 'pro',
    current_period_start: 1, current_period_end: 2, cancel_at_period_end: false,
  }, svc)

  it('a second subscription is refused, and the answer names the one there is', async () => {
    const pro = await plan('pro', 1900)
    const first = await sub(subscribe(pro.id))
    const res = await subscribe(pro.id)
    expect(res.status).toBe(409)
    expect(await json<{ error: string; subscription_id: string }>(res)).toMatchObject({ error: 'already_subscribed', subscription_id: first.id })
  })

  it('an unpaid attempt counts as live, so the next attempt reuses it instead of piling up', async () => {
    const pro = await plan('pro', 1900)
    const attempt = await sub(subscribe(pro.id, 'provider'))
    const res = await subscribe(pro.id, 'provider')
    expect(res.status).toBe(409)
    expect((await json<{ subscription_id: string }>(res)).subscription_id).toBe(attempt.id)
  })

  it('a canceled subscription is not live: the customer may subscribe again', async () => {
    const pro = await plan('pro', 1900)
    const first = await sub(subscribe(pro.id))
    await app.post(`/subscriptions/${first.id}/cancel`, {})
    expect((await subscribe(pro.id)).status).toBe(201)
  })

  it('upgrading from free opens the paid one beside it, and the payment ends the free one', async () => {
    const hobby = await plan('hobby', 0)
    const pro = await plan('pro', 1900)
    const free = await sub(subscribe(hobby.id))
    const up = await sub(subscribe(pro.id, 'provider'))
    expect(up.status).toBe('incomplete')
    // Until the payment arrives the customer is still on the free plan.
    expect((await sub(app.get(`/subscriptions/${free.id}`))).status).toBe('active')

    await paid(up.id)
    expect((await sub(app.get(`/subscriptions/${free.id}`)))).toMatchObject({ status: 'canceled', ended_reason: 'upgraded' })
    expect((await sub(app.get(`/subscriptions/${up.id}`))).status).toBe('active')
  })

  it('there is no way up from a paid plan by opening another one: that is a plan change', async () => {
    const pro = await plan('pro', 1900)
    await plan('team', 4900)
    await sub(subscribe(pro.id))
    expect((await subscribe((await json<{ plan: Plan }>(await app.get('/plans/team'))).plan.id, 'provider')).status).toBe(409)
  })
})

describe('changing plan, and asking what a customer is on', () => {
  const svc = { token: makeServiceToken('stripe-service') }
  const plan = async (code: string, base: number) =>
    (await json<{ plan: Plan }>(await app.post('/plans', { code, name: code, currency: 'EUR', base_amount_cents: base }))).plan
  const sub = async (res: Response | Promise<Response>) => (await json<{ subscription: Sub }>(await res)).subscription

  it('an invoice-collected subscription moves to another plan by id or code', async () => {
    const pro = await plan('pro', 1900)
    const team = await plan('team', 4900)
    const s1 = await sub(app.post('/subscriptions', { customer_id: 'cus_1', plan_id: pro.id }))
    const moved = await sub(app.post(`/subscriptions/${s1.id}/plan`, { plan_id: 'team' }))
    expect(moved).toMatchObject({ plan_id: team.id, plan_code: 'team', status: 'active' })
  })

  it('a provider-collected subscription changes plan and ends at the provider, never here', async () => {
    const pro = await plan('pro', 1900)
    await plan('team', 4900)
    const s1 = await sub(app.post('/subscriptions', { customer_id: 'cus_1', plan_id: pro.id, collection: 'provider' }))
    await app.put(`/subscriptions/${s1.id}/provider`, {
      provider: 'stripe', provider_ref: 'sub_1', status: 'active', plan_code: 'pro',
      current_period_start: 1, current_period_end: 2, cancel_at_period_end: false,
    }, svc)
    for (const res of [await app.post(`/subscriptions/${s1.id}/plan`, { plan_id: 'team' }), await app.post(`/subscriptions/${s1.id}/cancel`, {})]) {
      expect(res.status).toBe(409)
      expect((await json<{ error: string }>(res)).error).toBe('managed_by_provider')
    }
  })

  it('a free plan a provider would collect cannot be "changed" to a paid one unpaid', async () => {
    const hobby = await plan('hobby', 0)
    await plan('pro', 1900)
    const free = await sub(app.post('/subscriptions', { customer_id: 'cus_1', plan_id: hobby.id, collection: 'provider' }))
    expect((await app.post(`/subscriptions/${free.id}/plan`, { plan_id: 'pro' })).status).toBe(409)
  })

  it('an attempt nobody is charging yet may be ended here, as an expired checkout is', async () => {
    const pro = await plan('pro', 1900)
    const attempt = await sub(app.post('/subscriptions', { customer_id: 'cus_1', plan_id: pro.id, collection: 'provider' }))
    const ended = await sub(app.post(`/subscriptions/${attempt.id}/cancel`, { reason: 'checkout_expired' }))
    expect(ended).toMatchObject({ status: 'canceled', ended_reason: 'checkout_expired' })
  })

  it('lists one customer\'s subscriptions by the id the integration already has', async () => {
    const pro = await plan('pro', 1900)
    const mine = await sub(app.post('/subscriptions', { customer_id: 'cus_1', plan_id: pro.id }))
    await app.post('/subscriptions', { customer_id: 'cus_2', plan_id: pro.id })
    const { subscriptions } = await json<{ subscriptions: Sub[] }>(await app.get('/subscriptions?customer=acme-in-our-app'))
    expect(subscriptions.map((x) => x.id)).toEqual([mine.id])
  })

  it('asking about a customer nobody has is 404, not an empty list', async () => {
    expect((await app.get('/subscriptions?customer=ghost')).status).toBe(404)
  })
})

// ── metering ─────────────────────────────────────────────────────────────────
//
// Usage is append-only and idempotent per transaction id. There is no live
// counter and no single writer, which is what lets meters be written from
// anywhere — and what makes a resend a no-op instead of a double charge.

describe('usage', () => {
  it('the same transaction id counts once', async () => {
    const { subscription } = await scaffold()
    await meter(subscription.id, 100, 'tx-1')
    await meter(subscription.id, 100, 'tx-1')

    const { rating } = await json<{ rating: Rating }>(await app.get(`/subscriptions/${subscription.id}/rating`))
    // 5000 base + 100 calls × 2 = 5200, not 5400.
    expect(rating.total_cents).toBe(5200)
  })

  it('aggregation decides what the number means', async () => {
    const { subscription } = await scaffold({ agg: 'max', base: 0, rate: 100 })
    await meter(subscription.id, 3, 'tx-a')
    await meter(subscription.id, 7, 'tx-b')
    await meter(subscription.id, 5, 'tx-c')

    // max: the high-water mark, not the total.
    const { rating } = await json<{ rating: Rating }>(await app.get(`/subscriptions/${subscription.id}/rating`))
    expect(rating.lines[0]!.quantity).toBe(7)
    expect(rating.total_cents).toBe(700)
  })

  it('usage against a metric this org has never defined is refused', async () => {
    const { subscription } = await scaffold()
    const res = await app.post('/usage', {
      subscription_id: subscription.id, metric_code: 'not_a_metric', quantity: 1, transaction_id: 'tx-x',
    })
    expect(res.status).toBe(400)
    expect((await json<{ error: string }>(res)).error).toBe('unknown_metric')
  })

  it('usage on a canceled subscription is refused', async () => {
    const { subscription } = await scaffold()
    await app.post(`/subscriptions/${subscription.id}/cancel`, {})
    const res = await meter(subscription.id, 1, 'tx-late')
    expect(res.status).toBe(409)
  })
})

// ── rating, before anyone commits to it ──────────────────────────────────────

describe('rating', () => {
  it('is the base plus each meter at the plan rate, and writes nothing', async () => {
    const { subscription } = await scaffold({ base: 5000, rate: 2 })
    await meter(subscription.id, 250, 'tx-1')

    const { rating } = await json<{ rating: Rating }>(await app.get(`/subscriptions/${subscription.id}/rating`))
    expect(rating.base_amount_cents).toBe(5000)
    expect(rating.lines[0]).toMatchObject({ metric_code: 'api_calls', quantity: 250, amount_cents: 500 })
    expect(rating.total_cents).toBe(5500)

    // Rating is a question, not an act.
    expect(invoicesRaised).toHaveLength(0)
  })
})

// ── closing a period ─────────────────────────────────────────────────────────
//
// The close marker is the thing under test: one invoice per subscription-period,
// however many times the close is run.

describe('period close', () => {
  it('rates the period and raises one invoice', async () => {
    const { subscription } = await scaffold()
    await meter(subscription.id, 100, 'tx-1')

    const res = await app.post('/close', { subscription_id: subscription.id, force: true })
    expect(res.status).toBe(200)
    const { report } = await json<CloseReport>(res)
    expect(report.closed).toHaveLength(1)
    expect(report.closed[0]!.total_cents).toBe(5200)
    expect(invoicesRaised).toHaveLength(1)
    expect(invoicesRaised[0]).toMatchObject({ customer_id: 'cus_1', currency: 'EUR' })
  })

  it('forcing a period that has not ended invoices it but does not advance it', async () => {
    const { subscription } = await scaffold()
    await meter(subscription.id, 100, 'tx-1')
    await app.post('/close', { subscription_id: subscription.id, force: true })

    // The period is still open: rolling it here would jump a month every time
    // somebody forced a close, and force exists for corrections and tests.
    const after = await json<{ subscription: Sub }>(await app.get(`/subscriptions/${subscription.id}`))
    expect(after.subscription.current_period_start).toBe(subscription.current_period_start)
    expect(after.subscription.current_period_end).toBe(subscription.current_period_end)
  })

  it('forcing it again finds the marker and does not invoice twice', async () => {
    const { subscription } = await scaffold()
    await meter(subscription.id, 100, 'tx-1')
    await app.post('/close', { subscription_id: subscription.id, force: true })

    const again = await json<CloseReport>(await app.post('/close', { subscription_id: subscription.id, force: true }))
    expect(again.report.closed).toHaveLength(0)
    expect(again.report.skipped[0]).toMatchObject({ reason: 'already_closed' })
    expect(invoicesRaised).toHaveLength(1)
  })

  it('a period that rates to nothing is closed without an invoice', async () => {
    const { subscription } = await scaffold({ base: 0, rate: 2 })
    const { report } = await json<CloseReport>(await app.post('/close', { subscription_id: subscription.id, force: true }))
    expect(report.closed).toHaveLength(1)
    expect(report.closed[0]!.invoice_number).toBeNull()
    expect(invoicesRaised).toHaveLength(0)
  })

  it('a canceled subscription is skipped, and says why', async () => {
    const { subscription } = await scaffold()
    await app.post(`/subscriptions/${subscription.id}/cancel`, {})
    // The cancel invoiced the days used (1.3.0); the close adds nothing.
    expect(invoicesRaised).toHaveLength(1)

    const { report } = await json<CloseReport>(await app.post('/close', { subscription_id: subscription.id, force: true }))
    expect(report.closed).toHaveLength(0)
    expect(report.skipped[0]).toMatchObject({ status: 'skipped', reason: 'canceled' })
    expect(invoicesRaised).toHaveLength(1)
  })

  it('reports that it ran without a lock', async () => {
    const { subscription } = await scaffold()
    const { report } = await json<CloseReport>(await app.post('/close', { subscription_id: subscription.id, force: true }))
    // No KV in these tests. The marker still makes it idempotent; the lock is a
    // second guard, and the report is honest about not having had one.
    expect(report.locked).toBe(false)
  })

  it('closes without a lock in production too, and says so', async () => {
    // A deployment whose cache is not reachable must still be able to invoice;
    // it used to answer 503 lock_required there and no period could close.
    const { subscription } = await scaffold()
    const was = process.env['NODE_ENV']
    process.env['NODE_ENV'] = 'production'
    try {
      const res = await app.post('/close', { subscription_id: subscription.id, force: true })
      expect(res.status).toBe(200)
      const { report } = await json<CloseReport>(res)
      expect(report.locked).toBe(false)
      expect(report.closed).toHaveLength(1)
    } finally {
      process.env['NODE_ENV'] = was
    }
  })
})

// ── org isolation ────────────────────────────────────────────────────────────

describe('one organization, one book of business', () => {
  it('plans do not leak between orgs', async () => {
    const other = newOrgId()
    restoreOrg()
    restoreOrg = arrange({ [other]: 'owner' })

    await scaffold()
    const theirs = await json<{ plans: Plan[] }>(await app.get('/plans', { org: other }))
    expect(theirs.plans).toHaveLength(0)
  })

  it('a plan created under a slug is found under the id', async () => {
    restoreOrg()
    restoreOrg = fakeOrgService({ [orgId]: 'owner' }, { acme: orgId }, { cus_1: CUSTOMER })

    await app.post('/metrics', { code: 'm', name: 'M', aggregation: 'count' }, { org: 'acme' })
    const byId = await json<{ metrics: Metric[] }>(await app.get('/metrics', { org: orgId }))
    expect(byId.metrics).toHaveLength(1)
  })
})

// ── where the routes live ────────────────────────────────────────────────────

describe('mount paths', () => {
  it('serves the same resource at the root and under the legacy /v1 prefix', async () => {
    await scaffold()
    const root = await app.get('/plans')
    const legacy = await app.get('/v1/plans')
    expect(root.status).toBe(200)
    expect(await root.json()).toEqual(await legacy.json())
  })

  it('answers the manifest without a token', async () => {
    const res = await app.app.fetch(new Request('http://localhost/.well-known/service'))
    expect(res.status).toBe(200)
    expect(await json<{ name: string; api_version: string }>(res)).toMatchObject({
      name: 'billing', api_version: '1.0',
    })
  })
})
