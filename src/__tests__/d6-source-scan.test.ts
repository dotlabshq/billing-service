/**
 * Workspace ADR 0010 D6: billing's business code chooses no period and no number from `created_at` or the clock. This
 * scans the service's source and the client's for `created_at`, `Date.now()`, `new Date()` and `todayUtc()`, and every
 * hit must be on the allow-list below with its reason. A rule that matches nothing any more is an error too, so the list
 * cannot go stale.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..', '..')
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? (n === '__tests__' ? [] : files(p)) : p.endsWith('.ts') ? [p] : []
  })

const WATCHED = /created_at|createdAt|Date\.now\(\)|new Date\(\)|todayUtc\(/

const ALLOWED: Array<{ file: string; line: RegExp; reason: string }> = [
  // ── audit ──
  { file: 'src/store.ts', line: /\bat: Date\.now\(\)/, reason: 'audit: the `at` of an event' },
  { file: 'src/store.ts', line: /created_at: r\.created_at/, reason: 'audit field answered as it is' },
  { file: 'src/store.ts', line: /updated_at: r\.updated_at/, reason: 'audit fields answered as they are' },
  { file: 'src/store.ts', line: /const newestFirst = <T|rows\.sort\(\(a, b\) => b\.created_at - a\.created_at|sort: \['-created_at'/, reason: 'list order, newest recorded first: no period, number or amount comes from it' },
  { file: 'clients/ts/src/projections.ts', line: /created_at: e\.at/, reason: 'audit: the row keeps the instant its event was recorded' },
  { file: 'clients/ts/src/types.ts', line: /created_at: number|createdAt: number/, reason: 'the type of the audit field' },
  { file: 'clients/ts/src/compat.ts', line: /createdAt: 'created_at'/, reason: 'the old spelling of the audit field' },
  { file: 'clients/ts/src/cli.ts', line: /created_at/, reason: 'shown to a person: audit columns, and a reading from an older service that answers no occurred_at' },
  // ── the default of occurred_at ──
  { file: 'src/store.ts', line: /const now = Date\.now\(\)/, reason: 'the subscription clock (creation, cancel, the due check of a close run), the default of `occurred_at` and its skew, and audit' },
  { file: 'src/store.ts', line: /occurred_at: r\.occurred_at \?\? r\.created_at/, reason: 'legacy readings only: before 1.5.0 the recorded time is all that is known; its stored period is unchanged' },
  { file: 'src/store.ts', line: /\[\{ and: within\('occurred_at'\) \}|within = \(column: 'occurred_at' \| 'created_at'\)/, reason: 'legacy readings only: the same, as a from / to window' },
  // ── the subscription clock ──
  { file: 'src/store.ts', line: /row\.current_period_end <= Date\.now\(\)/, reason: 'subscription clock: a cancel at period end cannot be undone once the period has ended' },
  // ── today, the latest day a document may carry ──
  { file: 'src/store.ts', line: /const day = documentDateFromMs\(ms\), today = todayUtc\(\)/, reason: 'clamp only: an invoice raised before its period ended cannot be dated in the future' },
  { file: 'src/lib/invoicer.ts', line: /compareDocumentDate\(latest, todayUtc\(\)\) > 0/, reason: 'bound only: a series date after today (from before invoice 2.0) is not taken over' },
  { file: 'clients/ts/src/cli.ts', line: /addDays\(todayUtc\(\), days\)/, reason: '`--due-in N`: a due date the caller asks for, counted from today' },
]

describe('D6: billing chooses no period and no number from created_at or the clock', () => {
  const hits: Array<{ file: string; n: number; text: string }> = []
  for (const file of [...files(join(root, 'src')), ...files(join(root, 'clients/ts/src'))]) {
    readFileSync(file, 'utf8').split('\n').forEach((raw, i) => {
      const text = raw.trim()
      if (/^(\/\/|\*|\/\*)/.test(text)) return // comments say things; code does them
      if (WATCHED.test(text)) hits.push({ file: relative(root, file), n: i + 1, text })
    })
  }
  const allows = (a: (typeof ALLOWED)[number], h: (typeof hits)[number]) => a.file === h.file && a.line.test(h.text)

  it('every use is on the allow-list, with a reason', () => {
    expect(hits.filter((h) => !ALLOWED.some((a) => allows(a, h))).map((h) => `${h.file}:${h.n}  ${h.text}`)).toEqual([])
  })

  it('the allow-list has no rule that matches nothing', () => {
    expect(ALLOWED.filter((a) => !hits.some((h) => allows(a, h))).map((a) => a.reason)).toEqual([])
  })

  it('the scan sees the files it should', () => {
    expect(hits.some((h) => h.file === 'src/store.ts')).toBe(true)
  })
})
