/** Exact decimal arithmetic: what rating stands on. Round half up, once, on the line total. */
import { describe, expect, it } from 'vitest'
import { add, divRoundHalfUp, fromNumber, lineCents, major, max, perUnitCents, toNumber, toText, ZERO } from '../lib/decimal.js'

const q = (n: number) => fromNumber(n)

describe('a quantity enters as the decimal its text says', () => {
  it.each([
    [0, '0'], [3, '3'], [2.5, '2.5'], [0.1, '0.1'], [-1.25, '-1.25'], [1e-7, '0.0000001'], [1.5e-9, '0.0000000015'],
    [1e21, '1000000000000000000000'], [1.5e21, '1500000000000000000000'], [123456789.123456, '123456789.123456'], [Number.MAX_SAFE_INTEGER, '9007199254740991'],
  ])('%s', (n, text) => { expect(toText(q(n))).toBe(text); expect(toNumber(q(n))).toBe(n) })
  it('refuses what is not a number', () => {
    expect(() => fromNumber(NaN)).toThrow(RangeError)
    expect(() => fromNumber(Infinity)).toThrow(RangeError)
  })
})

describe('sums and peaks have no float noise', () => {
  it('0.1 + 0.2 is 0.3, not 0.30000000000000004', () => {
    expect(0.1 + 0.2).not.toBe(0.3)
    expect(toText(add(q(0.1), q(0.2)))).toBe('0.3')
  })
  it('a thousand readings of 0.001 are exactly 1', () => {
    let t = ZERO
    for (let i = 0; i < 1000; i++) t = add(t, q(0.001))
    expect(toText(t)).toBe('1')
  })
  it('mixed scales and the peak', () => {
    expect(toText(add(q(1e-7), q(1e7)))).toBe('10000000.0000001')
    expect(toText(max(q(2.5), q(2.25)))).toBe('2.5')
    expect(toText(max(ZERO, q(0.001)))).toBe('0.001')
  })
})

describe('a line total: quantity × amount ÷ per_units, rounded half up once', () => {
  it('1.00 per 21 900 units: 657 000 units are 30.00 exactly', () => {
    expect(lineCents(q(657_000), 100, 21_900)).toBe(3000)
    expect(lineCents(q(21_900), 100, 21_900)).toBe(100)
    expect(lineCents(q(1), 100, 21_900)).toBe(0) // 0.0046 of a cent
    expect(lineCents(q(10_950), 100, 21_900)).toBe(50)
  })
  it('half up on the edges: 0.5 → 1, 1.5 → 2, 2.5 → 3 (banker\'s rounding would say 0, 2, 2); just under stays down', () => {
    expect(lineCents(q(1), 1, 2)).toBe(1)
    expect(lineCents(q(3), 1, 2)).toBe(2)
    expect(lineCents(q(5), 1, 2)).toBe(3)
    expect(lineCents(q(0.49), 1, 1)).toBe(0)
    expect(lineCents(q(0.5), 1, 1)).toBe(1)
    expect(lineCents(q(1.5), 1, 1)).toBe(2)
    expect(lineCents(q(2.5), 1, 1)).toBe(3)
    expect(lineCents(q(2.4999999), 1, 1)).toBe(2)
    expect(lineCents(q(1_000_000.5), 1, 1)).toBe(1_000_001)
  })
  it('a half-cent that a double cannot hold: 1.005 × 100 is 100.5 → 101 (the double says 100.49999999999999)', () => {
    expect(1.005 * 100).toBeLessThan(100.5)
    expect(lineCents(q(1.005), 100, 1)).toBe(101)
  })
  it('very small and very large quantities', () => {
    expect(lineCents(q(1e-9), 100, 1)).toBe(0)
    expect(lineCents(q(5e-3), 100, 1)).toBe(1) // 0.5
    expect(lineCents(q(1e12), 100, 21_900)).toBe(4_566_210_046) // 4 566 210 045.66… rounded
    expect(lineCents(q(1e13), 100, 3)).toBe(333_333_333_333_333) // 3.3e14 cents: still exact
    expect(() => lineCents(q(1e15), 999_999_999, 7)).toThrow(RangeError) // beyond 2^53: refused, never rounded silently
    expect(lineCents(ZERO, 100, 3)).toBe(0)
  })
  it('a zero price, a whole-cent price', () => {
    expect(lineCents(q(12345.678), 0, 1)).toBe(0)
    expect(lineCents(q(100), 2, 1)).toBe(200)
  })
  it('divRoundHalfUp refuses a zero divisor', () => { expect(() => divRoundHalfUp(1n, 0n)).toThrow(RangeError) })
})

describe('display figures', () => {
  it('perUnitCents is the price of one unit rounded half up to a cent; major is exact', () => {
    expect(perUnitCents(100, 21_900)).toBe(0)
    expect(perUnitCents(1, 2)).toBe(1)
    expect(perUnitCents(952, 100)).toBe(10)
    expect(major(100)).toBe('1.00'); expect(major(2)).toBe('0.02'); expect(major(123456789012)).toBe('1234567890.12'); expect(major(0)).toBe('0.00')
  })
})
