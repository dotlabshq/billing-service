import type { Context, MiddlewareHandler } from 'hono'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import { credentialKey } from '@baseworks/auth/principal'
import { can, type PermissionSet } from '@baseworks/core/permissions'
import { createOrgClient, permissionReader } from '@baseworks/org'

/**
 * What billing-service asks org-service, beyond "which organization is this".
 *
 * This service does not decide who may do what and names no role. It tells
 * org-service what its own actions ask for (`register()`, once at boot, as the
 * app `billing`), and for each request asks, **with the person's own token**,
 * which of those actions they may do in the organization. `can()` reads the
 * answer (workspace ADR 0003 §5a).
 *
 * Until the registration has succeeded org-service answers with no
 * permissions, so a person is refused everything. Closed, not open.
 *
 *   ORG_SERVICE_URL                  org-service's own address (not a gateway's)
 *   AUTH_URL                         auth-service's API, for this service's own token
 *   BILLING_SERVICE_CLIENT_ID      default `billing`: the name it registers as
 *   BILLING_SERVICE_CLIENT_SECRET  its secret at auth-service (AUTH_SERVICE_CLIENTS)
 *   BILLING_PERMISSION_CACHE_SECONDS  how long an answer is kept; default 15
 */

/** The app billing-service is, to org-service's decision point. */
export const BILLING_APP = 'billing'

/** What each action asks for. Registered at boot; org-service decides with it. */
export const BILLING_ACTIONS = {
  // Reading the price list, subscriptions, usage and ratings.
  'billing.read': { min_role: 'viewer', access: 'read' },
  // Subscribing a customer, changing a plan, canceling: what an integration does for the seller day to day.
  'billing.subscribe': { min_role: 'member', access: 'write' },
  // Recording usage against a subscription (metering).
  'billing.meter': { min_role: 'member', access: 'write' },
  // The price list: metrics and plans. The seller's own decision, so an administrator's.
  'billing.configure': { min_role: 'admin', access: 'write' },
  // Closing periods into invoices. Money is raised from it, so an administrator's too.
  'billing.close': { min_role: 'admin', access: 'write' },
  // Cancelling at once past the withdrawal window, changing "cancel at period end" without limit, settling a refund.
  'billing.subscription.manage': { min_role: 'admin', access: 'write' },
  // Reading what is owed back to customers.
  'billing.refund.read': { min_role: 'admin', access: 'read' },
  // Saying an invoice issued elsewhere is a period's invoice: the close then raises none for it.
  'billing.invoice.attach': { min_role: 'admin', access: 'write' },
} as const

export type BillingAction = keyof typeof BILLING_ACTIONS

export interface OrgAccess {
  /**
   * What this caller may do with this service's actions in one organization.
   * `credential` says whose answer it is (`credentialKey(principal)`): a
   * session and a read-only token of the same person must not share one.
   */
  permissions(bearer: string, org_id: string, credential: string): Promise<PermissionSet>
  /** Tell org-service what the actions ask for. Throws when it is refused. */
  register(): Promise<void>
  /** This service's own identity token, for the calls it makes as itself (registering with org and webhooks). */
  ownToken(): Promise<string | null>
}

type Env = Record<string, string | undefined>

export function orgAccess(baseUrl: string, env: Env = process.env, fetchImpl?: typeof fetch): OrgAccess {
  const ttl = Number(env['BILLING_PERMISSION_CACHE_SECONDS'] ?? 15)
  const remembered = permissionReader({ ttl_seconds: Number.isFinite(ttl) ? ttl : 15 })
  const client = (token: string) => createOrgClient({ base_url: baseUrl, token, ...(fetchImpl ? { fetch: fetchImpl } : {}) })
  const doFetch = (...a: Parameters<typeof fetch>) => (fetchImpl ?? globalThis.fetch)(...a)

  /** This service's own identity, for the one call it makes as itself. */
  async function ownToken(): Promise<string | null> {
    const id = env['BILLING_SERVICE_CLIENT_ID'] ?? BILLING_APP
    const authUrl = (env['AUTH_URL'] ?? '').replace(/\/+$/, '')
    const secret = env['BILLING_SERVICE_CLIENT_SECRET']
    if (authUrl && secret) {
      const res = await doFetch(`${authUrl}/service-token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: id, client_secret: secret, expires_in: 300 }),
      })
      const data = (await res.json().catch(() => ({}))) as { token?: string }
      return res.status === 200 && data.token ? data.token : null
    }
    // A realm still on the shared secret signs for itself, as every service
    // there does. It is the legacy path and proves nothing between services.
    const shared = env['JWT_SECRET']
    return shared ? signHs256Jwt({ sub: id, type: 'service' }, shared, 300) : null
  }

  return {
    permissions(bearer, org_id, credential) {
      return remembered.read(`${credential}\u0000${org_id}`, () =>
        client(bearer).permissions({ app: BILLING_APP, scope_id: org_id }))
    },
    async register() {
      const token = await ownToken()
      if (!token) throw new Error('billing-service has no service identity')
      await client(token).registerApp({
        name: BILLING_APP,
        origin: env['APP_PUBLIC_URL'] || 'billing-service',
        actions: BILLING_ACTIONS,
      } as never)
    },
    ownToken,
  }
}

/** What the request's credential may do in its organization. The memory is the credential's, not the person's. */
function permissionsOf(org: OrgAccess, c: Context): Promise<PermissionSet> {
  const auth = c.get('auth') as { principal: Parameters<typeof credentialKey>[0] }
  return org.permissions(c.get('bearer'), c.get('org_id'), credentialKey(auth.principal))
}

/**
 * Whether the caller may also do `action`, for a route open to more people that treats some of them differently. A
 * service token is not a person with a role: never.
 */
export async function may(org: OrgAccess, c: Context, action: BillingAction): Promise<boolean> {
  return c.get('org_role') !== 'service' && can(await permissionsOf(org, c), action)
}

/**
 * The gate on one route: may this caller do `action` in the request's
 * organization? Runs after `requireAuth` and `requireOrg`.
 *
 * A service token is a plane caller acting as itself: `requireOrg` already let
 * it through without a membership, and there is no person to ask about, so it
 * passes the actions an integration takes (`service: true`, the default).
 * Setting prices and closing periods are the seller's own decisions: those
 * routes say `service: false` and a service token is refused there. Which
 * services may do what is otherwise not narrowed yet.
 */
export function permit(org: OrgAccess, action: BillingAction, opts: { service?: boolean } = {}): MiddlewareHandler {
  return async (c, next) => {
    if (c.get('org_role') === 'service') {
      if (opts.service === false) {
        return c.json({ error: 'forbidden', message: `${action} is an organization's decision, not a service's`, permission: action }, 403)
      }
      return next()
    }
    let set: PermissionSet
    try {
      set = await permissionsOf(org, c)
    } catch (e) {
      // Cannot ask is not "yes".
      return c.json({ error: 'authz_unavailable', message: (e as Error).message }, 502)
    }
    if (!can(set, action)) {
      return c.json({ error: 'forbidden', message: `Missing permission ${action}`, permission: action }, 403)
    }
    return next()
  }
}

/**
 * Register the actions with org-service, retrying while it is not up yet (a
 * realm starts in no fixed order). Never throws and never blocks the boot.
 */
export async function registerWithOrg(access: OrgAccess, opts: { attempts?: number; delay_ms?: number; log?: (m: string) => void } = {}): Promise<boolean> {
  const attempts = opts.attempts ?? 10
  const log = opts.log ?? ((m) => console.log(m))
  let last = ''
  for (let i = 1; i <= attempts; i++) {
    try {
      await access.register()
      log(`billing-service: registered its actions with org-service (${Object.keys(BILLING_ACTIONS).length})`)
      return true
    } catch (err) {
      last = err instanceof Error ? err.message : String(err)
    }
    if (i < attempts) await new Promise((r) => setTimeout(r, opts.delay_ms ?? 3_000))
  }
  log(`billing-service: NOT registered with org-service after ${attempts} attempts (${last}); people are refused until a later start succeeds`)
  return false
}
