// #101: a realtor whose service-area geocode failed at save time was
// invisible in local search forever — no error, no retry. These tests
// pin the new behavior: missing areas are computed exactly, the fill
// merges in served order and never throws, and the backfill pass
// heals incomplete profiles (and only those).

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import {
  backfillRealtorAreasGeo, fillMissingAreaGeo, missingGeoAreas, parseAreasGeo,
} from './services/realtorAreasGeo'

const okGeo = async (_env: any, q: string) =>
  q.startsWith('Providence') ? { lat: 41.824, lng: -71.4128 } : null
const allGeo = async (_env: any, q: string) =>
  q.startsWith('Providence') ? { lat: 41.824, lng: -71.4128 } : { lat: 41.7, lng: -71.5 }

test('missingGeoAreas + parseAreasGeo: exact, defensive', () => {
  const geo = parseAreasGeo(JSON.stringify([
    { name: 'Providence, RI', lat: 41.824, lng: -71.4128 },
    { name: 'Bogus, RI', lat: 'x', lng: 0 },
    { name: 'Far, RI', lat: 123, lng: 0 },
    'junk',
  ]))
  assert.deepEqual(geo, [{ name: 'Providence, RI', lat: 41.824, lng: -71.4128 }])
  assert.deepEqual(
    missingGeoAreas(['Providence, RI', 'Cranston, RI'], geo),
    ['Cranston, RI'],
  )
  assert.deepEqual(missingGeoAreas([], geo), [])
})

test('fillMissingAreaGeo: fills what it can, keeps order, reports the rest', async () => {
  const { geo, stillMissing } = await fillMissingAreaGeo(
    {}, ['Cranston, RI', 'Providence, RI'], [], okGeo,
  )
  assert.deepEqual(geo, [{ name: 'Providence, RI', lat: 41.824, lng: -71.4128 }])
  assert.deepEqual(stillMissing, ['Cranston, RI'])

  const again = await fillMissingAreaGeo({}, ['Providence, RI'], geo, allGeo)
  assert.deepEqual(again.stillMissing, [])
  assert.equal(again.geo.length, 1, 'existing point is kept, not duplicated')
})

function sqliteArgs(sql: string, args: SQLInputValue[]): SQLInputValue[] {
  const marks = sql.match(/\?/g) ?? []
  const nums = [...sql.matchAll(/\?(\d+)/g)].map((m) => m[1])
  if (marks.length === nums.length && nums.length > 0 && new Set(nums).size === 1 && args.length === 1) {
    return [{ [nums[0]]: args[0] } as unknown as SQLInputValue]
  }
  return args
}

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const boundStmt = (bound: SQLInputValue[]) => ({
        sql,
        args: bound,
        async run() {
          const res = sqlite.prepare(sql).run(...bound)
          return { meta: { changes: Number(res.changes ?? 0) } }
        },
        async first<T>() {
          return (sqlite.prepare(sql).get(...bound) as T | undefined) ?? null
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...bound) }
        },
      })
      return {
        ...boundStmt([]),
        bind(...args: SQLInputValue[]) {
          return boundStmt(sqliteArgs(sql, args))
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
    CREATE TABLE users (
      id TEXT PRIMARY KEY, role TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
      deleted_at TEXT
    );
    CREATE TABLE realtor_profiles (
      user_id TEXT PRIMARY KEY, areas_served TEXT, areas_geo TEXT, updated_at TEXT
    , visibility_chosen_at TEXT);
  `)
  const add = (id: string, areas: string, geo: string | null) => {
    sqlite.prepare("INSERT INTO users (id, role) VALUES (?, 'realtor')").run(id)
    sqlite.prepare('INSERT INTO realtor_profiles (user_id, areas_served, areas_geo) VALUES (?, ?, ?)')
      .run(id, areas, geo)
  }
  add('victim', '["Providence, RI"]', '[]')
  add('partial', '["Providence, RI","Cranston, RI"]',
    '[{"name":"Providence, RI","lat":41.824,"lng":-71.4128}]')
  add('complete', '["Providence, RI"]',
    '[{"name":"Providence, RI","lat":41.824,"lng":-71.4128}]')
  add('stuck', '["Cranston, RI"]', null)
  return { sqlite, db: d1(sqlite) as any }
}

test('backfill: heals incomplete profiles, leaves complete ones alone', async () => {
  const { sqlite, db } = openDb()
  const r = await backfillRealtorAreasGeo(db, {}, 25, allGeo)
  assert.equal(r.scanned, 3, 'victim + partial + stuck are candidates')
  assert.equal(r.healed, 3)
  assert.equal(r.stillMissing, 0)
  const victim = sqlite.prepare("SELECT areas_geo FROM realtor_profiles WHERE user_id = 'victim'").get() as any
  assert.deepEqual(JSON.parse(victim.areas_geo), [{ name: 'Providence, RI', lat: 41.824, lng: -71.4128 }])
  const partial = sqlite.prepare("SELECT areas_geo FROM realtor_profiles WHERE user_id = 'partial'").get() as any
  assert.equal(JSON.parse(partial.areas_geo).length, 2, 'partial gained its missing point')
})

test('backfill: oldest-tried first, so unresolvable profiles cannot hog every run', async () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY, role TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
      deleted_at TEXT
    );
    CREATE TABLE realtor_profiles (
      user_id TEXT PRIMARY KEY, areas_served TEXT, areas_geo TEXT, updated_at TEXT
    , visibility_chosen_at TEXT);
  `)
  const add = (id: string, updatedAt: string) => {
    sqlite.prepare("INSERT INTO users (id, role) VALUES (?, 'realtor')").run(id)
    sqlite.prepare('INSERT INTO realtor_profiles (user_id, areas_served, areas_geo, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, '["Providence, RI"]', '[]', updatedAt)
  }
  add('newer', '2026-12-02T00:00:00Z')
  add('older', '2026-12-01T00:00:00Z')
  const db = d1(sqlite) as any
  const r = await backfillRealtorAreasGeo(db, {}, 1, allGeo)
  assert.equal(r.scanned, 1, 'limit still applies')
  const older = sqlite.prepare("SELECT areas_geo FROM realtor_profiles WHERE user_id = 'older'").get() as any
  const newer = sqlite.prepare("SELECT areas_geo FROM realtor_profiles WHERE user_id = 'newer'").get() as any
  assert.equal(JSON.parse(older.areas_geo).length, 1, 'the oldest-tried profile is attempted first')
  assert.equal(newer.areas_geo, '[]', 'the newer profile waits for the next run')
})

test('backfill: a still-failing lookup is counted, not hidden, and not written', async () => {
  const { sqlite, db } = openDb()
  const r = await backfillRealtorAreasGeo(db, {}, 25, okGeo)
  assert.equal(r.healed, 1, 'only the victim heals (Providence resolves)')
  assert.ok(r.stillMissing >= 2, 'Cranston failures stay visible in the counts')
  const stuck = sqlite.prepare("SELECT areas_geo FROM realtor_profiles WHERE user_id = 'stuck'").get() as any
  assert.equal(stuck.areas_geo, null, 'no partial write for a still-failing profile')
})
