/**
 * Homeowner/realtor project → matching pro fan-out.
 * Reuses notification infrastructure (createNotification) and lead eligibility rules
 * (trade, radius, budget prefs, live profile, active subscription).
 * Verification is a profile badge only — it does not gate fan-out or quoting.
 */

import type { Env, ProjectRow } from '../types'
import { distanceMiles } from './geocode'
import { isLive } from './stripe'
import { subscriptionEntitled } from './billingState'
import { createNotification } from './notify'
import { log } from './log'
import { isBlockedEitherDirection } from './blocks'
import {
  listProjectFanoutCandidates,
  recordProjectFanout,
  listProsAtFanoutCooldown,
  listProjectFanoutProIds,
  nowIso,
} from '../db/queries'

/** Cap alerts per project — quality over blast. */
export const PROJECT_FANOUT_MAX = 40
/** Concurrent notification sends. */
const NOTIFY_CHUNK = 8
/** Per-pro soft cap inside a rolling window (abuse / spam control). */
const PRO_COOLDOWN_MAX = 8
const PRO_COOLDOWN_HOURS = 2

export type FanoutMatch = {
  pro_id: string
  distance_mi: number
  score: number
}

function parseCats(raw: string | null | undefined): string[] {
  try {
    const arr = JSON.parse(raw || '[]')
    if (!Array.isArray(arr)) return []
    return arr.map((s) => String(s).toLowerCase().trim()).filter(Boolean)
  } catch {
    return []
  }
}

/** Public-safe area label — ZIP only, never street address. */
export function generalAreaFromAddress(address: string | null | undefined): string {
  const zip = String(address || '').match(/\b(\d{5})\b/)?.[1]
  return zip || 'your area'
}

import { categoryMatchKey, mergeCategoryLists, parseCategoryList, resolveMatchCategories } from '../services/leadCategories'

function scoreMatch(opts: {
  distanceMi: number
  radiusMi: number
  avgRating: number
  ratingCount: number
  bioLen: number
  recentQuotes: number
}): number {
  const distScore = Math.max(0, 1 - opts.distanceMi / Math.max(opts.radiusMi, 1)) * 40
  const ratingScore = Math.min(opts.avgRating, 5) * 8 + Math.min(opts.ratingCount, 25)
  const completeness = opts.bioLen >= 40 ? 10 : opts.bioLen >= 10 ? 5 : 0
  const activity = Math.min(opts.recentQuotes, 20) * 1.5
  return distScore + ratingScore + completeness + activity
}

/**
 * Ranked matching pros for a project. Does not send notifications.
 */
export async function matchProsForProject(
  env: Env,
  project: Pick<ProjectRow, 'id' | 'owner_id' | 'category' | 'lat' | 'lng' | 'address' | 'budget_min_cents' | 'budget_max_cents'>,
  opts: { excludeProIds?: Set<string> } = {},
): Promise<FanoutMatch[]> {
  const cat = categoryMatchKey(String(project.category || ''))
  if (!cat || project.lat == null || project.lng == null) return []

  const requireLiveSub = isLive(env)
  const cooldownSince = new Date(Date.now() - PRO_COOLDOWN_HOURS * 3600_000).toISOString()
    .replace(/\.\d+Z$/, '.000Z')

  const [candidates, cooled] = await Promise.all([
    listProjectFanoutCandidates(env.DB, project.owner_id,
      project.lat != null && project.lng != null ? { lat: project.lat, lng: project.lng } : null),
    listProsAtFanoutCooldown(env.DB, cooldownSince, PRO_COOLDOWN_MAX),
  ])
  const exclude = opts.excludeProIds ?? new Set<string>()
  const matches: FanoutMatch[] = []

  for (const p of candidates) {
    if (exclude.has(p.pro_id) || cooled.has(p.pro_id)) continue
    // p449: belt-and-braces block check (SQL already excludes them).
    if (await isBlockedEitherDirection(env.DB, p.pro_id, project.owner_id)) continue
    // Dec 16: an active row whose paid period has ended (a missed
    // Apple lapse notice) is not entitled and gets no lead alerts.
    if (requireLiveSub && !subscriptionEntitled({ status: p.sub_status, current_period_end: p.sub_period_end })) continue

    const profileCats = parseCats(p.categories)
    const prefCats = parseCats(p.pref_categories)
    const matchCats = resolveMatchCategories(
      { categories: JSON.stringify(prefCats) },
      { categories: JSON.stringify(profileCats) },
    )
    if (!matchCats.length || !matchCats.includes(cat)) continue

    // p385: notifications use the same one distance as Leads.
    // p449 (audit C11/121): ONE radius rule everywhere -- the profile
    // radius clamped to the same 500-mile ceiling the Leads feed uses.
    // A stored radius of 1000+ used to silently exclude the pro here
    // while the feed treated it differently again.
    const radiusMi = Math.min(500, Number(p.radius_mi) || 25)

    const distanceMi = distanceMiles(
      { lat: p.lat, lng: p.lng },
      { lat: project.lat!, lng: project.lng! },
    )
    if (distanceMi > radiusMi) continue

    const minBudget = p.pref_min_budget_cents
    if (minBudget != null && minBudget > 0) {
      const ceiling = project.budget_max_cents ?? project.budget_min_cents
      if (ceiling != null && ceiling < minBudget) continue
    }

    const score = scoreMatch({
      distanceMi,
      radiusMi,
      avgRating: Number(p.avg_rating) || 0,
      ratingCount: Number(p.rating_count) || 0,
      bioLen: String(p.bio || '').trim().length,
      recentQuotes: Number(p.recent_quotes) || 0,
    })
    matches.push({ pro_id: p.pro_id, distance_mi: distanceMi, score })
  }

  matches.sort((a, b) => b.score - a.score || a.distance_mi - b.distance_mi)
  return matches
}

export type FanoutResult = {
  matched: number
  notified: number
  area: string
}

/**
 * Notify a pre-ranked target list (in-app + email via createNotification).
 * Dedupes via project_fanout receipts. Safe to call from waitUntil.
 */
export async function notifyMatchedPros(
  env: Env,
  project: Pick<ProjectRow, 'id' | 'category' | 'address'>,
  targets: FanoutMatch[],
  matchedTotal: number,
): Promise<number> {
  const area = generalAreaFromAddress(project.address)
  const category = project.category
  let notified = 0

  for (let i = 0; i < targets.length; i += NOTIFY_CHUNK) {
    const chunk = targets.slice(i, i + NOTIFY_CHUNK)
    const outcomes = await Promise.all(chunk.map(async (m) => {
      try {
        const inserted = await recordProjectFanout(env.DB, project.id, m.pro_id)
        if (!inserted) return 0
        await createNotification(env, m.pro_id, 'new_project', {
          project_id: project.id,
          category,
          area,
        })
        return 1
      } catch (err) {
        console.error('[project-fanout] notify failed', m.pro_id, err)
        return 0
      }
    }))
    notified += outcomes.reduce((a: number, b: number) => a + b, 0)
  }

  log.info('analytics.event', {
    event: 'project_pros_notified',
    project_id: project.id,
    category: project.category,
    notified,
    matched: matchedTotal,
    at: nowIso(),
  })

  return notified
}

/**
 * Match → rank → notify. Prefer match-once + notifyMatchedPros when the
 * create response needs the count immediately.
 */
export async function fanoutProjectToPros(
  env: Env,
  project: Pick<ProjectRow, 'id' | 'owner_id' | 'category' | 'lat' | 'lng' | 'address' | 'budget_min_cents' | 'budget_max_cents'>,
  opts: { excludeProIds?: string[]; max?: number } = {},
): Promise<FanoutResult> {
  const area = generalAreaFromAddress(project.address)
  const already = new Set(await listProjectFanoutProIds(env.DB, project.id))
  for (const id of opts.excludeProIds || []) already.add(id)

  const ranked = await matchProsForProject(env, project, { excludeProIds: already })
  const max = opts.max ?? PROJECT_FANOUT_MAX
  const targets = ranked.slice(0, max)

  log.info('analytics.event', {
    event: 'project_matches_generated',
    project_id: project.id,
    category: project.category,
    matched: ranked.length,
    capped: targets.length,
    area,
  })

  const notified = await notifyMatchedPros(env, project, targets, ranked.length)
  return { matched: ranked.length, notified, area }
}
