import type { Context, MiddlewareHandler } from 'hono'

/**
 * Ready or not: whether this service has done what it must before it can
 * answer (pay: its projections are registered with foldbase). Generic, no pay
 * import: the same file serves every service until it moves to a shared
 * package.
 *
 * - `gate()`: routes that need foldbase answer `503 not_ready` with
 *   `Retry-After` until `markReady()` has been called. Never a 500.
 * - `/healthz` stays liveness: always 200 while the process runs (a platform
 *   must not restart a service that is waiting for auth), and says `ready`.
 * - `/readyz` is readiness: 200 when ready, else the same 503.
 *
 * Ready is once and for good: a later foldbase outage is the routes' own
 * error, not "not ready".
 */
export interface Readiness {
  readonly ready: boolean
  markReady(): void
  /** Middleware: 503 `not_ready` until ready. */
  gate(): MiddlewareHandler
  /** The `/readyz` handler. */
  readyz(c: Context): Response
}

/** Seconds a caller is told to wait. */
export const RETRY_AFTER_SECONDS = 5

export function readiness(opts: { service: string; waiting_for: string; ready?: boolean }): Readiness {
  let ready = opts.ready ?? false
  const notReady = (c: Context) => {
    c.header('Retry-After', String(RETRY_AFTER_SECONDS))
    return c.json({ error: 'not_ready', ready: false, service: opts.service, message: `${opts.service} is starting: ${opts.waiting_for}` }, 503)
  }
  return {
    get ready() { return ready },
    markReady() { ready = true },
    gate: () => async (c, next) => (ready ? next() : notReady(c)),
    readyz: (c) => (ready ? c.json({ ready: true, service: opts.service }) : notReady(c)),
  }
}

/** Always ready: for an app built without a boot step to wait for (tests, other services' e2e that register first). */
export const alwaysReady = (service: string): Readiness => readiness({ service, waiting_for: '', ready: true })
