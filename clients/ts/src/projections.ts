import { defineProjection, type PolicyDef } from '@baseworks/foldbase'
import { MetricEvents, PlanEvents, SubscriptionEvents, UsageEvents, CloseEvents, FeeEvents, AttachmentEvents, RefundEvents } from './events.js'

/**
 * Read models registered on boot (idempotent). Projection names have NO `read_`
 * prefix (foldbase adds it → tables `read_metrics`, `read_plans`). Archive marks
 * the row `archived` (before 1.2.0 it deleted it); events remain the audit trail. Tenant = org id.
 */
export const readMetrics = defineProjection('metrics', MetricEvents, (on) => ({
  MetricCreated: on.MetricCreated.upsert((e) => ({
    code: e.code,
    name: e.name,
    aggregation: e.aggregation,
    unit: e.unit,
    short_id: e.short_id,
    created_at: e.at,
  })),
  MetricUpdated: on.MetricUpdated.upsert((e) => ({
    name: e.name,
    aggregation: e.aggregation,
    unit: e.unit,
  })),
  // Archived is a state, not a delete (1.2.0): the row stays so history, existing plans and rating keep reading it.
  MetricArchived: on.MetricArchived.upsert(() => ({ archived: true })),
}))

export const readPlans = defineProjection('plans', PlanEvents, (on) => ({
  PlanCreated: on.PlanCreated.upsert((e) => ({
    code: e.code,
    name: e.name,
    currency: e.currency,
    interval: e.interval,
    base_amount_cents: e.base_amount_cents,
    charges: e.charges,
    // `!` on an optional field: the mapper records a path, and a path an event does not carry writes NULL.
    included_usage_cents: e.included_usage_cents!,
    bill_base: e.bill_base!,
    product_id: e.product_id!,
    short_id: e.short_id,
    created_at: e.at,
  })),
  // The event carries the plan's whole state: a 1.4.0 field it leaves out is the default again (NULL).
  PlanUpdated: on.PlanUpdated.upsert((e) => ({
    name: e.name,
    base_amount_cents: e.base_amount_cents,
    charges: e.charges,
    included_usage_cents: e.included_usage_cents!,
    bill_base: e.bill_base!,
    product_id: e.product_id!,
  })),
  // NULL on plans written before limits existed: no limits.
  PlanLimitsSet: on.PlanLimitsSet.upsert((e) => ({ limits: e.limits })),
  PlanArchived: on.PlanArchived.upsert(() => ({ archived: true })),
}))

export const readSubscriptions = defineProjection('subscriptions', SubscriptionEvents, (on) => ({
  SubscriptionCreated: on.SubscriptionCreated.upsert((e) => ({
    customer_id: e.customer_id,
    customer_name: e.customer_name,
    plan_id: e.plan_id,
    plan_code: e.plan_code,
    currency: e.currency,
    // NULL on events written before these fields existed; the service reads
    // NULL as `active` / `invoice`.
    status: e.status,
    collection: e.collection,
    current_period_start: e.current_period_start,
    current_period_end: e.current_period_end,
    started_at: e.started_at,
    billing_anchor_day: e.billing_anchor_day!,
    interval: e.interval!,
    short_id: e.short_id,
    created_at: e.at,
  })),
  SubscriptionPeriodRolled: on.SubscriptionPeriodRolled.upsert((e) => ({
    current_period_start: e.current_period_start,
    current_period_end: e.current_period_end,
  })),
  // An ended subscription has nothing waiting; neither has one whose plan was just set.
  SubscriptionCanceled: on.SubscriptionCanceled.upsert((e) => ({ status: 'canceled', ended_reason: e.reason, withdrawn_at: e.withdrawn_at!, pending_plan_id: '', pending_plan_code: '', pending_plan_at: 0 })),
  // Ended by the provider's own service: canceled, the reason where every end keeps it.
  SubscriptionReleasedByProvider: on.SubscriptionReleasedByProvider.upsert((e) => ({ status: 'canceled', ended_reason: e.reason, pending_plan_id: '', pending_plan_code: '', pending_plan_at: 0 })),
  SubscriptionProviderLinked: on.SubscriptionProviderLinked.upsert((e) => ({
    provider: e.provider,
    provider_ref: e.provider_ref,
  })),
  SubscriptionStatusChanged: on.SubscriptionStatusChanged.upsert((e) => ({ status: e.status })),
  SubscriptionPlanChanged: on.SubscriptionPlanChanged.upsert((e) => ({
    plan_id: e.plan_id,
    plan_code: e.plan_code,
    currency: e.currency,
    pending_plan_id: '',
    pending_plan_code: '',
    pending_plan_at: 0,
  })),
  SubscriptionPendingPlanSet: on.SubscriptionPendingPlanSet.upsert((e) => ({
    pending_plan_id: e.pending_plan_id,
    pending_plan_code: e.pending_plan_code,
    pending_plan_at: e.pending_plan_at,
  })),
  // NULL on subscriptions without an override.
  SubscriptionLimitsSet: on.SubscriptionLimitsSet.upsert((e) => ({ limits_override: e.limits_override })),
  SubscriptionCancelAtPeriodEndSet: on.SubscriptionCancelAtPeriodEndSet.upsert((e) => ({
    cancel_at_period_end: e.cancel_at_period_end,
    cancel_reason: e.reason!,
    toggle_period: e.toggle_period!,
    toggle_count: e.toggle_count!,
  })),
}))

// Append-only meter (ADR-011). Row keyed by the usage stream id (= idempotency
// hash), so a duplicate transaction collapses to one row even if two ingests race.
export const readUsage = defineProjection('usage', UsageEvents, (on) => ({
  UsageRecorded: on.UsageRecorded.upsert((e) => ({
    subscription_id: e.subscription_id,
    metric_code: e.metric_code,
    quantity: e.quantity,
    period: e.period,
    transaction_id: e.transaction_id,
    occurred_at: e.occurred_at!,
    created_at: e.at,
  })),
}))

// Period-close markers (ADR-011 §3). Row keyed by the close stream id (= the
// idempotency hash), so a re-run collapses to the one existing marker.
export const readCloses = defineProjection('closes', CloseEvents, (on) => ({
  PeriodClosed: on.PeriodClosed.upsert((e) => ({
    subscription_id: e.subscription_id,
    period: e.period,
    invoice_id: e.invoice_id,
    total_cents: e.total_cents,
    currency: e.currency,
    // `!` on an optional field: the mapper records a path, and a path an event does not carry writes NULL.
    period_end: e.period_end!,
    usage: e.usage!,
    advance_period: e.advance_period!,
    advance_fee_cents: e.advance_fee_cents!,
    created_at: e.at,
  })),
}))

// First advance fees. Row keyed by the fee stream id: one per subscription-period.
export const readFees = defineProjection('fees', FeeEvents, (on) => ({
  FeeInvoiced: on.FeeInvoiced.upsert((e) => ({
    subscription_id: e.subscription_id,
    period: e.period,
    period_end: e.period_end,
    invoice_id: e.invoice_id,
    total_cents: e.total_cents,
    currency: e.currency,
    created_at: e.at,
  })),
}))

// Fees owed back. `status` goes due → settled; settling is the only change.
export const readRefunds = defineProjection('refunds', RefundEvents, (on) => ({
  RefundDue: on.RefundDue.upsert((e) => ({
    subscription_id: e.subscription_id,
    customer_id: e.customer_id,
    period: e.period,
    invoice_id: e.invoice_id,
    amount_cents: e.amount_cents,
    currency: e.currency,
    reason: e.reason,
    status: 'due',
    created_at: e.at,
  })),
  RefundSettled: on.RefundSettled.upsert((e) => ({ status: 'settled', note: e.note, settled_at: e.at })),
}))

// Invoices issued elsewhere, attached to a period. Row keyed by the attach stream id: one per subscription-period.
export const readAttachments = defineProjection('attachments', AttachmentEvents, (on) => ({
  PeriodInvoiceAttached: on.PeriodInvoiceAttached.upsert((e) => ({
    subscription_id: e.subscription_id,
    period: e.period,
    period_end: e.period_end,
    invoice_id: e.invoice_id,
    total_cents: e.total_cents,
    currency: e.currency,
    created_at: e.at,
  })),
}))

export const PROJECTIONS = [readMetrics, readPlans, readSubscriptions, readUsage, readCloses, readFees, readRefunds, readAttachments] as const

export const POLICIES: PolicyDef[] = [
  { name: 'metrics', role: 'admin' },
  { name: 'plans', role: 'admin' },
  { name: 'subscriptions', role: 'admin' },
  { name: 'usage', role: 'admin' },
  { name: 'closes', role: 'admin' },
  { name: 'fees', role: 'admin' },
  { name: 'refunds', role: 'admin' },
  { name: 'attachments', role: 'admin' },
]
