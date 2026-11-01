import { describe, it, expect } from 'vitest'
import { Redis } from 'ioredis'
import { openLockCache } from '../lib/cache.js'

// The lock is optional, so finding no cache must never stop billing from booting.
describe('the period-close lock cache', () => {
  const quiet = () => {
    const said: string[] = []
    return { said, log: { warn: (m: string) => { said.push(m) } } }
  }

  it('is absent when the binding does not resolve', async () => {
    const { said, log } = quiet()
    const kv = await openLockCache(async () => { throw new Error('kv "CACHE" not configured') }, log)
    expect(kv).toBeNull()
    expect(said[0]).toMatch(/not configured.*without a lock/)
  })

  it('is absent when the binding resolves but nothing answers', async () => {
    const { said, log } = quiet()
    // Port 1 refuses: a cache that is declared but not running.
    const client = new Redis('redis://127.0.0.1:1', { lazyConnect: false, maxRetriesPerRequest: 0, retryStrategy: () => null })
    const kv = await openLockCache(async () => client, log, 500)
    expect(kv).toBeNull()
    expect(said).toHaveLength(1)
    expect(client.status).toBe('end')
  })
})
