import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { D1Database } from '@cloudflare/workers-types'
import { directoryListedForPro, listedRealtorProfile } from './services/listedGates'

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

const DAY = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()

function seed() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, status TEXT, full_name TEXT, email TEXT, deleted_at TEXT, phone TEXT, address TEXT, lat REAL, lng REAL);
    CREATE TABLE pro_profiles (user_id TEXT PRIMARY KEY, visibility TEXT, business_name TEXT, service_area_zip TEXT, categories TEXT, bio TEXT);
    CREATE TABLE realtor_profiles (user_id TEXT PRIMARY KEY, visibility TEXT, brokerage TEXT, areas_served TEXT);
    CREATE TABLE subscriptions (user_id TEXT PRIMARY KEY, status TEXT, current_period_end TEXT, source TEXT, stripe_subscription_id TEXT, external_id TEXT);
  `)
  return d1(sqlite)
}

function proFixture(db: D1Database, sqliteRun: (sql: string, ...a: SQLInputValue[]) => void) {
  sqliteRun("INSERT INTO users VALUES ('pro1','pro','active','Pro One','pro1@example.com',NULL,'4015550100',NULL,NULL,NULL)")
  sqliteRun("INSERT INTO pro_profiles VALUES ('pro1','live','Pro One LLC','02903','[\"Plumbing\"]','')")
  sqliteRun("INSERT INTO subscriptions VALUES ('pro1','active',?,'stripe','sub_real_pro1','sub_real_pro1')", iso(Date.now() + 30 * DAY))
}

test('#74: a paying, live Pro passes the listing gate', async () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, status TEXT, full_name TEXT, email TEXT, deleted_at TEXT, phone TEXT, address TEXT, lat REAL, lng REAL);
    CREATE TABLE pro_profiles (user_id TEXT PRIMARY KEY, visibility TEXT, business_name TEXT, service_area_zip TEXT, categories TEXT, bio TEXT);
    CREATE TABLE realtor_profiles (user_id TEXT PRIMARY KEY, visibility TEXT, brokerage TEXT, areas_served TEXT);
    CREATE TABLE subscriptions (user_id TEXT PRIMARY KEY, status TEXT, current_period_end TEXT, source TEXT, stripe_subscription_id TEXT, external_id TEXT);
  `)
  const db = d1(sqlite)
  const run = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).run(...a)
  proFixture(db, run)
  const env = { DB: db, STRIPE_SECRET_KEY: 'sk_live_test' } as any
  assert.equal(await directoryListedForPro(env, 'pro1', ['Plumbing']), true)
})

test('#74: a lapsed Pro fails the listing gate even with visibility live', async () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, status TEXT, full_name TEXT, email TEXT, deleted_at TEXT, phone TEXT, address TEXT, lat REAL, lng REAL);
    CREATE TABLE pro_profiles (user_id TEXT PRIMARY KEY, visibility TEXT, business_name TEXT, service_area_zip TEXT, categories TEXT, bio TEXT);
    CREATE TABLE realtor_profiles (user_id TEXT PRIMARY KEY, visibility TEXT, brokerage TEXT, areas_served TEXT);
    CREATE TABLE subscriptions (user_id TEXT PRIMARY KEY, status TEXT, current_period_end TEXT, source TEXT, stripe_subscription_id TEXT, external_id TEXT);
  `)
  const db = d1(sqlite)
  const run = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).run(...a)
  proFixture(db, run)
  run("UPDATE subscriptions SET current_period_end = ? WHERE user_id = 'pro1'", iso(Date.now() - DAY))
  const env = { DB: db, STRIPE_SECRET_KEY: 'sk_live_test' } as any
  assert.equal(await directoryListedForPro(env, 'pro1', ['Plumbing']), false)
  run("UPDATE subscriptions SET status = 'canceled', current_period_end = ? WHERE user_id = 'pro1'", iso(Date.now() + 30 * DAY))
  assert.equal(await directoryListedForPro(env, 'pro1', ['Plumbing']), false)
  run("UPDATE subscriptions SET status = 'active' WHERE user_id = 'pro1'")
  run("UPDATE pro_profiles SET visibility = 'hidden' WHERE user_id = 'pro1'")
  assert.equal(await directoryListedForPro(env, 'pro1', ['Plumbing']), false)
})

test('#74: a lapsed Realtor fails the listing gate; a paying one passes', async () => {
  const db = seed()
  const sqlite = (db as any)
  void sqlite
  const s2 = new DatabaseSync(':memory:')
  s2.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, status TEXT, full_name TEXT, email TEXT, deleted_at TEXT, phone TEXT, address TEXT, lat REAL, lng REAL);
    CREATE TABLE pro_profiles (user_id TEXT PRIMARY KEY, visibility TEXT, business_name TEXT, service_area_zip TEXT, categories TEXT, bio TEXT);
    CREATE TABLE realtor_profiles (user_id TEXT PRIMARY KEY, visibility TEXT, brokerage TEXT, areas_served TEXT);
    CREATE TABLE subscriptions (user_id TEXT PRIMARY KEY, status TEXT, current_period_end TEXT, source TEXT, stripe_subscription_id TEXT, external_id TEXT);
  `)
  const db2 = d1(s2)
  s2.prepare("INSERT INTO users VALUES ('r1','realtor','active','Rea One','r1@example.com',NULL,'4015550100',NULL,NULL,NULL)").run()
  s2.prepare("INSERT INTO realtor_profiles VALUES ('r1','live','Brokerage Inc','[\"Providence, RI\"]')").run()
  s2.prepare("INSERT INTO subscriptions VALUES ('r1','active',?,'stripe','sub_real_r1','sub_real_r1')").run(iso(Date.now() + 30 * DAY))
  const realtor = { id: 'r1', role: 'realtor', status: 'active' }
  assert.ok(await listedRealtorProfile(db2, realtor))
  s2.prepare("UPDATE subscriptions SET current_period_end = ? WHERE user_id = 'r1'").run(iso(Date.now() - DAY))
  assert.equal(await listedRealtorProfile(db2, realtor), null)
  s2.prepare("DELETE FROM subscriptions WHERE user_id = 'r1'").run()
  assert.equal(await listedRealtorProfile(db2, realtor), null)
})
