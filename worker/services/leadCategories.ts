/** Shared lead-matching category helpers (profile trades + optional lead prefs). */

export function parseCategoryList(raw: string | null | undefined | unknown[]): string[] {
  if (Array.isArray(raw)) return raw.map(String).map((s) => s.trim()).filter(Boolean)
  try {
    const parsed = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? parsed.map(String).map((s) => s.trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

function categoryKey(name: string): string {
  return String(name || '')
    .replace(/^[^a-z0-9]+/i, '')
    // #90: '&' and 'and' are the same word in a service name — 'Packing
    // and Unpacking' typed by a person is the registry's 'Packing &
    // Unpacking'. Keys are comparison-only, so fold to one spelling.
    .replace(/&/g, ' and ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/** p419: Gabriel renamed "Real estate photography & videography" to
 *  "Home photography & videography" - the same service and registry row
 *  (migration 0107 renames the row and every stored name reference).
 *  Stored picks and jobs are names, not service ids, so the old names
 *  stay aliases here: an older client, a cached name, or a row on either
 *  side of the migration reads and matches as the new one. The pre-0096
 *  name and icon-prefixed legacy picks count too. Mirrors
 *  mobile/src/serviceRename.ts. */
const RENAMED_SERVICES: Record<string, string> = {
  'real estate photography & videography': 'Home photography & videography',
  'real estate photography': 'Home photography & videography',
}

// #90: lookups arrive folded ('and' spelling), so index the map by its
// own folded keys too.
const RENAMED_BY_KEY = new Map(
  Object.entries(RENAMED_SERVICES).map(([k, v]) => [categoryKey(k), v] as const),
)

/** The current name for a renamed service; every other name as given. */
export function renamedServiceName(name: string): string {
  const clean = String(name || '').trim()
  return RENAMED_BY_KEY.get(categoryKey(clean)) || clean
}

/** Lowercased match key, old and new names landing on the same key. */
export function categoryMatchKey(name: string): string {
  return categoryKey(renamedServiceName(name))
}

export function mergeCategoryLists(...lists: string[][]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const list of lists) {
    for (const raw of list) {
      const s = renamedServiceName(String(raw))
      if (!s) continue
      const key = categoryMatchKey(s)
      if (!key || seen.has(key)) continue
      seen.add(key)
      out.push(s.replace(/^[^a-z0-9]+/i, '').replace(/\s+/g, ' ').trim() || s)
    }
  }
  return out
}

/**
 * Exact services (migration 0099) covered by a broader parent trade.
 * Matching is exact-category, so without this a homeowner posting
 * "Water heater installation & repair" would vanish from the matched
 * feed and notification fan-out of every Pro who only picked Plumbing.
 * Parent -> exact only: picking an exact service does not claim the
 * whole parent trade. Keys and values are lowercased registry names.
 */
export const EXACT_SERVICES_BY_PARENT: Record<string, string[]> = {
  landscaping: ['lawn mowing', 'sprinkler & irrigation', 'leaf removal'],
  plumbing: ['water heater installation & repair', 'drain cleaning', 'sump pump', 'water filtration'],
  'hvac / ac': ['duct cleaning', 'dryer vent cleaning'],
  electrical: ['ev charger installation', 'outdoor lighting'],
  'general handyman': ['tv mounting', 'blinds & shades', 'closet organization'],
  masonry: ['concrete & patios', 'retaining walls'],
  'driveway paving': ['concrete & patios', 'driveway sealcoating'],
  flooring: ['hardwood refinishing', 'carpet installation'],
  'junk removal': ['estate cleanout'],
  'tree removal / trimming': ['stump grinding'],
  'deck building': ['deck staining'],
  'general contracting': ['home additions', 'sheds'],
  'home inspection': ['radon testing', 'energy audit'],
  'house cleaning': ['post-construction cleaning'],
  'bathroom remodel': ['glass & shower doors'],
  'foundation repair': ['crawl space work'],
  excavation: ['oil tank removal'],
}

/**
 * Lowercased profile-category names that satisfy a Find a Pro directory
 * filter: the requested service itself, plus every parent trade that
 * covers it (same map as lead matching above). Parent -> exact only, so
 * filtering Landscaping never pulls in a Lawn-mowing-only Pro, and an
 * exact service never pulls in an unrelated trade.
 */
export function directoryCategoryNames(category: string): string[] {
  const key = categoryMatchKey(category)
  if (!key) return []
  const out = new Set([key])
  // p419: the directory filter is a LIKE over stored JSON names, so a
  // renamed service also answers to its old stored names until every
  // row is migrated or healed.
  for (const [oldKey, current] of Object.entries(RENAMED_SERVICES)) {
    if (categoryKey(current) === key) out.add(oldKey)
  }
  for (const [parent, exact] of Object.entries(EXACT_SERVICES_BY_PARENT)) {
    // #90: exact names arrive folded; the map's literals may carry '&'.
    if (exact.some((x) => categoryKey(x) === key)) out.add(parent)
  }
  // p455 (audit 84): directory-only snow crosswalk. People use "Snow
  // plow" and "Snow removal" interchangeably, and the clients carry the
  // pair in searchServiceNames — but a one-category directory fetch
  // never applied it, so about half the snow Pros never showed. This
  // helper feeds ONLY the directory; lead matching and notifications
  // (resolveMatchCategories) keep the two trades separate.
  if (key === 'snow plow') out.add('snow removal')
  if (key === 'snow removal') out.add('snow plow')
  // #90: the directory filter LIKEs these names against stored JSON,
  // whose spelling may use the other conjunction — emit both spellings.
  for (const name of [...out]) {
    if (name.includes(' and ')) out.add(name.replace(/ and /g, ' & '))
    if (name.includes(' & ')) out.add(name.replace(/ & /g, ' and '))
  }
  return [...out]
}

/** Lowercased union used for SQL-free category matching. */
export function resolveMatchCategories(
  prefs: { categories?: string } | null,
  profile: { categories?: string } | null,
): string[] {
  const fromProfile = parseCategoryList(profile?.categories ?? null).map(categoryMatchKey)
  const fromPrefs = parseCategoryList(prefs?.categories ?? null).map(categoryMatchKey)
  const out = new Set([...fromProfile, ...fromPrefs].filter(Boolean))
  for (const key of [...out]) {
    // #90: exact names join folded, or an '&' service would never match
    // the folded keys the rest of the set (and the callers) compare by.
    for (const exact of EXACT_SERVICES_BY_PARENT[key] || []) out.add(categoryMatchKey(exact))
  }
  return [...out]
}
