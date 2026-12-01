/**
 * The rules about cancelling that an operator sets (1.4.0). All are days or counts; a value that is not a non-negative
 * integer is ignored and the default stands.
 *
 *   BILLING_SELF_CANCEL_DAYS           14   a member may cancel at once this many days after the start; 0: never
 *   BILLING_REFUND_DAYS                14   an immediate cancel this soon charges no fee and records what is owed back; 0: never
 *   BILLING_WITHDRAWAL_COOLDOWN_DAYS  365   how long after using it a customer has neither again; 0: no cooldown
 *   BILLING_CANCEL_TOGGLES_PER_PERIOD   3   sets and undoes of "cancel at period end" per period, admins not counted
 */
export interface CancelPolicy {
  self_cancel_days: number
  refund_days: number
  withdrawal_cooldown_days: number
  cancel_toggles_per_period: number
}

export const DEFAULT_POLICY: CancelPolicy = { self_cancel_days: 14, refund_days: 14, withdrawal_cooldown_days: 365, cancel_toggles_per_period: 3 }

/** `read` is the service's own config (`env.var`). */
export function cancelPolicy(read: (name: string) => string | undefined): CancelPolicy {
  const of = (name: string, fallback: number): number => {
    const v = read(name)?.trim()
    return v && /^\d+$/.test(v) ? Number(v) : fallback
  }
  return {
    self_cancel_days: of('BILLING_SELF_CANCEL_DAYS', DEFAULT_POLICY.self_cancel_days),
    refund_days: of('BILLING_REFUND_DAYS', DEFAULT_POLICY.refund_days),
    withdrawal_cooldown_days: of('BILLING_WITHDRAWAL_COOLDOWN_DAYS', DEFAULT_POLICY.withdrawal_cooldown_days),
    cancel_toggles_per_period: of('BILLING_CANCEL_TOGGLES_PER_PERIOD', DEFAULT_POLICY.cancel_toggles_per_period),
  }
}
