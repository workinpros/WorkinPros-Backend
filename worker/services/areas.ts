// Canonical realtor service areas (Gabriel, Nov 24): an area only counts
// when it names a real US city + state in "City, ST" form. The app only
// lets realtors pick cities from its ZIP/city dataset; the server enforces
// the same shape so junk text can never count toward a complete profile,
// directory eligibility, or search matching.

import { CITY_INDEX } from './cityIndex'

const US_STATES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID',
  'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS',
  'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK',
  'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV',
  'WI', 'WY', 'DC', 'PR', 'GU', 'VI', 'AS', 'MP',
])

/** Canonical "City, ST" for a typed area, or null when it is not a real
 *  city + state shape (no state, fake state code, or junk characters). */
export function canonicalArea(raw: unknown): string | null {
  const s = String(raw ?? '').trim().replace(/\s+/g, ' ')
  const m = s.match(/^([A-Za-z][A-Za-z .'-]*),\s*([A-Za-z]{2})$/)
  if (!m) return null
  const state = m[2].toUpperCase()
  if (!US_STATES.has(state)) return null
  const cityRaw = m[1].trim()
  if (cityRaw.length < 2) return null
  const mixed = /[a-z]/.test(cityRaw) && /[A-Z]/.test(cityRaw)
  const city = mixed
    ? cityRaw
    : cityRaw.toLowerCase().replace(/\b[a-z]/g, (ch) => ch.toUpperCase())
  return `${city}, ${state}`
}

/** The valid, canonical, de-duplicated areas from a stored/submitted list. */
let cityMapsCache: { byName: Map<string, string>; byNameState: Map<string, string> } | null = null

function cityMaps() {
  if (cityMapsCache) return cityMapsCache
  const byName = new Map<string, string>()
  const byNameState = new Map<string, string>()
  for (const line of CITY_INDEX.split('\n')) {
    const i = line.lastIndexOf('|')
    if (i < 1) continue
    const city = line.slice(0, i)
    const state = line.slice(i + 1)
    const label = `${city}, ${state}`
    const key = city.toLowerCase()
    if (!byName.has(key)) byName.set(key, label)
    byNameState.set(`${key}|${state}`, label)
  }
  cityMapsCache = { byName, byNameState }
  return cityMapsCache
}

/**
 * Resolve any stored or typed area to a canonical "City, ST" using the
 * real city dataset — the same rules the app applies (Gabriel, Nov 24):
 * "City, ST" must name a city that actually exists in that state; a bare
 * city name resolves to the dataset's first match (profiles saved before
 * the area rules carry bare names like "Providence"); anything else
 * ("Gibberish", "Boston, XX") is not a real place and resolves to null.
 */
export function resolveArea(raw: unknown): string | null {
  const s = String(raw ?? '').trim().replace(/\s+/g, ' ')
  if (!s) return null
  const withState = s.match(/^([A-Za-z][A-Za-z .'-]*),\s*([A-Za-z]{2})$/)
  if (withState) {
    const state = withState[2].toUpperCase()
    if (!US_STATES.has(state)) return null
    const city = withState[1].trim()
    if (city.length < 2) return null
    return cityMaps().byNameState.get(`${city.toLowerCase()}|${state}`) ?? null
  }
  if (!/^[A-Za-z][A-Za-z .'-]*$/.test(s) || s.length < 2) return null
  return cityMaps().byName.get(s.toLowerCase()) ?? null
}

export function validAreas(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of list) {
    const c = resolveArea(item)
    if (c && !seen.has(c.toLowerCase())) {
      seen.add(c.toLowerCase())
      out.push(c)
    }
  }
  return out
}
