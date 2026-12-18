import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appleAudiences, appleNativeConfigured, appleWebConfigured, parseAppleFullName,
  parseAppleUserForm, readAppleState, signAppleState, verifyAppleJwt,
} from './apple'

test('appleAudiences includes Services ID + bundle id', () => {
  const ids = appleAudiences({
    APPLE_CLIENT_ID: 'com.workinpros.web',
    APPLE_BUNDLE_ID: 'com.workinpros.app',
  } as any)
  assert.deepEqual(ids, ['com.workinpros.web', 'com.workinpros.app'])
})

test('appleWebConfigured is true only with a Services ID', () => {
  assert.equal(appleWebConfigured({} as any), false)
  assert.equal(appleWebConfigured({ APPLE_BUNDLE_ID: 'com.workinpros.app' } as any), false)
  assert.equal(appleWebConfigured({ APPLE_CLIENT_ID: 'com.workinpros.web' } as any), true)
})

test('appleNativeConfigured uses the official bundle id by default', () => {
  assert.equal(appleNativeConfigured({} as any), true)
  assert.equal(appleNativeConfigured({ APPLE_BUNDLE_ID: 'com.workinpros.app' } as any), true)
})

test('signAppleState round-trips and rejects tampering', async () => {
  const env = { SESSION_HMAC_KEY: 'test-hmac-key-for-apple-state', WORKER_ENV: 'local' } as any
  const token = await signAppleState(env, {
    r: 'homeowner', m: 'signup', next: '/billing', ref: 'ABC', legal: '2026-08-11',
  })
  const parsed = await readAppleState(env, token)
  assert.ok(parsed)
  assert.equal(parsed!.r, 'homeowner')
  assert.equal(parsed!.m, 'signup')
  assert.equal(parsed!.next, '/billing')
  assert.equal(parsed!.ref, 'ABC')
  const bad = await readAppleState(env, token.slice(0, -2) + 'ff')
  assert.equal(bad, null)
})

test('parseAppleFullName and user form accept first-auth payloads', () => {
  assert.equal(parseAppleFullName({ givenName: 'Ada', familyName: 'Lovelace' }), 'Ada Lovelace')
  assert.deepEqual(
    parseAppleUserForm('{"name":{"firstName":"Ada","lastName":"Lovelace"},"email":"ada@example.com"}'),
    { email: 'ada@example.com', name: 'Ada Lovelace' },
  )
})

test('verifyAppleJwt accepts a locally signed ES256 token', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as unknown as { publicKey: CryptoKey; privateKey: CryptoKey }
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey) as JsonWebKey
  const now = Math.floor(Date.now() / 1000)
  const header = { alg: 'ES256', kid: 'test-kid' }
  const payload = {
    iss: 'https://appleid.apple.com',
    aud: 'com.workinpros.app',
    sub: '001234.abcdef',
    email: 'ada@example.com',
    email_verified: 'true',
    exp: now + 600,
    iat: now,
  }
  const enc = new TextEncoder()
  const b64 = (obj: object) => {
    const json = JSON.stringify(obj)
    let s = ''
    for (const b of enc.encode(json)) s += String.fromCharCode(b)
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
  }
  const h = b64(header)
  const p = b64(payload)
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, enc.encode(`${h}.${p}`)))
  let sigB64 = ''
  for (const b of sig) sigB64 += String.fromCharCode(b)
  const token = `${h}.${p}.${btoa(sigB64).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')}`
  const profile = await verifyAppleJwt(token, ['com.workinpros.app'], [{
    kty: 'EC', kid: 'test-kid', crv: 'P-256', x: jwk.x!, y: jwk.y!,
  }])
  assert.equal(profile.sub, '001234.abcdef')
  assert.equal(profile.email, 'ada@example.com')
  assert.equal(profile.email_verified, true)
})

test('verifyAppleJwt accepts a locally signed RS256 token like Apple issues', async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  ) as unknown as { publicKey: CryptoKey; privateKey: CryptoKey }
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey) as JsonWebKey
  const now = Math.floor(Date.now() / 1000)
  const header = { alg: 'RS256', kid: 'apple-rsa' }
  const payload = {
    iss: 'https://appleid.apple.com',
    aud: 'com.workinpros.app',
    sub: '001234.abcdef',
    email: 'ada@privaterelay.appleid.com',
    email_verified: 'true',
    exp: now + 600,
    iat: now,
  }
  const enc = new TextEncoder()
  const b64 = (obj: object) => {
    const json = JSON.stringify(obj)
    let s = ''
    for (const b of enc.encode(json)) s += String.fromCharCode(b)
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
  }
  const h = b64(header)
  const p = b64(payload)
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, enc.encode(`${h}.${p}`)))
  let sigB64 = ''
  for (const b of sig) sigB64 += String.fromCharCode(b)
  const token = `${h}.${p}.${btoa(sigB64).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')}`
  const profile = await verifyAppleJwt(token, ['com.workinpros.app'], [{
    kty: 'RSA', kid: 'apple-rsa', alg: 'RS256', n: jwk.n!, e: jwk.e!,
  }])
  assert.equal(profile.sub, '001234.abcdef')
  assert.equal(profile.email, 'ada@privaterelay.appleid.com')
})

test('verifyAppleJwt rejects a foreign audience', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as unknown as { publicKey: CryptoKey; privateKey: CryptoKey }
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey) as JsonWebKey
  const now = Math.floor(Date.now() / 1000)
  const enc = new TextEncoder()
  const b64 = (obj: object) => {
    const json = JSON.stringify(obj)
    let s = ''
    for (const b of enc.encode(json)) s += String.fromCharCode(b)
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
  }
  const h = b64({ alg: 'ES256', kid: 'k' })
  const p = b64({
    iss: 'https://appleid.apple.com', aud: 'com.other.app', sub: 'x', exp: now + 600,
  })
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, enc.encode(`${h}.${p}`)))
  let sigB64 = ''
  for (const b of sig) sigB64 += String.fromCharCode(b)
  const token = `${h}.${p}.${btoa(sigB64).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')}`
  await assert.rejects(
    () => verifyAppleJwt(token, ['com.workinpros.app'], [{ kty: 'EC', kid: 'k', crv: 'P-256', x: jwk.x!, y: jwk.y! }]),
    /not issued/,
  )
})
