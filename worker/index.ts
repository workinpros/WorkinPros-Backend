// Property Pros — single Worker: Hono API on /api/* + static assets from ./public, plus a
// scheduled() handler for background jobs (review release, deadline reminders, fan-out, cleanup).

import { Hono } from 'hono'
import type { Env, Vars } from './types'
import { authRouter } from './routes/auth'
import { analyticsRouter } from './routes/analytics'
import { projectsRouter } from './routes/projects'
import { leadsRouter } from './routes/leads'
import { quotesRouter } from './routes/quotes'
import { quickJobsRouter } from './routes/quickjobs'
import { bookingsRouter } from './routes/bookings'
import { filesRouter } from './routes/files'
import { reviewsRouter } from './routes/reviews'
import { prosRouter } from './routes/pros'
import { insightsRouter } from './routes/insights'
import { realtorsRouter } from './routes/realtors'
import { messagesRouter } from './routes/messages'
import { notificationsRouter } from './routes/notifications'
import { devicesRouter } from './routes/devices'
import { billingRouter } from './routes/billing'
import { appleBillingRouter } from './routes/appleBilling'
import { googleBillingRouter } from './routes/googleBilling'
import { clientsRouter } from './routes/clients'
import { transactionsRouter } from './routes/transactions'
import { realtorCalendarRouter } from './routes/realtorCalendar'
import { adminRouter } from './routes/admin'
import { paymentsRouter } from './routes/payments'
import { publicFormsRouter } from './routes/publicForms'
import { linkDraftsRouter } from './routes/linkDrafts'
import { weatherRouter } from './routes/weather'
import { sweepOrphanMedia } from './services/orphanMedia'
import { processMediaDeleteRetries } from './services/mediaDeleteRetries'
import { junkItRouter } from './routes/junkIt'
import { documentsRouter } from './routes/documents'
import { representativeRouter } from './routes/representative'
import { devMarketplaceSimRouter } from './routes/devMarketplaceSim'
import {
  deleteExpiredSessions, deletePushDevicesWithoutLiveSession, releaseDueReviews, listConsultsForReminder, markConsultReminded,
  deleteExpiredPortalTokens, pruneInsightsDedupe,
  purgeExpiredTempLogins, deactivateBlockedDemoAccounts,
  listFanoutNeedingResponseReminder, claimLeadResponseReminder, pruneSecurityEvents, pruneAnalyticsEvents,
  listBookingsForAutoClose, listBookingsForAutoCloseWarning, markBookingAutoCloseWarned, completeBookingAutomatically,
  getAppConfig, deleteAppConfig, expireDueJunkItRequests,
  recordAnalyticsEvent, getRepresentativeByCode,
} from './db/queries'
import { cookieHeader, normalizeReferralCode, signupLinkSearch } from './services/representative'
import { checkPushReceipts } from './services/push'
import { releaseDueCommissions } from './services/repCommission'
import { runMonthlyAffiliatePayouts } from './services/affiliateWithdraw'
import { createNotification } from './services/notify'
import { runDeadlineReminders, runNoQuoteReminders, runJobReminders, runProjectExpiryWarnings, runProjectExpiries } from './services/hourlyJobs'
import { CALENDAR_REMINDER_CRON, runCalendarEmailReminders } from './services/calendarReminders'
import { mergeSecretOverrides, secretsHmacConfigured } from './services/secrets'
import { log, runWithLogContext, type LogAlertSink } from './services/log'
import { sendEmail } from './services/email'
import {
  isLive, isProductionEnv, stripeMode, stripeProductionBlockReason, stripeSecretKind, stripePublishableKind,
  probeStripeConnection,
} from './services/stripe'
import { androidAssetLinks, appleAppSiteAssociation, associationJson } from './services/appLinks'
import { canonicalRedirect, publicOrigin } from './services/origin'
import {
  appShellFallback, articlesAliasLocation, pageRedirectLocation, isApiPath, withAppShellNoindex,
} from './services/publicRoutes'
import { rateLimit } from './middleware/rateLimit'
import { backfillRealtorAreasGeo } from './services/realtorAreasGeo'

const api = new Hono<{ Bindings: Env; Variables: Vars }>()

// #260: error-log alerts go to the support inbox. The logger throttles per
// event name; this sink only delivers.
const SUPPORT_ALERT_EMAIL = 'support@workinpros.com'
function alertSinkFor(env: Env, ctx: ExecutionContext): LogAlertSink {
  return (line, event) => {
    ctx.waitUntil(
      sendEmail(env, {
        to: SUPPORT_ALERT_EMAIL,
        subject: `[WorkinPros alert] ${event}`,
        text: line,
      }).then(() => undefined).catch(() => undefined),
    )
  }
}
// Soft global cap on auth APIs (defense in depth; per-route limits still apply).
api.use('/auth/*', rateLimit({ max: 120, windowMs: 60_000, key: 'auth-global', backgroundWrite: true }))

// Consistent JSON error shape for any uncaught error in an API handler.
api.onError((err, c) => {
  log.error('api.uncaught', {
    path: c.req.path,
    method: c.req.method,
    error: err instanceof Error ? err : new Error(String(err)),
  })
  return c.json({ error: 'Internal server error' }, 500)
})

// One-shot Stripe key check: set app_config ops_stripe_check_token via wrangler, then hit
// /api/ops/stripe-check?t=… — token is deleted after a successful auth so it cannot be reused.
api.get('/ops/stripe-check', async (c) => {
  const token = String(c.req.query('t') || '')
  const expected = await getAppConfig(c.env.DB, 'ops_stripe_check_token')
  if (!expected || !token || token !== expected) return c.json({ error: 'Not found' }, 404)
  await deleteAppConfig(c.env.DB, 'ops_stripe_check_token')
  const probe = await probeStripeConnection(c.env)
  return c.json({
    ...probe,
    stripe_mode: stripeMode(c.env),
    stripe_error: stripeProductionBlockReason(c.env),
  })
})

api.get('/health', async (c) => {
  const envName = c.env.WORKER_ENV ?? 'unknown'
  const isProd = envName.toLowerCase() === 'production'
  const stripeBlock = stripeProductionBlockReason(c.env)
  const checks: Record<string, boolean | string | null> = {
    env: envName,
    public_origin: publicOrigin(c.env),
    secrets_hmac: secretsHmacConfigured(c.env),
    d1: false,
    r2: false,
    email_binding: !!c.env.EMAIL,
    email_from: !!c.env.EMAIL_FROM,
    openai: !!((c.env as any).OPENAI_API_KEY),
    stripe: isLive(c.env),
    stripe_mode: stripeMode(c.env),
    stripe_secret_kind: stripeSecretKind(c.env),
    stripe_publishable_kind: stripePublishableKind(c.env),
    stripe_webhook: !!c.env.STRIPE_WEBHOOK_SECRET,
    stripe_error: stripeBlock,
    stripe_source: 'env_or_admin_overlay',
  }
  try {
    await c.env.DB.prepare('SELECT 1 AS ok').first()
    checks.d1 = true
  } catch (e) {
    console.error('[health] d1', e)
  }
  try {
    // Head-ish probe: list with limit 1 proves the binding works without reading objects.
    await c.env.MEDIA.list({ limit: 1 })
    checks.r2 = true
  } catch (e) {
    console.error('[health] r2', e)
  }
  const criticalOk = checks.d1 === true && checks.secrets_hmac === true
  // In production, surface billing/email readiness without failing the process health probe
  // (so deploys stay up while ops finishes Stripe/email cutover).
  const launchReady = criticalOk
    && (!isProd || (checks.stripe === true && checks.email_binding === true && checks.email_from === true && !stripeBlock))
  // Production health: booleans only — do not advertise config / key kinds to the public.
  if (isProd) {
    return c.json(
      { ok: criticalOk, launch_ready: launchReady, d1: checks.d1, r2: checks.r2 },
      criticalOk ? 200 : 503,
    )
  }
  return c.json(
    { ok: criticalOk, launch_ready: launchReady, ...checks },
    criticalOk ? 200 : 503,
  )
})

api.route('/auth', authRouter)
api.route('/analytics', analyticsRouter)
api.route('/projects', projectsRouter)
api.route('/leads', leadsRouter)
api.route('/files', filesRouter)
// Routers that own multiple top-level paths are mounted at the /api root.
api.route('/', quotesRouter)      // /quotes, /projects/:id/quotes
api.route('/', quickJobsRouter)   // /quick-jobs, /quick-job-bids
api.route('/', bookingsRouter)    // /bookings, /pro/availability
api.route('/', reviewsRouter)     // /reviews, /bookings/:id/review, /pros/:id/reviews, /me/trust-score
api.route('/', prosRouter)        // /pros/:id, /me/pro-profile, /directory/pros
api.route('/', insightsRouter)    // /me/insights, /insights/phone-tap
api.route('/', realtorsRouter)    // /realtors/:id, /me/realtor-profile, /directory/realtors
api.route('/', messagesRouter)    // /conversations
api.route('/', notificationsRouter) // /notifications, /notification-preferences
api.route('/', devicesRouter)       // /devices (Expo push tokens)
api.route('/', billingRouter)     // /billing, /connect, /webhooks/stripe
api.route('/', appleBillingRouter) // /webhooks/apple (Phase 2: prepared for Phase 3)
api.route('/', googleBillingRouter) // /webhooks/google (Play RTDN via Pub/Sub)
api.route('/', paymentsRouter)    // /me/payment-links, /users/:id/payment-links, /payments/send
api.route('/', clientsRouter)     // /clients, /realtor/dashboard
api.route('/', transactionsRouter) // /transactions, /portal/:token
api.route('/', realtorCalendarRouter) // /realtor/calendar, /realtor/events
api.route('/admin', adminRouter)  // /admin/* (admin-only)
api.route('/', junkItRouter)     // /junk-it
api.route('/', documentsRouter)  // /documents, /public/documents/:token
api.route('/representative', representativeRouter)
api.route('/', publicFormsRouter) // /waitlist, /contact, /reports
api.route('/link-drafts', linkDraftsRouter) // per-person link maker (Dec 24)
api.route('/', weatherRouter)     // /weather/week
// Dev marketplace simulation — blocked before handlers when WORKER_ENV=production.
{
  const devGate = new Hono<{ Bindings: Env; Variables: Vars }>()
  devGate.use('*', async (c, next) => {
    if (isProductionEnv(c.env)) return c.json({ error: 'Not found' }, 404)
    await next()
  })
  devGate.route('/', devMarketplaceSimRouter)
  api.route('/dev', devGate)
}

const app = new Hono<{ Bindings: Env }>()

// Security headers on every response.
app.use('*', async (c, next) => {
  await next()
  // Asset responses carry immutable headers, so rebuild with a mutable copy.
  const h = new Headers(c.res.headers)
  h.set('X-Content-Type-Options', 'nosniff')
  h.set('X-Frame-Options', 'SAMEORIGIN')
  h.set('Referrer-Policy', 'strict-origin-when-cross-origin')
  h.set('Permissions-Policy', 'geolocation=(self), camera=(), microphone=()')
  h.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups')
  h.set('Cross-Origin-Resource-Policy', 'same-origin')
  if (c.env.WORKER_ENV !== 'local') {
    h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  }
  // #77 staged CSP tightening (Dec 19 2026). script-src: arbitrary
  // inline scripts are no longer allowed — only the six inline
  // blocks the built shells actually carry (theme bootstrap, Astro
  // runtime, Meta pixel bootstrap, homepage redirect), pinned by
  // sha256. The standing smoke guard re-verifies these hashes
  // against the served pages on every run; if a site change alters
  // an inline block, regenerate the hashes from the built dist in
  // the same ship. img-src: no longer images-from-anywhere — same-
  // origin media/assets, data:/blob: previews, and the Meta pixel
  // beacon host only. Stage 2 (Dec 19 2026): style-src also drops
  // 'unsafe-inline' — the site build externalizes every inline
  // <style> block into content-named files under /_astro/ (see
  // scripts/externalize-inline-styles.mjs in the website repo) and
  // the five React runtime <style> blocks became imported .css
  // files, so elements need only 'self' + the fonts host. React
  // style={{ }} ATTRIBUTES cannot be hashed or filed; they are
  // covered by the deliberate style-src-attr 'unsafe-inline'
  // carve-out (attributes only — elements stay locked).
  h.set('Content-Security-Policy',
    "default-src 'self'; " +
    "script-src 'self' 'sha256-1f3U0QytbGwIl4vlZRzwJdTrN6I7qlAvDvNMqk48Y18=' 'sha256-eIXWvAmxkr251LJZkjniEK5LcPF3NkapbJepohwYRIc=' 'sha256-Ya0pUYrC7nM5Cn/056TyVuEiz6dFGrzmkWzgON0pF0U=' 'sha256-wBC0RF6I65vDnKkQBPGp04EOPnU0dbSGN6S8tHJ1s6o=' 'sha256-rINQs+tvnYYFDwu6nmH40dNmogv7IEcmYbatjxkHGhE=' 'sha256-9ocVIv9wES6Dp/FRHiv8Zo0dvyTY5+5aowhFH3uCaeI=' https://js.stripe.com https://connect-js.stripe.com https://connect.facebook.net https://static.cloudflareinsights.com; " +
    "style-src 'self' https://fonts.googleapis.com; style-src-attr 'unsafe-inline'; " +
    "font-src 'self' https://fonts.gstatic.com; " +
    "img-src 'self' data: blob: https://www.facebook.com; " +
    "connect-src 'self' https://api.stripe.com https://m.stripe.network https://errors.stripe.com https://r.stripe.com https://connect-js.stripe.com https://api.open-meteo.com https://connect.facebook.net https://www.facebook.com https://facebook.com https://graph.facebook.com https://cloudflareinsights.com https://*.cloudflareinsights.com; " +
    "frame-src https://js.stripe.com https://hooks.stripe.com https://m.stripe.network https://connect-js.stripe.com https://www.facebook.com https://web.facebook.com https://business.facebook.com https://*.facebook.com; " +
    "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'; " +
    "upgrade-insecure-requests; block-all-mixed-content")
  // Never let the CDN keep a stale HTML shell that points at deleted hashed chunks.
  const ctype = (h.get('Content-Type') || '').toLowerCase()
  const path = new URL(c.req.url).pathname
  const isHtmlShell =
    ctype.includes('text/html') ||
    path === '/' ||
    path.endsWith('.html') ||
    (!path.includes('.') && !path.startsWith('/api/') && !path.startsWith('/_astro/'))
  if (isHtmlShell) {
    h.set('Cache-Control', 'private, no-cache, no-store, must-revalidate')
    h.set('CDN-Cache-Control', 'no-store')
    h.set('Cloudflare-CDN-Cache-Control', 'no-store')
  }
  c.res = new Response(c.res.body, { status: c.res.status, statusText: c.res.statusText, headers: h })
})

app.route('/api', api)

// Universal Links. APPLE_TEAM_ID must be the 10-character Apple Team ID.
// An empty or invalid value produces JSON with no app claim, not a fake app id.
app.get('/.well-known/apple-app-site-association', (c) => {
  return associationJson(appleAppSiteAssociation(c.env.APPLE_TEAM_ID))
})

// App Links. ANDROID_SHA256_FINGERPRINTS is comma-separated SHA-256 cert fingerprints.
// An empty or invalid value produces [] rather than a placeholder fingerprint.
app.get('/.well-known/assetlinks.json', (c) => {
  return associationJson(androidAssetLinks(c.env.ANDROID_SHA256_FINGERPRINTS))
})

// The property-owner portal pages used to live at /homeowner-*; old bookmarks and links in
// already-sent emails redirect permanently to the renamed URLs.
const OLD_HOMEOWNER_URL = /^\/homeowner-(dashboard|projects|messages|notifications|settings|billing|pay|landing)(?:\.html)?\/?$/

// Quick Jobs is fully retired (both portals); old bookmarks and email links land on the
// right dashboard instead of a dead page.
const OWNER_QUICK_JOBS_URL = /^\/quick-jobs(?:-booking)?(?:\.html)?\/?$/
const PRO_QUICK_JOBS_URL = /^\/quick-jobs-pro(?:\.html)?\/?$/

// Legacy role-prefixed portal paths → unified SPA routes.
const LEGACY_PORTAL: Record<string, string> = {
  '/property-owner-projects': '/property-owner-dashboard',
  '/property-owner-billing': '/billing',
  '/property-owner-settings': '/settings',
  '/property-owner-notifications': '/notifications',
  '/property-owner-pay': '/billing',
  '/realtor-projects': '/realtor-dashboard',
  '/realtor-billing': '/billing',
  '/realtor-settings': '/settings',
  '/realtor-notifications': '/notifications',
  '/notification-preferences': '/settings',
  '/email-verified': '/login',
  '/representative-dashboard': '/affiliate-dashboard',
  '/become-an-affiliate': '/affiliate',
  '/affiliate-portal': '/affiliate',
}

// Everything not under /api → static assets (the prototype HTML in ./public).
app.all('*', async (c) => {
  const url = new URL(c.req.url)
  // A /api path that reached the catch-all matched no API route. Answer in
  // JSON -- never an HTML shell, whatever the method. (A wrong-method call
  // to a real route also lands here and gets 404, not 405.)
  if (isApiPath(url.pathname)) {
    return c.json({ error: 'Not found' }, 404, { 'Cache-Control': 'no-store' })
  }
  const pathNoHtml = url.pathname.replace(/\.html$/i, '') || '/'
  const m = url.pathname.match(OLD_HOMEOWNER_URL)
  if (m) return c.redirect('/property-owner-' + m[1] + url.search, 301)
  if (PRO_QUICK_JOBS_URL.test(url.pathname)) return c.redirect('/dashboard', 301)
  if (OWNER_QUICK_JOBS_URL.test(url.pathname)) return c.redirect('/property-owner-dashboard', 301)
  const legacy = LEGACY_PORTAL[pathNoHtml]
  if (legacy && legacy !== pathNoHtml) return c.redirect(legacy + url.search, 301)
  // /blog and /help are aliases. The help content lives at /articles.
  const articlesAlias = articlesAliasLocation(url.pathname, url.search)
  if (articlesAlias) return c.redirect(articlesAlias, 301)
  // Dec 26 2026 audit fix: dead /explore, duplicate *-landing URLs, and
  // natural /lp alias slugs move permanently to their canonical pages.
  const pageRedirect = pageRedirectLocation(url.pathname, url.search)
  if (pageRedirect) return c.redirect(pageRedirect, 301)
  if (url.pathname === '/signup' || url.pathname === '/signup/') {
    const dest = new URL('/login', url.origin)
    const headers = new Headers()
    const ref = normalizeReferralCode(url.searchParams.get('ref') || '')
    let affiliateActive = false
    if (ref) {
      try {
        const rep = await getRepresentativeByCode(c.env.DB, ref)
        if (rep && rep.status === 'active' && rep.user_status === 'active') {
          affiliateActive = true
          headers.append('Set-Cookie', cookieHeader(rep.referral_code, url.protocol === 'https:'))
        }
      } catch { /* cookie is best-effort on the redirect */ }
    }
    dest.search = signupLinkSearch(url.search, affiliateActive)
    headers.set('Location', dest.pathname + dest.search)
    return new Response(null, { status: 302, headers })
  }
  // Exact assets first: homepage, exact fixed-page shells, hashed chunks,
  // robots.txt and friends, including auto-trailing-slash redirects. Only an
  // asset 404 for a page-like GET/HEAD earns the neutral /app shell (known
  // SPA routes 200, unknown 404 with the same body); missing files keep
  // their plain 404. See services/publicRoutes.ts. The referral-cookie tail
  // below then runs on whichever response won, exactly as before.
  let assetRes = await c.env.ASSETS.fetch(c.req.raw)
  if (assetRes.status === 404) {
    assetRes = (await appShellFallback(c.env.ASSETS, url, c.req.method)) ?? assetRes
  }
  assetRes = withAppShellNoindex(url.pathname, assetRes)
  const ref = normalizeReferralCode(url.searchParams.get('ref') || '')
  if (!ref || c.req.method !== 'GET') return assetRes
  try {
    const rep = await getRepresentativeByCode(c.env.DB, ref)
    if (!rep || rep.status !== 'active' || rep.user_status !== 'active') return assetRes
    const secure = url.protocol === 'https:'
    const headers = new Headers(assetRes.headers)
    headers.append('Set-Cookie', cookieHeader(rep.referral_code, secure))
    return new Response(assetRes.body, { status: assetRes.status, statusText: assetRes.statusText, headers })
  } catch {
    return assetRes
  }
})

export default {
  // For /api/* requests, overlay any admin-saved integration key overrides onto env (decrypted from
  // D1) so keys can be changed from the admin portal without a redeploy. Static assets skip this.
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const bounce = canonicalRedirect(req, env)
    if (bounce) return bounce
    const isApi = new URL(req.url).pathname.startsWith('/api/')
    const e = isApi ? await mergeSecretOverrides(env) : env
    if (!isApi) return app.fetch(req, e, ctx)
    // #260: one trace id per API request (an inbound x-request-id is kept
    // when it is short and plain), carried by every log line the request
    // produces and echoed back on the response.
    const inbound = req.headers.get('x-request-id') || ''
    const requestId = /^[A-Za-z0-9._-]{1,80}$/.test(inbound) ? inbound : crypto.randomUUID()
    const res = await runWithLogContext(
      requestId, alertSinkFor(e, ctx), () => app.fetch(req, e, ctx))
    const headers = new Headers(res.headers)
    headers.set('x-request-id', requestId)
    return new Response(res.body, {
      status: res.status, statusText: res.statusText, headers,
    })
  },

  // Cron entry (wrangler.toml [triggers] crons). Hourly for everything, plus a
  // 5-minute trigger that runs ONLY Realtor Calendar email reminders.
  // Every job runs in its own try/catch — one failure must never kill the rest of the hour.
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runWithLogContext(crypto.randomUUID(), alertSinkFor(env, ctx), async () => {
      const e = await mergeSecretOverrides(env).catch(() => env) // apply admin-set keys to cron email too
      const job = async (name: string, fn: () => Promise<unknown>) => {
        const t0 = Date.now()
        try {
          await fn()
          log.info('cron.job', { name, ms: Date.now() - t0, ok: true })
        } catch (err) {
          log.error('cron.job', {
            name, ms: Date.now() - t0, ok: false,
            message: err instanceof Error ? err.message : String(err),
            error: err instanceof Error ? err : new Error(String(err)),
          })
        }
      }
      // Calendar reminders first on every trigger: the DB claim makes the
      // overlapping top-of-hour runs safe, and the 5-minute trigger stops
      // here so the hourly jobs keep their hourly cadence.
      await job('calendar-email-reminders', () => runCalendarEmailReminders(e))
      if (event.cron === CALENDAR_REMINDER_CRON) return
      await job('sessions', () => deleteExpiredSessions(env.DB))
      await job('push-sessionless', () => deletePushDevicesWithoutLiveSession(env.DB))
      await job('security-events', () => pruneSecurityEvents(env.DB, 90))
      await job('analytics-events', () => pruneAnalyticsEvents(env.DB, 90))
      // p456 (audit 257): unattached uploads older than a week, swept
      // only when no reference probe finds the key (fail-safe).
      await job('orphan-media', () => sweepOrphanMedia(e))
      // #81: photo deletes that failed during account deletion,
      // retried until the file is gone.
      await job('media-delete-retries', () => processMediaDeleteRetries(e))
      // Expire temp walkthrough accounts past their window. In production also keep
      // permanent seeded demo emails deactivated (owner@/pro@/realtor@ portals).
      await job('temp-logins', async () => {
        const prod = (env.WORKER_ENV || '').toLowerCase() === 'production'
        await purgeExpiredTempLogins(env.DB)
        if (prod) await deactivateBlockedDemoAccounts(env.DB)
      })
      await job('reviews', async () => {
        // Double-blind 7-day review release. Publishing is the mark (a
        // released review is never selected again), so notify AFTER the
        // release: a failed notice skips one message instead of
        // double-sending on the next run.
        const released = await releaseDueReviews(env.DB)
        for (const r of released) {
          try {
            await createNotification(e, r.target_id, 'review_received', {
              booking_id: r.booking_id,
              rating: r.rating,
              reviewer_name: r.author_name || undefined,
              pro_id: r.pro_id,
            })
          } catch (err) { console.error('[scheduled] review release notify failed', r.id, err) }
        }
      })
      // Affiliate 30-day hold: PENDING → AVAILABLE only. Does not send Stripe payouts.
      await job('affiliate-hold-release', () => releaseDueCommissions(e))
      await job('portal-tokens', () => deleteExpiredPortalTokens(env.DB))
      await job('insights-dedupe', () => pruneInsightsDedupe(env.DB))
      await job('push-receipts', () => checkPushReceipts(env))
      // Multi-tier realtor deadline reminders (7d / 3d / 1d / day-of).
      // #256: bounded scan + conditional claim before send (hourlyJobs.ts).
      await job('deadline-reminders', () => runDeadlineReminders(e))
      // Accepted-consult reminders: one reminder to BOTH parties inside the
      // last 24 hours before the consult. Mark BEFORE notify (same rule as
      // deadline reminders) so an hourly run can never double-send.
      await job('consult-reminders', async () => {
        for (const row of await listConsultsForReminder(env.DB)) {
          try {
            await markConsultReminded(env.DB, row.id)
            const payload = {
              consult_id: row.id, realtor_id: row.realtor_id,
              homeowner_id: row.homeowner_id, requested_at: row.requested_at,
            }
            await createNotification(e, row.realtor_id, 'realtor_consult_reminder', payload)
            await createNotification(e, row.homeowner_id, 'realtor_consult_reminder', payload)
          } catch (err) { console.error('[scheduled] consult reminder failed', row.id, err) }
        }
      })
      // p453 (audit 249): the monthly payout is dated in US time —
      // UTC midnight is the US evening of the day BEFORE, so the old
      // check ran it on the evening of the last day of the month.
      const nyParts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York', day: 'numeric', hour: 'numeric', hour12: false,
      }).formatToParts(new Date())
      const day = Number(nyParts.find((p) => p.type === 'day')?.value ?? 0)
      const hour = Number(nyParts.find((p) => p.type === 'hour')?.value ?? 99) % 24
      // Monthly affiliate auto-payout (locked terms: $15 minimum, 30-day hold
      // released by the hourly job above). Same withdraw path as a manual tap.
      if (day === 1 && hour < 2) await job('affiliate-auto-payout', () => runMonthlyAffiliatePayouts(e))
      // Job escrow payouts and chat card transfers retired — Stripe is subscriptions only.
      // #256: claim before send (hourlyJobs.ts).
      await job('no-quote-reminders', () => runNoQuoteReminders(e))
      // Pros who were fanout-notified but never quoted — one reminder between 4h–48h.
      await job('lead-response-reminders', async () => {
        for (const row of await listFanoutNeedingResponseReminder(env.DB)) {
          try {
            if (!(await claimLeadResponseReminder(env.DB, row.project_id, row.pro_id))) continue
            await createNotification(e, row.pro_id, 'lead_response_reminder', {
              project_id: row.project_id,
              category: row.category,
              area: row.area,
              title: row.title,
            })
          } catch (err) {
            console.error('[scheduled] lead-response reminder failed', row.project_id, row.pro_id, err)
          }
        }
      })
      // Job schedule reminders for pros (day-before + day-of).
      // #256: claim before send (hourlyJobs.ts).
      await job('job-reminders', () => runJobReminders(e))
      // p449 (audit C1/110, Gabriel's rule): warn first, then close.
      // A booking NOBODY marked done never auto-closes. Warning goes
      // out once the mark is 7 days old; the close lands at 14 days
      // after the mark and only for bookings already warned.
      await job('booking-auto-close-warning', async () => {
        const warnCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
        const toWarn = await listBookingsForAutoCloseWarning(env.DB, warnCutoff)
        for (const b of toWarn) {
          try {
            await markBookingAutoCloseWarned(env.DB, b.id)
            await createNotification(e, b.homeowner_id, 'booking_auto_close_warning', {
              booking_id: b.id, project_id: b.project_id || undefined,
            })
          } catch (err) {
            console.error('[scheduled] booking auto-close warning failed', b.id, err)
          }
        }
      })
      await job('booking-auto-close', async () => {
        const cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString()
        const warnedCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
        const due = await listBookingsForAutoClose(env.DB, cutoff, warnedCutoff)
        if (due.length) log.info('cron.booking_auto_close', { count: due.length, cutoff })
        for (const b of due) {
          try {
            const completed = await completeBookingAutomatically(env.DB, b)
            if (!completed) continue
            const reviewPayload = { booking_id: b.id, project_id: b.project_id || undefined, auto_closed: true }
            await createNotification(e, b.homeowner_id, 'review_request', reviewPayload)
            await createNotification(e, b.pro_id, 'review_request', reviewPayload)
            log.info('analytics.event', {
              event: 'booking_auto_closed',
              booking_id: b.id,
              project_id: b.project_id || undefined,
            })
          } catch (err) {
            console.error('[scheduled] booking auto-close failed', b.id, err)
          }
        }
      })
      await job('junk-it-expire', async () => {
        const expired = await expireDueJunkItRequests(env.DB)
        if (expired.length) log.info('cron.junk_it_expire', { count: expired.length })
        for (const row of expired) {
          try {
            await createNotification(e, row.owner_id, 'junk_it_expired', { junk_it_id: row.id })
            void recordAnalyticsEvent(env.DB, {
              event: 'junk_it_request_expired',
              path: 'cron',
              role: 'homeowner',
              props: { junk_it_id: row.id },
            })
          } catch (err) {
            console.error('[scheduled] junk-it expire notify failed', row.id, err)
          }
        }
      })
      // #135 (Gabriel's ruling): warn owners 3 days before a live
      // project hits its 30 days, then close it at 30 days. In
      // steady state a project is always warned days before it can
      // expire; a project first seen already past 30 (e.g. posted
      // before this job existed) gets both notices in one run.
      await job('project-expiry-warnings', () => runProjectExpiryWarnings(e))
      await job('project-expiry', () => runProjectExpiries(e))
      // #101: retry realtor service-area geocodes that failed at save
      // time — without this, one failed lookup hid the realtor from
      // local search forever.
      await job('realtor-areas-geo-backfill', async () => {
        const r = await backfillRealtorAreasGeo(env.DB, env)
        if (r.scanned) log.info('cron.realtor_areas_geo_backfill', r)
      })
    }))
  },
}
