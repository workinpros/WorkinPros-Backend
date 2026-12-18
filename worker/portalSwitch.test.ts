// Dec 13 portal switch: one D1 batch rotates the session and moves
// this install\'s push row; soft rate-limit caps stop making the
// person wait on KV\'s central write, credential caps still do.
import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rotateSession } from './db/queries'
import { rateLimit } from './middleware/rateLimit'
import type { D1Database } from '@cloudflare/workers-types'

function d1(sqlite: DatabaseSync, calls: string[]): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            sql,
            args,
            async run() {
              calls.push('run')
              sqlite.prepare(sql).run(...args)
              return { meta: { changes: 0 } }
            },
          }
        },
      }
    },
    async batch(statements: Array<{ sql: string; args: SQLInputValue[] }>) {
      calls.push('batch:' + statements.length)
      sqlite.exec('BEGIN')
      try {
        for (const statement of statements) sqlite.prepare(statement.sql).run(...statement.args)
        sqlite.exec('COMMIT')
      } catch (error) {
        sqlite.exec('ROLLBACK')
        throw error
      }
      return []
    },
  } as unknown as D1Database
}

function seed() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL, user_agent TEXT, ip TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-13'
    );
    CREATE TABLE push_devices (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token TEXT NOT NULL,
      platform TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(user_id, token)
    );
    INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ('s1', 'pro-a', 'old-hash', '2027-01-01');
    INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ('s2', 'pro-a', 'other-phone', '2027-01-01');
    INSERT INTO push_devices VALUES ('d1', 'pro-a', 'ExponentPushToken[phone]', 'ios', 't', 't');
    INSERT INTO push_devices VALUES ('d2', 'pro-a', 'ExponentPushToken[tablet]', 'ios', 't', 't');
  `)
  return sqlite
}

test('one batch revokes the old session, issues the new one, and moves only this device', async () => {
  const sqlite = seed()
  const calls: string[] = []
  await rotateSession(d1(sqlite, calls), {
    oldTokenHash: 'old-hash',
    userId: 'realtor-a',
    tokenHash: 'new-hash',
    expiresAt: '2027-01-08',
    meta: { userAgent: 'app', ip: null },
    pushToken: 'ExponentPushToken[phone]',
    pushPlatform: 'ios',
  })
  assert.deepEqual(calls, ['batch:4'])
  assert.deepEqual(
    sqlite.prepare('SELECT user_id, token_hash FROM sessions ORDER BY token_hash').all().map((r) => ({ ...r })),
    [
      { user_id: 'realtor-a', token_hash: 'new-hash' },
      { user_id: 'pro-a', token_hash: 'other-phone' },
    ],
  )
  assert.deepEqual(
    sqlite.prepare('SELECT user_id, token FROM push_devices ORDER BY token').all().map((r) => ({ ...r })),
    [
      { user_id: 'realtor-a', token: 'ExponentPushToken[phone]' },
      { user_id: 'pro-a', token: 'ExponentPushToken[tablet]' },
    ],
  )
})

test('without a push token (the website) the session alone rotates', async () => {
  const sqlite = seed()
  const calls: string[] = []
  await rotateSession(d1(sqlite, calls), {
    oldTokenHash: 'old-hash', userId: 'realtor-a', tokenHash: 'new-hash', expiresAt: '2027-01-08',
  })
  assert.deepEqual(calls, ['batch:2'])
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM push_devices WHERE user_id = ?').get('pro-a')?.n, 2)
})

test('a soft cap answers before its KV write lands; a credential cap waits', async () => {
  const run = async (backgroundWrite: boolean) => {
    let release = () => {}
    const put = new Promise<void>((resolve) => { release = resolve })
    const waited: Promise<unknown>[] = []
    let nextRan = false
    const c: any = {
      env: { RATE_LIMIT: { get: async () => null, put: () => put } },
      req: { header: () => '203.0.113.9', path: '/api/auth/switch' },
      header: () => {},
      json: (body: unknown, status: number) => ({ body, status }),
      executionCtx: { waitUntil: (p: Promise<unknown>) => waited.push(p) },
    }
    const handler = rateLimit({ max: 10, windowMs: 60_000, key: backgroundWrite ? 'soft' : 'hard', backgroundWrite })
    const done = handler(c, async () => { nextRan = true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const before = nextRan
    release()
    await done
    return { before, after: nextRan, waited: waited.length }
  }
  assert.deepEqual(await run(true), { before: true, after: true, waited: 1 })
  assert.deepEqual(await run(false), { before: false, after: true, waited: 0 })
})

test('only the soft caps write in the background, and the switch validates the token', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const auth = readFileSync(join(here, 'routes/auth.ts'), 'utf8')
  const index = readFileSync(join(here, 'index.ts'), 'utf8')
  assert.equal((auth.match(/backgroundWrite: true/g) || []).length, 1)
  assert.match(auth, /key: 'switch-role', backgroundWrite: true/)
  assert.match(index, /key: 'auth-global', backgroundWrite: true/)
  // Credential routes keep the awaited write.
  assert.equal(/key: '(login|forgot|add-role)'[^)]*backgroundWrite/.test(auth), false)
  assert.match(auth, /ExponentPushToken/)
  assert.equal((auth.match(/await rotateSession/g) || []).length, 2)
})
