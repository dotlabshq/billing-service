import type { Redis } from 'ioredis'

/** Give a promise a deadline. A cache that cannot answer a ping in time is down. */
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms}ms`)), ms) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The cache behind the period-close lock, or null when there is none to use.
 *
 * `open` resolves the binding (`env.kv(name)`); whatever source the sdk reads it
 * from, billing does not look at env names itself. Resolving only builds an
 * ioredis client, which connects lazily, so one ping decides: a cache that is
 * declared but not answering is treated as absent, said once at boot, and its
 * client stopped so it does not reconnect in the background forever.
 *
 * Absent is not an error. The close is idempotent per subscription-period
 * through its marker; the lock only keeps two concurrent closes apart.
 */
export async function openLockCache(
  open: () => Promise<Redis>,
  log: { warn(msg: string): void } = console,
  timeoutMs = 2000,
): Promise<Redis | null> {
  let redis: Redis | undefined
  try {
    redis = await open()
    let lastError: Error | undefined
    const remember = (err: Error) => { lastError = err }
    redis.on('error', remember)
    await withTimeout(redis.ping(), timeoutMs).catch((err: Error) => { throw lastError ?? err })
    redis.off('error', remember)
    return redis
  } catch (err) {
    log.warn(`billing-service: no usable cache for the period-close lock (${(err as Error).message}); close runs without a lock`)
    redis?.disconnect()
    return null
  }
}
