import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { rateLimit } from './middleware/rateLimit'

const env = {
  DB: {
    prepare() {
      return {
        bind() {
          return { async run() { return { meta: { changes: 1 } } } }
        },
      }
    },
  },
} as any

function app(perAccount: boolean) {
  const a = new Hono<{ Bindings: any; Variables: { userId: string } }>()
  a.use('*', async (c, next) => {
    const uid = c.req.header('x-test-user')
    if (uid) c.set('userId', uid)
    await next()
  })
  a.get('/x', rateLimit({ max: 2, windowMs: 60_000, key: 'test-acct', perAccount }), (c) => c.json({ ok: true }))
  return a
}

const req = (a: any, user: string | undefined, ip: string) =>
  a.request('http://t/x', {
    headers: {
      ...(user ? { 'x-test-user': user } : {}),
      'CF-Connecting-IP': ip,
    },
  }, env)

test('#176: per-account buckets follow the account across IPs', async () => {
  const a = app(true)
  assert.equal((await req(a, 'user-1', '10.0.0.1')).status, 200)
  assert.equal((await req(a, 'user-1', '10.0.0.2')).status, 200)
  assert.equal((await req(a, 'user-1', '10.0.0.3')).status, 429)
  assert.equal((await req(a, 'user-2', '10.0.0.1')).status, 200)
})

test('#176: without a session the bucket stays per-IP', async () => {
  const a = app(true)
  assert.equal((await req(a, undefined, '10.9.9.9')).status, 200)
  assert.equal((await req(a, undefined, '10.9.9.9')).status, 200)
  assert.equal((await req(a, undefined, '10.9.9.9')).status, 429)
  assert.equal((await req(a, undefined, '10.9.9.8')).status, 200)
})

test('#176: per-IP doors (no perAccount flag) are unchanged', async () => {
  const a = app(false)
  assert.equal((await req(a, 'user-1', '10.1.1.1')).status, 200)
  assert.equal((await req(a, 'user-2', '10.1.1.1')).status, 200)
  assert.equal((await req(a, 'user-3', '10.1.1.1')).status, 429)
})
