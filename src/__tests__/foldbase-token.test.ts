/**
 * billing-service 1.7.0 (workspace ADR 0013, stage 1): where its foldbase token comes
 * from, and the boot that does not wait for auth or foldbase.
 *
 * The foldbase here runs on its own HS256 secret (its standalone mode). The
 * "auth" below is a stand-in that answers `/service-token` with such a token,
 * so the test sees billing ask auth per audience and put the answer on its foldbase
 * requests. The real thing (auth-service and a JWKS-only foldbase) is the e2e.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, type TestFoldBase } from './setup.js'
import { billingIdentity } from '../lib/org.js'
import { billingFoldbase, registerDefinitionsWithRetry } from '../lib/foldbase.js'

let fb: TestFoldBase
beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })

/** auth's `/service-token`, answering every ask with the foldbase test token; records what it was asked. */
function fakeAuth() {
  const asked: Array<Record<string, unknown>> = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe('http://auth.test/api/service-token')
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    asked.push(body)
    return new Response(JSON.stringify({ token: fb.svcToken, expires_in: 300, ...(body['audience'] ? { audience: body['audience'] } : {}) }), { status: 200 })
  }) as typeof fetch
  return { asked, fetchImpl }
}

describe('billingFoldbase: FOLDBASE_TOKEN, else a token from auth, else none', () => {
  it('a fixed FOLDBASE_TOKEN is used as before, with one deprecation line, and auth is never asked', async () => {
    const auth = fakeAuth(); const log = vi.fn()
    const env = { FOLDBASE_SERVICE_URL: fb.base, FOLDBASE_TOKEN: fb.svcToken, AUTH_URL: 'http://auth.test/api', BILLING_SERVICE_CLIENT_SECRET: 's' }
    const { fb: client, mode } = billingFoldbase(billingIdentity(env, auth.fetchImpl), env, log)
    expect(mode).toBe('static')
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0]![0]).toMatch(/^billing-service: FOLDBASE_TOKEN is deprecated \(ADR 0013\)/)
    expect(log.mock.calls[0]![0]).not.toContain(fb.svcToken)
    expect(await registerDefinitionsWithRetry(client, { attempts: 1, log: () => {} })).toBe(true)
    expect(auth.asked).toEqual([])
  })

  it('without it, the token for audience foldbase is asked of auth with billing\'s credential, once, and used', async () => {
    const auth = fakeAuth(); const log = vi.fn()
    const env = { FOLDBASE_URL: fb.base, AUTH_URL: 'http://auth.test/api', BILLING_SERVICE_CLIENT_SECRET: 's' }
    const { fb: client, mode } = billingFoldbase(billingIdentity(env, auth.fetchImpl), env, log)
    expect(mode).toBe('auth')
    expect(log.mock.calls).toEqual([['billing-service: foldbase token from auth-service (audience foldbase, client_secret)']])
    expect(auth.asked).toEqual([]) // nothing at boot
    expect(await registerDefinitionsWithRetry(client, { attempts: 1, log: () => {} })).toBe(true)
    await client.withTenant('org-x').withAuth({ uid: 'billing-service', role: 'admin' }).query('plans', {})
    expect(auth.asked).toEqual([{ client_id: 'billing', client_secret: 's', expires_in: 300, audience: 'foldbase' }])
  })

  it('an empty FOLDBASE_TOKEN is unset', () => {
    const env = { FOLDBASE_SERVICE_URL: fb.base, FOLDBASE_TOKEN: '', AUTH_URL: 'http://auth.test/api', BILLING_SERVICE_CLIENT_SECRET: 's' }
    expect(billingFoldbase(billingIdentity(env), env, () => {}).mode).toBe('auth')
  })

  it('with neither, no token (a foldbase without auth), said once; without a URL, the boot error names the variable', () => {
    const log = vi.fn()
    expect(billingFoldbase(billingIdentity({}), { FOLDBASE_SERVICE_URL: fb.base }, log).mode).toBe('none')
    expect(log).toHaveBeenCalledTimes(1)
    expect(() => billingFoldbase(null, {}, () => {})).toThrow(/FOLDBASE_SERVICE_URL/)
  })
})

describe('registerDefinitionsWithRetry: the boot does not fail while auth or foldbase is not up', () => {
  it('retries until it works, waiting longer each time', async () => {
    let n = 0
    const lines: string[] = []
    const register = async () => { if (++n < 3) throw new Error(`service token for billing (foldbase): fetch failed ${n}`) }
    expect(await registerDefinitionsWithRetry({} as FoldBase, { delay_ms: 1, register, log: (l) => lines.push(l) })).toBe(true)
    expect(n).toBe(3)
    expect(lines).toEqual([
      'billing-service: projections not registered yet (attempt 1): service token for billing (foldbase): fetch failed 1',
      'billing-service: projections not registered yet (attempt 2): service token for billing (foldbase): fetch failed 2',
      'billing-service: projections registered with foldbase (attempt 3)',
    ])
  })

  it('gives up after `attempts` without throwing', async () => {
    const register = async () => { throw new Error('down') }
    expect(await registerDefinitionsWithRetry({} as FoldBase, { attempts: 2, delay_ms: 1, register, log: () => {} })).toBe(false)
  })
})
