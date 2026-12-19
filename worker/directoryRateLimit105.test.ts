// #105: the public Pro directory door carries a per-IP rate limit.
// This file lives alone on purpose: the limiter's in-memory bucket is
// keyed by route + caller, so the 601st hit in THIS process must be the
// one that trips — no other test file shares the bucket.
import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { prosRouter } from './routes/pros'

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          const stmt = sqlite.prepare(sql)
          return {
            async run() { const r = stmt.run(...args); return { meta: { changes: Number(r.changes ?? 0) } } },
            async first<T>() { return (stmt.get(...args) as T | undefined) ?? null },
            async all() { return { results: stmt.all(...args) } },
          }
        },
      }
    },
  } as any
}

test('#105: the public directory refuses the 601st call in a minute from one caller', async () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, full_name TEXT, email TEXT, phone TEXT, status TEXT, lat REAL, lng REAL);
    CREATE TABLE pro_profiles (user_id TEXT PRIMARY KEY, business_name TEXT, categories TEXT, service_area_zip TEXT,
      bio TEXT, avg_rating REAL, rating_count INTEGER, logo_key TEXT, banner_key TEXT, verified_status TEXT,
      verified_tier INTEGER, years_in_business INTEGER, visibility TEXT, created_at TEXT);
    CREATE TABLE subscriptions (user_id TEXT, status TEXT, current_period_end TEXT, source TEXT, stripe_subscription_id TEXT, external_id TEXT);
    CREATE TABLE profile_photos (pro_id TEXT, key TEXT, sort INTEGER, created_at TEXT);
    CREATE TABLE media (key TEXT, mime TEXT);
    CREATE TABLE bookings (pro_id TEXT, status TEXT);
    CREATE TABLE services (id TEXT PRIMARY KEY, name TEXT, status TEXT, sort INTEGER);
  `)
  const env = { DB: d1(sqlite), WORKER_ENV: 'local' } as any
  let last = 0
  for (let i = 1; i <= 601; i++) {
    const res = await prosRouter.request('/directory/pros', {}, env)
    last = res.status
    if (i <= 600) assert.equal(last, 200, 'hit ' + i + ' should pass')
  }
  assert.equal(last, 429)
})
