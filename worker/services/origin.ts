import type { Env } from '../types'
import { isAppAssociationPath } from './appLinks'

/** Canonical public site origin for emails, OAuth docs, and absolute links. */
export const CANONICAL_ORIGIN = 'https://www.workinpros.com'

export function publicOrigin(env: Env, requestUrl?: string): string {
  const configured = String(env.PUBLIC_ORIGIN || '').trim().replace(/\/$/, '')
  if (configured) return configured
  if (requestUrl) {
    try {
      const u = new URL(requestUrl)
      return `${u.protocol}//${u.host}`
    } catch { /* ignore */ }
  }
  return CANONICAL_ORIGIN
}

/**
 * Force HTTPS + one canonical host (PUBLIC_ORIGIN = www). Typing the bare
 * apex or http URL 301s to https://www.workinpros.com so Safari never stays
 * on "Not Secure" HTTP with the bare SEO fallback.
 * Skip local / workers.dev so wrangler preview and the *.workers.dev URL still work.
 */
export function canonicalRedirect(req: Request, env: Env): Response | null {
  if (env.WORKER_ENV === 'local') return null

  let url: URL
  try {
    url = new URL(req.url)
  } catch {
    return null
  }

  // Preview / default Workers hostname — not the public brand domain.
  if (url.hostname.endsWith('.workers.dev')) return null

  // Universal Links and App Links must be served on the host that was requested.
  // Other apex pages still redirect to www below.
  if (isAppAssociationPath(url.pathname)) return null

  let canon: URL
  try {
    canon = new URL(publicOrigin(env, req.url))
  } catch {
    return null
  }

  // Behind Cloudflare the Worker usually sees the client scheme on req.url;
  // X-Forwarded-Proto is a fallback if a proxy rewrote the URL to https early.
  const forwarded = (req.headers.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase()
  const scheme = forwarded === 'http' || forwarded === 'https'
    ? forwarded
    : url.protocol.replace(':', '')

  const needsHttps = scheme !== 'https'
  const needsHost = url.hostname.toLowerCase() !== canon.hostname.toLowerCase()
  if (!needsHttps && !needsHost) return null

  const dest = new URL(url.pathname + url.search, canon.origin)
  return Response.redirect(dest.toString(), 301)
}
