import type { Context, MiddlewareHandler } from 'hono'
import { credentialKey } from '@baseworks/auth/principal'
import { serviceCallers, serviceNotAllowed } from '@baseworks/auth/service-callers'
import { serviceIdentity, type ServiceTokens } from '@baseworks/auth/service-token'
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
 *   AUTH_URL                         auth-service's API, for this service's own tokens
 *   BILLING_SERVICE_CLIENT_ID      default `billing`: the name it registers as, its client id at auth
 *   SERVICE_PRIVATE_KEY            its key pair's private half (method B, ADR 0013 D4); with it the
 *                                  secret below is not used. Needs AUTH_ISSUER.
 *   BILLING_SERVICE_CLIENT_SECRET  its secret at auth-service (method A, AUTH_SERVICE_CLIENTS)
 *   BILLING_PERMISSION_CACHE_SECONDS  how long an answer is kept; default 15
 *
 * A service calling as itself is checked against `BILLING_ACTIONS[action].services`
 * here, with no question to org-service (ADR 0013 D6); see `permit()`.
 *
 *   SERVICE_CALLERS            `<name>:<client id>,…` when a caller's client id in this realm is not its
 *                              name (or `<name>-service`), and `product:<client id>` for the realm's
 *                              product backend; shared name, the same value in every service
 *   ENFORCE_SERVICE_ACTIONS    `1`: refuse a service call the manifest does not list (403). Unset (1.7.0's
 *                              default): allow it and log `service_call_not_listed`
 *
 * The provider routes (`PUT /subscriptions/:ref/provider`, `POST …/release`) are
 * not actions of the manifest and not gated here: only the service of the
 * provider that collects the subscription may call them, by its name or
 * `BILLING_PROVIDER_SERVICES=stripe:<client id>` (store.ts), unchanged.
 */

/** The app billing-service is, to org-service's decision point. */
export const BILLING_APP = 'billing'

/**
 * What each action asks for. Registered at boot; org-service decides with it for
 * people. `services` names who may call the action as themselves (ADR 0013 D6),
 * and this service decides that locally (`permit()`); found in the callers' code
 * on 2026-12-11:
 *
 * - stripe (stripe-service, `webhook.ts`): ends a subscription whose checkout
 *   expired unpaid (`POST /subscriptions/:ref/cancel`). Its provider reports and
 *   releases go to the provider routes, which are not manifest actions.
 * - `product`: the realm's product backend, a role and not a name. billing
 *   serves every product, so no product is named here; the realm maps the role
 *   to its clients, `SERVICE_CALLERS=product:driptab` (several: repeat the
 *   entry), and without a mapping it matches nobody. Today: driptab's api acting
 *   as itself for its billing page and shops (`apps/api/src/app.ts`): reads the
 *   plans and the customer's subscriptions, subscribes, changes the plan,
 *   cancels and resumes. Its token also reaches billing through stripe-service,
 *   which reads the subscription a checkout or a plan change names with the
 *   caller's own token (`routes/stripe.ts`).
 *
 * A product's organization key is a `machine`, not a service: org-service
 * answers for it as before.
 */
export const BILLING_ACTIONS = {
  // Reading the price list, subscriptions, usage and ratings.
  'billing.read': { min_role: 'viewer', access: 'read', services: ['product'] },
  // Subscribing a customer, changing a plan, canceling: what an integration does for the seller day to day.
  'billing.subscribe': { min_role: 'member', access: 'write', services: ['stripe', 'product'] },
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
  /** This service's own realm token, for the calls it makes as itself (registering with org). null: no identity configured. */
  ownToken(): Promise<string | null>
  /** Its one credential at auth (ADR 0013 D5), shared with the foldbase token source; null when none is configured. */
  tokens: ServiceTokens | null
}

type Env = Record<string, string | undefined>

export function orgAccess(baseUrl: string, env: Env = process.env, fetchImpl?: typeof fetch): OrgAccess {
  const ttl = Number(env['BILLING_PERMISSION_CACHE_SECONDS'] ?? 15)
  const remembered = permissionReader({ ttl_seconds: Number.isFinite(ttl) ? ttl : 15 })
  const client = (token: string) => createOrgClient({ base_url: baseUrl, token, ...(fetchImpl ? { fetch: fetchImpl } : {}) })
  // One credential, any audience: the realm token here, the foldbase one in index.ts.
  const tokens = billingIdentity(env, fetchImpl)

  /** This service's own identity, for the one call it makes as itself. */
  async function ownToken(): Promise<string | null> {
    return tokens ? tokens() : null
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
    tokens,
  }
}

/**
 * billing's identity at auth: `SERVICE_PRIVATE_KEY` (a key pair) when set, else
 * `BILLING_SERVICE_CLIENT_SECRET`; null with neither, or without `AUTH_URL`.
 */
export function billingIdentity(env: Env = process.env, fetchImpl?: typeof fetch): ServiceTokens | null {
  return serviceIdentity({
    client_id: env['BILLING_SERVICE_CLIENT_ID'] || BILLING_APP,
    client_secret: env['BILLING_SERVICE_CLIENT_SECRET'],
    env,
    expires_in: 300,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  })
}

/** Which services may call which action as themselves: `BILLING_ACTIONS[…].services`, decided here. */
export const billingServiceCallers = (env: Env = process.env, log?: (line: string) => void) =>
  serviceCallers({ service: BILLING_APP, actions: BILLING_ACTIONS, env, ...(log ? { log } : {}) })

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
 * A service token is a plane caller acting as itself: `requireOrg` let it
 * through without a membership, and there is no person to ask org-service
 * about. Setting prices and closing periods are the seller's own decisions:
 * those routes say `service: false` and a service token is refused there, as
 * before. Elsewhere it may do `action` only if `BILLING_ACTIONS[action].services`
 * names it (ADR 0013 D6), checked here from the constant. In 1.7.0 a call the
 * list does not name is still allowed and logged (`service_call_not_listed`);
 * `ENFORCE_SERVICE_ACTIONS=1` refuses it with 403 `service_not_allowed`.
 */
export function permit(org: OrgAccess, action: BillingAction, opts: { service?: boolean; callers?: ReturnType<typeof billingServiceCallers> } = {}): MiddlewareHandler {
  const callers = opts.callers ?? billingServiceCallers()
  return async (c, next) => {
    if (c.get('org_role') === 'service') {
      if (opts.service === false) {
        return c.json({ error: 'forbidden', message: `${action} is an organization's decision, not a service's`, permission: action }, 403)
      }
      const decision = callers.check({
        caller: (c.get('principal') as { id: string }).id,
        action,
        route: `${c.req.method} ${c.req.path}`,
        org_id: c.get('org_id'),
      })
      return decision.allowed ? next() : c.json(serviceNotAllowed(action), 403)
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
