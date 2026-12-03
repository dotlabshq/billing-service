/// <reference types="vitest/globals" />
import { beforeAll, afterEach, afterAll, describe, it, expect } from 'vitest'
import { Command } from 'commander'
import { buildBillingCommand } from '../cli.js'
import { createApiClient } from '@baseworks/cli/client'
import { runCommand, createMocks, server } from '@baseworks/cli/testing'

const TEST_BASE = 'http://billing.test'
const mocks = createMocks(TEST_BASE)
function run(args: string[]) {
  const http = createApiClient(() => 'tok', () => TEST_BASE)
  const program = new Command('dtab').exitOverride().enablePositionalOptions()
  program.addCommand(buildBillingCommand({ http, cliName: 'dtab' }))
  return runCommand(program, args)
}

beforeAll(() => server.listen({ onUnhandledRequest: 'warn' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const METRIC = { id: '019f-m', short_id: 'mtr1', code: 'api_calls', name: 'API Calls', aggregation: 'sum', unit: 'requests' }
const PLAN = { id: '019f-p', short_id: 'pln1', code: 'pro', name: 'Pro', currency: 'USD', interval: 'monthly', base_amount_cents: 2900, charges: [{ metric_code: 'api_calls', unit_amount_cents: 2 }] }

describe('dtab billing metrics', () => {
  it('lists', async () => {
    mocks.mockGet('/metrics', { metrics: [METRIC] })
    const r = await run(['billing', 'metrics'])
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('mtr1'); expect(r.stdout).toContain('api_calls'); expect(r.stdout).toContain('sum')
  })
  it('create sends code/name/aggregation', async () => {
    const cap = mocks.mockPostCapture('/metrics', { metric: METRIC })
    const r = await run(['billing', 'metrics', 'create', '--code', 'api_calls', '--name', 'API Calls', '--agg', 'sum', '--unit', 'requests'])
    expect(r.exitCode).toBe(0)
    const b = cap.body as Record<string, unknown>
    expect(b.code).toBe('api_calls'); expect(b.aggregation).toBe('sum'); expect(b.unit).toBe('requests')
  })
})

describe('dtab billing plans: a price per N units', () => {
  it('create parses --charge "metric:price/per_units" as an exact unit_price', async () => {
    const cap = mocks.mockPostCapture('/plans', { plan: PLAN })
    const r = await run(['billing', 'plans', 'create', '--code', 'pro', '--name', 'Pro', '--currency', 'USD', '--charge', 'ru_minutes:1.00/21900', '--charge', 'api_calls:0.02'])
    expect(r.exitCode).toBe(0)
    expect((cap.body as Record<string, unknown>).charges).toEqual([
      { metric_code: 'ru_minutes', unit_price: { amount_cents: 100, per_units: 21900 } },
      { metric_code: 'api_calls', unit_amount_cents: 2 },
    ])
  })
  it('refuses a per_units that is not a positive integer', async () => {
    const r = await run(['billing', 'plans', 'create', '--code', 'p', '--name', 'P', '--currency', 'USD', '--charge', 'ru:1.00/0'])
    expect(r.exitCode).not.toBe(0)
  })
  it('get shows a price per N units as such', async () => {
    mocks.mockGet('/plans/pro', { plan: { ...PLAN, charges: [{ metric_code: 'ru_minutes', unit_amount_cents: 0, unit_price: { amount_cents: 100, per_units: 21900 } }] } })
    const r = await run(['billing', 'plans', 'get', 'pro'])
    expect(r.stdout).toContain('1.00 USD / 21900')
  })
})

describe('dtab billing plans', () => {
  it('lists with BASE money + charge count', async () => {
    mocks.mockGet('/plans', { plans: [PLAN] })
    const r = await run(['billing', 'plans'])
    expect(r.stdout).toContain('pln1'); expect(r.stdout).toContain('29.00 USD'); expect(r.stdout).toContain('1')
  })
  it('create parses --base → cents and --charge "metric:price" → cents', async () => {
    const cap = mocks.mockPostCapture('/plans', { plan: PLAN })
    const r = await run(['billing', 'plans', 'create', '--code', 'pro', '--name', 'Pro', '--currency', 'USD', '--base', '29.00', '--charge', 'api_calls:0.02'])
    expect(r.exitCode).toBe(0)
    const b = cap.body as Record<string, unknown>
    expect(b.base_amount_cents).toBe(2900)
    expect(b.charges).toEqual([{ metric_code: 'api_calls', unit_amount_cents: 2 }])
  })
  it('get shows charges table', async () => {
    mocks.mockGet('/plans/pro', { plan: PLAN })
    const r = await run(['billing', 'plans', 'get', 'pro'])
    expect(r.stdout).toContain('api_calls'); expect(r.stdout).toContain('0.02 USD')
  })
  it('rejects sub-cent --base', async () => {
    const r = await run(['billing', 'plans', 'create', '--code', 'x', '--name', 'X', '--currency', 'USD', '--base', '1.999'])
    expect(r.exitCode).not.toBe(0); expect(r.stderr).toContain('sub-cent')
  })
})

describe('dtab billing usage', () => {
  const USAGE = { id: 'u-1', subscription_id: 'sub-1', metric_code: 'api_calls', quantity: 10, period: 1784000000000, transaction_id: 'txn-1', created_at: 1784000001000 }
  it('record sends numeric quantity + txn idempotency key', async () => {
    const cap = mocks.mockPostCapture('/usage', { usage: USAGE })
    const r = await run(['billing', 'usage', 'record', '--subscription', 'sub-1', '--metric', 'api_calls', '--quantity', '10', '--txn', 'txn-1'])
    expect(r.exitCode).toBe(0)
    const b = cap.body as Record<string, unknown>
    expect(b.subscription_id).toBe('sub-1'); expect(b.metric_code).toBe('api_calls')
    expect(b.quantity).toBe(10); expect(b.transaction_id).toBe('txn-1')
  })
  it('rejects a negative --quantity', async () => {
    const r = await run(['billing', 'usage', 'record', '--subscription', 'sub-1', '--metric', 'api_calls', '--quantity', '-3', '--txn', 'txn-2'])
    expect(r.exitCode).not.toBe(0); expect(r.stderr).toContain('non-negative')
  })
  it('ls lists usage for a subscription', async () => {
    mocks.mockGet('/usage', { usage: [USAGE] })
    const r = await run(['billing', 'usage', 'ls', '--subscription', 'sub-1'])
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('txn-1'); expect(r.stdout).toContain('api_calls')
  })
  it('rate shows base, rated line + total', async () => {
    mocks.mockGet('/subscriptions/sub-1/rating', { rating: {
      subscription_id: 'sub-1', plan_code: 'pro', currency: 'USD', period: 1784000000000,
      period_start: 1784000000000, period_end: 1786678400000, base_amount_cents: 2900,
      lines: [{ metric_code: 'api_calls', aggregation: 'sum', quantity: 10, unit_amount_cents: 2, amount_cents: 20 }],
      total_cents: 2920,
    } })
    const r = await run(['billing', 'usage', 'rate', '--subscription', 'sub-1'])
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('29.00 USD')        // base
    expect(r.stdout).toContain('api_calls')        // rated line
    expect(r.stdout).toContain('29.20 USD')        // total
  })
})

describe('dtab billing close', () => {
  it('--force posts force + shows closed invoice + total', async () => {
    const cap = mocks.mockPostCapture('/close', { report: {
      locked: true,
      closed: [{ subscription_short_id: 'kg33px', period: 1784000000000, invoiceId: 'inv-1', invoice_number: 7, total_cents: 3700, currency: 'USD', status: 'closed' }],
      skipped: [],
    } })
    const r = await run(['billing', 'close', '--force'])
    expect(r.exitCode).toBe(0)
    expect((cap.body as Record<string, unknown>).force).toBe(true)
    expect(r.stdout).toContain('kg33px'); expect(r.stdout).toContain('#7'); expect(r.stdout).toContain('37.00 USD')
    expect(r.stdout).toContain('1 closed, 0 skipped')
  })
  it('--subscription + --due-in sends subscription_id and a future due_date', async () => {
    const cap = mocks.mockPostCapture('/close', { report: { locked: true, closed: [], skipped: [] } })
    const r = await run(['billing', 'close', '--subscription', 'kg33px', '--due-in', '14'])
    expect(r.exitCode).toBe(0)
    const b = cap.body as Record<string, unknown>
    expect(b.subscription_id).toBe('kg33px')
    expect(b.due_date).toBe(new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10)); expect(b.due_at).toBeUndefined()
  })
  describe('subscriptions with a payment provider', () => {
    it('create passes --collection and points at checkout when the subscription waits for payment', async () => {
      const cap = mocks.mockPostCapture('/subscriptions', { subscription: { id: 'sub-9', short_id: 's9', customer_id: 'c1', customer_name: 'Acme', plan_code: 'pro', status: 'incomplete', currency: 'USD', current_period_start: 0, current_period_end: 0 } })
      const r = await run(['billing', 'subscriptions', 'create', '--customer', 'c1', '--plan', 'pro', '--collection', 'provider'])
      expect(r.exitCode).toBe(0)
      expect(cap.body).toEqual({ customer_id: 'c1', plan_id: 'pro', collection: 'provider' })
      expect(r.stdout).toContain('stripe checkout --subscription s9')
    })
    it('refuses a collection that is neither', async () => {
      const r = await run(['billing', 'subscriptions', 'create', '--customer', 'c1', '--plan', 'pro', '--collection', 'cash'])
      expect(r.exitCode).not.toBe(0)
    })
    it('ls --customer lists one customer by their external id', async () => {
      mocks.mockGet('/subscriptions', { subscriptions: [] })
      const r = await run(['billing', 'subscriptions', 'ls', '--customer', 'acme-in-our-app'])
      expect(r.exitCode).toBe(0)
    })
    it('plan moves a subscription', async () => {
      const cap = mocks.mockPostCapture('/subscriptions/s1/plan', { subscription: { id: 'sub-1', short_id: 's1', plan_code: 'team' } }, 200)
      const r = await run(['billing', 'subscriptions', 'plan', 's1', 'team'])
      expect(r.exitCode).toBe(0)
      expect(cap.body).toEqual({ plan_id: 'team' })
    })
  })
})

describe('dtab billing subscriptions: invoices', () => {
  const ROW = { period_start: 1_800_000_000_000, period_end: 1_802_678_400_000, invoice_id: 'inv_9', total_cents: 4200, currency: 'EUR', kind: 'attached' }
  it('lists them', async () => {
    mocks.mockGet('/subscriptions/s1/invoices', { invoices: [ROW] })
    const r = await run(['billing', 'subscriptions', 'invoices', 's1'])
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('inv_9'); expect(r.stdout).toContain('attached'); expect(r.stdout).toContain('42.00 EUR')
  })
  it('attach sends one pair as the date it names', async () => {
    const cap = mocks.mockPostCapture('/subscriptions/s1/invoices', { invoice: ROW })
    const r = await run(['billing', 'subscriptions', 'attach', 's1', '2026-11-01=inv_9'])
    expect(r.exitCode).toBe(0)
    expect(cap.body).toEqual({ invoice_id: 'inv_9', period_start: '2026-11-01' })
  })
  it('refuses a pair it cannot read before sending anything', async () => {
    const r = await run(['billing', 'subscriptions', 'attach', 's1', 'inv_9'])
    expect(r.exitCode).not.toBe(0)
  })
})

describe('dtab billing 1.5.0', () => {
  const USAGE_1 = { id: 'u', subscription_id: 's', metric_code: 'calls', quantity: 1, period: 0, transaction_id: 't', occurred_at: 1784000000000, created_at: 1784000000000 }
  it('usage record --occurred-at sends occurred_at: digits as a number, an instant as it is', async () => {
    for (const [given, sent] of [['1784000000000', 1784000000000], ['2027-01-31T23:00:00Z', '2027-01-31T23:00:00Z']] as const) {
      const cap = mocks.mockPostCapture('/usage', { usage: USAGE_1 })
      const r = await run(['billing', 'usage', 'record', '--subscription', 's', '--metric', 'calls', '--quantity', '1', '--txn', 't', '--occurred-at', given])
      expect(r.exitCode).toBe(0)
      expect((cap.body as Record<string, unknown>).occurred_at).toBe(sent)
    }
  })
  it('close shows the display number and what a refusal said', async () => {
    mocks.mockPostCapture('/close', { report: {
      locked: true,
      closed: [{ subscription_short_id: 'aaa', period: 0, invoice_number: 7, display_number: 'BSF2027000000007', total_cents: 1, currency: 'USD', status: 'closed' }],
      skipped: [{ subscription_short_id: 'bbb', period: 0, invoice_number: null, display_number: null, total_cents: 0, currency: 'USD', status: 'skipped', reason: 'date_before_series', message: 'series is at 2027-03-01' }],
    } })
    const r = await run(['billing', 'close'])
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('BSF2027000000007'); expect(r.stdout).toContain('bbb: series is at 2027-03-01')
  })
})
