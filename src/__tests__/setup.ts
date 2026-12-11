import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { FoldBase } from '@baseworks/foldbase'
import { parseJwtPayload } from '@baseworks/auth/jwt'
import { testRealm } from '@baseworks/auth/testing'
import { BILLING_ACTIONS, type BillingAction } from '../lib/org.js'
// The foldbase conformance harness boots the Go binary as a private sibling.
// @ts-expect-error — plain ESM helper, no types
import { bootServer, signJwt } from '../../../foldbase/conformance/harness.mjs'
import { createApp, registerDefinitions } from '../app.js'
import type { CancelPolicy } from '../lib/policy.js'

const here = dirname(fileURLToPath(import.meta.url))
const FB_SECRET = 'billing-service-foldbase-sec-32ch'

/**
 * The realm the tests' tokens come from: an ES256 key and its JWKS on a local
 * port (`@baseworks/auth/testing`). The service verifies through
 * `AUTH_JWKS_URI` only, as in a real realm (ADR 0013; no shared secret).
 * foldbase below still runs on its own HS256 secret: that is foldbase's
 * standalone mode, kept for unit suites.
 */
export const realm = await testRealm()
export const USER_ID = 'user-test-001'

/**
 * A fresh organization per test.
 *
 * The org id IS the storage tenant here, so two tests sharing one would share a
 * directory — and the isolation this service is built on would be the thing not
 * under test. A unique foldbase tenant on the client does nothing: the store
 * overrides it per request with the org id.
 */
export const newOrgId = (): string => `org-${randomUUID()}`

process.env['AUTH_JWKS_URI'] = realm.jwks_uri
delete process.env['JWT_SECRET']

export interface TestFoldBase {
  base: string
  svcToken: string
  stop: () => Promise<void>
}

/** One foldbase Go sibling per test file, on an in-memory SQLite. */
export async function bootTestFoldBase(): Promise<TestFoldBase> {
  const es = await bootServer({
    cmd: './bin/foldbase',
    dir: resolve(here, '../../../foldbase/go'),
    env: { FOLDBASE_AUTH: 'service-jwt', FOLDBASE_JWT_SECRET: FB_SECRET },
  })
  const svcToken = signJwt({ sub: 'billing-service', type: 'service' }, FB_SECRET)
  return { base: es.base, svcToken, stop: es.stop }
}

export function makeToken(userId = USER_ID): string {
  return realm.sign({ sub: userId, type: 'human' }, 3600)
}

export function makeServiceToken(name = 'svc'): string {
  return realm.sign({ sub: name, type: 'service' }, 3600)
}

/** What a role is allowed by this service's manifest, the way org-service would answer. */
const READ = ['billing.read']
const MEMBER = [...READ, 'billing.subscribe', 'billing.meter']
const ADMIN = [...MEMBER, 'billing.configure', 'billing.close', 'billing.subscription.manage', 'billing.refund.read', 'billing.invoice.attach']
const BY_ROLE: Record<string, string[]> = { viewer: READ, member: MEMBER, admin: ADMIN, owner: ADMIN }

/** Every invoice this service raised while a test ran (the body invoice-service received). */
export const invoicesRaised: { customer_id: string; currency: string; lines: unknown[]; metadata?: Record<string, unknown> }[] = []

export interface FakeInvoice {
  id: string; status: string; customer_id: string; currency: string; total_cents: number
  number: number | null; number_text: string | null; payment_status: string
  display_number?: string | null
}
/** The rest of invoice-service: what it holds, the organization's numbering settings, and whether it answers at all. */
export const invoiceService = {
  down: false,
  numbering: null as { time_zone: string } | null,
  book: new Map<string, FakeInvoice>(),
  /** The document date of the series' latest numbered invoice: as at invoice-service, nothing is finalized before it. */
  latest_date: null as string | null,
  /** Run on every finalize before it is judged: how a test lets another invoice get in between. */
  racing: null as (() => void) | null,
}

/** The body of every finalize call while a test ran. */
export const finalizesSent: Record<string, unknown>[] = []

export interface FakeOrgOptions {
  /** false: the app's manifest is not registered, so nobody is allowed anything. */
  registered?: boolean
  /** true: `/authz/permissions` fails, as when org-service is down mid-request. */
  permissionsDown?: boolean
}

/** What the fake saw on the wire: how many permission questions, and the headers each downstream call carried. */
export interface FakeCalls {
  permissions: number
  customers: Array<{ auth: string | null; org: string | null }>
  invoices: Array<{ url: string; auth: string | null; org: string | null }>
}

/**
 * Stand in for the three services this one calls: org-service (the PDP: who is a member, and which of this
 * service's actions they may do), customers-service (a subscription binds a customer) and invoice-service
 * (closing a period raises an invoice).
 *
 * `roles` maps an org id to what the PDP says; anything absent answers `none`, which is how a non-member looks.
 * `customers` maps a reference to the customer it resolves to; anything absent answers 404, which is how a
 * subscription for nobody is refused. Invoices are recorded in `invoicesRaised` so a test can assert that a close
 * raised exactly one — the property the close marker exists to guarantee. `calls` lists the Authorization header
 * each downstream request carried: what a service forwards is the realm token, never the raw header.
 */
export function fakeOrgService(
  roles: Record<string, string>,
  aliases: Record<string, string> = {},
  customers: Record<string, { id: string; name: string }> = {},
  o: FakeOrgOptions = {},
) {
  invoicesRaised.length = 0
  finalizesSent.length = 0
  invoiceService.down = false
  invoiceService.numbering = null
  invoiceService.book.clear()
  invoiceService.latest_date = null
  invoiceService.racing = null
  const realFetch = globalThis.fetch
  const answer = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const calls: FakeCalls = { permissions: 0, customers: [], invoices: [] }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('http://invoice.test')) {
      const h = new Headers(init?.headers)
      calls.invoices.push({ url, auth: h.get('authorization'), org: h.get('x-org-id') })
      if (invoiceService.down) throw new TypeError('fetch failed')
      if ((init?.method ?? 'GET') === 'GET') {
        if (url.endsWith('/settings/numbering')) return answer({ numbering: invoiceService.numbering })
        const held = invoiceService.book.get(decodeURIComponent(url.split('/invoices/')[1] ?? ''))
        return held ? answer({ invoice: held }) : answer({ error: 'not_found' }, 404)
      }
      if (init?.method === 'PATCH') {
        const patched = invoicesRaised[invoicesRaised.length - 1]!
        patched.metadata = (JSON.parse(String(init.body)) as { metadata: Record<string, unknown> }).metadata
        return answer({ invoice: { id: `inv_${invoicesRaised.length}`, status: 'draft' } })
      }
      // Raising an invoice is two calls: draft it, then finalize it. Only the
      // draft is a new invoice; counting both would make one close look like two.
      if (/\/invoices\/[^/]+\/finalize$/.test(url)) {
        const sent = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        finalizesSent.push(sent)
        const n = invoicesRaised.length
        const dated = String(sent['document_date'])
        invoiceService.racing?.()
        if (invoiceService.latest_date && dated < invoiceService.latest_date) {
          return answer({
            error: 'date_before_series', message: `Invoice 1 is already numbered and dated ${invoiceService.latest_date}: an invoice of the same series cannot be dated ${dated}`,
            latest_invoice_id: 'inv_other', latest_number_text: '1', latest_document_date: invoiceService.latest_date,
          }, 409)
        }
        invoiceService.latest_date = dated
        return answer({ invoice: { id: `inv_${n}`, short_id: `sh${n}`, number: n, number_text: String(n), display_number: String(n), status: 'finalized' } })
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { customer_id: string; currency: string; lines: { quantity: number; unit_price_cents: number }[] }
      invoicesRaised.push(body)
      const n = invoicesRaised.length
      const total_cents = body.lines.reduce((sum, l) => sum + Math.round(l.quantity * l.unit_price_cents), 0)
      invoiceService.book.set(`inv_${n}`, { id: `inv_${n}`, status: 'finalized', customer_id: body.customer_id, currency: body.currency, total_cents, number: n, number_text: String(n), display_number: String(n), payment_status: 'unpaid' })
      return answer({ invoice: { id: `inv_${n}`, short_id: `sh${n}`, number: n, status: 'draft' } }, 201)
    }
    if (url.startsWith('http://customers.test')) {
      const h = new Headers(init?.headers)
      calls.customers.push({ auth: h.get('authorization'), org: h.get('x-org-id') })
      const ref = decodeURIComponent(url.split('/customers/')[1] ?? '')
      const found = customers[ref]
      return found ? answer({ customer: found }) : answer({ error: 'not_found' }, 404)
    }
    if (url.includes('/authz/permissions')) {
      calls.permissions++
      if (o.permissionsDown) return answer({ error: 'internal' }, 500)
      const asked = JSON.parse(String(init?.body ?? '{}')) as { app: string; scope_id: string }
      const role = roles[asked.scope_id] ?? 'none'
      let permissions = o.registered === false ? [] : BY_ROLE[role] ?? []
      // org-service holds a read-only credential (`access: ['read']`) to the actions that only read.
      const bearer = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? ''
      const access = (parseJwtPayload(bearer) as { access?: string[] } | null)?.access
      if (access && !access.includes('write')) permissions = permissions.filter((p) => BILLING_ACTIONS[p as BillingAction].access === 'read')
      return answer({ app: asked.app, scope_id: asked.scope_id, role, permissions })
    }
    if (!url.includes('/authz/role')) return realFetch(input as never, init)
    const named = new URL(url).searchParams.get('scope') ?? ''
    // The real PDP resolves an id, a slug or a short id and answers with the
    // scope it landed on. `aliases` is how a test says "this slug is that org".
    const scope = aliases[named] ?? named
    const role = roles[scope] ?? 'none'
    return answer(role === 'none' ? { role: 'none' } : { role, via: { scope_id: scope, scope_kind: 'org' } })
  }) as typeof fetch
  const restore = () => { globalThis.fetch = realFetch }
  return Object.assign(restore, { calls })
}

/**
 * An app on the shared foldbase, with `orgId` as the org every request names
 * unless it says otherwise.
 */
export async function makeTestApp(fb: TestFoldBase, orgId: string, policy?: CancelPolicy) {
  const client = new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: 'unused' })
  await registerDefinitions(client)
  // No answer is remembered between requests: each test sets its own org-service.
  process.env['BILLING_PERMISSION_CACHE_SECONDS'] = '0'
  const app = createApp(client, {
    orgBaseUrl: 'http://org.test',
    customersBaseUrl: 'http://customers.test',
    invoiceBaseUrl: 'http://invoice.test',
    kv: null,
    ...(policy ? { policy } : {}),
  })

  function req(method: string, path: string, body?: unknown, o: { token?: string; org?: string | null } = {}) {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${o.token ?? makeToken()}`,
      'Content-Type': 'application/json',
    }
    // `org: null` is how a test says "send no X-Org-Id at all".
    if (o.org !== null) headers['X-Org-Id'] = o.org ?? orgId
    const init: RequestInit = { method, headers }
    if (body !== undefined) init.body = JSON.stringify(body)
    return app.fetch(new Request(`http://localhost${path}`, init))
  }

  return {
    app,
    get: (path: string, o?: Parameters<typeof req>[3]) => req('GET', path, undefined, o),
    post: (path: string, body: unknown, o?: Parameters<typeof req>[3]) => req('POST', path, body, o),
    patch: (path: string, body: unknown, o?: Parameters<typeof req>[3]) => req('PATCH', path, body, o),
    put: (path: string, body: unknown, o?: Parameters<typeof req>[3]) => req('PUT', path, body, o),
    del: (path: string, o?: Parameters<typeof req>[3]) => req('DELETE', path, undefined, o),
    unauth: (path: string) => app.fetch(new Request(`http://localhost${path}`, { method: 'GET' })),
  }
}
