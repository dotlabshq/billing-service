/**
 * The billing tools for an MCP server (`@baseworks/mcp`), over the same typed client the CLI uses: a tool is a thin
 * wrapper over billing-service's `/api`, so it can never do what the API would refuse. `permission` is the name the
 * service registered with org-service (`billing.read`, `billing.subscribe`, …), used to hide a tool from somebody who
 * may not use it.
 *
 *   import { billingTools } from '@baseworks/billing/mcp'
 *   composeTools(billingTools())
 *   // ctx.clients.billing is a BillingClient built from the realm token
 *
 * Money is integer cents everywhere. The price list (metrics, plans) and the close are separate permissions from
 * subscribing and metering, so an organization can let a model look after customers and usage and keep the prices and
 * the invoicing to its administrators. What only a payment provider may report (a subscription's state at Stripe) has
 * no tool.
 */
import { z } from 'zod'
import { defineTool, encodeCursor, pageArgs, withPaging, type McpTool } from '@baseworks/mcp'
import type { BillingClient } from './client.js'

/** What `ctx.clients` must hold for these tools. */
export interface BillingMcpClients { billing: BillingClient }

const REF = z.string().min(1).describe('The subscription\'s id or its short id.')
const customer_id = z.string().min(1).describe('The customer: its id, short id or your own external id in the customer directory (see customers_list). It must exist.')
const plan_ref = z.string().min(1).describe('The plan: its id, short id or its code (see billing_list_plans).')
const Charge = z.object({
  metric_code: z.string().min(1).describe('The code of a metric that exists and is not archived (see billing_list_metrics).'),
  unit_amount_cents: z.number().int().min(0).optional().describe('Price of ONE aggregated unit in whole cents: 2 is 0.02 per call. Give this OR unit_price, not both.'),
  unit_price: z.object({
    amount_cents: z.number().int().min(0).describe('Cents for per_units units: 100 is 1.00.'),
    per_units: z.number().int().min(1).describe('How many units that amount buys: 21900.'),
  }).optional().describe('An EXACT price per N units, for a price that is not a whole cent per unit: { amount_cents: 100, per_units: 21900 } is 1.00 per 21 900 units; 0.0952 per unit is { amount_cents: 952, per_units: 10000 }. Nothing is rounded until the line total. Give this OR unit_amount_cents.'),
  draws_on_included: z.boolean().optional().describe('Whether the plan\'s included_usage_cents pays for this charge. Default true; send false for a flat charge billed on top, such as an IP address.'),
  product_id: z.string().min(1).max(200).optional().describe('A catalog product id, put on this charge\'s invoice lines. Not checked against the catalog.'),
}).refine((c) => (c.unit_amount_cents === undefined) !== (c.unit_price === undefined), { message: 'Give unit_amount_cents or unit_price, not both and not neither' })
const Limits = z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), z.number().int().min(0).nullable())
  .refine((l) => Object.keys(l).length <= 32, { message: 'At most 32 limits' })
  .describe('Limits as data: { key: number } with free-form keys (lowercase letters, digits, underscore; start with a letter; at most 32 keys). A value is a non-negative integer, or null for unlimited. A key that is absent says nothing: the product decides. billing stores these and enforces nothing.')
const included_usage_cents = z.number().int().min(0).optional().describe('Usage up to this amount (integer cents) a period is included in the fee: only what is above it is invoiced. It is shared pro rata by the charges with draws_on_included. Default 0.')
const WHEN = z.union([z.number().int().nonnegative(), z.string().min(1)])
const bill_base = z.enum(['arrears', 'advance']).optional().describe('When the base fee is invoiced: arrears (default, at the period close) or advance (the first fee when the subscription starts, then each next period\'s fee on the close invoice, with the ended period\'s usage).')
const PLAN_PRODUCT = 'A catalog product id for the base fee\'s invoice line. Not checked against the catalog.'
const Aggregation = z.enum(['count', 'sum', 'max']).describe('How readings of the metric combine over a period: count (the number of readings, quantity ignored), sum (their total) or max (the peak).')

const PAGED = 'Paged: at most `limit` (default 100, max 500); when `next` is not null there is more: call again with the same filters and `cursor: next`.'
/** The page a call asks for, as the client takes it. */
function pageOf(a: { limit?: number | undefined; cursor?: string | undefined }): { limit: number; offset?: number } {
  const { limit, offset } = pageArgs(a)
  return { limit, ...(offset ? { offset } : {}) }
}
const nextOf = (next_offset: number | null | undefined) => (next_offset == null ? null : encodeCursor(next_offset))
type PageArgs = { limit?: number; cursor?: string }

export function billingTools(): McpTool<BillingMcpClients>[] {
  return [
    defineTool({
      name: 'billing_list_metrics',
      title: 'List billable metrics',
      description:
        'Lists the organization\'s billable metrics: what can be metered and how its readings combine (`aggregation`: count, sum or max). A plan charges per unit of a metric, and usage is recorded against its `code`. ' +
        `Archived metrics are left out unless \`include_archived\` is true. Returns \`{ metrics, next }\`, newest first. ${PAGED} Read only.`,
      input: z.object(withPaging(z, { include_archived: z.boolean().optional().describe('Also list archived metrics (each has `archived: true`).') })),
      access: 'read',
      permission: 'billing.read',
      run: async (ctx: { clients: BillingMcpClients }, a: { include_archived?: boolean } & PageArgs) => {
        const r = await ctx.clients.billing.listMetricsPage({ ...(a.include_archived ? { include_archived: true } : {}), ...pageOf(a) })
        return { metrics: r.metrics, next: nextOf(r.next_offset) }
      },
    }),

    defineTool({
      name: 'billing_list_plans',
      title: 'List plans',
      description:
        'Lists the organization\'s plans: each has a currency, a recurring base fee (`base_amount_cents`, 0 for usage-only) and `charges`, a per-unit price for each metered metric. Money is integer cents. ' +
        'Each charge has `unit_price` (the exact price: `amount_cents` per `per_units` units) and `unit_amount_cents` (cents per one unit, rounded, for display). Archived plans are left out unless `include_archived` is true. A subscription is a customer on one of these. Each plan has `limits` ({ key: integer | null }, null = unlimited, `{}` when none; billing only stores them, the product enforces). Returns `{ plans, next }`. ' + `${PAGED} Read only.`,
      input: z.object(withPaging(z, { include_archived: z.boolean().optional().describe('Also list archived plans (each has `archived: true`).') })),
      access: 'read',
      permission: 'billing.read',
      run: async (ctx: { clients: BillingMcpClients }, a: { include_archived?: boolean } & PageArgs) => {
        const r = await ctx.clients.billing.listPlansPage({ ...(a.include_archived ? { include_archived: true } : {}), ...pageOf(a) })
        return { plans: r.plans, next: nextOf(r.next_offset) }
      },
    }),

    defineTool({
      name: 'billing_get_plan',
      title: 'Get one plan',
      description: 'Returns one plan in full, with every charge. `ref` is the plan\'s id, short id or code. The plan\'s `limits` are included. Fails with `not_found` if there is no such plan. Read only.',
      input: z.object({ ref: plan_ref }),
      access: 'read',
      permission: 'billing.read',
      run: async (ctx: { clients: BillingMcpClients }, a: { ref: string }) => ({ plan: await ctx.clients.billing.getPlan(a.ref) }),
    }),

    defineTool({
      name: 'billing_list_subscriptions',
      title: 'List subscriptions',
      description:
        'Lists subscriptions, newest first. Narrow with `status` (incomplete: waiting for a payment provider\'s first payment; active; past_due: the provider could not collect; canceled) or with `customer` to ask "what is this customer on". ' +
        'Each has its plan, the current period (`current_period_start`, `current_period_end`, epoch milliseconds), who collects the money (`collection`: invoice at period close, or a payment provider) and, once ended, `ended_reason`. `limits` is what applies to the customer now: the plan\'s current limits with `limits_override` (set for this customer alone) winning per key; null is unlimited, an absent key is up to the product. Returns `{ subscriptions, next }`. ' + `${PAGED} Read only.`,
      input: z.object(withPaging(z, {
        status: z.enum(['incomplete', 'active', 'past_due', 'canceled']).optional().describe('Only subscriptions in this status.'),
        customer: z.string().min(1).optional().describe('One customer: its id, short id or external id.'),
      })),
      access: 'read',
      permission: 'billing.read',
      run: async (ctx: { clients: BillingMcpClients }, a: { status?: string; customer?: string } & PageArgs) => {
        const r = await ctx.clients.billing.listSubscriptionsPage({ ...(a.status ? { status: a.status } : {}), ...(a.customer ? { customer: a.customer } : {}), ...pageOf(a) })
        return { subscriptions: r.subscriptions, next: nextOf(r.next_offset) }
      },
    }),

    defineTool({
      name: 'billing_get_subscription',
      title: 'Get one subscription',
      description: 'Returns one subscription in full, with `limits` (the plan\'s current limits merged with `limits_override`) and `limits_override`. `ref` is its id or short id. Fails with `not_found` if there is no such subscription. Read only.',
      input: z.object({ ref: REF }),
      access: 'read',
      permission: 'billing.read',
      run: async (ctx: { clients: BillingMcpClients }, a: { ref: string }) => ({ subscription: await ctx.clients.billing.getSubscription(a.ref) }),
    }),

    defineTool({
      name: 'billing_list_usage',
      title: 'List recorded usage',
      description:
        'Lists the usage readings recorded against a subscription, newest recorded first: the metric, the quantity, `occurred_at` (when it happened, epoch milliseconds), the period it belongs to and the `transaction_id` it was recorded under. ' +
        '`from` / `to` keep what occurred in that window, both ends included. ' +
        `Give \`period\` (the period start, epoch milliseconds, as in the subscription's \`current_period_start\`) for one period only. Returns \`{ usage, next }\`. ${PAGED} Read only.`,
      input: z.object(withPaging(z, {
        subscription_id: REF,
        period: z.number().int().optional().describe('A period start in epoch milliseconds; omit for every period.'),
        from: WHEN.optional().describe('Only what occurred from here: a day YYYY-MM-DD (UTC), an ISO instant with a zone, or epoch milliseconds.'),
        to: WHEN.optional().describe('Only what occurred up to here, included; a day means the whole day.'),
      })),
      access: 'read',
      permission: 'billing.read',
      run: async (ctx: { clients: BillingMcpClients }, a: { subscription_id: string; period?: number; from?: number | string; to?: number | string } & PageArgs) => {
        const r = await ctx.clients.billing.listUsagePage({ subscription_id: a.subscription_id, ...(a.period !== undefined ? { period: a.period } : {}), ...(a.from !== undefined ? { from: a.from } : {}), ...(a.to !== undefined ? { to: a.to } : {}), ...pageOf(a) })
        return { usage: r.usage, next: nextOf(r.next_offset) }
      },
    }),

    defineTool({
      name: 'billing_list_subscription_invoices',
      title: 'List a subscription\'s invoices',
      description:
        'Lists the invoices of one subscription, the newest period first: `period_start`, `period_end` (epoch milliseconds), `invoice_id`, `total_cents`, `currency` and `kind` (`close`: raised by a period close or a cancel; `fee`: the first fee of a plan billed in advance; `attached`: issued elsewhere and attached). ' +
        `With \`expand: true\` each also has the invoice's \`display_number\` (the number to show), \`number\`, \`number_text\` and \`payment_status\` from the invoicing service; a row it could not be asked about says \`invoice_unavailable\`. Money is integer cents. Returns \`{ invoices, next }\`. ${PAGED} Read only.`,
      input: z.object(withPaging(z, {
        ref: REF,
        expand: z.boolean().optional().describe('Also read each invoice\'s number and payment status.'),
      })),
      access: 'read',
      permission: 'billing.read',
      run: async (ctx: { clients: BillingMcpClients }, a: { ref: string; expand?: boolean } & PageArgs) => {
        const r = await ctx.clients.billing.listSubscriptionInvoicesPage(a.ref, { ...(a.expand ? { expand: 'invoice' as const } : {}), ...pageOf(a) })
        return { invoices: r.invoices, next: nextOf(r.next_offset) }
      },
    }),

    defineTool({
      name: 'billing_rate_subscription',
      title: 'Preview what a period would bill',
      description:
        'Rates a subscription\'s period without invoicing anything: what its close would bill. For each charge, the metric\'s aggregated usage times its unit price, split into what the plan\'s included usage covers (`covered_cents`) and what is invoiced (`overage_cents`); `base_amount_cents` is this period\'s fee (prorated by days for a short period, see `proration`; 0 if already invoiced in advance) and `advance_fee_cents` the next period\'s fee on a plan billed in advance. `total_cents` is the sum of those three. A period with an attached invoice says `invoice_attached` and bills neither its fee nor its usage. ' +
        'Defaults to the current period; give `period` (a period start, epoch milliseconds) for another. Use it to answer "what will this customer be billed" before a close. Read only.',
      input: z.object({ ref: REF, period: z.number().int().optional().describe('A period start in epoch milliseconds; default the current period.') }),
      access: 'read',
      permission: 'billing.read',
      run: async (ctx: { clients: BillingMcpClients }, a: { ref: string; period?: number }) => ({
        rating: await ctx.clients.billing.rateSubscription(a.ref, a.period !== undefined ? { period: a.period } : {}),
      }),
    }),

    defineTool({
      name: 'billing_create_subscription',
      title: 'Subscribe a customer to a plan',
      description:
        'Puts a customer on a plan and returns the subscription. WRITES. A customer has at most one live subscription: a second is refused with `already_subscribed` (change its plan instead). ' +
        'The customer must exist (an unknown one is `customer_not_found`) and so must the plan (`plan_not_found`). By default the money is collected by an invoice at period close and the subscription is active at once; ' +
        'with `collection: "provider"` a payment provider collects, and a paid plan waits (`incomplete`) until the provider reports the first payment. ' +
        'Periods are calendar months from today unless you give `billing_anchor_day` or `start_date` (not both; invoice collection only). Anchors and dates are UTC. With an anchor other than today the first period is short and its fee prorated by days. ' +
        'A past `start_date` invoices no past period (months before the current one can still have invoices attached). ' +
        'On a plan with `bill_base: "advance"` the first fee is invoiced NOW and cannot be undone, only voided: confirm with the user. If that invoice fails, `warning` says so and the first close bills it.',
      input: z.object({
        customer_id,
        plan_id: plan_ref,
        collection: z.enum(['invoice', 'provider']).optional().describe('Who collects: invoice (default) or provider.'),
        billing_anchor_day: z.number().int().min(1).max(31).optional().describe('The day of the month periods start on; a shorter month uses its last day.'),
        start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('When the subscription began, YYYY-MM-DD (UTC), not in the future; its day is the anchor.'),
      }),
      access: 'write',
      permission: 'billing.subscribe',
      run: async (ctx: { clients: BillingMcpClients }, a: { customer_id: string; plan_id: string; collection?: 'invoice' | 'provider'; billing_anchor_day?: number; start_date?: string }) => {
        const { warning, ...subscription } = await ctx.clients.billing.createSubscription(a)
        return { subscription, ...(warning ? { warning } : {}) }
      },
    }),

    defineTool({
      name: 'billing_change_plan',
      title: 'Move a subscription to another plan',
      description:
        'Moves an invoice-collected subscription to another plan and returns it. WRITES. A plan with an equal or higher base price applies at once (no proration: the next close rates the whole period at it). ' +
        'A DOWNGRADE (a lower base price, or another currency) waits: the current period stays on the old plan, and `pending_plan_code` and `pending_plan_at` say what it moves to and when. Another change replaces it, changing back to the current plan clears it, and a cancel at period end wins over it. ' +
        '`effective: "now"` applies a downgrade at once and needs `billing.subscription.manage` (`forbidden`). ' +
        'A subscription a payment provider collects changes plan at the provider, never here: it is refused with `managed_by_provider`. A canceled one is refused with `already_canceled`.',
      input: z.object({ ref: REF, plan_id: plan_ref, effective: z.enum(['now']).optional().describe('Apply a downgrade at once instead of at the period end (administrators).') }),
      access: 'write',
      permission: 'billing.subscribe',
      run: async (ctx: { clients: BillingMcpClients }, a: { ref: string; plan_id: string; effective?: 'now' }) => ({
        subscription: await ctx.clients.billing.changeSubscriptionPlan(a.ref, a.plan_id, a.effective ? { effective: a.effective } : {}),
      }),
    }),

    defineTool({
      name: 'billing_cancel_subscription',
      title: 'Cancel a subscription',
      description:
        'Ends a subscription and returns it. WRITES, and it cannot be undone: the customer would have to be subscribed again. Ask the user to confirm first. ' +
        'Without `at_period_end` it ends NOW: an invoice-collected one first has its current period invoiced up to today (the fee by days, plus usage); if that invoice fails (`invoice_failed`) nothing is canceled. ' +
        'In the withdrawal window (14 days from the start by default, once per customer per year) no fee is charged for the days used and a fee invoiced in advance is recorded as a refund due (billing refunds nothing itself); outside it nothing is credited, and only an administrator (`billing.subscription.manage`) may cancel at once: others get `forbidden`. ' +
        'With `at_period_end: true` it stays active until the period ends, and the close then invoices it and ends it (`not_invoice_collected` for a provider-collected one); billing_resume_subscription undoes that, and both changes are limited per period (`too_many_changes`). ' +
        'Give a `reason`, kept on the record. A subscription a payment provider collects is refused with `managed_by_provider` (it ends at the provider); an ended one with `already_canceled`.',
      input: z.object({
        ref: REF,
        reason: z.string().optional().describe('Why it is ended; kept on the record.'),
        at_period_end: z.boolean().optional().describe('Keep it until the current period ends instead of ending it now.'),
      }),
      access: 'write',
      permission: 'billing.subscribe',
      run: async (ctx: { clients: BillingMcpClients }, a: { ref: string; reason?: string; at_period_end?: boolean }) => ({
        subscription: await ctx.clients.billing.cancelSubscription(a.ref, a.reason, a.at_period_end ? { at_period_end: true } : {}),
      }),
    }),

    defineTool({
      name: 'billing_resume_subscription',
      title: 'Undo a cancel at period end',
      description:
        'Takes back "cancel at period end" so the subscription goes on, and returns it. WRITES. Only before the period ends (`period_ended`); a canceled one cannot be brought back (`already_canceled`). ' +
        'Setting and undoing are limited per period (3 by default), then `too_many_changes` until the next one; an administrator is not limited. One that was not set to cancel is returned as it is.',
      input: z.object({ ref: REF }),
      access: 'write',
      permission: 'billing.subscribe',
      run: async (ctx: { clients: BillingMcpClients }, a: { ref: string }) => ({ subscription: await ctx.clients.billing.resumeSubscription(a.ref) }),
    }),

    defineTool({
      name: 'billing_list_refunds',
      title: 'List refunds due',
      description:
        'Lists the fees owed back to customers who withdrew, newest first: `subscription_id`, `customer_id`, `invoice_id` (the invoice that charged the fee), `amount_cents`, `currency`, `reason` (`withdrawal`), `status` (`due` or `settled`), `note` and `settled_at`. ' +
        'billing refunds nothing: a person does, outside it, then settles the record. Money is integer cents. Returns `{ refunds, next }`. ' + `${PAGED} Read only.`,
      input: z.object(withPaging(z, { status: z.enum(['due', 'settled']).optional().describe('Only the ones still owed (due) or paid back (settled).') })),
      access: 'read',
      permission: 'billing.refund.read',
      run: async (ctx: { clients: BillingMcpClients }, a: { status?: 'due' | 'settled' } & PageArgs) => {
        const r = await ctx.clients.billing.listRefundsPage({ ...(a.status ? { status: a.status } : {}), ...pageOf(a) })
        return { refunds: r.refunds, next: nextOf(r.next_offset) }
      },
    }),

    defineTool({
      name: 'billing_settle_refund',
      title: 'Mark a refund as paid back',
      description:
        'Records that a refund due has been paid back, with a note saying how, and returns it. WRITES and cannot be undone: it moves NO money, so only do it after the user says the refund was made, and ask them to confirm. ' +
        'Refused with `already_settled` if it was, `not_found` if there is no such refund.',
      input: z.object({
        id: z.string().min(1).describe('The refund\'s id (see billing_list_refunds).'),
        note: z.string().min(1).max(1000).describe('How and when it was paid back, e.g. a bank reference.'),
      }),
      access: 'write',
      permission: 'billing.subscription.manage',
      run: async (ctx: { clients: BillingMcpClients }, a: { id: string; note: string }) => ({ refund: await ctx.clients.billing.settleRefund(a.id, a.note) }),
    }),

    defineTool({
      name: 'billing_attach_subscription_invoices',
      title: 'Attach invoices issued elsewhere',
      description:
        'Says which invoice, issued outside billing, belongs to which period of a subscription. WRITES, and there is no detach: show the user the pairs and ask them to confirm first. A period with an attached invoice is not invoiced again by the close. ' +
        'Each invoice must exist (`invoice_not_found`), be finalized (`invoice_is_draft`, `invoice_void`) and be the subscription\'s customer\'s (`invoice_customer_mismatch`); a period holds one invoice (`period_already_invoiced`). The period is one billing closed, the current one, or one of the 60 months before the first period, for invoices from before the subscription was in billing (otherwise `unknown_period`, which names the starts and the earliest attachable one). ' +
        'They are attached one at a time and a refused one does not stop the rest. Returns `{ attached, failed }`, each failed entry with its `error` and `message`.',
      input: z.object({
        ref: REF,
        invoices: z.array(z.object({
          invoice_id: z.string().min(1).describe('The invoice\'s id or short id (see invoice_list).'),
          period_start: z.union([z.number().int(), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]).describe('The period: its start in epoch milliseconds, or any date (UTC) inside it, YYYY-MM-DD.'),
        })).min(1).max(50),
      }),
      access: 'write',
      permission: 'billing.invoice.attach',
      run: async (ctx: { clients: BillingMcpClients }, a: { ref: string; invoices: Array<{ invoice_id: string; period_start: number | string }> }) => {
        const attached: unknown[] = []
        const failed: Array<{ invoice_id: string; period_start: number | string; error: string; message: string }> = []
        for (const one of a.invoices) {
          try {
            attached.push(await ctx.clients.billing.attachSubscriptionInvoice(a.ref, one))
          } catch (e) {
            failed.push({ ...one, error: (e as { code?: string }).code ?? 'error', message: (e as Error).message })
          }
        }
        return { attached, failed }
      },
    }),

    defineTool({
      name: 'billing_record_usage',
      title: 'Record usage',
      description:
        'Records one metered reading against a subscription and returns it. WRITES. `transaction_id` is your idempotency key, unique per subscription: sending the same one again changes nothing, so a retry is safe. ' +
        'The metric must exist (`unknown_metric`) and the subscription must not be canceled (`subscription_canceled`). The quantity is not negative and may be fractional; a `count` metric ignores it. ' +
        'The period is chosen by `occurred_at`, when the usage happened (default now), not by when it is sent: it is billed by that period\'s close. A period already closed takes nothing more (`period_closed`); an instant more than 5 minutes ahead is refused (`occurred_at_in_future`).',
      input: z.object({
        subscription_id: REF,
        metric_code: z.string().min(1).describe('The code of a metric that exists (see billing_list_metrics).'),
        quantity: z.number().nonnegative().describe('How much was used, e.g. 120 requests or 0.5 GB.'),
        transaction_id: z.string().min(1).describe('Your own unique id for this reading; makes a retry safe.'),
        occurred_at: WHEN.optional().describe('When the usage happened: an ISO instant with a zone (2027-01-31T23:00:00Z) or epoch milliseconds. Omit for now.'),
      }),
      access: 'write',
      permission: 'billing.meter',
      run: async (ctx: { clients: BillingMcpClients }, a: { subscription_id: string; metric_code: string; quantity: number; transaction_id: string; occurred_at?: number | string }) => ({
        usage: await ctx.clients.billing.recordUsage(a),
      }),
    }),

    defineTool({
      name: 'billing_create_metric',
      title: 'Define a billable metric',
      description:
        'Defines something that can be metered and returns it. WRITES to the organization\'s price list. `code` is unique in the organization (a taken one is `code_taken`) and is what plans and usage refer to. ' +
        '`aggregation` says how readings combine over a period: count, sum or max. A metric charges nothing until a plan has a charge on it.',
      input: z.object({
        code: z.string().min(1).describe('A short unique code, e.g. api_calls.'),
        name: z.string().min(1).describe('A display name.'),
        aggregation: Aggregation,
        unit: z.string().optional().describe('A display unit, e.g. requests or GB.'),
      }),
      access: 'write',
      permission: 'billing.configure',
      run: async (ctx: { clients: BillingMcpClients }, a: { code: string; name: string; aggregation: 'count' | 'sum' | 'max'; unit?: string }) => ({
        metric: await ctx.clients.billing.createMetric(a),
      }),
    }),

    defineTool({
      name: 'billing_create_plan',
      title: 'Create a plan',
      description:
        'Creates a plan and returns it. WRITES to the organization\'s price list; the prices are the seller\'s decision, so confirm them with the user. `code` is unique (`code_taken`). ' +
        'A plan is a recurring base fee plus a `charges` entry for each metered metric; every charge must name a metric that exists and is not archived (`unknown_metric`, `metric_archived`). Money is integer cents: 29.00 is 2900. ' +
        'A charge is priced either in whole cents per unit (`unit_amount_cents`) or, when that is not a whole cent, by an exact `unit_price` of `amount_cents` per `per_units` units (1.00 per 21 900 units is { amount_cents: 100, per_units: 21900 }). Usage is rated exactly and only the line total is rounded, half up, to a cent. ' +
        'A plan is monthly unless `interval: "yearly"`: then each period is a calendar year from the day its subscription starts, and the base fee is the price of a year. A subscription cannot move between a monthly and a yearly plan (`interval_mismatch`). A plan with no base fee and no charges is a free plan. ' +
        '`included_usage_cents` includes that much usage in the fee; `bill_base: "advance"` invoices the fee as each period opens; `product_id` on the plan and on each charge goes onto the invoice lines.',
      input: z.object({
        code: z.string().min(1).describe('A short unique code, e.g. pro: 2-40 characters, lowercase letters, digits, - and _, starting with a letter or digit, and not shaped like a short id (`bad_code`).'),
        name: z.string().min(1).describe('A display name.'),
        currency: z.string().length(3).describe('ISO 4217 code, e.g. EUR, USD, TRY.'),
        interval: z.enum(['monthly', 'yearly']).optional().describe('How long a period is; default monthly. Fixed once the plan exists.'),
        base_amount_cents: z.number().int().min(0).optional().describe('The recurring base fee in integer cents, per period; default 0 (usage only).'),
        charges: z.array(Charge).optional().describe('A per-unit price for each metered metric.'),
        included_usage_cents,
        bill_base,
        product_id: z.string().min(1).max(200).optional().describe(PLAN_PRODUCT),
      }),
      access: 'write',
      permission: 'billing.configure',
      run: async (ctx: { clients: BillingMcpClients }, a: { code: string; name: string; currency: string; interval?: 'monthly' | 'yearly'; base_amount_cents?: number; charges?: z.infer<typeof Charge>[]; included_usage_cents?: number; bill_base?: 'arrears' | 'advance'; product_id?: string }) => ({
        plan: await ctx.clients.billing.createPlan(a),
      }),
    }),

    defineTool({
      name: 'billing_update_plan',
      title: 'Edit a plan',
      description:
        'Changes a plan\'s name, base fee, included usage, bill_base and/or product_id, and/or REPLACES all its charges, and returns it. WRITES to the price list; confirm with the user. Send the full new list of charges, not a delta (a charge sent without draws_on_included or product_id gets the default). ' +
        'It changes what the next close rates for every subscription on the plan; periods already closed are not touched. Charges are priced as in billing_create_plan (`unit_amount_cents` or an exact `unit_price`). An archived plan cannot be edited. Nothing to change is refused.',
      input: z.object({
        ref: plan_ref,
        name: z.string().min(1).optional(),
        base_amount_cents: z.number().int().min(0).optional().describe('The new recurring base fee in integer cents.'),
        charges: z.array(Charge).optional().describe('The complete new set of charges.'),
        included_usage_cents,
        bill_base,
        product_id: z.string().min(1).max(200).nullable().optional().describe(`${PLAN_PRODUCT} null clears it.`),
      }),
      access: 'write',
      permission: 'billing.configure',
      async run(ctx: { clients: BillingMcpClients }, a: { ref: string; name?: string; base_amount_cents?: number; charges?: z.infer<typeof Charge>[]; included_usage_cents?: number; bill_base?: 'arrears' | 'advance'; product_id?: string | null }) {
        const { ref, ...patch } = a
        if (Object.keys(patch).length === 0) throw Object.assign(new Error('Send name, base_amount_cents, charges, included_usage_cents, bill_base and/or product_id'), { code: 'nothing_to_update', status: 400 })
        return { plan: await ctx.clients.billing.updatePlan(ref, patch) }
      },
    }),

    defineTool({
      name: 'billing_archive_metric',
      title: 'Archive a billable metric',
      description:
        'Archives a metric you no longer sell by: it is hidden from billing_list_metrics (unless include_archived) and refused on any new or edited plan. WRITES to the price list; confirm with the user. ' +
        'Nothing is deleted: the metric stays readable, its usage history stays, and subscriptions on plans that already charge for it (archived plans) are still rated and invoiced at it. Its code stays taken. ' +
        'It cannot be undone from here. Refused with `metric_in_use` (the body names the plans) while a live plan still has a charge on it: change or archive those plans first; `already_archived` if it is.',
      input: z.object({ ref: z.string().min(1).describe('The metric\'s code, id or short id.') }),
      access: 'write',
      permission: 'billing.configure',
      run: async (ctx: { clients: BillingMcpClients }, a: { ref: string }) => { await ctx.clients.billing.archiveMetric(a.ref); return { archived: true, ref: a.ref } },
    }),

    defineTool({
      name: 'billing_archive_plan',
      title: 'Archive a plan',
      description:
        'Archives a plan: it is hidden from billing_list_plans (unless include_archived) and refused for new subscriptions and for moving a subscription onto it. WRITES to the price list; confirm with the user. ' +
        'Nothing is deleted: the plan stays readable, and the subscriptions already on it keep it, are still rated at it, closed into invoices and keep its limits. Its code stays taken and it can no longer be edited. ' +
        'It cannot be undone from here. `already_archived` if it is. To stop a customer, cancel or move their subscription (billing_cancel_subscription, billing_change_plan).',
      input: z.object({ ref: plan_ref }),
      access: 'write',
      permission: 'billing.configure',
      run: async (ctx: { clients: BillingMcpClients }, a: { ref: string }) => { await ctx.clients.billing.archivePlan(a.ref); return { archived: true, ref: a.ref } },
    }),

    defineTool({
      name: 'billing_set_plan_limits',
      title: 'Set a plan\'s limits',
      description:
        'REPLACES the limits of a plan (send the whole map, not a delta; `{}` clears them) and returns the plan. WRITES to the price list; confirm with the user. ' +
        'Limits are data the product reads (e.g. { projects: 3, seats: null }, null = unlimited); billing enforces nothing. Keys are lowercase letters, digits and underscores, starting with a letter, at most 32 keys; values are non-negative integers or null. ' +
        'Every subscription on the plan sees the new limits at once. A bad key or value is refused with `bad_limits` and nothing is stored.',
      input: z.object({ ref: plan_ref, limits: Limits }),
      access: 'write',
      permission: 'billing.configure',
      run: async (ctx: { clients: BillingMcpClients }, a: { ref: string; limits: Record<string, number | null> }) => ({ plan: await ctx.clients.billing.setPlanLimits(a.ref, a.limits) }),
    }),

    defineTool({
      name: 'billing_set_subscription_limits',
      title: 'Set one customer\'s limits',
      description:
        'Sets `limits_override` on a subscription: a deal with this one customer. It REPLACES the previous override (send the whole map; `null` or `{}` clears it) and wins over the plan\'s limits per key, so { seats: null } makes seats unlimited for this customer whatever the plan says. ' +
        'WRITES; confirm with the user. Returns the subscription with the merged `limits` and `limits_override`. Same shape and rules as a plan\'s limits; a bad one is `bad_limits` and nothing is stored.',
      input: z.object({ ref: REF, limits_override: Limits.nullable() }),
      access: 'write',
      permission: 'billing.configure',
      run: async (ctx: { clients: BillingMcpClients }, a: { ref: string; limits_override: Record<string, number | null> | null }) => ({
        subscription: await ctx.clients.billing.setSubscriptionLimits(a.ref, a.limits_override),
      }),
    }),

    defineTool({
      name: 'billing_close_periods',
      title: 'Close periods and raise invoices',
      description:
        'Rates every subscription whose period has ended and raises and FINALIZES one invoice for each (invoice-service numbers it and it is owed). WRITES, and the invoices cannot be undone, only voided: ask the user to confirm first, and use billing_rate_subscription to show them what is due. ' +
        'It is safe to run twice: a period is closed once, a second run skips it (`already_closed`). A period with an attached invoice is closed without a new one (`invoice_attached`), unless a next period\'s advance fee is due. Subscriptions a payment provider collects are skipped. On a plan billed in advance the invoice also carries the next period\'s fee; a subscription set to cancel at period end is invoiced its last period and ended. ' +
        'Give `subscription_id` for one subscription only; `force` closes the current period before it ends (invoice only, the period does not roll). `due_date` is the invoices\' due date. Each invoice is dated the last day of its period, or the invoice series\' latest date when that is later (the entry then has `date_shifted_from`, the day it belongs to; tell the user), never after today. The run closes every ended period, oldest first, so one subscription can have several entries. An entry skipped with `date_before_series` was not closed because other invoices kept taking later dates (`message`); it can be run again. Returns `report` with `closed` and `skipped` entries.',
      input: z.object({
        subscription_id: REF.optional().describe('One subscription; omit for every one that is due.'),
        force: z.boolean().optional().describe('Close the current period although it has not ended.'),
        due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Due date of the invoices, YYYY-MM-DD; not before their document date.'),
        due_at: z.number().int().optional().describe('Deprecated: send due_date. Epoch milliseconds, read as its UTC day; not together with due_date.'),
      }),
      access: 'write',
      permission: 'billing.close',
      run: async (ctx: { clients: BillingMcpClients }, a: { subscription_id?: string; force?: boolean; due_date?: string; due_at?: number }) => ({
        report: await ctx.clients.billing.closePeriods(a),
      }),
    }),
  ]
}
