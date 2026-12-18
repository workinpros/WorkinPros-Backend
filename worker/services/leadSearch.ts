/**
 * Rule-based smart search for the Pro Leads feed — no AI, no network calls.
 *
 * Resolves a pro's free text ("cut grass", "fix toilet", "roof leak",
 * "roofing jobs near me") against the LIVE services registry, then scores
 * candidate projects so service/exact matches rank above loose keyword
 * hits. Mirrors the app's serviceSuggest problem rules so the suggestion
 * dropdown and the result list agree.
 */

import { CATEGORY_ALIASES } from './serviceCategories'
import { renamedServiceName } from './leadCategories'

export interface ResolvedService {
  name: string
  /** 2 = the query named the service (name / alias / phrase), 1 = inferred from problem words. */
  strength: 2 | 1
}

export interface ResolvedLeadQuery {
  services: ResolvedService[]
  /** Leftover meaningful tokens; a job's text must hit ALL of them to match on keywords. */
  keywords: string[]
  /** True when nothing searchable remains (e.g. "jobs near me"). */
  empty: boolean
}

export interface SearchableProject {
  title?: string | null
  description?: string | null
  category?: string | null
}

/** Words that carry no trade meaning in a job search. */
const HARD_FILLER = new Set([
  'job', 'jobs', 'work', 'near', 'me', 'my', 'the', 'a', 'an', 'for', 'to',
  'of', 'and', 'or', 'in', 'around', 'area', 'local', 'find', 'finding',
  'look', 'looking', 'wanted', 'please', 'hire', 'hiring', 'someone',
  'somebody', 'nearby', 'service', 'services', 'help', 'with', 'from',
  'get', 'getting', 'need', 'needed', 'needs',
])

/** Verbs dropped only when they did not name a service or problem first. */
const SOFT_VERBS = new Set([
  'fix', 'fixes', 'fixing', 'fixed', 'repair', 'repairs', 'repairing',
  'replace', 'replacing', 'install', 'installing', 'remove', 'removing',
  'broken', 'leaking', 'leaky',
])

/** Multi-word phrases that name a service outright. */
const PHRASE_RULES: { phrase: string; service: string }[] = [
  { phrase: 'cut grass', service: 'Lawn mowing' },
  { phrase: 'grass cutting', service: 'Lawn mowing' },
  { phrase: 'mow the lawn', service: 'Lawn mowing' },
  { phrase: 'mow lawn', service: 'Lawn mowing' },
  { phrase: 'lawn mowing', service: 'Lawn mowing' },
  { phrase: 'lawn care', service: 'Lawn mowing' },
  { phrase: 'roof leak', service: 'Roofing' },
  { phrase: 'water heater', service: 'Water heater installation & repair' },
  { phrase: 'air duct cleaning', service: 'Duct cleaning' },
  { phrase: 'duct cleaning', service: 'Duct cleaning' },
  { phrase: 'drain cleaning', service: 'Drain cleaning' },
  { phrase: 'clogged drain', service: 'Drain cleaning' },
  { phrase: 'ev charger', service: 'EV charger installation' },
  { phrase: 'tesla charger', service: 'EV charger installation' },
  { phrase: 'car charger', service: 'EV charger installation' },
  { phrase: 'concrete patio', service: 'Concrete & patios' },
  { phrase: 'mount tv', service: 'TV mounting' },
  { phrase: 'tv mount', service: 'TV mounting' },
  { phrase: 'refinish floors', service: 'Hardwood refinishing' },
  { phrase: 'floor refinishing', service: 'Hardwood refinishing' },
  { phrase: 'estate cleanout', service: 'Estate cleanout' },
  { phrase: 'dryer vent', service: 'Dryer vent cleaning' },
  { phrase: 'new carpet', service: 'Carpet installation' },
  { phrase: 'shower door', service: 'Glass & shower doors' },
  { phrase: 'leaf removal', service: 'Leaf removal' },
  { phrase: 'leaf cleanup', service: 'Leaf removal' },
  { phrase: 'retaining wall', service: 'Retaining walls' },
  { phrase: 'sealcoating', service: 'Driveway sealcoating' },
  { phrase: 'stump grinding', service: 'Stump grinding' },
  { phrase: 'deck staining', service: 'Deck staining' },
  { phrase: 'outdoor lighting', service: 'Outdoor lighting' },
  { phrase: 'home addition', service: 'Home additions' },
  { phrase: 'radon', service: 'Radon testing' },
  { phrase: 'energy audit', service: 'Energy audit' },
  { phrase: 'appraisal', service: 'Appraisal' },
  { phrase: 'structural engineer', service: 'Structural engineering' },
  { phrase: 'oil tank', service: 'Oil tank removal' },
  { phrase: 'sump pump', service: 'Sump pump' },
  { phrase: 'water filtration', service: 'Water filtration' },
  { phrase: 'crawl space', service: 'Crawl space work' },
  { phrase: 'air conditioning', service: 'HVAC / AC' },
  { phrase: 'bed bugs', service: 'Pest control' },
  { phrase: 'locked out', service: 'Locksmith' },
  { phrase: 'garage door', service: 'Garage door repair' },
  { phrase: 'hot water', service: 'Plumbing' },
  // p419: renamed from Real estate photography & videography. Phrases,
  // so the old words are consumed whole - "estate" must not drag in
  // Estate cleanout and "real" must not become a required keyword.
  { phrase: 'real estate photography videography', service: 'Home photography & videography' },
  { phrase: 'real estate photography', service: 'Home photography & videography' },
  { phrase: 'real estate videography', service: 'Home photography & videography' },
  { phrase: 'real estate video', service: 'Home photography & videography' },
  { phrase: 'real estate photos', service: 'Home photography & videography' },
  { phrase: 'property photography', service: 'Home photography & videography' },
  { phrase: 'property video', service: 'Home photography & videography' },
  { phrase: 'property photos', service: 'Home photography & videography' },
  { phrase: 'listing photos', service: 'Home photography & videography' },
  { phrase: 'listing video', service: 'Home photography & videography' },
  { phrase: 'home photography', service: 'Home photography & videography' },
  { phrase: 'home videography', service: 'Home photography & videography' },
  { phrase: 'home video', service: 'Home photography & videography' },
  { phrase: 'drone shots', service: 'Home photography & videography' },
]

/** Problem words -> the trade that fixes them. Mirrors mobile serviceSuggest. */
const PROBLEM_RULES: { service: string; triggers: string[] }[] = [
  // p352: mirrors mobile dirty/dirt cleaning read; no car-detailing service exists.
  { service: 'House cleaning', triggers: ['clean my house', 'clean the house', 'house cleaner', 'home cleaning', 'housekeeper', 'maid', 'dir', 'dirt', 'dirty', 'filthy', 'messy'] },
  { service: 'Carpet cleaning', triggers: ['dirty carpet', 'carpet stain', 'stain', 'stains', 'dir', 'dirt', 'dirty'] },
  { service: 'Window cleaning', triggers: ['dirty windows', 'dirty window', 'window washing'] },
  { service: 'Plumbing', triggers: ['leak', 'leaking', 'leaky', 'drip', 'dripping', 'faucet', 'sink', 'toilet', 'clog', 'clogged', 'drain', 'pipe', 'pipes', 'sewer', 'septic', 'water heater', 'hot water', 'disposal', 'shower', 'bathtub', 'plumber', 'plumbing'] },
  { service: 'Pest control', triggers: ['ants', 'ant', 'bugs', 'bug', 'roaches', 'roach', 'cockroach', 'mice', 'mouse', 'rats', 'rat', 'termites', 'termite', 'wasps', 'wasp', 'spiders', 'pest', 'pests', 'bed bugs', 'bedbugs'] },
  { service: 'Roofing', triggers: ['leak', 'ceiling', 'shingle', 'shingles', 'attic', 'skylight', 'roof', 'roofer', 'roofing'] },
  { service: 'Electrical', triggers: ['outlet', 'outlets', 'breaker', 'fuse', 'sparking', 'sparks', 'flickering', 'wiring', 'no power', 'power out', 'electrician', 'electrical'] },
  { service: 'HVAC / AC', triggers: ['furnace', 'thermostat', 'boiler', 'heating', 'heater', 'no heat', 'air conditioning', 'air conditioner', 'radiator', 'ac', 'cooling'] },
  { service: 'Garage door repair', triggers: ['garage', 'opener'] },
  { service: 'Kitchen remodel', triggers: ['kitchen', 'cabinets', 'cabinet', 'countertop', 'countertops', 'remodel', 'renovation'] },
  { service: 'Bathroom remodel', triggers: ['bathroom', 'remodel', 'renovation', 'shower', 'bathtub', 'tub'] },
  { service: 'Foundation repair', triggers: ['foundation', 'basement', 'flooding', 'flooded', 'sump', 'cracks'] },
  { service: 'Gutters & downspouts', triggers: ['gutter', 'gutters', 'downspout', 'downspouts'] },
  { service: 'Drywall & plastering', triggers: ['hole', 'holes', 'drywall', 'cracks', 'ceiling'] },
  { service: 'Flooring', triggers: ['floor', 'floors', 'flooring', 'hardwood', 'tile', 'tiles', 'laminate', 'carpet'] },
  { service: 'Interior painting', triggers: ['paint', 'painting', 'repaint', 'interior', 'painter', 'bedroom', 'living room'] },
  { service: 'Exterior painting', triggers: ['paint', 'painting', 'repaint', 'exterior', 'painter'] },
  { service: 'Snow Plow', triggers: ['plow', 'plowed', 'plowing', 'snow'] },
  { service: 'Snow removal', triggers: ['snow', 'shoveling', 'shovel', 'ice'] },
  { service: 'Locksmith', triggers: ['locked', 'lockout', 'locked out', 'keys', 'key', 'lock', 'locks'] },
  { service: 'Home security', triggers: ['alarm', 'security', 'camera', 'cameras', 'doorbell'] },
  { service: 'Tree removal / trimming', triggers: ['tree', 'trees', 'stump', 'branches', 'branch'] },
  { service: 'Landscaping', triggers: ['lawn', 'yard', 'grass', 'mulch', 'garden', 'landscaping', 'landscaper', 'mow', 'mowing'] },
  { service: 'Pool service', triggers: ['pool', 'hot tub', 'jacuzzi'] },
  { service: 'Junk removal', triggers: ['junk', 'debris', 'cleanout', 'haul away', 'mattress', 'couch', 'sofa'] },
  { service: 'Moving & hauling', triggers: ['moving', 'move', 'hauling', 'haul'] },
  { service: 'Pressure washing', triggers: ['dirty driveway', 'dirty siding', 'pressure', 'washing', 'wash'] },
  { service: 'Driveway paving', triggers: ['driveway', 'asphalt', 'paving'] },
  { service: 'Masonry', triggers: ['brick', 'bricks', 'stone', 'concrete', 'stucco'] },
  { service: 'Window replacement', triggers: ['window', 'windows'] },
  { service: 'Door installation', triggers: ['door', 'doors'] },
  { service: 'Siding', triggers: ['siding'] },
  { service: 'Fence installation', triggers: ['fence', 'fences'] },
  { service: 'Deck building', triggers: ['deck', 'porch', 'patio'] },
  { service: 'Lighting installation', triggers: ['lighting', 'lights', 'light', 'fixture', 'fixtures', 'chandelier', 'ceiling fan'] },
  { service: 'Furniture assembly', triggers: ['assembly', 'assemble', 'ikea', 'furniture'] },
  { service: 'Chimney service', triggers: ['chimney', 'fireplace'] },
  { service: 'Solar panel installation', triggers: ['solar'] },
  { service: 'Property management', triggers: ['tenant', 'tenants', 'rental', 'landlord'] },
  { service: 'General contracting', triggers: ['addition', 'renovation', 'gut', 'contractor'] },
  { service: 'General handyman', triggers: ['handyman', 'tv', 'hang', 'mount', 'fan', 'odd jobs'] },
]

export function searchTokens(raw: string | null | undefined): string[] {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
}

export function singularize(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) return token.slice(0, -3) + 'y'
  if (token.length > 3 && /(?:s|x|z|ch|sh)es$/.test(token)) return token.slice(0, -2)
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1)
  return token
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i += 1) {
    let prev = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j += 1) {
      const cur = row[j]
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + cost)
      prev = cur
    }
  }
  return row[b.length]
}

interface SvcIndex {
  name: string
  joined: string
  words: Set<string>
}

function buildIndex(serviceNames: string[]): SvcIndex[] {
  const out: SvcIndex[] = []
  const seen = new Set<string>()
  for (const raw of serviceNames) {
    const name = String(raw || '').trim()
    if (!name) continue
    const toks = searchTokens(name)
    const joined = toks.join(' ')
    if (!joined || seen.has(joined)) continue
    seen.add(joined)
    const words = new Set<string>()
    for (const t of toks) {
      words.add(t)
      words.add(singularize(t))
    }
    out.push({ name, joined, words })
  }
  return out
}

/** Token hits a word set exactly, by singular, or when a set word is a
 *  longer form of the token ("install" -> "installation"). The reverse
 *  (typed token merely STARTING with a set word) is NOT a hit: it made
 *  "wallpaper" match "wall" and "landscapng" match "Land surveying". */
function tokenHits(token: string, words: Set<string>): boolean {
  if (words.has(token) || words.has(singularize(token))) return true
  if (token.length >= 4) {
    for (const w of words) {
      if (w.length > token.length && w.startsWith(token)) return true
    }
  }
  return false
}

export function resolveLeadQuery(rawQuery: string, serviceNames: string[]): ResolvedLeadQuery {
  const tokens = searchTokens(rawQuery)
  if (!tokens.length) return { services: [], keywords: [], empty: true }
  const index = buildIndex(serviceNames)
  const byJoined = new Map(index.map((s) => [s.joined, s]))
  const byName = new Map(index.map((s) => [s.name.toLowerCase(), s]))

  // Alias index: tokenized alias (joined) and single tokens -> registry service.
  const aliasJoined = new Map<string, SvcIndex>()
  const aliasToken = new Map<string, SvcIndex>()
  for (const [alias, target] of Object.entries(CATEGORY_ALIASES)) {
    const svc = byName.get(target.toLowerCase())
    if (!svc) continue
    const atoks = searchTokens(alias)
    if (!atoks.length) continue
    aliasJoined.set(atoks.join(' '), svc)
    if (atoks.length === 1) aliasToken.set(atoks[0], svc)
  }

  const strengths = new Map<string, ResolvedService>()
  const consumed = new Set<number>()
  const addService = (svc: SvcIndex, strength: 2 | 1) => {
    const prev = strengths.get(svc.joined)
    if (!prev || prev.strength < strength) strengths.set(svc.joined, { name: svc.name, strength })
  }

  // 1. Phrases that name a service outright (longest first).
  const phraseRules = [...PHRASE_RULES].sort((a, b) => b.phrase.length - a.phrase.length)
  for (const rule of phraseRules) {
    const svc = byName.get(rule.service.toLowerCase())
    if (!svc) continue
    const ptoks = searchTokens(rule.phrase)
    for (let i = 0; i + ptoks.length <= tokens.length; i += 1) {
      if (ptoks.every((t, k) => tokens[i + k] === t)) {
        addService(svc, 2)
        for (let k = 0; k < ptoks.length; k += 1) consumed.add(i + k)
      }
    }
  }

  const workIdx = () => tokens.map((_, i) => i).filter((i) => !consumed.has(i))
  const workTokens = () => workIdx().map((i) => tokens[i])

  // 2. Whole remaining query = a service name or alias.
  {
    const joined = workTokens().join(' ')
    const hit = byJoined.get(joined) || aliasJoined.get(joined)
    if (hit) {
      addService(hit, 2)
      for (const i of workIdx()) consumed.add(i)
    }
  }

  // 3. Per-token service-name and alias hits.
  for (const i of workIdx()) {
    const token = tokens[i]
    if (HARD_FILLER.has(token)) {
      consumed.add(i)
      continue
    }
    const aliasHit = aliasToken.get(token) || aliasToken.get(singularize(token))
    if (aliasHit) {
      addService(aliasHit, 2)
      consumed.add(i)
      continue
    }
    for (const svc of index) {
      if (tokenHits(token, svc.words)) {
        addService(svc, 2)
        consumed.add(i)
      }
    }
  }

  // 4. Problem words -> trades. Keep only the strongest tier so one shared
  // word ("leak" in "roof leak") cannot drag in a second trade.
  {
    const joinedAll = tokens.join(' ')
    const scored: { svc: SvcIndex; score: number; triggerIdx: number[] }[] = []
    const vehicle = tokens.includes('car') || tokens.includes('cars')
    // p356: a named dirty thing beats bare 'dirty' (which scored House
    // and Carpet cleaning equally with the specific phrase here, so
    // generic cleaning jobs leaked into dirty-driveway Leads).
    const specificDirty = ['dirty window', 'dirty driveway', 'dirty siding'].some((p) => joinedAll.includes(p))
    const dirtyCarpet = joinedAll.includes('dirty carpet')
    for (const rule of PROBLEM_RULES) {
      if ((vehicle || specificDirty) && (rule.service === 'House cleaning' || rule.service === 'Carpet cleaning')) continue
      if (dirtyCarpet && rule.service === 'House cleaning') continue
      const svc = byName.get(rule.service.toLowerCase())
      if (!svc) continue
      let score = 0
      const hitIdx = new Set<number>()
      for (const trigger of rule.triggers) {
        if (trigger.includes(' ')) {
          if (joinedAll.includes(trigger)) {
            score += 2
            const ttoks = searchTokens(trigger)
            for (let i = 0; i + ttoks.length <= tokens.length; i += 1) {
              if (ttoks.every((t, k) => tokens[i + k] === t)) ttoks.forEach((_, k) => hitIdx.add(i + k))
            }
          }
          continue
        }
        for (const i of workIdx()) {
          const t = tokens[i]
          if (t === trigger || singularize(t) === trigger || (trigger.length >= 4 && t.startsWith(trigger))) {
            score += 1
            hitIdx.add(i)
            break
          }
        }
      }
      if (score > 0) scored.push({ svc, score, triggerIdx: [...hitIdx] })
    }
    if (scored.length) {
      const max = Math.max(...scored.map((s) => s.score))
      const hasNamed = [...strengths.values()].some((s) => s.strength === 2)
      const minScore = hasNamed ? Math.max(2, max) : max
      const kept = scored
        .filter((s) => s.score === max && s.score >= minScore)
        .slice(0, 4)
      for (const k of kept) {
        addService(k.svc, 1)
        for (const i of k.triggerIdx) consumed.add(i)
      }
    }
  }

  // 5. Typo tolerance: an unmatched token within a bounded edit distance of
  // a service-name word or alias resolves to that service. The candidate set
  // is only registry words + alias keys (~250 short strings), so this stays
  // fast and cannot invent trades.
  {
    const candidates: { word: string; svc: SvcIndex }[] = []
    for (const svc of index) for (const w of svc.words) candidates.push({ word: w, svc })
    for (const [word, svc] of aliasToken) candidates.push({ word, svc })
    for (const i of workIdx()) {
      const token = tokens[i]
      if (token.length < 4 || HARD_FILLER.has(token) || SOFT_VERBS.has(token)) continue
      const allowed = token.length >= 6 ? 2 : 1
      let best = Infinity
      let bestSvc: SvcIndex | null = null
      for (const cand of candidates) {
        if (Math.abs(cand.word.length - token.length) > allowed) continue
        const d = levenshtein(token, cand.word)
        if (d < best) {
          best = d
          bestSvc = cand.svc
        }
      }
      if (bestSvc && best <= allowed) {
        addService(bestSvc, 2)
        consumed.add(i)
      }
    }
  }

  // 6. Whatever is left (minus filler and bare verbs) must ALL hit job text.
  const keywords: string[] = []
  for (const i of workIdx()) {
    const token = tokens[i]
    if (HARD_FILLER.has(token) || SOFT_VERBS.has(token) || SOFT_VERBS.has(singularize(token))) continue
    if (token.length < 2) continue
    const key = singularize(token)
    if (!keywords.includes(key)) keywords.push(key)
  }

  const services = [...strengths.values()].sort((a, b) => b.strength - a.strength)
  return { services, keywords, empty: services.length === 0 && keywords.length === 0 }
}

function textWordSet(raw: string | null | undefined): Set<string> {
  const set = new Set<string>()
  for (const t of searchTokens(raw)) {
    set.add(t)
    set.add(singularize(t))
  }
  return set
}

export function scoreLeadForQuery(project: SearchableProject, resolved: ResolvedLeadQuery): number {
  if (resolved.empty) return 0
  // p419: a job still carrying an old service name scores as the new one.
  const category = renamedServiceName(String(project.category || ''))
  const catJoined = searchTokens(category).join(' ')

  // Category match is the strongest signal.
  for (const svc of resolved.services) {
    if (searchTokens(svc.name).join(' ') === catJoined) {
      return svc.strength === 2 ? 100 : 90
    }
  }

  const titleWords = textWordSet(project.title)
  const descWords = textWordSet(project.description)
  const allWords = new Set([...titleWords, ...descWords, ...textWordSet(category)])

  if (resolved.keywords.length) {
    const missing = resolved.keywords.filter((k) => !tokenHits(k, allWords))
    if (!missing.length) {
      return resolved.keywords.every((k) => tokenHits(k, titleWords)) ? 60 : 45
    }
    // One mistyped keyword may still match a title/category word closely.
    if (missing.length === 1 && resolved.keywords.length >= 2) {
      const m = missing[0]
      if (m.length >= 5) {
        for (const w of new Set([...titleWords, ...textWordSet(category)])) {
          if (Math.abs(w.length - m.length) <= 1 && levenshtein(m, w) <= 1) return 30
        }
      }
    }
    return 0
  }

  // Service-only query: a job in another category can still match when its
  // own title/description names the service — but never on keywords alone.
  if (resolved.services.length) {
    const svcWords = new Set<string>()
    for (const svc of resolved.services) {
      for (const t of searchTokens(svc.name)) {
        svcWords.add(t)
        svcWords.add(singularize(t))
      }
    }
    for (const [alias, target] of Object.entries(CATEGORY_ALIASES)) {
      if (resolved.services.some((s) => s.name.toLowerCase() === target.toLowerCase())) {
        for (const t of searchTokens(alias)) svcWords.add(t)
      }
    }
    for (const w of svcWords) if (titleWords.has(w)) return 70
    for (const w of svcWords) if (descWords.has(w)) return 45
  }
  return 0
}

/**
 * Filter + rank candidate rows for a resolved query. Input order is the
 * feed's own order (preferred, distance, newest) and breaks score ties, so
 * personalization never hides a stronger match. `total` counts ALL matches
 * before limit/offset are applied.
 */
export function applyLeadSearch<T extends SearchableProject>(
  rows: T[],
  resolved: ResolvedLeadQuery,
  opts: { trades?: string[]; limit?: number; offset?: number } = {},
): { rows: T[]; total: number } {
  if (resolved.empty) return { rows: [], total: 0 }
  const tradeKeys = new Set((opts.trades || []).map((t) => searchTokens(renamedServiceName(t)).join(' ')))
  const scored: { row: T; score: number; idx: number }[] = []
  rows.forEach((row, idx) => {
    let score = scoreLeadForQuery(row, resolved)
    if (score > 0 && tradeKeys.has(searchTokens(renamedServiceName(String(row.category || ''))).join(' '))) score += 5
    if (score > 0) scored.push({ row, score, idx })
  })
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx)
  const total = scored.length
  const start = Math.max(0, opts.offset ?? 0)
  const sliced = opts.limit != null ? scored.slice(start, start + opts.limit) : scored.slice(start)
  return { rows: sliced.map((s) => s.row), total }
}
