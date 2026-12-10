/**
 * A provider release (1.6.0): the service of the payment provider that manages a subscription ends it without a report
 * of its own, because the provider can no longer see it (an org that moved from Stripe test keys to live keys). Only
 * that service may; the subscription ends at once with nothing invoiced and nothing owed back, a later report does not
 * bring it back, and the customer can subscribe again.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { createApp } from '../app.js'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import {
  JWT_SECRET, bootTestFoldBase, fakeOrgService, invoicesRaised, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase,
} from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type Sub = { id: string; status: string; ended_reason: string | null; provider: string | null; provider_ref: string | null; customer_id: string; plan_code: string }
type Ev = { type: string; actor?: string; payload: Record<string, any> }

let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: () => void
let sub: Sub
let planId: string

const USER = 'u-ada'
const CUSTOMER = { id: 'cus_1', name: 'Acme GmbH' }
const T0 = 1_760_000_000_000
const T1 = T0 + 30 * 86_400_000
const stripe = { token: makeServiceToken('stripe-service') }
const sign = (claims: Record<string, unknown>) => signHs256Jwt(claims as never, JWT_SECRET, 3600)
const json = <T>(res: Response) => res.json() as Promise<T>
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'billing-service', role: 'admin' })
const events = async () => (await raw().readAll({ limit: 100_000 })) as unknown as Ev[]

const release = (body: unknown, o: { token?: string } = stripe, ref = sub.id) => app.post(`/api/subscriptions/${ref}/release`, body, o)
const report = (over: Record<string, unknown> = {}, ref = sub.id) => app.put(`/api/subscriptions/${ref}/provider`, {
  provider: 'stripe', provider_ref: 'sub_test_1', status: 'active', plan_code: 'pro',
  current_period_start: T0, current_period_end: T1, cancel_at_period_end: false, ...over,
}, stripe)

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'owner' }, {}, { cus_1: CUSTOMER })
  invoicesRaised.length = 0
  // A paid plan in advance: if anything here invoiced or weighed a withdrawal, it would show.
  planId = (await json<{ plan: { id: string } }>(await app.post('/api/plans', { code: 'pro', name: 'Pro', currency: 'EUR', base_amount_cents: 1900, bill_base: 'advance' }))).plan.id
  sub = (await json<{ subscription: Sub }>(await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: planId, collection: 'provider' }))).subscription
  expect((await report()).status).toBe(200)
})
afterEach(() => restoreOrg())

describe('the provider releases a subscription it manages', () => {
  it('ends it at once, with the reason, and says so in one event', async () => {
    const res = await release({ reason: 'provider_mode_switched' })
    expect(res.status).toBe(200)
    const { subscription } = await json<{ subscription: Sub }>(res)
    expect(subscription).toMatchObject({ id: sub.id, status: 'canceled', ended_reason: 'provider_mode_switched', provider: 'stripe', provider_ref: 'sub_test_1' })
    expect((await json<{ subscription: Sub }>(await app.get(`/api/subscriptions/${sub.id}`))).subscription.status).toBe('canceled')

    const released = (await events()).filter((e) => e.type === 'SubscriptionReleasedByProvider')
    expect(released).toHaveLength(1)
    expect(released[0]!.payload).toMatchObject({ reason: 'provider_mode_switched', provider: 'stripe', provider_ref: 'sub_test_1', by: 'service:stripe-service' })
    expect(typeof released[0]!.payload['at']).toBe('number')
    expect(released[0]!.actor).toBe('service:stripe-service')
    // Not a cancel: no SubscriptionCanceled is written alongside.
    expect((await events()).filter((e) => e.type === 'SubscriptionCanceled')).toHaveLength(0)
  })

  it('the service named after the provider itself (`stripe`) may too', async () => {
    const res = await release({ reason: 'provider_mode_switched' }, { token: makeServiceToken('stripe') })
    expect(res.status).toBe(200)
    expect((await json<{ subscription: Sub }>(res)).subscription.status).toBe('canceled')
  })

  it('raises no invoice and records nothing owed back', async () => {
    await release({ reason: 'provider_mode_switched' })
    expect(invoicesRaised).toHaveLength(0)
    expect((await json<{ refunds: unknown[] }>(await app.get('/api/refunds'))).refunds).toEqual([])
    const kinds = new Set((await events()).map((e) => e.type))
    for (const t of ['RefundDue', 'FeeInvoiced', 'PeriodClosed']) expect(kinds.has(t), t).toBe(false)
  })

  it('a second release answers 200 and writes nothing', async () => {
    await release({ reason: 'provider_mode_switched' })
    const before = (await events()).length
    const res = await release({ reason: 'provider_mode_switched' })
    expect(res.status).toBe(200)
    expect((await json<{ subscription: Sub }>(res)).subscription).toMatchObject({ status: 'canceled', ended_reason: 'provider_mode_switched' })
    expect((await events()).length).toBe(before)
  })

  it('a subscription the provider had already ended answers 200 and writes nothing', async () => {
    await report({ status: 'canceled', ended_reason: 'provider_canceled' })
    const before = (await events()).length
    const res = await release({ reason: 'provider_mode_switched' })
    expect(res.status).toBe(200)
    expect((await json<{ subscription: Sub }>(res)).subscription.ended_reason).toBe('provider_canceled')
    expect((await events()).length).toBe(before)
  })

  it('a later report from the provider does not bring it back', async () => {
    await release({ reason: 'provider_mode_switched' })
    const before = (await events()).length
    const active = await report({ status: 'active' })
    expect(active.status).toBe(409)
    expect((await json<{ error: string }>(active)).error).toBe('already_canceled')
    const pastDue = await report({ status: 'past_due', current_period_start: T1, current_period_end: T1 + 30 * 86_400_000 })
    expect(pastDue.status).toBe(409)
    const canceled = await report({ status: 'canceled' })
    expect(canceled.status).toBe(200)
    expect((await json<{ changed: string[] }>(canceled)).changed).toEqual([])
    expect((await events()).length).toBe(before)
    expect((await json<{ subscription: Sub }>(await app.get(`/api/subscriptions/${sub.id}`))).subscription)
      .toMatchObject({ status: 'canceled', ended_reason: 'provider_mode_switched' })
  })

  it('the customer can subscribe to the same plan again', async () => {
    await release({ reason: 'provider_mode_switched' })
    const res = await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: planId, collection: 'provider' })
    expect(res.status).toBe(201)
    const again = (await json<{ subscription: Sub }>(res)).subscription
    expect(again.id).not.toBe(sub.id)
    expect(again).toMatchObject({ customer_id: 'cus_1', plan_code: 'pro', status: 'incomplete', provider_ref: null })
    // The new one is linked by the live-mode report, and the released one stays ended.
    expect((await report({ provider_ref: 'sub_live_1' }, again.id)).status).toBe(200)
    expect((await json<{ subscription: Sub }>(await app.get(`/api/subscriptions/${sub.id}`))).subscription.status).toBe('canceled')
  })
})

describe('the reason', () => {
  it.each([
    ['missing', {}],
    ['empty', { reason: '' }],
    ['unknown', { reason: 'customer_asked' }],
  ])('%s is 400 bad_reason and writes nothing', async (_name, body) => {
    const before = (await events()).length
    const res = await release(body)
    expect(res.status).toBe(400)
    expect(await json(res)).toMatchObject({ error: 'bad_reason', reasons: ['provider_mode_switched'] })
    expect((await events()).length).toBe(before)
  })
})

describe('who may release', () => {
  const refused: Array<[string, () => string]> = [
    ['the org owner, signed in', () => makeToken(USER)],
    ['an administrator', () => makeToken('u-admin')],
    ['a write API token', () => sign({ sub: USER, type: 'human', kind: 'human', via: 'token', credential_id: 't2', access: ['read', 'write'] })],
    ['an agent with write access', () => sign({ sub: 'agt-1', type: 'assistant', kind: 'agent', via: 'token', credential_id: 't4', on_behalf_of: `user:${USER}`, actor: 'agent:dev@ada', access: ['read', 'write'] })],
    ['an organization key (type service, kind machine)', () => sign({ sub: 'key-2', type: 'service', kind: 'machine', via: 'key', credential_id: 'key-2', org_id: orgId, role: 'admin', access: ['read', 'write'] })],
    ['another service', () => makeServiceToken('pay-service')],
    ['a service whose name only contains the provider', () => makeServiceToken('stripe-proxy')],
  ]
  it.each(refused)('%s is 403 and nothing is written', async (name, token) => {
    restoreOrg(); restoreOrg = fakeOrgService({ [orgId]: name === 'an administrator' ? 'admin' : 'owner' }, {}, { cus_1: CUSTOMER })
    const before = (await events()).length
    const res = await release({ reason: 'provider_mode_switched' }, { token: token() })
    expect(res.status).toBe(403)
    expect((await json<{ error: string }>(res)).error).toBe('forbidden')
    expect((await events()).length).toBe(before)
    expect((await json<{ subscription: Sub }>(await app.get(`/api/subscriptions/${sub.id}`))).subscription.status).toBe('active')
  })

  it('a subscription no provider manages is 409 not_provider_managed', async () => {
    restoreOrg(); restoreOrg = fakeOrgService({ [orgId]: 'owner' }, {}, { cus_2: { id: 'cus_2', name: 'Globex' }, cus_3: { id: 'cus_3', name: 'Initech' } })
    const own = (await json<{ subscription: Sub }>(await app.post('/api/subscriptions', { customer_id: 'cus_2', plan_id: planId }))).subscription
    const unlinked = (await json<{ subscription: Sub }>(await app.post('/api/subscriptions', { customer_id: 'cus_3', plan_id: planId, collection: 'provider' }))).subscription
    for (const s of [own, unlinked]) {
      const before = (await events()).length
      const res = await release({ reason: 'provider_mode_switched' }, stripe, s.id)
      expect(res.status).toBe(409)
      expect((await json<{ error: string }>(res)).error).toBe('not_provider_managed')
      expect((await events()).length).toBe(before)
    }
  })

  it('an unknown subscription is 404', async () => {
    expect((await release({ reason: 'provider_mode_switched' }, stripe, 'nope')).status).toBe(404)
  })
})

describe('a provider report racing the release', () => {
  /**
   * The same service over a FoldBase that, once armed, runs `between` right after the first subscription read: the
   * moment a report has read the row and not yet written.
   */
  function racingApp(between: () => Promise<void>) {
    let armed = false
    const base = new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: 'unused' })
    const wrapQ = (q: any) => new Proxy(q, { get: (t, k) => k === 'query'
      ? async (name: string, o: unknown) => {
        const r = await t.query(name, o)
        if (armed && name === 'subscriptions') { armed = false; await between() }
        return r
      }
      : typeof t[k] === 'function' ? t[k].bind(t) : t[k] })
    const wrapT = (tn: any) => new Proxy(tn, { get: (t, k) => k === 'withAuth'
      ? (...a: unknown[]) => wrapQ(t.withAuth(...a))
      : typeof t[k] === 'function' ? t[k].bind(t) : t[k] })
    const fbProxy = new Proxy(base, { get: (t, k) => k === 'withTenant'
      ? (org: string) => wrapT(t.withTenant(org))
      : typeof (t as any)[k] === 'function' ? (t as any)[k].bind(t) : (t as any)[k] }) as FoldBase
    const racing = createApp(fbProxy, { orgBaseUrl: 'http://org.test', customersBaseUrl: 'http://customers.test', invoiceBaseUrl: 'http://invoice.test', kv: null })
    return {
      report: (over: Record<string, unknown>) => {
        armed = true
        return racing.fetch(new Request(`http://localhost/api/subscriptions/${sub.id}/provider`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${stripe.token}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId },
          body: JSON.stringify({ provider: 'stripe', provider_ref: 'sub_test_1', status: 'past_due', plan_code: 'pro', current_period_start: T1, current_period_end: T1 + 30 * 86_400_000, cancel_at_period_end: false, ...over }),
        }))
      },
    }
  }

  it('a release that lands between the report reading the row and writing does not get undone', async () => {
    let released = 0
    const { report: racingReport } = racingApp(async () => {
      released = (await release({ reason: 'provider_mode_switched' })).status
    })
    const res = await racingReport({})
    expect(released).toBe(200)
    expect(res.status).toBe(409)
    expect((await json<{ error: string }>(res)).error).toBe('already_canceled')
    const after = (await json<{ subscription: Sub & { current_period_start: number } }>(await app.get(`/api/subscriptions/${sub.id}`))).subscription
    expect(after).toMatchObject({ status: 'canceled', ended_reason: 'provider_mode_switched', current_period_start: T0 })
    const types = (await events()).map((e) => e.type)
    expect(types.slice(types.indexOf('SubscriptionReleasedByProvider') + 1)).toEqual([])
  })

  it('a report that only loses to another write reads again and records what still differs', async () => {
    const { report: racingReport } = racingApp(async () => {
      expect((await report({ cancel_at_period_end: true })).status).toBe(200)
    })
    const res = await racingReport({ cancel_at_period_end: true })
    expect(res.status).toBe(200)
    expect((await json<{ changed: string[] }>(res)).changed).toEqual(['SubscriptionPeriodRolled', 'SubscriptionStatusChanged'])
    expect((await json<{ subscription: Sub }>(await app.get(`/api/subscriptions/${sub.id}`))).subscription).toMatchObject({ status: 'past_due' })
  })
})

describe('who may report a provider\'s state', () => {
  const put = (ref: string, body: Record<string, unknown>, token: string) => app.put(`/api/subscriptions/${ref}/provider`, {
    provider: 'stripe', provider_ref: 'sub_test_1', status: 'active', plan_code: 'pro',
    current_period_start: T0, current_period_end: T1, cancel_at_period_end: false, ...body,
  }, { token })

  it.each([['pay-service'], ['stripe-proxy'], ['hooks-service']])('%s cannot end a linked subscription by reporting canceled', async (name) => {
    const before = (await events()).length
    const res = await put(sub.id, { status: 'canceled' }, makeServiceToken(name))
    expect(res.status).toBe(403)
    expect((await events()).length).toBe(before)
    expect((await json<{ subscription: Sub }>(await app.get(`/api/subscriptions/${sub.id}`))).subscription.status).toBe('active')
  })

  it('the provider\'s own service may, by either name', async () => {
    expect((await put(sub.id, { status: 'past_due' }, makeServiceToken('stripe'))).status).toBe(200)
    expect((await put(sub.id, { status: 'canceled' }, makeServiceToken('stripe-service'))).status).toBe(200)
  })

  it('a client id the operator names in BILLING_PROVIDER_SERVICES reports and releases as the provider', async () => {
    expect((await put(sub.id, { status: 'past_due' }, makeServiceToken('stripe-service-prod'))).status).toBe(403)
    process.env['BILLING_PROVIDER_SERVICES'] = 'stripe:stripe-service-prod'
    try {
      expect((await put(sub.id, { status: 'past_due' }, makeServiceToken('stripe-service-prod'))).status).toBe(200)
      expect((await release({ reason: 'provider_mode_switched' }, { token: makeServiceToken('stripe-service-prod') })).status).toBe(200)
    } finally {
      delete process.env['BILLING_PROVIDER_SERVICES']
    }
  })

  it('a report naming another provider for a linked subscription is 409 provider_mismatch', async () => {
    const res = await put(sub.id, { provider: 'paddle' }, makeServiceToken('stripe-service'))
    // The subscription is stripe's: a stripe report that names paddle is refused, and nothing is written.
    expect(res.status).toBe(409)
    expect((await json<{ error: string }>(res)).error).toBe('provider_mismatch')
  })

  describe('the first link', () => {
    let fresh: Sub
    beforeEach(async () => {
      restoreOrg(); restoreOrg = fakeOrgService({ [orgId]: 'owner' }, {}, { cus_4: { id: 'cus_4', name: 'Umbrella' } })
      fresh = (await json<{ subscription: Sub }>(await app.post('/api/subscriptions', { customer_id: 'cus_4', plan_id: planId, collection: 'provider' }))).subscription
    })

    it('a service may not link it to a provider billing does not know, even under its own name', async () => {
      const before = (await events()).length
      const res = await put(fresh.id, { provider: 'acme', provider_ref: 'x_1' }, makeServiceToken('acme-service'))
      expect(res.status).toBe(403)
      expect((await events()).length).toBe(before)
    })

    it('another service may not link it as stripe', async () => {
      expect((await put(fresh.id, { provider_ref: 'sub_4' }, makeServiceToken('pay-service'))).status).toBe(403)
      expect((await json<{ subscription: Sub }>(await app.get(`/api/subscriptions/${fresh.id}`))).subscription.provider_ref).toBeNull()
    })

    it('stripe-service links it, as its checkout does', async () => {
      const res = await put(fresh.id, { provider_ref: 'sub_4' }, makeServiceToken('stripe-service'))
      expect(res.status).toBe(200)
      expect((await json<{ subscription: Sub }>(res)).subscription).toMatchObject({ status: 'active', provider: 'stripe', provider_ref: 'sub_4' })
    })
  })
})
