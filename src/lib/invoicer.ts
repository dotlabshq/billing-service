/** Raising an invoice at invoice-service for the store: draft, then finalize on the date it belongs to (ADR 0010 D8). */
import { compareDocumentDate, parseDocumentDate, todayUtc, type DocumentDate } from '@baseworks/core'
import { createInvoiceClient, InvoiceError } from '@baseworks/invoice'
import { StoreError, type Invoicer } from '../store.js'

/** How many times a finalize is repeated on the series' latest date, for when other invoices keep getting in between. */
const MAX_REDATES = 3

/** The latest date the series holds, as a `date_before_series` refusal says it, or null when it does not say. */
function latestOf(refusal: unknown): DocumentDate | null {
  try { return parseDocumentDate((refusal as { latest_document_date?: unknown } | null)?.latest_document_date) } catch { return null }
}

/**
 * Raise and finalize one invoice, as the caller. It is dated the day it belongs to (`o.document_date`) or, because
 * numbers and dates rise together, the series' latest `document_date` when that is later: invoice-service says which in
 * its refusal, and the same draft is finalized again with it, `date_shifted_from` in its metadata. Never after today.
 */
export function invoiceRaiser(base_url: string, token: string, org_id: string): Invoicer {
  return async (o) => {
    // The client's error keeps the code and the message only: the refusal's body is read off the wire.
    let refusal: unknown = null
    const invoices = createInvoiceClient({
      base_url, token, org_id,
      fetch: async (url, init) => {
        const res = await fetch(url, init)
        if (res.status === 409) refusal = await res.clone().json().catch(() => null)
        return res
      },
    })
    const draft = await invoices.create({ customer_id: o.customer_id, currency: o.currency, lines: o.lines, metadata: o.metadata })
    const left = `(draft ${draft.id} is left unfinalized at invoice-service)`
    const refuse = (code: string, message: string) => new StoreError(409, code, `${message} ${left}`, { draft_invoice_id: draft.id })
    let day = o.document_date
    for (let redated = 0; ; redated++) {
      refusal = null
      try {
        const fin = await invoices.finalize(draft.id, { document_date: day, ...(o.due_date ? { due_date: o.due_date } : {}) })
        return { id: fin.id, number: fin.number, display_number: fin.display_number ?? null, ...(day === o.document_date ? {} : { date_shifted_from: o.document_date }) }
      } catch (e) {
        if (!(e instanceof InvoiceError && e.code === 'date_before_series')) throw e
        const latest = latestOf(refusal)
        // A date that is not later gets nowhere; one after today (a series from before 2.0) cannot be used.
        if (redated >= MAX_REDATES || !latest || compareDocumentDate(latest, day) <= 0 || compareDocumentDate(latest, todayUtc()) > 0) {
          throw refuse('date_before_series', e.message)
        }
        if (o.due_date && compareDocumentDate(o.due_date, latest) < 0) {
          throw refuse('due_before_document_date', `due_date ${o.due_date} is before ${latest}, the earliest date the series still takes`)
        }
        if (day === o.document_date) await invoices.update(draft.id, { metadata: { ...o.metadata, date_shifted_from: o.document_date } })
        day = latest
      }
    }
  }
}
