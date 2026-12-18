import assert from 'node:assert/strict'
import test from 'node:test'
import { csrfRequestAllowed } from './middleware/csrf'
import { canonicalRedirect } from './services/origin'
import { matchesFileSignature } from './services/storage'
import { verifyWebhook } from './services/stripe'

test('CSRF permits safe and same-origin requests', () => {
  assert.equal(csrfRequestAllowed(new Request('https://www.workinpros.com/api/me')), true)
  assert.equal(csrfRequestAllowed(new Request('https://www.workinpros.com/api/me', {
    method: 'POST',
    headers: { Origin: 'https://www.workinpros.com' },
  })), true)
})

test('CSRF still allows missing Origin (native / curl) without Fetch-Site', () => {
  assert.equal(csrfRequestAllowed(new Request('https://www.workinpros.com/api/auth/logout', {
    method: 'POST',
  })), true)
})

test('CSRF blocks foreign and malformed origins', () => {
  assert.equal(csrfRequestAllowed(new Request('https://www.workinpros.com/api/me', {
    method: 'POST',
    headers: { Origin: 'https://attacker.example' },
  })), false)
  assert.equal(csrfRequestAllowed(new Request('https://www.workinpros.com/api/me', {
    method: 'DELETE',
    headers: { 'Sec-Fetch-Site': 'cross-site' },
  })), false)
})

test('CSRF allows configured preview origins only when an allowlist is provided', () => {
  const allow = 'https://workinpros-preview.netlify.app,https://staging--workinpros-preview.netlify.app,https://deploy-preview-*--workinpros-preview.netlify.app'
  const url = 'https://workinpros-staging.propertypros.workers.dev/api/me'
  const post = (origin: string, list?: string) => csrfRequestAllowed(new Request(url, {
    method: 'POST',
    headers: { Origin: origin },
  }), list)
  // The three Netlify preview shapes Kev's previews use:
  assert.equal(post('https://workinpros-preview.netlify.app', allow), true)
  assert.equal(post('https://staging--workinpros-preview.netlify.app', allow), true)
  assert.equal(post('https://deploy-preview-42--workinpros-preview.netlify.app', allow), true)
  // Lookalikes and the wildcard's empty match stay blocked:
  assert.equal(post('https://deploy-preview---workinpros-preview.netlify.app', allow), false)
  assert.equal(post('https://deploy-preview-42--workinpros-preview.netlify.app.evil.example', allow), false)
  assert.equal(post('https://evil--workinpros-preview.netlify.app', allow), false)
  assert.equal(post('https://attacker.example', allow), false)
  // Without the allowlist (production), the same origins stay blocked:
  assert.equal(post('https://workinpros-preview.netlify.app'), false)
  assert.equal(post('https://deploy-preview-42--workinpros-preview.netlify.app'), false)
})

test('canonical redirect forces HTTPS and www while preserving path/query', () => {
  const env = { WORKER_ENV: 'production', PUBLIC_ORIGIN: 'https://www.workinpros.com' } as any
  const response = canonicalRedirect(new Request('http://workinpros.com/login?next=%2Fsettings'), env)
  assert.equal(response?.status, 301)
  assert.equal(response?.headers.get('location'), 'https://www.workinpros.com/login?next=%2Fsettings')
  assert.equal(canonicalRedirect(new Request('https://www.workinpros.com/'), env), null)
})

test('upload signatures accept matching content and reject spoofed MIME', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const pdf = new TextEncoder().encode('%PDF-1.7')
  const html = new TextEncoder().encode('<script>alert(1)</script>')
  assert.equal(matchesFileSignature('image/png', png), true)
  assert.equal(matchesFileSignature('application/pdf', pdf), true)
  assert.equal(matchesFileSignature('image/png', html), false)
  assert.equal(matchesFileSignature('application/pdf', html), false)
})

test('Stripe webhook verification accepts only a current valid signature', async () => {
  const secret = 'whsec_security_regression'
  const payload = JSON.stringify({ id: 'evt_test', type: 'customer.subscription.updated' })
  const timestamp = Math.floor(Date.now() / 1000)
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const raw = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${timestamp}.${payload}`),
  )
  const signature = [...new Uint8Array(raw)].map((b) => b.toString(16).padStart(2, '0')).join('')
  const env = { STRIPE_WEBHOOK_SECRET: secret } as any

  assert.equal(await verifyWebhook(env, payload, `t=${timestamp},v1=${signature}`), true)
  assert.equal(await verifyWebhook(env, payload + 'x', `t=${timestamp},v1=${signature}`), false)
  assert.equal(await verifyWebhook(env, payload, `t=${timestamp - 301},v1=${signature}`), false)
})
