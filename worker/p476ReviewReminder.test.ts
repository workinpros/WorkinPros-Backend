// p476: a reviewed job stops asking for a review.
// Gabriel's Dec 18 2026 phone video: Notifications full of unread
// "Leave a review" rows for jobs he already reviewed. Submitting a
// review never cleared the reviewer's own reminder, and the list /
// badge count never hid reminders for already-reviewed bookings.
// Behavioral test against real migrations in in-memory SQLite.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import {
  listNotifications, countUnreadNotifications, deleteReviewRequestNotifications,
} from './db/queries'

function d1(sqlite: DatabaseSync) {
  return { prepare(sql: string) {
    const bound = (args: SQLInputValue[]) => ({ sql, args,
      async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...args).changes ?? 0) } } },
      async first<T>() { return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null },
      async all() { return { results: sqlite.prepare(sql).all(...args) } } })
    return { ...bound([]), bind: (...args: SQLInputValue[]) => bound(args) }
  }, async batch(stmts: any[]) { const out=[]; for (const s of stmts) out.push(await s.run()); return out } }
}
const sqlite = new DatabaseSync(':memory:')
const here = path.dirname(fileURLToPath(import.meta.url))
for (const f of readdirSync(path.join(here, 'db/migrations')).filter((x) => x.endsWith('.sql')).sort())
  sqlite.exec(readFileSync(path.join(here, 'db/migrations', f), 'utf8'))
const db: any = d1(sqlite)
const run = (s: string, ...a: SQLInputValue[]) => sqlite.prepare(s).run(...a)

test('p476: reviewed bookings lose their reminders in list and count; submit-delete retires the rest', async () => {
  run("INSERT INTO users (id,role,email,password_hash,password_salt) VALUES ('u1','pro','u@x.com','x','x')")
  run("INSERT INTO users (id,role,email,password_hash,password_salt) VALUES ('h1','homeowner','h@x.com','x','x')")
  for (const b of ['b1', 'b2'])
    run("INSERT INTO bookings (id,source_type,source_id,homeowner_id,pro_id,status) VALUES (?,'quote','q1','h1','u1','completed')", b)
  const notif = (id: string, type: string, payload: string, at: string) =>
    run('INSERT INTO notifications (id,user_id,type,payload,created_at) VALUES (?,?,?,?,?)', id, 'u1', type, payload, at)
  notif('n-reviewed', 'review_request', JSON.stringify({ booking_id: 'b1' }), '2026-12-17T00:00:00.000Z')
  notif('n-open', 'review_request', JSON.stringify({ booking_id: 'b2' }), '2026-12-16T00:00:00.000Z')
  notif('n-msg', 'message_received', JSON.stringify({ conversation_id: 'c1' }), '2026-12-15T00:00:00.000Z')
  run(
    "INSERT INTO reviews (id, booking_id, author_id, target_id, direction, rating) VALUES ('r1','b1','u1','h1','pro_to_hw',5)",
  )

  const list = await listNotifications(db, 'u1', 50)
  assert.deepEqual(list.map((x: any) => x.id), ['n-open', 'n-msg'])
  assert.equal(await countUnreadNotifications(db, 'u1'), 2)

  // The submit path retires the still-open reminder too.
  await deleteReviewRequestNotifications(db, 'u1', 'b2')
  const after = await listNotifications(db, 'u1', 50)
  assert.deepEqual(after.map((x: any) => x.id), ['n-msg'])
  assert.equal(await countUnreadNotifications(db, 'u1'), 1)
})
