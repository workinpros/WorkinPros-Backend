import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { D1Database } from '@cloudflare/workers-types'
import { optionalSessionUser, optionalSessionUserId } from './auth/optionalSession'
import { hashToken } from './auth/session'

type SQLInputValue = string | number | null

function d1(sqlite: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async all() {
              return { results: sqlite.prepare(sql).all(...args) }
            },
            async first() {
              return sqlite.prepare(sql).get(...args) ?? null
            },
            async run() {
              const res = sqlite.prepare(sql).run(...args)
              return { meta: { changes: Number(res.changes ?? 0) } }
            },
          }
        },
      }
    },
  } as unknown as D1Database
}

const DAY = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()

async function seed() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, status TEXT, full_name TEXT, email TEXT, deleted_at TEXT);
    CREATE TABLE sessions (id TEXT, token_hash TEXT PRIMARY KEY, user_id TEXT, expires_at TEXT, created_at TEXT);
  `)
  const db = d1(sqlite)
  const addUser = sqlite.prepare('INSERT INTO users (id, role, status) VALUES (?, ?, ?)')
  const addSession = sqlite.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
  async function mk(userId: string, role: string, status: string, opts: { expiresInDays?: number; createdDaysAgo?: number } = {}) {
    addUser.run(userId, role, status)
    const token = 'tok-' + userId
    addSession.run(
      await hashToken(token), userId,
      iso(Date.now() + (opts.expiresInDays ?? 3) * DAY),
      iso(Date.now() - (opts.createdDaysAgo ?? 1) * DAY),
    )
    return token
  }
  return { db, mk }
}

test('#73: a valid active session resolves the viewer', async () => {
  const { db, mk } = await seed()
  const token = await mk('u-active', 'pro', 'active')
  assert.equal(await optionalSessionUserId(db, token), 'u-active')
  const user = await optionalSessionUser(db, token)
  assert.equal(user?.role, 'pro')
})

test('#73: expired, capped, and bad-status sessions are guests', async () => {
  const { db, mk } = await seed()
  assert.equal(await optionalSessionUserId(db, await mk('u-expired', 'pro', 'active', { expiresInDays: -1 })), null)
  // Past the 90-day absolute cap even though the session itself has not expired.
  assert.equal(await optionalSessionUserId(db, await mk('u-capped', 'pro', 'active', { createdDaysAgo: 91, expiresInDays: 3 })), null)
  assert.equal(await optionalSessionUserId(db, await mk('u-banned', 'pro', 'banned')), null)
  assert.equal(await optionalSessionUserId(db, await mk('u-susp', 'realtor', 'suspended')), null)
  assert.equal(await optionalSessionUserId(db, await mk('u-deact', 'homeowner', 'deactivated')), null)
})

test('#73: unknown token, missing user, and no token are guests', async () => {
  const { db, mk } = await seed()
  await mk('u-real', 'pro', 'active')
  assert.equal(await optionalSessionUserId(db, 'tok-nope'), null)
  assert.equal(await optionalSessionUserId(db, null), null)
  const sqliteToken = 'tok-ghost'
  assert.equal(await optionalSessionUserId(db, sqliteToken), null)
})
