import { Hono } from 'hono'
import type { Redis } from 'ioredis'
import type { FoldBase } from '@baseworks/foldbase'
import { PROJECTIONS, POLICIES } from '@baseworks/billing/projections'
import { billingRouter } from './routes/billing.js'
import { StoreError, createStore } from './store.js'

export async function registerDefinitions(fb: FoldBase): Promise<void> {
  for (const p of PROJECTIONS) await fb.putProjection(p.def)
  for (const p of POLICIES) await fb.putPolicy(p)
}

export interface AppDeps {
  /** org-service base URL (membership PDP). */
  orgBaseUrl: string
  /** customers-service base URL (subscription customer resolution). */
  customersBaseUrl: string
  /** invoice-service base URL (period-close invoicing). */
  invoiceBaseUrl: string
  /** Optional cache client for the period-close lock (null = no lock). */
  kv?: Redis | null
}

/** billing-service = the usage-based billing product core (metrics, plans,
 *  subscriptions, usage, period-close). */
export function createApp(fb: FoldBase, deps: AppDeps): Hono {
  const store = createStore(fb)
  const app = new Hono()
  app.get('/healthz', (c) => c.json({ ok: true, service: 'billing-service' }))
  app.route('/', billingRouter(store, deps.orgBaseUrl, deps.customersBaseUrl, deps.invoiceBaseUrl, deps.kv ?? null))
  app.onError((err, c) => {
    if (err instanceof StoreError) return c.json({ error: err.code, message: err.message }, err.status as never)
    const status = (err as { status?: number }).status
    if (typeof status === 'number' && status >= 400 && status < 600) return c.json({ error: (err as { code?: string }).code ?? 'error', message: err.message }, status as never)
    console.error(err)
    return c.json({ error: 'internal', message: 'Internal server error' }, 500)
  })
  return app
}
