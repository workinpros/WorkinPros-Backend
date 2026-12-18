// Round 2 regression tests, worker half (Claude audit; each finding
// verified against the code before fixing):
// - R2.2: push devices are cleaned up only when their user has NO
//   live session anywhere — never while another session is valid.
// - R2.5: the desktop/mobile push controls are separated (covered
//   in round1.test.ts + steps678.test.ts; the channelsFor defaults
//   are re-pinned here from the cleanup file for locality).

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { deletePushDevicesWithoutLiveSession } from './db/queries'
import { channelsFor } from './services/notify'

type SQLInputValue = string | number | null

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async run() {
              const res = sqlite.prepare(sql).run(...args)
              return { meta: { changes: Number(res.changes ?? 0) } }
            },
            async first<T>() {
              return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null
            },
            async all() {
              return { results: sqlite.prepare(sql).all(...args) }
            },
          }
        },
      }
    },
  }
}

const DAY = 86_400_000
const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString().replace(/\.\d+Z$/, '.000Z')

function setup() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at TEXT, created_at TEXT);
    CREATE TABLE push_devices (id TEXT PRIMARY KEY, user_id TEXT, token TEXT);
  `)
  const addSession = (id: string, user: string, expiresMs: number) =>
    sqlite.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)')
      .run(id, user, 'h-' + id, iso(expiresMs))
  const addDevice = (id: string, user: string) =>
    sqlite.prepare('INSERT INTO push_devices (id, user_id, token) VALUES (?, ?, ?)')
      .run(id, user, 'tok-' + id)
  const deviceGone = (id: string) => sqlite.prepare('SELECT id FROM push_devices WHERE id = ?').get(id) === undefined
  return { sqlite, addSession, addDevice, deviceGone }
}

test('R2.2: a user whose only session expired loses their push devices', async () => {
  const { sqlite, addSession, addDevice, deviceGone } = setup()
  addSession('s1', 'user-a', -DAY)
  addDevice('d1', 'user-a')
  const db = d1(sqlite) as unknown as D1Database
  const cleaned = await deletePushDevicesWithoutLiveSession(db)
  assert.equal(cleaned, 1)
  assert.ok(deviceGone('d1'))
})

test('R2.2: a user with any live session keeps every device', async () => {
  const { sqlite, addSession, addDevice, deviceGone } = setup()
  addSession('s1', 'user-b', -DAY) // an old expired one
  addSession('s2', 'user-b', 3 * DAY) // and a live one (second device / website)
  addDevice('d1', 'user-b')
  addDevice('d2', 'user-b')
  const db = d1(sqlite) as unknown as D1Database
  const cleaned = await deletePushDevicesWithoutLiveSession(db)
  assert.equal(cleaned, 0)
  assert.ok(!deviceGone('d1') && !deviceGone('d2'))
})

test('R2.2: a user with no sessions at all is cleaned; other users are untouched', async () => {
  const { sqlite, addSession, addDevice, deviceGone } = setup()
  addDevice('d1', 'user-gone') // sessions already swept by the guard/cron
  addSession('s9', 'user-live', DAY)
  addDevice('d2', 'user-live')
  const db = d1(sqlite) as unknown as D1Database
  const cleaned = await deletePushDevicesWithoutLiveSession(db)
  assert.equal(cleaned, 1)
  assert.ok(deviceGone('d1'))
  assert.ok(!deviceGone('d2'))
})

test('R2.5: defaults — no prefs at all still sends mobile push', () => {
  assert.equal(channelsFor({}, 'message_received').browser, true)
  assert.equal(channelsFor({ _channels: {} }, 'message_received').browser, true)
  assert.equal(channelsFor({ _channels: { email: false } }, 'message_received').browser, true,
    'the email channel key does not leak into the push verdict')
})
