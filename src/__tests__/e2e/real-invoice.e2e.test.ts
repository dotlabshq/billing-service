/**
 * ADR 0010 D8 against the real invoice-service, in process, with the clock set: its `date_before_series` body, the draft
 * finalized again, and the year boundary under both kinds of series. org-service and customers-service are the fakes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { createApp as createInvoice, registerDefinitions as invoiceDefinitions } from '../../../../invoice-service/src/app.js'
import { INVOICE_ACTIONS } from '../../../../invoice-service/src/lib/org.js'
import { bootTestFoldBase, fakeOrgService, makeTestApp, makeToken, newOrgId, type TestFoldBase } from '../setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: () => void
let invoices: ReturnType<typeof createInvoice>

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  at('2026-12-01T12:00:00Z')
  orgId = newOrgId()
  const client = new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: 'unused' })
  await invoiceDefinitions(client)
  app = await makeTestApp(fb, orgId)
  const restoreFakes = fakeOrgService({ [orgId]: 'owner' }, {}, { cus_1: { id: 'cus_1', name: 'Acme' } })
  const fakes = globalThis.fetch
  process.env['INVOICE_PERMISSION_CACHE_SECONDS'] = '0'
  invoices = createInvoice(client, 'http://org.test', 'http://customers.test')
  // invoice-service is real; asked what the caller may do there, the fake org-service answers every one of its actions.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('http://invoice.test')) return invoices.fetch(new Request(input, init))
    const res = await fakes(input, init)
    if (!url.includes('/authz/permissions') || (JSON.parse(String(init?.body)) as { app: string }).app !== 'invoice') return res
    return new Response(JSON.stringify({ ...((await res.json()) as object), permissions: Object.keys(INVOICE_ACTIONS) }), { headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  restore = restoreFakes
})
afterEach(() => { restore(); vi.useRealTimers() })

function at(iso: string) { vi.setSystemTime(new Date(iso)) }
const json = async (res: Response) => (await res.json()) as Record<string, any>
async function inv(method: string, path: string, body?: unknown) {
  const res = await fetch(`http://invoice.test/api${path}`, {
    method, headers: { authorization: `Bearer ${makeToken()}`, 'x-org-id': orgId, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const out = await json(res)
  expect(res.ok, `${method} ${path} ${JSON.stringify(out)}`).toBe(true)
  return out
}
const all = async () => ((await inv('GET', '/invoices'))['invoices'] as Array<Record<string, any>>)
async function handIssued(document_date: string) {
  const draft = (await inv('POST', '/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: [{ description: 'by hand', quantity: 1, unit_price_cents: 100 }] }))['invoice']
  return (await inv('POST', `/invoices/${draft.id}/finalize`, { document_date }))['invoice']
}
/** A subscription anchored on the 1st, made on 1 December: its period belongs to 31 December. */
async function december() {
  expect((await app.post('/api/plans', { code: 'std', name: 'Std', currency: 'EUR', base_amount_cents: 5000 })).status).toBe(201)
  const res = await app.post('/api/subscriptions', { customer_id: 'cus_1', plan_id: 'std', billing_anchor_day: 1 })
  expect(res.status).toBe(201)
  return (await json(res))['subscription']
}
const close = async () => (await json(await app.post('/api/close', {})))['report']

describe('D8 at the real invoice-service', () => {
  it('one series across years: a 2 January invoice, then the December close, dated 2 January and numbered in 2027', async () => {
    await inv('PUT', '/settings/numbering', { prefix: 'BSF', digits: 9, yearly: false })
    const s = await december()
    at('2027-01-02T09:00:00Z')
    await handIssued('2027-01-02')
    at('2027-01-05T09:00:00Z')
    const r = await close()
    expect(r.skipped).toEqual([])
    expect(r.closed[0]).toMatchObject({ date_shifted_from: '2026-12-31', display_number: 'BSF2027000000002' })
    const held = await all()
    expect(held).toHaveLength(2) // no draft left behind
    expect(held.find((i) => i.id === r.closed[0].invoice_id)).toMatchObject({
      status: 'finalized', document_date: '2027-01-02', number_text: 'BSF2027000000002',
      metadata: { billing_subscription_id: s.id, billing_period_start: s.current_period_start, billing_period_end: s.current_period_end, date_shifted_from: '2026-12-31' },
    })
  })

  it('a yearly series: the 2 January invoice is in 2027\'s, so the December close stays on 31 December in 2026\'s', async () => {
    await inv('PUT', '/settings/numbering', { prefix: 'BSF', digits: 9, yearly: true })
    await december()
    at('2027-01-02T09:00:00Z')
    await handIssued('2027-01-02')
    at('2027-01-05T09:00:00Z')
    const r = await close()
    expect(r.closed[0]).toMatchObject({ display_number: 'BSF2026000000001' })
    expect(r.closed[0]).not.toHaveProperty('date_shifted_from')
    expect((await all()).find((i) => i.id === r.closed[0].invoice_id)).toMatchObject({ document_date: '2026-12-31' })
  })

  it('a later invoice in the same year moves the date there', async () => {
    await inv('PUT', '/settings/numbering', { prefix: 'BSF', digits: 9, yearly: true })
    await december()
    at('2027-01-05T09:00:00Z')
    await close()
    at('2027-02-03T09:00:00Z')
    await handIssued('2027-02-02')
    const r = await close() // January's period belongs to 31 January
    expect(r.closed[0]).toMatchObject({ date_shifted_from: '2027-01-31', display_number: 'BSF2027000000002' })
    expect((await all()).filter((i) => i.status === 'draft')).toEqual([])
  })
})
