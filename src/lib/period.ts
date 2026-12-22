/**
 * Billing periods: calendar months, all in UTC (a UI converts for the viewer).
 *
 *   - **anchored** (1.4.0: `billing_anchor_day` stored): a period runs from midnight of one anchor day to midnight of the
 *     next, a month later. A day the month lacks clamps to its last day and the anchor does not drift: 31 → Feb 28 → Mar 31.
 *   - **not anchored** (every subscription made before 1.4.0, and new ones that name neither an anchor nor a start date):
 *     periods are a month apart at the same time of day, on the day the subscription started (`addMonth`).
 *   - **yearly** (1.9.0, a yearly plan): periods are a calendar year apart, from the day the subscription started
 *     (`addYear`); never anchored to a day of the month.
 */

const DAY = 86_400_000

/** A calendar date; `month` is 0-based, as `Date`'s is. */
interface Ymd { year: number; month: number; day: number }

const daysInMonth = (year: number, month: number): number => new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
const clampDay = (year: number, month: number, day: number): number => Math.min(day, daysInMonth(year, month))
/** Normalize a month outside 0–11 into the year it falls in. */
const monthOf = (year: number, month: number): { year: number; month: number } =>
  ({ year: year + Math.floor(month / 12), month: ((month % 12) + 12) % 12 })

// ── not anchored ─────────────────────────────────────────────────────────────

/**
 * A calendar month after `ms` at the same time of day. A day the month lacks clamps to its last day, and the cycle's own
 * day (`anchorDay`, the day the subscription started) comes back after it: Jan 31 → Feb 28 → Mar 31. A cycle that had
 * already drifted before the clamp (Jan 31 → Mar 3) stays on the day it is on: moving it would make one period much
 * longer or shorter than a month.
 */
export function addMonth(ms: number, anchorDay: number = new Date(ms).getUTCDate()): number {
  const d = new Date(ms)
  const [year, month, day] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]
  const onCycle = day === clampDay(year, month, anchorDay)
  const to = monthOf(year, month + 1)
  return Date.UTC(to.year, to.month, clampDay(to.year, to.month, onCycle ? anchorDay : day),
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds())
}
/**
 * A calendar year after `ms`, same month, same time of day (1.9.0, yearly plans). The cycle's own day (`anchorDay`, the
 * day the subscription started) comes back after a clamp: a start on 29 February runs to 28 February in a common year
 * and to 29 February again in a leap year.
 */
export function addYear(ms: number, anchorDay: number = new Date(ms).getUTCDate()): number {
  const d = new Date(ms)
  const [year, month] = [d.getUTCFullYear() + 1, d.getUTCMonth()]
  return Date.UTC(year, month, clampDay(year, month, anchorDay),
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds())
}
/** `years` calendar years before `ms`, on its month and day (29 February clamps to the 28th), same time of day. */
export function yearsBefore(ms: number, years: number, anchorDay: number = new Date(ms).getUTCDate()): number {
  const d = new Date(ms)
  const [year, month] = [d.getUTCFullYear() - years, d.getUTCMonth()]
  return Date.UTC(year, month, clampDay(year, month, anchorDay),
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds())
}
/**
 * The yearly period that contains `now` for a cycle that started at `started` (midnight of a date): from the last
 * anniversary at or before `now` to the next one.
 */
export function yearContaining(started: number, now: number): { start: number; end: number } {
  const anchor = new Date(started).getUTCDate()
  let start = started
  for (let next = addYear(start, anchor); next <= now; next = addYear(start, anchor)) start = next
  return { start, end: addYear(start, anchor) }
}

/** `months` calendar months before `ms`, on the day `ms` is on (clamped to a shorter month's end), same time of day. */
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

// ── dates ────────────────────────────────────────────────────────────────────

/** `YYYY-MM-DD` → the date, or null when there is no such day (or it is before 1970). */
export function parseDate(text: string): Ymd | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (!m) return null
  const [year, month, day] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])]
  if (year < 1970 || month < 0 || month > 11 || day < 1 || day > daysInMonth(year, month)) return null
  return { year, month, day }
}
/** The instant a date begins. */
export const startOfDate = (d: Ymd): number => Date.UTC(d.year, d.month, d.day)
export const dateOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
/** Calendar days from the date `a` falls on to the date `b` falls on. */
export const daysBetween = (a: number, b: number): number => Math.floor(b / DAY) - Math.floor(a / DAY)

// ── anchored ─────────────────────────────────────────────────────────────────

/** The anchor boundary in a given month. */
function boundaryIn(anchorDay: number, year: number, month: number): number {
  const m = monthOf(year, month)
  return Date.UTC(m.year, m.month, clampDay(m.year, m.month, anchorDay))
}
/** The first anchor boundary strictly after `ms`. */
export function nextBoundary(anchorDay: number, ms: number): number {
  const d = new Date(ms)
  const here = boundaryIn(anchorDay, d.getUTCFullYear(), d.getUTCMonth())
  return here > ms ? here : boundaryIn(anchorDay, d.getUTCFullYear(), d.getUTCMonth() + 1)
}
/** The last anchor boundary at or before `ms`. */
export function previousBoundary(anchorDay: number, ms: number): number {
  const d = new Date(ms)
  const here = boundaryIn(anchorDay, d.getUTCFullYear(), d.getUTCMonth())
  return here <= ms ? here : boundaryIn(anchorDay, d.getUTCFullYear(), d.getUTCMonth() - 1)
}
/** The last anchor boundary on a date before the one `ms` falls on. */
export const boundaryBeforeDate = (anchorDay: number, ms: number): number =>
  previousBoundary(anchorDay, Math.floor(ms / DAY) * DAY - 1)
