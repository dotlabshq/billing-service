import { FoldBase } from '@baseworks/foldbase'
import { EnvVarSource } from '@baseworks/sdk'
import { foldbaseToken, type FoldbaseTokenMode, type ServiceTokens } from '@baseworks/auth/service-token'
import { registerDefinitions } from '../app.js'
import type { Readiness } from './ready.js'

/**
 * billing-service's foldbase client (workspace ADR 0013, stage 1).
 *
 *   FOLDBASE_SERVICE_URL (or FOLDBASE_URL, or BASEWORKS_GATEWAY + /foldbase)  where foldbase is
 *   FOLDBASE_TOKEN   deprecated: a fixed token minted with the realm's shared secret. Used as
 *                    before when set, with a deprecation line at boot; removed in the next major.
 *
 * Without `FOLDBASE_TOKEN`, the token comes from auth-service for audience
 * `foldbase`, with the same credential billing uses for its other calls as itself
 * (`SERVICE_PRIVATE_KEY`, else `BILLING_SERVICE_CLIENT_SECRET`), renewed before it
 * ends. auth must list billing for it: `AUTH_SERVICE_AUDIENCES=foldbase=…,billing`.
 * Nothing is asked at boot; the first request to foldbase asks.
 */
export function billingFoldbase(tokens: ServiceTokens | null, env: Record<string, string | undefined> = process.env, log?: (line: string) => void): { fb: FoldBase; mode: FoldbaseTokenMode } {
  // The same resolution as `createEnv().service('foldbase')` (@baseworks/sdk), so URL and tenant settings are unchanged.
  const binding = new EnvVarSource(env).resolve('service', 'foldbase')
  if (!binding) throw new Error('service "foldbase" not configured — set FOLDBASE_SERVICE_URL or BASEWORKS_GATEWAY')
  const { token, mode } = foldbaseToken({ service: 'billing-service', static_token: binding.token, tokens, ...(log ? { log } : {}) })
  return {
    fb: new FoldBase({ baseUrl: binding.url, ...(token ? { token } : {}), tenant: binding.extra['tenant'] ?? 'platform' }),
    mode,
  }
}

/**
 * Register the projections and policies with foldbase, retrying until it
 * works: foldbase may not be up yet, and with a token from auth neither may
 * auth be (a realm starts in no fixed order). Never throws and never blocks
 * the boot. Until it succeeds `opts.ready` stays not ready: the API answers
 * `503 not_ready` with `Retry-After`, `/readyz` too, and `/healthz` says
 * `ready: false`; on success it is marked ready.
 * The wait between tries doubles from `delay_ms` up to `max_delay_ms`.
 */
export async function registerDefinitionsWithRetry(fb: FoldBase, opts: { attempts?: number; delay_ms?: number; max_delay_ms?: number; log?: (m: string) => void; register?: (fb: FoldBase) => Promise<void>; ready?: Readiness } = {}): Promise<boolean> {
  const attempts = opts.attempts ?? Infinity
  const log = opts.log ?? ((m) => console.log(m))
  const register = opts.register ?? registerDefinitions
  let delay = opts.delay_ms ?? 1_000
  for (let i = 1; i <= attempts; i++) {
    try {
      await register(fb)
      opts.ready?.markReady()
      log(`billing-service: projections registered with foldbase${i > 1 ? ` (attempt ${i})` : ''}`)
      return true
    } catch (err) {
      log(`billing-service: projections not registered yet (attempt ${i}): ${err instanceof Error ? err.message : String(err)}`)
    }
    if (i < attempts) {
      await new Promise((r) => setTimeout(r, delay))
      delay = Math.min(delay * 2, opts.max_delay_ms ?? 30_000)
    }
  }
  return false
}
