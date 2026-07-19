import { randomUUID } from 'node:crypto'
import type { Redis } from 'ioredis'

/** A best-effort distributed lock (ADR-011 §3). Correctness of period-close comes
 *  from the per-(subscription, period) marker; this lock is defence-in-depth that
 *  keeps two concurrent closes from doing wasted work. When no cache is configured
 *  (`kv === null`) it is a no-op that always "acquires". */
export interface Lock {
  /** True when we hold the lock (or no cache is configured). */
  acquired: boolean
  /** True when a cache is configured (so a false `acquired` means another run holds it). */
  configured: boolean
  release(): Promise<void>
}

export async function acquireLock(kv: Redis | null, key: string, ttlMs = 60_000): Promise<Lock> {
  if (!kv) return { acquired: true, configured: false, release: async () => {} }
  const token = randomUUID()
  const ok = await kv.set(key, token, 'PX', ttlMs, 'NX')
  if (ok !== 'OK') return { acquired: false, configured: true, release: async () => {} }
  return {
    acquired: true,
    configured: true,
    release: async () => {
      // Compare-and-delete: only release the lock if we still own it.
      const cur = await kv.get(key)
      if (cur === token) await kv.del(key)
    },
  }
}
