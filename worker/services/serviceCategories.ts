/** Canonicalize pro trade lists against the services registry.
 *  Legacy profiles sometimes stored `"🏠 Roofing"` (icon + name) or aliases like
 *  "Remodeling" / "Tree removal", which broke checkbox matching and wasted the
 *  trade cap — so Tree removal looked like it wouldn't save.
 */

import { parseCategoryList } from './leadCategories'

/** Strip leading emoji / punctuation so "🏠 Roofing" → "Roofing". */
export function stripCategoryDecor(name: string): string {
  return String(name || '')
    .replace(/^[^a-z0-9]+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function normalizeCategoryKey(name: string): string {
  // #90: '&' and 'and' are the same word in a service name (see
  // leadCategories.categoryKey) — fold so 'Packing and Unpacking'
  // typed anywhere equals the registry's 'Packing & Unpacking'.
  return stripCategoryDecor(name)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Common free-text / legacy labels → registry names. (#90: a folded-key
 * index is built under the map — alias literals may carry '&'.) */
export const CATEGORY_ALIASES: Record<string, string> = {
  remodeling: 'General contracting',
  remodel: 'General contracting',
  'home remodeling': 'General contracting',
  'tree removal': 'Tree removal / trimming',
  'tree trimming': 'Tree removal / trimming',
  'tree service': 'Tree removal / trimming',
  trees: 'Tree removal / trimming',
  arborist: 'Tree removal / trimming',
  hvac: 'HVAC / AC',
  'hvac/ac': 'HVAC / AC',
  ac: 'HVAC / AC',
  'air conditioning': 'HVAC / AC',
  plumbing: 'Plumbing',
  electrical: 'Electrical',
  electrician: 'Electrical',
  roofing: 'Roofing',
  roof: 'Roofing',
  landscaping: 'Landscaping',
  landscape: 'Landscaping',
  handyman: 'General handyman',
  'general handyman': 'General handyman',
  painting: 'Exterior painting',
  'exterior paint': 'Exterior painting',
  'interior paint': 'Interior painting',
  movers: 'Local Moving',
  'moving company': 'Local Moving',
  relocation: 'Local Moving',
  // p419: renamed service, same row. The old names stay working aliases
  // for old jobs, older clients, and the words people still type.
  'real estate photography & videography': 'Home photography & videography',
  'real estate photography': 'Home photography & videography',
  photography: 'Home photography & videography',
  videography: 'Home photography & videography',
  'home photography': 'Home photography & videography',
  'home videography': 'Home photography & videography',
  'real estate videography': 'Home photography & videography',
  'real estate video': 'Home photography & videography',
  'property photography': 'Home photography & videography',
  'property video': 'Home photography & videography',
  // Exact services (migration 0099) — words people actually type.
  'lawn care': 'Lawn mowing',
  mowing: 'Lawn mowing',
  'air duct cleaning': 'Duct cleaning',
  'air duct': 'Duct cleaning',
  'ductwork cleaning': 'Duct cleaning',
  'water heater': 'Water heater installation & repair',
  'hot water heater': 'Water heater installation & repair',
  'clogged drain': 'Drain cleaning',
  'drain unclogging': 'Drain cleaning',
  'ev charger': 'EV charger installation',
  'tesla charger': 'EV charger installation',
  'car charger': 'EV charger installation',
  concrete: 'Concrete & patios',
  patio: 'Concrete & patios',
  'concrete patio': 'Concrete & patios',
  irrigation: 'Sprinkler & irrigation',
  sprinklers: 'Sprinkler & irrigation',
  'mount tv': 'TV mounting',
  'tv mount': 'TV mounting',
  'refinish floors': 'Hardwood refinishing',
  'floor refinishing': 'Hardwood refinishing',
  'hardwood floor refinishing': 'Hardwood refinishing',
  cleanout: 'Estate cleanout',
  'estate cleanup': 'Estate cleanout',
  // More exact services (migration 0100).
  'dryer vent': 'Dryer vent cleaning',
  'new carpet': 'Carpet installation',
  blinds: 'Blinds & shades',
  closet: 'Closet organization',
  'shower door': 'Glass & shower doors',
  'leaf cleanup': 'Leaf removal',
  leaves: 'Leaf removal',
  'retaining wall': 'Retaining walls',
  sealcoating: 'Driveway sealcoating',
  stump: 'Stump grinding',
  'landscape lighting': 'Outdoor lighting',
  shed: 'Sheds',
  'home addition': 'Home additions',
  radon: 'Radon testing',
  'home appraisal': 'Appraisal',
  'structural engineer': 'Structural engineering',
  'construction cleaning': 'Post-construction cleaning',
  'oil tank': 'Oil tank removal',
  sump: 'Sump pump',
  'water filter': 'Water filtration',
  'crawl space': 'Crawl space work',
}

const ALIASES_BY_FOLDED_KEY = new Map(
  Object.entries(CATEGORY_ALIASES).map(([k, v]) => [normalizeCategoryKey(k), v] as const),
)

/** The one alias lookup: raw spelling or folded key, same answer. */
export function categoryAliasFor(key: string): string | undefined {
  return CATEGORY_ALIASES[key] ?? ALIASES_BY_FOLDED_KEY.get(key)
}

export function canonicalizeCategories(
  raw: unknown,
  serviceNames: string[],
  max = 15,
): string[] {
  const byKey = new Map<string, string>()
  for (const name of serviceNames) {
    const key = normalizeCategoryKey(name)
    if (key && !byKey.has(key)) byKey.set(key, name)
  }

  const seen = new Set<string>()
  const out: string[] = []
  for (const item of parseCategoryList(raw as any)) {
    const key = normalizeCategoryKey(item)
    if (!key) continue
    const alias = categoryAliasFor(key)
    const canonical =
      (alias ? byKey.get(normalizeCategoryKey(alias)) : undefined)
      || byKey.get(key)
      || stripCategoryDecor(item)
      || item.trim()
    const ck = normalizeCategoryKey(canonical)
    if (!ck || ck === 'other' || seen.has(ck)) continue
    seen.add(ck)
    out.push(canonical)
    if (out.length >= max) break
  }
  return out
}

export function categoryListIncludes(list: string[], serviceName: string): boolean {
  const key = normalizeCategoryKey(serviceName)
  if (!key) return false
  return list.some((c) => normalizeCategoryKey(c) === key)
}

export function categoriesEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  return a.every((v, i) => v === b[i])
}
