// Audit #48 (backend follow-up): admin global search must carry the ids the
// admin UI needs to open the right person — owner_id on project results and
// realtor_id on client results. The website admin search (batch 3) already
// renders an open button only when those fields are present. This test runs
// adminGlobalSearch against a sqlite-backed D1 shim and proves the fields
// ride along, and that the quick_jobs group the mobile admin portal still
// reads keeps coming back (response-shape compatibility).

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { adminGlobalSearch } from './db/queries'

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
    async batch(statements: { sql: string; args: SQLInputValue[] }[]) {
      return statements.map((s) => {
        const res = sqlite.prepare(s.sql).run(...s.args)
        return { meta: { changes: Number(res.changes ?? 0) } }
      })
    },
  }
}

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, email TEXT, full_name TEXT, status TEXT, deleted_at TEXT);
    CREATE TABLE projects (id TEXT PRIMARY KEY, owner_id TEXT, title TEXT, category TEXT, status TEXT, address TEXT);
    CREATE TABLE quick_jobs (id TEXT PRIMARY KEY, category TEXT, description TEXT, status TEXT, address TEXT);
    CREATE TABLE reports (id TEXT PRIMARY KEY, target_type TEXT, target_id TEXT, reason TEXT, status TEXT);
    CREATE TABLE clients (id TEXT PRIMARY KEY, realtor_id TEXT, name TEXT, email TEXT, address TEXT);
    CREATE TABLE contact_submissions (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, email TEXT, subject TEXT, message TEXT, created_at TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, sender_id TEXT, body TEXT, created_at TEXT);
    INSERT INTO users (id, role, email, full_name, status, deleted_at) VALUES
      ('u-owner', 'homeowner', 'olivia@example.com', 'Olivia Owner', 'active', NULL),
      ('u-realtor', 'realtor', 'rachel@example.com', 'Rachel Realtor', 'active', NULL);
    INSERT INTO projects (id, owner_id, title, category, status, address) VALUES
      ('p-1', 'u-owner', 'Roof repair on Elm', 'Roofing', 'open', '12 Elm St');
    INSERT INTO clients (id, realtor_id, name, email, address) VALUES
      ('c-1', 'u-realtor', 'Carl Client', 'carl@example.com', '9 Oak Ave');
    INSERT INTO quick_jobs (id, category, description, status, address) VALUES
      ('j-1', 'Junk removal', 'Roof debris haul', 'open', '12 Elm St');
  `)
  return d1(sqlite) as any
}

test('admin search project results carry owner_id so the UI can open the owner', async () => {
  const db = openDb()
  const hits = await adminGlobalSearch(db, 'Roof')
  assert.equal(hits.projects.length, 1)
  assert.equal((hits.projects[0] as any).owner_id, 'u-owner')
})

test('admin search client results carry realtor_id so the UI can open the Realtor', async () => {
  const db = openDb()
  const hits = await adminGlobalSearch(db, 'Carl')
  assert.equal(hits.clients.length, 1)
  assert.equal((hits.clients[0] as any).realtor_id, 'u-realtor')
})

test('admin search still returns quick_jobs rows (mobile admin portal reads them)', async () => {
  const db = openDb()
  const hits = await adminGlobalSearch(db, 'Roof')
  assert.equal(hits.quick_jobs.length, 1)
  assert.equal((hits.quick_jobs[0] as any).id, 'j-1')
})

test('admin search user results are unchanged', async () => {
  const db = openDb()
  const hits = await adminGlobalSearch(db, 'Olivia')
  assert.equal(hits.users.length, 1)
  assert.equal((hits.users[0] as any).id, 'u-owner')
})
