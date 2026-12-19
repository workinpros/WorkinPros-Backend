import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  deleteChecklistItem, deleteDeadline, updateChecklistItemLabel, updateDeadlineDetails,
} from './db/queries'

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: any[]) {
          const stmt = sqlite.prepare(sql)
          return {
            async run() {
              const res = stmt.run(...args)
              return { meta: { changes: Number(res.changes ?? 0) } }
            },
            async first<T>() { return (stmt.get(...args) as T | undefined) ?? null },
            async all() { return { results: stmt.all(...args) } },
          }
        },
      }
    },
  } as any
}

function makeDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE transactions (id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL);
    CREATE TABLE checklist_items (
      id TEXT PRIMARY KEY, transaction_id TEXT NOT NULL, label TEXT NOT NULL,
      is_complete INTEGER NOT NULL DEFAULT 0, kind TEXT, sort INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE deadlines (
      id TEXT PRIMARY KEY, transaction_id TEXT NOT NULL, kind TEXT NOT NULL,
      label TEXT, due_at TEXT NOT NULL, is_done INTEGER NOT NULL DEFAULT 0);
  `)
  const run = (sql: string, ...a: any[]) => sqlite.prepare(sql).run(...a)
  run("INSERT INTO transactions (id, realtor_id) VALUES ('txA', 'r1'), ('txB', 'r1'), ('txC', 'r2')")
  run("INSERT INTO checklist_items (id, transaction_id, label) VALUES ('iB', 'txB', 'Item B')")
  run("INSERT INTO deadlines (id, transaction_id, kind, label, due_at) VALUES ('dB', 'txB', 'closing', 'Deadline B', '2099-01-01')")
  return { sqlite, db: d1(sqlite) }
}

test('#205: a checklist item cannot be edited or deleted through another deal of the same realtor', async () => {
  const { sqlite, db } = makeDb()
  assert.equal(await updateChecklistItemLabel(db, 'iB', 'r1', 'Cross', 'txA'), false)
  assert.equal(sqlite.prepare("SELECT label FROM checklist_items WHERE id = 'iB'").get()?.label, 'Item B')
  assert.equal(await deleteChecklistItem(db, 'iB', 'r1', 'txA'), false)
  assert.equal(await updateChecklistItemLabel(db, 'iB', 'r1', 'Own', 'txB'), true)
  assert.equal(sqlite.prepare("SELECT label FROM checklist_items WHERE id = 'iB'").get()?.label, 'Own')
  assert.equal(await deleteChecklistItem(db, 'iB', 'r1', 'txB'), true)
})

test('#205: a deadline cannot be edited or deleted through another deal of the same realtor', async () => {
  const { sqlite, db } = makeDb()
  assert.equal(await updateDeadlineDetails(db, 'dB', 'r1', { label: 'Cross' }, 'txA'), false)
  assert.equal(sqlite.prepare("SELECT label FROM deadlines WHERE id = 'dB'").get()?.label, 'Deadline B')
  assert.equal(await deleteDeadline(db, 'dB', 'r1', 'txA'), false)
  assert.equal(await updateDeadlineDetails(db, 'dB', 'r1', { label: 'Own' }, 'txB'), true)
  assert.equal(await deleteDeadline(db, 'dB', 'r1', 'txB'), true)
})

test('#205: the owner check still applies on top of the deal pin', async () => {
  const { db } = makeDb()
  assert.equal(await updateChecklistItemLabel(db, 'iB', 'r2', 'Nope', 'txB'), false)
  assert.equal(await deleteDeadline(db, 'dB', 'r2', 'txB'), false)
})
