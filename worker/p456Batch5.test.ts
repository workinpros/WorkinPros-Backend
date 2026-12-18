// p456 — Batch 5 (audit items 254, 255, 257), Dec 17 2026.
// 254: a fresh replay of every migration must build production's 106
//      services, with 'Home security', 'Locksmith' and 'Snow Plow', and
//      without the retired 'Locks & security'; 0110 must be idempotent.
// 257: the orphan sweep deletes only unreferenced, week-old,
//      non-verification media; referenced / young / verification rows
//      and R2 failures are all kept.
// 255: stripe.ts must contain no raw fetch( outside the stripeFetch
//      wrapper; weather and junkDetect must route through the deadline
//      helpers (source guard — fetchWithTimeout itself is proven in
//      p362BackendFixes.test.ts).
// Synthetic data only, in-memory DB, fake R2. No network.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { sweepOrphanMedia } from './services/orphanMedia'

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const bound = (args: SQLInputValue[]) => ({
        sql, args,
        async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...args).changes ?? 0) } } },
        async first<T>() { return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null },
        async all() { return { results: sqlite.prepare(sql).all(...args) } },
      })
      return { ...bound([]), bind: (...args: SQLInputValue[]) => bound(args) }
    },
    async batch(stmts: { sql: string; args: SQLInputValue[] }[]) {
      sqlite.exec('BEGIN')
      try {
        const out = stmts.map((s) => ({ meta: { changes: Number(sqlite.prepare(s.sql).run(...s.args).changes ?? 0) } }))
        sqlite.exec('COMMIT')
        return out
      } catch (e) { sqlite.exec('ROLLBACK'); throw e }
    },
  }
}

const here = path.dirname(fileURLToPath(import.meta.url))
const migDir = path.join(here, 'db/migrations')
const migFiles = readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()

function replayedDb() {
  const sqlite = new DatabaseSync(':memory:')
  for (const f of migFiles) sqlite.exec(readFileSync(path.join(migDir, f), 'utf8'))
  return sqlite
}

test('254: migration replay builds production\'s 106 services', () => {
  const sqlite = replayedDb()
  const rows = sqlite.prepare("SELECT name FROM services WHERE status = 'approved'").all() as { name: string }[]
  const names = new Set(rows.map((r) => r.name))
  assert.equal(rows.length, 106)
  assert.ok(names.has('Home security'))
  assert.ok(names.has('Locksmith'))
  assert.ok(names.has('Snow Plow'))
  assert.ok(!names.has('Locks & security'))
})

test('254: migration 0110 is idempotent', () => {
  const sqlite = replayedDb()
  const mig110 = readFileSync(path.join(migDir, '0110_services_registry_parity.sql'), 'utf8')
  sqlite.exec(mig110)
  sqlite.exec(mig110)
  const n = sqlite.prepare('SELECT COUNT(*) AS n FROM services').get() as { n: number }
  assert.equal(Number(n.n), 106)
})

test('257: orphan sweep deletes only the truly orphaned', async () => {
  const sqlite = replayedDb()
  const run = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).run(...a)
  const old = new Date(Date.now() - 30 * 86400_000).toISOString()
  const young = new Date(Date.now() - 1 * 86400_000).toISOString()
  run("INSERT INTO users (id, email, password_hash, password_salt, role, full_name) VALUES ('u1', 'a@b.c', 'x', 'x', 'homeowner', 'A')")
  run("INSERT INTO media (id, key, owner_id, mime, size, purpose, created_at) VALUES ('m1', 'orphan/old.jpg', 'u1', 'image/jpeg', 10, 'project', ?)", old)
  run("INSERT INTO media (id, key, owner_id, mime, size, purpose, created_at) VALUES ('m2', 'avatar/kept.jpg', 'u1', 'image/jpeg', 10, 'profile', ?)", old)
  run("INSERT INTO media (id, key, owner_id, mime, size, purpose, created_at) VALUES ('m3', 'young.jpg', 'u1', 'image/jpeg', 10, 'project', ?)", young)
  run("INSERT INTO media (id, key, owner_id, mime, size, purpose, created_at) VALUES ('m4', 'verify/doc.jpg', 'u1', 'image/jpeg', 10, 'verification', ?)", old)
  run("UPDATE users SET avatar_key = 'avatar/kept.jpg' WHERE id = 'u1'")
  const r2Deleted: string[] = []
  const env = { DB: d1(sqlite), MEDIA: { delete: async (k: string) => { r2Deleted.push(k) } } } as any
  const res = await sweepOrphanMedia(env)
  assert.deepEqual(r2Deleted, ['orphan/old.jpg'])
  assert.equal(res.deleted, 1)
  const left = sqlite.prepare('SELECT key FROM media ORDER BY key').all() as { key: string }[]
  assert.deepEqual(left.map((r) => r.key), ['avatar/kept.jpg', 'verify/doc.jpg', 'young.jpg'])
})

test('257: orphan sweep keeps the row when the R2 delete fails', async () => {
  const sqlite = replayedDb()
  const old = new Date(Date.now() - 30 * 86400_000).toISOString()
  sqlite.prepare("INSERT INTO media (id, key, owner_id, mime, size, purpose, created_at) VALUES ('m1', 'orphan/x.jpg', NULL, 'image/jpeg', 10, 'project', ?)").run(old)
  const env = { DB: d1(sqlite), MEDIA: { delete: async () => { throw new Error('r2 down') } } } as any
  const res = await sweepOrphanMedia(env)
  assert.equal(res.deleted, 0)
  const n = sqlite.prepare('SELECT COUNT(*) AS n FROM media').get() as { n: number }
  assert.equal(Number(n.n), 1)
})

test('255: no raw external fetch without a deadline', () => {
  const stripe = readFileSync(path.join(here, 'services/stripe.ts'), 'utf8')
  assert.ok(stripe.includes('fetchWithTimeout'), 'stripe uses fetchWithTimeout')
  assert.ok(!/(?<![\w.])fetch\(/.test(stripe.replace(/stripeFetch\(/g, '')), 'stripe has no raw fetch(')
  const weather = readFileSync(path.join(here, 'routes/weather.ts'), 'utf8')
  assert.ok(weather.includes('fetchWithTimeout(url, undefined, WEATHER_TIMEOUT_MS)'))
  const detect = readFileSync(path.join(here, 'services/junkDetect.ts'), 'utf8')
  assert.ok(detect.includes('detectFetch('), 'junkDetect routes through detectFetch')
  assert.ok(!/(?<![\w.])fetch\(/.test(detect.replace(/detectFetch\(/g, '').replace(/fetchWithTimeout\(/g, '')), 'junkDetect has no raw fetch(')
})
