/**
 * The mounts (workspace ADR 0003) and the permission gate: the API under `/api`, `/healthz` at the root only, the
 * two older mounts kept for now, every route asking org-service for a permission, never for a role, a permission
 * answer remembered per credential and never per person, and customers-service and invoice-service called with the
 * realm token.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import {
  JWT_SECRET, bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type FakeOrgOptions, type TestFoldBase,
} from './setup.js'
import { createApp, registerDefinitions } from '../app.js'
import { BILLING_ACTIONS, orgAccess, registerWithOrg } from '../lib/org.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService> | undefined

const json = async <T>(res: Response) => (await res.json()) as T
const CUSTOMERS = { cus_1: { id: 'cus_1', name: 'Acme GmbH' } }
const as = (role: string, o: FakeOrgOptions = {}, aliases: Record<string, string> = {}) => { restore?.(); restore = fakeOrgService({ [orgId]: role }, aliases, CUSTOMERS, o) }
const PLAN = { code: 'standard', name: 'Standard', currency: 'EUR', base_amount_cents: 5000 }

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => { orgId = newOrgId(); app = await makeTestApp(fb, orgId); as('owner') })
afterEach(() => { restore?.(); restore = undefined })

describe('the API is under /api', () => {
  it('answers there, discovery and the contract included', async () => {
    expect((await app.post('/api/plans', PLAN)).status).toBe(201)
    expect((await json<{ plans: unknown[] }>(await app.get('/api/plans'))).plans).toHaveLength(1)
    expect((await json<{ name: string }>(await app.unauth('/api/.well-known/service'))).name).toBe('billing')
    expect((await app.unauth('/api/openapi.yaml')).status).toBe(200)
  })

  it('/healthz is at the root only, so no published prefix reaches it', async () => {
    expect((await app.unauth('/healthz')).status).toBe(200)
    expect((await app.unauth('/api/healthz')).status).toBe(401)
  })

  it('the older mounts still answer, with the same gates', async () => {
    expect((await app.post('/plans', PLAN)).status).toBe(201)
    expect((await app.get('/plans')).status).toBe(200)
    expect((await app.get('/v1/plans')).status).toBe(200)
    expect((await app.unauth('/.well-known/service')).status).toBe(200)
    expect((await app.unauth('/openapi.yaml')).status).toBe(200)
    as('viewer')
    expect((await app.post('/v1/plans', { ...PLAN, code: 'other' })).status).toBe(403)
  })
})

describe('a route asks for a permission', () => {
  it('a viewer reads and cannot write', async () => {
    const plan = (await json<{ plan: { id: string } }>(await app.post('/api/plans', PLAN))).plan
    as('viewer')
    for (const p of ['/api/metrics', '/api/plans', `/api/plans/${plan.id}`, '/api/subscriptions']) expect((await app.get(p)).status, p).toBe(200)
    const refused = await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: plan.id })
    expect(refused.status).toBe(403)
    expect(await json(refused)).toMatchObject({ error: 'forbidden', permission: 'billing.subscribe' })
    expect(await json(await app.post('/api/plans', { ...PLAN, code: 'x' }))).toMatchObject({ permission: 'billing.configure' })
    expect(await json(await app.post('/api/close', {}))).toMatchObject({ permission: 'billing.close' })
  })

  it('a service token is refused what only an organization decides, and the refusal names it', async () => {
    const svc = { token: makeServiceToken('stripe-service') }
    expect(await json(await app.post('/api/plans', PLAN, svc))).toMatchObject({ error: 'forbidden', permission: 'billing.configure' })
    expect(await json(await app.post('/api/close', {}, svc))).toMatchObject({ permission: 'billing.close' })
  })

  it('with no manifest registered, a member of the org is refused everything', async () => {
    as('owner', { registered: false })
    expect((await app.get('/api/plans')).status).toBe(403)
    expect((await app.post('/api/plans', PLAN)).status).toBe(403)
  })

  it('when org-service cannot be asked, the answer is 502 and not yes', async () => {
    as('owner', { permissionsDown: true })
    const res = await app.get('/api/plans')
    expect(res.status).toBe(502)
    expect((await json<{ error: string }>(res)).error).toBe('authz_unavailable')
  })

  it('a service token acts as itself and is not asked about', async () => {
    as('none')
    const res = await app.get('/api/plans', { token: makeServiceToken('stripe-service') })
    expect(res.status).toBe(200)
    expect(restore!.calls.permissions).toBe(0)
  })

  it('every route of the API names a permission: nothing is allowed by default', async () => {
    as('owner', { registered: false })
    const id = 'whatever'
    const routes: Array<[string, string]> = [
      ['GET', '/api/metrics'], ['GET', `/api/metrics/${id}`], ['POST', '/api/metrics'], ['PATCH', `/api/metrics/${id}`], ['DELETE', `/api/metrics/${id}`],
      ['GET', '/api/plans'], ['GET', `/api/plans/${id}`], ['POST', '/api/plans'], ['PATCH', `/api/plans/${id}`], ['DELETE', `/api/plans/${id}`],
      ['GET', '/api/subscriptions'], ['GET', `/api/subscriptions/${id}`], ['POST', '/api/subscriptions'], ['POST', `/api/subscriptions/${id}/cancel`],
      ['POST', `/api/subscriptions/${id}/plan`], ['GET', `/api/subscriptions/${id}/rating`],
      ['GET', '/api/usage?subscription=x'], ['POST', '/api/usage'], ['POST', '/api/close'],
    ]
    for (const [m, p] of routes) {
      const res = m === 'GET' ? await app.get(p) : m === 'PATCH' ? await app.patch(p, {}) : m === 'DELETE' ? await app.del(p) : await app.post(p, {})
      expect(res.status, `${m} ${p}`).toBe(403)
    }
    // the provider path has no permission: it is a service's or nobody's
    expect((await app.put(`/api/subscriptions/${id}/provider`, {})).status).toBe(403)
  })
})

describe('a permission answer belongs to a credential, not to a person', () => {
  it('with the memory on, a session and a read-only token of the same person get their own answers', async () => {
    const client = new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: 'unused' })
    await registerDefinitions(client)
    const cached = createApp(client, {
      orgBaseUrl: 'http://org.test', customersBaseUrl: 'http://customers.test', invoiceBaseUrl: 'http://invoice.test',
      org: orgAccess('http://org.test', { BILLING_PERMISSION_CACHE_SECONDS: '60' }),
    })
    const call = (token: string, method: string, path: string, body?: unknown) => cached.fetch(new Request(`http://localhost${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId }, ...(body ? { body: JSON.stringify(body) } : {}),
    }))
    const session = makeToken('u-ada')
    const readOnly = signHs256Jwt({ sub: 'u-ada', type: 'human', kind: 'human', via: 'token', credential_id: 'tok_ro', access: ['read'] } as never, JWT_SECRET, 3600)
    // the session asks first: its (full) answer is remembered…
    expect((await call(session, 'POST', '/api/plans', PLAN)).status).toBe(201)
    // …and the same person's read-only token must not inherit it
    expect((await call(readOnly, 'POST', '/api/plans', { ...PLAN, code: 'two' })).status).toBe(403)
    expect((await call(readOnly, 'GET', '/api/plans')).status).toBe(200)
    // the other way round: the read-only answer does not shrink the session's
    expect((await call(session, 'POST', '/api/plans', { ...PLAN, code: 'three' })).status).toBe(201)
    expect(restore!.calls.permissions).toBe(2) // one per credential, then remembered
  })
})

describe('other services are called with the realm token', () => {
  it('customers-service gets the token the request was authenticated with, and the org it resolved', async () => {
    const plan = (await json<{ plan: { id: string } }>(await app.post('/api/plans', PLAN))).plan
    const t = makeToken('u-ada')
    await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: plan.id }, { token: t })
    expect(restore!.calls.customers).toEqual([{ auth: `Bearer ${t}`, org: orgId }])
  })

  it('invoice-service gets it too, for the draft and the finalize of a close', async () => {
    const plan = (await json<{ plan: { id: string } }>(await app.post('/api/plans', PLAN))).plan
    const sub = (await json<{ subscription: { id: string } }>(await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: plan.id }))).subscription
    const t = makeToken('u-ada')
    expect((await app.post('/api/close', { subscription_id: sub.id, force: true }, { token: t })).status).toBe(200)
    expect(restore!.calls.invoices.map((c) => [c.auth, c.org])).toEqual([[`Bearer ${t}`, orgId], [`Bearer ${t}`, orgId]])
  })

  it('an org named by slug is sent to customers by its id', async () => {
    const plan = (await json<{ plan: { id: string } }>(await app.post('/api/plans', PLAN))).plan
    as('owner', {}, { acme: orgId })
    await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: plan.id }, { org: 'acme' })
    expect(restore!.calls.customers.map((c) => c.org)).toEqual([orgId])
  })
})

describe('the service registers its own actions', () => {
  it('posts its manifest to /_/apps/register as the service billing', async () => {
    const seen: { url: string; auth: string; body: { name: string; actions: Record<string, unknown> } }[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), auth: String(new Headers(init?.headers).get('authorization') ?? ''), body: JSON.parse(String(init?.body)) })
      return new Response(JSON.stringify({ app: { name: 'billing' } }), { status: 201, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    const access = orgAccess('http://org.test/api', { JWT_SECRET: 'test-secret-32-chars-long-enough!' }, fetchImpl)
    expect(await registerWithOrg(access, { attempts: 1, log: () => {} })).toBe(true)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe('http://org.test/_/apps/register')
    const claims = JSON.parse(Buffer.from(seen[0]!.auth.split('.')[1]!, 'base64url').toString()) as { sub: string; type: string }
    expect(claims).toMatchObject({ sub: 'billing', type: 'service' })
    expect(seen[0]!.body.name).toBe('billing')
    expect(Object.keys(seen[0]!.body.actions)).toEqual(Object.keys(BILLING_ACTIONS))
  })

  it('a refusal is reported, never thrown', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403, headers: { 'content-type': 'application/json' } })) as typeof fetch
    const access = orgAccess('http://org.test', { JWT_SECRET: 'test-secret-32-chars-long-enough!' }, fetchImpl)
    expect(await registerWithOrg(access, { attempts: 1, log: () => {} })).toBe(false)
  })
})
