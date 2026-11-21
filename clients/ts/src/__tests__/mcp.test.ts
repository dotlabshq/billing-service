/** The billing tools: names, access, permissions, inputs, what they call, what a model is told. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { composeTools, runStdio } from '@baseworks/mcp'
import { BillingError } from '../client.js'
import { billingTools } from '../mcp.js'

const calls: Array<[string, ...unknown[]]> = []
const rec = (name: string, result: unknown) => async (...a: unknown[]) => { calls.push([name, ...a]); return result }
const fake = {
  listMetrics: rec('listMetrics', [{ id: 'm1' }]),
  listPlans: rec('listPlans', [{ id: 'p1' }]),
  archiveMetric: async (ref: string) => { calls.push(['archiveMetric', ref]); if (ref === 'used') throw new BillingError(409, 'metric_in_use', 'Plans still charge for it'); return null },
  archivePlan: async (ref: string) => { calls.push(['archivePlan', ref]); return null },
  getPlan: async (ref: string) => { calls.push(['getPlan', ref]); if (ref === 'gone') throw new BillingError(404, 'not_found', 'Plan not found'); return { id: 'p2', code: ref } },
  listSubscriptions: rec('listSubscriptions', [{ id: 's1' }]),
  getSubscription: async (ref: string) => { calls.push(['getSubscription', ref]); return { id: ref } },
  listUsage: rec('listUsage', [{ id: 'u1' }]),
  rateSubscription: rec('rateSubscription', { total_cents: 5200 }),
  createSubscription: async (a: unknown) => { calls.push(['createSubscription', a]); return { id: 'new', ...(a as object) } },
  changeSubscriptionPlan: async (ref: string, plan: string) => { calls.push(['changeSubscriptionPlan', ref, plan]); return { id: ref, plan_id: plan } },
  cancelSubscription: async (ref: string, reason?: string) => { calls.push(['cancelSubscription', ref, reason]); return { id: ref, status: 'canceled' } },
  recordUsage: async (a: unknown) => { calls.push(['recordUsage', a]); return { id: 'u9', ...(a as object) } },
  createMetric: async (a: unknown) => { calls.push(['createMetric', a]); return { id: 'm9', ...(a as object) } },
  createPlan: async (a: unknown) => { calls.push(['createPlan', a]); return { id: 'p9', ...(a as object) } },
  updatePlan: async (ref: string, a: unknown) => { calls.push(['updatePlan', ref, a]); return { id: ref } },
  setPlanLimits: async (ref: string, l: unknown) => { calls.push(['setPlanLimits', ref, l]); return { id: ref, limits: l } },
  setSubscriptionLimits: async (ref: string, l: unknown) => { calls.push(['setSubscriptionLimits', ref, l]); return { id: ref, limits_override: l } },
  closePeriods: async (a: unknown) => { calls.push(['closePeriods', a]); return { locked: false, closed: [], skipped: [] } },
}

async function session(over: Partial<Parameters<typeof runStdio>[0]> = {}) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await runStdio({ tools: composeTools(billingTools()), token: 'x.y.z', transport: a, clients: () => ({ billing: fake }), ...over } as never)
  const client = new Client({ name: 'c', version: '1' })
  await client.connect(b)
  calls.length = 0
  return client
}
const out = (r: { content?: unknown }) => JSON.parse(((r.content as Array<{ text: string }>)[0]!).text)
const refused = async (c: Client, name: string, args: Record<string, unknown>) => {
  const r = await c.callTool({ name, arguments: args }).catch((e) => e)
  return r instanceof Error || (r as { isError?: boolean }).isError
}

describe('the tool set', () => {
  it('is billing_<verb>, composes with itself once, and says read or write with the permission the service registered', () => {
    const tools = billingTools()
    expect(tools.map((t) => [t.name, t.access, t.permission])).toEqual([
      ['billing_list_metrics', 'read', 'billing.read'], ['billing_list_plans', 'read', 'billing.read'], ['billing_get_plan', 'read', 'billing.read'],
      ['billing_list_subscriptions', 'read', 'billing.read'], ['billing_get_subscription', 'read', 'billing.read'], ['billing_list_usage', 'read', 'billing.read'],
      ['billing_rate_subscription', 'read', 'billing.read'],
      ['billing_create_subscription', 'write', 'billing.subscribe'], ['billing_change_plan', 'write', 'billing.subscribe'], ['billing_cancel_subscription', 'write', 'billing.subscribe'],
      ['billing_record_usage', 'write', 'billing.meter'],
      ['billing_create_metric', 'write', 'billing.configure'], ['billing_create_plan', 'write', 'billing.configure'], ['billing_update_plan', 'write', 'billing.configure'],
      ['billing_archive_metric', 'write', 'billing.configure'], ['billing_archive_plan', 'write', 'billing.configure'],
      ['billing_set_plan_limits', 'write', 'billing.configure'], ['billing_set_subscription_limits', 'write', 'billing.configure'],
      ['billing_close_periods', 'write', 'billing.close'],
    ])
    expect(composeTools(tools)).toHaveLength(19)
    expect(() => composeTools(tools, billingTools())).toThrow(/duplicate/)
  })
  it('permission names are the ones billing-service registers, with the access it registers for them', async () => {
    const { BILLING_ACTIONS } = await import('../../../../src/lib/org.js')
    for (const t of billingTools()) {
      expect(Object.keys(BILLING_ACTIONS)).toContain(t.permission)
      expect(BILLING_ACTIONS[t.permission as keyof typeof BILLING_ACTIONS].access, t.name).toBe(t.access)
    }
  })
  it('descriptions are written for a model: what it returns, what it writes, what needs a confirmation', () => {
    const d = Object.fromEntries(billingTools().map((t) => [t.name, t.description]))
    expect(d['billing_list_plans']).toMatch(/base_amount_cents/)
    expect(d['billing_create_subscription']).toMatch(/WRITES/)
    expect(d['billing_create_subscription']).toMatch(/already_subscribed/)
    expect(d['billing_record_usage']).toMatch(/idempotency/)
    expect(d['billing_cancel_subscription']).toMatch(/cannot be undone/)
    expect(d['billing_cancel_subscription']).toMatch(/confirm/i)
    expect(d['billing_close_periods']).toMatch(/confirm/i)
    expect(d['billing_close_periods']).toMatch(/safe to run twice/)
    expect(d['billing_create_plan']).toMatch(/integer cents/)
    expect(d['billing_list_plans']).toMatch(/limits/)
    expect(d['billing_list_subscriptions']).toMatch(/limits_override/)
    expect(d['billing_get_subscription']).toMatch(/limits_override/)
    expect(d['billing_archive_metric']).toMatch(/metric_in_use/)
    expect(d['billing_archive_metric']).toMatch(/history/)
    expect(d['billing_archive_plan']).toMatch(/still rated/)
    expect(d['billing_archive_plan']).toMatch(/cannot be undone/)
    expect(d['billing_create_plan']).toMatch(/unit_price/)
    expect(d['billing_create_plan']).toMatch(/21 900/)
    expect(d['billing_update_plan']).toMatch(/unit_price/)
    expect(d['billing_set_plan_limits']).toMatch(/REPLACES/)
    expect(d['billing_set_plan_limits']).toMatch(/enforces nothing/)
    expect(d['billing_set_subscription_limits']).toMatch(/wins over/)
    for (const t of billingTools()) expect(t.description.length, t.name).toBeGreaterThan(100)
  })
})

describe('through a real MCP client', () => {
  it('lists the nineteen tools; reads are hinted read-only, writes are not', async () => {
    const t = (await (await session()).listTools()).tools
    expect(t).toHaveLength(19)
    expect(t.find((x) => x.name === 'billing_get_plan')!.annotations).toMatchObject({ readOnlyHint: true })
    for (const n of ['billing_create_subscription', 'billing_record_usage', 'billing_close_periods']) expect(t.find((x) => x.name === n)!.annotations, n).toMatchObject({ readOnlyHint: false })
    expect((t.find((x) => x.name === 'billing_create_subscription')!.inputSchema as { required?: string[] }).required).toEqual(['customer_id', 'plan_id'])
  })

  it('reads reach the client with what the model gave', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'billing_list_metrics', arguments: {} }))).toEqual({ metrics: [{ id: 'm1' }] })
    expect(out(await c.callTool({ name: 'billing_list_plans', arguments: {} }))).toEqual({ plans: [{ id: 'p1' }] })
    await c.callTool({ name: 'billing_list_subscriptions', arguments: { status: 'active', customer: 'acme' } })
    await c.callTool({ name: 'billing_list_usage', arguments: { subscription_id: 's1', period: 5 } })
    await c.callTool({ name: 'billing_rate_subscription', arguments: { ref: 's1' } })
    await c.callTool({ name: 'billing_rate_subscription', arguments: { ref: 's1', period: 9 } })
    expect(calls).toEqual([
      ['listMetrics', {}], ['listPlans', {}],
      ['listSubscriptions', { status: 'active', customer: 'acme' }],
      ['listUsage', { subscription_id: 's1', period: 5 }],
      ['rateSubscription', 's1', {}], ['rateSubscription', 's1', { period: 9 }],
    ])
    expect(await refused(c, 'billing_list_subscriptions', { status: 'open' })).toBeTruthy()
  })

  it('get: a miss is a tool error carrying the service\'s code', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'billing_get_plan', arguments: { ref: 'pro' } }))).toEqual({ plan: { id: 'p2', code: 'pro' } })
    const r = await c.callTool({ name: 'billing_get_plan', arguments: { ref: 'gone' } })
    expect(r.isError).toBe(true)
    expect(out(r)).toEqual({ error: 'not_found', status: 404, message: 'Plan not found' })
  })

  it('subscription writes: snake_case reaches the client; what the API would refuse is refused here', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'billing_create_subscription', arguments: { customer_id: 'cus_1', plan_id: 'pro', collection: 'provider' } })).subscription).toMatchObject({ id: 'new', customer_id: 'cus_1' })
    await c.callTool({ name: 'billing_change_plan', arguments: { ref: 's1', plan_id: 'team' } })
    await c.callTool({ name: 'billing_cancel_subscription', arguments: { ref: 's1', reason: 'asked' } })
    expect(calls).toEqual([
      ['createSubscription', { customer_id: 'cus_1', plan_id: 'pro', collection: 'provider' }],
      ['changeSubscriptionPlan', 's1', 'team'], ['cancelSubscription', 's1', 'asked'],
    ])
    calls.length = 0
    for (const [name, bad] of [['billing_create_subscription', {}], ['billing_create_subscription', { customer_id: '', plan_id: 'p' }], ['billing_create_subscription', { customer_id: 'c', plan_id: 'p', collection: 'barter' }], ['billing_change_plan', { ref: 's1' }]] as const) {
      expect(await refused(c, name, bad), `${name} ${JSON.stringify(bad)}`).toBeTruthy()
    }
    expect(calls).toEqual([])
  })

  it('create_subscription: the service\'s refusal comes through with its code', async () => {
    const c = await session({ clients: () => ({ billing: { ...fake, createSubscription: async () => { throw new BillingError(409, 'already_subscribed', 'This customer already has a live subscription') } } }) } as never)
    const r = await c.callTool({ name: 'billing_create_subscription', arguments: { customer_id: 'c', plan_id: 'p' } })
    expect(r.isError).toBe(true)
    expect(out(r)).toMatchObject({ error: 'already_subscribed', status: 409 })
  })

  it('record_usage: the idempotency key is required, the quantity is not negative', async () => {
    const c = await session()
    const ok = { subscription_id: 's1', metric_code: 'api_calls', quantity: 2.5, transaction_id: 'tx-1' }
    await c.callTool({ name: 'billing_record_usage', arguments: ok })
    expect(calls).toEqual([['recordUsage', ok]])
    calls.length = 0
    for (const bad of [{ ...ok, quantity: -1 }, { ...ok, transaction_id: '' }, { subscription_id: 's1', metric_code: 'x', quantity: 1 }]) {
      expect(await refused(c, 'billing_record_usage', bad), JSON.stringify(bad)).toBeTruthy()
    }
    expect(calls).toEqual([])
  })

  it('price list: metric, plan, plan edit; charges in snake_case; an empty edit is refused before the API', async () => {
    const c = await session()
    await c.callTool({ name: 'billing_create_metric', arguments: { code: 'api_calls', name: 'API calls', aggregation: 'sum', unit: 'call' } })
    const plan = { code: 'pro', name: 'Pro', currency: 'EUR', base_amount_cents: 2900, charges: [{ metric_code: 'api_calls', unit_amount_cents: 2 }] }
    await c.callTool({ name: 'billing_create_plan', arguments: plan })
    await c.callTool({ name: 'billing_update_plan', arguments: { ref: 'pro', base_amount_cents: 3900 } })
    expect(calls).toEqual([
      ['createMetric', { code: 'api_calls', name: 'API calls', aggregation: 'sum', unit: 'call' }],
      ['createPlan', plan], ['updatePlan', 'pro', { base_amount_cents: 3900 }],
    ])
    calls.length = 0
    const none = await c.callTool({ name: 'billing_update_plan', arguments: { ref: 'pro' } })
    expect(none.isError).toBe(true)
    expect(out(none).error).toBe('nothing_to_update')
    for (const [name, bad] of [['billing_create_metric', { code: 'x', name: 'X', aggregation: 'avg' }], ['billing_create_plan', { ...plan, currency: 'EURO' }], ['billing_create_plan', { ...plan, base_amount_cents: 1.5 }], ['billing_create_plan', { ...plan, charges: [{ metric_code: 'a', unit_amount_cents: -1 }] }]] as const) {
      expect(await refused(c, name, bad), `${name} ${JSON.stringify(bad)}`).toBeTruthy()
    }
    expect(calls).toEqual([])
  })

  it('limits: plan and customer, replaced whole, null clears an override; bad shapes are refused before the API', async () => {
    const c = await session()
    await c.callTool({ name: 'billing_set_plan_limits', arguments: { ref: 'pro', limits: { projects: 3, seats: null } } })
    await c.callTool({ name: 'billing_set_subscription_limits', arguments: { ref: 's1', limits_override: { seats: 10 } } })
    await c.callTool({ name: 'billing_set_subscription_limits', arguments: { ref: 's1', limits_override: null } })
    expect(calls).toEqual([['setPlanLimits', 'pro', { projects: 3, seats: null }], ['setSubscriptionLimits', 's1', { seats: 10 }], ['setSubscriptionLimits', 's1', null]])
    calls.length = 0
    const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, 1]))
    for (const [name, bad] of [
      ['billing_set_plan_limits', { ref: 'pro', limits: { Projects: 1 } }], ['billing_set_plan_limits', { ref: 'pro', limits: { a: -1 } }], ['billing_set_plan_limits', { ref: 'pro', limits: { a: 1.5 } }],
      ['billing_set_plan_limits', { ref: 'pro', limits: many }], ['billing_set_plan_limits', { ref: 'pro' }], ['billing_set_subscription_limits', { ref: 's1', limits_override: { 'a b': 1 } }],
      ['billing_set_subscription_limits', { ref: 's1' }],
    ] as const) expect(await refused(c, name, bad), `${name} ${JSON.stringify(bad).slice(0, 50)}`).toBeTruthy()
    expect(calls).toEqual([])
  })

  it('archive: a metric and a plan; the service\'s refusal comes through with its code', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'billing_archive_plan', arguments: { ref: 'pro' } }))).toEqual({ archived: true, ref: 'pro' })
    expect(out(await c.callTool({ name: 'billing_archive_metric', arguments: { ref: 'cpu' } }))).toEqual({ archived: true, ref: 'cpu' })
    expect(calls).toEqual([['archivePlan', 'pro'], ['archiveMetric', 'cpu']])
    const r = await c.callTool({ name: 'billing_archive_metric', arguments: { ref: 'used' } })
    expect(r.isError).toBe(true)
    expect(out(r)).toMatchObject({ error: 'metric_in_use', status: 409 })
    calls.length = 0
    expect(await refused(c, 'billing_archive_plan', {})).toBeTruthy(); expect(await refused(c, 'billing_archive_metric', { ref: '' })).toBeTruthy()
    expect(calls).toEqual([])
  })

  it('lists can include what is archived', async () => {
    const c = await session()
    await c.callTool({ name: 'billing_list_metrics', arguments: {} }); await c.callTool({ name: 'billing_list_metrics', arguments: { include_archived: true } })
    await c.callTool({ name: 'billing_list_plans', arguments: {} }); await c.callTool({ name: 'billing_list_plans', arguments: { include_archived: true } })
    expect(calls).toEqual([['listMetrics', {}], ['listMetrics', { include_archived: true }], ['listPlans', {}], ['listPlans', { include_archived: true }]])
  })

  it('charges: whole cents or an exact price per N units, never both and never neither; refused before the API', async () => {
    const c = await session()
    const base = { code: 'p', name: 'P', currency: 'USD' }
    const ru = { metric_code: 'ru_minutes', unit_price: { amount_cents: 100, per_units: 21900 } }
    const whole = { metric_code: 'api_calls', unit_amount_cents: 2 }
    await c.callTool({ name: 'billing_create_plan', arguments: { ...base, charges: [ru, whole] } })
    await c.callTool({ name: 'billing_update_plan', arguments: { ref: 'p', charges: [ru] } })
    expect(calls).toEqual([['createPlan', { ...base, charges: [ru, whole] }], ['updatePlan', 'p', { charges: [ru] }]])
    calls.length = 0
    for (const bad of [
      { metric_code: 'x', unit_amount_cents: 1, unit_price: { amount_cents: 1, per_units: 2 } }, { metric_code: 'x' },
      { metric_code: 'x', unit_price: { amount_cents: 1, per_units: 0 } }, { metric_code: 'x', unit_price: { amount_cents: 1.5, per_units: 2 } }, { metric_code: 'x', unit_price: { amount_cents: 1 } },
    ]) {
      expect(await refused(c, 'billing_create_plan', { ...base, charges: [bad] }), JSON.stringify(bad)).toBeTruthy()
      expect(await refused(c, 'billing_update_plan', { ref: 'p', charges: [bad] }), JSON.stringify(bad)).toBeTruthy()
    }
    expect(calls).toEqual([])
  })

  it('close: one subscription or all, forced or not', async () => {
    const c = await session()
    await c.callTool({ name: 'billing_close_periods', arguments: {} })
    await c.callTool({ name: 'billing_close_periods', arguments: { subscription_id: 's1', force: true, due_at: 5 } })
    expect(calls).toEqual([['closePeriods', {}], ['closePeriods', { subscription_id: 's1', force: true, due_at: 5 }]])
  })

  it('a permission reader hides what the person may not do', async () => {
    const c = await session({ permissions: async () => ['billing.read', 'billing.meter'] })
    expect((await c.listTools()).tools.map((x) => x.name)).toEqual([
      'billing_list_metrics', 'billing_list_plans', 'billing_get_plan', 'billing_list_subscriptions', 'billing_get_subscription', 'billing_list_usage', 'billing_rate_subscription', 'billing_record_usage',
    ])
  })
})
