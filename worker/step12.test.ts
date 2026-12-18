// Step 12 (Q8 / WP-019 + CC-15): push observability.
// - sendExpoPush writes one push_log row per token (ticket ok / ticket
//   error / whole-send failure), carries the iOS badge, and still
//   prunes DeviceNotRegistered tokens at the ticket stage.
// - checkPushReceipts reconciles tickets older than 15 minutes
//   against Expo receipts, records delivery errors, prunes dead
//   tokens by suffix, and expires rows whose receipts never arrive.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import type { Env } from './types'
import { checkPushReceipts, sendExpoPush } from './services/push'

type SQLInputValue = string | number | null

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            sql,
            args,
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
    async batch(statements: { sql: string; args: SQLInputValue[] }[]) {
      return statements.map((st) => {
        const res = sqlite.prepare(st.sql).run(...st.args)
        return { meta: { changes: Number(res.changes ?? 0) } }
      })
    },
  }
}

function makeDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE push_devices (user_id TEXT, token TEXT);
    CREATE TABLE push_log (
      id TEXT PRIMARY KEY, notification_id TEXT, user_id TEXT NOT NULL,
      token_suffix TEXT, ticket_id TEXT, ticket_status TEXT, error TEXT,
      receipt_status TEXT, receipt_error TEXT, receipt_checked_at TEXT,
      created_at TEXT NOT NULL
    );
  `)
  return sqlite
}

function envFor(sqlite: DatabaseSync): Env {
  return { DB: d1(sqlite) } as unknown as Env
}

const realFetch = globalThis.fetch
test.afterEach(() => {
  globalThis.fetch = realFetch
})

test('sendExpoPush logs per-token tickets, carries the badge, prunes dead tokens', async () => {
  const sqlite = makeDb()
  sqlite.prepare('INSERT INTO push_devices (user_id, token) VALUES (?, ?)').run('u1', 'ExponentPushToken[live-token-aaaa]')
  sqlite.prepare('INSERT INTO push_devices (user_id, token) VALUES (?, ?)').run('u1', 'ExponentPushToken[dead-token-bbbb]')

  let sentBody: any = null
  globalThis.fetch = (async (_url: any, init: any) => {
    sentBody = JSON.parse(init.body)
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { id: 'ticket-ok', status: 'ok' },
          { id: 'ticket-dead', status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } },
        ],
      }),
    }
  }) as any

  await sendExpoPush(envFor(sqlite), 'u1', 'Hi', 'Body', { type: 'message_received', conversation_id: 'c1' }, { notificationId: 'n1', badge: 3 })

  // Payload: badge + Android channel on both messages.
  assert.equal(sentBody.length, 2)
  assert.equal(sentBody[0].badge, 3)
  assert.equal(sentBody[0].channelId, 'messages')

  const rows = sqlite.prepare('SELECT * FROM push_log ORDER BY ticket_status').all() as any[]
  assert.equal(rows.length, 2)
  const err = rows.find((r) => r.ticket_status === 'error')
  const ok = rows.find((r) => r.ticket_status === 'ok')
  assert.equal(ok.ticket_id, 'ticket-ok')
  assert.equal(ok.notification_id, 'n1')
  assert.equal(err.error, 'DeviceNotRegistered')

  const tokens = sqlite.prepare('SELECT token FROM push_devices').all() as any[]
  assert.deepEqual(tokens.map((t) => t.token), ['ExponentPushToken[live-token-aaaa]'])
})

test('sendExpoPush logs send_failed rows when Expo rejects the send', async () => {
  const sqlite = makeDb()
  sqlite.prepare('INSERT INTO push_devices (user_id, token) VALUES (?, ?)').run('u1', 'ExponentPushToken[only-token-cccc]')
  globalThis.fetch = (async () => ({ ok: false, status: 500, json: async () => ({}) })) as any

  await sendExpoPush(envFor(sqlite), 'u1', 'Hi', 'Body', { type: 'message_received' })

  const rows = sqlite.prepare('SELECT * FROM push_log').all() as any[]
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ticket_status, 'send_failed')
  assert.equal(rows[0].error, 'http_500')
})

test('checkPushReceipts reconciles old tickets, prunes by suffix, expires stale rows', async () => {
  const sqlite = makeDb()
  const liveToken = 'ExponentPushToken[receipt-live-dddd]'
  const deadToken = 'ExponentPushToken[receipt-dead-eeee]'
  sqlite.prepare('INSERT INTO push_devices (user_id, token) VALUES (?, ?)').run('u1', liveToken)
  sqlite.prepare('INSERT INTO push_devices (user_id, token) VALUES (?, ?)').run('u1', deadToken)

  const ins = sqlite.prepare(
    'INSERT INTO push_log (id, user_id, token_suffix, ticket_id, ticket_status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
  const old = new Date(Date.now() - 20 * 60_000).toISOString()
  const fresh = new Date(Date.now() - 5 * 60_000).toISOString()
  const ancient = new Date(Date.now() - 25 * 3_600_000).toISOString()
  ins.run('log-ok', 'u1', liveToken.slice(-12), 'ticket-live', 'ok', old)
  ins.run('log-dead', 'u1', deadToken.slice(-12), 'ticket-gone', 'ok', old)
  ins.run('log-fresh', 'u1', liveToken.slice(-12), 'ticket-fresh', 'ok', fresh)
  ins.run('log-ancient', 'u1', liveToken.slice(-12), 'ticket-ancient', 'ok', ancient)

  let receiptIds: string[] = []
  globalThis.fetch = (async (_url: any, init: any) => {
    receiptIds = JSON.parse(init.body).ids
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          'ticket-live': { status: 'ok' },
          'ticket-gone': { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } },
        },
      }),
    }
  }) as any

  const checked = await checkPushReceipts(envFor(sqlite))
  assert.equal(checked, 2)
  // The fresh ticket is too new for receipts; the ancient one expired
  // before the fetch, so neither was requested.
  assert.deepEqual([...receiptIds].sort(), ['ticket-gone', 'ticket-live'])

  const byId = (id: string) => sqlite.prepare('SELECT * FROM push_log WHERE id = ?').get(id) as any
  assert.equal(byId('log-ok').receipt_status, 'ok')
  assert.equal(byId('log-dead').receipt_status, 'error')
  assert.equal(byId('log-dead').receipt_error, 'DeviceNotRegistered')
  assert.equal(byId('log-fresh').receipt_status, null)
  assert.equal(byId('log-ancient').receipt_status, 'expired')

  const tokens = sqlite.prepare('SELECT token FROM push_devices').all() as any[]
  assert.deepEqual(tokens.map((t) => t.token), [liveToken])
})
