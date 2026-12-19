// Module 3 — Leads & matching (pro view). Open projects as a filtered, distance-matched feed.

import { Hono } from 'hono'
import type { Env, ProjectRow, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { requireActiveSubscription } from '../middleware/requireSubscription'
import { boundingBox, distanceMiles, geocode } from '../services/geocode'
import { shapeLeadForPro } from '../services/leadPrivacy'
import { categoryMatchKey, mergeCategoryLists, parseCategoryList, renamedServiceName, resolveMatchCategories } from '../services/leadCategories'
import {
  listAllOpenProjects, getProjectById, getUserById, getLeadPreferences, saveLeadPreferences,
  getProProfile, updateUserProfile,
  listSavedLeadIds, listSavedLeads, saveLeadBookmark, unsaveLeadBookmark, updateSavedLeadNote,
  listRealtorIdsPreferringPro, quoteStatsForProjects, userRolesByIds, listQuotesForProject,
  ownerLeadCardsByIds, listServices,
} from '../db/queries'
import { applyLeadSearch, resolveLeadQuery } from '../services/leadSearch'
import { isBlockedEitherDirection, listBlockedCounterpartIds } from '../services/blocks'

export const leadsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()
leadsRouter.use('*', sessionGuard, requireRole('pro'))
leadsRouter.use('/saved', requireActiveSubscription)
leadsRouter.use('/saved/*', requireActiveSubscription)

function jsonArr(s: string | null | undefined): unknown[] {
  try { return JSON.parse(s || '[]') } catch { return [] }
}

// Rough bounding box covering the United States (incl. Alaska, Hawaii, PR).
// p449 (audit C30/138): widened so eastern Puerto Rico, the US Virgin
// Islands, Guam-side longitudes and the Aleutians (which cross +180)
// are inside, instead of being cut off while parts of Canada/Mexico
// were let in.
function inUS(lat: number, lng: number): boolean {
  if (lat < 15 || lat > 72) return false
  return (lng >= -180 && lng <= -64) || lng >= 172
}

type LeadCenter = { lat: number; lng: number }

async function resolveProCenter(
  env: Env, proId: string, pro: { lat?: number | null; lng?: number | null } | null,
  profile: { service_area_zip?: string | null } | null,
): Promise<LeadCenter | null> {
  let center: LeadCenter | null =
    (pro?.lat != null && pro?.lng != null) ? { lat: pro.lat, lng: pro.lng } : null
  if (!center && profile?.service_area_zip) {
    const pt = await geocode(env, `${profile.service_area_zip}, USA`)
    if (pt) {
      center = pt
      await updateUserProfile(env.DB, proId, { lat: pt.lat, lng: pt.lng })
    }
  }
  return center
}

/** The one profile distance (p385), bounded: the profile editor allows
 *  1-500 miles, so a stored value outside that (direct API writes) can
 *  never turn the radius off or widen it past what the editor allows. */
export function effectiveLeadRadiusMi(profile: { service_radius_mi?: number | null } | null): number {
  const n = Number(profile?.service_radius_mi)
  return Number.isFinite(n) && n > 0 ? Math.min(500, n) : 25
}

/**
 * Same eligibility rules as the feed — used by GET /:id so deep links cannot bypass filters.
 * Returns null when the pro may view the lead; otherwise an error payload.
 * Trade is deliberately NOT a hard gate here (requireMatch stays opt-in):
 * the app Leads feed shows every trade inside the radius and chips filter
 * to trades, so gating detail/quote on trade would break that feed.
 * Quote eligibility (an approved biddable service) is checked in quotes.ts.
 */
async function leadGateDenied(
  env: Env,
  proId: string,
  project: ProjectRow,
  opts: { requireMatch: boolean },
): Promise<{ status: 403 | 404; error: string; code?: string } | null> {
  if (project.status !== 'open' && project.status !== 'quoted') {
    return { status: 404, error: 'Not found' }
  }
  if (project.owner_id === proId) {
    return { status: 403, error: 'You cannot view your own project as a lead' }
  }

  const [pro, profile, prefs] = await Promise.all([
    getUserById(env.DB, proId),
    getProProfile(env.DB, proId),
    getLeadPreferences(env.DB, proId),
  ])
  const center = await resolveProCenter(env, proId, pro, profile)
  if (!center) {
    return { status: 403, error: 'Set your service area ZIP on your pro profile to view leads' }
  }
  if (!inUS(center.lat, center.lng)) {
    return { status: 403, error: 'Lead is outside your service area' }
  }

  const matchCats = resolveMatchCategories(prefs, profile)
  if (opts.requireMatch) {
    if (!matchCats.length) {
      return { status: 403, error: 'Set trades on your pro profile to view matched leads' }
    }
    if (!matchCats.includes(categoryMatchKey(String(project.category || '')))) {
      return { status: 403, error: 'Lead does not match your trades' }
    }
  }

  // p385 (Gabriel Dec 15): one distance - the profile service
  // radius. lead_preferences.max_distance_mi / min_rating stay in
  // the DB for old clients but are never read for access.
  const radiusMi = effectiveLeadRadiusMi(profile)
  if (project.lat == null || project.lng == null) {
    return { status: 403, error: 'Lead location is unavailable for distance matching' }
  }
  if (distanceMiles(center, { lat: project.lat, lng: project.lng }) > radiusMi) {
    return { status: 403, error: 'Lead is outside your max distance' }
  }

  // p449 (audit C24/132): a block either way closes the lead entirely.
  if (await isBlockedEitherDirection(env.DB, proId, project.owner_id)) {
    return { status: 403, error: 'You cannot contact this person.', code: 'blocked' }
  }

  const minBudget = prefs?.min_budget_cents
  if (minBudget != null && minBudget > 0) {
    const maxB = project.budget_max_cents
    const minB = project.budget_min_cents
    const ceiling = maxB ?? minB
    if (ceiling != null && ceiling < minBudget) {
      return { status: 403, error: 'Lead is below your minimum budget preference' }
    }
  }

  return null
}

/** The one server access check for a lead (Dec 16 audit): feed gates,
 *  detail, saving, and quoting all answer from here. A pro with a LIVE
 *  quote (sent or accepted) keeps access even if their radius or budget
 *  preference later shrinks — quoting was legitimate when it happened.
 *  Withdrawn/declined quotes keep nothing. The live-quote read only runs
 *  when the gates would otherwise deny, so the normal path costs no
 *  extra query. */
export async function leadAccessDenied(
  env: Env,
  proId: string,
  project: ProjectRow,
  opts: { requireMatch: boolean },
): Promise<{ status: 403 | 404; error: string; code?: string } | null> {
  const denied = await leadGateDenied(env, proId, project, opts)
  if (!denied) return null
  if (project.owner_id === proId || (project.status !== 'open' && project.status !== 'quoted')) {
    return denied
  }
  const quotes = await listQuotesForProject(env.DB, project.id)
  const live = quotes.some((q) => q.pro_id === proId && (q.status === 'sent' || q.status === 'accepted'))
  return live ? null : denied
}

// GET /api/leads — matched/filtered feed.
leadsRouter.get('/', requireActiveSubscription, async (c) => {
  const proId = c.get('userId')
  const [pro, profile, prefs] = await Promise.all([
    getUserById(c.env.DB, proId),
    getProProfile(c.env.DB, proId),
    getLeadPreferences(c.env.DB, proId),
  ])
  const q = c.req.query()
  const searchText = (q.q || '').trim()

  const center = await resolveProCenter(c.env, proId, pro, profile)
  // No service-area point = distance cannot be proven, so no leads.
  // (Before Dec 16 a missing center silently showed every lead.)
  if (!center || !inUS(center.lat, center.lng)) return c.json({ leads: [], total: 0 })

  const matched = q.matched === '1' || q.matched === 'true'
  // p419: an older client filtering by an old service name gets the new one.
  const category = q.category ? renamedServiceName(q.category) : undefined
  const queryMinBudget = q.min_budget ? Math.round(parseFloat(q.min_budget) * 100) : undefined
  const prefsMinBudget = prefs?.min_budget_cents ?? undefined
  // A query may narrow the budget floor, never drop it below the saved
  // preference the detail/quote check enforces.
  const minBudget = queryMinBudget != null && Number.isFinite(queryMinBudget)
    ? Math.max(queryMinBudget, prefsMinBudget ?? 0) || undefined
    : prefsMinBudget

  // p385: saved distance is the profile radius only. Dec 16 audit:
  // an explicit ?distance= may only NARROW that radius for one read —
  // it can never widen past the profile (distance=10000 used to turn
  // the radius off entirely, and quoting then revealed the address).
  const savedRadius = effectiveLeadRadiusMi(profile)
  const asked = q.distance ? parseFloat(q.distance) : NaN
  const distanceMi = Number.isFinite(asked) && asked > 0 ? Math.min(asked, savedRadius) : savedRadius
  const radiusActive = true

  const matchCats = resolveMatchCategories(prefs, profile)
  // Empty trades + "Matched to me" must not mean "all leads".
  if (matched && !matchCats.length) {
    return c.json({
      leads: [],
      total: 0,
      match_empty: true,
      message: 'Select trades on your pro profile (Settings) to see matched leads.',
    })
  }

  let bbox
  if (radiusActive && center) bbox = boundingBox(center, distanceMi!)

  const [openRows, blockedIds, savedIdList, serviceRows] = await Promise.all([
    // p449 (audit C12/122): the old default cut the feed to the 200
    // newest box rows BEFORE trade/distance filtering, so older
    // matching jobs vanished; the Dec widening raised the cap to
    // 5,000. #122 (Dec 19): the cap is gone — listAllOpenProjects
    // walks the whole candidate pool in keyset chunks, so trade
    // matching and true distance refine over EVERY matching job
    // and the total below counts them all.
    listAllOpenProjects(c.env.DB, {
      category,
      minBudgetCents: minBudget,
      hasPhotos: q.has_photos === '1',
      postedToday: q.posted === 'today',
      bbox,
    }),
    listBlockedCounterpartIds(c.env.DB, proId),
    listSavedLeadIds(c.env.DB, proId),
    searchText ? listServices(c.env.DB) : Promise.resolve(null),
  ])
  let rows = openRows

  // p449 (audit C24/132): blocked owners never reach the feed.
  rows = rows.filter((p) => p.owner_id !== proId && !blockedIds.has(p.owner_id))

  if (matched) {
    rows = rows.filter((p) => matchCats.includes(categoryMatchKey(p.category || '')))
  }

  // Prefs budget (when query didn't already push it into SQL).
  if (prefsMinBudget != null && prefsMinBudget > 0 && queryMinBudget == null) {
    rows = rows.filter((p) => {
      const ceiling = p.budget_max_cents ?? p.budget_min_cents
      return ceiling == null || ceiling >= prefsMinBudget
    })
  }

  const wantUnquoted = q.unquoted === '1'
  const savedIds = new Set(savedIdList)

  // Distance refine + drop ungeocoded when radius active.
  const distanceFiltered: ProjectRow[] = []
  const distances = new Map<string, number | null>()
  for (const p of rows) {
    let distance: number | null = null
    if (center && p.lat != null && p.lng != null) {
      // p449 (audit C30/138): compare the UNROUNDED distance -- 25.04mi
      // used to round to 25.0 and pass the feed, then fail the detail
      // gate. Rounding is for display only (applied when shaping).
      distance = distanceMiles(center, { lat: p.lat, lng: p.lng })
      if (radiusActive && distance > distanceMi!) continue
    } else if (radiusActive) {
      continue
    }
    distances.set(p.id, distance)
    distanceFiltered.push(p)
  }

  const ownerIds = [...new Set(distanceFiltered.map((p) => p.owner_id))]
  const [quoteStats, ownerRoles, ownerCards] = await Promise.all([
    quoteStatsForProjects(c.env.DB, distanceFiltered.map((p) => p.id), proId),
    userRolesByIds(c.env.DB, ownerIds),
    ownerLeadCardsByIds(c.env.DB, ownerIds),
  ])
  const realtorOwnerIds = ownerIds.filter((id) => ownerRoles.get(id) === 'realtor')
  const preferredRealtors = await listRealtorIdsPreferringPro(c.env.DB, proId, realtorOwnerIds)

  const out: any[] = []
  for (const p of distanceFiltered) {
    const stats = quoteStats.get(p.id) ?? { quoteCount: 0, iQuoted: false }
    if (wantUnquoted && stats.quoteCount > 0) continue
    const ownerRole = ownerRoles.get(p.owner_id) ?? ''
    const ownerCard = ownerCards.get(p.owner_id)
    const preferredByRealtor = ownerRole === 'realtor' && preferredRealtors.has(p.owner_id)
    out.push(shapeLeadForPro({
      ...p,
      photo_keys: jsonArr(p.photo_keys),
      distance_mi: distances.get(p.id) != null ? Math.round((distances.get(p.id) as number) * 10) / 10 : null,
      quote_count: stats.quoteCount,
      i_quoted: stats.iQuoted,
      i_saved: savedIds.has(p.id),
      preferred_by_realtor: preferredByRealtor,
      owner_role: ownerRole,
      owner_name: ownerCard?.owner_name ?? 'Homeowner',
      owner_rating: ownerCard?.owner_rating ?? 0,
      owner_review_count: ownerCard?.owner_review_count ?? 0,
    }, { revealExactLocation: stats.iQuoted }))
  }

  out.sort((a, b) => {
    if (a.preferred_by_realtor !== b.preferred_by_realtor) return a.preferred_by_realtor ? -1 : 1
    if (a.distance_mi != null && b.distance_mi != null) return a.distance_mi - b.distance_mi
    return a.created_at < b.created_at ? 1 : -1
  })

  // Smart text search (additive: only when `q` is sent). The query is
  // resolved against the live services registry and scored over the rows
  // that already passed every other filter, so search composes with
  // distance / budget / photos / matched instead of replacing them.
  let page = out
  let total = out.length
  if (searchText) {
    const registry = (serviceRows ?? []).map((s) => s.name)
    const resolved = resolveLeadQuery(searchText, registry)
    const searched = applyLeadSearch(out, resolved, { trades: matchCats })
    page = searched.rows
    total = searched.total
  }

  // Pagination (additive: only when limit/offset are sent). `total` always
  // counts every match, not just the returned page.
  const limitRaw = q.limit ? parseInt(q.limit, 10) : NaN
  const limitParam = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, limitRaw) : undefined
  const offsetRaw = q.offset ? parseInt(q.offset, 10) : NaN
  const offsetParam = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : undefined
  if (limitParam != null || offsetParam != null) {
    const start = offsetParam ?? 0
    page = page.slice(start, limitParam != null ? start + limitParam : undefined)
  }

  return c.json({ leads: page, total })
})

leadsRouter.get('/preferences', async (c) => {
  const proId = c.get('userId')
  try {
    const [prefs, profile] = await Promise.all([
      getLeadPreferences(c.env.DB, proId),
      getProProfile(c.env.DB, proId),
    ])
    const profileCats = parseCategoryList(profile?.categories ?? null)
    const prefCats = prefs ? parseCategoryList(prefs.categories) : []
    const categories = mergeCategoryLists(profileCats, prefCats)
    if (categories.length !== prefCats.length
      || categories.some((cat) => !prefCats.some((p) => p.toLowerCase() === cat.toLowerCase()))) {
      await saveLeadPreferences(c.env.DB, proId, {
        categories,
        max_distance_mi: prefs?.max_distance_mi ?? null,
        min_budget_cents: prefs?.min_budget_cents ?? null,
        min_rating: prefs?.min_rating ?? null,
      })
    }
    return c.json({
      preferences: {
        categories,
        profile_categories: profileCats,
        max_distance_mi: prefs?.max_distance_mi ?? null,
        min_budget_cents: prefs?.min_budget_cents ?? null,
        min_rating: prefs?.min_rating ?? null,
      },
    })
  } catch {
    return c.json({
      preferences: {
        categories: [],
        profile_categories: [],
        max_distance_mi: null,
        min_budget_cents: null,
        min_rating: null,
      },
    })
  }
})

leadsRouter.put('/preferences', async (c) => {
  const proId = c.get('userId')
  const b = await c.req.json().catch(() => ({})) as any
  const [profile, existing] = await Promise.all([
    getProProfile(c.env.DB, proId),
    getLeadPreferences(c.env.DB, proId),
  ])
  const profileCats = parseCategoryList(profile?.categories ?? null)
  const requested = Array.isArray(b.categories) ? b.categories.map(String) : []
  const categories = mergeCategoryLists(profileCats, requested)
  // p385: this endpoint stays harmless for old app builds and the
  // website. max_distance_mi / min_rating are stored, never read
  // for matching; an omitted field keeps its saved value instead
  // of being wiped (the old Leads save erased rating and budget).
  await saveLeadPreferences(c.env.DB, proId, {
    categories,
    max_distance_mi: 'max_distance_mi' in b
      ? (b.max_distance_mi != null ? Math.round(Number(b.max_distance_mi)) : null)
      : existing?.max_distance_mi ?? null,
    min_budget_cents: 'min_budget_cents' in b
      ? (b.min_budget_cents != null ? Math.round(Number(b.min_budget_cents)) : null)
      : existing?.min_budget_cents ?? null,
    min_rating: 'min_rating' in b
      ? (b.min_rating != null ? Number(b.min_rating) : null)
      : existing?.min_rating ?? null,
  })
  return c.json({ ok: true, preferences: { categories, profile_categories: profileCats } })
})

leadsRouter.get('/saved', async (c) => {
  const blockedIds = await listBlockedCounterpartIds(c.env.DB, c.get('userId'))
  const rows = (await listSavedLeads(c.env.DB, c.get('userId')))
    .filter((p: any) => !blockedIds.has(p.owner_id))
  const proId = c.get('userId')
  const ownerIds = [...new Set(rows.map((p: any) => p.owner_id))]
  const [quoteStats, ownerRoles, ownerCards] = await Promise.all([
    quoteStatsForProjects(c.env.DB, rows.map((p: any) => p.id), proId),
    userRolesByIds(c.env.DB, ownerIds),
    ownerLeadCardsByIds(c.env.DB, ownerIds),
  ])
  const out = rows.map((p: any) => {
    const stats = quoteStats.get(p.id) ?? { quoteCount: 0, iQuoted: false }
    const ownerCard = ownerCards.get(p.owner_id)
    return shapeLeadForPro({
      ...p,
      photo_keys: jsonArr(p.photo_keys),
      quote_count: stats.quoteCount,
      i_quoted: stats.iQuoted,
      owner_role: ownerRoles.get(p.owner_id) ?? '',
      owner_name: ownerCard?.owner_name ?? 'Homeowner',
      owner_rating: ownerCard?.owner_rating ?? 0,
      owner_review_count: ownerCard?.owner_review_count ?? 0,
    }, { revealExactLocation: stats.iQuoted })
  })
  return c.json({ leads: out })
})

leadsRouter.post('/saved/:projectId', async (c) => {
  const projectId = c.req.param('projectId')
  const p = await getProjectById(c.env.DB, projectId)
  if (!p || (p.status !== 'open' && p.status !== 'quoted')) return c.json({ error: 'Project not available' }, 404)
  const denied = await leadAccessDenied(c.env, c.get('userId'), p, { requireMatch: false })
  if (denied) return c.json({ error: denied.error }, denied.status)
  await saveLeadBookmark(c.env.DB, c.get('userId'), projectId)
  return c.json({ ok: true })
})

leadsRouter.delete('/saved/:projectId', async (c) => {
  await unsaveLeadBookmark(c.env.DB, c.get('userId'), c.req.param('projectId'))
  return c.json({ ok: true })
})

leadsRouter.patch('/saved/:projectId', async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  // p449: a note on a lead never saved used to fake success; cap the note.
  const note = b.note != null ? String(b.note).slice(0, 1000) : null
  const saved = await c.env.DB.prepare(
    'SELECT 1 AS x FROM saved_leads WHERE pro_id = ? AND project_id = ?',
  ).bind(c.get('userId'), c.req.param('projectId')).first()
  if (!saved) return c.json({ error: 'Lead not saved' }, 404)
  await updateSavedLeadNote(c.env.DB, c.get('userId'), c.req.param('projectId'), note)
  return c.json({ ok: true })
})

leadsRouter.get('/:id', requireActiveSubscription, async (c) => {
  const p = await getProjectById(c.env.DB, c.req.param('id'))
  if (!p || (p.status !== 'open' && p.status !== 'quoted')) return c.json({ error: 'Not found' }, 404)
  // Deep links must pass the same distance / trade / verification gates as the feed.
  const denied = await leadAccessDenied(c.env, c.get('userId'), p, { requireMatch: false })
  if (denied) return c.json({ error: denied.error }, denied.status)

  let questionnaire: Record<string, unknown> = {}
  try {
    questionnaire = typeof (p as any).questionnaire_json === 'string'
      ? JSON.parse((p as any).questionnaire_json || '{}')
      : ((p as any).questionnaire_json || {})
  } catch { /* ignore */ }
  const [proUser, proProfile, quotes, ownerCards] = await Promise.all([
    getUserById(c.env.DB, c.get('userId')),
    getProProfile(c.env.DB, c.get('userId')),
    listQuotesForProject(c.env.DB, p.id),
    ownerLeadCardsByIds(c.env.DB, [p.owner_id]),
  ])
  const center = await resolveProCenter(c.env, c.get('userId'), proUser, proProfile)
  const distanceMi = center && p.lat != null && p.lng != null
    ? Math.round(distanceMiles(center, { lat: p.lat, lng: p.lng }) * 10) / 10
    : null
  // Live quotes only: a withdrawn or declined quote no longer reveals
  // the exact address or point (Dec 16 audit).
  const iQuoted = quotes.some((q) => q.pro_id === c.get('userId') && (q.status === 'sent' || q.status === 'accepted'))
  const ownerCard = ownerCards.get(p.owner_id)
  return c.json({
    lead: shapeLeadForPro({
      ...p,
      photo_keys: jsonArr(p.photo_keys),
      questionnaire,
      ai_summary: (p as any).ai_summary ?? null,
      ai_summary_status: (p as any).ai_summary_status ?? 'none',
      i_quoted: iQuoted,
      distance_mi: distanceMi,
      owner_name: ownerCard?.owner_name ?? 'Homeowner',
      owner_rating: ownerCard?.owner_rating ?? 0,
      owner_review_count: ownerCard?.owner_review_count ?? 0,
    }, { revealExactLocation: iQuoted }),
  })
})
