/**
 * Workspace ADR 0013 D7: no shared secret in billing-service's own code. Tokens
 * are verified through auth's JWKS (`@baseworks/auth` 3.0) and its own tokens
 * come from auth; nothing here may read `JWT_SECRET` or sign a token.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '../..')
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === '__tests__' ? [] : files(join(dir, e.name))) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [])

describe('no shared secret in non-test code', () => {
  it('src/ (tests aside) never names JWT_SECRET, FOLDBASE_JWT_SECRET or an HS256 signer', () => {
    const hits = files(join(root, 'src')).flatMap((f) => readFileSync(f, 'utf8').split('\n')
      .map((line, i) => ({ at: `${relative(root, f)}:${i + 1}`, line }))
      .filter(({ line }) => /JWT_SECRET|signHs256Jwt|verifyHs256Jwt|legacy_hs256_secret/.test(line)))
    expect(hits).toEqual([])
  })
})
