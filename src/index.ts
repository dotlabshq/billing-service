import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { logger } from 'hono/logger'
import type { Redis } from 'ioredis'
import { createEnv } from '@baseworks/sdk'
import { createApp, registerDefinitions } from './app.js'

const env = createEnv()
const fb = env.service('foldbase')
await registerDefinitions(fb)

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

// Optional cache for the period-close lock (KV_CACHE_URL → ioredis). Absent = no lock;
// correctness still holds via the per-(subscription, period) marker (ADR-011 §3).
const kvBinding = process.env['BILLING_KV_BINDING'] ?? 'CACHE'
const kv = process.env[`KV_${kvBinding}_URL`] ? await env.kv<Redis>(kvBinding) : null

const root = new Hono()
root.use('*', logger())
root.route('/', createApp(fb, { orgBaseUrl, customersBaseUrl, invoiceBaseUrl, kv }))

const port = Number(env.var('PORT') ?? 3000)
serve({ fetch: root.fetch, port }, () => console.log(`billing-service listening on :${port}  (org PDP: ${orgBaseUrl}, lock: ${kv ? 'redis' : 'none'})`))
