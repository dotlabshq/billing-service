/**
 * Exact decimal arithmetic for rating, on bigint: no floats between a usage reading and a line total.
 *
 * A usage quantity is a JS number, stored as a double. Its shortest round-trip text (`String(n)`) is the decimal the caller
 * meant (`0.1`, not `0.1000000000000000055…`), so a quantity enters here through that text, and every sum, maximum and
 * product after it is exact. Only the line total is rounded, once, to whole cents, **half up** (0.5 cents rounds to 1; amounts
 * here are never negative). The same function rates the preview (`/rating`) and the close, so the two cannot disagree.
 */

/** `int / 10^scale`. */
export interface Dec { int: bigint; scale: number }

const TEXT = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/

/** A finite JS number as the decimal its shortest text says. */
export function fromNumber(n: number): Dec {
  if (!Number.isFinite(n)) throw new RangeError('not a finite number')
  const m = TEXT.exec(String(n))
  if (!m) throw new RangeError(`cannot read ${String(n)}`)
  const [, sign, whole, frac = '', exp = '0'] = m
  let int = BigInt(whole! + frac)
  if (sign === '-') int = -int
  let scale = frac.length - Number(exp)
  if (scale < 0) { int *= 10n ** BigInt(-scale); scale = 0 }
  return { int, scale }
}

const pow10 = (k: number): bigint => 10n ** BigInt(k)
/** Bring two decimals to the same scale. */
function align(a: Dec, b: Dec): [bigint, bigint, number] {
  const s = Math.max(a.scale, b.scale)
  return [a.int * pow10(s - a.scale), b.int * pow10(s - b.scale), s]
}
export const ZERO: Dec = { int: 0n, scale: 0 }
export function add(a: Dec, b: Dec): Dec { const [x, y, scale] = align(a, b); return { int: x + y, scale } }
export function max(a: Dec, b: Dec): Dec { const [x, y, scale] = align(a, b); return { int: x > y ? x : y, scale } }

/** The decimal as text, exactly (`0.5`, `657000`), and as the nearest double (for fields that are JS numbers). */
export function toText(d: Dec): string {
  const neg = d.int < 0n
  const digits = (neg ? -d.int : d.int).toString().padStart(d.scale + 1, '0')
  const whole = digits.slice(0, digits.length - d.scale)
  const frac = digits.slice(digits.length - d.scale).replace(/0+$/, '')
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`
}
export const toNumber = (d: Dec): number => Number(toText(d))

/** Divide, rounding half up (for non-negative values). */
export function divRoundHalfUp(num: bigint, den: bigint): bigint {
  if (den <= 0n) throw new RangeError('division by zero')
  return (2n * num + den) / (2n * den)
}

/**
 * What `quantity` units cost at `amount_cents` per `per_units` units, in whole cents: quantity × amount_cents ÷ per_units,
 * computed exactly and rounded half up once.
 */
export function lineCents(quantity: Dec, amount_cents: number, per_units: number): number {
  const total = divRoundHalfUp(quantity.int * BigInt(amount_cents), pow10(quantity.scale) * BigInt(per_units))
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('line total is too large to be a whole number of cents a JS number can hold')
  return Number(total)
}

/** `amount_cents` per `per_units` as cents per one unit, rounded half up to a whole cent (a display figure, never used to rate). */
export const perUnitCents = (amount_cents: number, per_units: number): number =>
  Number(divRoundHalfUp(BigInt(amount_cents), BigInt(per_units)))

/** `1.00` for 100 cents: exact, from an integer. */
export function major(cents: number): string {
  const c = Math.abs(cents)
  return `${cents < 0 ? '-' : ''}${Math.trunc(c / 100)}.${String(c % 100).padStart(2, '0')}`
}
