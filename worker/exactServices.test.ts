// Exact services (p239, migration 0099): registry rows, search aliases,
// and the parent-trade matching expansion. Matching is exact-category in
// both the matched Leads feed and the project fan-out, and both go through
// resolveMatchCategories — so proving the helper proves both doors.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { listDirectoryPros } from './db/queries'
import { EXACT_SERVICES_BY_PARENT, resolveMatchCategories } from './services/leadCategories'
import { canonicalizeCategories } from './services/serviceCategories'
import { resolveLeadQuery } from './services/leadSearch'

const here = dirname(fileURLToPath(import.meta.url))

const EXACT = [
  'Duct cleaning',
  'Water heater installation & repair',
  'Drain cleaning',
  'EV charger installation',
  'TV mounting',
  'Hardwood refinishing',
  'Concrete & patios',
  'Lawn mowing',
  'Sprinkler & irrigation',
  'Estate cleanout',
]

const PARENTS = [
  'Landscaping', 'Plumbing', 'HVAC / AC', 'Electrical', 'General handyman',
  'Masonry', 'Driveway paving', 'Flooring', 'Junk removal', 'Roofing',
  'House cleaning', 'Carpet cleaning',
]

test('migration 0099 adds exactly the 10 exact services, idempotently', () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`CREATE TABLE services (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
    category_group TEXT NOT NULL DEFAULT 'Other', icon TEXT NOT NULL DEFAULT 'x',
    requires_verification INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'approved', created_by TEXT,
    sort INTEGER NOT NULL DEFAULT 0, created_at TEXT
  )`)
  const sql = readFileSync(join(here, 'db/migrations/0099_exact_services.sql'), 'utf8')
  sqlite.exec(sql)
  sqlite.exec(sql) // INSERT OR IGNORE: a re-run adds nothing
  const rows = sqlite.prepare(
    'SELECT name, category_group, requires_verification, sort, status FROM services ORDER BY sort',
  ).all() as any[]
  assert.deepEqual(rows.map((r) => r.name), EXACT)
  assert.deepEqual(rows.map((r) => r.sort), [73, 74, 75, 76, 77, 78, 79, 80, 81, 82])
  assert.ok(rows.every((r) => r.requires_verification === 0 && r.status === 'approved'))
  const groups = Object.fromEntries(rows.map((r) => [r.name, r.category_group]))
  assert.equal(groups['Concrete & patios'], 'Exterior')
  assert.equal(groups['Lawn mowing'], 'Outdoor & Property')
  assert.equal(groups['Sprinkler & irrigation'], 'Outdoor & Property')
  assert.equal(groups['Estate cleanout'], 'Outdoor & Property')
  assert.equal(groups['Water heater installation & repair'], 'Interior')
})

test('parent trades expand to their exact services for lead matching', () => {
  const cases: [string, string[]][] = [
    // #90: match keys fold '&' to 'and' — the same services, key spelling.
    ['Landscaping', ['lawn mowing', 'sprinkler and irrigation']],
    ['Plumbing', ['water heater installation and repair', 'drain cleaning']],
    ['HVAC / AC', ['duct cleaning']],
    ['Electrical', ['ev charger installation']],
    ['General handyman', ['tv mounting']],
    ['Masonry', ['concrete and patios']],
    ['Driveway paving', ['concrete and patios']],
    ['Flooring', ['hardwood refinishing']],
    ['Junk removal', ['estate cleanout']],
  ]
  for (const [parent, exact] of cases) {
    const cats = resolveMatchCategories(null, { categories: JSON.stringify([parent]) })
    assert.ok(cats.includes(parent.toLowerCase()), parent)
    for (const name of exact) assert.ok(cats.includes(name), parent + ' -> ' + name)
  }
  // Every exact service is covered by at least one parent.
  const covered = new Set(Object.values(EXACT_SERVICES_BY_PARENT).flat())
  for (const name of EXACT) assert.ok(covered.has(name.toLowerCase()), name)
})

test('expansion is parent -> exact only, never the reverse or sideways', () => {
  const exactOnly = resolveMatchCategories(null, { categories: JSON.stringify(['Lawn mowing']) })
  assert.deepEqual(exactOnly, ['lawn mowing'])
  const roofer = resolveMatchCategories(null, { categories: JSON.stringify(['Roofing']) })
  assert.deepEqual(roofer, ['roofing'])
  const plumber = resolveMatchCategories(null, { categories: JSON.stringify(['Plumbing']) })
  assert.equal(plumber.includes('lawn mowing'), false)
  assert.equal(plumber.includes('ev charger installation'), false)
  // Lead preferences expand the same way profile trades do.
  const fromPrefs = resolveMatchCategories({ categories: JSON.stringify(['Electrical']) }, null)
  assert.ok(fromPrefs.includes('ev charger installation'))
})

test('typed aliases canonicalize to the exact registry names', () => {
  const registry = [...PARENTS, ...EXACT]
  const canon = (raw: string) => canonicalizeCategories([raw], registry)[0]
  assert.equal(canon('lawn care'), 'Lawn mowing')
  assert.equal(canon('air duct cleaning'), 'Duct cleaning')
  assert.equal(canon('hot water heater'), 'Water heater installation & repair')
  assert.equal(canon('clogged drain'), 'Drain cleaning')
  assert.equal(canon('Tesla charger'), 'EV charger installation')
  assert.equal(canon('concrete patio'), 'Concrete & patios')
  assert.equal(canon('irrigation'), 'Sprinkler & irrigation')
  assert.equal(canon('mount TV'), 'TV mounting')
  assert.equal(canon('refinish floors'), 'Hardwood refinishing')
  assert.equal(canon('cleanout'), 'Estate cleanout')
})

test('smart Leads search resolves exact services by the words people type', () => {
  const registry = [...PARENTS, ...EXACT]
  const first = (q: string) => resolveLeadQuery(q, registry).services[0]?.name
  const has = (q: string, name: string) =>
    resolveLeadQuery(q, registry).services.some((s) => s.name === name)
  assert.equal(first('cut grass'), 'Lawn mowing')
  assert.equal(first('air duct cleaning'), 'Duct cleaning')
  assert.equal(first('water heater'), 'Water heater installation & repair')
  assert.equal(first('clogged drain'), 'Drain cleaning')
  assert.equal(first('Tesla charger'), 'EV charger installation')
  assert.ok(has('concrete patio', 'Concrete & patios'))
  assert.ok(has('sprinkler repair', 'Sprinkler & irrigation'))
  assert.ok(has('mount tv', 'TV mounting'))
  assert.ok(has('refinish floors', 'Hardwood refinishing'))
  assert.ok(has('estate cleanout', 'Estate cleanout'))
})

// Find a Pro directory (p240): the category filter uses the same
// parent-trade map as lead matching, so an exact service also shows
// Pros who only picked its parent — and never the reverse or sideways.
function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          const stmt = sqlite.prepare(sql)
          return {
            async run() {
              const res = stmt.run(...args)
              return { meta: { changes: Number(res.changes ?? 0) } }
            },
            async first<T>() {
              return (stmt.get(...args) as T | undefined) ?? null
            },
            async all() {
              return { results: stmt.all(...args) }
            },
          }
        },
      }
    },
  } as any
}

function directoryDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, full_name TEXT, email TEXT, phone TEXT, status TEXT, lat REAL, lng REAL);
    CREATE TABLE pro_profiles (
      user_id TEXT PRIMARY KEY, business_name TEXT, categories TEXT,
      service_area_zip TEXT, bio TEXT, avg_rating REAL, rating_count INTEGER,
      logo_key TEXT, banner_key TEXT, verified_status TEXT, verified_tier INTEGER,
      years_in_business INTEGER, visibility TEXT, created_at TEXT
    );
    CREATE TABLE subscriptions (user_id TEXT, status TEXT, current_period_end TEXT, source TEXT, stripe_subscription_id TEXT, external_id TEXT);
    CREATE TABLE profile_photos (pro_id TEXT, key TEXT, sort INTEGER, created_at TEXT);
    CREATE TABLE media (key TEXT, mime TEXT);
    CREATE TABLE bookings (pro_id TEXT, status TEXT);
  `)
  const seed = (id: string, cats: string[]) => {
    sqlite.prepare("INSERT INTO users (id, full_name, status) VALUES (?, ?, 'active')").run(id, id)
    sqlite.prepare(
      `INSERT INTO pro_profiles (user_id, business_name, categories, service_area_zip,
         avg_rating, rating_count, visibility, created_at)
       VALUES (?, ?, ?, '02908', 0, 0, 'live', '2026-12-09')`,
    ).run(id, id + ' Co', JSON.stringify(cats))
  }
  seed('plumber', ['Plumbing'])
  seed('landscaper', ['Landscaping'])
  seed('hvac', ['HVAC / AC'])
  seed('electrician', ['Electrical'])
  seed('handyman', ['General handyman'])
  seed('mason', ['Masonry'])
  seed('paver', ['Driveway paving'])
  seed('flooring', ['Flooring'])
  seed('junk', ['Junk removal'])
  seed('lawn_only', ['Lawn mowing'])
  seed('roofer', ['Roofing'])
  return d1(sqlite)
}

test('Find a Pro directory: exact services show parent-trade Pros', async () => {
  const db = directoryDb()
  const ids = async (category: string) =>
    (await listDirectoryPros(db, category)).map((r: any) => r.user_id).sort()
  assert.deepEqual(await ids('Water heater installation & repair'), ['plumber'])
  assert.deepEqual(await ids('Drain cleaning'), ['plumber'])
  assert.deepEqual(await ids('Duct cleaning'), ['hvac'])
  assert.deepEqual(await ids('EV charger installation'), ['electrician'])
  assert.deepEqual(await ids('TV mounting'), ['handyman'])
  assert.deepEqual(await ids('Concrete & patios'), ['mason', 'paver'])
  assert.deepEqual(await ids('Lawn mowing'), ['landscaper', 'lawn_only'])
  assert.deepEqual(await ids('Sprinkler & irrigation'), ['landscaper'])
  assert.deepEqual(await ids('Hardwood refinishing'), ['flooring'])
  assert.deepEqual(await ids('Estate cleanout'), ['junk'])
})

test('Find a Pro directory: no reverse, sideways, or filler Pros', async () => {
  const db = directoryDb()
  const ids = async (category: string) =>
    (await listDirectoryPros(db, category)).map((r: any) => r.user_id).sort()
  // Exact-only never claims the parent trade.
  assert.deepEqual(await ids('Landscaping'), ['landscaper'])
  assert.deepEqual(await ids('Plumbing'), ['plumber'])
  // Unrelated trades stay out, and an unknown service stays honestly empty.
  assert.deepEqual(await ids('Roofing'), ['roofer'])
  assert.equal((await ids('EV charger installation')).includes('plumber'), false)
  assert.deepEqual(await ids('Underwater basket weaving'), [])
})

test('migration 0100 adds the 22 p241 services and parents expand (p241)', () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`CREATE TABLE services (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
    category_group TEXT NOT NULL DEFAULT 'Other', icon TEXT NOT NULL DEFAULT 'x',
    requires_verification INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'approved', created_by TEXT,
    sort INTEGER NOT NULL DEFAULT 0, created_at TEXT
  )`)
  const sql = readFileSync(join(here, 'db/migrations/0100_more_exact_services.sql'), 'utf8')
  sqlite.exec(sql); sqlite.exec(sql)
  const rows = sqlite.prepare('SELECT name, sort, status FROM services ORDER BY sort').all() as any[]
  assert.equal(rows.length, 22)
  assert.deepEqual(rows.map((r) => r.sort), Array.from({length:22},(_,i)=>83+i))
  assert.ok(rows.every((r) => r.status === 'approved'))
  const cats = (p: string) => resolveMatchCategories(null, { categories: JSON.stringify([p]) })
  assert.ok(cats('Flooring').includes('carpet installation'))
  assert.ok(cats('Plumbing').includes('sump pump'))
  assert.ok(cats('Landscaping').includes('leaf removal'))
  assert.ok(cats('Tree removal / trimming').includes('stump grinding'))
  assert.equal(cats('Plumbing').includes('leaf removal'), false)
  assert.deepEqual(cats('Sump pump'), ['sump pump'])
  const registry = rows.map((r) => r.name)
  assert.equal(canonicalizeCategories(['radon'], registry)[0], 'Radon testing')
  assert.equal(canonicalizeCategories(['stump'], registry)[0], 'Stump grinding')
  assert.ok(resolveLeadQuery('sump pump', registry).services.some((s) => s.name === 'Sump pump'))
  assert.ok(resolveLeadQuery('crawl space', registry).services.some((s) => s.name === 'Crawl space work'))
})
