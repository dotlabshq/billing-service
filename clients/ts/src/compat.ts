/**
 * The camelCase names this client spoke until 0.4.0, kept for callers that have not moved
 * (stripe-service, apps/cli). Everything here is deprecated and goes when the last caller has
 * moved:
 *
 *   - answers: each old name is put back on the object as a non-enumerable getter of the snake_case
 *     field, so `subscription.planCode` still reads while `JSON.stringify` and `toEqual` see only
 *     the snake_case object;
 *   - requests: old input names are renamed to snake_case before they are sent. The new name wins
 *     when both are given.
 */

const METRIC: Record<string, string> = { shortId: 'short_id', createdAt: 'created_at', updatedAt: 'updated_at' }
const CHARGE: Record<string, string> = { metricCode: 'metric_code', unitAmountCents: 'unit_amount_cents' }
const PLAN: Record<string, string> = { shortId: 'short_id', baseAmountCents: 'base_amount_cents', createdAt: 'created_at', updatedAt: 'updated_at' }
const SUBSCRIPTION: Record<string, string> = {
  shortId: 'short_id', customerId: 'customer_id', customerName: 'customer_name', planId: 'plan_id', planCode: 'plan_code',
  providerRef: 'provider_ref', cancelAtPeriodEnd: 'cancel_at_period_end', endedReason: 'ended_reason',
  currentPeriodStart: 'current_period_start', currentPeriodEnd: 'current_period_end', startedAt: 'started_at',
  createdAt: 'created_at', updatedAt: 'updated_at',
}
const USAGE: Record<string, string> = { subscriptionId: 'subscription_id', metricCode: 'metric_code', transactionId: 'transaction_id', createdAt: 'created_at' }
const RATED_LINE: Record<string, string> = { metricCode: 'metric_code', unitAmountCents: 'unit_amount_cents', amountCents: 'amount_cents' }
const RATING: Record<string, string> = {
  subscriptionId: 'subscription_id', planCode: 'plan_code', periodStart: 'period_start', periodEnd: 'period_end',
  baseAmountCents: 'base_amount_cents', totalCents: 'total_cents',
}
const CLOSE_RESULT: Record<string, string> = {
  subscriptionId: 'subscription_id', subscriptionShortId: 'subscription_short_id', invoiceId: 'invoice_id',
  invoiceNumber: 'invoice_number', totalCents: 'total_cents',
}

function alias<T extends object>(o: T, names: Record<string, string>): T {
  for (const [old, now] of Object.entries(names)) {
    if (old in o) continue
    Object.defineProperty(o, old, { get: () => (o as Record<string, unknown>)[now], enumerable: false, configurable: true })
  }
  return o
}

export const oldNamesOnMetric = <T extends object>(m: T): T => alias(m, METRIC)

export function oldNamesOnPlan<T extends { charges?: unknown }>(p: T): T {
  const o = p as T & { charges?: object[] }
  if (Array.isArray(o.charges)) o.charges.forEach((c) => alias(c, CHARGE))
  return alias(o, PLAN)
}

export const oldNamesOnSubscription = <T extends object>(s: T): T => alias(s, SUBSCRIPTION)
export const oldNamesOnUsage = <T extends object>(u: T): T => alias(u, USAGE)

export function oldNamesOnRating<T extends { lines?: unknown }>(r: T): T {
  const o = r as T & { lines?: object[] }
  if (Array.isArray(o.lines)) o.lines.forEach((l) => alias(l, RATED_LINE))
  return alias(o, RATING)
}

export function oldNamesOnCloseReport<T extends { closed?: unknown; skipped?: unknown }>(report: T): T {
  for (const list of [report.closed, report.skipped]) if (Array.isArray(list)) list.forEach((r) => alias(r, CLOSE_RESULT))
  return report
}

/** A request body with the old names renamed to snake_case. The new name wins when both are given. */
function renamed(body: object | undefined, names: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(body ?? {})) {
    const key = names[k] ?? k
    if (key !== k && key in (body as object)) continue
    out[key] = v
  }
  return out
}

const withCharges = (body: object | undefined, names: Record<string, string>): Record<string, unknown> => {
  const out = renamed(body, names)
  if (Array.isArray(out['charges'])) out['charges'] = (out['charges'] as object[]).map((c) => renamed(c, CHARGE))
  return out
}

export const newNamesOnPlan = (b: object) => withCharges(b, { baseAmountCents: 'base_amount_cents' })
export const newNamesOnSubscription = (b: object) => renamed(b, { customerId: 'customer_id', planId: 'plan_id' })
export const newNamesOnUsage = (b: object) => renamed(b, { subscriptionId: 'subscription_id', metricCode: 'metric_code', transactionId: 'transaction_id' })
export const newNamesOnProviderState = (b: object) => renamed(b, {
  providerRef: 'provider_ref', planCode: 'plan_code', currentPeriodStart: 'current_period_start',
  currentPeriodEnd: 'current_period_end', cancelAtPeriodEnd: 'cancel_at_period_end', endedReason: 'ended_reason',
})
export const newNamesOnClose = (b: object) => renamed(b, { subscriptionId: 'subscription_id', asOf: 'as_of', dueAt: 'due_at' })
