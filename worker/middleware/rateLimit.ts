// Per-IP rate limiter. Prefers Cloudflare KV (durable across isolates); falls back to
// in-memory buckets when RATE_LIMIT is unbound (local/dev). Hits are also written to
// security_events so Admin → Site Health can show attack attempts.

import type { MiddlewareHandler } from 'hono'
import type { Env } from '../types'
import { logSecurityEvent } from '../db/queries'

type Bucket = { count: number; resetAt: number }
const memoryBuckets = new Map<string, Bucket>()

async function readBucket(env: Env, id: string): Promise<Bucket | null> {
  const kv = env.RATE_LIMIT
  if (kv) {
    try {
      const raw = await kv.get(id)
      if (!raw) return null
      const b = JSON.parse(raw) as Bucket
      if (!b || typeof b.count !== 'number' || typeof b.resetAt !== 'number') return null
      return b
    } catch {
      return null
    }
  }
  return memoryBuckets.get(id) ?? null
}

async function writeBucket(env: Env, id: string, b: Bucket): Promise<void> {
  const kv = env.RATE_LIMIT
  if (kv) {
    const ttl = Math.max(5, Math.ceil((b.resetAt - Date.now()) / 1000) + 2)
    try {
      await kv.put(id, JSON.stringify(b), { expirationTtl: ttl })
    } catch (e) {
      console.error('[rateLimit] kv put failed', e)
    }
    return
  }
  memoryBuckets.set(id, b)
}

export function rateLimit(opts: {
  max: number
  windowMs: number
  key?: string
  /**
   * Dec 13 portal switch: count the hit, but do not make the person
   * wait on KV's central write for it. Only for soft caps - the
   * global auth ceiling and the authenticated switch - never for a
   * credential route, whose write still lands before the handler
   * runs. KV reads are edge-cached and eventually consistent either
   * way, so a soft cap was never an exact counter; the read and the
   * 429 decision above are unchanged, and without an execution
   * context (tests) the write is awaited as before.
   */
  backgroundWrite?: boolean
  /**
   * #176/#68: key the bucket per ACCOUNT when the caller is signed
   * in (sessionGuard runs before these doors, so userId is on the
   * context). One person on a shared office/NAT address no longer
   * spends everyone else's allowance, and one account can no longer
   * dodge its cap by hopping IPs. Anonymous callers keep the per-IP
   * bucket.
   */
  perAccount?: boolean
}): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const ip = c.req.header('CF-Connecting-IP') ?? 'local'
    const pathKey = opts.key ?? c.req.path
    let accountId: string | null = null
    if (opts.perAccount) {
      try {
        const uid = (c as any).get?.('userId')
        if (typeof uid === 'string' && uid) accountId = uid
      } catch { /* no session context — fall back to IP */ }
    }
    const id = accountId ? `${pathKey}:u:${accountId}` : `${pathKey}:${ip}`
    const now = Date.now()
    const persist = async (bucket: Bucket) => {
      const run = writeBucket(c.env, id, bucket)
      if (opts.backgroundWrite) {
        try {
          c.executionCtx.waitUntil(run)
          return
        } catch { /* no execution context - await below */ }
      }
      await run
    }
    let b = await readBucket(c.env, id)
    if (!b || b.resetAt < now) {
      b = { count: 1, resetAt: now + opts.windowMs }
      await persist(b)
    } else {
      b.count++
      if (b.count > opts.max) {
        const retry = Math.ceil((b.resetAt - now) / 1000)
        c.header('Retry-After', String(retry))
        void logSecurityEvent(c.env.DB, {
          kind: 'rate_limit',
          ip,
          path: pathKey,
          detail: `max=${opts.max} window_ms=${opts.windowMs}`,
        })
        return c.json({ error: 'Too many requests. Try again shortly.' }, 429)
      }
      await persist(b)
    }
    await next()
  }
}
