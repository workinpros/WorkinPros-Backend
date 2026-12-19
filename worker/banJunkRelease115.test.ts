import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { D1Database } from '@cloudflare/workers-types'
import { releaseJunkItJobsForBan } from './db/queries'

type SQLInputValue = string | number | null

function d1(sqlite: DatabaseSync): D1Database {
  const make = (sql: string, args: SQLInputValue[]) => ({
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
    _sql: sql,
    _args: args,
  })
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return make(sql, args)
        },
      }
    },
    async batch(stmts: any[]) {
      const out = []
      for (const st of stmts) out.push(await st.run())
      return out
    },
  } as unknown as D1Database
}

function seed() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE junk_it_requests (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, pro_id TEXT, status TEXT NOT NULL DEFAULT 'active',
      description TEXT NOT NULL DEFAULT '', photo_keys TEXT NOT NULL DEFAULT '[]', address TEXT,
      lat REAL, lng REAL, access TEXT, stairs INTEGER NOT NULL DEFAULT 0, heavy INTEGER NOT NULL DEFAULT 0,
      quantity TEXT, created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
      expires_at TEXT NOT NULL, accepted_at TEXT, completed_at TEXT, cancelled_at TEXT, reposted_to_id TEXT);
    CREATE TABLE bookings (id TEXT PRIMARY KEY, junk_it_id TEXT, status TEXT, cancel_reason TEXT, updated_at TEXT);
    CREATE TABLE junk_it_bids (id TEXT PRIMARY KEY, junk_it_id TEXT, status TEXT, updated_at TEXT);
    CREATE TABLE junk_it_offers (id TEXT PRIMARY KEY, junk_it_id TEXT, status TEXT, updated_at TEXT);
    INSERT INTO junk_it_requests (id, owner_id, pro_id, status, expires_at) VALUES
      ('job-accepted', 'home-1', 'pro-banned', 'accepted', '2099-01-01'),
      ('job-other-pro', 'home-1', 'pro-fine', 'accepted', '2099-01-01'),
      ('job-own-active', 'pro-banned', NULL, 'active', '2099-01-01'),
      ('job-done', 'home-1', 'pro-banned', 'completed', '2099-01-01');
    INSERT INTO bookings (id, junk_it_id, status) VALUES
      ('bk-1', 'job-accepted', 'confirmed'),
      ('bk-2', 'job-other-pro', 'confirmed');
    INSERT INTO junk_it_bids (id, junk_it_id, status) VALUES ('bid-1', 'job-accepted', 'active');
    INSERT INTO junk_it_offers (id, junk_it_id, status) VALUES ('off-1', 'job-accepted', 'pending');
  `)
  return sqlite
}

test('#115: banning a Pro releases their accepted Junk It job and its booking', async () => {
  const sqlite = seed()
  const db = d1(sqlite)
  const released = await releaseJunkItJobsForBan(db, 'pro-banned')
  const ids = released.map((r) => r.id).sort()
  assert.deepEqual(ids, ['job-accepted', 'job-own-active'])
  const job = sqlite.prepare('SELECT status, cancelled_at FROM junk_it_requests WHERE id = ?').get('job-accepted') as any
  assert.equal(job.status, 'cancelled')
  assert.ok(job.cancelled_at)
  const bk = sqlite.prepare('SELECT status FROM bookings WHERE id = ?').get('bk-1') as any
  assert.equal(bk.status, 'cancelled')
  const bid = sqlite.prepare('SELECT status FROM junk_it_bids WHERE id = ?').get('bid-1') as any
  assert.equal(bid.status, 'closed')
  const off = sqlite.prepare('SELECT status FROM junk_it_offers WHERE id = ?').get('off-1') as any
  assert.equal(off.status, 'declined')
})

test('#115: other Pros jobs and finished jobs are untouched', async () => {
  const sqlite = seed()
  const db = d1(sqlite)
  await releaseJunkItJobsForBan(db, 'pro-banned')
  const other = sqlite.prepare('SELECT status FROM junk_it_requests WHERE id = ?').get('job-other-pro') as any
  assert.equal(other.status, 'accepted')
  const bk2 = sqlite.prepare('SELECT status FROM bookings WHERE id = ?').get('bk-2') as any
  assert.equal(bk2.status, 'confirmed')
  const done = sqlite.prepare('SELECT status FROM junk_it_requests WHERE id = ?').get('job-done') as any
  assert.equal(done.status, 'completed')
  const again = await releaseJunkItJobsForBan(db, 'pro-banned')
  assert.equal(again.length, 0)
})
