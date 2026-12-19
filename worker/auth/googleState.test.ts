import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Env } from '../types'
import { readGoogleState, signGoogleState } from './googleState'
import { signAppleState } from './apple'

const env = { SESSION_HMAC_KEY: 'test-google-state-key', WORKER_ENV: 'production' } as unknown as Env

test('signGoogleState round-trips nonce, role and mode', async () => {
  const token = await signGoogleState(env, { n: 'nonce-123', r: 'realtor', m: 'signup' })
  const read = await readGoogleState(env, token)
  assert.equal(read?.n, 'nonce-123')
  assert.equal(read?.r, 'realtor')
  assert.equal(read?.m, 'signup')
})

test('a tampered role or mode invalidates the state', async () => {
  const token = await signGoogleState(env, { n: 'nonce-123', r: 'none', m: 'login' })
  const [data, sig] = token.split('.')
  const parsed = JSON.parse(new TextDecoder().decode(
    Uint8Array.from(atob(data.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)),
  ))
  parsed.r = 'realtor'
  parsed.m = 'signup'
  const forgedData = btoa(JSON.stringify(parsed)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  assert.equal(await readGoogleState(env, `${forgedData}.${sig}`), null)
  // The old unsigned format is not accepted either.
  assert.equal(await readGoogleState(env, 'nonce-123.realtor.signup'), null)
  assert.equal(await readGoogleState(env, 'garbage'), null)
  assert.equal(await readGoogleState(env, ''), null)
})

test('wrong secret and stale states are rejected', async () => {
  const token = await signGoogleState(env, { n: 'n1', r: 'pro', m: 'signup' })
  const other = { SESSION_HMAC_KEY: 'a-different-key', WORKER_ENV: 'production' } as unknown as Env
  assert.equal(await readGoogleState(other, token), null)
  assert.equal(await readGoogleState(env, token, -1), null)
})

test('an Apple state signature cannot be replayed as a Google state', async () => {
  const appleToken = await signAppleState(env, { r: 'pro', m: 'signup', next: '', ref: '', legal: '' })
  assert.equal(await readGoogleState(env, appleToken), null)
})
