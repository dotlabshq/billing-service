import { defineProjection, type PolicyDef } from '@baseworks/foldbase'
import { MetricEvents, PlanEvents, SubscriptionEvents, UsageEvents, CloseEvents, AttachmentEvents } from './events.js'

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
    short_id: e.short_id,
    created_at: e.at,
  })),
  PlanUpdated: on.PlanUpdated.upsert((e) => ({
    name: e.name,
    base_amount_cents: e.base_amount_cents,
    charges: e.charges,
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
    short_id: e.short_id,
    created_at: e.at,
  })),
  SubscriptionPeriodRolled: on.SubscriptionPeriodRolled.upsert((e) => ({
    current_period_start: e.current_period_start,
    current_period_end: e.current_period_end,
  })),
  SubscriptionCanceled: on.SubscriptionCanceled.upsert((e) => ({ status: 'canceled', ended_reason: e.reason })),
  SubscriptionProviderLinked: on.SubscriptionProviderLinked.upsert((e) => ({
    provider: e.provider,
    provider_ref: e.provider_ref,
  })),
  SubscriptionStatusChanged: on.SubscriptionStatusChanged.upsert((e) => ({ status: e.status })),
  SubscriptionPlanChanged: on.SubscriptionPlanChanged.upsert((e) => ({
    plan_id: e.plan_id,
    plan_code: e.plan_code,
    currency: e.currency,
  })),
  // NULL on subscriptions without an override.
  SubscriptionLimitsSet: on.SubscriptionLimitsSet.upsert((e) => ({ limits_override: e.limits_override })),
  SubscriptionCancelAtPeriodEndSet: on.SubscriptionCancelAtPeriodEndSet.upsert((e) => ({
    cancel_at_period_end: e.cancel_at_period_end,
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
    created_at: e.at,
  })),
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

export const PROJECTIONS = [readMetrics, readPlans, readSubscriptions, readUsage, readCloses, readAttachments] as const

export const POLICIES: PolicyDef[] = [
  { name: 'metrics', role: 'admin' },
  { name: 'plans', role: 'admin' },
  { name: 'subscriptions', role: 'admin' },
  { name: 'usage', role: 'admin' },
  { name: 'closes', role: 'admin' },
  { name: 'attachments', role: 'admin' },
]
