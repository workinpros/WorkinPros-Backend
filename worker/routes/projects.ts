// Module 2 — Property Owner / realtor project posting & management.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { requireActiveSubscription } from '../middleware/requireSubscription'
import { rateLimit } from '../middleware/rateLimit'
import { extractUsZip, geocode } from '../services/geocode'
import { alertAdmins, createNotification } from '../services/notify'
import { generateProjectAiSummary } from '../services/aiSummary'
import { validateQuestionnaireAnswers } from '../services/questionnaire'
import { markLinkDraftUsed } from '../services/linkDrafts'
import { renamedServiceName } from '../services/leadCategories'
import {
  matchProsForProject, notifyMatchedPros, generalAreaFromAddress, PROJECT_FANOUT_MAX,
} from '../services/projectFanout'
import { log } from '../services/log'
import { projectExpiryFields, quoteExpiryFields } from '../services/expiry'
import { proBadgeFor } from '../services/proBadge'
import {
  createProject, getProjectById, listProjectsByOwner, updateProject,
  listQuotesForProjectWithPro, deleteProjectCascade, recordPostEvent, getClient,
  getUserById, listPreferredContractors, nowIso,
  findRecentDuplicateProject, assertOwnedMediaKeys, recordProjectFanout,
} from '../db/queries'
import { checkPostThrottle, throttleMessage } from '../services/postThrottle'
import { leadAccessDenied } from './leads'

export const projectsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()
projectsRouter.use('*', sessionGuard)

function jsonArr(s: string): unknown[] { try { return JSON.parse(s) } catch { return [] } }

// POST /api/projects — property owner or realtor creates a project. (The subscription gate only
// bites realtors; property owners are always free.)
projectsRouter.post('/', requireRole('homeowner', 'realtor'), requireActiveSubscription, rateLimit({ max: 20, windowMs: 60_000, key: 'project-create' }), async (c) => {
  const b = await c.req.json().catch(() => null) as any
  if (!b || !String(b.title ?? '').trim()) return c.json({ error: 'Title is required' }, 400)

  // Property Owners may post at most 2 projects per hour (deleting one doesn't reset it).
  if (c.get('role') === 'homeowner') {
    const t = await checkPostThrottle(c.env.DB, c.get('userId'), 'project')
    if (t.blocked) {
      c.header('Retry-After', String(t.retryAfter))
      return c.json({ error: throttleMessage('project', t.retryAfter) }, 429)
    }
  }

  // Only a realtor may attach one of their own clients. Any other role's value is ignored
  // so it cannot mark the job realtor-managed and skip the other party's review.
  let onBehalfClientId: string | null = null
  if (c.get('role') === 'realtor' && b.on_behalf_of_client_id) {
    const client = await getClient(c.env.DB, String(b.on_behalf_of_client_id))
    if (!client || client.realtor_id !== c.get('userId')) {
      return c.json({ error: 'Invalid client' }, 400)
    }
    onBehalfClientId = String(b.on_behalf_of_client_id)
  }

  const photos = Array.isArray(b.photo_keys) ? b.photo_keys.map(String).slice(0, 12) : []
  if (photos.length) {
    const photoErr = await assertOwnedMediaKeys(c.env.DB, c.get('userId'), photos, ['project'])
    if (photoErr) return c.json({ error: photoErr }, 400)
  }

  // p419: an older client posting an old service name is stored,
  // duplicate-checked, and matched under the current name.
  const category = renamedServiceName(String(b.category ?? '').trim().slice(0, 120))
  if (!category) return c.json({ error: 'Service category is required' }, 400)

  // Prefer a full address; allow ZIP-only. Accept zip as its own field (preferred) or
  // embedded in address text for older clients.
  const street = b.address ? String(b.address).trim() : ''
  const zipRaw = b.zip ? String(b.zip).trim() : (extractUsZip(street) || '')
  const zipMatch = zipRaw.match(/^(\d{5})(?:-\d{4})?$/)
  const zip5 = zipMatch ? zipMatch[1] : ''
  let address = street
  if (address && zip5 && !new RegExp(`\\b${zip5}\\b`).test(address)) {
    address = `${address}, ${zip5}`
  }
  if (!address && zip5) address = `${zip5}, USA`
  if (!address) {
    return c.json({ error: 'Address or a valid 5-digit ZIP code is required so pros can match nearby.' }, 400)
  }

  // Resolve coords from the full line first; if that fails, geocode the ZIP alone.
  let point = await geocode(c.env, address)
  if (!point && zip5) point = await geocode(c.env, `${zip5}, USA`)
  if (!point) {
    return c.json({
      error: 'We could not verify that location. Check the address or ZIP and try again.',
    }, 422)
  }

  let questionnaire: Record<string, unknown> = {}
  if (b.questionnaire && typeof b.questionnaire === 'object') {
    questionnaire = b.questionnaire as Record<string, unknown>
  } else if (typeof b.questionnaire_json === 'string') {
    try { questionnaire = JSON.parse(b.questionnaire_json) } catch { questionnaire = {} }
  }
  // Link flow (Dec 24, 2026): creations that arrived through a Benny
  // lead-hunter link carry link_flow from the site and validate with
  // the relaxed set (budget still required). The app never sends it.
  const qErr = validateQuestionnaireAnswers(category, questionnaire, { linkFlow: b.link_flow === true })
  if (qErr) return c.json({ error: qErr }, 400)

  const dupId = await findRecentDuplicateProject(c.env.DB, c.get('userId'), category, address)
  if (dupId) {
    return c.json({
      error: 'You already posted a similar project at this address in the last 24 hours. Open that project or wait before posting again.',
      existing_project_id: dupId,
    }, 409)
  }

  // p449 (audit C28/136): clients send only questionnaire.budget_band,
  // so derive the cents server-side from the band label when no explicit
  // cents arrived -- otherwise every budget filter/gate downstream is
  // dead. An explicit min above its max is swapped straight, not stored
  // backwards; zero/negative explicit values count as 'not sent'.
  const bandCents = budgetCentsFromBand(questionnaire?.budget_band)
  let budgetMin = numOrNull(b.budget_min_cents)
  let budgetMax = numOrNull(b.budget_max_cents)
  if (budgetMin === 0) budgetMin = null
  if (budgetMax === 0) budgetMax = null
  if (budgetMin == null && budgetMax == null && bandCents) {
    budgetMin = bandCents.min
    budgetMax = bandCents.max
  }
  if (budgetMin != null && budgetMax != null && budgetMin > budgetMax) {
    const tmp = budgetMin; budgetMin = budgetMax; budgetMax = tmp
  }
  const project = await createProject(c.env.DB, {
    owner_id: c.get('userId'),
    on_behalf_of_client_id: onBehalfClientId,
    title: String(b.title).trim().slice(0, 160),
    description: String(b.description ?? '').slice(0, 5000),
    category,
    budget_min_cents: budgetMin,
    budget_max_cents: budgetMax,
    timeline: b.timeline ? String(b.timeline).slice(0, 80) : null,
    address,
    lat: point.lat,
    lng: point.lng,
    photo_keys: photos,
    questionnaire_json: questionnaire,
  })
  // Link maker (Dec 24): a project created from a per-person draft
  // link retires that draft — one person, one job. Best-effort: this
  // bookkeeping never fails the posting.
  if (typeof b.link_draft === 'string' && b.link_draft) {
    await markLinkDraftUsed(c.env.DB, b.link_draft).catch(() => {})
  }
  // Kick off AI summary in background (never blocks posting).
  c.executionCtx.waitUntil(
    generateProjectAiSummary(c.env, project.id).catch((e) => console.error('[ai-summary]', e)),
  )
  if (c.get('role') === 'homeowner') {
    await recordPostEvent(c.env.DB, c.get('userId'), 'project')
  }

  // Preferred contractors (realtor) + optional invite from a pro profile Request quote
  // + geographic/trade fan-out. Match once (sync) for owner-facing counts; deliver in waitUntil.
  const preferredIds: string[] = []
  if (c.get('role') === 'realtor') {
    const preferred = await listPreferredContractors(c.env.DB, c.get('userId'))
    preferredIds.push(...preferred.slice(0, 50).map((pc) => pc.pro_id))
  }
  const inviteRaw = String(b.invite_pro_id ?? b.pro_id ?? '').trim()
  if (inviteRaw && !preferredIds.includes(inviteRaw)) {
    const invited = await getUserById(c.env.DB, inviteRaw)
    if (invited && invited.role === 'pro' && invited.status === 'active') {
      preferredIds.unshift(inviteRaw)
    }
  }

  const area = generalAreaFromAddress(project.address)
  const ranked = await matchProsForProject(c.env, project, {
    excludeProIds: new Set(preferredIds),
  })
  const geoTargets = ranked.slice(0, PROJECT_FANOUT_MAX)
  const fanout = {
    matched: ranked.length + preferredIds.length,
    notified: geoTargets.length + preferredIds.length,
    area,
  }

  log.info('analytics.event', {
    event: 'project_created',
    project_id: project.id,
    category: project.category,
    role: c.get('role'),
    matched: fanout.matched,
    will_notify: fanout.notified,
    area,
  })
  log.info('analytics.event', {
    event: 'project_matches_generated',
    project_id: project.id,
    category: project.category,
    matched: ranked.length,
    capped: geoTargets.length,
    preferred: preferredIds.length,
    area,
  })

  const env = c.env
  const projectId = project.id
  const projectCategory = project.category
  const realtorId = c.get('role') === 'realtor' ? c.get('userId') : null
  const supplyShortage = fanout.matched === 0
  c.executionCtx.waitUntil((async () => {
    try {
      if (supplyShortage) {
        log.info('marketplace.supply_shortage', {
          project_id: projectId,
          category: projectCategory,
          area,
          owner_id: project.owner_id,
        })
        await alertAdmins(
          env,
          'supply_shortage',
          `Supply shortage — no matching pros (${projectCategory} · ${area})`,
          `A new project was posted with zero matching professionals.\n\n` +
          `Project: ${projectId}\nCategory: ${projectCategory}\nArea: ${area}\n` +
          `Title: ${project.title}\n\n` +
          `Recruit or activate pros in this ZIP/trade so homeowners are not left waiting.`,
        ).catch((err) => console.error('[projects] supply shortage alert', err))
      }
      if (preferredIds.length) {
        for (let i = 0; i < preferredIds.length; i += 8) {
          await Promise.all(preferredIds.slice(i, i + 8).map(async (proId) => {
            try {
              // p449 (audit C11/121): never alert an invited/preferred
              // pro to a lead they cannot open (blocked, out of area,
              // or below their budget floor). The full project row is
              // re-read so the gate sees the stored budget/coords.
              const fresh = await getProjectById(env.DB, projectId)
              if (fresh && await leadAccessDenied(env, proId, fresh, { requireMatch: false })) return
              await recordProjectFanout(env.DB, projectId, proId)
              await createNotification(env, proId, realtorId ? 'preferred_project' : 'new_project', {
                project_id: projectId,
                category: projectCategory,
                ...(realtorId ? { realtor_id: realtorId } : { invited: true }),
              })
            } catch (err) {
              console.error('[projects] preferred/invite notify', err)
            }
          }))
        }
      }
      await notifyMatchedPros(env, project, geoTargets, ranked.length)
    } catch (err) {
      console.error('[projects] fan-out failed', err)
    }
  })())

  return c.json({ project: shape(project), fanout }, 201)
})

// GET /api/projects?status= — caller's own projects.
projectsRouter.get('/', requireRole('homeowner', 'realtor'), async (c) => {
  const status = c.req.query('status')
  const rows = await listProjectsByOwner(c.env.DB, c.get('userId'), status)
  return c.json({ projects: rows.map(shape) })
})

// GET /api/projects/:id — detail + quotes (owner only).
projectsRouter.get('/:id', async (c) => {
  const p = await getProjectById(c.env.DB, c.req.param('id'))
  if (!p) return c.json({ error: 'Not found' }, 404)
  if (p.owner_id !== c.get('userId') && c.get('role') !== 'admin') {
    return c.json({ error: 'Forbidden' }, 403)
  }
  const quotes = await listQuotesForProjectWithPro(c.env.DB, p.id)
  return c.json({ project: shape(p), quotes: quotes.map(shapeQuote) })
})

// PATCH /api/projects/:id — edit while open (owner only).
projectsRouter.patch('/:id', async (c) => {
  const p = await getProjectById(c.env.DB, c.req.param('id'))
  if (!p) return c.json({ error: 'Not found' }, 404)
  if (p.owner_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  if (p.status !== 'open' && p.status !== 'quoted') {
    return c.json({ error: 'Project can only be edited while open' }, 409)
  }
  const b = await c.req.json().catch(() => ({})) as any
  // #134: once a live quote exists, the priced-on facts (category,
  // budget, location) are locked — changing them would silently
  // re-scope the job under prices pros already gave. Title,
  // description, timeline and photos stay editable (the typo fix).
  const wantsCategory = typeof b.category === 'string'
    && renamedServiceName(b.category.slice(0, 120)) !== p.category
  const wantsBudget = (b.budget_min_cents !== undefined && numOrNull(b.budget_min_cents) !== p.budget_min_cents)
    || (b.budget_max_cents !== undefined && numOrNull(b.budget_max_cents) !== p.budget_max_cents)
  const wantsAddress = typeof b.address === 'string' && b.address.trim() !== '' && b.address.trim() !== p.address
  if (wantsCategory || wantsBudget || wantsAddress) {
    const quotes = await listQuotesForProjectWithPro(c.env.DB, p.id)
    if (quotes.length > 0) {
      return c.json({ error: 'This project already has quotes, so its category, budget, and location cannot be changed. You can still edit the title, description, timeline, and photos — or delete the project and post a new one.' }, 409)
    }
  }
  const fields: Record<string, unknown> = {}
  if (typeof b.title === 'string') fields.title = b.title.trim().slice(0, 160)
  if (typeof b.description === 'string') fields.description = b.description.slice(0, 5000)
  if (typeof b.category === 'string') fields.category = b.category.slice(0, 120)
  if (b.budget_min_cents !== undefined) fields.budget_min_cents = numOrNull(b.budget_min_cents)
  if (b.budget_max_cents !== undefined) fields.budget_max_cents = numOrNull(b.budget_max_cents)
  if (typeof b.timeline === 'string') fields.timeline = b.timeline.slice(0, 80)
  if (Array.isArray(b.photo_keys)) {
    const keys = b.photo_keys.map(String).slice(0, 12)
    const photoErr = await assertOwnedMediaKeys(c.env.DB, c.get('userId'), keys, ['project'])
    if (photoErr) return c.json({ error: photoErr }, 400)
    fields.photo_keys = JSON.stringify(keys)
  }
  if (typeof b.address === 'string') {
    const addr = b.address.trim()
    if (!addr) return c.json({ error: 'Address cannot be empty' }, 400)
    const zip5 = (b.zip ? String(b.zip).trim() : '') || extractUsZip(addr) || ''
    let pt = await geocode(c.env, addr)
    if (!pt && /^\d{5}$/.test(zip5.slice(0, 5))) {
      pt = await geocode(c.env, `${zip5.slice(0, 5)}, USA`)
    }
    if (!pt) {
      return c.json({ error: 'We could not verify that location. Check the address and try again.' }, 422)
    }
    fields.address = addr
    fields.lat = pt.lat
    fields.lng = pt.lng
  }
  const saved = await updateProject(c.env.DB, p.id, c.get('userId'), fields as any)
  if (!saved) return c.json({ error: 'Project can only be edited while open' }, 409)
  const updated = await getProjectById(c.env.DB, p.id)
  return c.json({ project: updated ? shape(updated) : null })
})

// DELETE /api/projects/:id — owner deletes, only before a quote is accepted (open/quoted).
projectsRouter.delete('/:id', async (c) => {
  const p = await getProjectById(c.env.DB, c.req.param('id'))
  if (!p) return c.json({ error: 'Not found' }, 404)
  if (p.owner_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  if (p.status !== 'open' && p.status !== 'quoted') {
    return c.json({ error: 'You can only delete a project before accepting a quote' }, 409)
  }
  const deleted = await deleteProjectCascade(c.env.DB, p.id, c.get('userId'))
  if (!deleted) return c.json({ error: 'You can only delete a project before accepting a quote' }, 409)
  return c.json({ ok: true })
})

// POST /api/projects/:id/cancel — owner cancels. Any active booking on the project is
// cancelled with it — otherwise the job would keep running against a dead project.
projectsRouter.post('/:id/cancel', async (c) => {
  const p = await getProjectById(c.env.DB, c.req.param('id'))
  if (!p) return c.json({ error: 'Not found' }, 404)
  if (p.owner_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  if (p.status === 'completed' || p.status === 'closed') {
    return c.json({ error: 'Project is already finished' }, 409)
  }
  const cancelled = await c.env.DB.prepare(
    `UPDATE projects SET status = 'cancelled', updated_at = ?
     WHERE id = ? AND owner_id = ? AND status NOT IN ('completed', 'closed', 'cancelled')`,
  ).bind(nowIso(), p.id, c.get('userId')).run()
  if ((cancelled.meta?.changes ?? 0) === 0) {
    return c.json({ error: 'Project is already finished' }, 409)
  }

  // p449 (audit C8/118 + C36/149): collect the quoting pros BEFORE the
  // cancel so they can be told, then close their sent quotes in the
  // same batch -- a cancelled project must not keep handing out the
  // home address through a still-'sent' quote.
  const sentQuotes = await c.env.DB.prepare(
    "SELECT id, pro_id FROM quotes WHERE project_id = ? AND status = 'sent'",
  ).bind(p.id).all<{ id: string; pro_id: string }>()
  const quotingProIds = [...new Set((sentQuotes.results ?? []).map((q) => q.pro_id))]
  for (const q of sentQuotes.results ?? []) {
    await c.env.DB.prepare(
      "UPDATE quotes SET status = 'withdrawn', updated_at = ? WHERE id = ? AND status = 'sent'",
    ).bind(nowIso(), q.id).run()
  }
  const bookings = await c.env.DB.prepare(
    "SELECT id, pro_id FROM bookings WHERE project_id = ? AND status IN ('confirmed','in_progress')",
  ).bind(p.id).all<{ id: string; pro_id: string }>()
  for (const booking of bookings.results ?? []) {
    // Status-guarded: a completion landing in the same moment wins --
    // the cancel can no longer erase a just-finished job.
    const upd = await c.env.DB.prepare(
      `UPDATE bookings SET status = 'cancelled', cancel_reason = 'Project cancelled by owner', updated_at = ?
       WHERE id = ? AND status IN ('confirmed','in_progress')`,
    ).bind(nowIso(), booking.id).run()
    if (Number(upd.meta?.changes ?? 0) === 1) {
      await createNotification(c.env, booking.pro_id, 'booking_cancelled', {
        booking_id: booking.id, reason: 'Project cancelled by owner',
      })
    }
  }
  for (const proId of quotingProIds) {
    await createNotification(c.env, proId, 'project_cancelled', { project_id: p.id })
  }
  return c.json({ ok: true })
})

// GET /api/projects/:id/quotes — quotes received (owner only).
projectsRouter.get('/:id/quotes', async (c) => {
  const p = await getProjectById(c.env.DB, c.req.param('id'))
  if (!p) return c.json({ error: 'Not found' }, 404)
  if (p.owner_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  const quotes = await listQuotesForProjectWithPro(c.env.DB, p.id)
  return c.json({ quotes: quotes.map(shapeQuote) })
})

function numOrNull(v: unknown): number | null {
  if (v == null) return null
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 && n <= 100_000_000_00 ? Math.round(n) : null
}

/** p449: the questionnaire budget band is a dollar range in words
 *  ('Under $250', '$250-$500', '$500-$1,500', '$1,500-$5,000', '$5,000+',
 *  'Not sure yet'). Parse the numbers out of the label itself; a band
 *  with no numbers ('Not sure yet') honestly maps to no cents. */
export function budgetCentsFromBand(band: unknown): { min: number | null; max: number | null } | null {
  const s = String(band ?? '')
  const nums = (s.replace(/,/g, '').match(/\d+(?:\.\d+)?/g) ?? []).map(Number)
  if (!nums.length) return null
  if (/under/i.test(s)) return { min: null, max: Math.round(nums[0] * 100) }
  if (s.includes('+')) return { min: Math.round(nums[0] * 100), max: null }
  if (nums.length >= 2) return { min: Math.round(nums[0] * 100), max: Math.round(nums[1] * 100) }
  return { min: Math.round(nums[0] * 100), max: Math.round(nums[0] * 100) }
}

function shape(p: any) {
  let questionnaire = {}
  try { questionnaire = typeof p.questionnaire_json === 'string' ? JSON.parse(p.questionnaire_json || '{}') : (p.questionnaire_json || {}) } catch { /* ignore */ }
  return {
    ...p,
    photo_keys: jsonArr(p.photo_keys),
    questionnaire,
    ai_summary: p.ai_summary ?? null,
    ai_summary_status: p.ai_summary_status ?? 'none',
    // #135: when this post stops taking quotes, days left, expired flag.
    ...projectExpiryFields(p),
  }
}
function shapeQuote(q: any) {
  let pro_categories: string[] = []
  try {
    if (Array.isArray(q.pro_categories)) pro_categories = q.pro_categories.map(String)
    else if (typeof q.pro_categories === 'string' && q.pro_categories) {
      const parsed = JSON.parse(q.pro_categories)
      if (Array.isArray(parsed)) pro_categories = parsed.map(String)
    }
  } catch { /* ignore */ }
  const { pro_jobs_completed, ...rest } = q
  return {
    ...rest,
    available_dates: jsonArr(q.available_dates),
    pro_categories,
    pro_years: q.pro_years == null ? null : Number(q.pro_years),
    pro_rating: Number(q.pro_rating) || 0,
    pro_rating_count: Number(q.pro_rating_count) || 0,
    // p436: exact canonical badge, never guessed from reviews alone.
    pro_badge: proBadgeFor(Number(pro_jobs_completed || 0), q.pro_rating, q.pro_rating_count),
    // #135: a sent quote past its 14 days reads 'expired' here too.
    ...quoteExpiryFields(q),
  }
}
