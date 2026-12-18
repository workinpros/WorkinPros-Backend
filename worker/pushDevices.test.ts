import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { upsertPushDevice } from './db/queries'
import type { D1Database } from '@cloudflare/workers-types'

function d1(sqlite: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            sql,
            args,
            async run() {
              await Promise.resolve()
              sqlite.prepare(sql).run(...args)
              return { meta: { changes: 0 } }
            },
          }
        },
      }
    },
    async batch(statements: Array<{ sql: string; args: SQLInputValue[] }>) {
      sqlite.exec('BEGIN')
      try {
        for (const statement of statements) {
          sqlite.prepare(statement.sql).run(...statement.args)
        }
        sqlite.exec('COMMIT')
      } catch (error) {
        sqlite.exec('ROLLBACK')
        throw error
      }
      return []
    },
  } as unknown as D1Database
}

function rowsOf(sqlite: DatabaseSync) {
  return sqlite.prepare('SELECT user_id, token, platform FROM push_devices ORDER BY user_id, token').all().map((row) => ({ ...row }))
}

function seed() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE push_devices (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token TEXT NOT NULL,
      platform TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, token)
    );
  `)
  return sqlite
}

test('registering a push token removes it from every other account', async () => {
  const sqlite = seed()
  const db = d1(sqlite)
  await upsertPushDevice(db, 'user-a', 'ExponentPushToken[same]', 'ios')
  await upsertPushDevice(db, 'user-a', 'ExponentPushToken[other-device]', 'ios')
  await upsertPushDevice(db, 'user-b', 'ExponentPushToken[same]', 'android')

  assert.deepEqual(rowsOf(sqlite), [
    { user_id: 'user-a', token: 'ExponentPushToken[other-device]', platform: 'ios' },
    { user_id: 'user-b', token: 'ExponentPushToken[same]', platform: 'android' },
  ])
})

test('registering the same token again updates that account without duplicating it', async () => {
  const sqlite = seed()
  const db = d1(sqlite)
  await upsertPushDevice(db, 'user-a', 'ExponentPushToken[same]', 'ios')
  await upsertPushDevice(db, 'user-a', 'ExponentPushToken[same]', 'ios')
  assert.deepEqual(
    sqlite.prepare('SELECT user_id, token FROM push_devices').all().map((row) => ({ ...row })),
    [{ user_id: 'user-a', token: 'ExponentPushToken[same]' }],
  )
})

test('overlapping registrations leave one owner and keep the account\'s other device', async () => {
  const sqlite = seed()
  const db = d1(sqlite)
  await upsertPushDevice(db, 'user-a', 'ExponentPushToken[tablet]', 'ios')
  await Promise.all([
    upsertPushDevice(db, 'user-a', 'ExponentPushToken[phone]', 'ios'),
    upsertPushDevice(db, 'user-b', 'ExponentPushToken[phone]', 'android'),
  ])
  const rows = rowsOf(sqlite)
  assert.deepEqual(rows.filter((row) => row.token === 'ExponentPushToken[tablet]'), [
    { user_id: 'user-a', token: 'ExponentPushToken[tablet]', platform: 'ios' },
  ])
  const phone = rows.filter((row) => row.token === 'ExponentPushToken[phone]')
  assert.equal(phone.length, 1)
  assert.ok(phone[0].user_id === 'user-a' || phone[0].user_id === 'user-b')
})

test('a failed insert restores the previous owner', async () => {
  const sqlite = seed()
  sqlite.exec(`
    CREATE TABLE push_fail (armed INTEGER NOT NULL);
    INSERT INTO push_fail (armed) VALUES (0);
    CREATE TRIGGER push_fail_insert BEFORE INSERT ON push_devices
    WHEN (SELECT armed FROM push_fail) = 1
    BEGIN
      SELECT RAISE(ABORT, 'insert failed');
    END;
  `)
  const db = d1(sqlite)
  await upsertPushDevice(db, 'user-a', 'ExponentPushToken[same]', 'ios')
  sqlite.prepare('UPDATE push_fail SET armed = 1').run()
  await assert.rejects(() => upsertPushDevice(db, 'user-b', 'ExponentPushToken[same]', 'android'), /insert failed/)
  assert.deepEqual(rowsOf(sqlite), [
    { user_id: 'user-a', token: 'ExponentPushToken[same]', platform: 'ios' },
  ])
})
