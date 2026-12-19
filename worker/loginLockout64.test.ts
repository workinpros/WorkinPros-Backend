import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LOGIN_LOCK_MAX_FAILURES, LOGIN_LOCK_WINDOW_MS, LOGIN_LOCK_DURATION_MS,
  getLoginLockUntil, recordLoginFailure, clearLoginFailures,
} from './auth/loginLockout'

// In-memory stand-in for the rate_limit_buckets table, emulating the
// exact upsert semantics the lockout helpers rely on.
function fakeDb() {
  const rows = new Map<string, { count: number; reset_at: number }>()
  const db: any = {
    prepare(sql: string) {
      let bound: any[] = []
      const stmt: any = {
        bind(...args: any[]) { bound = args; return stmt },
        async first() {
          if (sql.includes('RETURNING count, reset_at')) {
            const [id, resetAt, nowMs] = bound
            const cur = rows.get(id)
            if (!cur || cur.reset_at <= nowMs) rows.set(id, { count: 1, reset_at: resetAt })
            else rows.set(id, { count: cur.count + 1, reset_at: cur.reset_at })
            return { ...rows.get(id) }
          }
          if (sql.includes('SELECT reset_at FROM rate_limit_buckets')) {
            const cur = rows.get(bound[0])
            return cur ? { reset_at: cur.reset_at } : null
          }
          return null
        },
        async run() {
          if (sql.includes('ON CONFLICT(id) DO UPDATE SET count = 1')) {
            rows.set(bound[0], { count: 1, reset_at: bound[1] })
            return { meta: { changes: 1 } }
          }
          if (sql.includes('DELETE FROM rate_limit_buckets')) {
            for (const id of bound) rows.delete(id)
            return { meta: { changes: 1 } }
          }
          return { meta: { changes: 0 } }
        },
      }
      return stmt
    },
  }
  return { db, rows }
}

const T0 = 1_700_000_000_000
const EMAIL = 'person@example.com'

test('#64: the approved numbers are 10 tries and a 15-minute lock', () => {
  assert.equal(LOGIN_LOCK_MAX_FAILURES, 10)
  assert.equal(LOGIN_LOCK_DURATION_MS, 15 * 60 * 1000)
  assert.equal(LOGIN_LOCK_WINDOW_MS, 15 * 60 * 1000)
})

test('#64: nine wrong tries do not lock; the tenth locks for 15 minutes', async () => {
  const { db } = fakeDb()
  for (let i = 1; i <= 9; i++) {
    const r = await recordLoginFailure(db, EMAIL, T0 + i * 1000)
    assert.equal(r.count, i)
    assert.equal(r.lockedUntil, null)
    assert.equal(await getLoginLockUntil(db, EMAIL, T0 + i * 1000), null)
  }
  const tenth = await recordLoginFailure(db, EMAIL, T0 + 10_000)
  assert.equal(tenth.count, 10)
  assert.equal(tenth.lockedUntil, T0 + 10_000 + LOGIN_LOCK_DURATION_MS)
  assert.equal(await getLoginLockUntil(db, EMAIL, T0 + 10_000), T0 + 10_000 + LOGIN_LOCK_DURATION_MS)
})

test('#64: the lock expires on its own — expiry math, no waiting', async () => {
  const { db } = fakeDb()
  for (let i = 0; i < 10; i++) await recordLoginFailure(db, EMAIL, T0)
  const until = await getLoginLockUntil(db, EMAIL, T0)
  assert.equal(until, T0 + LOGIN_LOCK_DURATION_MS)
  // One ms before expiry: still locked. At expiry: open again.
  assert.equal(await getLoginLockUntil(db, EMAIL, T0 + LOGIN_LOCK_DURATION_MS - 1), until)
  assert.equal(await getLoginLockUntil(db, EMAIL, T0 + LOGIN_LOCK_DURATION_MS), null)
})

test('#64: a correct password (clear) wipes the failures and the lock', async () => {
  const { db, rows } = fakeDb()
  for (let i = 0; i < 10; i++) await recordLoginFailure(db, EMAIL, T0)
  assert.notEqual(await getLoginLockUntil(db, EMAIL, T0), null)
  await clearLoginFailures(db, EMAIL)
  assert.equal(await getLoginLockUntil(db, EMAIL, T0), null)
  assert.equal(rows.size, 0)
  // And the count restarts from zero afterwards.
  const r = await recordLoginFailure(db, EMAIL, T0 + 1000)
  assert.equal(r.count, 1)
  assert.equal(r.lockedUntil, null)
})

test('#64: failures older than the window stop counting', async () => {
  const { db } = fakeDb()
  for (let i = 0; i < 9; i++) await recordLoginFailure(db, EMAIL, T0)
  const later = T0 + LOGIN_LOCK_WINDOW_MS + 1
  const r = await recordLoginFailure(db, EMAIL, later)
  assert.equal(r.count, 1)
  assert.equal(r.lockedUntil, null)
})

test('#64: one email\u2019s lock does not touch another email', async () => {
  const { db } = fakeDb()
  for (let i = 0; i < 10; i++) await recordLoginFailure(db, EMAIL, T0)
  assert.equal(await getLoginLockUntil(db, 'other@example.com', T0), null)
})

test('#64: the login route checks the lock before the password and counts misses', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'routes/auth.ts'), 'utf8')
  assert.match(src, /from '..\/auth\/loginLockout'/)
  const lockCheck = src.indexOf('getLoginLockUntil')
  const verify = src.indexOf("verifyPassword(String(password ?? '')")
  assert.ok(lockCheck > 0 && verify > lockCheck, 'lock is checked before password verification')
  assert.match(src, /account_locked/)
  assert.match(src, /recordLoginFailure\(c\.env\.DB, emailNorm/)
  assert.match(src, /clearLoginFailures\(c\.env\.DB, emailNorm\)/)
})
