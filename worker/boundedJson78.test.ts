import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { D1Database } from '@cloudflare/workers-types'
import { isBoundedJson } from './services/boundedJson'
import { updateProProfile, updateRealtorProfile } from './db/queries'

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

test('#78: real preference matrices and availability shapes pass', () => {
  assert.equal(isBoundedJson({ _settings: { toggles: { t_email_notifications: true } }, _rows: { jobs: false }, _channels: { email: true }, jobs: { email: true, in_app: false } }, { maxDepth: 3 }), true)
  assert.equal(isBoundedJson({ mon: [{ start: '09:00', end: '12:00' }], tue: [] }), true)
  assert.equal(isBoundedJson({}), true)
})

test('#78: oversized, deep, or strange blobs are refused', () => {
  assert.equal(isBoundedJson({ blob: 'x'.repeat(200) }, { maxDepth: 3 }), false) // leaf string > 128
  assert.equal(isBoundedJson({ a: { b: { c: { d: { e: 1 } } } } }), false) // depth 5 > 4
  assert.equal(isBoundedJson({ ['k'.repeat(65)]: true }), false) // key too long
  const wide: Record<string, boolean> = {}
  for (let i = 0; i < 65; i++) wide['k' + i] = true
  assert.equal(isBoundedJson(wide), false) // too many keys
  assert.equal(isBoundedJson({ big: Array.from({ length: 200 }, () => 'x'.repeat(100)) }), false) // > 16 KB
  assert.equal(isBoundedJson({ n: Number.NaN }), false)
  assert.equal(isBoundedJson(undefined), false)
})

test('#78: profile writes slice long text and bound JSON lists', async () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE pro_profiles (user_id TEXT PRIMARY KEY, business_name TEXT, categories TEXT, service_area_zip TEXT, service_radius_mi REAL, bio TEXT, license_no TEXT, years_in_business INTEGER, logo_key TEXT, banner_key TEXT, contact TEXT, visibility TEXT, certifications TEXT, updated_at TEXT);
    CREATE TABLE realtor_profiles (user_id TEXT PRIMARY KEY, headline TEXT, bio TEXT, brokerage TEXT, areas_served TEXT, years_experience INTEGER, languages TEXT, photo_key TEXT, contact TEXT, visibility TEXT, banner_key TEXT, website TEXT, public_email TEXT, public_phone TEXT, show_phone INTEGER, areas_geo TEXT, deals_closed_before INTEGER, updated_at TEXT, visibility_chosen_at TEXT);
    INSERT INTO pro_profiles (user_id) VALUES ('p1');
    INSERT INTO realtor_profiles (user_id, brokerage, areas_served, visibility) VALUES ('r1', '', '[]', 'hidden');
  `)
  const db = d1(sqlite)
  await updateProProfile(db, 'p1', {
    business_name: 'B'.repeat(500),
    bio: 'x'.repeat(5000),
    categories: Array.from({ length: 150 }, (_, i) => 'Cat' + i),
  })
  const pro = sqlite.prepare('SELECT business_name, bio, categories FROM pro_profiles WHERE user_id = ?').get('p1') as any
  assert.equal(pro.business_name.length, 200)
  assert.equal(pro.bio.length, 2000)
  assert.equal(JSON.parse(pro.categories).length, 100)
  await updateRealtorProfile(db, 'r1', {
    headline: 'H'.repeat(400),
    brokerage: 'K'.repeat(400),
    languages: Array.from({ length: 120 }, (_, i) => 'L' + i),
  })
  const rea = sqlite.prepare('SELECT headline, brokerage, languages FROM realtor_profiles WHERE user_id = ?').get('r1') as any
  assert.equal(rea.headline.length, 200)
  assert.equal(rea.brokerage.length, 200)
  assert.equal(JSON.parse(rea.languages).length, 100)
})
