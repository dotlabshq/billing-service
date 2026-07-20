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
      (await ctx.billing.listSubscriptions()).filter((s) => s.customerId === parent.id),
  },
  Subscription: {
    customer: (parent: Subscription, _: unknown, ctx: BillingGraphContext) => ctx.customerLoader.load(parent.customerId),
    rating: (parent: Subscription, _: unknown, ctx: BillingGraphContext) => ctx.billing.rateSubscription(parent.id).catch(() => null),
  },
}
