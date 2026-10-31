import { defineProjection, type PolicyDef } from '@baseworks/foldbase'
import { MetricEvents, PlanEvents, SubscriptionEvents, UsageEvents, CloseEvents } from './events.js'

/**
 * Read models registered on boot (idempotent). Projection names have NO `read_`
 * prefix (foldbase adds it → tables `read_metrics`, `read_plans`). Archive deletes
 * the row; events remain the audit trail. Tenant = org id.
 */
export const readMetrics = defineProjection('metrics', MetricEvents, (on) => ({
  MetricCreated: on.MetricCreated.upsert((e) => ({
    code: e.code,
    name: e.name,
    aggregation: e.aggregation,
    unit: e.unit,
    short_id: e.shortId,
    created_at: e.at,
  })),
  MetricUpdated: on.MetricUpdated.upsert((e) => ({
    name: e.name,
    aggregation: e.aggregation,
    unit: e.unit,
  })),
  MetricArchived: on.MetricArchived.delete(),
}))

export const readPlans = defineProjection('plans', PlanEvents, (on) => ({
  PlanCreated: on.PlanCreated.upsert((e) => ({
    code: e.code,
    name: e.name,
    currency: e.currency,
    interval: e.interval,
    base_amount_cents: e.baseAmountCents,
    charges: e.charges,
    short_id: e.shortId,
    created_at: e.at,
  })),
  PlanUpdated: on.PlanUpdated.upsert((e) => ({
    name: e.name,
    base_amount_cents: e.baseAmountCents,
    charges: e.charges,
  })),
  PlanArchived: on.PlanArchived.delete(),
}))

export const readSubscriptions = defineProjection('subscriptions', SubscriptionEvents, (on) => ({
  SubscriptionCreated: on.SubscriptionCreated.upsert((e) => ({
    customer_id: e.customerId,
    customer_name: e.customerName,
    plan_id: e.planId,
    plan_code: e.planCode,
    currency: e.currency,
    // NULL on events written before these fields existed; the service reads
    // NULL as `active` / `invoice`.
    status: e.status,
    collection: e.collection,
    current_period_start: e.currentPeriodStart,
    current_period_end: e.currentPeriodEnd,
    started_at: e.startedAt,
    short_id: e.shortId,
    created_at: e.at,
  })),
  SubscriptionPeriodRolled: on.SubscriptionPeriodRolled.upsert((e) => ({
    current_period_start: e.currentPeriodStart,
    current_period_end: e.currentPeriodEnd,
  })),
  SubscriptionCanceled: on.SubscriptionCanceled.upsert((e) => ({ status: 'canceled', ended_reason: e.reason })),
  SubscriptionProviderLinked: on.SubscriptionProviderLinked.upsert((e) => ({
    provider: e.provider,
    provider_ref: e.providerRef,
  })),
  SubscriptionStatusChanged: on.SubscriptionStatusChanged.upsert((e) => ({ status: e.status })),
  SubscriptionPlanChanged: on.SubscriptionPlanChanged.upsert((e) => ({
    plan_id: e.planId,
    plan_code: e.planCode,
    currency: e.currency,
  })),
  SubscriptionCancelAtPeriodEndSet: on.SubscriptionCancelAtPeriodEndSet.upsert((e) => ({
    cancel_at_period_end: e.cancelAtPeriodEnd,
  })),
}))

// Append-only meter (ADR-011). Row keyed by the usage stream id (= idempotency
// hash), so a duplicate transaction collapses to one row even if two ingests race.
export const readUsage = defineProjection('usage', UsageEvents, (on) => ({
  UsageRecorded: on.UsageRecorded.upsert((e) => ({
    subscription_id: e.subscriptionId,
    metric_code: e.metricCode,
    quantity: e.quantity,
    period: e.period,
    transaction_id: e.transactionId,
    created_at: e.at,
  })),
}))

// Period-close markers (ADR-011 §3). Row keyed by the close stream id (= the
// idempotency hash), so a re-run collapses to the one existing marker.
export const readCloses = defineProjection('closes', CloseEvents, (on) => ({
  PeriodClosed: on.PeriodClosed.upsert((e) => ({
    subscription_id: e.subscriptionId,
    period: e.period,
    invoice_id: e.invoiceId,
    total_cents: e.totalCents,
    currency: e.currency,
    created_at: e.at,
  })),
}))

export const PROJECTIONS = [readMetrics, readPlans, readSubscriptions, readUsage, readCloses] as const

export const POLICIES: PolicyDef[] = [
  { name: 'metrics', role: 'admin' },
  { name: 'plans', role: 'admin' },
  { name: 'subscriptions', role: 'admin' },
  { name: 'usage', role: 'admin' },
  { name: 'closes', role: 'admin' },
]
