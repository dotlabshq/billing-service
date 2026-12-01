/**
 * 1.1.0, plan limits as data: `limits` on a plan, `limits_override` on a subscription, the merge every subscription
 * answer carries, validation (nothing stored when refused), a plan change seen at once, old events, and who may write
 * them (billing.configure: a member, a read-only credential and a service are refused).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import { JWT_SECRET, bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: ReturnType<typeof fakeOrgService>

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'owner' }, {}, { cus_1: { id: 'cus_1', name: 'Acme' }, cus_2: { id: 'cus_2', name: 'Globex' } })
})
afterEach(() => restoreOrg())

const json = async <T = Record<string, any>>(res: Response) => (await res.json()) as T
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'billing-service', role: 'admin' })
const events = async () => (await raw().readAll({ limit: 100_000 })).length
const plan = async (code: string, limits?: unknown, extra: Record<string, unknown> = {}) =>
  json(await app.post('/api/plans', { code, name: code, currency: 'EUR', ...(limits === undefined ? {} : { limits }), ...extra }))
const sub = async (customer: string, planRef: string) => (await json(await app.post('/api/subscriptions', { customer_id: customer, plan_id: planRef }))).subscription

describe('a plan\'s limits', () => {
  it('are set on create, returned, and `{}` when there are none', async () => {
    const a = await plan('free', { projects: 1, seats: null, api_calls: 0 })
    expect(a.plan.limits).toEqual({ projects: 1, seats: null, api_calls: 0 })
    expect((await plan('bare')).plan.limits).toEqual({})
    const list = (await json(await app.get('/api/plans'))).plans as Array<{ code: string; limits: unknown }>
    expect(Object.fromEntries(list.map((p) => [p.code, p.limits]))).toEqual({ free: { projects: 1, seats: null, api_calls: 0 }, bare: {} })
    expect((await json(await app.get('/api/plans/free'))).plan.limits).toEqual({ projects: 1, seats: null, api_calls: 0 })
  })

  it('are replaced whole by an update, cleared by `{}`, and left alone by an update that does not name them', async () => {
    await plan('team', { projects: 5, seats: 10 })
    expect((await json(await app.patch('/api/plans/team', { limits: { projects: 9 } }))).plan.limits).toEqual({ projects: 9 })
    expect((await json(await app.patch('/api/plans/team', { name: 'Team!', base_amount_cents: 100 }))).plan).toMatchObject({ name: 'Team!', limits: { projects: 9 } })
    // a limits-only update does not touch the name or the charges
    expect((await json(await app.patch('/api/plans/team', { limits: { seats: null } }))).plan).toMatchObject({ name: 'Team!', base_amount_cents: 100, limits: { seats: null } })
    expect((await json(await app.patch('/api/plans/team', { limits: {} }))).plan.limits).toEqual({})
  })

  it('are refused when bad, and nothing is stored', async () => {
    const tooMany = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, 1]))
    const bad: unknown[] = [
      { 'Projects': 1 }, { '1abc': 1 }, { 'a-b': 1 }, { '': 1 }, { ['a'.repeat(33)]: 1 }, { projects: -1 }, { projects: 1.5 }, { projects: '3' },
      { projects: true }, { projects: undefined === 1 }, tooMany, [1, 2], 'many', 7,
    ]
    const before = await events()
    for (const l of bad) {
      expect((await app.post('/api/plans', { code: 'xx', name: 'X', currency: 'EUR', limits: l })).status, JSON.stringify(l).slice(0, 60)).toBe(400)
    }
    await plan('ok', { a: 1 })
    const afterOk = await events()
    for (const l of bad) expect((await app.patch('/api/plans/ok', { limits: l })).status, JSON.stringify(l).slice(0, 60)).toBe(400)
    expect(await events()).toBe(afterOk)
    expect(afterOk).toBeGreaterThan(before)
    expect((await json(await app.get('/api/plans/ok'))).plan.limits).toEqual({ a: 1 })
    // 32 keys and a 32-character key are the edge that is allowed
    const edge = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`k${i}`, i]))
    expect((await app.post('/api/plans', { code: 'edge', name: 'E', currency: 'EUR', limits: { ...edge } })).status).toBe(201)
    expect((await app.patch('/api/plans/edge', { limits: { ['a'.repeat(32)]: null } })).status).toBe(200)
  })

  it('a create that is refused for its limits stores no plan', async () => {
    const before = await events()
    expect((await app.post('/api/plans', { code: 'nope', name: 'N', currency: 'EUR', limits: { Bad: 1 } })).status).toBe(400)
    expect(await events()).toBe(before)
    expect((await app.get('/api/plans/nope')).status).toBe(404)
  })
})

describe('what a subscription answers', () => {
  it('carries the plan\'s limits and an empty override by default', async () => {
    await plan('team', { projects: 5, seats: 10 })
    const s = await sub('cus_1', 'team')
    expect(s).toMatchObject({ limits: { projects: 5, seats: 10 }, limits_override: {} })
    expect((await json(await app.get(`/api/subscriptions/${s.id}`))).subscription).toMatchObject({ limits: { projects: 5, seats: 10 }, limits_override: {} })
    expect((await json(await app.get('/api/subscriptions'))).subscriptions[0]).toMatchObject({ limits: { projects: 5, seats: 10 } })
  })

  it('merges the override over the plan per key: the override wins, null is unlimited, other keys stay', async () => {
    await plan('team', { projects: 5, seats: 10, api_calls: 1000 })
    const s = await sub('cus_1', 'team')
    const set = await app.patch(`/api/subscriptions/${s.id}`, { limits_override: { seats: null, projects: 50, extra: 2 } })
    expect(set.status).toBe(200)
    expect((await json(set)).subscription).toMatchObject({
      limits_override: { seats: null, projects: 50, extra: 2 },
      limits: { projects: 50, seats: null, api_calls: 1000, extra: 2 },
    })
    // the other customer on the same plan is untouched
    await plan('other', {})
    expect((await sub('cus_2', 'team')).limits).toEqual({ projects: 5, seats: 10, api_calls: 1000 })
    // replaced whole, cleared by null and by {}
    expect((await json(await app.patch(`/api/subscriptions/${s.id}`, { limits_override: { projects: 1 } }))).subscription).toMatchObject({ limits_override: { projects: 1 }, limits: { projects: 1, seats: 10, api_calls: 1000 } })
    expect((await json(await app.patch(`/api/subscriptions/${s.id}`, { limits_override: null }))).subscription).toMatchObject({ limits_override: {}, limits: { projects: 5, seats: 10, api_calls: 1000 } })
    await app.patch(`/api/subscriptions/${s.id}`, { limits_override: { projects: 1 } })
    expect((await json(await app.patch(`/api/subscriptions/${s.id}`, { limits_override: {} }))).subscription.limits_override).toEqual({})
  })

  it('a plan change reaches its subscriptions at once, with no snapshot', async () => {
    await plan('team', { projects: 5, seats: 10 })
    const a = await sub('cus_1', 'team'), b = await sub('cus_2', 'team')
    await app.patch(`/api/subscriptions/${b.id}`, { limits_override: { seats: 99 } })
    await app.patch('/api/plans/team', { limits: { projects: 7, seats: 20, new_key: 1 } })
    expect((await json(await app.get(`/api/subscriptions/${a.id}`))).subscription.limits).toEqual({ projects: 7, seats: 20, new_key: 1 })
    expect((await json(await app.get(`/api/subscriptions/${b.id}`))).subscription.limits).toEqual({ projects: 7, seats: 99, new_key: 1 })
    const listed = (await json(await app.get('/api/subscriptions'))).subscriptions as Array<{ id: string; limits: unknown }>
    expect(listed.find((s) => s.id === a.id)!.limits).toEqual({ projects: 7, seats: 20, new_key: 1 })
  })

  it('moving the subscription to another plan changes the base the override sits on', async () => {
    await plan('small', { projects: 1 })
    await plan('big', { projects: 100, seats: 50 })
    const s = await sub('cus_1', 'small')
    await app.patch(`/api/subscriptions/${s.id}`, { limits_override: { seats: 3 } })
    const moved = await app.post(`/api/subscriptions/${s.id}/plan`, { plan_id: 'big' })
    expect((await json(moved)).subscription).toMatchObject({ limits: { projects: 100, seats: 3 }, limits_override: { seats: 3 } })
    // moving to the plan it is already on answers the same shape
    expect((await json(await app.post(`/api/subscriptions/${s.id}/plan`, { plan_id: 'big' }))).subscription.limits).toEqual({ projects: 100, seats: 3 })
  })

  it('a bad override is refused and stored nowhere; an unknown subscription is 404', async () => {
    await plan('team', { projects: 5 })
    const s = await sub('cus_1', 'team')
    const before = await events()
    for (const l of [{ Bad: 1 }, { a: -1 }, { a: 1.2 }, { a: 'x' }, [1], 'x', 3]) {
      expect((await app.patch(`/api/subscriptions/${s.id}`, { limits_override: l })).status).toBe(400)
    }
    expect((await app.patch(`/api/subscriptions/${s.id}`, {})).status).toBe(400)
    expect(await events()).toBe(before)
    expect((await app.patch('/api/subscriptions/nope', { limits_override: { a: 1 } })).status).toBe(404)
  })

  it('a canceled subscription still answers its limits; an archived plan keeps its limits for the subscriptions it has', async () => {
    await plan('team', { projects: 5 })
    const s = await sub('cus_1', 'team')
    await app.patch(`/api/subscriptions/${s.id}`, { limits_override: { seats: 2 } })
    await app.post(`/api/subscriptions/${s.id}/cancel`, {})
    expect((await json(await app.get(`/api/subscriptions/${s.id}`))).subscription).toMatchObject({ status: 'canceled', limits: { projects: 5, seats: 2 } })
    await app.del('/api/plans/team')
    expect((await json(await app.get(`/api/subscriptions/${s.id}`))).subscription).toEqual(expect.objectContaining({ limits: { projects: 5, seats: 2 }, limits_override: { seats: 2 } }))
  })
})

describe('events', () => {
  const append = (stream: string, version: number, type: string, payload: Record<string, unknown>, streamType: string) =>
    raw().append(stream, version, [{ type, streamId: stream, actor: 'test', payload }], { streamType })

  it('PlanLimitsSet and SubscriptionLimitsSet are their own events; plans and subscriptions written before fold to no limits', async () => {
    // camelCase, with no limits at all: as 0.3.x wrote them
    await append('p-old', 0, 'PlanCreated', { code: 'old', name: 'Old', currency: 'EUR', interval: 'monthly', baseAmountCents: 100, charges: '[]', shortId: 'shp01', at: 5 }, 'plan')
    await append('s-old', 0, 'SubscriptionCreated', { customerId: 'cus_1', customerName: 'Acme', planId: 'p-old', planCode: 'old', currency: 'EUR', currentPeriodStart: 1, currentPeriodEnd: 2, startedAt: 1, shortId: 'shs01', at: 1 }, 'subscription')
    expect((await json(await app.get('/api/plans/old'))).plan.limits).toEqual({})
    expect((await json(await app.get('/api/subscriptions/s-old'))).subscription).toMatchObject({ limits: {}, limits_override: {} })
    // old streams take the new events
    expect((await app.patch('/api/plans/old', { limits: { projects: 2 } })).status).toBe(200)
    expect((await app.patch('/api/subscriptions/s-old', { limits_override: { seats: 1 } })).status).toBe(200)
    expect((await json(await app.get('/api/subscriptions/s-old'))).subscription.limits).toEqual({ projects: 2, seats: 1 })
    const ps = (await raw().readStream('p-old')) as unknown as Array<{ type: string; payload: Record<string, any> }>
    expect(ps.at(-1)).toMatchObject({ type: 'PlanLimitsSet', payload: { limits: '{"projects":2}' } })
    const ss = (await raw().readStream('s-old')) as unknown as Array<{ type: string; payload: Record<string, any> }>
    expect(ss.at(-1)).toMatchObject({ type: 'SubscriptionLimitsSet', payload: { limits_override: '{"seats":1}' } })
  })

  it('a raw PlanLimitsSet appended beside the service folds the same as one it wrote', async () => {
    await plan('a', { projects: 3 })
    await append('p-raw', 0, 'PlanCreated', { code: 'bb', name: 'b', currency: 'EUR', interval: 'monthly', base_amount_cents: 0, charges: '[]', short_id: 'shp02', at: 5 }, 'plan')
    await append('p-raw', 1, 'PlanLimitsSet', { limits: '{"projects":3}', at: 6 }, 'plan')
    expect((await json(await app.get('/api/plans/bb'))).plan.limits).toEqual({ projects: 3 })
  })

  it('a stored value that is not a valid map reads as none, never as an error', async () => {
    await append('p-junk', 0, 'PlanCreated', { code: 'junk', name: 'J', currency: 'EUR', interval: 'monthly', base_amount_cents: 0, charges: '[]', short_id: 'shp03', at: 5 }, 'plan')
    await append('p-junk', 1, 'PlanLimitsSet', { limits: 'not json', at: 6 }, 'plan')
    expect((await json(await app.get('/api/plans/junk'))).plan.limits).toEqual({})
  })
})

// ── who may write them ───────────────────────────────────────────────────────

const sign = (claims: Record<string, unknown>) => signHs256Jwt(claims as never, JWT_SECRET, 3600)
const call = (method: string, path: string, token: string, body?: unknown) => app.app.fetch(new Request(`http://localhost${path}`, {
  method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId, 'X-Request-Id': 'req-limits-1' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
}))

describe('limits are the price list\'s: billing.configure', () => {
  const USER = 'u-ada'
  const KINDS: Array<{ name: string; token: () => string; allowed: boolean }> = [
    { name: 'a signed-in administrator', token: () => makeToken(USER), allowed: true },
    { name: 'a write API token', token: () => sign({ sub: USER, type: 'human', kind: 'human', via: 'token', credential_id: 't2', access: ['read', 'write'] }), allowed: true },
    { name: 'a read-only API token', token: () => sign({ sub: USER, type: 'human', kind: 'human', via: 'token', credential_id: 't1', access: ['read'] }), allowed: false },
    { name: 'an agent, write', token: () => sign({ sub: 'agt-1', type: 'assistant', kind: 'agent', via: 'token', credential_id: 't4', on_behalf_of: `user:${USER}`, actor: 'agent:dev@ada', access: ['read', 'write'] }), allowed: true },
    { name: 'an agent, read-only', token: () => sign({ sub: 'agt-1', type: 'assistant', kind: 'agent', via: 'token', credential_id: 't3', on_behalf_of: `user:${USER}`, actor: 'agent:dev@ada', access: ['read'] }), allowed: false },
    { name: 'an organization key, write', token: () => sign({ sub: 'key-2', type: 'service', kind: 'machine', via: 'key', credential_id: 'key-2', org_id: orgId, role: 'admin', access: ['read', 'write'] }), allowed: true },
    { name: 'an organization key, read', token: () => sign({ sub: 'key-1', type: 'service', kind: 'machine', via: 'key', credential_id: 'key-1', org_id: orgId, role: 'admin', access: ['read'] }), allowed: false },
    { name: 'a service', token: () => makeServiceToken('stripe-service'), allowed: false },
  ]
  it.each(KINDS)('$name', async (k) => {
    restoreOrg(); restoreOrg = fakeOrgService({ [orgId]: 'admin' }, {}, { cus_1: { id: 'cus_1', name: 'Acme' } })
    await plan('team', { projects: 5 })
    const s = await sub('cus_1', 'team')
    const routes: Array<() => Response | Promise<Response>> = [
      () => call('POST', '/api/plans', k.token(), { code: 'nn', name: 'N', currency: 'EUR', limits: { a: 1 } }),
      () => call('PATCH', '/api/plans/team', k.token(), { limits: { a: 1 } }),
      () => call('PATCH', `/api/subscriptions/${s.id}`, k.token(), { limits_override: { a: 1 } }),
    ]
    for (const run of routes) {
      const before = await events()
      const res = await run()
      if (k.allowed) { expect(res.status).toBeLessThan(300); expect(await events()).toBeGreaterThan(before) }
      else { expect(res.status).toBe(403); expect(await json(res)).toMatchObject({ permission: 'billing.configure' }); expect(await events()).toBe(before) }
    }
  })

  it('a member subscribes and meters but cannot set any limit, theirs or the customer\'s', async () => {
    restoreOrg(); restoreOrg = fakeOrgService({ [orgId]: 'member' }, {}, { cus_1: { id: 'cus_1', name: 'Acme' } })
    const owner = makeToken('u-owner')
    restoreOrg(); restoreOrg = fakeOrgService({ [orgId]: 'admin' }, {}, { cus_1: { id: 'cus_1', name: 'Acme' } })
    await plan('team', { projects: 5 }); const s = await sub('cus_1', 'team')
    restoreOrg(); restoreOrg = fakeOrgService({ [orgId]: 'member' }, {}, { cus_1: { id: 'cus_1', name: 'Acme' } })
    expect((await call('PATCH', `/api/subscriptions/${s.id}`, owner, { limits_override: { a: 1 } })).status).toBe(403)
    expect((await call('PATCH', '/api/plans/team', owner, { limits: { a: 1 } })).status).toBe(403)
    expect((await call('GET', `/api/subscriptions/${s.id}`, owner)).status).toBe(200)
  })

  it('the stored events carry the writer\'s envelope', async () => {
    const t = makeToken(USER)
    expect((await call('POST', '/api/plans', t, { code: 'nn', name: 'N', currency: 'EUR', limits: { a: 1 } })).status).toBe(201)
    const all = (await raw().readAll({ limit: 100 })) as unknown as Array<{ type: string; actor?: string; metadata?: { audit?: Record<string, unknown> } }>
    const e = all.find((x) => x.type === 'PlanLimitsSet')!
    expect(e.actor).toBe(`user:${USER}`)
    expect(e.metadata?.audit).toMatchObject({ kind: 'human', actor_id: USER, org_id: orgId, client: 'api', request_id: 'req-limits-1' })
  })
})
