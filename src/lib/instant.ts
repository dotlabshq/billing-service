/** Instants as callers write them. A usage reading is a measurement, not a document: it has a time (workspace ADR 0010 D4). */
import { parseDocumentDate, documentDateToMs, addDays } from '@baseworks/core'

const INSTANT = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/

const dayStart = (text: string): number | null => {
  try { return documentDateToMs(parseDocumentDate(text)) } catch { return null }
}

/**
 * Epoch ms (a number, or its digits as a query parameter has them) or an ISO instant that names its zone, in ms; null
 * when it is neither. With `edge` (a window's end), a day `YYYY-MM-DD` is read too: its first or its last millisecond, UTC.
 */
export function parseInstant(v: number | string, edge?: 'start' | 'end'): number | null {
  if (typeof v === 'number' || /^\d+$/.test(v)) {
    const ms = Number(v)
    return Number.isSafeInteger(ms) && ms >= 0 && ms <= 8.64e15 ? ms : null
  }
  if (edge && v.length === 10) {
    const start = dayStart(v)
    if (start === null) return null
    return edge === 'start' ? start : documentDateToMs(addDays(parseDocumentDate(v), 1)) - 1
  }
  const m = INSTANT.exec(v)
  if (!m || dayStart(m[1]!) === null) return null
  const ms = Date.parse(v)
  return Number.isNaN(ms) || ms < 0 ? null : ms
}
