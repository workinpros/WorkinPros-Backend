/** /blog and /help are aliases of the help articles page. */
export function articlesAliasLocation(pathname: string, search = ''): string | null {
  // Accept either order: /blog.html, /blog/, and /blog.html/.
  let path = pathname.replace(/\/+$/, '')
  if (path.toLowerCase().endsWith('.html')) path = path.slice(0, -5)
  path = path.replace(/\/+$/, '') || '/'
  if (path === '/blog' || path === '/help') return '/articles' + search
  return null
}

/**
 * Permanent moves decided in the Dec 26 2026 website audit fix:
 * - /explore never existed as a page (the header Explore control is a menu);
 *   the services destination it pointed at is Find a Pro.
 * - The Dec 25 audience pages (/for-homeowners, /for-pros, /for-realtors) are
 *   canonical; the older *-landing URLs 301 to them.
 * - Natural /lp/<trade-person> guesses 301 to the real /lp/<service> slugs.
 */
const PAGE_REDIRECTS: Record<string, string> = {
  '/explore': '/find-a-pro',
  '/property-owner-landing': '/for-homeowners',
  '/pro-landing': '/for-pros',
  '/realtor-landing': '/for-realtors',
}

const LP_SLUG_ALIASES: Record<string, string> = {
  electrician: 'electrical',
  plumber: 'plumbing',
  roofer: 'roofing',
  hvac: 'hvac-ac',
  'air-conditioning': 'hvac-ac',
  handyman: 'general-handyman',
  cleaner: 'house-cleaning',
  landscaper: 'landscaping',
  mover: 'moving',
  'tree-service': 'tree-removal-trimming',
  pest: 'pest-control',
  'garage-door': 'garage-doors',
  appliance: 'appliance-repair',
  fence: 'fencing',
  snow: 'snow-removal',
}

export function pageRedirectLocation(pathname: string, search = ''): string | null {
  let path = pathname.replace(/\/+$/, '')
  if (path.toLowerCase().endsWith('.html')) path = path.slice(0, -5)
  path = path.replace(/\/+$/, '') || '/'
  const direct = PAGE_REDIRECTS[path]
  if (direct) return direct + search
  const lp = path.match(/^\/lp\/([a-z0-9-]+)$/)
  if (lp && LP_SLUG_ALIASES[lp[1]]) return '/lp/' + LP_SLUG_ALIASES[lp[1]] + search
  return null
}

// ---------------------------------------------------------------------------
// Site-loading SPA fallback
//
// Cloudflare assets run with not_found_handling = "none", so this Worker owns
// the fallback the platform used to do blindly. Exact assets (the homepage,
// the exact fixed-page shells, hashed chunks, robots.txt, ...) are always
// fetched first in worker/index.ts; this code only decides what an asset 404
// means:
//
//   known SPA route  -> the neutral /app shell, 200
//   unknown page     -> the same /app shell, 404 (the SPA renders its own
//                       Not Found page, crawlers get a real 404, no soft-404)
//   file / asset     -> no shell at all; the plain asset 404 stands, so a
//                       missing chunk or image never comes back as HTML
//
// The /app shell is neutral by design (no canonical, no robots meta), so
// indexing is decided here, per URL, with X-Robots-Tag: private and unknown
// URLs are noindex,follow; public Pro/Realtor profiles and public fixed pages
// get no robots header at all.
//
// DRIFT RISK, on purpose and bounded: the fixed lists below mirror the SPA
// routes in frontend/src/app/App.tsx (origin/main, checked 2026-12-16),
// minus the paths the Worker already redirects before the catch-all reaches
// assets (/blog, /help, /signup, the LEGACY_PORTAL keys, old /homeowner-*
// and retired Quick Jobs URLs). Fixed pages should normally be served by
// their exact shell in dist and never reach this classifier; the list is a
// safety net so a real page can never 404 just because its shell is absent
// from a build. If the website adds a route and this list is not updated,
// the new page still renders (same shell body) but with a 404 + noindex
// until its exact shell ships or the list catches up -- degraded, not down.
// Keep this list in step with App.tsx whenever a route is added or renamed.
// ---------------------------------------------------------------------------

export type SpaFallbackKind = 'known-public' | 'known-private' | 'unknown'

export interface SpaFallback {
  kind: SpaFallbackKind
  status: 200 | 404
  /** True -> X-Robots-Tag: noindex, follow. Never true for public pages. */
  noindex: boolean
}

/** Fixed SPA pages that may be indexed. /post-project is in the sitemap. */
const PUBLIC_FIXED_ROUTES = new Set([
  '/',
  '/find-a-pro',
  '/find-a-realtor',
  '/how-it-works',
  '/pricing',
  '/faq',
  '/about',
  '/contact',
  '/articles',
  '/post-project',
  '/property-owner-landing',
  '/pro-landing',
  '/realtor-landing',
  '/affiliate',
  '/for-homeowners',
  '/for-pros',
  '/for-realtors',
  '/affiliates',
  '/terms',
  '/privacy',
])

/**
 * Fixed SPA pages that must never be indexed: sign-in and account flows, the
 * anyone-with-the-link token pages (/portal, /invoice), every signed-in
 * portal page, the /find-a-relitor typo redirect, and /realtor-referrals
 * (a client-only legacy alias the Worker does not redirect).
 */
const PRIVATE_FIXED_ROUTES = new Set([
  '/find-a-relitor',
  '/login',
  '/signup/complete',
  '/admin-login',
  '/verify-email',
  '/invoice',
  '/portal',
  '/complete-profile',
  '/forgot-password',
  '/reset-password',
  '/property-owner-dashboard',
  '/property-owner-messages',
  '/saved-pros',
  '/notifications',
  '/dashboard',
  '/leads',
  '/quotes',
  '/messages',
  '/schedule',
  '/records',
  '/pro-documents',
  '/pro-documents/new',
  '/junk-it',
  '/junk-it/new',
  '/invoices',
  '/billing',
  '/settings',
  '/realtor-dashboard',
  '/realtor-messages',
  '/realtor-clients',
  '/realtor-transactions',
  '/realtor-listings',
  '/realtor-schedule',
  '/realtor-requests',
  '/realtor-referrals',
  '/my-requests',
  '/insights',
  '/admin-dashboard',
  '/affiliate-dashboard',
])

/** Public profiles: /pro/:id and /realtor/:id. Indexable, no robots header. */
const PUBLIC_DYNAMIC_ROUTES = [/^\/pro\/[^/]+$/, /^\/realtor\/[^/]+$/, /^\/lp\/[^/]+$/]

/** Signed-in detail pages. One id segment only, exactly like App.tsx. */
const PRIVATE_DYNAMIC_ROUTES = [
  /^\/property-owner-projects\/[^/]+$/,
  /^\/pro-documents\/[^/]+\/edit$/,
  /^\/pro-documents\/[^/]+$/,
  /^\/junk-it\/[^/]+$/,
  /^\/invoices\/[^/]+$/,
]

/** Asset namespaces that must never receive an HTML shell. */
const NON_PAGE_PREFIXES = ['/_astro', '/assets', '/.well-known']

/** /api itself and everything under it. Unmatched API calls are JSON 404s. */
export function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/')
}

/**
 * Shape used only for classification; the browser URL is never rewritten.
 * Trailing slashes come off (React Router matches /login/ and /login the
 * same way, and auto-trailing-slash may or may not redirect first depending
 * on the shell layout), then one .html suffix (the SPA strips .html itself,
 * so old /dashboard.html bookmarks keep working). Matching stays
 * case-sensitive on purpose: /PRICING still renders, but as a 404 + noindex
 * duplicate rather than a second indexable copy of /pricing.
 */
function classifyPath(pathname: string): string {
  let path = pathname.replace(/\/+$/, '')
  if (/\.html$/i.test(path)) path = path.slice(0, -5).replace(/\/+$/, '')
  return path || '/'
}

/**
 * Decide the fallback for an asset 404. Null means "no shell": non-GET/HEAD
 * methods, /api, asset namespaces, anything with a file extension other than
 * .html, and /app itself (if the shell is missing, the plain 404 must show).
 * Pure: no I/O, no env, same answer for the same inputs.
 */
export function spaFallbackFor(pathname: string, method: string): SpaFallback | null {
  if (method !== 'GET' && method !== 'HEAD') return null
  if (isApiPath(pathname)) return null
  for (const prefix of NON_PAGE_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(prefix + '/')) return null
  }
  // A dot in the last segment means a file (chunk, image, .txt, .xml, ...)
  // unless it is the .html form of a page. Ids with dots therefore keep the
  // plain 404; real profile/project ids are dot-free.
  const trimmed = pathname.replace(/\/+$/, '') || '/'
  const lastSegment = trimmed.slice(trimmed.lastIndexOf('/') + 1)
  if (lastSegment.includes('.') && !/\.html$/i.test(trimmed)) return null

  const path = classifyPath(pathname)
  if (path === '/app') return null
  if (PUBLIC_FIXED_ROUTES.has(path) || PUBLIC_DYNAMIC_ROUTES.some((re) => re.test(path))) {
    return { kind: 'known-public', status: 200, noindex: false }
  }
  if (PRIVATE_FIXED_ROUTES.has(path) || PRIVATE_DYNAMIC_ROUTES.some((re) => re.test(path))) {
    return { kind: 'known-private', status: 200, noindex: true }
  }
  return { kind: 'unknown', status: 404, noindex: true }
}

/** The slice of the ASSETS binding this helper needs; faked in tests. */
export interface AssetFetcher {
  fetch(request: Request): Promise<Response>
}

/**
 * Fetch the neutral /app shell for an asset 404 and rewrap it with the
 * classifier's status and robots header. Null when no shell should be
 * served, or when the shell itself is missing/not HTML -- the caller then
 * keeps the original asset 404 instead of masking a broken build.
 *
 * The shell request is built fresh (no forwarded If-None-Match / Range, so a
 * 304 or partial body can never be rewrapped as a page). One same-origin
 * redirect hop between /app and /app/ is followed, because
 * auto-trailing-slash may answer /app with a redirect depending on whether
 * the build emits app.html or app/index.html. Shell validators are dropped:
 * this body is being served under a different URL, and the HTML no-store
 * middleware in worker/index.ts governs caching.
 */
export async function appShellFallback(
  assets: AssetFetcher,
  url: URL,
  method: string,
): Promise<Response | null> {
  const fallback = spaFallbackFor(url.pathname, method)
  if (!fallback) return null
  let shell = await assets.fetch(new Request(new URL('/app', url.origin), { method }))
  if (shell.status === 301 || shell.status === 302 || shell.status === 307 || shell.status === 308) {
    const location = shell.headers.get('Location')
    if (!location) return null
    let dest: URL
    try {
      dest = new URL(location, url.origin)
    } catch {
      return null
    }
    if (dest.origin !== url.origin || (dest.pathname !== '/app' && dest.pathname !== '/app/')) return null
    shell = await assets.fetch(new Request(dest, { method }))
  }
  if (!shell.ok) return null
  if (!(shell.headers.get('Content-Type') || '').toLowerCase().includes('text/html')) return null
  const headers = new Headers(shell.headers)
  headers.delete('Location')
  headers.delete('ETag')
  headers.delete('Last-Modified')
  headers.delete('X-Robots-Tag')
  if (fallback.noindex) headers.set('X-Robots-Tag', 'noindex, follow')
  return new Response(method === 'HEAD' ? null : shell.body, { status: fallback.status, headers })
}

/**
 * A direct visit to /app is served as an exact asset before the classifier
 * ever runs, and the shell carries no robots meta -- keep the bare shell out
 * of search results. Internal ASSETS fetches bypass the Worker, so this can
 * never leak onto a public profile served through appShellFallback.
 */
export function withAppShellNoindex(pathname: string, res: Response): Response {
  if (classifyPath(pathname) !== '/app') return res
  const headers = new Headers(res.headers)
  headers.set('X-Robots-Tag', 'noindex, follow')
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}
