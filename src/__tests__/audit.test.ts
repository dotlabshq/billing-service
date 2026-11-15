/**
 * Workspace ADR 0004 §6: every event says who caused it. For each write route, each kind of principal that can
 * reach it (a signed-in person, the same person by API token, an agent, an organization's key, a service), the stored
 * event is read back raw and its `actor` and the whole `metadata.audit` are asserted: metric, plan and subscription
 * events, usage, the close marker and the period roll a close writes beside it, and what a provider's report writes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import { JWT_SECRET, bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type Ev = { type: string; actor?: string; payload: Record<string, any>; metadata?: { audit?: Record<string, unknown> }; correlationId?: string }

let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: () => void
let reqN = 0
const USER = 'u-ada'

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'owner' }, {}, { cus_1: { id: 'cus_1', name: 'Acme GmbH' } })
})
afterEach(() => restoreOrg())

const sign = (claims: Record<string, unknown>) => signHs256Jwt(claims as never, JWT_SECRET, 3600)
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'billing-service', role: 'admin' })
const stream = async (id: string) => (await raw().readStream(id)) as unknown as Ev[]
const rowId = async (table: string) => ((await raw().query(table, {})).rows[0] as { id: string }).id

interface Kind { name: string; token: () => string; actor: () => string; audit: () => Record<string, unknown>; service?: true }
const KINDS: Kind[] = [
  { name: 'a signed-in person', token: () => makeToken(USER), actor: () => `user:${USER}`,
    audit: () => ({ kind: 'human', actor: `user:${USER}`, actor_id: USER, via: 'session' }) },
  { name: 'the same person by API token', token: () => sign({ sub: USER, type: 'human', kind: 'human', via: 'token', credential_id: 'tok_1', access: ['read', 'write'] }), actor: () => `user:${USER}`,
    audit: () => ({ kind: 'human', actor: `user:${USER}`, actor_id: USER, via: 'token', credential_id: 'tok_1' }) },
  { name: 'an agent', token: () => sign({ sub: 'agt-1', type: 'assistant', kind: 'agent', via: 'token', credential_id: 'tok_2', on_behalf_of: `user:${USER}`, actor: 'agent:dev@ada', access: ['read', 'write'] }), actor: () => 'agent:dev@ada',
    audit: () => ({ kind: 'agent', actor: 'agent:dev@ada', actor_id: 'agt-1', via: 'token', on_behalf_of: `user:${USER}`, credential_id: 'tok_2' }) },
  { name: 'an organization\'s key', token: () => sign({ sub: 'key-1', type: 'service', kind: 'machine', via: 'key', credential_id: 'key-1', org_id: orgId, role: 'member', access: ['read', 'write'] }), actor: () => `machine:key-1@${orgId}`,
    audit: () => ({ kind: 'machine', actor: `machine:key-1@${orgId}`, actor_id: 'key-1', via: 'key', credential_id: 'key-1' }) },
  { name: 'a service', service: true, token: () => makeServiceToken('stripe-service'), actor: () => 'service:stripe-service',
    audit: () => ({ kind: 'service', actor: 'service:stripe-service', actor_id: 'stripe-service', via: 'client' }) },
]

async function call(method: string, path: string, token: string, body?: unknown) {
  const id = `req-audit-${String(++reqN).padStart(4, '0')}`
  const res = await app.app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId, 'X-Request-Id': id },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
  return { res, id, status: res.status, body: async () => (await res.clone().json()) as Record<string, any> }
}

const OWNER = () => makeToken('u-owner')
const ok = async (p: ReturnType<typeof call>) => { const r = await p; expect(r.status).toBeLessThan(300); return r }
async function scaffold() {
  await ok(call('POST', '/api/metrics', OWNER(), { code: 'api_calls', name: 'API calls', aggregation: 'sum' }))
  const std = await (await ok(call('POST', '/api/plans', OWNER(), { code: 'standard', name: 'Standard', currency: 'EUR', base_amount_cents: 5000, charges: [{ metric_code: 'api_calls', unit_amount_cents: 2 }] }))).body()
  const pro = await (await ok(call('POST', '/api/plans', OWNER(), { code: 'pro', name: 'Pro', currency: 'EUR', base_amount_cents: 9000 }))).body()
  return { standard: std['plan'].id as string, pro: pro['plan'].id as string }
}

describe.each(KINDS)('$name writes', (k) => {
  const want = (req: string) => ({ actor: k.actor(), audit: { ...k.audit(), client: 'api', org_id: orgId, request_id: req } })
  const expectAudit = (ev: Ev, req: string) => {
    const w = want(req)
    expect(ev.actor).toBe(w.actor)
    expect(ev.metadata?.audit).toEqual(w.audit)
    expect(ev.correlationId).toBe(req)
  }

  it.skipIf(k.service)('metric and plan: create, update, archive', async () => {
    const m = await ok(call('POST', '/api/metrics', k.token(), { code: 'seats', name: 'Seats', aggregation: 'max' }))
    const mid = (await m.body())['metric'].id as string
    expect((await stream(mid))[0]!.type).toBe('MetricCreated')
    expectAudit((await stream(mid))[0]!, m.id)
    const mu = await ok(call('PATCH', `/api/metrics/${mid}`, k.token(), { name: 'Seats!' }))
    expect((await stream(mid)).at(-1)!.type).toBe('MetricUpdated')
    expectAudit((await stream(mid)).at(-1)!, mu.id)

    const p = await ok(call('POST', '/api/plans', k.token(), { code: 'team', name: 'Team', currency: 'EUR', charges: [{ metric_code: 'seats', unit_amount_cents: 100 }] }))
    const pid = (await p.body())['plan'].id as string
    expect((await stream(pid))[0]!.type).toBe('PlanCreated')
    expectAudit((await stream(pid))[0]!, p.id)
    const pu = await ok(call('PATCH', `/api/plans/${pid}`, k.token(), { base_amount_cents: 100 }))
    expect((await stream(pid)).at(-1)!.type).toBe('PlanUpdated')
    expectAudit((await stream(pid)).at(-1)!, pu.id)
    const pa = await ok(call('DELETE', `/api/plans/${pid}`, k.token()))
    expect((await stream(pid)).at(-1)!.type).toBe('PlanArchived')
    expectAudit((await stream(pid)).at(-1)!, pa.id)
    const ma = await ok(call('DELETE', `/api/metrics/${mid}`, k.token()))
    expect((await stream(mid)).at(-1)!.type).toBe('MetricArchived')
    expectAudit((await stream(mid)).at(-1)!, ma.id)
  })

  it('subscription: create, change plan, cancel; and the usage it meters', async () => {
    const plans = await scaffold()
    const s = await ok(call('POST', '/api/subscriptions', k.token(), { customer_id: 'cus_1', plan_id: plans.standard }))
    const sid = (await s.body())['subscription'].id as string
    expect((await stream(sid))[0]!.type).toBe('SubscriptionCreated')
    expectAudit((await stream(sid))[0]!, s.id)

    const u = await ok(call('POST', '/api/usage', k.token(), { subscription_id: sid, metric_code: 'api_calls', quantity: 4, transaction_id: 'tx-1' }))
    const uid = (await u.body())['usage'].id as string
    expect((await stream(uid))[0]!.type).toBe('UsageRecorded')
    expectAudit((await stream(uid))[0]!, u.id)

    const c = await ok(call('POST', `/api/subscriptions/${sid}/plan`, k.token(), { plan_id: plans.pro }))
    expect((await stream(sid)).at(-1)!.type).toBe('SubscriptionPlanChanged')
    expectAudit((await stream(sid)).at(-1)!, c.id)

    const x = await ok(call('POST', `/api/subscriptions/${sid}/cancel`, k.token(), { reason: 'bye' }))
    expect((await stream(sid)).at(-1)!.type).toBe('SubscriptionCanceled')
    expectAudit((await stream(sid)).at(-1)!, x.id)
  })

  it.skipIf(!k.service)('provider report: every event it writes carries the service\'s envelope, and so does the free plan it ends', async () => {
    const plans = await scaffold()
    await ok(call('POST', '/api/plans', OWNER(), { code: 'free', name: 'Free', currency: 'EUR' }))
    const free = await (await ok(call('POST', '/api/subscriptions', OWNER(), { customer_id: 'cus_1', plan_id: 'free' }))).body()
    const paid = await (await ok(call('POST', '/api/subscriptions', OWNER(), { customer_id: 'cus_1', plan_id: plans.standard, collection: 'provider' }))).body()
    const sid = paid['subscription'].id as string
    const r = await ok(call('PUT', `/api/subscriptions/${sid}/provider`, k.token(), {
      provider: 'stripe', provider_ref: 'sub_1', status: 'active', plan_code: 'pro', current_period_start: 10, current_period_end: 20, cancel_at_period_end: true,
    }))
    const types = (await stream(sid)).slice(1)
    expect(types.map((e) => e.type)).toEqual(['SubscriptionProviderLinked', 'SubscriptionPlanChanged', 'SubscriptionPeriodRolled', 'SubscriptionCancelAtPeriodEndSet', 'SubscriptionStatusChanged'])
    for (const e of types) expectAudit(e, r.id)
    const ended = (await stream(free['subscription'].id as string)).at(-1)!
    expect(ended.type).toBe('SubscriptionCanceled')
    expectAudit(ended, r.id)
  })

  it.skipIf(k.service)('close: the marker and the period roll carry the envelope of the close request', async () => {
    const plans = await scaffold()
    const s = await (await ok(call('POST', '/api/subscriptions', OWNER(), { customer_id: 'cus_1', plan_id: plans.standard }))).body()
    const sid = s['subscription'].id as string
    const c = await ok(call('POST', '/api/close', k.token(), { subscription_id: sid, as_of: s['subscription'].current_period_end + 1 }))
    expect((await c.body())['report'].closed).toHaveLength(1)
    const marker = (await stream(await rowId('closes')))[0]!
    expect(marker.type).toBe('PeriodClosed')
    expectAudit(marker, c.id)
    const rolled = (await stream(sid)).at(-1)!
    expect(rolled.type).toBe('SubscriptionPeriodRolled')
    expectAudit(rolled, c.id)
  })
})

describe('no event is written without one', () => {
  it('every event in the log has an actor string and the envelope', async () => {
    const t = makeToken(USER)
    const plans = await scaffold()
    const s = await (await ok(call('POST', '/api/subscriptions', t, { customer_id: 'cus_1', plan_id: plans.standard }))).body()
    const sid = s['subscription'].id as string
    await call('POST', '/api/usage', t, { subscription_id: sid, metric_code: 'api_calls', quantity: 1, transaction_id: 'a' })
    await call('POST', '/api/close', t, { subscription_id: sid, force: true })
    await call('POST', `/api/subscriptions/${sid}/cancel`, t, {})
    const all = (await raw().readAll({ limit: 100_000 })) as unknown as Ev[]
    expect(all.length).toBeGreaterThanOrEqual(7)
    for (const e of all) {
      expect(e.actor, e.type).toMatch(/^(user|agent|machine|service):/)
      expect(e.metadata?.audit, e.type).toMatchObject({ org_id: orgId, client: 'api' })
    }
  })
})
