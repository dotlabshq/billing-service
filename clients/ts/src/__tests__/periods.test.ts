/** @baseworks/billing 1.4.0: the new create and plan fields through the client, the CLI and the MCP tools. */
/// <reference types="vitest/globals" />
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Command } from 'commander'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { composeTools, runStdio } from '@baseworks/mcp'
import { createApiClient } from '@baseworks/cli/client'
import { createMocks, runCommand, server } from '@baseworks/cli/testing'
import { buildBillingCommand } from '../cli.js'
import { createBillingClient } from '../client.js'
import { billingTools } from '../mcp.js'

const PLAN_FIELDS = {
  code: 'hobby', name: 'Hobby', currency: 'EUR', base_amount_cents: 500, included_usage_cents: 500, bill_base: 'advance' as const, product_id: 'prod_plan',
  charges: [{ metric_code: 'compute', unit_amount_cents: 1, product_id: 'prod_c' }, { metric_code: 'ipv4', unit_amount_cents: 300, draws_on_included: false }],
}
const SUB = { id: 's-1', short_id: 's1', customer_id: 'c1', customer_name: 'Acme', plan_code: 'hobby', status: 'active', currency: 'EUR', current_period_start: 0, current_period_end: 0, billing_anchor_day: 1 }
const REFUND = { id: 'r1', subscription_id: 's-1', customer_id: 'c1', period_start: 0, invoice_id: 'inv_1', amount_cents: 500, currency: 'EUR', reason: 'withdrawal', status: 'due', note: null, created_at: 0, settled_at: null }

describe('the client', () => {
  const seen: Array<[string, string, unknown]> = []
  let answer: Record<string, unknown> = {}
  const client = createBillingClient({
    base_url: 'http://b.test', token: 't',
    fetch: (async (url: string, init?: RequestInit) => {
      seen.push([init?.method ?? 'GET', new URL(String(url)).pathname, init?.body ? JSON.parse(String(init.body)) : undefined])
      return new Response(JSON.stringify(answer), { status: 200 })
    }) as unknown as typeof fetch,
  })

  it('changes a plan, with effective only when asked', async () => {
    seen.length = 0
    answer = { subscription: SUB }
    await client.changeSubscriptionPlan('s1', 'free')
    await client.changeSubscriptionPlan('s1', 'free', { effective: 'now' })
    expect(seen).toEqual([['POST', '/subscriptions/s1/plan', { plan_id: 'free' }], ['POST', '/subscriptions/s1/plan', { plan_id: 'free', effective: 'now' }]])
    seen.length = 0
  })

  it('releases as the provider, with the reason as the body', async () => {
    seen.length = 0
    answer = { subscription: { ...SUB, status: 'canceled', ended_reason: 'provider_mode_switched' } }
    const s = await client.releaseSubscription('s1', 'provider_mode_switched')
    expect(s).toMatchObject({ status: 'canceled', ended_reason: 'provider_mode_switched' })
    expect(seen).toEqual([['POST', '/subscriptions/s1/release', { reason: 'provider_mode_switched' }]])
    seen.length = 0
  })

  it('resumes, lists refunds with their filter and page, and settles with a note', async () => {
    seen.length = 0
    answer = { subscription: SUB }
    await client.resumeSubscription('s1')
    answer = { refunds: [REFUND], next_offset: null }
    expect(await client.listRefunds({ status: 'due', limit: 5, offset: 10 })).toEqual([REFUND])
    answer = { refund: { ...REFUND, status: 'settled' } }
    expect((await client.settleRefund('r1', 'wire 42')).status).toBe('settled')
    expect(seen).toEqual([['POST', '/subscriptions/s1/resume', {}], ['GET', '/refunds', undefined], ['POST', '/refunds/r1/settle', { note: 'wire 42' }]])
    seen.length = 0
  })

  it('sends the plan, anchor, start date and cancel fields as given; a warning comes back on the subscription', async () => {
    answer = { plan: { id: 'p', charges: [] } }
    await client.createPlan(PLAN_FIELDS)
    await client.updatePlan('p', { product_id: null, bill_base: 'arrears', included_usage_cents: 0 })
    answer = { subscription: SUB, warning: 'no first invoice' }
    const made = await client.createSubscription({ customer_id: 'c1', plan_id: 'hobby', billing_anchor_day: 1 })
    expect(made.warning).toBe('no first invoice')
    answer = { subscription: SUB }
    expect((await client.createSubscription({ customer_id: 'c1', plan_id: 'hobby', start_date: '2026-10-15' })).warning).toBeUndefined()
    await client.cancelSubscription('s1', 'bye', { at_period_end: true })
    await client.cancelSubscription('s1', 'bye')
    expect(seen).toEqual([
      ['POST', '/plans', PLAN_FIELDS],
      ['PATCH', '/plans/p', { product_id: null, bill_base: 'arrears', included_usage_cents: 0 }],
      ['POST', '/subscriptions', { customer_id: 'c1', plan_id: 'hobby', billing_anchor_day: 1 }],
      ['POST', '/subscriptions', { customer_id: 'c1', plan_id: 'hobby', start_date: '2026-10-15' }],
      ['POST', '/subscriptions/s1/cancel', { reason: 'bye', at_period_end: true }],
      ['POST', '/subscriptions/s1/cancel', { reason: 'bye' }],
    ])
  })
})

describe('the MCP tools', () => {
  const calls: Array<[string, ...unknown[]]> = []
  const fake = {
    createSubscription: async (a: unknown) => { calls.push(['createSubscription', a]); return { id: 'new', warning: 'no first invoice' } },
    cancelSubscription: async (...a: unknown[]) => { calls.push(['cancelSubscription', ...a]); return { id: 's1' } },
    createPlan: async (a: unknown) => { calls.push(['createPlan', a]); return { id: 'p9' } },
    updatePlan: async (...a: unknown[]) => { calls.push(['updatePlan', ...a]); return { id: 'p9' } },
    resumeSubscription: async (...a: unknown[]) => { calls.push(['resumeSubscription', ...a]); return { id: 's1' } },
    changeSubscriptionPlan: async (...a: unknown[]) => { calls.push(['changeSubscriptionPlan', ...a]); return { id: 's1' } },
    listRefundsPage: async (...a: unknown[]) => { calls.push(['listRefunds', ...a]); return { refunds: [REFUND], next_offset: null } },
    settleRefund: async (...a: unknown[]) => { calls.push(['settleRefund', ...a]); return { ...REFUND, status: 'settled' } },
  }
  async function session() {
    const [a, b] = InMemoryTransport.createLinkedPair()
    await runStdio({ tools: composeTools(billingTools()), token: 'x.y.z', transport: a, clients: () => ({ billing: fake }) } as never)
    const c = new Client({ name: 'c', version: '1' })
    await c.connect(b)
    calls.length = 0
    return c
  }
  const out = (r: { content?: unknown }) => JSON.parse(((r.content as Array<{ text: string }>)[0]!).text)
  const refused = async (c: Client, name: string, args: Record<string, unknown>) => {
    const r = await c.callTool({ name, arguments: args }).catch((e) => e)
    return r instanceof Error || !!(r as { isError?: boolean }).isError
  }

  it('create and cancel take the new fields; the warning is beside the subscription', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'billing_create_subscription', arguments: { customer_id: 'c1', plan_id: 'p', billing_anchor_day: 31 } })))
      .toEqual({ subscription: { id: 'new' }, warning: 'no first invoice' })
    await c.callTool({ name: 'billing_create_subscription', arguments: { customer_id: 'c1', plan_id: 'p', start_date: '2026-10-15' } })
    await c.callTool({ name: 'billing_cancel_subscription', arguments: { ref: 's1', reason: 'bye', at_period_end: true } })
    await c.callTool({ name: 'billing_cancel_subscription', arguments: { ref: 's1' } })
    expect(calls).toEqual([
      ['createSubscription', { customer_id: 'c1', plan_id: 'p', billing_anchor_day: 31 }],
      ['createSubscription', { customer_id: 'c1', plan_id: 'p', start_date: '2026-10-15' }],
      ['cancelSubscription', 's1', 'bye', { at_period_end: true }],
      ['cancelSubscription', 's1', undefined, {}],
    ])
  })

  it('resume, refunds and settle; their inputs are strict too', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'billing_resume_subscription', arguments: { ref: 's1' } }))).toEqual({ subscription: { id: 's1' } })
    expect(out(await c.callTool({ name: 'billing_list_refunds', arguments: { status: 'due' } }))).toEqual({ refunds: [REFUND], next: null })
    expect(out(await c.callTool({ name: 'billing_settle_refund', arguments: { id: 'r1', note: 'wire 42' } })).refund.status).toBe('settled')
    expect(calls).toEqual([['resumeSubscription', 's1'], ['listRefunds', { status: 'due', limit: 100 }], ['settleRefund', 'r1', 'wire 42']])
    calls.length = 0
    for (const [name, bad] of [
      ['billing_resume_subscription', { ref: 's1', force: true }], ['billing_list_refunds', { status: 'paid' }], ['billing_list_refunds', { offset: 1 }], ['billing_list_refunds', { limit: 501 }],
      ['billing_settle_refund', { id: 'r1' }], ['billing_settle_refund', { id: 'r1', note: '' }], ['billing_settle_refund', { id: 'r1', note: 'x', amount_cents: 1 }],
    ] as const) {
      expect(await refused(c, name, bad), `${name} ${JSON.stringify(bad)}`).toBe(true)
    }
    expect(calls).toEqual([])
  })

  it('change_plan passes effective only when given, and takes no other value', async () => {
    const c = await session()
    await c.callTool({ name: 'billing_change_plan', arguments: { ref: 's1', plan_id: 'free' } })
    await c.callTool({ name: 'billing_change_plan', arguments: { ref: 's1', plan_id: 'free', effective: 'now' } })
    expect(calls).toEqual([['changeSubscriptionPlan', 's1', 'free', {}], ['changeSubscriptionPlan', 's1', 'free', { effective: 'now' }]])
    calls.length = 0
    for (const bad of [{ effective: 'period_end' }, { effective: true }, { when: 'now' }]) expect(await refused(c, 'billing_change_plan', { ref: 's1', plan_id: 'p', ...bad }), JSON.stringify(bad)).toBe(true)
    expect(calls).toEqual([])
  })

  it('plans take included usage, bill_base and product ids, and an edit of only one of them is not "nothing"', async () => {
    const c = await session()
    await c.callTool({ name: 'billing_create_plan', arguments: PLAN_FIELDS })
    await c.callTool({ name: 'billing_update_plan', arguments: { ref: 'hobby', product_id: null } })
    await c.callTool({ name: 'billing_update_plan', arguments: { ref: 'hobby', included_usage_cents: 0 } })
    await c.callTool({ name: 'billing_update_plan', arguments: { ref: 'hobby', bill_base: 'advance' } })
    expect(calls).toEqual([
      ['createPlan', PLAN_FIELDS], ['updatePlan', 'hobby', { product_id: null }],
      ['updatePlan', 'hobby', { included_usage_cents: 0 }], ['updatePlan', 'hobby', { bill_base: 'advance' }],
    ])
  })

  it('inputs are strict: a misspelled or impossible value never reaches the API, nested ones too', async () => {
    const c = await session()
    const sub = { customer_id: 'c1', plan_id: 'p' }
    for (const [name, bad] of [
      ['billing_create_subscription', { ...sub, anchor_day: 1 }], ['billing_create_subscription', { ...sub, startDate: '2026-10-15' }],
      ['billing_create_subscription', { ...sub, billing_anchor_day: 32 }], ['billing_create_subscription', { ...sub, start_date: '15.10.2026' }],
      ['billing_cancel_subscription', { ref: 's1', atPeriodEnd: true }],
      ['billing_create_plan', { ...PLAN_FIELDS, bill_base: 'upfront' }], ['billing_create_plan', { ...PLAN_FIELDS, included_usage_cents: -1 }],
      ['billing_create_plan', { ...PLAN_FIELDS, included_usage: 500 }],
      ['billing_create_plan', { ...PLAN_FIELDS, charges: [{ metric_code: 'a', unit_amount_cents: 1, drawsOnIncluded: false }] }],
      ['billing_update_plan', { ref: 'p', product: 'x' }],
    ] as const) {
      expect(await refused(c, name, bad), `${name} ${JSON.stringify(bad)}`).toBe(true)
    }
    expect(calls).toEqual([])
  })
})

describe('the CLI', () => {
  const BASE = 'http://billing.periods.test'
  const mocks = createMocks(BASE)
  const run = (args: string[]) => {
    const program = new Command('dtab').exitOverride().enablePositionalOptions()
    program.addCommand(buildBillingCommand({ http: createApiClient(() => 'tok', () => BASE), cliName: 'dtab' }))
    return runCommand(program, args)
  }
  beforeAll(() => server.listen({ onUnhandledRequest: 'warn' }))
  afterEach(() => server.resetHandlers())
  afterAll(() => server.close())

  it('plans create sends included usage, bill base, products and flat charges', async () => {
    const cap = mocks.mockPostCapture('/plans', { plan: { ...PLAN_FIELDS, id: 'p', short_id: 'p1' } })
    const r = await run(['billing', 'plans', 'create', '--code', 'hobby', '--name', 'Hobby', '--currency', 'EUR', '--base', '5.00', '--included', '5.00', '--bill-base', 'advance', '--product', 'prod_plan',
      '--charge', 'compute:0.01', '--flat-charge', 'ipv4:3.00', '--charge-product', 'compute=prod_c'])
    expect(r.exitCode).toBe(0)
    expect(cap.body).toEqual(PLAN_FIELDS)
  })
  it('refuses a bill base that is neither, and a product for a charge that is not there', async () => {
    const create = ['billing', 'plans', 'create', '--code', 'hobby', '--name', 'H', '--currency', 'EUR']
    expect((await run([...create, '--bill-base', 'upfront'])).exitCode).not.toBe(0)
    expect((await run([...create, '--charge-product', 'compute=prod_c'])).exitCode).not.toBe(0)
  })
  it.each([
    [['--anchor-day', '1'], { billing_anchor_day: 1 }],
    [['--start-date', '2026-10-15'], { start_date: '2026-10-15' }],
  ])('subscriptions create %s', async (flags, sent) => {
    const cap = mocks.mockPostCapture('/subscriptions', { subscription: SUB, warning: 'The first fee was not invoiced' })
    const r = await run(['billing', 'subscriptions', 'create', '--customer', 'c1', '--plan', 'hobby', ...flags])
    expect(r.exitCode).toBe(0)
    expect(cap.body).toEqual({ customer_id: 'c1', plan_id: 'hobby', ...sent })
  })
  it('subscriptions plan says a downgrade waits; --now asks for it at once', async () => {
    const waiting = mocks.mockPostCapture('/subscriptions/s1/plan', { subscription: { ...SUB, pending_plan_code: 'free', pending_plan_at: 1_800_000_000_000 } }, 200)
    const r = await run(['billing', 'subscriptions', 'plan', 's1', 'free'])
    expect(r.exitCode).toBe(0)
    expect(waiting.body).toEqual({ plan_id: 'free' })
    expect(r.stdout).toContain('stays on hobby'); expect(r.stdout).toContain('free')
    const now = mocks.mockPostCapture('/subscriptions/s1/plan', { subscription: SUB }, 200)
    expect((await run(['billing', 'subscriptions', 'plan', 's1', 'free', '--now'])).exitCode).toBe(0)
    expect(now.body).toEqual({ plan_id: 'free', effective: 'now' })
  })
  it('resume, refunds ls and settle', async () => {
    const resumed = mocks.mockPostCapture('/subscriptions/s1/resume', { subscription: SUB }, 200)
    expect((await run(['billing', 'subscriptions', 'resume', 's1'])).exitCode).toBe(0)
    expect(resumed.body).toEqual({})
    mocks.mockGet('/refunds', { refunds: [REFUND] })
    const listed = await run(['billing', 'refunds', 'ls', '--status', 'due'])
    expect(listed.exitCode).toBe(0)
    expect(listed.stdout).toContain('inv_1'); expect(listed.stdout).toContain('5.00 EUR')
    expect((await run(['billing', 'refunds', 'ls', '--status', 'paid'])).exitCode).not.toBe(0)
    const settled = mocks.mockPostCapture('/refunds/r1/settle', { refund: REFUND }, 200)
    expect((await run(['billing', 'refunds', 'settle', 'r1', '--note', 'wire 42'])).exitCode).toBe(0)
    expect(settled.body).toEqual({ note: 'wire 42' })
  })
  it('cancel --at-period-end', async () => {
    const cap = mocks.mockPostCapture('/subscriptions/s1/cancel', { subscription: SUB }, 200)
    expect((await run(['billing', 'subscriptions', 'cancel', 's1', '--at-period-end', '--reason', 'bye'])).exitCode).toBe(0)
    expect(cap.body).toEqual({ reason: 'bye', at_period_end: true })
  })
})
