// Smart Leads search (p211): rule-based query resolution + scoring.
// Covers Gabriel's Dec 6 phone cases as regressions:
//  (1) "Roofing jobs near me" must resolve to Roofing only — a door job
//      ("Install new door") must NOT appear.
//  (2) "Fence installation" must return fence jobs only — door and
//      roofing jobs must NOT appear.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { applyLeadSearch, resolveLeadQuery, scoreLeadForQuery } from './services/leadSearch'
import { listOpenProjects } from './db/queries'

// The services registry (106 services; p419 photography rename, migration 0107).
const REGISTRY = [
  'Roofing', 'Driveway paving', 'Masonry', 'Fence installation', 'Deck building',
  'Window replacement', 'Door installation', 'Siding', 'Gutters & downspouts',
  'Exterior painting', 'Pressure washing', 'Chimney service', 'Bathroom remodel',
  'Kitchen remodel', 'Basement finishing', 'Interior painting', 'Flooring',
  'Electrical', 'Plumbing', 'HVAC / AC', 'Lighting installation',
  'Drywall & plastering', 'Furniture assembly', 'General handyman', 'Landscaping',
  'Tree removal / trimming', 'Pool service', 'Junk removal', 'Snow removal',
  'General contracting', 'Foundation repair', 'Property management', 'Pest control',
  'Solar panel installation', 'Garage door repair', 'Home security', 'Locksmith',
  'Snow Plow', 'Local Moving', 'Long-Distance Moving', 'International Moving',
  'International Shipping', 'Furniture & Appliance Shipping', 'Packing & Unpacking',
  'Loading & Unloading', 'Storage Services', 'Residential Moving',
  'Commercial & Office Moving', 'Moving & hauling', 'House cleaning',
  'Commercial cleaning', 'Appliance repair', 'Carpet cleaning', 'Window cleaning',
  'Water damage restoration', 'Fire damage restoration', 'Mold remediation',
  'Home inspection', 'Insulation', 'Septic services', 'Well services',
  'Waterproofing', 'Demolition', 'Excavation', 'Countertop installation',
  'Cabinet installation', 'Tile installation', 'Home automation',
  'Generator installation', 'Home photography & videography', 'Home staging',
  'Architectural services', 'Land surveying', 'Interior design',
  'Duct cleaning', 'Water heater installation & repair', 'Drain cleaning',
  'EV charger installation', 'TV mounting', 'Hardwood refinishing',
  'Concrete & patios', 'Lawn mowing', 'Sprinkler & irrigation', 'Estate cleanout',
  'Dryer vent cleaning', 'Carpet installation', 'Blinds & shades', 'Closet organization', 'Glass & shower doors', 'Leaf removal', 'Retaining walls', 'Driveway sealcoating', 'Stump grinding', 'Deck staining', 'Outdoor lighting', 'Sheds', 'Home additions', 'Radon testing', 'Energy audit', 'Appraisal', 'Structural engineering', 'Post-construction cleaning', 'Oil tank removal', 'Sump pump', 'Water filtration', 'Crawl space work',
]

const names = (q: string) => resolveLeadQuery(q, REGISTRY).services.map((s) => s.name)

const doorJob = { title: 'Install new door', category: 'Door installation', description: 'Need a new front door installed' }
const roofJob = { title: 'Roof replacement', category: 'Roofing', description: 'Full tear-off and re-shingle' }
const fenceJob = { title: 'New fence for backyard', category: 'Fence installation', description: 'Wood privacy fence, about 120 feet' }
const plumbJob = { title: 'Replace broken toilet', category: 'Plumbing', description: 'Toilet runs constantly' }
const lawnJob = { title: 'Weekly lawn mowing', category: 'Landscaping', description: 'Cut grass and trim edges' }

test('"cut grass" resolves to Lawn mowing and still matches old Landscaping lawn jobs', () => {
  const r = resolveLeadQuery('cut grass', REGISTRY)
  assert.deepEqual(r.services.map((s) => s.name), ['Lawn mowing'])
  assert.equal(scoreLeadForQuery(lawnJob, r) > 0, true)
  assert.equal(scoreLeadForQuery(plumbJob, r), 0)
})

test('"fix toilet" resolves to Plumbing', () => {
  const r = resolveLeadQuery('fix toilet', REGISTRY)
  assert.deepEqual(r.services.map((s) => s.name), ['Plumbing'])
  assert.equal(scoreLeadForQuery(plumbJob, r) > 0, true)
  assert.equal(scoreLeadForQuery(roofJob, r), 0)
})

test('"roof leak" resolves to Roofing only — the shared word "leak" must not drag in Plumbing', () => {
  const r = resolveLeadQuery('roof leak', REGISTRY)
  assert.deepEqual(r.services.map((s) => s.name), ['Roofing'])
  assert.equal(scoreLeadForQuery(roofJob, r), 100)
  assert.equal(scoreLeadForQuery(plumbJob, r), 0)
})

test('regression (phone case 1): "Roofing jobs near me" filters to roofing — door job excluded', () => {
  const r = resolveLeadQuery('Roofing jobs near me', REGISTRY)
  assert.equal(r.empty, false)
  assert.deepEqual(r.services.map((s) => s.name), ['Roofing'])
  assert.deepEqual(r.keywords, [])
  const { rows, total } = applyLeadSearch([doorJob, roofJob, fenceJob], r)
  assert.equal(total, 1)
  assert.deepEqual(rows, [roofJob])
})

test('regression (phone case 2): "Fence installation" returns fence jobs only', () => {
  const r = resolveLeadQuery('Fence installation', REGISTRY)
  assert.deepEqual(r.services.map((s) => s.name), ['Fence installation'])
  const { rows, total } = applyLeadSearch([doorJob, roofJob, fenceJob], r)
  assert.equal(total, 1)
  assert.deepEqual(rows, [fenceJob])
})

test('misspellings resolve to the intended service', () => {
  assert.deepEqual(names('roofng'), ['Roofing'])
  assert.deepEqual(names('plumbng'), ['Plumbing'])
  assert.deepEqual(names('landscapng'), ['Landscaping'])
})

test('plurals resolve like singulars', () => {
  assert.deepEqual(names('fences'), ['Fence installation'])
  const r = resolveLeadQuery('toilets', REGISTRY)
  assert.deepEqual(r.services.map((s) => s.name), ['Plumbing'])
})

test('filler-only query ("jobs near me") is empty, not "match everything"', () => {
  const r = resolveLeadQuery('jobs near me', REGISTRY)
  assert.equal(r.empty, true)
  assert.deepEqual(applyLeadSearch([doorJob, roofJob], r), { rows: [], total: 0 })
})

test('keyword search requires ALL keywords — one shared word is not a match', () => {
  const r = resolveLeadQuery('purple wallpaper', REGISTRY)
  assert.deepEqual(r.services, [])
  assert.deepEqual([...r.keywords].sort(), ['purple', 'wallpaper'])
  const half = { title: 'Purple accent wall', category: 'Interior painting', description: 'One wall painted purple' }
  const full = { title: 'Hang purple wallpaper', category: 'Interior painting', description: 'Wallpaper install in nursery' }
  assert.equal(scoreLeadForQuery(half, r), 0)
  assert.equal(scoreLeadForQuery(full, r), 60)
})

test('ranking: category match beats title keywords beats description keywords', () => {
  const r = resolveLeadQuery('roof leak', REGISTRY)
  const cat = { title: 'Shingle work', category: 'Roofing', description: 'Steep pitch' }
  const titled = { title: 'Roof leak repair', category: 'General handyman', description: 'Patch and seal' }
  const described = { title: 'Attic work', category: 'General handyman', description: 'There is a roof leak above the attic' }
  const { rows } = applyLeadSearch([described, titled, cat], r)
  assert.deepEqual(rows, [cat, titled, described])
})

test('trade boost lifts a same-tier trade job but never above a stronger match', () => {
  const r = resolveLeadQuery('leak', REGISTRY)
  const plumb = { title: 'Pipe work', category: 'Plumbing', description: 'Under-sink job' }
  const roof = { title: 'Shingle work', category: 'Roofing', description: 'Steep pitch' }
  // Both are problem-inferred category matches (90). The pro's own trade wins the tie.
  const boosted = applyLeadSearch([plumb, roof], r, { trades: ['roofing'] })
  assert.deepEqual(boosted.rows, [roof, plumb])
  // A named category match (100) still beats a boosted problem match (90+5).
  const named = resolveLeadQuery('roofing', REGISTRY)
  const mixed = applyLeadSearch([plumb, roof], named, { trades: ['plumbing'] })
  assert.deepEqual(mixed.rows, [roof])
})

test('total counts ALL matches before pagination slices', () => {
  const r = resolveLeadQuery('roofing', REGISTRY)
  const jobs = Array.from({ length: 5 }, (_, i) => ({
    title: `Roof job ${i}`, category: 'Roofing', description: 'Shingles',
  }))
  const page1 = applyLeadSearch(jobs, r, { limit: 2, offset: 0 })
  assert.equal(page1.total, 5)
  assert.equal(page1.rows.length, 2)
  const page3 = applyLeadSearch(jobs, r, { limit: 2, offset: 4 })
  assert.equal(page3.total, 5)
  assert.equal(page3.rows.length, 1)
  const seen = new Set([...page1.rows, ...applyLeadSearch(jobs, r, { limit: 2, offset: 2 }).rows, ...page3.rows].map((j) => j.title))
  assert.equal(seen.size, 5) // pages partition the matches — no duplicates
})

// ── listOpenProjects: unavailable statuses never reach search candidates ──

type SQLInputValue = string | number | null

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
            async all<T>() {
              return { results: sqlite.prepare(sql).all(...args) as T[] }
            },
          }
        },
      }
    },
  } as unknown as D1Database
}

test('listOpenProjects excludes closed/cancelled/awarded/completed and honors the search limit', async () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`CREATE TABLE projects (
    id TEXT PRIMARY KEY, owner_id TEXT, title TEXT, description TEXT, category TEXT,
    budget_min_cents INTEGER, budget_max_cents INTEGER, photo_keys TEXT DEFAULT '[]',
    status TEXT, lat REAL, lng REAL, created_at TEXT
  )`)
  // p449 (audit 122): listOpenProjects only feeds jobs whose owner is a
  // live account, so the mini-schema needs the users table it checks.
  sqlite.exec("CREATE TABLE users (id TEXT PRIMARY KEY, status TEXT, deleted_at TEXT)")
  sqlite.prepare("INSERT INTO users (id, status, deleted_at) VALUES ('owner1', 'active', NULL)").run()
  const ins = sqlite.prepare(
    'INSERT INTO projects (id, owner_id, title, description, category, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  const statuses = ['open', 'quoted', 'awarded', 'cancelled', 'closed', 'completed', 'deleted']
  statuses.forEach((s, i) => ins.run(`p${i}`, 'owner1', `Job ${s}`, 'desc', 'Roofing', s, `2026-12-0${i + 1}T00:00:00.000Z`))
  const db = d1(sqlite)
  const rows = await listOpenProjects(db, {})
  assert.deepEqual(rows.map((r) => r.status).sort(), ['open', 'quoted'])
  const limited = await listOpenProjects(db, { limit: 1 })
  assert.equal(limited.length, 1)
})

test('dirty words resolve to real cleaning services (p352)', () => {
  for (const q of ['dir', 'dirt', 'dirty']) {
    const names = resolveLeadQuery(q, REGISTRY).services.map((x) => x.name)
    assert.ok(names.includes('House cleaning'), q + ' ' + names)
    assert.ok(names.includes('Carpet cleaning'), q + ' ' + names)
  }
  const car = resolveLeadQuery('dirty car', REGISTRY).services.map((x) => x.name)
  assert.ok(!car.includes('Carpet cleaning') && !car.includes('House cleaning'), car.join(','))
  // p356: production smoke caught generic cleaning tying the specific
  // phrase in Leads; the named thing must stand without it.
  for (const [q, want] of [['dirty windows', 'Window cleaning'], ['dirty window', 'Window cleaning'], ['dirty driveway', 'Pressure washing'], ['dirty siding', 'Pressure washing']]) {
    const names = resolveLeadQuery(q, REGISTRY).services.map((x) => x.name)
    assert.ok(names.includes(want), q + ' ' + names)
    assert.ok(!names.includes('House cleaning') && !names.includes('Carpet cleaning'), q + ' ' + names)
  }
  const carpet = resolveLeadQuery('dirty carpet', REGISTRY).services.map((x) => x.name)
  assert.ok(carpet.includes('Carpet cleaning') && !carpet.includes('House cleaning'), carpet.join(','))
})
