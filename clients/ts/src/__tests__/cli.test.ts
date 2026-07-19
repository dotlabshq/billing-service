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

const METRIC = { id: '019f-m', shortId: 'mtr1', code: 'api_calls', name: 'API Calls', aggregation: 'sum', unit: 'requests' }
const PLAN = { id: '019f-p', shortId: 'pln1', code: 'pro', name: 'Pro', currency: 'USD', interval: 'monthly', baseAmountCents: 2900, charges: [{ metricCode: 'api_calls', unitAmountCents: 2 }] }

describe('dtab billing metrics', () => {
  it('lists', async () => {
    mocks.mockGet('/v1/metrics', { metrics: [METRIC] })
    const r = await run(['billing', 'metrics'])
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('mtr1'); expect(r.stdout).toContain('api_calls'); expect(r.stdout).toContain('sum')
  })
  it('create sends code/name/aggregation', async () => {
    const cap = mocks.mockPostCapture('/v1/metrics', { metric: METRIC })
    const r = await run(['billing', 'metrics', 'create', '--code', 'api_calls', '--name', 'API Calls', '--agg', 'sum', '--unit', 'requests'])
    expect(r.exitCode).toBe(0)
    const b = cap.body as Record<string, unknown>
    expect(b.code).toBe('api_calls'); expect(b.aggregation).toBe('sum'); expect(b.unit).toBe('requests')
  })
})

describe('dtab billing plans', () => {
  it('lists with BASE money + charge count', async () => {
    mocks.mockGet('/v1/plans', { plans: [PLAN] })
    const r = await run(['billing', 'plans'])
    expect(r.stdout).toContain('pln1'); expect(r.stdout).toContain('29.00 USD'); expect(r.stdout).toContain('1')
  })
  it('create parses --base → cents and --charge "metric:price" → cents', async () => {
    const cap = mocks.mockPostCapture('/v1/plans', { plan: PLAN })
    const r = await run(['billing', 'plans', 'create', '--code', 'pro', '--name', 'Pro', '--currency', 'USD', '--base', '29.00', '--charge', 'api_calls:0.02'])
    expect(r.exitCode).toBe(0)
    const b = cap.body as Record<string, unknown>
    expect(b.baseAmountCents).toBe(2900)
    expect(b.charges).toEqual([{ metricCode: 'api_calls', unitAmountCents: 2 }])
  })
  it('get shows charges table', async () => {
    mocks.mockGet('/v1/plans/pro', { plan: PLAN })
    const r = await run(['billing', 'plans', 'get', 'pro'])
    expect(r.stdout).toContain('api_calls'); expect(r.stdout).toContain('0.02 USD')
  })
  it('rejects sub-cent --base', async () => {
    const r = await run(['billing', 'plans', 'create', '--code', 'x', '--name', 'X', '--currency', 'USD', '--base', '1.999'])
    expect(r.exitCode).not.toBe(0); expect(r.stderr).toContain('sub-cent')
  })
})

describe('dtab billing usage', () => {
  const USAGE = { id: 'u-1', subscriptionId: 'sub-1', metricCode: 'api_calls', quantity: 10, period: 1784000000000, transactionId: 'txn-1', createdAt: 1784000001000 }
  it('record sends numeric quantity + txn idempotency key', async () => {
    const cap = mocks.mockPostCapture('/v1/usage', { usage: USAGE })
    const r = await run(['billing', 'usage', 'record', '--subscription', 'sub-1', '--metric', 'api_calls', '--quantity', '10', '--txn', 'txn-1'])
    expect(r.exitCode).toBe(0)
    const b = cap.body as Record<string, unknown>
    expect(b.subscriptionId).toBe('sub-1'); expect(b.metricCode).toBe('api_calls')
    expect(b.quantity).toBe(10); expect(b.transactionId).toBe('txn-1')
  })
  it('rejects a negative --quantity', async () => {
    const r = await run(['billing', 'usage', 'record', '--subscription', 'sub-1', '--metric', 'api_calls', '--quantity', '-3', '--txn', 'txn-2'])
    expect(r.exitCode).not.toBe(0); expect(r.stderr).toContain('non-negative')
  })
  it('ls lists usage for a subscription', async () => {
    mocks.mockGet('/v1/usage', { usage: [USAGE] })
    const r = await run(['billing', 'usage', 'ls', '--subscription', 'sub-1'])
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('txn-1'); expect(r.stdout).toContain('api_calls')
  })
  it('rate shows base, rated line + total', async () => {
    mocks.mockGet('/v1/subscriptions/sub-1/rating', { rating: {
      subscriptionId: 'sub-1', planCode: 'pro', currency: 'USD', period: 1784000000000,
      periodStart: 1784000000000, periodEnd: 1786678400000, baseAmountCents: 2900,
      lines: [{ metricCode: 'api_calls', aggregation: 'sum', quantity: 10, unitAmountCents: 2, amountCents: 20 }],
      totalCents: 2920,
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
    const cap = mocks.mockPostCapture('/v1/close', { report: {
      locked: true,
      closed: [{ subscriptionShortId: 'kg33px', period: 1784000000000, invoiceId: 'inv-1', invoiceNumber: 7, totalCents: 3700, currency: 'USD', status: 'closed' }],
      skipped: [],
    } })
    const r = await run(['billing', 'close', '--force'])
    expect(r.exitCode).toBe(0)
    expect((cap.body as Record<string, unknown>).force).toBe(true)
    expect(r.stdout).toContain('kg33px'); expect(r.stdout).toContain('#7'); expect(r.stdout).toContain('37.00 USD')
    expect(r.stdout).toContain('1 closed, 0 skipped')
  })
  it('--subscription + --due-in sends subscriptionId and a future dueAt', async () => {
    const cap = mocks.mockPostCapture('/v1/close', { report: { locked: true, closed: [], skipped: [] } })
    const r = await run(['billing', 'close', '--subscription', 'kg33px', '--due-in', '14'])
    expect(r.exitCode).toBe(0)
    const b = cap.body as Record<string, unknown>
    expect(b.subscriptionId).toBe('kg33px')
    expect(typeof b.dueAt).toBe('number'); expect(b.dueAt as number).toBeGreaterThan(Date.now())
  })
})
