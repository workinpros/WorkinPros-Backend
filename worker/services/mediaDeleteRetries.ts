import type { Env } from '../types'

/**
 * #81: retry R2 file deletes that failed during account deletion
 * until the file is actually gone. Rows are queued by
 * deletePersonAccount; this runs from the hourly cron. Backoff:
 * first retry an hour after the failure (queued that way), then
 * 6 hours, then daily — and it never gives up.
 */
export async function processMediaDeleteRetries(
  env: Env,
  limit = 100,
): Promise<{ deleted: number; kept: number }> {
  const db = env.DB
  const nowIso = new Date().toISOString()
  const { results } = await db.prepare(
    'SELECT key, attempts FROM media_delete_retries WHERE next_try_at <= ? ORDER BY next_try_at LIMIT ?',
  ).bind(nowIso, limit).all<any>()
  let deleted = 0
  let kept = 0
  for (const row of results ?? []) {
    const key = String(row.key)
    try {
      await env.MEDIA.delete(key)
      await db.prepare('DELETE FROM media_delete_retries WHERE key = ?').bind(key).run()
      deleted++
    } catch {
      const attempts = Number(row.attempts || 0) + 1
      const delayHours = attempts <= 1 ? 6 : 24
      await db.prepare(
        'UPDATE media_delete_retries SET attempts = ?, next_try_at = ? WHERE key = ?',
      ).bind(attempts, new Date(Date.now() + delayHours * 3600_000).toISOString(), key).run()
      kept++
    }
  }
  return { deleted, kept }
}
