/**
 * billing-service 1.7.0: not ready until the projections are registered with
 * foldbase. Before that the API answers `503 not_ready` with `Retry-After`
 * (never a 500 from a missing projection), `/readyz` the same, and `/healthz`
 * stays 200 (liveness) with `ready: false`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, makeServiceToken, makeToken, newOrgId, type TestFoldBase } from './setup.js'
import { createApp, registerDefinitions } from '../app.js'
import { registerDefinitionsWithRetry } from '../lib/foldbase.js'
import { RETRY_AFTER_SECONDS, readiness } from '../lib/ready.js'

let fb: TestFoldBase
let restore: (() => void) | undefined
beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
afterEach(() => { restore?.(); restore = undefined })

const client = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: 'unused' })
const BASES = { orgBaseUrl: 'http://org.test', customersBaseUrl: 'http://customers.test', invoiceBaseUrl: 'http://invoice.test', kv: null }
function build(ready = readiness({ service: 'billing-service', waiting_for: 'its projections are not registered with foldbase yet' })) {
  const orgId = newOrgId()
  const org = fakeOrgService({ [orgId]: 'owner' }, {}, { cus_1: { id: 'cus_1', name: 'Acme' } })
  restore = org
  process.env['BILLING_PERMISSION_CACHE_SECONDS'] = '0'
  const app = createApp(client(), { ...BASES, ready })
  const req = (method: string, path: string, o: { token?: string; body?: unknown } = {}) => app.fetch(new Request(`http://localhost${path}`, {
    method, headers: { authorization: `Bearer ${o.token ?? makeToken()}`, 'x-org-id': orgId, 'content-type': 'application/json' },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  }))
  return { app, req, ready, org }
}
const PLAN = { code: 'pro', name: 'Pro', currency: 'EUR', base_amount_cents: 1900 }

describe('before the projections are registered', () => {
  it('every API route, on every mount, is 503 not_ready with Retry-After; nobody else is asked', async () => {
    const { req, org } = build()
    for (const [method, path] of [['GET', '/api/plans'], ['POST', '/api/plans'], ['GET', '/api/subscriptions'], ['PUT', '/api/subscriptions/s-1/provider'], ['POST', '/api/close'], ['GET', '/plans'], ['GET', '/v1/plans']] as const) {
      const res = await req(method, path, method === 'GET' ? {} : { body: PLAN })
      expect(res.status, `${method} ${path}`).toBe(503)
      expect(res.headers.get('retry-after')).toBe(String(RETRY_AFTER_SECONDS))
      expect(await res.json()).toEqual({ error: 'not_ready', ready: false, service: 'billing-service', message: 'billing-service is starting: its projections are not registered with foldbase yet' })
    }
    // a service gets the same answer: nothing is checked or read before ready
    expect((await req('GET', '/api/plans', { token: makeServiceToken('stripe') })).status).toBe(503)
    expect(org.calls.permissions).toBe(0)
  })

  it('/healthz stays 200 and says ready: false; /readyz is 503; discovery and the contract still answer', async () => {
    const { app } = build()
    const get = (p: string) => app.fetch(new Request(`http://localhost${p}`))
    const health = await get('/healthz')
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true, service: 'billing-service', ready: false })
    const r = await get('/readyz')
    expect(r.status).toBe(503)
    expect(r.headers.get('retry-after')).toBe(String(RETRY_AFTER_SECONDS))
    expect((await r.json()).error).toBe('not_ready')
    expect((await get('/api/.well-known/service')).status).toBe(200)
    expect((await get('/api/openapi.yaml')).status).toBe(200)
  })
})

describe('registration marks it ready, once it works', () => {
  it('failed attempts keep it not ready; the first success opens the API, /readyz and /healthz say ready', async () => {
    const { app, req, ready } = build()
    let n = 0
    const register = async (f: FoldBase) => { if (++n < 3) throw new Error('auth not up'); await registerDefinitions(f) }
    const done = registerDefinitionsWithRetry(client(), { delay_ms: 20, register, ready, log: () => {} })
    await new Promise((r) => setTimeout(r, 5))
    expect(ready.ready).toBe(false)
    expect((await req('GET', '/api/plans')).status).toBe(503)
    expect(await done).toBe(true)
    expect(ready.ready).toBe(true)
    const r = await app.fetch(new Request('http://localhost/readyz'))
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ ready: true, service: 'billing-service' })
    expect(await (await app.fetch(new Request('http://localhost/healthz'))).json()).toEqual({ ok: true, service: 'billing-service', ready: true })
    expect((await req('POST', '/api/plans', { body: PLAN })).status).toBe(201)
    expect((await req('GET', '/api/plans')).status).toBe(200)
  })

  it('a registration that never works leaves it not ready', async () => {
    const { req, ready } = build()
    expect(await registerDefinitionsWithRetry(client(), { attempts: 2, delay_ms: 1, register: async () => { throw new Error('down') }, ready, log: () => {} })).toBe(false)
    expect(ready.ready).toBe(false)
    expect((await req('GET', '/api/plans')).status).toBe(503)
  })

  it('an app built without a readiness (its caller registered first: tests, other services\' e2e) is ready', async () => {
    const orgId = newOrgId()
    restore = fakeOrgService({ [orgId]: 'owner' })
    await registerDefinitions(client())
    const app = createApp(client(), BASES)
    expect((await app.fetch(new Request('http://localhost/readyz'))).status).toBe(200)
    expect((await app.fetch(new Request('http://localhost/api/plans', { headers: { authorization: `Bearer ${makeToken()}`, 'x-org-id': orgId } }))).status).toBe(200)
  })
})
