import assert from 'node:assert/strict'
import test from 'node:test'
import {
  androidAssetLinks,
  appleAppSiteAssociation,
  associationJson,
} from './services/appLinks'
import { canonicalRedirect } from './services/origin'

const env = { WORKER_ENV: 'production', PUBLIC_ORIGIN: 'https://www.workinpros.com' } as any
const SHA = `${'AB:'.repeat(31)}AB`

test('association paths are served on apex and www, and other apex pages still redirect', () => {
  for (const path of ['/.well-known/apple-app-site-association', '/.well-known/assetlinks.json']) {
    assert.equal(canonicalRedirect(new Request(`https://workinpros.com${path}`), env), null, path)
    assert.equal(canonicalRedirect(new Request(`https://www.workinpros.com${path}`), env), null, path)
    assert.equal(canonicalRedirect(new Request(`http://workinpros.com${path}`), env), null, path)
  }

  const login = canonicalRedirect(new Request('https://workinpros.com/login'), env)
  assert.equal(login?.status, 301)
  assert.equal(login?.headers.get('location'), 'https://www.workinpros.com/login')

  const home = canonicalRedirect(new Request('https://workinpros.com/'), env)
  assert.equal(home?.status, 301)
  assert.equal(home?.headers.get('location'), 'https://www.workinpros.com/')

  const other = canonicalRedirect(new Request('https://workinpros.com/.well-known/security.txt'), env)
  assert.equal(other?.status, 301)
  assert.equal(other?.headers.get('location'), 'https://www.workinpros.com/.well-known/security.txt')
})

test('association JSON uses a real Team ID and SHA-256, never a placeholder', async () => {
  const missing = appleAppSiteAssociation('')
  assert.deepEqual(missing.applinks.details, [])
  assert.equal(JSON.stringify(missing).includes('TEAMID'), false)
  assert.equal(appleAppSiteAssociation('TEAMID').applinks.details.length, 0)

  const ready = appleAppSiteAssociation('AB12CD34EF')
  assert.equal(ready.applinks.details[0].appID, 'AB12CD34EF.com.workinpros.app')
  assert.ok(ready.applinks.details[0].paths.includes('/pro'))
  assert.ok(ready.applinks.details[0].paths.includes('/pro/*'))
  assert.ok(ready.applinks.details[0].paths.includes('/realtor'))
  assert.ok(ready.applinks.details[0].paths.includes('/property-owner-projects'))
  assert.ok(ready.applinks.details[0].paths.includes('/reset-password'))
  // p383: exact /signup so a scanned affiliate QR opens the installed
  // app; /signup/complete is a website page, never claimed.
  assert.ok(ready.applinks.details[0].paths.includes('/signup'))
  assert.equal(ready.applinks.details[0].paths.some((p) => p.startsWith('/signup/')), false)
  assert.ok(ready.applinks.details[0].paths.includes('/login'))
  // p478 (#5): the email-linked pages the app already routes are
  // claimed, so their links open the app instead of the website.
  const claimed: readonly string[] = ready.applinks.details[0].paths
  for (const p of ['/realtor-clients', '/realtor-transactions', '/property-owner-dashboard', '/dashboard', '/realtor-dashboard', '/notification-preferences']) {
    assert.ok(claimed.includes(p), p)
  }
  // /pricing and /signup/complete stay website-only on purpose.
  assert.equal(claimed.includes('/pricing'), false)
  assert.equal(claimed.includes('/signup/complete'), false)

  const apple = associationJson(ready)
  assert.equal(apple.headers.get('content-type'), 'application/json')
  assert.deepEqual(await apple.json(), ready)

  assert.deepEqual(androidAssetLinks(''), [])
  assert.deepEqual(androidAssetLinks('REPLACE_WITH_PLAY_APP_SIGNING_SHA256'), [])
  const links = androidAssetLinks(` ${SHA.toLowerCase()} , not-a-fingerprint `)
  assert.deepEqual(links[0].target.sha256_cert_fingerprints, [SHA])
  assert.equal(links[0].target.package_name, 'com.workinpros.app')

  const android = associationJson(links)
  assert.equal(android.headers.get('content-type'), 'application/json')
  assert.deepEqual(await android.json(), links)
  assert.equal(JSON.stringify(links).includes('REPLACE_WITH'), false)
})
