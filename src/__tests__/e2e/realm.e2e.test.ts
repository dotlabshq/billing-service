/**
 * billing-service in the realm, end to end, in one process (workspace ADR 0004).
 *
 * ONE foldbase binary, and six real services built in-process: auth, iam, org,
 * customers, invoice and billing. A `fetch` router sends each service's base URL to its app, so
 * they call each other the way they do on a network: billing → org, billing →
 * customers → org, billing → invoice → customers → org, iam → org, org → iam, auth →
 * iam, and every service → auth's
 * JWKS and `/exchange-key`. The realm is ES256-only (no shared secret exists), with
 * service clients in AUTH_SERVICE_CLIENTS. Everything is generated here: no
 * `.env*` file is read, no running service or dev data is touched.
 *
 * What is NOT driven: a browser sign-in. A person "signs in" by auth-service
 * being told the identity the way it tells iam after an OIDC callback (iam
 * `/_/sync`, with a REAL service token from auth's `/api/service-token`), and
 * the session token is minted by auth-service's own mint function (the one its
 * callback uses). From there every step is a real HTTP route.
 *
 * foldbase too has no secret (workspace ADR 0013, billing 1.7.0): the Go binary
 * (0.6.0) verifies tokens through auth-service's JWKS only
 * (`FOLDBASE_REQUIRE_JWKS=1`), and auth-service is also served on a real local
 * port so foldbase can fetch it. billing is given no `FOLDBASE_TOKEN`: its
 * foldbase client is built by its own `billingFoldbase()` and asks auth for a
 * token for audience `foldbase` with its client secret (scenarios 1–8) and, in a
 * second billing, with a key pair (`AUTH_SERVICE_KEYS` + `SERVICE_PRIVATE_KEY`,
 * scenario 9). Scenario 10 shows foldbase refusing a realm-audience token, a
 * session and an HS256 one. The other services' foldbase clients use the test's
 * own client (`e2e-services`), also through auth.
 *
 * The caches are off (role cache, permission cache, exchange memory) except
 * where a scenario is about one.
 *
 * The scenarios run in order and share the world they build.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { serve, type ServerType } from '@hono/node-server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { FoldBase } from '../../../../foldbase/clients/ts/dist/index.js'
// @ts-expect-error — plain ESM helper, no types
import { bootServer } from '../../../../foldbase/conformance/harness.mjs'
import { addDays, todayUtc } from '@baseworks/core'
import { parseJwtPayload } from '@baseworks/auth/jwt'
import { hs256 } from '@baseworks/auth/testing'
import { serviceToken } from '@baseworks/auth/service-token'
import { resetAuthExchange, resetAuthVerifier } from '@baseworks/auth/hono'
import { createApp as createAuth } from '../../../../auth-service/src/app.js'
import { mintIdentityToken } from '../../../../auth-service/src/lib/mint.js'
import { resetRealm } from '../../../../auth-service/src/lib/realm.js'
import { createApp as createIam, registerDefinitions as iamDefinitions } from '../../../../iam-service/src/app.js'
import { orgAccess as iamOrgAccess, registerWithOrg as iamRegister } from '../../../../iam-service/src/lib/org.js'
import { createApp as createOrg, registerDefinitions as orgDefinitions } from '../../../../org-service/src/app.js'
import { createApp as createCustomers, registerDefinitions as customersDefinitions } from '../../../../customers-service/src/app.js'
import { orgAccess as customersOrgAccess } from '../../../../customers-service/src/lib/org.js'
import { createApp as createInvoice, registerDefinitions as invoiceDefinitions } from '../../../../invoice-service/src/app.js'
import { orgAccess as invoiceOrgAccess } from '../../../../invoice-service/src/lib/org.js'
import { createApp as createBilling, registerDefinitions as billingDefinitions } from '../../app.js'
import { orgAccess as billingOrgAccess } from '../../lib/org.js'
import { billingFoldbase, registerDefinitionsWithRetry } from '../../lib/foldbase.js'
import { readiness } from '../../lib/ready.js'

// Real processes (foldbase, auth on a port) beside the rest of the suite: 5 s per scenario is too tight on a busy machine.
vi.setConfig({ testTimeout: 30_000 })
const here = dirname(fileURLToPath(import.meta.url))
const ISSUER = 'https://auth.e2e.test'
const AUDIENCE = 'e2e-realm'
const CLIENT_SECRETS = { 'auth-service': 's0-' + randomBytes(8).toString('hex'), customers: 's1-' + randomBytes(8).toString('hex'), invoice: 's4-' + randomBytes(8).toString('hex'), billing: 's5-' + randomBytes(8).toString('hex'), stripe: 's6-' + randomBytes(8).toString('hex'), iam: 's2-' + randomBytes(8).toString('hex'), e2eapp: 's3-' + randomBytes(8).toString('hex'), 'e2e-services': 's9-' + randomBytes(8).toString('hex') }
/** billing's key pair (method B): the private half for billing's environment, the public half for auth's `AUTH_SERVICE_KEYS`. */
const BILLING_KEY = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const BILLING_PRIVATE_PEM = BILLING_KEY.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
const BILLING_PUBLIC_B64 = Buffer.from(createPublicKey(BILLING_KEY.privateKey).export({ type: 'spki', format: 'pem' }) as string).toString('base64')

class Kv {
  private m = new Map<string, string>()
  async get(k: string) { return this.m.get(k) ?? null }
  async set(k: string, v: string) { this.m.set(k, v); return this }
  async del(k: string) { this.m.delete(k); return this }
}

// ── the world ─────────────────────────────────────────────────────────────────

type Seen = { host: string; method: string; path: string; authorization: string; body: string }
const traffic: Seen[] = []
/** Authorization headers carrying an API token that a service sent ONTO another service (never the first hop). */
const bwtOnward: Seen[] = []
/** Every request to auth's `/service-token`, never cleared: who asked for which audience, proving itself how. */
const serviceTokenAsks: Array<Record<string, unknown>> = []
let inFlight = 0
const savedEnv = { ...process.env }
const realFetch = globalThis.fetch

let fbStop: () => Promise<void>
let fbBase = ''
let fbLog: () => string = () => ''
let authServer: ServerType | undefined
let authPort = 0
/** The test's own foldbase token source: client `e2e-services`, audience `foldbase`, asked of auth. */
let testFbToken: () => Promise<string>
/** What billing's own foldbase wiring said, per billing instance. */
const billingFbLog: Record<string, string[]> = { secret: [], key: [] }
let billingFbMode: Record<string, string> = {}
let readyBefore = true
let readyRegistered = false
type Identity = { (aud?: string): Promise<string>; for(aud?: string): () => Promise<string>; method: string }
let identities: Record<'secret' | 'key', Identity>
let apps: Record<string, { fetch: (r: Request) => Response | Promise<Response> }>
const rawFor = (tenant: string) => new FoldBase({ baseUrl: fbBase, token: testFbToken, tenant }).withAuth({ uid: 'e2e', role: 'admin' })

const router = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input as never, init)
  const host = new URL(req.url).hostname
  const app = apps?.[host]
  if (!app) return realFetch(input as never, init)
  const body = ['GET', 'HEAD'].includes(req.method) ? '' : await req.clone().text()
  const seen = { host, method: req.method, path: new URL(req.url).pathname, authorization: req.headers.get('authorization') ?? '', body }
  traffic.push(seen)
  if (host === 'auth.test' && seen.path === '/api/service-token') serviceTokenAsks.push(JSON.parse(body || '{}'))
  // the first hop of a test's request is the outermost router call; anything inside it is one service calling another
  if (inFlight > 0 && seen.authorization.startsWith('Bearer bwt_')) bwtOnward.push(seen)
  inFlight++
  try { return await app.fetch(req) } finally { inFlight-- }
}) as typeof fetch

interface Res { status: number; body: Record<string, any>; text: string }
async function call(host: string, method: string, path: string, o: { token?: string; body?: unknown; org?: string } = {}): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (o.token) headers['authorization'] = `Bearer ${o.token}`
  if (o.org) headers['x-org-id'] = o.org
  const res = await router(`http://${host}${path}`, { method, headers, ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }) })
  const text = await res.text()
  let body: Record<string, any> = {}
  try { body = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, body, text }
}
const auth = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('auth.test', m, `/api${p}`, o)
const iam = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('iam.test', m, `/api${p}`, o)
const org = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('org.test', m, `/api${p}`, o)
const cust = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('customers.test', m, `/api${p}`, o)
const inv = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('invoice.test', m, `/api${p}`, o)
const bill = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('billing.test', m, `/api${p}`, o)

const decode = (jwt: string) => parseJwtPayload(jwt) as Record<string, any>
const bearerOf = (s: Seen) => s.authorization.replace(/^Bearer /, '')
async function eventually<T>(fn: () => Promise<T | false | undefined | null>, ms = 5000): Promise<T> {
  const until = Date.now() + ms
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > until) throw new Error('eventually: gave up'); await new Promise((r) => setTimeout(r, 25)) }
}

interface Person { id: string; handle: string; email: string; session: string }
async function signIn(name: string): Promise<Person> {
  // What auth-service does after an OIDC callback: tell iam who this is, as itself.
  const svc = await auth('POST', '/service-token', { body: { client_id: 'auth-service', client_secret: CLIENT_SECRETS['auth-service'] } })
  expect(svc.status).toBe(200)
  const synced = await call('iam.test', 'POST', '/_/sync', { token: svc.body['token'], body: { subject: `sub-${name}`, issuer: 'https://idp.e2e.test', email: `${name}@e2e.test`, name } })
  expect(synced.status).toBe(200)
  const id = synced.body['user'].id as string
  const session = (await mintIdentityToken({ sub: id, type: 'human', expires_in_seconds: 3600 }))!
  const me = await iam('GET', '/me', { token: session })
  return { id, handle: me.body['user'].handle, email: `${name}@e2e.test`, session }
}

const P = {} as Record<'ada' | 'bob' | 'carol' | 'dan' | 'eve', Person>
let A = { id: '', slug: 'acme', short_id: '' }
let B = { id: '', slug: 'globex', short_id: '' }

beforeAll(async () => {
  // The realm: an ES256 key made here, a realm with no shared secret.
  const pemKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  Object.assign(process.env, {
    AUTH_SIGNING_KEY: Buffer.from(pemKey()).toString('base64'),
    AUTH_ISSUER: ISSUER, AUTH_AUDIENCE: AUDIENCE, APP_PUBLIC_URL: ISSUER,
    AUTH_SERVICE_CLIENTS: Object.entries(CLIENT_SECRETS).map(([k, v]) => `${k}:${v}`).join(','),
    // billing may also prove itself with a key (method B); billing and the test's client may ask for foldbase tokens
    AUTH_SERVICE_KEYS: `billing=${BILLING_PUBLIC_B64}`,
    AUTH_SERVICE_AUDIENCES: 'foldbase=billing,e2e-services',
    AUTH_JWKS_URI: 'http://auth.test/api/.well-known/jwks.json', AUTH_URL: 'http://auth.test/api',
    IAM_SERVICE_URL: 'http://iam.test', ORG_SERVICE_URL: 'http://org.test',
    ORG_ROLE_CACHE_SECONDS: '0', CUSTOMERS_PERMISSION_CACHE_SECONDS: '0', INVOICE_PERMISSION_CACHE_SECONDS: '0', BILLING_PERMISSION_CACHE_SECONDS: '0', AUTH_EXCHANGE_CACHE: 'off', AUTH_AUDIT: 'off',
    IAM_VERIFY_CALLERS: 'auth-service', CUSTOMERS_SERVICE_CLIENT_SECRET: CLIENT_SECRETS.customers, INVOICE_SERVICE_CLIENT_SECRET: CLIENT_SECRETS.invoice, BILLING_SERVICE_CLIENT_SECRET: CLIENT_SECRETS.billing, IAM_SERVICE_CLIENT_SECRET: CLIENT_SECRETS.iam,
  })
  delete process.env['JWT_SECRET']
  for (const k of ['FOLDBASE_TOKEN', 'BASEWORKS_TOKEN', 'FOLDBASE_JWT_SECRET', 'SERVICE_PRIVATE_KEY', 'ENFORCE_SERVICE_ACTIONS', 'SERVICE_CALLERS', 'BILLING_SERVICE_CLIENT_ID', 'BILLING_PROVIDER_SERVICES']) delete process.env[k]
  delete process.env['AUTH_SERVICE_URL']
  delete process.env['IAM_ORG_TOKEN_ISSUERS']
  delete process.env['ORG_MEMBERSHIP_WRITERS']
  resetRealm(); resetAuthVerifier(); resetAuthExchange()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('fetch', router)

  // auth-service, the real one, also on a real port: foldbase (a Go process) fetches its JWKS from there.
  const authApp = createAuth({ kv: new Kv() as never })
  authServer = await new Promise<ServerType>((ok) => { const s = serve({ fetch: authApp.fetch, port: 0, hostname: '127.0.0.1' }, () => ok(s)) })
  authPort = (authServer.address() as AddressInfo).port
  // auth answers first: the services ask it for their foldbase tokens while they boot
  apps = { 'auth.test': authApp }

  // foldbase 0.6.0 with no secret at all: ES256 through auth's JWKS, HS256 refused.
  const es = await bootServer({ cmd: './bin/foldbase', dir: resolve(here, '../../../../foldbase/go'), env: {
    FOLDBASE_AUTH: 'service-jwt',
    FOLDBASE_JWKS_URI: `http://127.0.0.1:${authPort}/api/.well-known/jwks.json`,
    FOLDBASE_JWT_ISSUER: ISSUER,
    FOLDBASE_REQUIRE_JWKS: '1',
    FOLDBASE_JWT_SECRET: '', JWT_SECRET: '',
  } })
  fbBase = es.base; fbStop = es.stop; fbLog = es.log
  testFbToken = serviceToken({ auth_url: 'http://auth.test/api', client_id: 'e2e-services', client_secret: CLIENT_SECRETS['e2e-services'], audience: 'foldbase', fetch: router })
  const fbFor = (tenant: string) => new FoldBase({ baseUrl: fbBase, token: testFbToken, tenant })

  const iamFb = fbFor('iam'); await iamDefinitions(iamFb)
  const orgFb = fbFor('org'); await orgDefinitions(orgFb)
  const custFb = fbFor('customers'); await customersDefinitions(custFb)
  const invFb = fbFor('invoice'); await invoiceDefinitions(invFb)

  // billing, wired as index.ts wires it: no FOLDBASE_TOKEN, so its foldbase token comes from auth on its own credential,
  // the same one it registers with org-service as (orgAccess's `tokens`).
  const billEnv = { ...process.env, FOLDBASE_SERVICE_URL: fbBase }
  const billOrg = billingOrgAccess('http://org.test', billEnv, router)
  const billFbWired = billingFoldbase(billOrg.tokens, billEnv, (l) => billingFbLog['secret']!.push(l))
  const billFb = billFbWired.fb
  await billingDefinitions(billFb)
  // the second billing: the same, with SERVICE_PRIVATE_KEY (its secret stays set, and is not used)
  const billKeyEnv = { ...billEnv, SERVICE_PRIVATE_KEY: Buffer.from(BILLING_PRIVATE_PEM).toString('base64') }
  const billKeyOrg = billingOrgAccess('http://org.test', billKeyEnv, router)
  const billKeyFb = billingFoldbase(billKeyOrg.tokens, billKeyEnv, (l) => billingFbLog['key']!.push(l))
  billingFbMode = { secret: billFbWired.mode, key: billKeyFb.mode }
  identities = { secret: billOrg.tokens!, key: billKeyOrg.tokens! }
  // as index.ts boots: not ready until the projections are registered through the JWKS-only foldbase
  const billKeyReady = readiness({ service: 'billing-service', waiting_for: 'its projections are not registered with foldbase yet' })
  readyBefore = billKeyReady.ready
  readyRegistered = await registerDefinitionsWithRetry(billKeyFb.fb, { ready: billKeyReady, attempts: 3, delay_ms: 50, log: () => {} })

  const iamOrg = iamOrgAccess(process.env, router)!
  const custOrg = customersOrgAccess('http://org.test', process.env, router)
  const invOrg = invoiceOrgAccess('http://org.test', process.env, router)
  apps = {
    'auth.test': authApp,
    'iam.test': createIam(iamFb, { org: iamOrg }),
    'org.test': createOrg(orgFb),
    'customers.test': createCustomers(custFb, 'http://org.test', { org: custOrg }),
    'invoice.test': createInvoice(invFb, 'http://org.test', 'http://customers.test/api', { org: invOrg }),
    'billing.test': createBilling(billFb, { orgBaseUrl: 'http://org.test', customersBaseUrl: 'http://customers.test/api', invoiceBaseUrl: 'http://invoice.test/api', kv: null, org: billOrg }),
    'billing-key.test': createBilling(billKeyFb.fb, { orgBaseUrl: 'http://org.test', customersBaseUrl: 'http://customers.test/api', invoiceBaseUrl: 'http://invoice.test/api', kv: null, org: billKeyOrg, ready: billKeyReady }),
  }
  ;(globalThis as Record<string, unknown>)['__e2e'] = { iamOrg, custOrg, invOrg, billOrg, billKeyOrg }
}, 90_000)

afterAll(async () => {
  vi.unstubAllGlobals(); vi.restoreAllMocks()
  process.env = { ...savedEnv }
  resetRealm(); resetAuthVerifier(); resetAuthExchange()
  await fbStop?.()
  await new Promise<void>((r) => (authServer ? authServer.close(() => r()) : r()))
})

const handlers = () => (globalThis as Record<string, any>)['__e2e'] as { iamOrg: { register(): Promise<void> }; custOrg: { register(): Promise<void> }; invOrg: { register(): Promise<void> }; billOrg: { register(): Promise<void> }; billKeyOrg: { register(): Promise<void> } }

// ── scenarios ─────────────────────────────────────────────────────────────────

const BILLING_TYPES = /^(Metric|Plan|Subscription|Usage|Period)/
const billingEvents = async (orgId: string) => (await rawFor(orgId).readAll({ limit: 100_000 })).filter((e) => BILLING_TYPES.test(e.type))
const invoiceEvents = async (orgId: string) => (await rawFor(orgId).readAll({ limit: 100_000 })).filter((e) => /^(Invoice|Payment|Transaction)/.test(e.type))
let acme = ''  // a customer of acme, made through the real customers-service
let plan = { id: '', code: 'standard' }
let free = { id: '', code: 'free' }

const SETUP = { metric: { code: 'api_calls', name: 'API calls', aggregation: 'sum', unit: 'call' }, plan: { code: 'standard', name: 'Standard', currency: 'EUR', base_amount_cents: 5000, charges: [{ metric_code: 'api_calls', unit_amount_cents: 2 }] } }

describe('1. boot: refused until billing has registered its actions, and allowed after', () => {
  it('registers as itself with a service token auth-service issued to it', async () => {
    for (const n of ['ada', 'bob', 'carol', 'dan', 'eve'] as const) P[n] = await signIn(n)
    const a = await org('POST', '/orgs', { token: P.ada.session, body: { name: 'Acme', slug: 'acme' } })
    expect(a.status).toBe(201)
    A = { id: a.body['org'].id, slug: 'acme', short_id: a.body['org'].short_id }
    const b = await org('POST', '/orgs', { token: P.eve.session, body: { name: 'Globex', slug: 'globex' } })
    B = { id: b.body['org'].id, slug: 'globex', short_id: b.body['org'].short_id }
    for (const [who, role] of [['bob', 'member'], ['carol', 'viewer'], ['dan', 'admin']] as const) {
      expect((await org('POST', '/orgs/acme/members', { token: P.ada.session, body: { user_id: P[who].id, role } })).status).toBe(201)
    }
    expect((await org('POST', '/orgs/globex/members', { token: P.eve.session, body: { user_id: P.bob.id, role: 'member' } })).status).toBe(201)

    // before: org-service knows no `billing` app, so nobody is allowed anything, the owner included
    const before = await bill('GET', '/plans', { token: P.ada.session, org: 'acme' })
    expect(before.status).toBe(403)
    expect(before.body).toMatchObject({ error: 'forbidden', permission: 'billing.read' })

    await handlers().custOrg.register()
    await handlers().invOrg.register()
    await handlers().billOrg.register()
    await handlers().iamOrg.register()
    const apps = (await org('GET', '/apps', { token: P.ada.session })).body['apps'] as Array<{ name: string; actions?: Record<string, unknown> }>
    expect(apps.map((x) => x.name)).toEqual(expect.arrayContaining(['customers', 'invoice', 'billing']))
    expect((await rawFor('org').readAll({ limit: 10_000 })).some((e) => e.type === 'AppRegistered' && e.actor === 'service:billing')).toBe(true)

    const after = await bill('GET', '/plans', { token: P.bob.session, org: 'acme' })
    expect(after.status).toBe(200)
    expect(after.body).toMatchObject({ plans: [] })
  })
})

describe('2. a person\'s session: price list, subscribe, meter, rate, close into a real invoice', () => {
  it('the price list is an administrator\'s; a member subscribes and meters; stored with who did it', async () => {
    const c = await cust('POST', '/customers', { token: P.ada.session, org: 'acme', body: { name: 'Acme Ltd' } })
    expect(c.status).toBe(201)
    acme = c.body['customer'].id

    // a member may not set prices
    expect((await bill('POST', '/metrics', { token: P.bob.session, org: 'acme', body: SETUP.metric })).body).toMatchObject({ error: 'forbidden', permission: 'billing.configure' })
    expect((await bill('POST', '/metrics', { token: P.dan.session, org: 'acme', body: SETUP.metric })).status).toBe(201)
    const p = await bill('POST', '/plans', { token: P.dan.session, org: 'acme', body: SETUP.plan })
    expect(p.status).toBe(201)
    plan = { id: p.body['plan'].id, code: 'standard' }
    expect(p.body['plan']).toMatchObject({ base_amount_cents: 5000, charges: [{ metric_code: 'api_calls', unit_amount_cents: 2 }] })
    const f = await bill('POST', '/plans', { token: P.dan.session, org: 'acme', body: { code: 'free', name: 'Free', currency: 'EUR' } })
    free = { id: f.body['plan'].id, code: 'free' }

    traffic.length = 0
    const s = await bill('POST', '/subscriptions', { token: P.bob.session, org: 'acme', body: { customer_id: acme, plan_id: 'standard' } })
    expect(s.status).toBe(201)
    expect(s.body['subscription']).toMatchObject({ customer_id: acme, customer_name: 'Acme Ltd', plan_code: 'standard', status: 'active', collection: 'invoice' })
    // billing asked customers, with the person's own session token, for the org it resolved
    const toCustomers = traffic.filter((t) => t.host === 'customers.test')
    expect(toCustomers.length).toBeGreaterThanOrEqual(1)
    expect(bearerOf(toCustomers[0]!)).toBe(P.bob.session)

    const sid = s.body['subscription'].id
    expect((await bill('POST', '/usage', { token: P.bob.session, org: 'acme', body: { subscription_id: sid, metric_code: 'api_calls', quantity: 100, transaction_id: 't-1' } })).status).toBe(201)
    // the same transaction again is a no-op, not a second reading
    await bill('POST', '/usage', { token: P.bob.session, org: 'acme', body: { subscription_id: sid, metric_code: 'api_calls', quantity: 100, transaction_id: 't-1' } })
    expect((await bill('GET', `/usage?subscription=${sid}`, { token: P.carol.session, org: 'acme' })).body['usage']).toHaveLength(1)
    expect((await bill('GET', `/subscriptions/${sid}/rating`, { token: P.carol.session, org: 'acme' })).body['rating']).toMatchObject({ base_amount_cents: 5000, total_cents: 5200, lines: [{ metric_code: 'api_calls', quantity: 100, amount_cents: 200 }] })

    const evs = await billingEvents(A.id)
    expect(evs.map((e) => e.type)).toEqual(['MetricCreated', 'PlanCreated', 'PlanCreated', 'SubscriptionCreated', 'UsageRecorded'])
    for (const e of evs) {
      const who = ['MetricCreated', 'PlanCreated'].includes(e.type) ? P.dan : P.bob
      expect(e.actor).toBe(`user:${who.id}`)
      expect((e as any).metadata.audit).toMatchObject({ kind: 'human', actor_id: who.id, via: 'session', org_id: A.id, client: 'api' })
    }
    expect(await billingEvents(B.id)).toHaveLength(0)
  })

  it('a viewer reads and cannot write; an unknown customer is refused and nothing is stored', async () => {
    const before = (await billingEvents(A.id)).length
    expect((await bill('GET', '/subscriptions', { token: P.carol.session, org: 'acme' })).body['subscriptions']).toHaveLength(1)
    const refused = await bill('POST', '/subscriptions', { token: P.carol.session, org: 'acme', body: { customer_id: acme, plan_id: 'free' } })
    expect(refused.status).toBe(403)
    expect(refused.body).toMatchObject({ permission: 'billing.subscribe' })
    const ghost = await bill('POST', '/subscriptions', { token: P.bob.session, org: 'acme', body: { customer_id: 'cus_ghost', plan_id: 'free' } })
    expect(ghost.status).toBe(404)
    expect(ghost.body['error']).toBe('customer_not_found')
    expect((await billingEvents(A.id)).length).toBe(before)
    // eve, in the other organization, is not a member of acme, and sees nothing in her own
    expect((await bill('GET', '/plans', { token: P.eve.session, org: 'acme' })).status).toBe(403)
    expect((await bill('GET', '/plans', { token: P.eve.session, org: 'globex' })).body['plans']).toEqual([])
  })

  it('an administrator closes the period: a real invoice, drafted and finalized at invoice-service with the realm token', async () => {
    const sub = (await rawFor(A.id).query('subscriptions', {})).rows[0] as Record<string, any>
    traffic.length = 0
    // closed before its period ended (an `as_of` ahead of the clock): the invoice is dated today, not a day to come
    const today = todayUtc(), dueDate = addDays(today, 14)
    const closed = await bill('POST', '/close', { token: P.dan.session, org: 'acme', body: { subscription_id: sub['id'], as_of: sub['current_period_end'] + 1, due_date: dueDate } })
    expect(closed.status).toBe(200)
    expect(closed.body['report'].closed).toHaveLength(1)
    expect(closed.body['report'].closed[0]).toMatchObject({ subscription_id: sub['id'], total_cents: 5200, invoice_number: 1, status: 'closed' })
    const toInvoice = traffic.filter((t) => t.host === 'invoice.test') // before the test asks invoice-service itself

    // invoice-service really holds it: finalized, numbered, for the customer, with the lines billing sent
    const inv1 = (await inv('GET', '/invoices', { token: P.carol.session, org: 'acme' })).body['invoices'][0]
    expect(inv1).toMatchObject({ customer_id: acme, status: 'finalized', number: 1, total_cents: 5200, document_date: today, due_date: dueDate, currency: 'EUR' })
    expect(closed.body['report'].closed[0].display_number).toBe(inv1.display_number)
    expect(inv1.lines.map((l: any) => [l.description, l.quantity, l.unit_price_cents])).toEqual([['standard base fee', 1, 5000], ['api_calls (100 sum)', 100, 2]])
    // VAT, verified against the real invoice-service: billing sends no tax, so the invoice has none and the plan's price is the total
    expect(inv1.total_cents).toBe(inv1.subtotal_cents)
    expect(inv1.tax_cents ?? 0).toBe(0)
    expect(inv1.lines.every((l: any) => l.product_id == null)).toBe(true)
    // billing called invoice-service with the person's own session token, twice (draft, finalize)
    expect(toInvoice.map((t) => `${t.method} ${t.path}`)).toEqual(['POST /api/invoices', `POST /api/invoices/${inv1.id}/finalize`])
    for (const t of toInvoice) expect(bearerOf(t)).toBe(P.dan.session)
    // the invoice's own events say who caused them: the same administrator, through invoice
    for (const e of await invoiceEvents(A.id)) expect(e.actor).toBe(`user:${P.dan.id}`)

    // billing's own: the marker and the roll carry the close request's envelope
    const evs = await billingEvents(A.id)
    expect(evs.filter((e) => ['PeriodClosed', 'SubscriptionPeriodRolled'].includes(e.type)).map((e) => e.type).sort()).toEqual(['PeriodClosed', 'SubscriptionPeriodRolled'])
    for (const e of evs.filter((x) => ['PeriodClosed', 'SubscriptionPeriodRolled'].includes(x.type))) {
      expect(e.actor).toBe(`user:${P.dan.id}`)
      expect((e as any).metadata.audit).toMatchObject({ kind: 'human', actor_id: P.dan.id, org_id: A.id })
    }
    // run twice: nothing is invoiced twice
    const again = await bill('POST', '/close', { token: P.dan.session, org: 'acme', body: { subscription_id: sub['id'], as_of: sub['current_period_end'] + 1 } })
    expect(again.body['report'].closed).toEqual([])
    expect((await invoicesOf(A.id))).toBe(1)
  })
})
const invoicesOf = async (orgId: string) => (await rawFor(orgId).query('invoices', {})).rows.length

let roToken = { secret: '', id: '' }
describe('3. a read-only personal API token', () => {
  it('reads, is refused every write (permission named), and nothing is stored', async () => {
    const issued = await iam('POST', '/tokens', { token: P.dan.session, body: { name: 'ro', type: 'user', scopes: ['read'] } })
    expect(issued.status).toBe(201)
    roToken = { secret: issued.body['secret'], id: issued.body['token'].id }
    expect(roToken.secret).toMatch(/^bwt_/)

    const before = (await billingEvents(A.id)).length + (await invoiceEvents(A.id)).length
    expect((await bill('GET', '/plans', { token: roToken.secret, org: 'acme' })).body['plans']).toHaveLength(2)
    const sid = ((await rawFor(A.id).query('subscriptions', {})).rows[0] as Record<string, any>)['id']
    const writes: Array<[string, string, unknown, string]> = [
      ['POST', '/metrics', { code: 'm', name: 'M', aggregation: 'sum' }, 'billing.configure'],
      ['POST', '/plans', { code: 'p', name: 'P', currency: 'EUR' }, 'billing.configure'],
      ['POST', '/subscriptions', { customer_id: acme, plan_id: 'free' }, 'billing.subscribe'],
      ['POST', `/subscriptions/${sid}/cancel`, {}, 'billing.subscribe'],
      ['POST', '/usage', { subscription_id: sid, metric_code: 'api_calls', quantity: 1, transaction_id: 'ro' }, 'billing.meter'],
      ['POST', '/close', { force: true }, 'billing.close'],
      ['PATCH', '/plans/standard', { limits: { projects: 1 } }, 'billing.configure'],
      ['PATCH', `/subscriptions/${sid}`, { limits_override: { projects: 1 } }, 'billing.configure'],
    ]
    for (const [m, p, body, permission] of writes) {
      const r = await bill(m, p, { token: roToken.secret, org: 'acme', body })
      expect(r.status, `${m} ${p}`).toBe(403)
      expect(r.body).toMatchObject({ error: 'forbidden', permission })
    }
    expect((await billingEvents(A.id)).length + (await invoiceEvents(A.id)).length).toBe(before)
    // a refusal is not a revocation
    expect((await bill('GET', '/plans', { token: roToken.secret, org: 'acme' })).status).toBe(200)
  })
})

let rwToken = { secret: '', id: '' }
describe('4. a write personal API token', () => {
  it('closes a period; billing got the bwt_, and nothing past billing ever did', async () => {
    const issued = await iam('POST', '/tokens', { token: P.dan.session, body: { name: 'rw', type: 'user', scopes: ['read', 'write'] } })
    rwToken = { secret: issued.body['secret'], id: issued.body['token'].id }
    // a second customer on the free plan, then a forced close of a paid one: use a fresh customer on `standard`
    const c2 = (await cust('POST', '/customers', { token: P.ada.session, org: 'acme', body: { name: 'Beta Ltd' } })).body['customer'].id
    const sub = await bill('POST', '/subscriptions', { token: rwToken.secret, org: 'acme', body: { customer_id: c2, plan_id: 'standard' } })
    expect(sub.status).toBe(201)

    traffic.length = 0; bwtOnward.length = 0
    const closed = await bill('POST', '/close', { token: rwToken.secret, org: 'acme', body: { subscription_id: sub.body['subscription'].id, force: true } })
    expect(closed.status).toBe(200)
    expect(closed.body['report'].closed[0]).toMatchObject({ total_cents: 5000, invoice_number: 2 })

    // billing received the API token; it went to auth once to be exchanged…
    expect(traffic.find((t) => t.host === 'billing.test')!.authorization).toBe(`Bearer ${rwToken.secret}`)
    const exchanges = traffic.filter((t) => t.host === 'auth.test' && t.path === '/api/exchange-key')
    expect(exchanges.length).toBeGreaterThanOrEqual(1)
    expect(JSON.parse(exchanges[0]!.body).token).toBe(rwToken.secret)
    // …and everything billing sent on (org-service, invoice-service, and invoice's own calls to customers and org) carried a realm token
    expect(traffic.some((t) => t.host === 'invoice.test')).toBe(true)
    for (const t of traffic.filter((x) => ['org.test', 'customers.test', 'invoice.test'].includes(x.host))) {
      expect(t.authorization, `${t.host} ${t.method} ${t.path}`).not.toContain('bwt_')
      expect(t.authorization.split('.')).toHaveLength(3)
    }
    expect(decode(bearerOf(traffic.find((t) => t.host === 'invoice.test')!))).toMatchObject({ sub: P.dan.id, kind: 'human', via: 'token', credential_id: rwToken.id, access: ['read', 'write'], iss: ISSUER, aud: AUDIENCE })
    expect(bwtOnward).toEqual([])
    // the secret appears on no wire other than the request to be exchanged and the one to billing
    const leaks = traffic.filter((t) => (t.authorization + t.body).includes(rwToken.secret) && !(t.host === 'billing.test' || (t.host === 'auth.test' && t.path === '/api/exchange-key') || (t.host === 'iam.test' && t.path === '/_/tokens/verify')))
    expect(leaks).toEqual([])

    // stored under the token's own credential, in billing's log and in the invoice it caused
    const marker = (await billingEvents(A.id)).filter((e) => e.type === 'PeriodClosed').at(-1)!
    expect(marker.actor).toBe(`user:${P.dan.id}`)
    expect((marker as any).metadata.audit).toMatchObject({ kind: 'human', via: 'token', credential_id: rwToken.id, org_id: A.id })
    const drafted = (await invoiceEvents(A.id)).filter((e) => e.type === 'InvoiceDrafted').at(-1)!
    expect((drafted as any).metadata.audit).toMatchObject({ kind: 'human', via: 'token', credential_id: rwToken.id, org_id: A.id })

    // limits as data: the write token (an administrator's) sets a plan's limits and one customer's override; a member may not
    const subId = sub.body['subscription'].id
    expect((await bill('PATCH', '/plans/standard', { token: rwToken.secret, org: 'acme', body: { limits: { projects: 3, seats: 10 } } })).body['plan'].limits).toEqual({ projects: 3, seats: 10 })
    const set = await bill('PATCH', `/subscriptions/${subId}`, { token: rwToken.secret, org: 'acme', body: { limits_override: { seats: null } } })
    expect(set.body['subscription']).toMatchObject({ limits: { projects: 3, seats: null }, limits_override: { seats: null } })
    expect((await bill('PATCH', `/subscriptions/${subId}`, { token: P.bob.session, org: 'acme', body: { limits_override: { seats: 1 } } })).body).toMatchObject({ permission: 'billing.configure' })
    expect((await bill('GET', `/subscriptions/${subId}`, { token: P.carol.session, org: 'acme' })).body['subscription'].limits).toEqual({ projects: 3, seats: null })
    const lim = (await billingEvents(A.id)).filter((e) => e.type === 'SubscriptionLimitsSet').at(-1)!
    expect((lim as any).metadata.audit).toMatchObject({ kind: 'human', via: 'token', credential_id: rwToken.id, org_id: A.id })
  })
})

let agent = { id: '', actor: '', secret: '', tokenId: '' }
describe('5. an agent', () => {
  it('acts for its owner, is recorded as the agent, and its token is what billing sends on', async () => {
    const created = await iam('POST', '/agents', { token: P.bob.session, body: { name: 'dev' } })
    expect(created.status).toBe(201)
    agent = { id: created.body['agent'].id, actor: created.body['agent'].actor, secret: '', tokenId: '' }
    expect(agent.actor).toBe(`agent:dev@${P.bob.handle}`)
    const issued = await iam('POST', `/agents/${agent.id}/tokens`, { token: P.bob.session, body: { name: 'laptop', access: 'write', org_id: A.id } })
    expect(issued.status).toBe(201)
    agent.secret = issued.body['secret']; agent.tokenId = issued.body['token'].id

    const c3 = (await cust('POST', '/customers', { token: P.ada.session, org: 'acme', body: { name: 'Gamma Ltd' } })).body['customer'].id
    traffic.length = 0; bwtOnward.length = 0
    const made = await bill('POST', '/subscriptions', { token: agent.secret, org: 'acme', body: { customer_id: c3, plan_id: 'free' } })
    expect(made.status).toBe(201)
    expect(bwtOnward).toEqual([])
    expect(decode(bearerOf(traffic.find((t) => t.host === 'customers.test')!))).toMatchObject({ sub: agent.id, kind: 'agent', actor: agent.actor, on_behalf_of: `user:${P.bob.id}`, org_id: A.id })

    const stored = (await billingEvents(A.id)).find((e) => e.type === 'SubscriptionCreated' && e.actor === agent.actor)!
    expect((stored as any).metadata.audit).toMatchObject({ kind: 'agent', actor: agent.actor, on_behalf_of: `user:${P.bob.id}`, via: 'token', credential_id: agent.tokenId, org_id: A.id })

    // it meters and cancels like its member owner may; it does not set prices, and not in the other organization where its owner is also a member
    const sid = made.body['subscription'].id
    expect((await bill('POST', `/subscriptions/${sid}/cancel`, { token: agent.secret, org: 'acme', body: { reason: 'test' } })).status).toBe(200)
    expect((await bill('POST', '/plans', { token: agent.secret, org: 'acme', body: { code: 'agentplan', name: 'A', currency: 'EUR' } })).body).toMatchObject({ permission: 'billing.configure' })
    expect((await bill('GET', '/plans', { token: P.bob.session, org: 'globex' })).status).toBe(200)
    for (const ref of [B.slug, B.id, B.short_id]) expect((await bill('GET', '/plans', { token: agent.secret, org: ref })).status, ref).toBe(403)
    expect(await billingEvents(B.id)).toHaveLength(0)
  })

  it('a read-only agent token reads and is refused a write', async () => {
    const issued = await iam('POST', `/agents/${agent.id}/tokens`, { token: P.bob.session, body: { name: 'ro', access: 'read', org_id: A.id } })
    expect(issued.status).toBe(201)
    const before = (await billingEvents(A.id)).length
    expect((await bill('GET', '/subscriptions', { token: issued.body['secret'], org: 'acme' })).status).toBe(200)
    const r = await bill('POST', '/subscriptions', { token: issued.body['secret'], org: 'acme', body: { customer_id: acme, plan_id: 'free' } })
    expect(r.status).toBe(403)
    expect(r.body).toMatchObject({ permission: 'billing.subscribe' })
    expect((await billingEvents(A.id)).length).toBe(before)
  })
})

describe('6. a machine: an organization key', () => {
  it('a read key reads and cannot write; it is nobody in another organization', async () => {
    const made = await iam('POST', '/orgs/acme/keys', { token: P.dan.session, body: { name: 'ci', role: 'member', access: 'read' } })
    expect(made.status).toBe(201)
    const key = made.body['secret'] as string
    const before = (await billingEvents(A.id)).length
    expect((await bill('GET', '/plans', { token: key, org: 'acme' })).body['plans'].length).toBeGreaterThan(0)
    const w = await bill('POST', '/usage', { token: key, org: 'acme', body: { subscription_id: 'x', metric_code: 'api_calls', quantity: 1, transaction_id: 'k' } })
    expect(w.status).toBe(403)
    expect(w.body).toMatchObject({ permission: 'billing.meter' })
    expect((await bill('GET', '/plans', { token: key, org: 'globex' })).status).toBe(403)
    expect((await billingEvents(A.id)).length).toBe(before)
  })

  it('a write key (role member) meters, is recorded as the machine, and sets no prices', async () => {
    const made = await iam('POST', '/orgs/acme/keys', { token: P.dan.session, body: { name: 'meter', role: 'member', access: 'write' } })
    const key = made.body['secret'] as string
    // The first subscription was closed ahead of the clock above, so "now" lies in a closed period of it.
    const first = ((await rawFor(A.id).query('subscriptions', { where: { customer_id: { eq: acme } } })).rows[0] as Record<string, any>)['id']
    const late = await bill('POST', '/usage', { token: key, org: 'acme', body: { subscription_id: first, metric_code: 'api_calls', quantity: 1, transaction_id: 'k-0' } })
    expect(late.status).toBe(409)
    expect(late.body['error']).toBe('period_closed')
    const c3 = (await cust('POST', '/customers', { token: P.ada.session, org: 'acme', body: { name: 'Gamma Ltd' } })).body['customer'].id
    const sid = (await bill('POST', '/subscriptions', { token: P.bob.session, org: 'acme', body: { customer_id: c3, plan_id: 'standard' } })).body['subscription'].id
    const w = await bill('POST', '/usage', { token: key, org: 'acme', body: { subscription_id: sid, metric_code: 'api_calls', quantity: 7, transaction_id: 'k-1' } })
    expect(w.status).toBe(201)
    const stored = (await billingEvents(A.id)).find((e) => e.actor.startsWith('machine:'))!
    expect(stored.actor).toBe(`machine:meter@${A.id}`)
    expect((stored as any).metadata.audit).toMatchObject({ kind: 'machine', via: 'key', org_id: A.id })
    expect((await bill('POST', '/plans', { token: key, org: 'acme', body: { code: 'k', name: 'K', currency: 'EUR' } })).body).toMatchObject({ permission: 'billing.configure' })
  })
})

describe('7. a payment provider\'s service (stripe-service)', () => {
  it('reports a subscription\'s state as itself; it sets no prices; a person may not report it', async () => {
    const svc = await auth('POST', '/service-token', { body: { client_id: 'stripe', client_secret: CLIENT_SECRETS.stripe } })
    expect(svc.status).toBe(200)
    const token = svc.body['token'] as string
    const c4 = (await cust('POST', '/customers', { token: P.ada.session, org: 'acme', body: { name: 'Delta Ltd' } })).body['customer'].id
    const made = await bill('POST', '/subscriptions', { token: P.bob.session, org: 'acme', body: { customer_id: c4, plan_id: 'standard', collection: 'provider' } })
    expect(made.body['subscription']).toMatchObject({ status: 'incomplete', collection: 'provider' })
    const sid = made.body['subscription'].id
    const state = { provider: 'stripe', provider_ref: 'sub_e2e', status: 'active', plan_code: 'standard', current_period_start: 10, current_period_end: 20, cancel_at_period_end: false }

    // a person, whatever they may do otherwise, may not say the customer paid
    for (const t of [P.ada.session, P.dan.session]) {
      const r = await bill('PUT', `/subscriptions/${sid}/provider`, { token: t, org: 'acme', body: state })
      expect(r.status).toBe(403)
    }
    expect((await bill('GET', `/subscriptions/${sid}`, { token: P.ada.session, org: 'acme' })).body['subscription'].status).toBe('incomplete')

    // the service names the org by id, as stripe-service does
    const ok = await bill('PUT', `/subscriptions/${sid}/provider`, { token, org: A.id, body: state })
    expect(ok.status).toBe(200)
    expect(ok.body['subscription']).toMatchObject({ status: 'active', provider_ref: 'sub_e2e', current_period_end: 20 })
    const ev = (await billingEvents(A.id)).filter((e) => e.type === 'SubscriptionProviderLinked').at(-1)!
    expect(ev.actor).toBe('service:stripe')
    expect((ev as any).metadata.audit).toMatchObject({ kind: 'service', actor_id: 'stripe', org_id: A.id })
    // the same state again writes nothing
    const n = (await billingEvents(A.id)).length
    expect((await bill('PUT', `/subscriptions/${sid}/provider`, { token, org: A.id, body: state })).body['changed']).toEqual([])
    expect((await billingEvents(A.id)).length).toBe(n)

    // a service may subscribe and meter, and is refused the price list and the close
    expect((await bill('POST', '/plans', { token, org: A.id, body: { code: 'z', name: 'Z', currency: 'EUR' } })).body).toMatchObject({ permission: 'billing.configure' })
    expect((await bill('POST', '/close', { token, org: A.id, body: {} })).body).toMatchObject({ permission: 'billing.close' })
    const warned = (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.length
    expect((await bill('POST', '/usage', { token, org: A.id, body: { subscription_id: sid, metric_code: 'api_calls', quantity: 1, transaction_id: 'svc-1' } })).status).toBe(201)
    // ADR 0013 D6: stripe is not listed for billing.meter (no code of stripe's meters), so the call is allowed and logged
    // (1.7.0 logs only; ENFORCE_SERVICE_ACTIONS=1 would refuse it); subscribing is listed and logs nothing
    const lines = (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.slice(warned).map((c) => String(c[0]))
    const notListed = lines.filter((l) => l.includes('service_call_not_listed')).map((l) => JSON.parse(l))
    expect(notListed).toEqual([expect.objectContaining({ service: 'billing', caller: 'stripe', action: 'billing.meter', org_id: A.id })])
  })
})

describe('8. when the owner leaves the organization', () => {
  it('their agent and tokens are refused on the next request', async () => {
    expect((await org('DELETE', `/orgs/acme/members/${P.bob.id}`, { token: P.ada.session })).status).toBe(200)
    const before = (await billingEvents(A.id)).length
    for (const t of [agent.secret, P.bob.session]) {
      expect((await bill('GET', '/plans', { token: t, org: 'acme' })).status).toBe(403)
      expect((await bill('POST', '/subscriptions', { token: t, org: 'acme', body: { customer_id: acme, plan_id: 'free' } })).status).toBe(403)
    }
    expect((await billingEvents(A.id)).length).toBe(before)
  })
})

// ── 9 ─────────────────────────────────────────────────────────────────────────

const BILLING_FB_ASK = { client_id: 'billing', audience: 'foldbase' }

describe('9. billing\'s foldbase token comes from auth: with its client secret, and with a key pair', () => {
  it('the first billing asked with its client secret, for audience foldbase; its token says sub billing, aud foldbase, five minutes', async () => {
    expect(identities.secret.method).toBe('client_secret')
    expect(billingFbMode['secret']).toBe('auth')
    expect(billingFbLog['secret']).toEqual(['billing-service: foldbase token from auth-service (audience foldbase, client_secret)'])
    // it asked at boot (the projections), with the secret, and everything in 1–8 was read and written with it
    const asks = serviceTokenAsks.filter((a) => a['client_id'] === 'billing' && a['audience'] === 'foldbase')
    expect(asks.length).toBeGreaterThanOrEqual(1)
    expect(asks[0]).toEqual({ ...BILLING_FB_ASK, client_secret: CLIENT_SECRETS.billing, expires_in: 300 })
    const claims = decode(await identities.secret.for('foldbase')())
    expect(claims).toMatchObject({ sub: 'billing', type: 'service', aud: 'foldbase', iss: ISSUER })
    expect(claims['exp'] - claims['iat']).toBeLessThanOrEqual(300)
    expect((await billingEvents(A.id)).length).toBeGreaterThan(0)
  })

  it('the second billing proves itself with a signed assertion (no secret sent), registers with org-service, then reads and writes the same foldbase', async () => {
    expect(identities.key.method).toBe('private_key_jwt')
    expect(billingFbMode['key']).toBe('auth')
    expect(billingFbLog['key']).toEqual(['billing-service: foldbase token from auth-service (audience foldbase, private_key_jwt)'])
    // it booted not ready, registered its projections with its own foldbase token, and is ready
    expect(readyBefore).toBe(false)
    expect(readyRegistered).toBe(true)
    expect((await call('billing-key.test', 'GET', '/readyz')).status).toBe(200)
    expect((await call('billing-key.test', 'GET', '/healthz')).body).toEqual({ ok: true, service: 'billing-service', ready: true })
    const before = serviceTokenAsks.length
    // the price list the first billing stored is read through the second; an administrator's change is written through it
    const plans = await call('billing-key.test', 'GET', '/api/plans', { token: P.carol.session, org: 'acme' })
    expect(plans.status, JSON.stringify(plans.body)).toBe(200)
    expect(plans.body['plans'].map((x: any) => x.code)).toEqual(expect.arrayContaining(['standard', 'free']))
    const made = await call('billing-key.test', 'POST', '/api/metrics', { token: P.dan.session, org: 'acme', body: { code: 'by_key', name: 'By key', aggregation: 'sum', unit: 'call' } })
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    expect((await bill('GET', '/metrics', { token: P.carol.session, org: 'acme' })).body['metrics'].map((x: any) => x.code)).toContain('by_key')

    // its foldbase token was asked once, at boot (the projections), with the assertion; cached, so nothing new since
    expect(serviceTokenAsks.slice(before).filter((a) => a['client_id'] === 'billing' && a['audience'] === 'foldbase')).toEqual([])
    const asks = serviceTokenAsks.filter((a) => a['client_id'] === 'billing' && a['audience'] === 'foldbase' && 'client_assertion' in a)
    expect(asks).toHaveLength(1)
    expect(asks[0]).toMatchObject({ ...BILLING_FB_ASK, client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' })
    expect(asks[0]!['client_secret']).toBeUndefined()
    expect(JSON.stringify(serviceTokenAsks.filter((a) => 'client_assertion' in a))).not.toContain(CLIENT_SECRETS.billing)
    expect(decode(asks[0]!['client_assertion'] as string)).toMatchObject({ iss: 'billing', sub: 'billing', aud: ISSUER })
    expect(decode(await identities.key.for('foldbase')())).toMatchObject({ sub: 'billing', type: 'service', aud: 'foldbase', iss: ISSUER })

    // and it registers its actions with org-service as itself, with the realm token the same key pair proves
    const realmAsks = serviceTokenAsks.length
    await handlers().billKeyOrg.register()
    const asked = serviceTokenAsks.slice(realmAsks).filter((a) => a['client_id'] === 'billing')
    expect(asked.every((a) => 'client_assertion' in a && !('client_secret' in a))).toBe(true)
    expect(decode(await identities.key()).aud).toBe(AUDIENCE)
  })
})

// ── 10 ────────────────────────────────────────────────────────────────────────

describe('10. foldbase takes only a foldbase-audience token from auth', () => {
  const asking = async (token: string) => new FoldBase({ baseUrl: fbBase, token, tenant: A.id }).withAuth({ uid: 'e2e', role: 'admin' }).query('subscriptions', {}).then(() => 200, (e: { status?: number }) => e.status ?? 0)

  it('a realm-audience token from the same auth, for the same client, is refused; so are a session and an HS256 token; the foldbase one reads', async () => {
    const realmToken = await identities.secret()
    expect(decode(realmToken)).toMatchObject({ sub: 'billing', type: 'service', aud: AUDIENCE, iss: ISSUER })
    expect(await asking(realmToken)).toBe(401)
    expect(await asking(P.dan.session)).toBe(401)
    expect(await asking(hs256({ sub: 'billing', type: 'service' }, 'any-secret-at-all-32-characters!!'))).toBe(401)
    expect(await asking(await identities.secret.for('foldbase')())).toBe(200)
    expect(fbLog()).not.toMatch(/JWT_SECRET \(deprecated\)/)
  })
})
