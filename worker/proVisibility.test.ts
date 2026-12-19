import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isProDirectoryListed } from './services/proVisibility'

const LISTED = {
  visibility: 'live',
  categories: ['Plumbing'],
  businessName: 'Brockton Roof Pros',
  fullName: 'Jordan Lee',
  serviceAreaZip: '02301',
  accountStatus: 'active',
  stripeLive: false,
  subscriptionStatus: null,
  bio: 'Local roofing crew.',
}

test('a hidden pro is not publicly listed', () => {
  assert.equal(isProDirectoryListed({ ...LISTED, visibility: 'hidden' }), false)
})

test('a visible complete pro is listed when Stripe is not gating the directory', () => {
  assert.equal(isProDirectoryListed(LISTED), true)
})

test('dashboard, settings, and the public directory share one listed flag', () => {
  const hidden = isProDirectoryListed({ ...LISTED, visibility: 'hidden' })
  const visible = isProDirectoryListed(LISTED)
  assert.equal(hidden, false)
  assert.equal(visible, true)
  // Live Stripe: an unpaid pro is hidden from discovery even if the toggle is live.
  assert.equal(isProDirectoryListed({
    ...LISTED,
    stripeLive: true,
    subscriptionStatus: 'canceled',
  }), false)
  assert.equal(isProDirectoryListed({
    ...LISTED,
    stripeLive: true,
    subscriptionStatus: 'active',
  }), true)
  assert.equal(isProDirectoryListed({
    ...LISTED,
    stripeLive: true,
    subscriptionStatus: 'trialing',
  }), true)
})

test('incomplete profiles stay out of the public directory', () => {
  assert.equal(isProDirectoryListed({ ...LISTED, categories: [] }), false)
  assert.equal(isProDirectoryListed({ ...LISTED, businessName: ' ', fullName: '' }), false)
  assert.equal(isProDirectoryListed({ ...LISTED, serviceAreaZip: '023' }), false)
})

test('obvious QA fixture names are not public listings', () => {
  assert.equal(isProDirectoryListed({ ...LISTED, businessName: 'Pay Plumbing' }), false)
  assert.equal(isProDirectoryListed({ ...LISTED, businessName: 'gjhgjh' }), false)
})

test('#102: fixture detection keys on the account email, not name words', () => {
  // A test-domain account is a fixture whatever its business is called.
  assert.equal(isProDirectoryListed({ ...LISTED, businessName: 'Verify Plumbing', email: 'qa@example.invalid' }), false)
  assert.equal(isProDirectoryListed({ ...LISTED, businessName: 'Smoke Plumbing', email: 'smoke@workinpros.demo' }), false)
  // A real business whose name contains verify / smoke stays listed.
  assert.equal(isProDirectoryListed({ ...LISTED, businessName: 'Verify Plumbing', email: 'owner@verifyplumbing.com' }), true)
  assert.equal(isProDirectoryListed({ ...LISTED, businessName: 'Smoke Plumbing', email: 'smokeplumbing@gmail.com' }), true)
  assert.equal(isProDirectoryListed({ ...LISTED, businessName: 'Verify Plumbing' }), true)
})

test('add-role mints a representative account and still rejects admin', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(path.join(here, 'routes/auth.ts'), 'utf8')
  const start = src.indexOf("authRouter.post('/add-role'")
  const end = src.indexOf("authRouter.post('/bootstrap'")
  assert.ok(start > 0 && end > start)
  const block = src.slice(start, end)
  assert.match(block, /isPublicRegisterRole\(role\)/)
  assert.doesNotMatch(block, /VALID_ROLES\.includes\(role\)/)
  assert.match(block, /role === 'representative'/)
  assert.match(block, /insertRepresentative/)
  assert.match(block, /me\.role === 'admin'/)
})

test('GET /pros/:id lets a quoting homeowner open a hidden pro via Bearer session', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(path.join(here, 'routes/pros.ts'), 'utf8')
  const start = src.indexOf("prosRouter.get('/pros/:id'")
  assert.ok(start > 0)
  const block = src.slice(start, src.indexOf('prosRouter.', start + 1) > start ? src.indexOf('prosRouter.', start + 1) : src.length)
  assert.match(block, /usersHaveJobRelationship/)
  assert.match(block, /isProDirectoryListed/)
  assert.match(src, /readSessionToken\(c\)/)
  assert.doesNotMatch(src, /readSessionCookie\(c\)/)
})

test('public terms do not include the internal attorney-review note', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(path.join(here, '../frontend/src/lib/i18n/bundles/legal.ts'), 'utf8')
  assert.equal(src.includes('qualified attorney should review'), false)
  assert.equal(src.includes('broad commercial launch'), false)
})
