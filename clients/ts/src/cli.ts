import { Command } from 'commander'
import { addDays, todayUtc, parseDocumentDate } from '@baseworks/core'
import { clr, kv, table, summary, success, warn, fatal, printOutput, outputOption } from '@baseworks/cli/display'
import { fmtDate } from '@baseworks/cli/fmt'
import type { ColDef } from '@baseworks/cli/display'
import type { ApiClient } from '@baseworks/cli/client'

/**
 * The `billing` command group for billing-service. Billing is a multi-noun domain
 * (metrics, plans, … later subscriptions/usage/close), so it lives under one
 * namespace rather than crowding the top level:
 *
 *   program.addCommand(buildBillingCommand({ http, cliName: 'dtab' }))
 *   → dtab billing metrics | plans …
 *
 * `http` carries the identity token and must send the active org (X-Org-Id).
 */
export interface BillingCliDeps {
  http: ApiClient
  cliName?: string
}

const die = (e: unknown): never => fatal(e instanceof Error ? e.message : String(e))

function fmtMoney(cents: number, currency: string): string {
  return `${(cents / 100).toFixed(2)} ${currency}`
}
function toCents(amount: string, flag: string): number {
  const n = Number(amount)
  if (!Number.isFinite(n) || n < 0) fatal(`${flag} must be a non-negative number, got '${amount}'`)
  const cents = Math.round(n * 100)
  if (Math.abs(cents - n * 100) > 1e-6) fatal(`${flag} has sub-cent precision: '${amount}'`)
  return cents
}
type ChargeSpec = { metric_code: string; unit_amount_cents?: number; unit_price?: { amount_cents: number; per_units: number }; draws_on_included?: boolean; product_id?: string }
/** The charges of `--charge` and `--flat-charge`, each with the product `--charge-product metric=id` names for it. */
function chargesOf(o: { charge?: string[]; flatCharge?: string[]; chargeProduct?: string[] }): ChargeSpec[] {
  const charges = [...(o.charge ?? []).map(parseCharge), ...(o.flatCharge ?? []).map((s) => ({ ...parseCharge(s), draws_on_included: false }))]
  for (const pair of o.chargeProduct ?? []) {
    const i = pair.indexOf('=')
    const metric_code = pair.slice(0, i).trim(), product_id = pair.slice(i + 1).trim()
    if (i < 0 || !metric_code || !product_id) fatal(`--charge-product expects "metric_code=product_id", got '${pair}'`)
    const of = charges.filter((c) => c.metric_code === metric_code)
    if (!of.length) fatal(`--charge-product '${metric_code}': no --charge or --flat-charge for that metric`)
    for (const c of of) c.product_id = product_id
  }
  return charges
}
function billBase(v: string): string {
  if (v !== 'arrears' && v !== 'advance') fatal(`--bill-base is arrears or advance, got '${v}'`)
  return v
}
type PlanOpts = { charge?: string[]; flatCharge?: string[]; chargeProduct?: string[]; included?: string; billBase?: string; product?: string }
const FLAT_HELP = 'A charge the included usage does not pay for, same form as --charge (repeatable)'
const CHARGE_PRODUCT_HELP = '"metric_code=product_id": the catalog product of that charge\'s invoice lines (repeatable)'
const INCLUDED_HELP = 'Usage included in the fee each period, as an amount, e.g. 5.00'
const BILL_BASE_HELP = 'arrears (fee invoiced at the period close) | advance (when the period opens)'
/** `"<metric_code>:<unitPrice>"` → a charge. */
function parseCharge(spec: string): ChargeSpec {
  const i = spec.lastIndexOf(':')
  if (i < 0) fatal(`--charge expects "metric_code:unitPrice" or "metric_code:price/per_units", got '${spec}'`)
  const metric_code = spec.slice(0, i).trim()
  if (!metric_code) fatal(`--charge metric code is empty in '${spec}'`)
  const price = spec.slice(i + 1).trim()
  const slash = price.indexOf('/')
  if (slash < 0) return { metric_code, unit_amount_cents: toCents(price, '--charge unitPrice') }
  // "1.00/21900": an exact price per N units, for a price that is not a whole cent per unit
  const per = Number(price.slice(slash + 1).trim())
  if (!Number.isInteger(per) || per < 1) fatal(`--charge per_units must be a positive integer in '${spec}'`)
  return { metric_code, unit_price: { amount_cents: toCents(price.slice(0, slash).trim(), '--charge price'), per_units: per } }
}

type MetricRow = { id: string; short_id: string; code: string; name: string; aggregation: string; unit: string | null }
type PlanRow = { id: string; short_id: string; code: string; name: string; currency: string; base_amount_cents: number; charges: Array<{ metric_code: string; unit_amount_cents: number; unit_price?: { amount_cents: number; per_units: number }; draws_on_included?: boolean; product_id?: string | null }>; included_usage_cents?: number; bill_base?: string; product_id?: string | null }

// ── metrics ─────────────────────────────────────────────────────────────────
function metricsCommand(http: ApiClient, cli: string): Command {
  const list = async (opts: { output: string }) => {
    const res = await http.get<{ metrics: MetricRow[] }>('/metrics').catch(die)
    printOutput(res.metrics, opts.output, (wide) => {
      table(res.metrics, [
        { key: 'short_id', label: 'ID' },
        { key: 'code', label: 'CODE' },
        { key: 'name', label: 'NAME' },
        { key: 'aggregation', label: 'AGG' },
        { key: 'unit', label: 'UNIT', fmt: (v) => (v as string) ?? '' },
        { key: 'id', label: 'FULL ID', wide: true },
      ] as ColDef<MetricRow>[], { wide, emptyHint: `No metrics yet.  Run: ${cli} billing metrics create --code <c> --name <n> --agg sum` })
      summary(`${res.metrics.length} metric${res.metrics.length !== 1 ? 's' : ''}`)
    }, 'id')
  }
  const cmd = new Command('metrics').alias('metric').description('Billable metrics').option(...outputOption()).action(list)
  cmd.addCommand(new Command('ls').option(...outputOption()).description('List metrics')
    .action(function (this: Command) { const s = this.opts() as { output?: string }; const p = (this.parent?.opts() ?? {}) as { output?: string }; return list({ output: s.output && s.output !== 'table' ? s.output : p.output ?? 'table' }) }))
  cmd.addCommand(new Command('create').description('Define a billable metric')
    .requiredOption('--code <code>', 'Unique code (referenced by charges + usage)')
    .requiredOption('--name <name>', 'Display name')
    .requiredOption('--agg <aggregation>', 'count | sum | max')
    .option('--unit <unit>', 'Display unit, e.g. requests')
    .action(async (o: { code: string; name: string; agg: string; unit?: string }) => {
      const res = await http.post<{ metric: MetricRow }>('/metrics', { code: o.code, name: o.name, aggregation: o.agg, ...(o.unit ? { unit: o.unit } : {}) }).catch(die)
      success(`Metric created: ${res.metric.code}`); kv([['id', res.metric.short_id], ['code', res.metric.code], ['agg', res.metric.aggregation]])
    }))
  cmd.addCommand(new Command('get').argument('<ref>').description('Show a metric').option(...outputOption())
    .action(async (ref: string, o: { output: string }) => {
      const res = await http.get<{ metric: MetricRow }>(`/metrics/${ref}`).catch(die)
      printOutput(res.metric as unknown as Record<string, unknown>, o.output, () => kv([['id', res.metric.short_id], ['code', res.metric.code], ['name', res.metric.name], ['aggregation', res.metric.aggregation], ['unit', res.metric.unit ?? '—'], ['full_id', res.metric.id]]), 'code')
    }))
  cmd.addCommand(new Command('update').argument('<ref>').description('Update a metric')
    .option('--name <name>').option('--agg <aggregation>').option('--unit <unit>')
    .action(async (ref: string, o: { name?: string; agg?: string; unit?: string }) => {
      const body: Record<string, unknown> = {}
      if (o.name !== undefined) body['name'] = o.name
      if (o.agg !== undefined) body['aggregation'] = o.agg
      if (o.unit !== undefined) body['unit'] = o.unit
      if (!Object.keys(body).length) { warn('Provide a field to update.'); return }
      const res = await http.patch<{ metric: MetricRow }>(`/metrics/${ref}`, body).catch(die)
      success('Metric updated.'); kv([['code', res.metric.code]])
    }))
  cmd.addCommand(new Command('delete').alias('rm').argument('<ref>').description('Archive a metric')
    .action(async (ref: string) => { await http.del(`/metrics/${ref}`).catch(die); success(`Metric deleted: ${ref}`) }))
  return cmd
}

// ── plans ─────────────────────────────────────────────────────────────────────
function plansCommand(http: ApiClient, cli: string): Command {
  const list = async (opts: { output: string }) => {
    const res = await http.get<{ plans: PlanRow[] }>('/plans').catch(die)
    printOutput(res.plans, opts.output, (wide) => {
      table(res.plans, [
        { key: 'short_id', label: 'ID' },
        { key: 'code', label: 'CODE' },
        { key: 'name', label: 'NAME' },
        { key: 'base_amount_cents', label: 'BASE', fmt: (v, r) => fmtMoney(v as number, (r as PlanRow).currency) },
        { key: 'charges', label: 'CHARGES', fmt: (v) => String((v as unknown[])?.length ?? 0) },
        { key: 'id', label: 'FULL ID', wide: true },
      ] as ColDef<PlanRow>[], { wide, emptyHint: `No plans yet.  Run: ${cli} billing plans create --code <c> --name <n> --currency USD` })
      summary(`${res.plans.length} plan${res.plans.length !== 1 ? 's' : ''}`)
    }, 'id')
  }
  const cmd = new Command('plans').alias('plan').description('Plans + usage charges').option(...outputOption()).action(list)
  cmd.addCommand(new Command('ls').option(...outputOption()).description('List plans')
    .action(function (this: Command) { const s = this.opts() as { output?: string }; const p = (this.parent?.opts() ?? {}) as { output?: string }; return list({ output: s.output && s.output !== 'table' ? s.output : p.output ?? 'table' }) }))
  cmd.addCommand(new Command('create').description('Create a plan')
    .requiredOption('--code <code>', 'Unique code')
    .requiredOption('--name <name>', 'Display name')
    .requiredOption('--currency <cur>', 'ISO-4217 currency')
    .option('--base <amount>', 'Recurring base fee, e.g. 29.00', '0')
    .option('--charge <spec...>', 'Usage charge "metric_code:unitPrice" or "metric_code:price/per_units", e.g. ru_minutes:1.00/21900 (repeatable)')
    .option('--flat-charge <spec...>', FLAT_HELP)
    .option('--charge-product <pair...>', CHARGE_PRODUCT_HELP)
    .option('--included <amount>', INCLUDED_HELP)
    .option('--bill-base <when>', BILL_BASE_HELP)
    .option('--product <id>', 'The catalog product of the base fee\'s invoice line')
    .action(async (o: { code: string; name: string; currency: string; base: string } & PlanOpts) => {
      const body = {
        code: o.code, name: o.name, currency: o.currency, base_amount_cents: toCents(o.base, '--base'), charges: chargesOf(o),
        ...(o.included !== undefined ? { included_usage_cents: toCents(o.included, '--included') } : {}),
        ...(o.billBase !== undefined ? { bill_base: billBase(o.billBase) } : {}),
        ...(o.product !== undefined ? { product_id: o.product } : {}),
      }
      const res = await http.post<{ plan: PlanRow }>('/plans', body).catch(die)
      success(`Plan created: ${res.plan.code}`); kv([['id', res.plan.short_id], ['code', res.plan.code], ['base', fmtMoney(res.plan.base_amount_cents, res.plan.currency)], ['charges', String(res.plan.charges.length)]])
    }))
  cmd.addCommand(new Command('get').argument('<ref>').description('Show a plan (base + charges)').option(...outputOption())
    .action(async (ref: string, o: { output: string }) => {
      const res = await http.get<{ plan: PlanRow }>(`/plans/${ref}`).catch(die)
      const p = res.plan
      printOutput(p as unknown as Record<string, unknown>, o.output, () => {
        kv([['id', p.short_id], ['code', p.code], ['name', p.name], ['base', fmtMoney(p.base_amount_cents, p.currency)], ['billed', `in ${p.bill_base ?? 'arrears'}`], ['included usage', fmtMoney(p.included_usage_cents ?? 0, p.currency)], ['product', p.product_id ?? '—'], ['full_id', p.id]])
        if (p.charges.length) {
          console.log(`  ${clr.dim}── charges ──${clr.reset}`)
          table(p.charges, [{ key: 'metric_code', label: 'METRIC' }, { key: 'unit_amount_cents', label: 'UNIT PRICE', fmt: (v, r) => { const c = r as PlanRow['charges'][number]; return c.unit_price && c.unit_price.per_units > 1 ? `${fmtMoney(c.unit_price.amount_cents, p.currency)} / ${c.unit_price.per_units}` : fmtMoney(v as number, p.currency) } }, { key: 'draws_on_included', label: 'FROM INCLUDED', fmt: (v) => (v === false ? 'no' : 'yes') }, { key: 'product_id', label: 'PRODUCT', fmt: (v) => (v as string) ?? '—' }] as ColDef<PlanRow['charges'][number]>[])
        }
      }, 'code')
    }))
  cmd.addCommand(new Command('update').argument('<ref>').description('Update a plan (--charge / --flat-charge replace all charges)')
    .option('--name <name>').option('--base <amount>').option('--charge <spec...>')
    .option('--flat-charge <spec...>', FLAT_HELP).option('--charge-product <pair...>', CHARGE_PRODUCT_HELP)
    .option('--included <amount>', INCLUDED_HELP).option('--bill-base <when>', BILL_BASE_HELP)
    .option('--product <id>', 'The base fee\'s catalog product ("none" clears it)')
    .action(async (ref: string, o: { name?: string; base?: string } & PlanOpts) => {
      const body: Record<string, unknown> = {}
      if (o.name !== undefined) body['name'] = o.name
      if (o.base !== undefined) body['base_amount_cents'] = toCents(o.base, '--base')
      if (o.charge !== undefined || o.flatCharge !== undefined) body['charges'] = chargesOf(o)
      else if (o.chargeProduct !== undefined) fatal('--charge-product goes with the charges: send --charge / --flat-charge too')
      if (o.included !== undefined) body['included_usage_cents'] = toCents(o.included, '--included')
      if (o.billBase !== undefined) body['bill_base'] = billBase(o.billBase)
      if (o.product !== undefined) body['product_id'] = o.product === 'none' ? null : o.product
      if (!Object.keys(body).length) { warn('Provide a field to update.'); return }
      const res = await http.patch<{ plan: PlanRow }>(`/plans/${ref}`, body).catch(die)
      success('Plan updated.'); kv([['code', res.plan.code]])
    }))
  cmd.addCommand(new Command('delete').alias('rm').argument('<ref>').description('Archive a plan')
    .action(async (ref: string) => { await http.del(`/plans/${ref}`).catch(die); success(`Plan deleted: ${ref}`) }))
  return cmd
}

// ── subscriptions ─────────────────────────────────────────────────────────────
type SubRow = {
  id: string; short_id: string; customer_name: string | null; customer_id: string; plan_code: string; status: string; currency: string
  current_period_start: number; current_period_end: number
  collection?: string; provider?: string | null; provider_ref?: string | null; cancel_at_period_end?: boolean; ended_reason?: string | null
  billing_anchor_day?: number | null
  pending_plan_code?: string | null; pending_plan_at?: number | null
}
type SubInvoiceRow = { period_start: number; period_end: number; invoice_id: string; total_cents: number; currency: string; kind: string; number_text?: string | null; display_number?: string | null; payment_status?: string; invoice_unavailable?: boolean }
function subscriptionsCommand(http: ApiClient, cli: string): Command {
  const list = async (opts: { output: string; status?: string; customer?: string }) => {
    const p = new URLSearchParams()
    if (opts.status) p.set('status', opts.status)
    if (opts.customer) p.set('customer', opts.customer)
    const q = p.size ? `?${p}` : ''
    const res = await http.get<{ subscriptions: SubRow[] }>(`/subscriptions${q}`).catch(die)
    printOutput(res.subscriptions, opts.output, (wide) => {
      table(res.subscriptions, [
        { key: 'short_id', label: 'ID' },
        { key: 'customer_name', label: 'CUSTOMER', fmt: (v, r) => (v as string) ?? (r as SubRow).customer_id },
        { key: 'plan_code', label: 'PLAN' },
        { key: 'status', label: 'STATUS', fmt: (v, r) => (r as SubRow).cancel_at_period_end ? `${v as string} (ends)` : (v as string) },
        { key: 'collection', label: 'COLLECTED BY', fmt: (v, r) => (r as SubRow).provider ?? (v as string) ?? 'invoice' },
        { key: 'current_period_end', label: 'PERIOD END', fmt: (v) => fmtDate(v as number) },
        { key: 'current_period_start', label: 'PERIOD START', wide: true, fmt: (v) => fmtDate(v as number) },
        { key: 'id', label: 'FULL ID', wide: true },
      ] as ColDef<SubRow>[], { wide, emptyHint: `No subscriptions yet.  Run: ${cli} billing subscriptions create --customer <ref> --plan <code>` })
      summary(`${res.subscriptions.length} subscription${res.subscriptions.length !== 1 ? 's' : ''}`)
    }, 'id')
  }
  const cmd = new Command('subscriptions').aliases(['subs', 'subscription']).description('Customer subscriptions to plans')
    .option(...outputOption()).option('--status <status>', 'incomplete | active | past_due | canceled')
    .action(list)
  // `--customer` lives on `ls` only: on the parent it would take `create --customer`.
  cmd.addCommand(new Command('ls').option(...outputOption()).option('--status <status>').option('--customer <ref>', 'One customer — id / short_id / external_id').description('List subscriptions')
    .action(function (this: Command) {
      type O = { output?: string; status?: string; customer?: string }
      const s = this.opts() as O; const p = (this.parent?.opts() ?? {}) as O
      return list({ output: s.output && s.output !== 'table' ? s.output : p.output ?? 'table', status: s.status ?? p.status, ...(s.customer ? { customer: s.customer } : {}) })
    }))
  cmd.addCommand(new Command('create').description('Subscribe a customer to a plan')
    .requiredOption('--customer <ref>', 'Customer id / short_id / external_id')
    .requiredOption('--plan <ref>', 'Plan id / short_id / code')
    .option('--collection <who>', 'invoice (default) — billed at period close · provider — a payment provider collects; a paid plan waits, incomplete, for checkout')
    .option('--anchor-day <day>', 'Day of the month periods start on, 1-31, UTC (invoice collection)')
    .option('--start-date <date>', 'YYYY-MM-DD (UTC) the subscription began, not in the future; its day is the anchor. No past period is invoiced')
    .action(async (o: { customer: string; plan: string; collection?: string; anchorDay?: string; startDate?: string }) => {
      if (o.collection && o.collection !== 'invoice' && o.collection !== 'provider') fatal('--collection is invoice or provider')
      if (o.anchorDay !== undefined && o.startDate !== undefined) fatal('give --anchor-day or --start-date, not both')
      const day = o.anchorDay === undefined ? undefined : Number(o.anchorDay)
      if (day !== undefined && (!Number.isInteger(day) || day < 1 || day > 31)) fatal(`--anchor-day is 1 to 31, got '${o.anchorDay}'`)
      if (o.startDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(o.startDate)) fatal(`--start-date is YYYY-MM-DD, got '${o.startDate}'`)
      const res = await http.post<{ subscription: SubRow; warning?: string }>('/subscriptions', {
        customer_id: o.customer, plan_id: o.plan, ...(o.collection ? { collection: o.collection } : {}),
        ...(day !== undefined ? { billing_anchor_day: day } : {}), ...(o.startDate !== undefined ? { start_date: o.startDate } : {}),
      }).catch(die)
      if (res.warning) warn(res.warning)
      success(`Subscribed ${res.subscription.customer_name ?? res.subscription.customer_id} to ${res.subscription.plan_code} (${res.subscription.status})`)
      kv([['id', res.subscription.short_id], ['plan', res.subscription.plan_code], ['status', res.subscription.status], ['period ends', fmtDate(res.subscription.current_period_end)]])
      if (res.subscription.status === 'incomplete') console.log(`\n  Next: ${cli} stripe checkout --subscription ${res.subscription.short_id} --success <url> --cancel <url>`)
    }))
  cmd.addCommand(new Command('plan').argument('<ref>').argument('<plan>', 'Plan id / short_id / code').description('Move an invoice-collected subscription to another plan; a downgrade waits for the period to end')
    .option('--now', 'Apply a downgrade at once (administrators)')
    .action(async (ref: string, plan: string, o: { now?: boolean }) => {
      const res = await http.post<{ subscription: SubRow }>(`/subscriptions/${ref}/plan`, { plan_id: plan, ...(o.now ? { effective: 'now' } : {}) }).catch(die)
      const s = res.subscription
      success(s.pending_plan_code ? `Subscription ${s.short_id} stays on ${s.plan_code} and moves to ${s.pending_plan_code} on ${fmtDate(s.pending_plan_at!)}` : `Subscription ${s.short_id} is now on ${s.plan_code}`)
    }))
  cmd.addCommand(new Command('get').argument('<ref>').description('Show a subscription').option(...outputOption())
    .action(async (ref: string, o: { output: string }) => {
      const res = await http.get<{ subscription: SubRow }>(`/subscriptions/${ref}`).catch(die)
      const s = res.subscription
      printOutput(s as unknown as Record<string, unknown>, o.output, () => kv([
        ['id', s.short_id], ['customer', s.customer_name ?? s.customer_id], ['plan', s.pending_plan_code ? `${s.plan_code} (${s.pending_plan_code} from ${fmtDate(s.pending_plan_at!)})` : s.plan_code],
        ['status', s.cancel_at_period_end ? `${s.status} — ends at period end` : s.ended_reason ? `${s.status} (${s.ended_reason})` : s.status],
        ['collected by', s.provider ? `${s.provider} ${s.provider_ref ?? ''}`.trim() : s.collection ?? 'invoice'],
        ['period', `${fmtDate(s.current_period_start)} → ${fmtDate(s.current_period_end)}`],
        ['anchor', s.billing_anchor_day ? `day ${s.billing_anchor_day} (UTC)` : '—'], ['full_id', s.id],
      ]), 'id')
    }))
  cmd.addCommand(new Command('cancel').argument('<ref>').description('Cancel a subscription now (invoicing the current period up to today) or --at-period-end').option('--reason <reason>')
    .option('--at-period-end', 'Keep it until the current period ends; the close invoices it and ends it')
    .action(async (ref: string, o: { reason?: string; atPeriodEnd?: boolean }) => {
      const res = await http.post<{ subscription: SubRow }>(`/subscriptions/${ref}/cancel`, { reason: o.reason ?? '', ...(o.atPeriodEnd ? { at_period_end: true } : {}) }).catch(die)
      success(o.atPeriodEnd ? `Subscription ${res.subscription.short_id} ends on ${fmtDate(res.subscription.current_period_end)}` : `Subscription canceled: ${res.subscription.short_id}`)
    }))
  cmd.addCommand(new Command('resume').argument('<ref>').description('Undo "cancel at period end", before the period ends')
    .action(async (ref: string) => {
      const res = await http.post<{ subscription: SubRow }>(`/subscriptions/${ref}/resume`, {}).catch(die)
      success(`Subscription ${res.subscription.short_id} goes on`)
    }))
  cmd.addCommand(new Command('invoices').argument('<ref>').description('A subscription\'s invoices, newest period first').option('--expand', 'Also read number and payment status').option(...outputOption())
    .action(async (ref: string, o: { expand?: boolean; output: string }) => {
      const res = await http.get<{ invoices: SubInvoiceRow[] }>(`/subscriptions/${ref}/invoices${o.expand ? '?expand=invoice' : ''}`).catch(die)
      printOutput(res.invoices, o.output, (wide) => {
        table(res.invoices, [
          { key: 'period_start', label: 'PERIOD START', fmt: (v) => fmtDate(v as number) },
          { key: 'period_end', label: 'PERIOD END', fmt: (v) => fmtDate(v as number) },
          { key: 'kind', label: 'KIND' },
          { key: 'total_cents', label: 'TOTAL', fmt: (v, r) => fmtMoney(v as number, (r as SubInvoiceRow).currency) },
          ...(o.expand ? [
            // An invoice-service before 2.0 answers no display_number.
            { key: 'display_number', label: 'NUMBER', fmt: (v: unknown, r: unknown) => (v as string) ?? (r as SubInvoiceRow).number_text ?? '—' },
            { key: 'payment_status', label: 'PAYMENT', fmt: (v: unknown, r: unknown) => ((r as SubInvoiceRow).invoice_unavailable ? 'unavailable' : (v as string) ?? '') },
          ] : []),
          { key: 'invoice_id', label: 'INVOICE ID' },
        ] as ColDef<SubInvoiceRow>[], { wide, emptyHint: 'No invoices for this subscription yet.' })
        summary(`${res.invoices.length} invoice${res.invoices.length !== 1 ? 's' : ''}`)
      }, 'invoice_id')
    }))
  cmd.addCommand(new Command('attach').argument('<ref>').argument('<pairs...>', '"period_start=invoice", e.g. 2026-11-01=inv_123 (a date in the period, UTC, or its start in epoch ms)')
    .description('Attach invoices issued elsewhere to periods of a subscription, also up to 60 months before its first (one per period; no detach)')
    .action(async (ref: string, pairs: string[]) => {
      const inputs = pairs.map((pair) => {
        const i = pair.indexOf('=')
        const period = pair.slice(0, i).trim(), invoice_id = pair.slice(i + 1).trim()
        if (i < 0 || !invoice_id || !/^(\d{4}-\d{2}-\d{2}|\d+)$/.test(period)) fatal(`expects "period_start=invoice" (YYYY-MM-DD or epoch ms), got '${pair}'`)
        return { invoice_id, period_start: period.includes('-') ? period : Number(period) }
      })
      let refused = 0
      for (const input of inputs) {
        try {
          await http.post(`/subscriptions/${ref}/invoices`, input)
          success(`Attached ${input.invoice_id} to the period of ${input.period_start}`)
        } catch (e) {
          refused++
          warn(`${input.invoice_id} (${input.period_start}): ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      if (refused) fatal(`${refused} of ${inputs.length} not attached`)
    }))
  return cmd
}

// ── refunds due ─────────────────────────────────────────────────────────────
type RefundRow = { id: string; subscription_id: string; customer_id: string; invoice_id: string; amount_cents: number; currency: string; status: string; note: string | null; created_at: number }
function refundsCommand(http: ApiClient): Command {
  const list = async (opts: { output: string; status?: string }) => {
    if (opts.status && opts.status !== 'due' && opts.status !== 'settled') fatal('--status is due or settled')
    const res = await http.get<{ refunds: RefundRow[] }>(`/refunds${opts.status ? `?status=${opts.status}` : ''}`).catch(die)
    printOutput(res.refunds, opts.output, (wide) => {
      table(res.refunds, [
        { key: 'id', label: 'ID' },
        { key: 'status', label: 'STATUS' },
        { key: 'amount_cents', label: 'AMOUNT', fmt: (v, r) => fmtMoney(v as number, (r as RefundRow).currency) },
        { key: 'customer_id', label: 'CUSTOMER' },
        { key: 'invoice_id', label: 'INVOICE' },
        { key: 'created_at', label: 'AT', fmt: (v) => fmtDate(v as number) },
        { key: 'subscription_id', label: 'SUBSCRIPTION', wide: true },
        { key: 'note', label: 'NOTE', wide: true, fmt: (v) => (v as string) ?? '' },
      ] as ColDef<RefundRow>[], { wide, emptyHint: 'No refunds.' })
      summary(`${res.refunds.length} refund${res.refunds.length !== 1 ? 's' : ''}`)
    }, 'id')
  }
  const cmd = new Command('refunds').description('Fees owed back after a withdrawal (billing moves no money)')
  cmd.addCommand(new Command('ls').description('List them, newest first').option('--status <status>', 'due | settled').option(...outputOption()).action(list))
  cmd.addCommand(new Command('settle').argument('<id>').description('Record that it was paid back').requiredOption('--note <note>', 'How, e.g. a bank reference')
    .action(async (id: string, o: { note: string }) => {
      const res = await http.post<{ refund: RefundRow }>(`/refunds/${id}/settle`, { note: o.note }).catch(die)
      success(`Settled: ${fmtMoney(res.refund.amount_cents, res.refund.currency)}`)
    }))
  return cmd
}

// ── usage (metering) ────────────────────────────────────────────────────────
type UsageRow = { id: string; subscription_id: string; metric_code: string; quantity: number; period: number; transaction_id: string; occurred_at?: number; created_at: number }
type RatedLine = { metric_code: string; aggregation: string; quantity: number; unit_amount_cents: number; amount_cents: number; covered_cents?: number; overage_cents?: number }
type PeriodRating = { subscription_id: string; plan_code: string; currency: string; period: number; period_start: number; period_end: number; base_amount_cents: number; lines: RatedLine[]; total_cents: number; covered_cents?: number; advance_fee_cents?: number; proration?: { days: number; of_days: number } | null }

function usageCommand(http: ApiClient, cli: string): Command {
  const cmd = new Command('usage').description('Usage metering — record events, list, and preview rating')
  cmd.addCommand(new Command('record').description('Record a usage event (idempotent by --txn)')
    .requiredOption('--subscription <ref>', 'Subscription id / short_id')
    .requiredOption('--metric <code>', 'Metric code (must be defined)')
    .requiredOption('--quantity <n>', 'Metered quantity')
    .requiredOption('--txn <id>', 'Idempotency key — unique per subscription')
    .option('--occurred-at <when>', 'When it happened: an ISO instant with a zone, or epoch ms (default now). It chooses the period')
    .action(async (o: { subscription: string; metric: string; quantity: string; txn: string; occurredAt?: string }) => {
      const quantity = Number(o.quantity)
      if (!Number.isFinite(quantity) || quantity < 0) fatal(`--quantity must be a non-negative number, got '${o.quantity}'`)
      const when = o.occurredAt === undefined ? {} : { occurred_at: /^\d+$/.test(o.occurredAt) ? Number(o.occurredAt) : o.occurredAt }
      const res = await http.post<{ usage: UsageRow }>('/usage', { subscription_id: o.subscription, metric_code: o.metric, quantity, transaction_id: o.txn, ...when }).catch(die)
      success(`Usage recorded: ${res.usage.metric_code} ×${res.usage.quantity}`)
      kv([['txn', res.usage.transaction_id], ['metric', res.usage.metric_code], ['quantity', String(res.usage.quantity)]])
    }))
  cmd.addCommand(new Command('ls').description('List usage for a subscription').option(...outputOption())
    .requiredOption('--subscription <ref>', 'Subscription id / short_id')
    .option('--period <ms>', 'Period start (epoch ms) to filter')
    .option('--from <when>', 'Only what occurred from here: a day YYYY-MM-DD (UTC), an ISO instant or epoch ms')
    .option('--to <when>', 'Only what occurred up to here (included)')
    .action(async (o: { subscription: string; period?: string; from?: string; to?: string; output: string }) => {
      const q = new URLSearchParams({ subscription: o.subscription })
      if (o.period) q.set('period', o.period)
      if (o.from) q.set('from', o.from)
      if (o.to) q.set('to', o.to)
      const res = await http.get<{ usage: UsageRow[] }>(`/usage?${q.toString()}`).catch(die)
      printOutput(res.usage, o.output, (wide) => {
        table(res.usage, [
          { key: 'transaction_id', label: 'TXN' },
          { key: 'metric_code', label: 'METRIC' },
          { key: 'quantity', label: 'QTY' },
          { key: 'occurred_at', label: 'OCCURRED', fmt: (v, r) => fmtDate((v as number) ?? (r as UsageRow).created_at) },
          { key: 'period', label: 'PERIOD', wide: true, fmt: (v) => fmtDate(v as number) },
          { key: 'id', label: 'FULL ID', wide: true },
        ] as ColDef<UsageRow>[], { wide, emptyHint: `No usage yet.  Run: ${cli} billing usage record --subscription <ref> --metric <code> --quantity <n> --txn <id>` })
        summary(`${res.usage.length} event${res.usage.length !== 1 ? 's' : ''}`)
      }, 'id')
    }))
  cmd.addCommand(new Command('rate').description('Preview what a subscription period would bill').option(...outputOption())
    .requiredOption('--subscription <ref>', 'Subscription id / short_id')
    .option('--period <ms>', 'Period start (epoch ms); defaults to the current period')
    .action(async (o: { subscription: string; period?: string; output: string }) => {
      const q = o.period ? `?period=${encodeURIComponent(o.period)}` : ''
      const res = await http.get<{ rating: PeriodRating }>(`/subscriptions/${o.subscription}/rating${q}`).catch(die)
      const r = res.rating
      printOutput(r as unknown as Record<string, unknown>, o.output, () => {
        kv([['plan', r.plan_code], ['period', `${fmtDate(r.period_start)} → ${fmtDate(r.period_end)}`], ['base', `${fmtMoney(r.base_amount_cents, r.currency)}${r.proration ? ` (${r.proration.days}/${r.proration.of_days} days)` : ''}`],
          ...(r.advance_fee_cents ? [['next fee, in advance', fmtMoney(r.advance_fee_cents, r.currency)] as [string, string]] : []),
          ...(r.covered_cents ? [['included usage', `-${fmtMoney(r.covered_cents, r.currency)}`] as [string, string]] : [])])
        if (r.lines.length) {
          console.log(`  ${clr.dim}── usage ──${clr.reset}`)
          table(r.lines, [
            { key: 'metric_code', label: 'METRIC' },
            { key: 'aggregation', label: 'AGG' },
            { key: 'quantity', label: 'QTY' },
            { key: 'unit_amount_cents', label: 'UNIT', fmt: (v) => fmtMoney(v as number, r.currency) },
            { key: 'amount_cents', label: 'AMOUNT', fmt: (v) => fmtMoney(v as number, r.currency) },
          ] as ColDef<RatedLine>[])
        }
        summary(`total ${fmtMoney(r.total_cents, r.currency)}`)
      }, 'plan_code')
    }))
  return cmd
}

// ── close (period-close cron) ─────────────────────────────────────────────────
type CloseResult = { subscription_short_id: string; period: number; invoice_number: number | null; display_number?: string | null; total_cents: number; currency: string; status: string; reason?: string; message?: string; date_shifted_from?: string; fee_date_shifted_from?: string }
type CloseReport = { locked: boolean; closed: CloseResult[]; skipped: CloseResult[] }

function closeCommand(http: ApiClient): Command {
  return new Command('close')
    .description('Close due subscription-periods → finalized invoices (idempotent, locked)')
    .option('--subscription <ref>', 'Close one subscription (default: all due active)')
    .option('--force', 'Close the current period even if it has not ended yet')
    .option('--due-in <days>', 'Invoice due date, N days from today (UTC)')
    .option('--due-date <day>', 'Invoice due date, YYYY-MM-DD')
    .option(...outputOption())
    .action(async (o: { subscription?: string; force?: boolean; dueIn?: string; dueDate?: string; output: string }) => {
      const body: Record<string, unknown> = {}
      if (o.subscription) body['subscription_id'] = o.subscription
      if (o.force) body['force'] = true
      if (o.dueIn && o.dueDate) fatal('Give --due-in or --due-date, not both')
      if (o.dueIn) {
        const days = Number(o.dueIn); if (!Number.isInteger(days) || days < 0) fatal(`--due-in must be a non-negative integer, got '${o.dueIn}'`)
        body['due_date'] = addDays(todayUtc(), days)
      }
      if (o.dueDate) {
        try { body['due_date'] = parseDocumentDate(o.dueDate) } catch (e) { die(e) }
      }
      const res = await http.post<{ report: CloseReport }>('/close', body).catch(die)
      const rep = res.report
      const rows = [...rep.closed, ...rep.skipped]
      printOutput(rep as unknown as Record<string, unknown>, o.output, () => {
        table(rows, [
          { key: 'subscription_short_id', label: 'SUB' },
          { key: 'status', label: 'STATUS' },
          { key: 'invoice_number', label: 'INVOICE', fmt: (v, r) => (r as CloseResult).display_number ?? (v == null ? '—' : `#${v}`) },
          { key: 'total_cents', label: 'TOTAL', fmt: (v, r) => fmtMoney(v as number, (r as CloseResult).currency) },
          { key: 'reason', label: 'NOTE', fmt: (v, r) => (v as string) ?? ((r as CloseResult).date_shifted_from ? `dated later than ${(r as CloseResult).date_shifted_from}` : '') },
          { key: 'period', label: 'PERIOD', wide: true, fmt: (v) => fmtDate(v as number) },
        ] as ColDef<CloseResult>[], { emptyHint: 'No subscriptions to close.' })
        for (const r of rows) if (r.message) console.log(`  ${r.subscription_short_id}: ${r.message}`)
        for (const r of rows) if (r.fee_date_shifted_from) console.log(`  ${r.subscription_short_id}: the next period's fee is dated later than ${r.fee_date_shifted_from}`)
        summary(`${rep.closed.length} closed, ${rep.skipped.length} skipped${rep.locked ? '' : `  ${clr.dim}(no lock)${clr.reset}`}`)
      }, 'subscription_short_id')
    })
}

export function buildBillingCommand(deps: BillingCliDeps): Command {
  const { http } = deps
  const cli = deps.cliName ?? 'cli'
  const billing = new Command('billing').alias('bill').description('Usage-based billing — metrics, plans, subscriptions, usage, close')
  billing.addCommand(metricsCommand(http, cli))
  billing.addCommand(plansCommand(http, cli))
  billing.addCommand(subscriptionsCommand(http, cli))
  billing.addCommand(usageCommand(http, cli))
  billing.addCommand(refundsCommand(http))
  billing.addCommand(closeCommand(http))
  return billing
}
