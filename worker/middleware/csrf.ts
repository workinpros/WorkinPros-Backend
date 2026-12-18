const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

function originMatchesPattern(origin: string, pattern: string): boolean {
  const star = pattern.indexOf('*')
  if (star === -1) return origin === pattern
  const head = pattern.slice(0, star)
  const tail = pattern.slice(star + 1)
  return origin.length > head.length + tail.length && origin.startsWith(head) && origin.endsWith(tail)
}

/** Pure check kept separate so security regressions are easy to test.
 *  `allowedOrigins` is a comma-separated list of extra origins trusted to make
 *  credentialed requests (env ALLOWED_PREVIEW_ORIGINS — set on STAGING only, for
 *  Netlify preview hosts; entries may use one * wildcard). Unset in production,
 *  where behavior is exactly the same-origin rule it has always been. */
export function csrfRequestAllowed(req: Request, allowedOrigins?: string): boolean {
  if (SAFE_METHODS.has(req.method.toUpperCase())) return true

  const target = new URL(req.url).origin
  const origin = (req.headers.get('Origin') || '').trim()
  if (origin) {
    let normalized: string
    try {
      normalized = new URL(origin).origin
    } catch {
      return false
    }
    if (normalized === target) return true
    const extras = (allowedOrigins || '').split(',').map((s) => s.trim()).filter(Boolean)
    return extras.some((pattern) => originMatchesPattern(normalized, pattern))
  }

  // Modern browsers identify cross-site form/fetch requests even when Origin is
  // omitted. Allow missing Fetch Metadata for trusted non-browser API clients;
  // they still need the unguessable HttpOnly session cookie.
  const fetchSite = (req.headers.get('Sec-Fetch-Site') || '').trim().toLowerCase()
  return !fetchSite || fetchSite === 'same-origin' || fetchSite === 'none'
}
