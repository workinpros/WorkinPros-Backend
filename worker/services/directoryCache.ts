/**
 * #105: short in-isolate cache for the two public directory doors
 * (GET /directory/pros, GET /directory/realtors) — the launch-prep
 * caching half of the item. Directory answers vary by signed-in
 * viewer (a signed-in Realtor sees preferred-Pro marks and order),
 * so ONLY anonymous requests — no session token presented at all —
 * are cached, keyed by door + the full sorted query string. Same
 * shape as the #261 admin-secret cache Gabriel approved: an
 * in-isolate Map with a 60-second TTL, so a profile change can take
 * up to a minute to appear in a cached anonymous page, never longer.
 * Signed-in requests never read or fill the cache.
 */
const TTL_MS = 60_000
const MAX_ENTRIES = 200

interface DirectoryCacheEntry {
  expiresAt: number
  payload: unknown
}

const directoryCache = new Map<string, DirectoryCacheEntry>()

// Scoped by DB binding identity, exactly like the #261 secret cache:
// production has one binding per isolate (one scope), while tests give
// every fake DB its own scope, so no test can ever read another test's
// cached page.
const directoryCacheScopes = new WeakMap<object, number>()
let nextDirectoryCacheScope = 1

function directoryCacheScope(db: object): number {
  let scope = directoryCacheScopes.get(db)
  if (scope === undefined) {
    scope = nextDirectoryCacheScope++
    directoryCacheScopes.set(db, scope)
  }
  return scope
}

export function directoryCacheKey(door: string, rawUrl: string): string {
  const params = new URL(rawUrl).searchParams
  const parts: string[] = []
  for (const key of [...new Set([...params.keys()])].sort()) {
    for (const value of params.getAll(key)) parts.push(`${key}=${value}`)
  }
  return `${door}?${parts.join('&')}`
}

export function directoryCacheGet(db: object, key: string, now: number = Date.now()): unknown | null {
  const scoped = `${directoryCacheScope(db)}:${key}`
  const entry = directoryCache.get(scoped)
  if (!entry) return null
  if (entry.expiresAt <= now) {
    directoryCache.delete(scoped)
    return null
  }
  return entry.payload
}

export function directoryCacheSet(db: object, key: string, payload: unknown, now: number = Date.now()): void {
  const scoped = `${directoryCacheScope(db)}:${key}`
  if (!directoryCache.has(scoped) && directoryCache.size >= MAX_ENTRIES) {
    const oldest = directoryCache.keys().next().value
    if (oldest !== undefined) directoryCache.delete(oldest)
  }
  directoryCache.set(scoped, { expiresAt: now + TTL_MS, payload })
}

export function directoryCacheClear(): void {
  directoryCache.clear()
}
