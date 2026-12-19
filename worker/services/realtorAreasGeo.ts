// #101: realtor service-area geocoding that can fail LOUDLY and heal.
//
// A realtor's areas_served are "City, ST" names; areas_geo is the
// geocoded center of each, written at profile save. Local search
// matches realtors by those points — so when a save-time lookup
// failed, the area was silently dropped from areas_geo and the
// realtor vanished from local search: no error, no record, no
// retry, forever (until they happened to re-save).
//
// Now: the save path reports the unmapped areas (the PATCH response
// carries areas_geo_missing, and the failure is logged), and the
// hourly backfill below keeps retrying every incomplete profile
// until each served area has its point.

import { validAreas } from './areas'
import { geocode, type GeoPoint } from './geocode'

export interface AreaGeoPoint { name: string; lat: number; lng: number }

type GeocodeFn = (env: any, query: string) => Promise<GeoPoint | null>

function jsonArr(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : []
    } catch { return [] }
  }
  return []
}

/** Stored areas_geo, keeping only well-formed, in-range points. */
export function parseAreasGeo(raw: unknown): AreaGeoPoint[] {
  const out: AreaGeoPoint[] = []
  for (const g of jsonArr(raw) as any[]) {
    if (!g || typeof g.name !== 'string') continue
    const lat = Number(g.lat)
    const lng = Number(g.lng)
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) continue
    out.push({ name: g.name, lat, lng })
  }
  return out
}

/** Served areas (canonical order) that have no geocoded point yet. */
export function missingGeoAreas(areas: string[], geo: AreaGeoPoint[]): string[] {
  const have = new Set(geo.map((g) => g.name.toLowerCase()))
  return areas.filter((a) => !have.has(a.toLowerCase()))
}

/**
 * Geocode every served area that lacks a point and merge the results
 * back in served order. Never throws: a failed lookup just leaves the
 * area in stillMissing for the next retry.
 */
export async function fillMissingAreaGeo(
  env: any, areas: string[], existing: AreaGeoPoint[],
  geocodeFn: GeocodeFn = geocode,
): Promise<{ geo: AreaGeoPoint[]; stillMissing: string[] }> {
  const byName = new Map(existing.map((g) => [g.name.toLowerCase(), g]))
  for (const name of missingGeoAreas(areas, existing)) {
    const pt = await geocodeFn(env, `${name}, USA`).catch(() => null)
    if (pt && Number.isFinite(pt.lat) && Number.isFinite(pt.lng)) {
      byName.set(name.toLowerCase(), { name, lat: pt.lat, lng: pt.lng })
    }
  }
  const geo = areas
    .map((a) => byName.get(a.toLowerCase()))
    .filter((g): g is AreaGeoPoint => !!g)
  return { geo, stillMissing: missingGeoAreas(areas, geo) }
}

/**
 * One backfill pass: find active realtors whose stored areas_geo is
 * incomplete (missing entirely or shorter than the served list),
 * retry the missing lookups, and write back any profile that gained
 * a point. Bounded per run; the cron calls it hourly, so a transient
 * geocoder outage heals itself and a hard failure stays visible in
 * the counts instead of silently hiding a realtor.
 */
export async function backfillRealtorAreasGeo(
  db: D1Database, env: any, limit = 25,
  geocodeFn: GeocodeFn = geocode,
): Promise<{ scanned: number; healed: number; stillMissing: number }> {
  const { results } = await db.prepare(
    `SELECT rp.user_id, rp.areas_served, rp.areas_geo
     FROM realtor_profiles rp
     JOIN users u ON u.id = rp.user_id
     WHERE u.role = 'realtor' AND u.status = 'active' AND u.deleted_at IS NULL
       AND rp.areas_served IS NOT NULL AND rp.areas_served <> ''
       AND rp.areas_served <> '[]'
       AND (rp.areas_geo IS NULL OR rp.areas_geo = '' OR rp.areas_geo = '[]'
            OR json_array_length(rp.areas_geo) < json_array_length(rp.areas_served))
     ORDER BY rp.updated_at ASC, rp.user_id ASC
     LIMIT ?`,
  ).bind(limit).all<any>()
  let healed = 0
  let stillMissing = 0
  for (const row of results ?? []) {
    const areas = validAreas(jsonArr(row.areas_served))
    if (!areas.length) continue
    const existing = parseAreasGeo(row.areas_geo)
    if (!missingGeoAreas(areas, existing).length) continue
    const filled = await fillMissingAreaGeo(env, areas, existing, geocodeFn)
    stillMissing += filled.stillMissing.length
    if (filled.geo.length > existing.length) {
      await db.prepare(
        "UPDATE realtor_profiles SET areas_geo = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id = ?",
      ).bind(JSON.stringify(filled.geo), row.user_id).run()
      healed++
    }
  }
  return { scanned: (results ?? []).length, healed, stillMissing }
}
