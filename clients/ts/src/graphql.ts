import type { createBillingClient, Subscription } from './client.js'

/** GraphQL read module for billing — subscriptions + rating, `extend`s Customer. */
export interface BillingGraphContext {
  billing: ReturnType<typeof createBillingClient>
  customerLoader: { load(id: string): Promise<unknown> }
}

export const typeDefs = /* GraphQL */ `
  type Subscription {
    id: ID!
    shortId: String!
    planCode: String!
    currency: String!
    status: String!
    currentPeriodStart: Float!
    currentPeriodEnd: Float!
    customer: Customer
    rating: PeriodRating
  }
  type PeriodRating {
    currency: String!
    baseAmountCents: Int!
    totalCents: Int!
    periodStart: Float!
    periodEnd: Float!
    lines: [RatedLine!]!
  }
  type RatedLine {
    metricCode: String!
    aggregation: String!
    quantity: Float!
    unitAmountCents: Int!
    amountCents: Int!
  }
  extend type Query {
    subscription(ref: String!): Subscription
    subscriptions(status: String): [Subscription!]!
  }
  extend type Customer {
    subscriptions: [Subscription!]!
  }
`

export const resolvers = {
  Query: {
    subscription: (_: unknown, { ref }: { ref: string }, ctx: BillingGraphContext) => ctx.billing.getSubscription(ref).catch(() => null),
    subscriptions: (_: unknown, { status }: { status?: string }, ctx: BillingGraphContext) => ctx.billing.listSubscriptions(status ? { status } : {}),
  },
  Customer: {
    // No server-side customer filter yet → list + filter (v1).
    subscriptions: async (parent: { id: string }, _: unknown, ctx: BillingGraphContext) =>
      (await ctx.billing.listSubscriptions()).filter((s) => s.customer_id === parent.id),
  },
  // The schema is camelCase (that contract's own); the data is snake_case.
  RatedLine: {
    metricCode: (l: { metric_code: string }) => l.metric_code,
    unitAmountCents: (l: { unit_amount_cents: number }) => l.unit_amount_cents,
    amountCents: (l: { amount_cents: number }) => l.amount_cents,
  },
  PeriodRating: {
    baseAmountCents: (r: { base_amount_cents: number }) => r.base_amount_cents,
    totalCents: (r: { total_cents: number }) => r.total_cents,
    periodStart: (r: { period_start: number }) => r.period_start,
    periodEnd: (r: { period_end: number }) => r.period_end,
  },
  Subscription: {
    shortId: (p: Subscription) => p.short_id,
    planCode: (p: Subscription) => p.plan_code,
    currentPeriodStart: (p: Subscription) => p.current_period_start,
    currentPeriodEnd: (p: Subscription) => p.current_period_end,
    customer: (parent: Subscription, _: unknown, ctx: BillingGraphContext) => ctx.customerLoader.load(parent.customer_id),
    rating: (parent: Subscription, _: unknown, ctx: BillingGraphContext) => ctx.billing.rateSubscription(parent.id).catch(() => null),
  },
}
