/**
 * Workspace ADR 0013 D6 (billing-service 1.7.0): a service calling as itself
 * may do an action only where `BILLING_ACTIONS[action].services` names it,
 * decided here from the constant, with no question to org-service. 1.7.0 is
 * stage 1: a call the list does not name is allowed and logged
 * (`service_call_not_listed`); `ENFORCE_SERVICE_ACTIONS=1` refuses it. The
 * seller's own decisions (`service: false`) stay refused to every service, and
 * the provider routes keep their own rule (`BILLING_PROVIDER_SERVICES`),
 * unchanged.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, realm, type TestFoldBase } from './setup.js'
import { BILLING_ACTIONS } from '../lib/org.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService>
let warn: MockInstance
let planId: string
const VARS = ['ENFORCE_SERVICE_ACTIONS', 'SERVICE_CALLERS', 'BILLING_PROVIDER_SERVICES'] as const
const saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]))

const CUSTOMERS = { cus_1: { id: 'cus_1', name: 'Acme' }, cus_2: { id: 'cus_2', name: 'Globex' } }
const as = (sub: string) => ({ token: makeServiceToken(sub) })
const notListed = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('service_call_not_listed')).map((l) => JSON.parse(l) as Record<string, unknown>)
const subscribe = (o: { token: string }, customer_id = 'cus_1', collection?: 'provider') => app.post('/api/subscriptions', { customer_id, plan_id: planId, ...(collection ? { collection } : {}) }, o)
const report = (ref: string, o: { token: string }) => app.put(`/api/subscriptions/${ref}/provider`, {
  provider: 'stripe', provider_ref: `sub_${ref}`, status: 'active', plan_code: 'pro',
  current_period_start: 1_760_000_000_000, current_period_end: 1_762_592_000_000, cancel_at_period_end: false,
}, o)
const subscriptions = async () => ((await (await app.get('/api/subscriptions')).json()) as { subscriptions: unknown[] }).subscriptions.length

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  for (const k of VARS) delete process.env[k]
  orgId = newOrgId(); app = await makeTestApp(fb, orgId)
  restore = fakeOrgService({ [orgId]: 'owner' }, {}, CUSTOMERS)
  planId = ((await (await app.post('/api/plans', { code: 'pro', name: 'Pro', currency: 'EUR', base_amount_cents: 1900 })).json()) as { plan: { id: string } }).plan.id
  restore.calls.permissions = 0
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  restore(); warn.mockRestore()
  for (const k of VARS) { const v = saved[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v }
})

describe('the manifest names who may call each action as themselves', () => {
  it('stripe subscribes (it ends an unpaid checkout\'s subscription); `product` (never a product\'s name) reads and subscribes', () => {
    expect(Object.fromEntries(Object.entries(BILLING_ACTIONS).map(([a, s]) => [a, (s as { services?: readonly string[] }).services]))).toEqual({
      'billing.read': ['product'],
      'billing.subscribe': ['stripe', 'product'],
      'billing.meter': undefined,
      'billing.configure': undefined,
      'billing.close': undefined,
      'billing.subscription.manage': undefined,
      'billing.refund.read': undefined,
      'billing.invoice.attach': undefined,
    })
  })
})

describe('stage 1 (no ENFORCE_SERVICE_ACTIONS): allowed, and a call not listed is logged', () => {
  it('listed callers are not logged; org-service is not asked about any service', async () => {
    process.env['SERVICE_CALLERS'] = 'product:driptab'
    expect((await app.get('/api/plans', as('driptab'))).status).toBe(200)
    const made = await subscribe(as('driptab'))
    expect(made.status).toBe(201)
    const id = ((await made.json()) as { subscription: { id: string } }).subscription.id
    expect((await app.post(`/api/subscriptions/${id}/cancel`, { reason: 'checkout_expired' }, as('stripe-service'))).status).toBe(200)
    expect(notListed()).toEqual([])
    expect(restore.calls.permissions).toBe(0)
  })

  it('a caller the manifest does not name is still allowed, with one structured line naming it', async () => {
    expect((await app.get('/api/plans', as('stripe'))).status).toBe(200)
    expect(notListed()).toEqual([{ level: 'warn', event: 'service_call_not_listed', service: 'billing', caller: 'stripe', action: 'billing.read', route: 'GET /api/plans', org_id: orgId, enforced: false }])
    // metering names nobody: a mapped product is logged there too
    process.env['SERVICE_CALLERS'] = 'product:driptab'
    const res = await app.post('/api/usage', { subscription_id: 'sub_none', metric_code: 'calls', quantity: 1, transaction_id: 't-1' }, as('driptab'))
    expect(res.status).not.toBe(403)
    expect(notListed()[1]).toMatchObject({ caller: 'driptab', action: 'billing.meter', enforced: false })
    expect(restore.calls.permissions).toBe(0)
  })

  it('a product the realm has not mapped to `product` is logged even for a read (and still allowed)', async () => {
    expect((await app.get('/api/plans', as('driptab'))).status).toBe(200)
    expect(notListed()).toEqual([expect.objectContaining({ caller: 'driptab', action: 'billing.read', enforced: false })])
  })

  it('people and organization keys are untouched: asked of org-service as before, never logged', async () => {
    expect((await app.get('/api/plans', { token: makeToken('u-1') })).status).toBe(200)
    const key = realm.sign({ sub: 'key-1', type: 'service', kind: 'machine', via: 'key', credential_id: 'key-1', org_id: orgId, role: 'admin', access: ['read'] }, 3600)
    expect((await app.get('/api/plans', { token: key })).status).toBe(200)
    expect(restore.calls.permissions).toBe(2)
    expect(notListed()).toEqual([])
  })

  it('the seller\'s own decisions stay refused to every service, listed or not, and that is not a D6 line', async () => {
    process.env['SERVICE_CALLERS'] = 'product:driptab'
    const res = await app.post('/api/plans', { code: 'x', name: 'X', currency: 'EUR', base_amount_cents: 1 }, as('driptab'))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'forbidden', message: "billing.configure is an organization's decision, not a service's", permission: 'billing.configure' })
    expect(notListed()).toEqual([])
  })
})

describe('ENFORCE_SERVICE_ACTIONS=1: a call not listed is 403 service_not_allowed, and nothing is written', () => {
  beforeEach(() => { process.env['ENFORCE_SERVICE_ACTIONS'] = '1' })

  it('a mapped product reads and subscribes; stripe subscribes and is refused a read; metering is refused to both', async () => {
    process.env['SERVICE_CALLERS'] = 'product:driptab'
    expect((await app.get('/api/plans', as('driptab'))).status).toBe(200)
    expect((await subscribe(as('driptab'))).status).toBe(201)
    const refused = await app.get('/api/plans', as('stripe'))
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ error: 'forbidden', reason: 'service_not_allowed', permission: 'billing.read', message: 'This service may not call billing.read as itself' })
    expect((await subscribe(as('stripe'), 'cus_2')).status).toBe(201)
    for (const who of ['driptab', 'stripe']) {
      expect((await app.post('/api/usage', { subscription_id: 'sub_none', metric_code: 'calls', quantity: 1, transaction_id: `t-${who}` }, as(who))).status).toBe(403)
    }
    // another service is refused a subscribe, and nothing was written for it
    const before = await subscriptions()
    expect((await subscribe(as('pay'), 'cus_2')).status).toBe(403)
    expect(await subscriptions()).toBe(before)
    expect(notListed().map((l) => [l['caller'], l['action'], l['enforced']])).toEqual([
      ['stripe', 'billing.read', true], ['driptab', 'billing.meter', true], ['stripe', 'billing.meter', true], ['pay', 'billing.subscribe', true],
    ])
  })

  it('`product` matches only what the realm maps to it: not driptab unmapped, not a client called product or product-service', async () => {
    for (const sub of ['driptab', 'product', 'product-service']) expect((await app.get('/api/plans', as(sub))).status, sub).toBe(403)
    process.env['SERVICE_CALLERS'] = 'product:driptab,product:tallyroll-api'
    for (const sub of ['driptab', 'tallyroll-api']) expect((await app.get('/api/plans', as(sub))).status, sub).toBe(200)
    for (const sub of ['product', 'product-service', 'quillpath-api']) expect((await app.get('/api/plans', as(sub))).status, sub).toBe(403)
  })

  it('a realm whose stripe client has another id names it in SERVICE_CALLERS for the actions; `<name>-service` needs no entry', async () => {
    expect((await subscribe(as('stripe-prod'))).status).toBe(403)
    process.env['SERVICE_CALLERS'] = 'stripe:stripe-prod'
    expect((await subscribe(as('stripe-prod'))).status).toBe(201)
    expect((await subscribe(as('stripe-service'), 'cus_2')).status).toBe(201)
  })
})

describe('the provider routes keep their own rule: BILLING_PROVIDER_SERVICES, beside SERVICE_CALLERS', () => {
  it('the provider\'s service reports by its name, another client id only through BILLING_PROVIDER_SERVICES, enforced or not', async () => {
    process.env['ENFORCE_SERVICE_ACTIONS'] = '1'
    const ids: string[] = []
    for (const c of ['cus_1', 'cus_2']) ids.push(((await (await subscribe(as('stripe'), c, 'provider')).json()) as { subscription: { id: string } }).subscription.id)
    // by its name: unchanged, and not a manifest action, so never a D6 line
    expect((await report(ids[0]!, as('stripe'))).status).toBe(200)
    // a client id the realm maps only in SERVICE_CALLERS does not become the provider
    process.env['SERVICE_CALLERS'] = 'stripe:stripe-prod'
    expect((await report(ids[1]!, as('stripe-prod'))).status).toBe(403)
    process.env['BILLING_PROVIDER_SERVICES'] = 'stripe:stripe-prod'
    expect((await report(ids[1]!, as('stripe-prod'))).status).toBe(200)
    expect((await app.post(`/api/subscriptions/${ids[1]}/release`, { reason: 'provider_mode_switched' }, as('stripe-prod'))).status).toBe(200)
    expect(notListed()).toEqual([])
  })
})
