import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { D1Database } from '@cloudflare/workers-types'
import { listAllOpenProjects, listOpenProjects } from './db/queries'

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

function seed(count: number) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, status TEXT, deleted_at TEXT);
    CREATE TABLE projects (id TEXT PRIMARY KEY, owner_id TEXT, status TEXT, category TEXT,
      budget_max_cents INTEGER, photo_keys TEXT, created_at TEXT, lat REAL, lng REAL);
    INSERT INTO users VALUES ('owner-1', 'active', NULL);
  `)
  // #135: the feed only carries projects inside their 30 days,
  // so the walk fixtures are seeded relative to now — the walk
  // assertions (counts, order, cursor seams) are unchanged.
  const base = Date.now() - (count + 120) * 1000
  const values: string[] = []
  for (let i = 0; i < count; i++) {
    const ts = new Date(base + i * 1000).toISOString()
    values.push(`('p${String(i).padStart(5, '0')}', 'owner-1', 'open', 'Plumbing', NULL, '[]', '${ts}', 41.8, -71.4)`)
  }
  sqlite.exec(`INSERT INTO projects VALUES ${values.join(',')}`)
  sqlite.exec(`
    INSERT INTO projects VALUES
      ('tie-a', 'owner-1', 'open', 'Plumbing', NULL, '[]', '${new Date(base).toISOString()}', 41.8, -71.4),
      ('tie-b', 'owner-1', 'open', 'Plumbing', NULL, '[]', '${new Date(base).toISOString()}', 41.8, -71.4),
      ('closed-1', 'owner-1', 'cancelled', 'Plumbing', NULL, '[]', '${new Date(base + 1000).toISOString()}', 41.8, -71.4);
  `)
  return d1(sqlite)
}

test('#122: the pool walk returns every open project past the old caps', async () => {
  const db = seed(2500)
  const all = await listAllOpenProjects(db, {})
  assert.equal(all.length, 2502)
  const ids = new Set(all.map((p) => p.id))
  assert.equal(ids.size, all.length)
  assert.equal(all[0].id, 'p02499')
  // p00000 shares the tie pair's timestamp; id DESC orders
  // tie-b, tie-a, then p00000 — the seam is exact, nothing lost.
  assert.equal(all[all.length - 1].id, 'p00000')
  assert.equal(all[all.length - 2].id, 'tie-a')
  assert.equal(all[all.length - 3].id, 'tie-b')
})

test('#122: one cursor page hands back the next older chunk', async () => {
  const db = seed(2500)
  const first = await listOpenProjects(db, { limit: 1000 })
  assert.equal(first.length, 1000)
  const last = first[first.length - 1]
  const second = await listOpenProjects(db, {
    limit: 1000,
    cursor: { createdAt: last.created_at, id: last.id },
  })
  assert.equal(second.length, 1000)
  assert.ok(second.every((p) => p.created_at < last.created_at
    || (p.created_at === last.created_at && p.id < last.id)))
  assert.equal(new Set([...first, ...second].map((p) => p.id)).size, 2000)
})
