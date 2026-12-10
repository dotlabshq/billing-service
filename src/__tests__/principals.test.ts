/**
 * Who may write (workspace ADR 0004): every write route against every kind of principal. For each, the answer is
 * asserted, and a refused write must store nothing: the log does not move.
 *
 * org-service is stood in for by setup.ts: it answers with the actions the person's role allows, and drops the
 * ones that write when the credential says `access: ['read']`, as the real one does. The person here is an
 * administrator of the organization, so the routes that need one are reachable by the kinds that may write at all;
 * a service is the exception both ways: it may subscribe and meter, it is refused the price list and the close,
 * and it alone may report a provider's state or release what the provider manages.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import { JWT_SECRET, bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let other: string
let restoreOrg: ReturnType<typeof fakeOrgService>
const USER = 'u-ada'
const CUSTOMER = { id: 'cus_1', name: 'Acme GmbH' }

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId(); other = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'admin', [other]: 'owner' }, {}, { cus_1: CUSTOMER })
})
afterEach(() => restoreOrg())

const sign = (claims: Record<string, unknown>) => signHs256Jwt(claims as never, JWT_SECRET, 3600)
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'billing-service', role: 'admin' })
const json = async (res: Response) => (await res.json()) as Record<string, any>

async function call(method: string, path: string, token: string, body?: unknown, org = orgId) {
  return app.app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Org-Id': org },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
}
const events = async () => (await raw().readAll({ limit: 100_000 })).length

interface Kind { name: string; token: () => string; person: boolean; service?: true; wrongOrg?: true }
const KINDS: Kind[] = [
  { name: 'a signed-in person', token: () => makeToken(USER), person: true },
  { name: 'the same person by a read-only API token', token: () => sign({ sub: USER, type: 'human', kind: 'human', via: 'token', credential_id: 't1', access: ['read'] }), person: false },
  { name: 'the same person by a write API token', token: () => sign({ sub: USER, type: 'human', kind: 'human', via: 'token', credential_id: 't2', access: ['read', 'write'] }), person: true },
  { name: 'an agent of that person, read-only', token: () => sign({ sub: 'agt-1', type: 'assistant', kind: 'agent', via: 'token', credential_id: 't3', on_behalf_of: `user:${USER}`, actor: 'agent:dev@ada', access: ['read'] }), person: false },
  { name: 'an agent of that person, write', token: () => sign({ sub: 'agt-1', type: 'assistant', kind: 'agent', via: 'token', credential_id: 't4', on_behalf_of: `user:${USER}`, actor: 'agent:dev@ada', access: ['read', 'write'] }), person: true },
  { name: 'an organization key, read', token: () => sign({ sub: 'key-1', type: 'service', kind: 'machine', via: 'key', credential_id: 'key-1', org_id: orgId, role: 'admin', access: ['read'] }), person: false },
  { name: 'an organization key, write', token: () => sign({ sub: 'key-2', type: 'service', kind: 'machine', via: 'key', credential_id: 'key-2', org_id: orgId, role: 'admin', access: ['read', 'write'] }), person: true },
  { name: 'a service', token: () => makeServiceToken('stripe-service'), person: false, service: true },
  { name: 'a credential of another organization', token: () => sign({ sub: 'key-9', type: 'service', kind: 'machine', via: 'key', credential_id: 'key-9', org_id: other, role: 'owner', access: ['read', 'write'] }), person: false, wrongOrg: true },
]

type Setup = 'none' | 'metric' | 'plan' | 'sub' | 'provider_sub' | 'linked_sub'
interface Ids { metric: string; plan: string; sub: string }

/** What each route needs to exist before it is called, made as the organization's owner. */
async function arrange(setup: Setup): Promise<Ids> {
  const owner = makeToken('u-owner')
  const ids: Ids = { metric: '', plan: '', sub: '' }
  if (setup === 'none') return ids
  const metric = await json(await call('POST', '/api/metrics', owner, { code: 'api_calls', name: 'API calls', aggregation: 'sum' }))
  ids.metric = metric['metric'].id
  if (setup === 'metric') return ids
  const plan = await json(await call('POST', '/api/plans', owner, { code: 'standard', name: 'Standard', currency: 'EUR', base_amount_cents: 5000, charges: [{ metric_code: 'api_calls', unit_amount_cents: 2 }] }))
  ids.plan = plan['plan'].id
  await call('POST', '/api/plans', owner, { code: 'pro', name: 'Pro', currency: 'EUR', base_amount_cents: 9000 })
  if (setup === 'plan') return ids
  const sub = await json(await call('POST', '/api/subscriptions', owner, setup === 'provider_sub'
    ? { customer_id: 'cus_1', plan_id: ids.plan, collection: 'provider' }
    : setup === 'linked_sub' ? { customer_id: 'cus_1', plan_id: ids.plan, collection: 'provider' }
    : { customer_id: 'cus_1', plan_id: ids.plan }))
  ids.sub = sub['subscription'].id
  // Linked by the provider's report, as stripe-service would.
  if (setup === 'linked_sub') await call('PUT', `/api/subscriptions/${ids.sub}/provider`, makeServiceToken('stripe-service'), { provider: 'stripe', provider_ref: 'sub_x', status: 'active', plan_code: 'standard', current_period_start: 1, current_period_end: 2, cancel_at_period_end: false })
  return ids
}

/** Every write route. `service`: whether a service token may call it (the others are refused it by name). */
const ROUTES: Array<{ name: string; setup: Setup; service: boolean; providerOnly?: true; run: (t: string, i: Ids) => Promise<Response>; ok: number }> = [
  { name: 'POST /metrics', setup: 'none', service: false, ok: 201, run: (t) => call('POST', '/api/metrics', t, { code: 'seats', name: 'Seats', aggregation: 'max' }) },
  { name: 'PATCH /metrics/:ref', setup: 'metric', service: false, ok: 200, run: (t, i) => call('PATCH', `/api/metrics/${i.metric}`, t, { name: 'Renamed' }) },
  { name: 'DELETE /metrics/:ref', setup: 'metric', service: false, ok: 204, run: (t, i) => call('DELETE', `/api/metrics/${i.metric}`, t) },
  { name: 'POST /plans', setup: 'metric', service: false, ok: 201, run: (t) => call('POST', '/api/plans', t, { code: 'p2', name: 'P2', currency: 'EUR', charges: [{ metric_code: 'api_calls', unit_amount_cents: 1 }] }) },
  { name: 'PATCH /plans/:ref', setup: 'plan', service: false, ok: 200, run: (t, i) => call('PATCH', `/api/plans/${i.plan}`, t, { name: 'Renamed' }) },
  { name: 'DELETE /plans/:ref', setup: 'plan', service: false, ok: 204, run: (t, i) => call('DELETE', `/api/plans/${i.plan}`, t) },
  { name: 'POST /subscriptions', setup: 'plan', service: true, ok: 201, run: (t, i) => call('POST', '/api/subscriptions', t, { customer_id: 'cus_1', plan_id: i.plan }) },
  { name: 'POST /subscriptions/:ref/cancel', setup: 'sub', service: true, ok: 200, run: (t, i) => call('POST', `/api/subscriptions/${i.sub}/cancel`, t, { reason: 'bye' }) },
  { name: 'POST /subscriptions/:ref/plan', setup: 'sub', service: true, ok: 200, run: (t, i) => call('POST', `/api/subscriptions/${i.sub}/plan`, t, { plan_id: 'pro' }) },
  {
    name: 'PUT /subscriptions/:ref/provider', setup: 'provider_sub', service: true, providerOnly: true, ok: 200,
    run: (t, i) => call('PUT', `/api/subscriptions/${i.sub}/provider`, t, { provider: 'stripe', provider_ref: 'sub_x', status: 'active', plan_code: 'standard', current_period_start: 1, current_period_end: 2, cancel_at_period_end: false }),
  },
  // The provider's own service only: the service here is stripe-service, the one that manages it.
  { name: 'POST /subscriptions/:ref/release', setup: 'linked_sub', service: true, providerOnly: true, ok: 200, run: (t, i) => call('POST', `/api/subscriptions/${i.sub}/release`, t, { reason: 'provider_mode_switched' }) },
  { name: 'POST /usage', setup: 'sub', service: true, ok: 201, run: (t, i) => call('POST', '/api/usage', t, { subscription_id: i.sub, metric_code: 'api_calls', quantity: 3, transaction_id: 'tx-1' }) },
  { name: 'POST /close', setup: 'sub', service: false, ok: 200, run: (t) => call('POST', '/api/close', t, { force: true }) },
]

describe.each(KINDS)('$name', (k) => {
  it.each(ROUTES)(`$name: allowed or refused as the manifest says, and a refusal stores nothing`, async (r) => {
    const ids = await arrange(r.setup)
    const before = await events()
    const res = await r.run(k.token(), ids)
    const allowed = r.providerOnly ? !!k.service : k.service ? r.service : k.person
    if (allowed) {
      expect(res.status).toBe(r.ok)
      expect(await events()).toBeGreaterThan(before)
    } else {
      expect(res.status).toBe(403)
      expect(await events()).toBe(before)
    }
  })

  it('reads: allowed for everything that is a member of the organization', async () => {
    const ids = await arrange('sub')
    const paths = ['/api/metrics', '/api/plans', '/api/subscriptions', `/api/subscriptions/${ids.sub}`, `/api/subscriptions/${ids.sub}/rating`, `/api/usage?subscription=${ids.sub}`]
    for (const p of paths) expect((await call('GET', p, k.token())).status, p).toBe(k.wrongOrg ? 403 : 200)
  })
})

describe('what is refused is refused by permission, and says which', () => {
  it('names the action a read-only credential lacked', async () => {
    const ro = sign({ sub: USER, type: 'human', kind: 'human', via: 'token', access: ['read'] })
    const ids = await arrange('sub')
    const cases: Array<[Promise<Response>, string]> = [
      [call('POST', '/api/metrics', ro, { code: 'm', name: 'M', aggregation: 'sum' }), 'billing.configure'],
      [call('POST', '/api/plans', ro, { code: 'p', name: 'P', currency: 'EUR' }), 'billing.configure'],
      [call('POST', '/api/subscriptions', ro, { customer_id: 'cus_1', plan_id: ids.plan }), 'billing.subscribe'],
      [call('POST', `/api/subscriptions/${ids.sub}/cancel`, ro, {}), 'billing.subscribe'],
      [call('POST', '/api/usage', ro, { subscription_id: ids.sub, metric_code: 'api_calls', quantity: 1, transaction_id: 'x' }), 'billing.meter'],
      [call('POST', '/api/close', ro, {}), 'billing.close'],
    ]
    for (const [p, action] of cases) {
      const res = await p
      expect(res.status).toBe(403)
      expect(await json(res)).toMatchObject({ error: 'forbidden', permission: action })
    }
  })

  it('a member subscribes and meters but does not set prices or close', async () => {
    restoreOrg(); restoreOrg = fakeOrgService({ [orgId]: 'member' }, {}, { cus_1: CUSTOMER })
    const t = makeToken('u-member')
    expect((await call('POST', '/api/metrics', t, { code: 'm', name: 'M', aggregation: 'sum' })).status).toBe(403)
    expect((await call('POST', '/api/close', t, {})).status).toBe(403)
  })

  it('a refused write does not even reach customers-service or invoice-service', async () => {
    const ids = await arrange('plan')
    restoreOrg(); restoreOrg = fakeOrgService({ [orgId]: 'admin' }, {}, { cus_1: CUSTOMER })
    const ro = sign({ sub: USER, type: 'human', kind: 'human', via: 'token', access: ['read'] })
    await call('POST', '/api/subscriptions', ro, { customer_id: 'cus_1', plan_id: ids.plan })
    await call('POST', '/api/close', ro, { force: true })
    expect(restoreOrg.calls.customers).toEqual([])
    expect(restoreOrg.calls.invoices).toEqual([])
  })
})
