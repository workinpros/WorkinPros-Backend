// Geocoding adapter. Google Maps when GOOGLE_MAPS_KEY is set, else free OpenStreetMap/Nominatim.
// Falls back across providers and to Zippopotam.us for US ZIP centroids so posting is not blocked
// when one upstream is down or misconfigured.

import type { Env } from '../types'
import { fetchWithTimeout } from './fetchTimeout'

// p362: every provider call is bounded. Geocoding already falls back
// across providers, so a hung one must fail into the next, not hold the
// request. Autocomplete is as-you-type and gets the tighter bound.
const GEOCODE_TIMEOUT_MS = 5000
const SUGGEST_TIMEOUT_MS = 4000

export interface GeoPoint { lat: number; lng: number }
export interface GeoAddress { zip: string | null; city: string | null; region: string | null }

/** Pull a US 5-digit ZIP from free text when present. */
export function extractUsZip(text: string): string | null {
  const m = String(text || '').match(/\b(\d{5})(?:-\d{4})?\b/)
  return m ? m[1] : null
}

function isZipOnlyQuery(q: string): string | null {
  const m = q.trim().match(/^(\d{5})(?:\s*,?\s*(?:US|USA|United States))?$/i)
  return m ? m[1] : null
}

export async function geocode(env: Env, address: string): Promise<GeoPoint | null> {
  const q = address?.trim()
  if (!q) return null
  const embeddedZip = extractUsZip(q)

  try {
    let point = env.GOOGLE_MAPS_KEY
      ? await geocodeGoogle(env.GOOGLE_MAPS_KEY, q)
      : await geocodeNominatim(q)

    // If Google is configured but failed (bad key, billing, ZERO_RESULTS), try Nominatim.
    if (!point && env.GOOGLE_MAPS_KEY) {
      point = await geocodeNominatim(q)
    }

    // Full street/neighborhood query failed — resolve via ZIP centroid.
    if (!point && embeddedZip) {
      point = await geocodeUsZip(env, embeddedZip)
    }

    return point
  } catch {
    return embeddedZip ? geocodeUsZip(env, embeddedZip) : null
  }
}

export async function reverseGeocode(env: Env, lat: number, lng: number): Promise<GeoAddress | null> {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  try {
    if (env.GOOGLE_MAPS_KEY) {
      const g = await reverseGeocodeGoogle(env.GOOGLE_MAPS_KEY, lat, lng)
      if (g?.zip) return g
    }
    return reverseGeocodeNominatim(lat, lng)
  } catch {
    return null
  }
}

function componentValue(components: any[] | undefined, type: string): string | null {
  const hit = components?.find((c) => Array.isArray(c.types) && c.types.includes(type))
  return hit?.short_name || hit?.long_name || null
}

async function reverseGeocodeGoogle(key: string, lat: number, lng: number): Promise<GeoAddress | null> {
  const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${key}`
  const res = await fetchWithTimeout(url, undefined, GEOCODE_TIMEOUT_MS)
  if (!res.ok) return null
  const data = (await res.json()) as any
  for (const result of data?.results ?? []) {
    const comps = result?.address_components
    const zip = componentValue(comps, 'postal_code')
    if (!zip) continue
    const city =
      componentValue(comps, 'locality')
      || componentValue(comps, 'postal_town')
      || componentValue(comps, 'sublocality')
      || componentValue(comps, 'administrative_area_level_2')
    const region = componentValue(comps, 'administrative_area_level_1')
    return { zip: zip.slice(0, 5), city, region }
  }
  return null
}

async function reverseGeocodeNominatim(lat: number, lng: number): Promise<GeoAddress | null> {
  const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'PropertyPros/1.0 (reverse geocoding)' } }, GEOCODE_TIMEOUT_MS)
  if (!res.ok) return null
  const data = (await res.json()) as any
  const a = data?.address || {}
  const zip = typeof a.postcode === 'string' ? a.postcode.match(/\b\d{5}\b/)?.[0] ?? null : null
  const city = a.city || a.town || a.village || a.hamlet || a.suburb || null
  const region = a.state || null
  return zip ? { zip, city, region } : null
}

/** Resolve a US ZIP through structured lookups, ending at Zippopotam.us (no API key). */
async function geocodeUsZip(env: Env, zip: string): Promise<GeoPoint | null> {
  const z = zip.slice(0, 5)
  if (!/^\d{5}$/.test(z)) return null

  if (env.GOOGLE_MAPS_KEY) {
    const g = await geocodeGoogle(env.GOOGLE_MAPS_KEY, `${z}, USA`)
    if (g) return g
  }

  const n = await geocodeNominatim(`${z}, USA`)
  if (n) return n

  return geocodeZippopotam(z)
}

export interface ZipPlace extends GeoPoint { city: string | null; region: string | null }

/** Resolve a US ZIP to coordinates plus city/state for UI feedback while typing.
 * Zippopotam answers in one call with a place name and state abbreviation;
 * fall back to the geocode + reverse-geocode chain when it cannot. */
export async function lookupZipPlace(env: Env, zip: string): Promise<ZipPlace | null> {
  const z = zip.slice(0, 5)
  if (!/^\d{5}$/.test(z)) return null
  try {
    const res = await fetchWithTimeout(`https://api.zippopotam.us/us/${z}`, undefined, GEOCODE_TIMEOUT_MS)
    // #92: a clean 404 from Zippopotam is a definitive 'not a US ZIP' —
    // a fake ZIP like 00000 used to fall through to the full geocode
    // chain (Google, Nominatim, …) and stall for ~6 seconds before
    // failing anyway. Only an upstream failure (5xx / network) earns
    // the fallback chain.
    if (res.status === 404) return null
    if (res.ok) {
      const data = (await res.json()) as any
      const place = data?.places?.[0]
      const lat = place?.latitude != null ? parseFloat(place.latitude) : NaN
      const lng = place?.longitude != null ? parseFloat(place.longitude) : NaN
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return {
          lat,
          lng,
          city: place?.['place name'] ?? null,
          region: place?.['state abbreviation'] ?? null,
        }
      }
    }
  } catch {
    /* fall through to the geocode chain */
  }
  const point = await geocode(env, `${z}, USA`)
  if (!point) return null
  const addr = await reverseGeocode(env, point.lat, point.lng).catch(() => null)
  return { lat: point.lat, lng: point.lng, city: addr?.city ?? null, region: addr?.region ?? null }
}

async function geocodeZippopotam(zip: string): Promise<GeoPoint | null> {
  try {
    const res = await fetchWithTimeout(`https://api.zippopotam.us/us/${zip}`, undefined, GEOCODE_TIMEOUT_MS)
    if (!res.ok) return null
    const data = (await res.json()) as {
      places?: { latitude?: string; longitude?: string }[]
    }
    const place = data?.places?.[0]
    const lat = place?.latitude != null ? parseFloat(place.latitude) : NaN
    const lng = place?.longitude != null ? parseFloat(place.longitude) : NaN
    if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng }
  } catch {
    /* ignore */
  }
  return null
}

// p370 (Gabriel, Dec 14: ZIP center): the only point a public payload may
// carry for a pro is the center of their public service-area ZIP — never
// users.lat/lng, which signup and PATCH /auth/me set from the typed street
// address. US_ZIPS / CITY_INDEX hold ZIP and city names only, no points, so
// the center comes from the same Zippopotam lookup /geo/zip already answers
// with first: a searcher and a pro in one ZIP measure from the same point.
// A junk, unknown, or unreachable ZIP is null — no street fallback, and no
// looser geocode chain that could invent a point for a ZIP that is not real.
// Successes are kept for the isolate (a ZIP center does not move); failures
// are not, so an upstream outage heals on the next request.
const zipCenterCache = new Map<string, GeoPoint>()
const zipCenterInFlight = new Map<string, Promise<GeoPoint | null>>()

export async function publicZipCenter(raw: unknown): Promise<GeoPoint | null> {
  const m = String(raw ?? '').trim().match(/^(\d{5})(?:-\d{4})?$/)
  if (!m) return null
  const zip = m[1]
  const cached = zipCenterCache.get(zip)
  if (cached) return cached
  const inFlight = zipCenterInFlight.get(zip)
  if (inFlight) return inFlight
  const lookup = geocodeZippopotam(zip)
    .then((pt) => {
      if (!pt || !Number.isFinite(pt.lat) || !Number.isFinite(pt.lng)
        || Math.abs(pt.lat) > 90 || Math.abs(pt.lng) > 180) return null
      zipCenterCache.set(zip, pt)
      return pt
    })
    .catch(() => null)
    .finally(() => { zipCenterInFlight.delete(zip) })
  zipCenterInFlight.set(zip, lookup)
  return lookup
}

async function geocodeGoogle(key: string, q: string): Promise<GeoPoint | null> {
  // Bare ZIP → component filter (more reliable than free-text alone).
  const zipOnly = isZipOnlyQuery(q)
  const url = zipOnly
    ? `https://maps.googleapis.com/maps/api/geocode/json?components=${encodeURIComponent(`postal_code:${zipOnly}|country:US`)}&key=${key}`
    : `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(q)}&components=country:US&key=${key}`
  const res = await fetchWithTimeout(url, undefined, GEOCODE_TIMEOUT_MS)
  if (!res.ok) return null
  const data = (await res.json()) as any
  const loc = data?.results?.[0]?.geometry?.location
  return loc ? { lat: loc.lat, lng: loc.lng } : null
}

async function geocodeNominatim(q: string): Promise<GeoPoint | null> {
  // Bare ZIP lookups ("02301" / "02301, USA") via free-text search return wildly wrong
  // centroids on Nominatim; the structured postalcode query is accurate. Detect and route.
  const zipOnly = isZipOnlyQuery(q)
  const url = zipOnly
    ? `https://nominatim.openstreetmap.org/search?format=json&limit=1&postalcode=${zipOnly}&country=us`
    : `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=us&q=${encodeURIComponent(q)}`
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'PropertyPros/1.0 (geocoding)' } }, GEOCODE_TIMEOUT_MS)
  if (!res.ok) return null
  const data = (await res.json()) as any[]
  const hit = data?.[0]
  return hit ? { lat: parseFloat(hit.lat), lng: parseFloat(hit.lon) } : null
}

// Address autocomplete suggestions for the shared address-autocomplete UI. Google when keyed,
// else free Photon. Never throws — returns [] on any failure.
export interface AddressSuggestion {
  label: string
  lat: number
  lng: number
  /** Structured parts, present when the match is a real property address —
   *  lets forms fill street / city / state / ZIP separately. */
  street?: string
  city?: string
  state?: string
  zip?: string
  /** False only for street-level results: the street is verified but the
   *  house number is not in the provider's data. Clients must not present
   *  these as fully verified. */
  verified?: boolean
}

const US_STATE_CODES_BY_NAME: Record<string, string> = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA',
  colorado: 'CO', connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC',
  florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL',
  indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA',
  maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI',
  minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT',
  nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ',
  'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC',
  'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR',
  pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC',
  'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT',
  vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV',
  wisconsin: 'WI', wyoming: 'WY',
}

function stateCode(name: unknown): string | undefined {
  const n = String(name || '').trim().toLowerCase()
  if (!n) return undefined
  if (/^[a-z]{2}$/.test(n)) return n.toUpperCase()
  return US_STATE_CODES_BY_NAME[n]
}

// ── Address-query understanding ─────────────────────────────────────────────
// As-you-type address search must never "correct" the street the user typed
// into a different street (the Nov 29 report: "169 Sandringham Ave" suggested
// "169 South Saint John Avenue, Pasadena"). Both providers fuzzy-match, so
// every candidate is verified against the query before it is shown: when the
// query carries a house number, the candidate's number must equal it, and
// every distinctive street-name word the user typed must appear in the
// candidate's street name (abbreviations expanded, partial words allowed).
// Candidates that fail are dropped, not demoted — an empty list with manual
// entry beats a confident wrong address.

const STREET_TYPE_WORDS: Record<string, string> = {
  ave: 'avenue', av: 'avenue', avenue: 'avenue', st: 'street', str: 'street', street: 'street',
  rd: 'road', road: 'road', blvd: 'boulevard', boulevard: 'boulevard', dr: 'drive', drive: 'drive',
  ln: 'lane', lane: 'lane', ct: 'court', court: 'court', cir: 'circle', circle: 'circle',
  hwy: 'highway', highway: 'highway', pkwy: 'parkway', parkway: 'parkway', ter: 'terrace',
  terrace: 'terrace', pl: 'place', place: 'place', sq: 'square', square: 'square',
  trl: 'trail', trail: 'trail', way: 'way', xing: 'crossing', crossing: 'crossing',
  ext: 'extension', extension: 'extension', rdg: 'ridge', ridge: 'ridge',
}
const DIRECTIONAL_WORDS: Record<string, string> = {
  n: 'north', north: 'north', s: 'south', south: 'south', e: 'east', east: 'east',
  w: 'west', west: 'west', ne: 'northeast', northeast: 'northeast', nw: 'northwest',
  northwest: 'northwest', se: 'southeast', southeast: 'southeast', sw: 'southwest', southwest: 'southwest',
}

interface ParsedAddressQuery { number?: string; distinctive: string[]; partialLast?: boolean }

function tokenizeStreet(text: string): string[] {
  return String(text || '').toLowerCase().replace(/[.,#]/g, ' ').split(/\s+/).filter(Boolean)
}

const SPELLED_ORDINALS: Record<string, string> = {
  first: '1', second: '2', third: '3', fourth: '4', fifth: '5', sixth: '6',
  seventh: '7', eighth: '8', ninth: '9', tenth: '10', eleventh: '11', twelfth: '12',
  thirteenth: '13', fourteenth: '14', fifteenth: '15', sixteenth: '16',
  seventeenth: '17', eighteenth: '18', nineteenth: '19', twentieth: '20',
}

/** "Fifth" and "5th" are the same street token; "42nd" is "42". */
function suffixForOrdinal(n: string): string {
  if (n === '1' || n === '21') return 'st'
  if (n === '2' || n === '22') return 'nd'
  if (n === '3' || n === '23') return 'rd'
  return 'th'
}

function canonOrdinal(tok: string): string {
  if (SPELLED_ORDINALS[tok]) return SPELLED_ORDINALS[tok]
  const m = tok.match(/^(\d+)(st|nd|rd|th)$/)
  return m ? m[1] : tok
}

/** Normalize one street token for comparison: expand the street-type word and
 * directionals, and read a leading "St" as Saint (St John Ave), never Street. */
function normalizeStreetToken(tok: string, isFirst: boolean): string {
  const c = canonOrdinal(tok)
  if (c !== tok) return c
  if (isFirst && (tok === 'st' || tok === 'saint')) return 'saint'
  return STREET_TYPE_WORDS[tok] || DIRECTIONAL_WORDS[tok] || tok
}

function parseAddressQuery(q: string): ParsedAddressQuery {
  const tokens = tokenizeStreet(q)
  if (tokens.length && tokens.every((t) => /^\d+$/.test(t))) return { distinctive: [] }
  let i = 0
  let number: string | undefined
  if (tokens.length > 1 && /^\d+[a-z]?$/.test(tokens[0])) { number = tokens[0]; i = 1 }
  const street: string[] = []
  for (; i < tokens.length; i++) {
    street.push(tokens[i])
    if (STREET_TYPE_WORDS[tokens[i]]) break // type word ends the street portion
  }
  const distinctive = street
    .map((t, idx) => normalizeStreetToken(t, idx === 0))
    .filter((t) => !Object.values(STREET_TYPE_WORDS).includes(t) && !Object.values(DIRECTIONAL_WORDS).includes(t))
  // The street portion ended WITHOUT a type word (the query just stops) means
  // the last street word may still be half-typed; a type word after it means
  // the word is complete and must match exactly.
  const endedWithType = street.length > 0 && !!STREET_TYPE_WORDS[street[street.length - 1]]
  return { number, distinctive, partialLast: !endedWithType && distinctive.length > 0 }
}

function tokenMatches(queryTok: string, candTok: string, allowPrefix: boolean): boolean {
  if (queryTok === candTok) return true
  if (!allowPrefix) return false
  // Partial word while typing: "sandr" may complete to "sandringham".
  return Math.min(queryTok.length, candTok.length) >= 3
    && (candTok.startsWith(queryTok) || queryTok.startsWith(candTok))
}

/** The street-name words of a candidate against the query's distinctive words.
 * Only the query's last word may prefix-match, and only while it is still
 * being typed — a completed word ("Sandringham", followed by "Ave") must
 * match exactly, so "Sandra Drive" can never answer it. */
function streetNameMatches(parsed: ParsedAddressQuery, candidateStreet: string): boolean {
  if (!parsed.distinctive.length) return true
  const cand = tokenizeStreet(candidateStreet).map((t, idx) => normalizeStreetToken(t, idx === 0))
  return parsed.distinctive.every((qt, qi) =>
    cand.some((ct) => tokenMatches(qt, ct, !!parsed.partialLast && qi === parsed.distinctive.length - 1)))
}

/** A candidate street (e.g. "Sandringham Avenue") against the parsed query. */
function streetMatches(parsed: ParsedAddressQuery, candidateStreet: string, candidateNumber?: string): boolean {
  if (parsed.number) {
    if (!candidateNumber) return false // a street-level hit is not a property address
    if (candidateNumber.replace(/\D/g, '') !== parsed.number.replace(/\D/g, '')) return false
  }
  return streetNameMatches(parsed, candidateStreet)
}

interface Candidate { s: AddressSuggestion; streetName: string; number?: string }

function filterAndRank(cands: Candidate[], parsed: ParsedAddressQuery, bias?: GeoPoint): AddressSuggestion[] {
  const kept = cands.filter((cd) => streetMatches(parsed, cd.streetName, cd.number))
  if (bias) {
    kept.sort((a, b) => distanceMiles(bias, a.s) - distanceMiles(bias, b.s))
  }
  const out = kept.slice(0, 5).map((cd) => cd.s)
  if (out.length || !parsed.number) return out
  // Tier 2: the providers know the street but carry no house numbers for it
  // (common in OpenStreetMap). Offer the street itself — the number stays the
  // user's own typed number, the street/city/state/ZIP are the verified
  // parts — so a real street is never answered with silence or a wrong one.
  const seenStreets = new Set<string>()
  const tier2: Candidate[] = []
  for (const cd of cands) {
    if (cd.number || !cd.streetName) continue
    if (!streetNameMatches(parsed, cd.streetName)) continue
    const zip = cd.s.label.match(/\b(\d{5})\b/)?.[1]
    if (!zip) continue
    const key = (cd.streetName + '|' + cd.s.label).toLowerCase()
    if (seenStreets.has(key)) continue
    seenStreets.add(key)
    const street = parsed.number + ' ' + cd.streetName
    const label = cd.s.label.startsWith(cd.streetName)
      ? street + cd.s.label.slice(cd.streetName.length)
      : street + ', ' + cd.s.label
    tier2.push({
      s: {
        ...cd.s,
        label,
        street,
        city: cd.s.city || cd.s.label.split(',')[1]?.trim() || undefined,
        state: cd.s.state || stateCode(cd.s.label.split(',')[2]?.trim()),
        zip,
        verified: false,
      },
      streetName: cd.streetName,
    })
  }
  if (bias) tier2.sort((a, b) => distanceMiles(bias, a.s) - distanceMiles(bias, b.s))
  return tier2.slice(0, 5).map((cd) => cd.s)
}

export async function suggestAddresses(env: Env, q: string, bias?: GeoPoint): Promise<AddressSuggestion[]> {
  const query = (q ?? '').trim()
  if (query.length < 3) return []
  const parsed = parseAddressQuery(query)
  try {
    if (env.GOOGLE_MAPS_KEY) {
      const google = await suggestGoogle(env.GOOGLE_MAPS_KEY, query, bias)
      const kept = filterAndRank(google, parsed, bias)
      if (kept.length) return kept
      // A configured key that yields nothing usable (Places not enabled,
      // restricted, quota, or every hit failed verification) must not silence
      // autocomplete — fall through to the free Photon lookup.
    }
    let photon = await suggestPhoton(query, bias)
    // OpenStreetMap usually stores numbered streets numerically ("5th
    // Avenue") where people type them spelled out ("Fifth Avenue") — ask
    // both ways and merge when the query spells an ordinal.
    const numericForm = query.toLowerCase().split(/\s+/)
      .map((t) => SPELLED_ORDINALS[t.replace(/[.,]/g, '')] ? SPELLED_ORDINALS[t.replace(/[.,]/g, '')] + suffixForOrdinal(SPELLED_ORDINALS[t.replace(/[.,]/g, '')]) : t)
      .join(' ')
    if (numericForm !== query.toLowerCase()) {
      const more = await suggestPhoton(numericForm, bias).catch(() => [] as Candidate[])
      const seenLabels = new Set(photon.map((cd) => cd.s.label))
      photon = photon.concat(more.filter((cd) => !seenLabels.has(cd.s.label)))
    }
    return filterAndRank(photon, parsed, bias)
  } catch {
    return []
  }
}

async function suggestPhoton(q: string, bias?: GeoPoint): Promise<Candidate[]> {
  // Photon (OpenStreetMap data) is built for as-you-type search: it completes partial words
  // ('Provid' finds Providence) where plain Nominatim search needs whole words and found
  // nothing. The bbox spans all 50 states; digit-only queries are read as ZIP prefixes and
  // matched against postcodes, so '029' suggests the real 029xx places instead of noise.
  const digitQuery = /^\d+$/.test(q)
  const tag = digitQuery ? '&osm_tag=place:postcode' : ''
  const biasPart = bias ? '&lat=' + bias.lat + '&lon=' + bias.lng : ''
  const url = 'https://photon.komoot.io/api/?q=' + encodeURIComponent(q) + '&limit=30&lang=en&bbox=-171,18,-66,72' + tag + biasPart
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'WorkinPros/1.0 (address autocomplete)' } }, SUGGEST_TIMEOUT_MS)
  if (!res.ok) return []
  const data = (await res.json()) as any
  const digitsOnly = digitQuery
  const seen = new Set<string>()
  const out: Candidate[] = []
  for (const f of data?.features ?? []) {
    const prop = (f?.properties ?? {}) as Record<string, any>
    if (prop.countrycode !== 'US') continue
    const postcode = String(prop.postcode || '')
    const zipNamed = /^\d{5}$/.test(String(prop.name || '')) && String(prop.name).startsWith(q)
    if (digitsOnly && !((postcode && postcode.startsWith(q)) || zipNamed)) continue
    const street = [prop.housenumber, prop.street].filter(Boolean).join(' ')
    const parts = [street || prop.name, prop.city, prop.state, postcode]
      .map((x: any) => String(x || '').trim())
      .filter((x: string, i: number, arr: string[]) => x && arr.indexOf(x) === i)
    const label = parts.join(', ')
    const coords = f?.geometry?.coordinates
    if (!label || !Array.isArray(coords) || seen.has(label)) continue
    seen.add(label)
    const zip5 = postcode.match(/^\d{5}/)?.[0]
    const structured: Partial<AddressSuggestion> = street && zip5
      ? {
          street,
          city: String(prop.city || prop.town || prop.village || '').trim() || undefined,
          state: stateCode(prop.state),
          zip: zip5,
        }
      : {}
    out.push({
      s: { label, lat: coords[1], lng: coords[0], ...structured },
      streetName: String(prop.street || (prop.osm_key === 'highway' ? prop.name || '' : '')),
      number: prop.housenumber ? String(prop.housenumber) : undefined,
    })
    if (!digitsOnly && out.length >= 12) break
  }
  // Fetching wide (30) lets real ZIP places surface past same-numbered roads; ZIP-prefix
  // results read best sorted, like the app's own ZIP list.
  if (digitsOnly) out.sort((x, y) => x.s.label.localeCompare(y.s.label))
  return out
}

async function suggestGoogle(key: string, q: string, bias?: GeoPoint): Promise<Candidate[]> {
  // Places Autocomplete is the as-you-type API. (The Geocoding API used here
  // before is a one-shot geocoder: for loose input it returns its single best
  // interpretation, which can be a completely different street — that was the
  // "169 Sandringham Ave" -> Pasadena bug.) Predictions carry no structured
  // parts, so each is resolved through Place Details.
  const params = new URLSearchParams({ input: q, types: 'address', components: 'country:us' })
  params.set('key', key)
  if (bias) {
    params.set('location', bias.lat + ',' + bias.lng)
    params.set('radius', '50000')
  }
  const res = await fetchWithTimeout('https://maps.googleapis.com/maps/api/place/autocomplete/json?' + params.toString(), undefined, SUGGEST_TIMEOUT_MS)
  if (!res.ok) return []
  const data = (await res.json()) as any
  if (data?.status && data.status !== 'OK' && data.status !== 'ZERO_RESULTS') return []
  const preds = (data?.predictions ?? []).slice(0, 5)
  const out = await Promise.all(preds.map(async (p: any): Promise<Candidate | null> => {
    try {
      const dp = new URLSearchParams({ place_id: String(p.place_id), fields: 'address_components,geometry,formatted_address' })
      dp.set('key', key)
      const dres = await fetchWithTimeout('https://maps.googleapis.com/maps/api/place/details/json?' + dp.toString(), undefined, SUGGEST_TIMEOUT_MS)
      if (!dres.ok) return null
      const dj = (await dres.json()) as any
      const r = dj?.result
      if (!r) return null
      const comps = r.address_components as any[] | undefined
      const num = componentValue(comps, 'street_number') || undefined
      const route = componentValue(comps, 'route') || undefined
      const street = [num, route].filter(Boolean).join(' ') || undefined
      const zip = componentValue(comps, 'postal_code')?.slice(0, 5) || undefined
      const parts: Partial<AddressSuggestion> = street && zip
        ? {
            street,
            city: componentValue(comps, 'locality') || componentValue(comps, 'postal_town') || undefined,
            state: componentValue(comps, 'administrative_area_level_1') || undefined,
            zip,
          }
        : {}
      const label = String(r.formatted_address || p.description || '')
      if (!label) return null
      return {
        s: { label, lat: r.geometry?.location?.lat, lng: r.geometry?.location?.lng, ...parts },
        streetName: route || '',
        number: num,
      }
    } catch {
      return null
    }
  }))
  return out.filter((x): x is Candidate => !!x)
}

// Haversine distance in miles — used to refine bounding-box lead matches.
export function distanceMiles(a: GeoPoint, b: GeoPoint): number {
  const R = 3958.8
  const dLat = ((b.lat - a.lat) * Math.PI) / 180
  const dLng = ((b.lng - a.lng) * Math.PI) / 180
  const lat1 = (a.lat * Math.PI) / 180
  const lat2 = (b.lat * Math.PI) / 180
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

// #62: pre-engagement lead distances are shown as a range band, never
// the exact number. The Pro controls the center the distance is measured
// from, so tenth-of-a-mile precision would let repeated checks triangulate
// a hidden home. The band ceiling replaces the number everywhere a lead
// distance leaves the server before engagement; radius gates and filters
// keep using the exact distance internally.
export const LEAD_DISTANCE_BAND_CEILINGS = [1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50, 75, 100]

export function bandLeadDistance(distanceMi: number): { distance_mi: number; distance_band: string } {
  const d = Number.isFinite(distanceMi) && distanceMi > 0 ? distanceMi : 0
  let ceiling = LEAD_DISTANCE_BAND_CEILINGS.find((b) => d <= b)
  if (ceiling == null) ceiling = Math.ceil(d / 25) * 25
  return { distance_mi: ceiling, distance_band: `within ${ceiling} mi` }
}

// Bounding box (deg) around a point for a SQL pre-filter before Haversine refinement.
export function boundingBox(p: GeoPoint, radiusMi: number) {
  const latDelta = radiusMi / 69
  const lngDelta = radiusMi / (69 * Math.max(Math.cos((p.lat * Math.PI) / 180), 0.01))
  return { minLat: p.lat - latDelta, maxLat: p.lat + latDelta, minLng: p.lng - lngDelta, maxLng: p.lng + lngDelta }
}
