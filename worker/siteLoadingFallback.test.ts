import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  appShellFallback,
  isApiPath,
  spaFallbackFor,
  withAppShellNoindex,
  type AssetFetcher,
} from './services/publicRoutes'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SHELL = '<!doctype html><html><head><title>WorkinPros</title></head><body>app</body></html>'

function fakeAssets(handler: (req: Request) => Response): AssetFetcher & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async fetch(req: Request) {
      calls.push(req.method + ' ' + new URL(req.url).pathname)
      return handler(req)
    },
  }
}

function shellAssets(): AssetFetcher & { calls: string[] } {
  return fakeAssets(() => new Response(SHELL, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: '"shell"', 'Last-Modified': 'Wed, 16 Dec 2026 00:00:00 GMT' },
  }))
}

test('public profiles and public fixed pages are 200 with no noindex', () => {
  for (const p of [
    '/pro/abc-123', '/realtor/abc-123', '/', '/find-a-pro', '/find-a-realtor',
    '/how-it-works', '/pricing', '/faq', '/about', '/contact', '/articles',
    '/post-project', '/property-owner-landing', '/pro-landing',
    '/realtor-landing', '/affiliate', '/terms', '/privacy',
    '/for-homeowners', '/for-pros', '/for-realtors', '/affiliates', '/lp/plumbing',
  ]) {
    assert.deepEqual(spaFallbackFor(p, 'GET'), { kind: 'known-public', status: 200, noindex: false }, p)
  }
})

test('private dynamic and fixed pages are 200 and noindex', () => {
  for (const p of [
    '/property-owner-projects/abc-123', '/pro-documents/abc-123',
    '/pro-documents/abc-123/edit', '/junk-it/abc-123', '/invoices/abc-123',
    '/login', '/signup/complete', '/admin-login', '/verify-email', '/invoice',
    '/portal', '/complete-profile', '/forgot-password', '/reset-password',
    '/dashboard', '/leads', '/billing', '/settings', '/notifications',
    '/property-owner-dashboard', '/realtor-dashboard', '/realtor-clients',
    '/admin-dashboard', '/affiliate-dashboard', '/pro-documents',
    '/pro-documents/new', '/junk-it', '/junk-it/new', '/invoices',
    '/find-a-relitor', '/realtor-referrals',
  ]) {
    assert.deepEqual(spaFallbackFor(p, 'GET'), { kind: 'known-private', status: 200, noindex: true }, p)
  }
})

test('unknown pages get the shell as a real 404, noindex', () => {
  for (const p of [
    '/no-such-page', '/pro', '/realtor', '/pro/abc/extra', '/invoices/abc/extra',
    '/pro-documents/abc/delete', '/PRICING', '/Login',
    // Worker-redirected paths are excluded on purpose: the exact forms never
    // reach the classifier, and slash/.html forms that slip past a redirect
    // still render the SPA, just without a 200.
    '/signup', '/blog', '/help', '/representative-dashboard/',
    '/property-owner-projects', '/quick-jobs',
  ]) {
    assert.deepEqual(spaFallbackFor(p, 'GET'), { kind: 'unknown', status: 404, noindex: true }, p)
  }
})

test('trailing slash and .html forms classify like the bare page', () => {
  assert.equal(spaFallbackFor('/login/', 'GET')?.kind, 'known-private')
  assert.equal(spaFallbackFor('/login.html', 'GET')?.kind, 'known-private')
  assert.equal(spaFallbackFor('/dashboard.html/', 'GET')?.kind, 'known-private')
  assert.equal(spaFallbackFor('/pro/abc-123/', 'GET')?.kind, 'known-public')
  assert.equal(spaFallbackFor('/pro/abc-123.html', 'GET')?.kind, 'known-public')
  assert.equal(spaFallbackFor('/pricing/', 'HEAD')?.status, 200)
  assert.equal(spaFallbackFor('/no-such-page.html', 'GET')?.status, 404)
})

test('files, asset namespaces, /api, /app and non-GET/HEAD get no shell', () => {
  for (const p of [
    '/_astro/chunk.abc.js', '/_astro/missing', '/assets/logo', '/assets',
    '/.well-known/thing', '/robots.txt', '/sitemap.xml', '/favicon.ico',
    '/images/hero.jpg', '/pro/abc.png', '/.env', '/api', '/api/nope',
    '/app', '/app/', '/app.html',
  ]) {
    assert.equal(spaFallbackFor(p, 'GET'), null, p)
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    assert.equal(spaFallbackFor('/login', method), null, method)
    assert.equal(spaFallbackFor('/pro/abc-123', method), null, method)
  }
  // Look-alikes stay pages.
  assert.equal(spaFallbackFor('/assets-foo', 'GET')?.kind, 'unknown')
  assert.equal(spaFallbackFor('/apiculture', 'GET')?.kind, 'unknown')
})

test('isApiPath covers /api and below, nothing else', () => {
  assert.equal(isApiPath('/api'), true)
  assert.equal(isApiPath('/api/'), true)
  assert.equal(isApiPath('/api/nope'), true)
  assert.equal(isApiPath('/apiculture'), false)
  assert.equal(isApiPath('/login'), false)
})

test('shell rewrap: status, robots, body and dropped validators', async () => {
  const origin = 'https://www.workinpros.com'
  const profile = await appShellFallback(shellAssets(), new URL(origin + '/pro/abc-123'), 'GET')
  assert.equal(profile?.status, 200)
  assert.equal(profile?.headers.get('X-Robots-Tag'), null)
  assert.equal(profile?.headers.get('ETag'), null)
  assert.equal(profile?.headers.get('Last-Modified'), null)
  assert.match(profile?.headers.get('Content-Type') || '', /text\/html/)
  assert.equal(await profile?.text(), SHELL)

  const priv = await appShellFallback(shellAssets(), new URL(origin + '/invoices/abc-123'), 'GET')
  assert.equal(priv?.status, 200)
  assert.equal(priv?.headers.get('X-Robots-Tag'), 'noindex, follow')
  assert.equal(await priv?.text(), SHELL)

  const unknown = await appShellFallback(shellAssets(), new URL(origin + '/no-such-page'), 'GET')
  assert.equal(unknown?.status, 404)
  assert.equal(unknown?.headers.get('X-Robots-Tag'), 'noindex, follow')
  assert.equal(await unknown?.text(), SHELL)
})

test('HEAD gets headers and status, no body', async () => {
  const assets = shellAssets()
  const res = await appShellFallback(assets, new URL('https://www.workinpros.com/login'), 'HEAD')
  assert.equal(res?.status, 200)
  assert.equal(res?.headers.get('X-Robots-Tag'), 'noindex, follow')
  assert.equal(await res?.text(), '')
  assert.deepEqual(assets.calls, ['HEAD /app'])
})

test('one same-origin /app redirect hop is followed, others are not', async () => {
  const hopping = fakeAssets((req) => new URL(req.url).pathname === '/app'
    ? new Response(null, { status: 307, headers: { Location: '/app/' } })
    : new Response(SHELL, { headers: { 'Content-Type': 'text/html' } }))
  const res = await appShellFallback(hopping, new URL('https://www.workinpros.com/pricing'), 'GET')
  assert.equal(res?.status, 200)
  assert.deepEqual(hopping.calls, ['GET /app', 'GET /app/'])

  const elsewhere = fakeAssets(() => new Response(null, { status: 302, headers: { Location: 'https://example.com/app' } }))
  assert.equal(await appShellFallback(elsewhere, new URL('https://www.workinpros.com/pricing'), 'GET'), null)
  const wrongPath = fakeAssets(() => new Response(null, { status: 302, headers: { Location: '/login' } }))
  assert.equal(await appShellFallback(wrongPath, new URL('https://www.workinpros.com/pricing'), 'GET'), null)
})

test('a missing or non-HTML shell never masks the asset 404', async () => {
  const missing = fakeAssets(() => new Response('not found', { status: 404 }))
  assert.equal(await appShellFallback(missing, new URL('https://www.workinpros.com/login'), 'GET'), null)
  const notHtml = fakeAssets(() => new Response('{}', { headers: { 'Content-Type': 'application/json' } }))
  assert.equal(await appShellFallback(notHtml, new URL('https://www.workinpros.com/login'), 'GET'), null)
  const untouched = shellAssets()
  assert.equal(await appShellFallback(untouched, new URL('https://www.workinpros.com/_astro/x.js'), 'GET'), null)
  assert.deepEqual(untouched.calls, [])
})

test('direct /app visits are noindex, other exact assets untouched', async () => {
  const shell = new Response(SHELL, { headers: { 'Content-Type': 'text/html' } })
  assert.equal(withAppShellNoindex('/app', shell).headers.get('X-Robots-Tag'), 'noindex, follow')
  const slash = new Response(SHELL, { headers: { 'Content-Type': 'text/html' } })
  assert.equal(withAppShellNoindex('/app/', slash).headers.get('X-Robots-Tag'), 'noindex, follow')
  const home = new Response(SHELL, { headers: { 'Content-Type': 'text/html' } })
  assert.equal(withAppShellNoindex('/', home), home)
  assert.equal(home.headers.get('X-Robots-Tag'), null)
})

test('worker wiring: API guard first, exact assets, fallback, referral tail', () => {
  const index = readFileSync(path.join(root, 'worker/index.ts'), 'utf8')
  const catchAll = index.slice(index.indexOf("app.all('*'"))
  const apiGuard = catchAll.indexOf('isApiPath(url.pathname)')
  const signup = catchAll.indexOf("url.pathname === '/signup'")
  const exact = catchAll.indexOf('c.env.ASSETS.fetch(c.req.raw)')
  const fallback = catchAll.indexOf('appShellFallback(c.env.ASSETS, url, c.req.method)')
  const referral = catchAll.indexOf('getRepresentativeByCode(c.env.DB, ref)', fallback)
  assert.ok(apiGuard > -1 && signup > apiGuard, 'unmatched /api is answered before page redirects')
  assert.ok(exact > signup, 'legacy/signup redirects still run before assets')
  assert.ok(fallback > exact, 'exact assets are fetched before any shell')
  assert.ok(catchAll.includes('assetRes.status === 404'), 'shell only on an asset 404')
  assert.ok(referral > fallback, 'referral cookie tail still runs on the final response')
  assert.match(catchAll, /c\.json\(\{ error: 'Not found' \}, 404/)
})

test('wrangler: platform SPA fallback off in production and staging', () => {
  const wrangler = readFileSync(path.join(root, 'wrangler.toml'), 'utf8')
  assert.equal((wrangler.match(/not_found_handling = "none"/g) || []).length, 2)
  assert.equal(wrangler.includes('single-page-application'), false)
  assert.equal((wrangler.match(/run_worker_first = true/g) || []).length, 2)
  assert.equal((wrangler.match(/html_handling = "auto-trailing-slash"/g) || []).length, 2)
})
