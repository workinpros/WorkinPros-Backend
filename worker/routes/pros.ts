// Module 11 — Pro business profile + public listing + Find a Pro directory.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { rateLimit } from '../middleware/rateLimit'
import { readSessionToken, hashToken } from '../auth/session'
import { optionalSessionUser, optionalSessionUserId } from '../auth/optionalSession'
import { distanceMiles, geocode, lookupZipPlace, publicZipCenter, reverseGeocode, suggestAddresses } from '../services/geocode'
import { isLive } from '../services/stripe'
import { isListedDirectoryProRow, isProDirectoryListed, liveProVerifiedStatus } from '../services/proVisibility'
import { scanDirectoryPage, scanDirectoryPool } from '../services/directoryScan'
import { directoryCacheGet, directoryCacheKey, directoryCacheSet } from '../services/directoryCache'
import { alertAdmins, createNotification } from '../services/notify'
import { sendEmail } from '../services/email'
import { mergeCategoryLists, parseCategoryList } from '../services/leadCategories'
import { healProCategories } from '../services/healProCategories'
import { directoryListedForPro } from '../services/listedGates'
import { canonicalizeCategories } from '../services/serviceCategories'
import { releaseMediaKeys } from '../services/orphanMedia'
import {
  getProProfile, ensureProProfile, updateProProfile, addProfilePhoto, listProfilePhotos, deleteProfilePhoto,
  getSubscription,
  listDirectoryPros, listPublishedReviewsForPro, countPublishedReviewsForPro, getUserById, updateUserProfile,
  countCompletedJobsForPro, getProResponseStats, getProCategoryRatings,
  savePro, unsavePro, removePreferredContractor, listSavedProIds, listSavedPros,
  getVerification, autoApproveProBadge,
  listServices, createCustomService,
  getSessionByTokenHash, nowIso, listPreferredProIdsForRealtor, getMediaByKey,
  assertOwnedMediaKeys, getLeadPreferences, saveLeadPreferences,
  usersHaveJobRelationship,
} from '../db/queries'
import { suggestServices } from '../services/searchSuggest'
import { recordProfileView } from '../db/insights'
import { proBadgeFor } from '../services/proBadge'

export const prosRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

const MAX_PRO_SERVICES = 15
const MAX_PRO_SERVICES_MESSAGE = 'You can list up to 15 trades. Uncheck one to add another.'

async function approvedServiceNames(db: D1Database): Promise<string[]> {
  const rows = await listServices(db)
  return rows.map((r) => String(r.name))
}

function jsonArr(s: any): unknown[] { try { return JSON.parse(s) } catch { return [] } }

/** Pro-authored credentials. Trimmed, length-capped, and limited to 12 entries. */
function sanitizeCertifications(raw: unknown): Array<{ name: string; issuer: string; year: string }> {
  if (!Array.isArray(raw)) return []
  const clean = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max)
  return raw
    .map((item: any) => ({
      name: clean(item?.name, 80),
      issuer: clean(item?.issuer, 80),
      year: clean(item?.year, 4),
    }))
    .filter((item) => item.name)
    .slice(0, 12)
}

/** "Sarah Mitchell" → "Sarah M." Public reviews should read human without exposing full names. */
function shortName(full?: string | null): string {
  const parts = String(full ?? '').trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return 'Verified customer'
  if (parts.length === 1) return parts[0]
  return `${parts[0]} ${parts[parts.length - 1].charAt(0).toUpperCase()}.`
}

/** Public contact card stored in pro_profiles.contact (JSON or legacy plain email string). */
function parseContact(raw: unknown, fallbackPhone?: string | null, fallbackEmail?: string | null) {
  let phone = ''
  let email = ''
  let website = ''
  let phonePublic = true
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const o = JSON.parse(raw)
      if (o && typeof o === 'object') {
        phone = String(o.phone ?? '').trim()
        email = String(o.email ?? '').trim()
        website = String(o.website ?? '').trim()
        phonePublic = (o as any).phone_public !== false
      } else {
        email = raw.trim()
      }
    } catch {
      // Legacy free-text contact — treat as email/handle.
      if (raw.includes('@')) email = raw.trim()
      else phone = raw.trim()
    }
  }
  if (!phone && fallbackPhone) phone = String(fallbackPhone).trim()
  if (!email && fallbackEmail) email = String(fallbackEmail).trim()
  // A pro who turned his number off has no public phone at all.
  if (!phonePublic) phone = ''
  return { phone, email, website }
}

/** The stored show/hide-phone choice, when the stored contact carries one. */
function storedPhonePublic(raw: unknown): boolean | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const o = JSON.parse(raw)
    return o && typeof o === 'object' && typeof o.phone_public === 'boolean'
      ? o.phone_public
      : undefined
  } catch {
    return undefined
  }
}

function serializeContact(b: any, existingContact?: unknown): string | undefined {
  // A save that says nothing about the phone switch must not flip it:
  // the website profile save has no switch, and rebuilding the contact
  // without phone_public used to turn an app-hidden phone back on.
  const phonePublic = b.phone_public === undefined
    ? storedPhonePublic(existingContact)
    : !!b.phone_public
  if (b.contact !== undefined && typeof b.contact === 'string') {
    if (phonePublic === undefined) return b.contact
    try {
      const o = JSON.parse(b.contact)
      if (o && typeof o === 'object') {
        if (o.phone_public !== undefined && b.phone_public === undefined) return b.contact
        return JSON.stringify({ ...o, phone_public: phonePublic })
      }
    } catch { /* legacy plain text, handled below */ }
    const plain = b.contact.trim()
    return JSON.stringify({
      phone: plain.includes('@') ? '' : plain,
      email: plain.includes('@') ? plain : '',
      website: '',
      phone_public: phonePublic,
    })
  }
  if (b.public_phone === undefined && b.public_email === undefined && b.website === undefined) return undefined
  return JSON.stringify({
    phone: String(b.public_phone ?? b.phone ?? '').trim(),
    email: String(b.public_email ?? '').trim(),
    website: String(b.website ?? '').trim(),
    ...(phonePublic === undefined ? {} : { phone_public: phonePublic }),
  })
}

async function optionalUserId(c: any): Promise<string | null> {
  // #73: full-strength optional check (shared helper).
  return optionalSessionUserId(c.env.DB, readSessionToken(c))
}

async function optionalRealtorId(c: any): Promise<string | null> {
  // #73: full-strength optional check (shared helper).
  const user = await optionalSessionUser(c.env.DB, readSessionToken(c))
  return user?.role === 'realtor' ? user.id : null
}

// GET /api/services — approved service registry (source of truth for pickers, categories, leads).
prosRouter.get('/services', async (c) => {
  const rows = await listServices(c.env.DB)
  return c.json({
    services: rows.map((s) => ({
      id: s.id, name: s.name, group: s.category_group, icon: s.icon,
      requires_verification: false,
    })),
  })
})

// POST /api/search/suggest - AI problem-to-trade suggestions for Find a
// Pro (Gabriel, Nov 12): the homeowner describes a problem, the AI picks
// matching trades off the real registry. Public like the directory -
// guests search too. Fails soft: any problem returns an empty list and
// the app falls back to its plain matching.
prosRouter.post('/search/suggest', rateLimit({ max: 20, windowMs: 60_000, key: 'search-suggest' }), async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { q?: unknown }
  const q = String(b?.q ?? '').trim().slice(0, 120)
  if (q.length < 3) return c.json({ services: [] })
  const rows = await listServices(c.env.DB)
  const names = rows.map((s) => String(s.name || '')).filter(Boolean)
  const out = await suggestServices(c.env, q, names)
  return c.json({ services: out.services })
})

// POST /api/me/services — a contractor proposes a custom service; goes to the admin approval queue.
prosRouter.post('/me/services', sessionGuard, requireRole('pro'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const name = String(b.name ?? '').trim().slice(0, 50)
  if (name.length < 2) return c.json({ error: 'Enter a service name' }, 400)
  const { existing } = await createCustomService(c.env.DB, name, c.get('userId'))
  // New submission → alert admins so it gets reviewed in the Services tab.
  if (!existing) {
    const user = await getUserById(c.env.DB, c.get('userId'))
    const prof = await getProProfile(c.env.DB, c.get('userId'))
    const who = prof?.business_name || user?.full_name || user?.email || 'A contractor'
    await alertAdmins(c.env, 'custom_service', `New custom service pending — "${name}"`,
      `${who} proposed a new service: "${name}".\n\nEmail: ${user?.email ?? ''}\n\n` +
      `Approve or reject it in the admin portal → Services tab. The contractor can't bid with ` +
      `this service until it's approved.`)
  }
  return c.json({ ok: true, pending: !existing }, 201)
})

// GET /api/directory/pros?category= — public Find a Pro listing.
prosRouter.get('/directory/pros', rateLimit({ max: 600, windowMs: 60_000, key: 'directory-pros', backgroundWrite: true }), async (c) => {
  // #105: anonymous-only response cache (services/directoryCache) — a
  // request presenting any session token never reads or fills it, so
  // the Realtor preferred-Pro marks below are never shared across viewers.
  const cacheKey = readSessionToken(c) ? null : directoryCacheKey('pros', c.req.url)
  if (cacheKey) {
    const hit = directoryCacheGet(c.env.DB, cacheKey)
    if (hit) {
      c.header('X-Directory-Cache', 'hit')
      return c.json(hit as any)
    }
  }
  const realtorId = await optionalRealtorId(c)
  const preferredIds = realtorId
    ? await listPreferredProIdsForRealtor(c.env.DB, realtorId)
    : new Set<string>()
  // One rule with the public profile, dashboard, and Settings: live + complete
  // profile, plus an active membership only when Stripe itself is live.
  // Name search needs stripeLive up front: its exact-name pass must not
  // count a row this filter is about to drop (p248).
  const stripeLive = isLive(c.env)
  // Dec 16: real pages, and distance before the page cut when the client
  // sends a center (lat/lng + optional radius_mi). Distance uses the
  // public ZIP center below, never the stored account point.
  const pageLimit = Math.min(100, Math.max(1, Math.floor(Number(c.req.query('limit'))) || 100))
  const pageOffset = Math.max(0, Math.floor(Number(c.req.query('offset'))) || 0)
  const centerLat = Number(c.req.query('lat')); const centerLng = Number(c.req.query('lng'))
  // #104: a center must be a real point on Earth — 999,999 used to pass
  // the finite check and poison every distance on the page.
  const hasCenter = c.req.query('lat') !== undefined && c.req.query('lng') !== undefined
    && Number.isFinite(centerLat) && Number.isFinite(centerLng)
    && Math.abs(centerLat) <= 90 && Math.abs(centerLng) <= 180
  const radiusMi = Number(c.req.query('radius_mi'))
  // p455 (audit 86): a zip with no center (the client's ZIP-center
  // lookup failed) still gets the wide net, filtered to that ZIP in SQL.
  const zipParam = String(c.req.query('zip') || '').trim()
  const zipOnly = !hasCenter && /^\d{5}$/.test(zipParam)
  // #93/#94: scan the raw pool in chunks (services/directoryScan),
  // applying the one JS listing rule as we go. A plain page fills with
  // listed Pros — next_offset is the raw offset of the first listed row
  // that did not fit — and a center search considers up to 20,000 raw
  // rows instead of the old 2,000 cut.
  const fetchDirectoryChunk = (offset: number, limit: number) => listDirectoryPros(
    c.env.DB, c.req.query('category') || undefined, c.req.query('q') || undefined,
    {
      stripeLive,
      limit,
      offset,
      ...(zipOnly ? { zip: zipParam } : {}),
    },
  )
  const selectListedPro = (p: any) => (isListedDirectoryProRow(p, stripeLive) ? p : null)
  let rows: any[]
  let plainNextOffset: number | null = null
  if (hasCenter) {
    rows = await scanDirectoryPool(fetchDirectoryChunk, selectListedPro)
  } else {
    const scan = await scanDirectoryPage(fetchDirectoryChunk, selectListedPro, pageOffset, pageLimit)
    rows = scan.rows
    plainNextOffset = scan.nextOffset
  }
  // Self-healing geocode: do not block the listing response on external geocode latency.
  // Persist coords in the background so the next request benefits.
  const needGeo = (rows as any[])
    .filter((p) => (p.lat == null || p.lng == null) && p.service_area_zip)
    .slice(0, 6)
  if (needGeo.length) {
    const backfill = (async () => {
      for (const p of needGeo) {
        try {
          const pt = await geocode(c.env, `${p.service_area_zip}, USA`)
          if (pt) await updateUserProfile(c.env.DB, p.user_id, { lat: pt.lat, lng: pt.lng })
        } catch { /* best-effort */ }
      }
    })()
    c.executionCtx.waitUntil(backfill)
  }
  // p370: the public point is the service-area ZIP center, never the
  // stored account point (signup / address edits geocode the street).
  // One lookup per distinct ZIP on the page; an unresolvable ZIP is null
  // and the pro stays listed (clients already handle a missing point:
  // same-ZIP and exact-name results stay, radius math just skips them).
  const zipCenters = new Map(await Promise.all(
    [...new Set(rows.map((p: any) => String(p.service_area_zip ?? '')))]
      .map(async (zip) => [zip, await publicZipCenter(zip)] as const),
  ))
  // Normalize legacy emoji / alias trades for display; persist dirty rows in the background.
  const serviceNames = await approvedServiceNames(c.env.DB)
  const dirty: { userId: string; cats: unknown }[] = []
  const mapped = rows.map((p: any) => {
    const rawCats = jsonArr(p.categories)
    const cats = canonicalizeCategories(rawCats, serviceNames, MAX_PRO_SERVICES)
    if (JSON.stringify(rawCats) !== JSON.stringify(cats)) {
      dirty.push({ userId: p.user_id, cats: rawCats })
    }
    return {
      id: p.user_id, user_id: p.user_id, business_name: p.business_name || p.full_name,
      full_name: p.full_name,
      categories: cats, service_area_zip: p.service_area_zip,
      bio: p.bio, avg_rating: p.avg_rating, rating_count: p.rating_count, logo_key: p.logo_key,
      // Best available photograph for the listing card: published work first, cover second.
      cover_key: p.cover_key || p.banner_key || null,
      photo_count: Number(p.photo_count || 0),
      jobs_completed: Number(p.jobs_completed || 0),
      // p394: earned badge for search/Explore cards, the exact p388
      // object from the jobs/stars this one directory query already
      // selected -- no added query, per-card or otherwise.
      pro_badge: proBadgeFor(Number(p.jobs_completed || 0), p.avg_rating, p.rating_count),
      years_in_business: p.years_in_business ?? null,
      lat: zipCenters.get(String(p.service_area_zip ?? ''))?.lat ?? null,
      lng: zipCenters.get(String(p.service_area_zip ?? ''))?.lng ?? null,
      ...liveProVerifiedStatus({ verified_status: p.verified_status, verified_tier: p.verified_tier, full_name: p.full_name, business_name: p.business_name, phone: p.badge_phone }),
      is_preferred: preferredIds.has(p.user_id),
    }
  })
  if (dirty.length) {
    c.executionCtx.waitUntil((async () => {
      for (const row of dirty) {
        try { await healProCategories(c.env.DB, row.userId, row.cats) } catch { /* best-effort */ }
      }
    })())
  }
  let page = mapped
  let total: number | null = null
  let nextOffset: number | null = plainNextOffset
  if (hasCenter) {
    // #104: the radius gate compares the RAW distance — 25.04 mi used
    // to round to 25.0 and count as 'inside 25'. The payload keeps the
    // rounded display value; only the comparison moves to raw.
    const withRaw = mapped.map((p: any) => ({
      p,
      raw: p.lat != null && p.lng != null
        ? distanceMiles({ lat: centerLat, lng: centerLng }, { lat: p.lat, lng: p.lng })
        : null,
    })).filter((w: any) => !(radiusMi > 0) || (w.raw !== null && w.raw <= radiusMi))
    withRaw.sort((a: any, b: any) => (a.raw ?? 1e9) - (b.raw ?? 1e9))
    total = withRaw.length
    page = withRaw.slice(pageOffset, pageOffset + pageLimit).map((w: any) => ({
      ...w.p,
      distance_mi: w.raw === null ? null : Math.round(w.raw * 10) / 10,
    }))
    nextOffset = pageOffset + pageLimit < total ? pageOffset + pageLimit : null
  }
  if (realtorId && !hasCenter) page.sort((a, b) => (a.is_preferred === b.is_preferred ? 0 : a.is_preferred ? -1 : 1))
  const payload = { pros: page, total, next_offset: nextOffset }
  if (cacheKey) {
    directoryCacheSet(c.env.DB, cacheKey, payload)
    c.header('X-Directory-Cache', 'miss')
  }
  return c.json(payload)
})

// ── Saved pros (property owners and realtors) ──
// GET /api/saved-pros — the property owner's saved pro cards.
prosRouter.get('/saved-pros', sessionGuard, requireRole('homeowner', 'realtor'), async (c) => {
  const rows = await listSavedPros(c.env.DB, c.get('userId'))
  const pros = await Promise.all(rows.map(async (p: any) => {
    // #98: `listed` uses the exact gate that decides whether the public
    // profile opens (directoryListedForPro). A Pro who is not listed
    // right now (hidden, incomplete, or unpaid) keeps only the basics —
    // no bio, photo, or rating leaves in a saved card for them.
    const listed = await directoryListedForPro(c.env, p.user_id)
    if (!listed) {
      return {
        id: p.user_id, business_name: p.business_name || p.full_name,
        categories: jsonArr(p.categories), saved_at: p.saved_at, listed: false,
      }
    }
    return {
      id: p.user_id, business_name: p.business_name || p.full_name,
      categories: jsonArr(p.categories), service_area_zip: p.service_area_zip,
      bio: p.bio, avg_rating: p.avg_rating, rating_count: p.rating_count, logo_key: p.logo_key,
      saved_at: p.saved_at, listed: true,
    }
  }))
  return c.json({ pros })
})

// GET /api/saved-pros/ids — just the saved pro ids (for toggling the Save button).
prosRouter.get('/saved-pros/ids', sessionGuard, requireRole('homeowner', 'realtor'), async (c) => {
  return c.json({ ids: await listSavedProIds(c.env.DB, c.get('userId')) })
})

// POST /api/saved-pros { pro_id } — save a pro.
prosRouter.post('/saved-pros', sessionGuard, requireRole('homeowner', 'realtor'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const proId = String(b.pro_id ?? '')
  if (!proId) return c.json({ error: 'Choose a professional to continue.' }, 400)
  const target = await getUserById(c.env.DB, proId)
  if (!target || target.role !== 'pro') return c.json({ error: 'Pro not found' }, 404)
  await savePro(c.env.DB, c.get('userId'), proId)
  return c.json({ ok: true, saved: true })
})

// DELETE /api/saved-pros/:id — unsave a pro.
prosRouter.delete('/saved-pros/:id', sessionGuard, requireRole('homeowner', 'realtor'), async (c) => {
  await unsavePro(c.env.DB, c.get('userId'), c.req.param('id'))
  // Saved is the single source of truth: unsaving also clears any legacy
  // preferred-contractor row, so no hidden preferred status survives.
  await removePreferredContractor(c.env.DB, c.get('userId'), c.req.param('id'))
  return c.json({ ok: true, saved: false })
})

// ── Pro verification ──
// GET /api/me/verification — the pro's own submission + status.
prosRouter.get('/me/verification', sessionGuard, requireRole('pro'), async (c) => {
  const v = await getVerification(c.env.DB, c.get('userId'))
  return c.json({ verification: v ? { ...v, other_keys: jsonArr(v.other_keys) } : null })
})

// POST /api/me/verification — instant Profile Verified badge when basics are complete.
prosRouter.post('/me/verification', sessionGuard, requireRole('pro'),
  rateLimit({ max: 10, windowMs: 60_000, key: 'verify-badge' }), async (c) => {
    const result = await autoApproveProBadge(c.env.DB, c.get('userId'))
    if ('error' in result) return c.json({ error: result.error, missing: result.missing }, 400)
    if (!result.already) {
      await createNotification(c.env, c.get('userId'), 'verification_approved', { tier: 1 })
      const user = await getUserById(c.env.DB, c.get('userId'))
      if (user?.email) {
        await sendEmail(c.env, {
          to: user.email,
          subject: 'Your WorkinPros Profile Verified badge is live',
          text: 'Your Profile Verified badge is live. It confirms that your name, business name, and phone are complete on WorkinPros. It is not a license, insurance, identity, background, or workmanship check.',
        }).catch(() => { /* best-effort */ })
      }
    }
    const verification = await getVerification(c.env.DB, c.get('userId'))
    return c.json({
      ok: true,
      already: !!result.already,
      verification: verification
        ? { ...verification, other_keys: jsonArr(verification.other_keys) }
        : null,
    })
  })

// GET /api/geo/suggest?q=… — US address autocomplete suggestions (public; used by the shared
// address-autocomplete widget on every address field). Cache-friendly.
prosRouter.get('/geo/suggest', rateLimit({ max: 60, windowMs: 60_000, key: 'geo-suggest' }), async (c) => {
  const q = (c.req.query('q') || '').trim()
  if (q.length < 3) return c.json({ suggestions: [] })
  // Optional bias point (the signed-in user's saved location / service area):
  // nearby verified matches rank first; the search itself stays nationwide.
  const blat = Number(c.req.query('lat'))
  const blng = Number(c.req.query('lng'))
  const bias = Number.isFinite(blat) && Number.isFinite(blng) && Math.abs(blat) <= 90 && Math.abs(blng) <= 180
    ? { lat: blat, lng: blng } : undefined
  const suggestions = await suggestAddresses(c.env, q, bias)
  c.header('Cache-Control', 'public, max-age=3600')
  return c.json({ suggestions })
})

// GET /api/geo/zip?zip=02903 — resolve a US ZIP (or place) to coordinates so the
// Find a Pro radius filter can measure distance to each pro. Cache-friendly.
prosRouter.get('/geo/zip', rateLimit({ max: 60, windowMs: 60_000, key: 'geo-zip' }), async (c) => {
  const zip = (c.req.query('zip') || '').trim()
  if (!zip) return c.json({ error: 'Enter a valid ZIP code for your service area.' }, 400)
  if (/^\d{5}$/.test(zip)) {
    const place = await lookupZipPlace(c.env, zip)
    if (!place) return c.json({ error: 'Location not found' }, 404)
    c.header('Cache-Control', 'public, max-age=86400')
    return c.json({ lat: place.lat, lng: place.lng, city: place.city, region: place.region })
  }
  const point = await geocode(c.env, zip)
  if (!point) return c.json({ error: 'Location not found' }, 404)
  c.header('Cache-Control', 'public, max-age=86400')
  return c.json({ lat: point.lat, lng: point.lng })
})

// GET /api/geo/reverse?lat=&lng= — precise browser/device coordinates → ZIP/city/state.
prosRouter.get('/geo/reverse', rateLimit({ max: 60, windowMs: 60_000, key: 'geo-reverse' }), async (c) => {
  const lat = Number(c.req.query('lat'))
  const lng = Number(c.req.query('lng'))
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return c.json({ error: 'Enter valid latitude and longitude.' }, 400)
  }
  const address = await reverseGeocode(c.env, lat, lng)
  if (!address?.zip) return c.json({ error: 'Location not found' }, 404)
  c.header('Cache-Control', 'private, max-age=300')
  return c.json(address)
})

// GET /api/geo/locate — the visitor's approximate city/state from Cloudflare's edge
// geolocation (IP-based, no permission prompt). Used for "Pros for every project in …".
prosRouter.get('/geo/locate', (c) => {
  const cf = (c.req.raw as any).cf ?? {}
  const city = typeof cf.city === 'string' ? cf.city : null
  const region = typeof cf.region === 'string' ? cf.region : null
  const zip = typeof cf.postalCode === 'string' ? cf.postalCode : null
  c.header('Cache-Control', 'private, max-age=3600')
  return c.json({ city, region, zip })
})

// GET /api/me/pro-profile — the pro's own editable profile (+ photos; self-heals a missing row).
prosRouter.get('/me/pro-profile', sessionGuard, requireRole('pro'), async (c) => {
  await ensureProProfile(c.env.DB, c.get('userId'))
  const prof = await getProProfile(c.env.DB, c.get('userId'))
  // p388: pro_badge rides this payload. prof already carries the
  // published-review stars/count; the one missing number, jobs
  // done, is counted beside the photos query, never serially.
  const [photos, jobsCompleted] = await Promise.all([
    listProfilePhotos(c.env.DB, c.get('userId')),
    countCompletedJobsForPro(c.env.DB, c.get('userId')),
  ])
  const categories = prof
    ? await healProCategories(c.env.DB, c.get('userId'), jsonArr(prof.categories))
    : []
  const directory_listed = prof
    ? await directoryListedForPro(c.env, c.get('userId'), categories)
    : false
  return c.json({
    profile: prof
      ? { ...prof, categories, certifications: jsonArr(prof.certifications), directory_listed }
      : null,
    photos,
    pro_badge: prof ? proBadgeFor(jobsCompleted, prof.avg_rating, prof.rating_count) : null,
  })
})

// PATCH /api/me/pro-profile — edit business profile.
prosRouter.patch('/me/pro-profile', sessionGuard, requireRole('pro'), async (c) => {
  await ensureProProfile(c.env.DB, c.get('userId'))
  const b = await c.req.json().catch(() => ({})) as any
  // Never silently strip categories — that made saves look successful while unchecking trades.
  // Canonicalize so legacy "🏠 Roofing" / "Tree removal" match the registry and show in the bio.
  if (Array.isArray(b.categories)) {
    const names = await approvedServiceNames(c.env.DB)
    b.categories = canonicalizeCategories(b.categories, names, MAX_PRO_SERVICES + 1)
    if (b.categories.length > MAX_PRO_SERVICES) {
      return c.json({ error: MAX_PRO_SERVICES_MESSAGE }, 400)
    }
  }
  if (b.certifications !== undefined) b.certifications = sanitizeCertifications(b.certifications)
  if (b.years_in_business !== undefined) {
    if (b.years_in_business === null || b.years_in_business === '') {
      b.years_in_business = null
    } else {
      const n = Math.round(Number(b.years_in_business))
      if (!Number.isFinite(n) || n < 0 || n > 100) {
        return c.json({ error: 'Years in business must be between 0 and 100.' }, 400)
      }
      b.years_in_business = n
    }
  }
  if (b.service_radius_mi !== undefined && b.service_radius_mi !== null) {
    const n = Number(b.service_radius_mi)
    if (!Number.isFinite(n) || n < 1 || n > 500) return c.json({ error: 'Service radius must be between 1 and 500 miles.' }, 400)
    b.service_radius_mi = n
  }
  if (b.service_area_zip !== undefined && b.service_area_zip !== null && String(b.service_area_zip).trim() !== '') {
    const z = String(b.service_area_zip).trim()
    if (!/^\d{5}(-\d{4})?$/.test(z)) return c.json({ error: 'Enter a valid 5-digit ZIP code.' }, 400)
    b.service_area_zip = z.slice(0, 5)
  }
  for (const [k, max] of [['business_name', 120], ['bio', 3000], ['headline', 200]] as const) {
    if (typeof b[k] === 'string') b[k] = b[k].slice(0, max)
  }
  const touchesContact = typeof b.contact === 'string'
    || b.public_phone !== undefined || b.public_email !== undefined || b.website !== undefined
  const existingContact = touchesContact
    ? (await getProProfile(c.env.DB, c.get('userId')))?.contact
    : undefined
  const contactJson = serializeContact(b, existingContact)
  if (contactJson !== undefined) b.contact = contactJson
  const brandKeys = [
    b.logo_key ? String(b.logo_key) : '',
    b.banner_key ? String(b.banner_key) : '',
  ].filter(Boolean)
  if (brandKeys.length) {
    const mediaErr = await assertOwnedMediaKeys(
      c.env.DB, c.get('userId'), brandKeys, ['profile', 'portfolio'],
    )
    if (mediaErr) return c.json({ error: mediaErr }, 400)
  }
  await updateProProfile(c.env.DB, c.get('userId'), b)
  // Profile trades are always included in lead matching — merge with any extra prefs.
  if (Array.isArray(b.categories)) {
    const existing = await getLeadPreferences(c.env.DB, c.get('userId'))
    const names = await approvedServiceNames(c.env.DB)
    const profileCats = canonicalizeCategories(b.categories, names, MAX_PRO_SERVICES)
    const prefCats = existing ? parseCategoryList(existing.categories) : []
    await saveLeadPreferences(c.env.DB, c.get('userId'), {
      categories: canonicalizeCategories(
        mergeCategoryLists(profileCats, prefCats),
        names,
        MAX_PRO_SERVICES,
      ),
      max_distance_mi: existing?.max_distance_mi ?? null,
      min_budget_cents: existing?.min_budget_cents ?? null,
      min_rating: existing?.min_rating ?? null,
    })
  }
  // Keep the account avatar in sync with the pro logo so the top-bar icon updates.
  if (b.logo_key !== undefined) {
    await updateUserProfile(c.env.DB, c.get('userId'), {
      avatar_key: b.logo_key ? String(b.logo_key) : null,
    })
  }
  // Geocode the service-area ZIP → the pro's match center (drives lead matching)
  // and places them on the Find-a-Pro map.
  if (b && b.service_area_zip) {
    const pt = await geocode(c.env, `${String(b.service_area_zip)}, USA`)
    await updateUserProfile(c.env.DB, c.get('userId'), { lat: pt?.lat ?? null, lng: pt?.lng ?? null })
  }
  const prof = await getProProfile(c.env.DB, c.get('userId'))
  return c.json({
    profile: prof
      ? { ...prof, categories: jsonArr(prof.categories), certifications: jsonArr(prof.certifications) }
      : null,
  })
})

// PUT /api/me/pro-profile/visibility — live/hidden toggle.
prosRouter.put('/me/pro-profile/visibility', sessionGuard, requireRole('pro'), async (c) => {
  const { visibility } = await c.req.json().catch(() => ({})) as any
  if (visibility !== 'live' && visibility !== 'hidden') return c.json({ error: 'Invalid visibility' }, 400)
  await updateProProfile(c.env.DB, c.get('userId'), { visibility })
  const directory_listed = await directoryListedForPro(c.env, c.get('userId'))
  return c.json({ ok: true, visibility, directory_listed })
})

// POST /api/me/pro-profile/photos — add a past-work photo or video (key from /files upload).
prosRouter.post('/me/pro-profile/photos', sessionGuard, requireRole('pro'), async (c) => {
  const { key, caption } = await c.req.json().catch(() => ({})) as any
  if (!key) return c.json({ error: 'key required' }, 400)
  const media = await getMediaByKey(c.env.DB, String(key))
  if (!media || media.owner_id !== c.get('userId')) {
    return c.json({ error: 'Invalid media upload' }, 400)
  }
  const mime = media.mime || ''
  const okType = mime.startsWith('image/') || mime.startsWith('video/')
  if (!okType) return c.json({ error: 'Portfolio items must be a photo or video' }, 415)
  await addProfilePhoto(c.env.DB, c.get('userId'), String(key), caption ? String(caption) : undefined)
  return c.json({ ok: true, mime })
})

// DELETE /api/me/pro-profile/photos/:id — remove a portfolio photo (own photos only).
prosRouter.delete('/me/pro-profile/photos/:id', sessionGuard, requireRole('pro'), async (c) => {
  const key = await deleteProfilePhoto(c.env.DB, c.req.param('id'), c.get('userId'))
  if (!key) return c.json({ error: 'Photo not found' }, 404)
  // #196: the file goes only if nothing else still uses it.
  await releaseMediaKeys(c.env, [key])
  return c.json({ ok: true })
})

// GET /api/pros/:id — public profile + reviews + gallery. (Defined last so it doesn't shadow the
// /me and /directory routes above.)
prosRouter.get('/pros/:id', async (c) => {
  const user = await getUserById(c.env.DB, c.req.param('id'))
  // Banned/suspended/deactivated pros disappear from the public site entirely.
  if (!user || user.role !== 'pro' || user.status !== 'active') return c.json({ error: 'Not found' }, 404)
  const prof = await getProProfile(c.env.DB, user.id)
  if (!prof) return c.json({ error: 'Not found' }, 404)
  // Heal legacy icon-prefixed / alias trades so the public bio matches the registry.
  const cats = await healProCategories(c.env.DB, user.id, jsonArr(prof.categories))
  const sub = await getSubscription(c.env.DB, user.id)
  const listed = isProDirectoryListed({
    visibility: prof.visibility,
    categories: cats,
    businessName: prof.business_name,
    fullName: user.full_name,
    serviceAreaZip: prof.service_area_zip,
    accountStatus: user.status,
    email: user.email,
    stripeLive: isLive(c.env),
    subscriptionStatus: sub?.status,
    subscriptionPeriodEnd: sub?.current_period_end,
    bio: prof.bio,
  })
  const viewerId = await optionalUserId(c)
  // Homeowners (and realtors) who received a quote can open that pro even if Find a Pro hides them.
  if (!listed && viewerId !== user.id) {
    if (!viewerId || !(await usersHaveJobRelationship(c.env.DB, viewerId, user.id))) {
      return c.json({ error: 'Not found' }, 404)
    }
  }
  const reviewsLimit = Math.min(500, Math.max(1, Math.floor(Number(c.req.query('reviews_limit'))) || 100))
  const reviewsOffset = Math.max(0, Math.floor(Number(c.req.query('reviews_offset'))) || 0)
  const [photos, reviews, jobsCompleted, responseStats, categoryRatings, reviewsTotal] = await Promise.all([
    listProfilePhotos(c.env.DB, user.id),
    listPublishedReviewsForPro(c.env.DB, user.id, { limit: reviewsLimit, offset: reviewsOffset }),
    countCompletedJobsForPro(c.env.DB, user.id),
    getProResponseStats(c.env.DB, user.id),
    getProCategoryRatings(c.env.DB, user.id),
    countPublishedReviewsForPro(c.env.DB, user.id),
  ])

  // Opted-in contact is for the owner and for homeowners/realtors
  // hiring — not competing pros, admins, or representatives.
  let contactUnlocked = viewerId === user.id
  if (viewerId && !contactUnlocked) {
    const viewer = await getUserById(c.env.DB, viewerId)
    contactUnlocked = viewer?.role === 'homeowner' || viewer?.role === 'realtor'
  }
  // Only profile-opted-in contact — never private account email/phone.
  // A locked contact leaves as empty fields, never dots: clients show
  // a clean sign-in card (guests) or nothing, with no fake rows and
  // nothing about which fields exist.
  const real = parseContact(prof.contact)
  const hasContact = !!(real.phone || real.email || real.website)
  const contact = contactUnlocked ? real : { phone: '', email: '', website: '' }

  // p235: this successful public-profile load counts for Business Insights
  // (server-side, owner-excluded, one per viewer per day, bots skipped).
  await recordProfileView(c.env.DB, user.id, {
    viewerId,
    ip: c.req.header('CF-Connecting-IP') ?? null,
    userAgent: c.req.header('User-Agent') ?? null,
    fingerprintKey: c.env.SESSION_HMAC_KEY,
  })

  return c.json({
    pro: {
      id: user.id, business_name: prof.business_name || user.full_name,
      categories: cats, service_area_zip: prof.service_area_zip,
      bio: prof.bio, license_no: prof.license_no, years_in_business: prof.years_in_business,
      avg_rating: prof.avg_rating, rating_count: prof.rating_count,
      logo_key: prof.logo_key, banner_key: prof.banner_key,
      ...liveProVerifiedStatus({ verified_status: prof.verified_status, verified_tier: prof.verified_tier, full_name: user.full_name, business_name: prof.business_name, phone: user.phone }),
      certifications: jsonArr(prof.certifications),
      jobs_completed: jobsCompleted,
      response_rate: responseStats ? Math.round(responseStats.rate * 100) : null,
      response_minutes: responseStats ? responseStats.median_minutes : null,
      response_sample: responseStats ? responseStats.sample : 0,
      contact,
      contact_locked: hasContact && !contactUnlocked,
      has_contact: hasContact,
    },
    photos: photos.map((p: any) => ({ id: p.id, key: p.key, caption: p.caption, mime: p.mime || null })),
    // p388: from jobsCompleted + profile stars already loaded above.
    pro_badge: proBadgeFor(jobsCompleted, prof.avg_rating, prof.rating_count),
    category_ratings: categoryRatings,
    reviews_total: reviewsTotal,
    reviews: reviews.map((r) => ({
      rating: r.rating,
      comment: r.comment,
      published_at: r.published_at,
      // First name + last initial: enough to read as a real person without publishing full names.
      reviewer_name: shortName(r.author_name),
      job_title: r.job_title || null,
      categories: {
        quality: r.rating_quality ?? null,
        communication: r.rating_communication ?? null,
        timeliness: r.rating_timeliness ?? null,
        value: r.rating_value ?? null,
      },
    })),
  })
})
