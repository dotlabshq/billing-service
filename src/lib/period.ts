/**
 * Billing periods: calendar months.
 *
 *   - **anchored** (1.4.0: `billing_anchor_day` and `time_zone` stored): a period runs from local midnight of one anchor day
 *     to local midnight of the next, a month later. A day the month lacks clamps to its last day and the anchor does not
 *     drift: 31 → Feb 28 → Mar 31.
 *   - **not anchored** (every subscription made before 1.4.0, and new ones that name neither an anchor nor a start date):
 *     periods are a month apart at the same time of day, in UTC, on the day the subscription started (`addMonth`).
 */

const DAY = 86_400_000

export interface Anchor { day: number; time_zone: string }

/** A calendar date; `month` is 0-based, as `Date`'s is. */
interface Ymd { year: number; month: number; day: number }

const daysInMonth = (year: number, month: number): number => new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
const clampDay = (year: number, month: number, day: number): number => Math.min(day, daysInMonth(year, month))
/** Normalize a month outside 0–11 into the year it falls in. */
const monthOf = (year: number, month: number): { year: number; month: number } =>
  ({ year: year + Math.floor(month / 12), month: ((month % 12) + 12) % 12 })

// ── not anchored ─────────────────────────────────────────────────────────────

/**
 * A calendar month after `ms`, in UTC, at the same time of day. A day the month lacks clamps to its last day, and the
 * cycle's own day (`anchorDay`, the day the subscription started) comes back after it: Jan 31 → Feb 28 → Mar 31. A cycle
 * that had already drifted before the clamp (Jan 31 → Mar 3) stays on the day it is on: moving it would make one period
 * much longer or shorter than a month.
 */
export function addMonth(ms: number, anchorDay: number = new Date(ms).getUTCDate()): number {
  const d = new Date(ms)
  const [year, month, day] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]
  const onCycle = day === clampDay(year, month, anchorDay)
  const to = monthOf(year, month + 1)
  return Date.UTC(to.year, to.month, clampDay(to.year, to.month, onCycle ? anchorDay : day),
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds())
}
/** `months` calendar months before `ms`, in UTC, on the day `ms` is on (clamped to a shorter month's end), same time of day. */
export function monthsBefore(ms: number, months: number): number {
  const d = new Date(ms)
  const to = monthOf(d.getUTCFullYear(), d.getUTCMonth() - months)
  return Date.UTC(to.year, to.month, clampDay(to.year, to.month, d.getUTCDate()),
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds())
}
/** The end a close before 1.3.0 gave a period (`setMonth`, which overflows): only to show what such a close did not record. */
export function overflowingMonth(ms: number): number {
  const d = new Date(ms)
  d.setUTCMonth(d.getUTCMonth() + 1)
  return d.getTime()
}

// ── dates in a time zone ─────────────────────────────────────────────────────

const formatters = new Map<string, Intl.DateTimeFormat>()
function formatter(time_zone: string): Intl.DateTimeFormat {
  let f = formatters.get(time_zone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: time_zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    formatters.set(time_zone, f)
  }
  return f
}
export function isTimeZone(v: string): boolean {
  try { formatter(v); return true } catch { return false }
}

function parts(ms: number, time_zone: string): Ymd & { hour: number; minute: number; second: number } {
  const p: Record<string, number> = {}
  for (const x of formatter(time_zone).formatToParts(new Date(ms))) if (x.type !== 'literal') p[x.type] = Number(x.value)
  return { year: p['year']!, month: p['month']! - 1, day: p['day']!, hour: p['hour']!, minute: p['minute']!, second: p['second']! }
}
/** What the zone's clock reads at `ms`, minus UTC, in millis. */
function offset(ms: number, time_zone: string): number {
  const p = parts(ms, time_zone)
  return Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000
}
/** The instant a date begins in a zone (local midnight; where the clock skips midnight, the first instant of the day). */
function midnight(d: Ymd, time_zone: string): number {
  const wall = Date.UTC(d.year, d.month, d.day)
  const first = wall - offset(wall, time_zone)
  const second = wall - offset(first, time_zone)
  if (first === second) return first
  const onDate = [first, second].filter((t) => parts(t, time_zone).day === d.day)
  return onDate.length ? Math.min(...onDate) : Math.max(first, second)
}

/** `YYYY-MM-DD` → the date, or null when there is no such day (or it is before 1970). */
export function parseDate(text: string): Ymd | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (!m) return null
  const [year, month, day] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])]
  if (year < 1970 || month < 0 || month > 11 || day < 1 || day > daysInMonth(year, month)) return null
  return { year, month, day }
}
export const startOfDate = (d: Ymd, time_zone: string): number => midnight(d, time_zone)
export function dateOf(ms: number, time_zone: string = 'UTC'): string {
  const p = parts(ms, time_zone)
  return `${p.year}-${String(p.month + 1).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}
/** Calendar days from the date `a` falls on to the date `b` falls on, in the zone. */
export function daysBetween(a: number, b: number, time_zone: string): number {
  const p = parts(a, time_zone), q = parts(b, time_zone)
  return Math.round((Date.UTC(q.year, q.month, q.day) - Date.UTC(p.year, p.month, p.day)) / DAY)
}

// ── anchored ─────────────────────────────────────────────────────────────────

/** The anchor boundary in a given month. */
function boundaryIn(a: Anchor, year: number, month: number): number {
  const m = monthOf(year, month)
  return midnight({ ...m, day: clampDay(m.year, m.month, a.day) }, a.time_zone)
}
/** The first anchor boundary strictly after `ms`. */
export function nextBoundary(a: Anchor, ms: number): number {
  const p = parts(ms, a.time_zone)
  const here = boundaryIn(a, p.year, p.month)
  return here > ms ? here : boundaryIn(a, p.year, p.month + 1)
}
/** The last anchor boundary at or before `ms`. */
export function previousBoundary(a: Anchor, ms: number): number {
  const p = parts(ms, a.time_zone)
  const here = boundaryIn(a, p.year, p.month)
  return here <= ms ? here : boundaryIn(a, p.year, p.month - 1)
}
/** The last anchor boundary on a date before the one `ms` falls on. */
export const boundaryBeforeDate = (a: Anchor, ms: number): number =>
  previousBoundary(a, midnight(parts(ms, a.time_zone), a.time_zone) - 1)
