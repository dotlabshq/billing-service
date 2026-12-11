import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { logger } from 'hono/logger'
import type { Redis } from 'ioredis'
import { createEnv } from '@baseworks/sdk'
import { createApp } from './app.js'
import { openLockCache } from './lib/cache.js'
import { orgAccess, registerWithOrg } from './lib/org.js'
import { billingFoldbase, registerDefinitionsWithRetry } from './lib/foldbase.js'
import { cancelPolicy } from './lib/policy.js'
import { readiness } from './lib/ready.js'

const env = createEnv()

function resolveBase(name: string, gatewayPath: string): string {
  const N = name.toUpperCase()
  const url = process.env[`${N}_SERVICE_URL`] ?? process.env[`${N}_URL`] ??
    (process.env['BASEWORKS_GATEWAY'] ? `${process.env['BASEWORKS_GATEWAY'].replace(/\/$/, '')}${gatewayPath}` : undefined)
  if (!url) throw new Error(`${N}_SERVICE_URL not configured`)
  return url
}
const orgBaseUrl = resolveBase('org', '/org')
const customersBaseUrl = resolveBase('customers', '/customers')
const invoiceBaseUrl = resolveBase('invoice', '/invoice')

// Optional cache for the period-close lock: the CACHE binding (BILLING_KV_BINDING
// to name another), resolved by the sdk. Absent or not answering = no lock; the
// close stays idempotent through its per-(subscription, period) marker (ADR-011 §3).
const kvBinding = process.env['BILLING_KV_BINDING'] ?? 'CACHE'
const kv = await openLockCache(() => env.kv<Redis>(kvBinding))

const root = new Hono()
root.use('*', logger())
// What a person may do here is org-service's to say. This service tells it what its actions ask for, in the
// background: it does not wait and does not fail without it, and until it succeeds people are refused.
const org = orgAccess(orgBaseUrl)
// foldbase: a fixed FOLDBASE_TOKEN (deprecated) or, without one, a token from
// auth for audience `foldbase`, on the same credential as `org` (ADR 0013).
const { fb } = billingFoldbase(org.tokens)
// In the background, like the registration with org: auth or foldbase may not be up yet. Until it has
// worked the API answers 503 not_ready (Retry-After) and /readyz says so; /healthz stays 200.
const ready = readiness({ service: 'billing-service', waiting_for: 'its projections are not registered with foldbase yet' })
void registerDefinitionsWithRetry(fb, { ready })
const policy = cancelPolicy((name) => env.var(name))
root.route('/', createApp(fb, { orgBaseUrl, customersBaseUrl, invoiceBaseUrl, kv, org, policy, ready }))
void registerWithOrg(org)

const port = Number(env.var('PORT') ?? 3000)
serve({ fetch: root.fetch, port }, () => console.log(`billing-service listening on :${port}  (org PDP: ${orgBaseUrl}, lock: ${kv ? `redis (${kvBinding})` : 'none'})`))
