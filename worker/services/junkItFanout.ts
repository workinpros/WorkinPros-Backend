/**
 * Junk It request → eligible Junk Removal pro fan-out (Phase 3).
 * Mirrors projectFanout's shape — ranked, capped, cooled-down, deduped via
 * receipt rows — but eligibility follows the pro's Junk It board settings
 * (migration 0075): the search ZIP is the center, the board radius is the
 * limit ("Any" = no limit), and the "Junk It job alerts" notification
 * preference gates the alert. Delivery goes through createNotification,
 * so the in-app row and the Expo push share one verdict.
 */

import type { Env, JunkItRequestRow } from '../types'
import { distanceMiles, lookupZipPlace } from './geocode'
import { isLive } from './stripe'
import { subscriptionEntitled } from './billingState'
import { channelsFor, createNotification } from './notify'
import { log } from './log'
import {
  getEffectiveJunkItPrefs,
  getNotificationPreferences,
  listJunkItFanoutCandidates,
  listJunkItFanoutProIds,
  listProsAtJunkItFanoutCooldown,
  nowIso,
  recordJunkItFanout,
} from '../db/queries'

/** Cap alerts per request — quality over blast (same as project fan-out). */
export const JUNK_IT_FANOUT_MAX = 40
/** Concurrent notification sends. */
const NOTIFY_CHUNK = 8
/** Per-pro soft cap inside a rolling window (abuse / spam control). */
const PRO_COOLDOWN_MAX = 8
const PRO_COOLDOWN_HOURS = 2

/** Same normalization as proOffersJunkRemoval in db/queries: the profile's
 *  category list must contain the approved 'Junk removal' service name. */
export function categoriesIncludeJunkRemoval(raw: string | null | undefined): boolean {
  let cats: unknown = []
  try { cats = JSON.parse(raw ?? '[]') } catch { cats = [] }
  if (!Array.isArray(cats)) return false
  return cats.some((c) => String(c).toLowerCase().replace(/^[^a-z0-9]+/, '').trim() === 'junk removal')
}

export interface JunkItAlertCandidate {
  pro_id: string
  is_owner: boolean
  offers_junk_removal: boolean
  alerts_on: boolean
  sub_ok: boolean
  cooled_down: boolean
  already_notified: boolean
  /** Miles from the pro's Junk It search center to the request; null when
   *  the pro has no usable search center. */
  distance_mi: number | null
  /** The pro's Junk It board radius; null = "Any" (no distance limit). */
  radius_mi: number | null
}

/** The one eligibility verdict for a Junk It job alert. Pure — unit-tested. */
export function junkItAlertEligible(c: JunkItAlertCandidate): boolean {
  if (c.is_owner) return false
  if (!c.offers_junk_removal) return false
  if (!c.alerts_on) return false
  if (!c.sub_ok) return false
  if (c.cooled_down || c.already_notified) return false
  if (c.radius_mi == null) return true
  if (c.distance_mi == null) return false
  return c.distance_mi <= c.radius_mi
}

export type JunkItFanoutResult = { matched: number; notified: number }

/**
 * Match → rank (nearest first) → notify. Fire-and-forget from the create
 * and repost routes via notifyInBackground; a failure here must never
 * fail or slow the homeowner's post.
 */
export async function fanoutJunkItToPros(
  env: Env,
  job: Pick<JunkItRequestRow, 'id' | 'owner_id' | 'lat' | 'lng' | 'pickup_zip'>,
): Promise<JunkItFanoutResult> {
  if (job.lat == null || job.lng == null) return { matched: 0, notified: 0 }
  const requireLiveSub = isLive(env)
  const cooldownSince = new Date(Date.now() - PRO_COOLDOWN_HOURS * 3600_000).toISOString()
    .replace(/\.\d+Z$/, '.000Z')

  const [candidates, cooled, already] = await Promise.all([
    listJunkItFanoutCandidates(env.DB, job.owner_id),
    listProsAtJunkItFanoutCooldown(env.DB, cooldownSince, PRO_COOLDOWN_MAX),
    listJunkItFanoutProIds(env.DB, job.id),
  ])
  const alreadySet = new Set(already)

  const matches: { pro_id: string; distance_mi: number | null }[] = []
  for (const cand of candidates) {
    const prefs = await getEffectiveJunkItPrefs(env.DB, cand.pro_id)
    let center: { lat: number; lng: number } | null =
      prefs.lat != null && prefs.lng != null ? { lat: prefs.lat, lng: prefs.lng } : null
    if (!center && prefs.search_zip) {
      const place = await lookupZipPlace(env, prefs.search_zip)
      if (place) center = { lat: place.lat, lng: place.lng }
    }
    const distance = center
      ? distanceMiles(center, { lat: job.lat, lng: job.lng })
      : null
    const notifPrefs = await getNotificationPreferences(env.DB, cand.pro_id)
    const eligible = junkItAlertEligible({
      pro_id: cand.pro_id,
      is_owner: cand.pro_id === job.owner_id,
      offers_junk_removal: categoriesIncludeJunkRemoval(cand.categories),
      alerts_on: channelsFor(notifPrefs, 'junk_it_new_job').in_app,
      // Dec 16: period end counts, not status alone (missed lapse).
      sub_ok: !requireLiveSub
        || subscriptionEntitled({ status: cand.sub_status, current_period_end: cand.sub_period_end }),
      cooled_down: cooled.has(cand.pro_id),
      already_notified: alreadySet.has(cand.pro_id),
      distance_mi: distance,
      radius_mi: prefs.radius_mi,
    })
    if (eligible) matches.push({ pro_id: cand.pro_id, distance_mi: distance })
  }

  matches.sort((a, b) => (a.distance_mi ?? Number.POSITIVE_INFINITY) - (b.distance_mi ?? Number.POSITIVE_INFINITY))
  const targets = matches.slice(0, JUNK_IT_FANOUT_MAX)

  let notified = 0
  for (let i = 0; i < targets.length; i += NOTIFY_CHUNK) {
    const chunk = targets.slice(i, i + NOTIFY_CHUNK)
    const outcomes = await Promise.all(chunk.map(async (m) => {
      try {
        const inserted = await recordJunkItFanout(env.DB, job.id, m.pro_id)
        if (!inserted) return 0
        await createNotification(env, m.pro_id, 'junk_it_new_job', {
          junk_it_id: job.id,
          distance_mi: m.distance_mi != null ? Math.round(m.distance_mi * 10) / 10 : null,
          area: job.pickup_zip ?? null,
        })
        return 1
      } catch (err) {
        console.error('[junk-it-fanout] notify failed', m.pro_id, err)
        return 0
      }
    }))
    notified += outcomes.reduce((a: number, b: number) => a + b, 0)
  }

  log.info('analytics.event', {
    event: 'junk_it_pros_notified',
    junk_it_id: job.id,
    notified,
    matched: matches.length,
    at: nowIso(),
  })

  return { matched: matches.length, notified }
}
