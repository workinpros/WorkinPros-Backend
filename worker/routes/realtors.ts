// Module 12 — Realtor marketing profile, lead capture & directory.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { rateLimit } from '../middleware/rateLimit'
import { requireActiveSubscription } from '../middleware/requireSubscription'
import { createNotification } from '../services/notify'
import { isQaFixtureListing } from '../services/qaFixtures'
import { scanDirectoryPage, scanDirectoryPool } from '../services/directoryScan'
import { directoryCacheGet, directoryCacheKey, directoryCacheSet } from '../services/directoryCache'
import { resolveArea, validAreas } from '../services/areas'
import { listedRealtorProfile, realtorSetupComplete } from '../services/listedGates'
import { isLive, isProductionEnv } from '../services/stripe'
import { isStubBlockedSubscription } from '../services/billingState'
import { isBoundedJson } from '../services/boundedJson'
import { distanceMiles, geocode } from '../services/geocode'
import { fillMissingAreaGeo, missingGeoAreas, parseAreasGeo } from '../services/realtorAreasGeo'
import { releaseMediaKeys } from '../services/orphanMedia'
import {
  LISTING_BLURB_MAX, LISTING_PRICE_LABEL_MAX, LISTING_STATUSES,
  LISTING_SUBTITLE_MAX, LISTING_TITLE_MAX, parseListingMetric,
} from '../services/realtorForms'
import { recordProfileView } from '../db/insights'
import { isBlockedEitherDirection } from '../services/blocks'
import { hashToken, readSessionToken } from '../auth/session'
import { optionalSessionUserId } from '../auth/optionalSession'
import {
  getSubscription,
  getRealtorProfile, ensureRealtorProfile, updateRealtorProfile, createRealtorLead, findOrCreateConversation,
  listRealtorLeads, listDirectoryRealtors, getUserById,
  listPreferredContractors, addPreferredContractor, removePreferredContractor,
  getSessionByTokenHash, nowIso, assertOwnedMediaKeys, getMediaByKey,
  addRealtorPhoto, deleteRealtorPhoto,
  listRealtorListings, getRealtorListing, createRealtorListing, updateRealtorListing, deleteRealtorListing,
  listRealtorListingPhotos, addRealtorListingPhoto, reorderRealtorListingPhotos, deleteRealtorListingPhoto,
  REALTOR_LISTING_PHOTO_LIMIT,
  saveRealtor, unsaveRealtor, listSavedRealtorIds, listSavedRealtors,
  getRealtorAvailability, setRealtorAvailability, countClosedDealsForRealtor,
  createRealtorConsultRequest, listRealtorConsultRequests, getRealtorConsultRequest,
  updateRealtorConsultStatus, listRealtorDeadlinesForCalendar,
  listHomeownerConsultRequests, findOpenConsultForPair, findAcceptedConsultAtTime,
  cancelRealtorConsultRequest,
} from '../db/queries'

export const realtorsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

function jsonArr(s: any): unknown[] { try { return JSON.parse(s) } catch { return [] } }
// "Profile verified" for realtors (Gabriel, Dec 7): the badge means the
// account setup is complete — brokerage + at least one real service area —
// the same completeness bar that already decides whether a realtor is
// publicly listed. It is NOT a license or credential check; the
// license-review system was removed Nov 24 and does not come back here.
// The payload field is named `profile_verified`, never a bare `verified`:
// the pre-p231 website frontend reads a bare `verified` boolean on realtor
// payloads to light its removed license-worded badge ("Verified realtor"),
// so a bare `verified` key must never ship on these payloads (p231).

function shapeRealtor(p: any) {
  const { specialties: _retiredSpecialties, ...rest } = p ?? {}
  return {
    ...rest, areas_served: jsonArr(p.areas_served),
    languages: jsonArr(p.languages),
    profile_verified: realtorSetupComplete(p),
  }
}

// p245 (Gabriel, Dec 11): the deals-closed total is the career number the
// realtor typed in Edit profile (self-reported, like years of experience)
// plus Buy & Sell deals marked Closed in the app. A missing/garbled stored
// value counts as 0, never NaN.
function dealsClosedTotal(prof: any, inAppClosed: number): number {
  const before = Number(prof?.deals_closed_before)
  return (Number.isFinite(before) && before > 0 ? Math.floor(before) : 0) + inAppClosed
}

// p370: a realtor has no public ZIP — service areas are "City, ST", and
// areas_geo is the server-geocoded center of each one, written only when
// areas are saved. That city center is the only public point; the stored
// account point (street address) never ships. Points come back in served
// order, for cities still served, with real coordinates only.
function publicAreaPoints(areas: string[], raw: unknown): { name: string; lat: number; lng: number }[] {
  const list = Array.isArray(raw) ? raw : []
  const out: { name: string; lat: number; lng: number }[] = []
  for (const area of areas) {
    const hit = list.find(
      (g: any) => g && String(g.name ?? '').toLowerCase() === area.toLowerCase(),
    ) as any
    if (!hit || typeof hit.lat !== 'number' || typeof hit.lng !== 'number'
      || !Number.isFinite(hit.lat) || !Number.isFinite(hit.lng)
      || Math.abs(hit.lat) > 90 || Math.abs(hit.lng) > 180) continue
    out.push({ name: area, lat: hit.lat, lng: hit.lng })
  }
  return out
}

// GET /api/directory/realtors — public Find a Pro (realtors).
realtorsRouter.get('/directory/realtors', rateLimit({ max: 600, windowMs: 60_000, key: 'directory-realtors', backgroundWrite: true }), async (c) => {
  // #105: anonymous-only response cache (services/directoryCache) —
  // same rule as the Pro directory: any session token skips the cache.
  const cacheKey = readSessionToken(c) ? null : directoryCacheKey('realtors', c.req.url)
  if (cacheKey) {
    const hit = directoryCacheGet(c.env.DB, cacheKey)
    if (hit) {
      c.header('X-Directory-Cache', 'hit')
      return c.json(hit as any)
    }
  }
  const pageLimit = Math.min(100, Math.max(1, Math.floor(Number(c.req.query('limit'))) || 100))
  const pageOffset = Math.max(0, Math.floor(Number(c.req.query('offset'))) || 0)
  const centerLat = Number(c.req.query('lat')); const centerLng = Number(c.req.query('lng'))
  // #104: a center must be a real point on Earth (see pros directory).
  const hasCenter = c.req.query('lat') !== undefined && c.req.query('lng') !== undefined
    && Number.isFinite(centerLat) && Number.isFinite(centerLng)
    && Math.abs(centerLat) <= 90 && Math.abs(centerLng) <= 180
  const radiusMi = Number(c.req.query('radius_mi'))
  // #202: chunked scan (services/directoryScan) — the QA-fixture
  // filter and the valid-areas shaping are the listing rule, applied
  // while scanning, so a plain page fills with real Realtors and a
  // center search considers up to 20,000 raw rows instead of 2,000.
  const selectDirectoryRealtor = (r: any) => {
    // #247: a stub membership never lists in a live environment — the
    // billing summary's rail rule.
    if (isStubBlockedSubscription(
      { source: r.sub_source, stripe_subscription_id: r.sub_stripe_id, external_id: r.sub_external_id },
      isLive(c.env) || isProductionEnv(c.env),
    )) return null
    if (isQaFixtureListing(`${r.full_name || ''} ${r.brokerage || ''}`, r.headline, r.account_email)) return null
    // Only real "City, ST" areas count (Gabriel, Nov 24): a realtor whose
    // stored areas are all junk is not complete and drops out; invalid areas
    // are stripped, and each valid area carries its geocoded point so the
    // app can match homeowners searching that city.
    const areas = validAreas(jsonArr(r.areas_served))
    if (!areas.length) return null
    const geoAll = publicAreaPoints(areas, jsonArr(r.areas_geo))
    return {
      id: r.user_id, name: r.full_name, brokerage: r.brokerage,
      areas_served: areas,
      areas_geo: geoAll,
      profile_verified: realtorSetupComplete(r),
      years_experience: r.years_experience, photo_key: r.photo_key,
      // First served city: the website measures distance from lat/lng
      // alone, the app from every areas_geo point. Null when no served
      // city has a stored center — never the home point.
      lat: geoAll[0]?.lat ?? null, lng: geoAll[0]?.lng ?? null,
    }
  }
  const fetchDirectoryChunk = (offset: number, limit: number) =>
    listDirectoryRealtors(c.env.DB, { limit, offset })
  if (!hasCenter) {
    const scan = await scanDirectoryPage(fetchDirectoryChunk, selectDirectoryRealtor, pageOffset, pageLimit)
    const payload = { realtors: scan.rows, total: null, next_offset: scan.nextOffset }
    if (cacheKey) {
      directoryCacheSet(c.env.DB, cacheKey, payload)
      c.header('X-Directory-Cache', 'miss')
    }
    return c.json(payload)
  }
  const shaped = await scanDirectoryPool(fetchDirectoryChunk, selectDirectoryRealtor)
  // #104: the radius gate compares the RAW nearest distance (25.04 mi
  // used to round to 25.0 and count as inside 25); the payload keeps
  // the rounded display value.
  const withRaw = (shaped as any[]).map((r) => ({
    r,
    raw: r.areas_geo?.length
      ? Math.min(...r.areas_geo.map((g: any) => distanceMiles({ lat: centerLat, lng: centerLng }, g)))
      : null,
  })).filter((w) => !(radiusMi > 0) || (w.raw !== null && w.raw <= radiusMi))
  withRaw.sort((a, b) => (a.raw ?? 1e9) - (b.raw ?? 1e9))
  const withDistance = withRaw.map((w) => ({
    ...w.r,
    distance_mi: w.raw === null ? null : Math.round(w.raw * 10) / 10,
  }))
  const payload = {
    realtors: withDistance.slice(pageOffset, pageOffset + pageLimit),
    total: withDistance.length,
    next_offset: pageOffset + pageLimit < withDistance.length ? pageOffset + pageLimit : null,
  }
  if (cacheKey) {
    directoryCacheSet(c.env.DB, cacheKey, payload)
    c.header('X-Directory-Cache', 'miss')
  }
  return c.json(payload)
})

// GET /api/me/realtor-profile — own editable profile (self-heals a missing profile row).
realtorsRouter.get('/me/realtor-profile', sessionGuard, requireRole('realtor'), async (c) => {
  await ensureRealtorProfile(c.env.DB, c.get('userId'))
  const prof = await getRealtorProfile(c.env.DB, c.get('userId'))
  // p243/p245: typed career number + live in-app count — never
  // client/address/amount. deals_closed_before rides the own profile so
  // Edit profile can show what they typed.
  const dealsClosed = dealsClosedTotal(prof, await countClosedDealsForRealtor(c.env.DB, c.get('userId')))
  return c.json({ profile: prof ? { ...shapeRealtor(prof), deals_closed: dealsClosed } : null })
})

// PATCH /api/me/realtor-profile — edit profile.
realtorsRouter.patch('/me/realtor-profile', sessionGuard, requireRole('realtor'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  await ensureRealtorProfile(c.env.DB, c.get('userId'))
  // p406: photo safety, the same check the Pro PATCH has always run --
  // a changed photo_key/banner_key must be the caller's own
  // profile/portfolio upload. A key byte-identical to what is already
  // stored in that same field is not re-checked, so a legacy photo
  // with no media row can never lock a realtor out of saving other
  // fields; moving an old key into the other field is a change and is
  // checked. null/'' clearing skips the check, exactly like Pro.
  const incomingKeys: { field: string; key: string }[] = []
  for (const field of ['photo_key', 'banner_key']) {
    if (b[field]) incomingKeys.push({ field, key: String(b[field]) })
  }
  if (incomingKeys.length) {
    const current = await getRealtorProfile(c.env.DB, c.get('userId'))
    const changedKeys = incomingKeys
      .filter(({ field, key }) => current?.[field] !== key)
      .map(({ key }) => key)
    if (changedKeys.length) {
      const mediaErr = await assertOwnedMediaKeys(
        c.env.DB, c.get('userId'), changedKeys, ['profile', 'portfolio'],
      )
      if (mediaErr) return c.json({ error: mediaErr }, 400)
    }
  }
  // Service areas must be real cities (Gabriel, Nov 24): canonicalize each
  // one, refuse the save when any entry is not a real "City, ST", and store
  // a geocoded point per area so directory search matches on areas served,
  // not only on the realtor's home ZIP.
  if (b.areas_served !== undefined) {
    if (!Array.isArray(b.areas_served)) return c.json({ error: 'Service areas must be a list.' }, 400)
    const canon: string[] = []
    for (const raw of b.areas_served) {
      const canonOne = resolveArea(raw)
      if (!canonOne) return c.json({ error: `"${String(raw)}" is not a real city and state. Pick a city from the suggestions.` }, 400)
      if (!canon.some((x) => x.toLowerCase() === canonOne.toLowerCase())) canon.push(canonOne)
    }
    b.areas_served = canon
    // #101: a failed lookup used to drop the area from areas_geo
    // silently — the realtor vanished from local search with no
    // error and no retry. The save still succeeds, but the failure
    // is logged, the response below names the unmapped areas
    // (areas_geo_missing), and the hourly backfill keeps retrying.
    const filled = await fillMissingAreaGeo(c.env, canon, [])
    if (filled.stillMissing.length) {
      console.warn('[realtor-profile] area geocode failed; backfill will retry', c.get('userId'), filled.stillMissing)
    }
    b.areas_geo = filled.geo
  } else {
    // p370: areas_geo is server-computed above or not at all — a client
    // must never be able to store its own "city" point for the directory.
    delete b.areas_geo
  }
  // p245: career deals closed is optional and self-reported, but it has
  // to be a whole number in a sane range (null clears it).
  if (b.deals_closed_before !== undefined && b.deals_closed_before !== null) {
    const n = Number(b.deals_closed_before)
    if (!Number.isInteger(n) || n < 0 || n > 10000) {
      return c.json({ error: 'Deals closed before WorkinPros must be a whole number between 0 and 10,000.' }, 400)
    }
    b.deals_closed_before = n
  }
  await updateRealtorProfile(c.env.DB, c.get('userId'), b)
  const prof = await getRealtorProfile(c.env.DB, c.get('userId'))
  const dealsClosed = dealsClosedTotal(prof, await countClosedDealsForRealtor(c.env.DB, c.get('userId')))
  return c.json({ profile: prof ? { ...shapeRealtor(prof), deals_closed: dealsClosed, areas_geo_missing: missingGeoAreas(validAreas(jsonArr(prof.areas_served)), parseAreasGeo(jsonArr(prof.areas_geo))) } : null })
})

// PUT /api/me/realtor-profile/visibility — live/hidden toggle.
realtorsRouter.put('/me/realtor-profile/visibility', sessionGuard, requireRole('realtor'), async (c) => {
  const { visibility } = await c.req.json().catch(() => ({})) as any
  if (visibility !== 'live' && visibility !== 'hidden') return c.json({ error: 'Invalid visibility' }, 400)
  await ensureRealtorProfile(c.env.DB, c.get('userId'))
  await updateRealtorProfile(c.env.DB, c.get('userId'), { visibility })
  return c.json({ ok: true, visibility })
})

// GET /api/me/realtor-leads — leads received + insights.
realtorsRouter.get('/me/realtor-leads', sessionGuard, requireRole('realtor'), async (c) => {
  const leads = await listRealtorLeads(c.env.DB, c.get('userId'))
  const prof = await getRealtorProfile(c.env.DB, c.get('userId'))
  return c.json({ leads, insights: { views: prof?.view_count ?? 0, lead_count: leads.length } })
})


// Preferred contractor shortlist.
realtorsRouter.get('/preferred-contractors', sessionGuard, requireRole('realtor'), async (c) => {
  const rows = await listPreferredContractors(c.env.DB, c.get('userId'))
  return c.json({
    contractors: rows.map((r: any) => ({
      pro_id: r.pro_id,
      name: r.business_name || r.full_name,
      email: null, // account email is never a contact door (Dec 16)
      note: r.note,
      categories: (() => { try { return JSON.parse(r.categories || '[]') } catch { return [] } })(),
      photo_key: r.logo_key,
    })),
  })
})

realtorsRouter.post('/preferred-contractors/:proId', sessionGuard, requireRole('realtor'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  try {
    await addPreferredContractor(c.env.DB, c.get('userId'), c.req.param('proId'), b.note ? String(b.note) : undefined)
  } catch (e: any) {
    return c.json({ error: e.message || 'Invalid pro' }, 400)
  }
  return c.json({ ok: true }, 201)
})

realtorsRouter.delete('/preferred-contractors/:proId', sessionGuard, requireRole('realtor'), async (c) => {
  await removePreferredContractor(c.env.DB, c.get('userId'), c.req.param('proId'))
  return c.json({ ok: true })
})


// ── Portfolio photos ──────────────────────────────────────────────────────────
realtorsRouter.post('/me/realtor-profile/photos', sessionGuard, requireRole('realtor'), requireActiveSubscription, async (c) => {
  const { key, caption } = await c.req.json().catch(() => ({})) as any
  if (!key) return c.json({ error: 'key required' }, 400)
  const media = await getMediaByKey(c.env.DB, String(key))
  if (!media || media.owner_id !== c.get('userId')) {
    return c.json({ error: 'Invalid media upload' }, 400)
  }
  const mime = media.mime || ''
  if (!mime.startsWith('image/') && !mime.startsWith('video/')) {
    return c.json({ error: 'Portfolio items must be a photo or video' }, 415)
  }
  const id = await addRealtorPhoto(c.env.DB, c.get('userId'), String(key), caption ? String(caption) : undefined)
  return c.json({ ok: true, id, mime })
})

realtorsRouter.delete('/me/realtor-profile/photos/:id', sessionGuard, requireRole('realtor'), requireActiveSubscription, async (c) => {
  const key = await deleteRealtorPhoto(c.env.DB, c.req.param('id'), c.get('userId'))
  if (!key) return c.json({ error: 'Photo not found' }, 404)
  // #196: a portfolio photo that is also a listing cover/photo stays.
  await releaseMediaKeys(c.env, [key])
  return c.json({ ok: true })
})

// ── Property listings (manual showcase) ───────────────────────────────────────
function shapeListing(row: any, photos: any[] = []) {
  return {
    id: row.id,
    title: row.title,
    subtitle: row.subtitle,
    price_label: row.price_label,
    beds: row.beds,
    baths: row.baths,
    sqft: row.sqft,
    status: row.status,
    blurb: row.blurb,
    cover_key: row.cover_key,
    sort: row.sort,
    created_at: row.created_at,
    updated_at: row.updated_at,
    photos: photos.map((p: any) => ({
      id: p.id, key: p.key, caption: p.caption, mime: p.mime, sort: p.sort,
    })),
  }
}

realtorsRouter.get('/me/realtor-listings', sessionGuard, requireRole('realtor'), async (c) => {
  const rows = await listRealtorListings(c.env.DB, c.get('userId'), { includeHidden: true })
  const listings = await Promise.all(rows.map(async (r: any) => {
    const photos = await listRealtorListingPhotos(c.env.DB, r.id)
    return shapeListing(r, photos)
  }))
  return c.json({ listings })
})

realtorsRouter.post('/me/realtor-listings', sessionGuard, requireRole('realtor'), requireActiveSubscription, async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const title = String(b.title ?? '').trim()
  if (!title) return c.json({ error: 'Title is required' }, 400)
  // #203: bounded text, sane numbers, known status — clean 400s, and a
  // bad status no longer reaches the table CHECK as a 500.
  if (title.length > LISTING_TITLE_MAX) return c.json({ error: 'Title is too long' }, 400)
  const subtitle = b.subtitle != null ? String(b.subtitle).trim() : null
  if (subtitle && subtitle.length > LISTING_SUBTITLE_MAX) return c.json({ error: 'Subtitle is too long' }, 400)
  const priceLabel = b.price_label != null ? String(b.price_label).trim() : null
  if (priceLabel && priceLabel.length > LISTING_PRICE_LABEL_MAX) return c.json({ error: 'Price label is too long' }, 400)
  const blurb = b.blurb != null ? String(b.blurb).trim() : null
  if (blurb && blurb.length > LISTING_BLURB_MAX) return c.json({ error: 'Description is too long' }, 400)
  const beds = parseListingMetric(b.beds, 'beds')
  if (!beds.ok) return c.json({ error: beds.error }, 400)
  const baths = parseListingMetric(b.baths, 'baths')
  if (!baths.ok) return c.json({ error: baths.error }, 400)
  const sqft = parseListingMetric(b.sqft, 'sqft')
  if (!sqft.ok) return c.json({ error: sqft.error }, 400)
  const status = b.status ? String(b.status) : 'active'
  if (!LISTING_STATUSES.includes(status)) return c.json({ error: 'Invalid status' }, 400)
  if (b.sort != null && !Number.isFinite(Number(b.sort))) return c.json({ error: 'Invalid sort' }, 400)
  if (b.cover_key) {
    const mediaErr = await assertOwnedMediaKeys(c.env.DB, c.get('userId'), [String(b.cover_key)], ['portfolio', 'profile'])
    if (mediaErr) return c.json({ error: mediaErr }, 400)
  }
  const id = await createRealtorListing(c.env.DB, c.get('userId'), {
    title,
    subtitle,
    price_label: priceLabel,
    beds: beds.value,
    baths: baths.value,
    sqft: sqft.value,
    status,
    blurb,
    cover_key: b.cover_key ? String(b.cover_key) : null,
    sort: b.sort != null ? Number(b.sort) : 0,
  })
  const row = await getRealtorListing(c.env.DB, id)
  return c.json({ listing: shapeListing(row) }, 201)
})

realtorsRouter.patch('/me/realtor-listings/:id', sessionGuard, requireRole('realtor'), requireActiveSubscription, async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const fields: Record<string, unknown> = {}
  // #203: the same validation as create — a title cannot be blanked,
  // text is bounded, numbers are sane, the status is a known one.
  if (b.title !== undefined) {
    const t = b.title == null ? '' : String(b.title).trim()
    if (!t) return c.json({ error: 'Title is required' }, 400)
    if (t.length > LISTING_TITLE_MAX) return c.json({ error: 'Title is too long' }, 400)
    fields.title = t
  }
  const textCaps: Record<string, number> = {
    subtitle: LISTING_SUBTITLE_MAX, price_label: LISTING_PRICE_LABEL_MAX, blurb: LISTING_BLURB_MAX,
  }
  for (const k of ['subtitle', 'price_label', 'blurb', 'cover_key']) {
    if (b[k] !== undefined) {
      const v = b[k] == null ? null : String(b[k])
      if (v && textCaps[k] && v.length > textCaps[k]) {
        return c.json({ error: `${k === 'blurb' ? 'Description' : k === 'price_label' ? 'Price label' : 'Subtitle'} is too long` }, 400)
      }
      fields[k] = v
    }
  }
  if (b.status !== undefined) {
    if (b.status != null && !LISTING_STATUSES.includes(String(b.status))) {
      return c.json({ error: 'Invalid status' }, 400)
    }
    fields.status = b.status == null ? null : String(b.status)
  }
  for (const k of ['beds', 'baths', 'sqft'] as const) {
    if (b[k] !== undefined) {
      const m = parseListingMetric(b[k], k)
      if (!m.ok) return c.json({ error: m.error }, 400)
      fields[k] = m.value
    }
  }
  if (b.sort !== undefined) {
    if (b.sort === '' || b.sort == null) fields.sort = null
    else if (!Number.isFinite(Number(b.sort))) return c.json({ error: 'Invalid sort' }, 400)
    else fields.sort = Number(b.sort)
  }
  if (fields.cover_key) {
    const mediaErr = await assertOwnedMediaKeys(
      c.env.DB, c.get('userId'), [String(fields.cover_key)], ['portfolio', 'profile'],
    )
    if (mediaErr) return c.json({ error: mediaErr }, 400)
  }
  const ok = await updateRealtorListing(c.env.DB, c.req.param('id'), c.get('userId'), fields)
  if (!ok) return c.json({ error: 'Listing not found' }, 404)
  const row = await getRealtorListing(c.env.DB, c.req.param('id'))
  const photos = await listRealtorListingPhotos(c.env.DB, c.req.param('id'))
  return c.json({ listing: shapeListing(row, photos) })
})

realtorsRouter.delete('/me/realtor-listings/:id', sessionGuard, requireRole('realtor'), requireActiveSubscription, async (c) => {
  // #195: collect the listing's files BEFORE its rows go (photos cascade
  // with the listing), then release them: files nothing else uses are
  // deleted, files shared with another listing or the profile stay (#196).
  const listing = await getRealtorListing(c.env.DB, c.req.param('id'))
  const ownListing = listing && listing.realtor_id === c.get('userId') ? listing : null
  const photos = ownListing ? await listRealtorListingPhotos(c.env.DB, ownListing.id) : []
  const ok = await deleteRealtorListing(c.env.DB, c.req.param('id'), c.get('userId'))
  if (!ok) return c.json({ error: 'Listing not found' }, 404)
  await releaseMediaKeys(c.env, [ownListing?.cover_key, ...photos.map((p: any) => String(p.key))])
  return c.json({ ok: true })
})

realtorsRouter.post('/me/realtor-listings/:id/photos', sessionGuard, requireRole('realtor'), requireActiveSubscription, async (c) => {
  const listing = await getRealtorListing(c.env.DB, c.req.param('id'))
  if (!listing || listing.realtor_id !== c.get('userId')) return c.json({ error: 'Listing not found' }, 404)
  const { key, caption } = await c.req.json().catch(() => ({})) as any
  if (!key) return c.json({ error: 'key required' }, 400)
  const media = await getMediaByKey(c.env.DB, String(key))
  if (!media || media.owner_id !== c.get('userId')) {
    return c.json({ error: 'Invalid media upload' }, 400)
  }
  if (!(media.mime || '').startsWith('image/')) {
    return c.json({ error: 'Listing photos must be images' }, 415)
  }
  // p455 (audit 194): kind check. Listing photos are public; only a
  // public-purpose upload may attach (the same set files.ts serves
  // publicly — the app uploads listing photos as 'portfolio'). A
  // private 'transaction'/'chat' photo attached here would 403 for
  // every public viewer and break the listing's gallery.
  if (!['profile', 'portfolio', 'logo', 'avatar', 'pro_profile'].includes(media.purpose || '')) {
    return c.json({ error: 'That photo was uploaded for a different use. Upload it again here.' }, 400)
  }
  const id = await addRealtorListingPhoto(
    c.env.DB, listing.id, String(key), caption ? String(caption) : undefined,
  )
  // Null means the listing is already at the cap (or a legacy listing
  // still over it) and no row was written. Same shape and wording
  // style as the Buy & Sell photo cap in transactions.ts.
  if (!id) {
    return c.json({ error: `A listing can have up to ${REALTOR_LISTING_PHOTO_LIMIT} photos` }, 400)
  }
  return c.json({ ok: true, id })
})

realtorsRouter.put('/me/realtor-listings/:id/photos/order', sessionGuard, requireRole('realtor'), requireActiveSubscription, async (c) => {
  const listing = await getRealtorListing(c.env.DB, c.req.param('id'))
  if (!listing || listing.realtor_id !== c.get('userId')) return c.json({ error: 'Listing not found' }, 404)
  const { photo_ids } = await c.req.json().catch(() => ({})) as any
  if (!Array.isArray(photo_ids) || photo_ids.length === 0) return c.json({ error: 'photo_ids required' }, 400)
  await reorderRealtorListingPhotos(c.env.DB, listing.id, photo_ids.map(String))
  return c.json({ ok: true })
})

realtorsRouter.delete('/me/realtor-listings/:listingId/photos/:photoId', sessionGuard, requireRole('realtor'), requireActiveSubscription, async (c) => {
  const key = await deleteRealtorListingPhoto(c.env.DB, c.req.param('photoId'), c.get('userId'))
  if (!key) return c.json({ error: 'Photo not found' }, 404)
  // #196: the same photo on another listing, or as a cover, stays.
  await releaseMediaKeys(c.env, [key])
  return c.json({ ok: true })
})

// ── Saved realtors ────────────────────────────────────────────────────────────
realtorsRouter.get('/saved-realtors', sessionGuard, requireRole('homeowner'), async (c) => {
  const rows = await listSavedRealtors(c.env.DB, c.get('userId'))
  const realtors = await Promise.all(rows.map(async (r: any) => {
    // #98: `listed` uses the exact gate that decides whether the public
    // profile opens (listedRealtorProfile). A Realtor who is not listed
    // right now (hidden, incomplete, or unpaid) keeps only the basics —
    // no brokerage, areas, or photo leaves in a saved card for them.
    // #88: the retired headline is no longer sent at all.
    const listed = (await listedRealtorProfile(c.env.DB, {
      id: r.user_id, role: 'realtor', status: r.account_status,
    }, isLive(c.env) || isProductionEnv(c.env))) != null
    if (!listed) {
      return { id: r.user_id, name: r.full_name, saved_at: r.saved_at, listed: false }
    }
    return {
      id: r.user_id,
      name: r.full_name,
      brokerage: r.brokerage,
      areas_served: jsonArr(r.areas_served),
      years_experience: r.years_experience,
      photo_key: r.photo_key,
      profile_verified: realtorSetupComplete(r),
      saved_at: r.saved_at,
      listed: true,
    }
  }))
  return c.json({ realtors })
})

realtorsRouter.get('/saved-realtors/ids', sessionGuard, requireRole('homeowner'), async (c) => {
  return c.json({ ids: await listSavedRealtorIds(c.env.DB, c.get('userId')) })
})

realtorsRouter.post('/saved-realtors', sessionGuard, requireRole('homeowner'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const realtorId = String(b.realtor_id ?? '')
  if (!realtorId) return c.json({ error: 'Choose a realtor to continue.' }, 400)
  const target = await getUserById(c.env.DB, realtorId)
  if (!target || target.role !== 'realtor') return c.json({ error: 'Realtor not found' }, 404)
  await saveRealtor(c.env.DB, c.get('userId'), realtorId)
  return c.json({ ok: true, saved: true })
})

realtorsRouter.delete('/saved-realtors/:id', sessionGuard, requireRole('homeowner'), async (c) => {
  await unsaveRealtor(c.env.DB, c.get('userId'), c.req.param('id'))
  return c.json({ ok: true, saved: false })
})

// ── Availability & consult requests ───────────────────────────────────────────
realtorsRouter.get('/realtor/availability', sessionGuard, requireRole('realtor'), async (c) => {
  const row = await getRealtorAvailability(c.env.DB, c.get('userId'))
  let slots: unknown = {}
  if (row?.slots) { try { slots = JSON.parse(row.slots) } catch { slots = {} } }
  return c.json({ availability: slots })
})

realtorsRouter.put('/realtor/availability', sessionGuard, requireRole('realtor'), requireActiveSubscription, async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const slots = b.slots ?? b ?? {}
  // #78: availability was stored as arbitrary JSON — bound it like
  // the notification-preference matrix.
  if (!isBoundedJson(slots)) {
    return c.json({ error: 'Availability is too large or malformed.' }, 400)
  }
  await setRealtorAvailability(c.env.DB, c.get('userId'), slots)
  return c.json({ ok: true })
})

/** A pending request whose time has passed reads as expired (never stored).
 * Requests (interest rows) and showing requests (listing rows) have
 * no appointment time, so they never expire. */
function consultDisplayStatus(row: any): string {
  if (row?.status === 'pending' && !row?.interest && !row?.listing_id && Date.parse(row.requested_at) < Date.now()) return 'expired'
  return String(row?.status || '')
}

realtorsRouter.get('/me/realtor-consult-requests', sessionGuard, requireRole('realtor'), async (c) => {
  const rows = await listRealtorConsultRequests(c.env.DB, c.get('userId'))
  const rank = (r: any) => {
    const st = consultDisplayStatus(r)
    if (st === 'pending') return 0
    if (st === 'accepted' && Date.parse(r.requested_at) >= Date.now()) return 1
    return 2
  }
  const requests = rows
    // p455 (audit 184): the homeowner's account email is contact info
    // for an ACCEPTED request only. Pending/declined rows ship without
    // it — the name and the in-app thread are the way to reach them.
    .map((r) => {
      const shaped = { ...r, status: consultDisplayStatus(r) }
      if (shaped.status !== 'accepted') delete shaped.homeowner_email
      return shaped
    })
    .sort((a, b) => rank(a) - rank(b) || Date.parse(a.requested_at) - Date.parse(b.requested_at))
  const deadlines = await listRealtorDeadlinesForCalendar(c.env.DB, c.get('userId'))
  return c.json({ requests, deadlines })
})

// The homeowner's own consult requests — before Phase 2 a homeowner had no
// way to see a request again after the profile sheet closed.
realtorsRouter.get('/me/consult-requests', sessionGuard, requireRole('homeowner'), async (c) => {
  const rows = await listHomeownerConsultRequests(c.env.DB, c.get('userId'))
  const requests = rows.map((r) => ({ ...r, status: consultDisplayStatus(r) }))
  return c.json({ requests })
})

realtorsRouter.patch('/me/consult-requests/:id', sessionGuard, requireRole('homeowner'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  if (String(b.status ?? '') !== 'cancelled') {
    return c.json({ error: 'status must be cancelled' }, 400)
  }
  const existing = await getRealtorConsultRequest(c.env.DB, c.req.param('id'))
  if (!existing || existing.homeowner_id !== c.get('userId')) return c.json({ error: 'Not found' }, 404)
  if (existing.status !== 'pending' && existing.status !== 'accepted') {
    return c.json({ error: 'This request is already closed' }, 409)
  }
  if (!existing.interest && !existing.listing_id && Date.parse(existing.requested_at) < Date.now()) {
    return c.json({ error: 'This consultation time has already passed' }, 409)
  }
  const updated = await cancelRealtorConsultRequest(c.env.DB, existing.id, c.get('userId'))
  if (!updated) return c.json({ error: 'This request is already closed' }, 409)
  await createNotification(c.env, existing.realtor_id, 'realtor_consult_cancelled', {
    consult_id: existing.id,
    homeowner_id: c.get('userId'),
    requested_at: existing.requested_at,
  })
  return c.json({ ok: true, status: 'cancelled' })
})

realtorsRouter.patch('/me/realtor-consult-requests/:id', sessionGuard, requireRole('realtor'), requireActiveSubscription, async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const status = String(b.status ?? '')
  if (!['accepted', 'declined'].includes(status)) {
    return c.json({ error: 'status must be accepted or declined' }, 400)
  }
  const existing = await getRealtorConsultRequest(c.env.DB, c.req.param('id'))
  if (!existing || existing.realtor_id !== c.get('userId')) return c.json({ error: 'Not found' }, 404)
  // Dec 16 block enforcement: declining stays allowed, but accepting
  // (which opens a conversation) never crosses a block.
  if (status === 'accepted'
    && await isBlockedEitherDirection(c.env.DB, c.get('userId'), existing.homeowner_id)) {
    return c.json({ error: 'You cannot contact this person.', code: 'blocked' }, 403)
  }
  // p362: retrying an accept that already landed repairs the conversation
  // (find-or-create) instead of erroring, and never notifies twice.
  if (existing.status === 'accepted' && status === 'accepted') {
    const conversationId = await findOrCreateConversation(c.env.DB, c.get('userId'), existing.homeowner_id)
    return c.json({ ok: true, status, conversation_id: conversationId })
  }
  if (existing.status !== 'pending') return c.json({ error: 'Request already resolved' }, 409)
  if (status === 'accepted' && !existing.interest && !existing.listing_id) {
    if (Date.parse(existing.requested_at) < Date.now()) {
      return c.json({ error: 'That time has already passed. Ask the homeowner to request a new time.' }, 400)
    }
    const clash = await findAcceptedConsultAtTime(c.env.DB, c.get('userId'), existing.requested_at, existing.id)
    if (clash) {
      return c.json({ error: 'You already have a consultation at that time.' }, 409)
    }
  }
  const updated = await updateRealtorConsultStatus(c.env.DB, existing.id, c.get('userId'), status)
  if (!updated) return c.json({ error: 'Request already resolved' }, 409)
  // Accepting opens a normal conversation in the Inbox (find-or-create,
  // so it is the same single thread a Message tap would open). p362: the
  // conversation lands BEFORE the notification, so a notified homeowner
  // can never tap through to a thread that does not exist yet.
  let conversationId: string | null = null
  if (status === 'accepted') {
    conversationId = await findOrCreateConversation(c.env.DB, c.get('userId'), existing.homeowner_id)
  }
  await createNotification(
    c.env,
    existing.homeowner_id,
    status === 'accepted' ? 'realtor_consult_accepted' : 'realtor_consult_declined',
    {
      consult_id: existing.id,
      realtor_id: c.get('userId'),
      requested_at: existing.requested_at,
      // Audit #8: an accept opens the conversation above; carry its id on
      // the notification so the homeowner's tap opens that exact thread
      // (the app's dest resolver reads conversation_id first). A decline
      // opens no conversation, so the key stays off that payload.
      ...(conversationId ? { conversation_id: conversationId } : {}),
    },
  )
  return c.json({ ok: true, status, conversation_id: conversationId })
})

realtorsRouter.post(
  '/realtors/:id/consult-requests',
  sessionGuard,
  requireRole('homeowner'),
  rateLimit({ max: 10, windowMs: 60_000, key: 'realtor-consult' }),
  async (c) => {
    const realtor = await getUserById(c.env.DB, c.req.param('id'))
    if (!realtor || realtor.role !== 'realtor' || realtor.status !== 'active') {
      return c.json({ error: 'Not found' }, 404)
    }
    const prof = await listedRealtorProfile(c.env.DB, realtor, isLive(c.env) || isProductionEnv(c.env))
    if (!prof) return c.json({ error: 'Not found' }, 404)
    if (await isBlockedEitherDirection(c.env.DB, c.get('userId'), realtor.id)) {
      return c.json({ error: 'You cannot contact this person.', code: 'blocked' }, 403)
    }
    const b = await c.req.json().catch(() => ({})) as any
    // Requests (the unified homeowner ask): Buy or Sell plus an optional
    // message — no appointment time, no consult hours. Legacy callers
    // that still send requested_at keep the time-based flow untouched.
    const interest = String(b.interest ?? '').trim()
    if (interest && !['buy', 'sell'].includes(interest)) {
      return c.json({ error: 'interest must be buy or sell' }, 400)
    }
    // A showing request is a Request about one of this realtor's own
    // active listings: same flow, same protections — it just carries
    // the listing so the realtor knows which home it is about.
    const listingId = String(b.listing_id ?? '').trim()
    let listing: any = null
    if (listingId) {
      listing = await getRealtorListing(c.env.DB, listingId)
      if (!listing || listing.realtor_id !== realtor.id || listing.status !== 'active') {
        return c.json({ error: 'That listing is no longer available' }, 404)
      }
    }
    const requestedAt = listing ? '' : String(b.requested_at ?? '').trim()
    if (!interest && !requestedAt && !listing) {
      return c.json({ error: 'Choose Buy a home or Sell a home' }, 400)
    }
    if (requestedAt) {
      if (Number.isNaN(Date.parse(requestedAt))) {
        return c.json({ error: 'A valid requested_at datetime is required' }, 400)
      }
      if (Date.parse(requestedAt) < Date.now() - 60_000) {
        return c.json({ error: 'Choose a future time for your consult' }, 400)
      }
    }
    const open = await findOpenConsultForPair(c.env.DB, realtor.id, c.get('userId'))
    if (open) {
      return c.json({
        error: 'You already have a request waiting with this realtor.',
        consult_id: open.id,
      }, 409)
    }
    if (requestedAt) {
      const sameTime = await findAcceptedConsultAtTime(
        c.env.DB, realtor.id, new Date(requestedAt).toISOString(),
      )
      if (sameTime && sameTime.homeowner_id === c.get('userId')) {
        return c.json({ error: 'You already have a consultation booked at that time.' }, 409)
      }
    }
    const id = await createRealtorConsultRequest(c.env.DB, {
      realtor_id: realtor.id,
      homeowner_id: c.get('userId'),
      // Requests have no appointment time; requested_at keeps its NOT
      // NULL constraint by holding the creation moment (display logic
      // keys off interest, never this value, for Requests).
      requested_at: requestedAt ? new Date(requestedAt).toISOString() : new Date().toISOString(),
      note: b.note ? String(b.note).slice(0, 1000) : (b.message ? String(b.message).slice(0, 1000) : null),
      interest: interest || null,
      listing_id: listing?.id ?? null,
    })
    // p362: the INSERT itself refuses a second open request, so a race
    // past the read above answers with the same 409, naming the winner.
    if (!id) {
      const winner = await findOpenConsultForPair(c.env.DB, realtor.id, c.get('userId'))
      return c.json({
        error: 'You already have a request waiting with this realtor.',
        consult_id: winner?.id ?? null,
      }, 409)
    }
    const homeowner = await getUserById(c.env.DB, c.get('userId'))
    await createNotification(c.env, realtor.id, 'realtor_consult_request', {
      consult_id: id,
      homeowner_id: c.get('userId'),
      homeowner_name: homeowner?.full_name || '',
      requested_at: requestedAt,
      interest: interest || null,
      listing_id: listing?.id ?? null,
      listing_title: listing?.title ?? null,
    })
    return c.json({ ok: true, id }, 201)
  },
)

// POST /api/realtors/:id/leads — public lead capture (notifies the realtor).
realtorsRouter.post('/realtors/:id/leads', rateLimit({ max: 10, windowMs: 60_000, key: 'realtor-lead' }), async (c) => {
  const realtor = await getUserById(c.env.DB, c.req.param('id'))
  if (!realtor || !(await listedRealtorProfile(c.env.DB, realtor, isLive(c.env) || isProductionEnv(c.env)))) {
    return c.json({ error: 'Not found' }, 404)
  }
  const b = await c.req.json().catch(() => ({})) as any
  const name = String(b.name ?? '').trim().slice(0, 120)
  const contact = String(b.contact ?? '').trim().slice(0, 200)
  const intent = String(b.intent ?? '')
  if (!name || !contact) return c.json({ error: 'Name and contact are required' }, 400)
  if (!['buying', 'selling', 'both', 'exploring'].includes(intent)) {
    return c.json({ error: 'Invalid intent' }, 400)
  }
  let leadUserId: string | null = null
  try {
    // #73: full-strength optional check — a banned or capped-out
    // session captures the lead anonymously, like a guest.
    const uid = await optionalSessionUserId(c.env.DB, readSessionToken(c))
    if (uid && uid !== realtor.id) leadUserId = uid
  } catch { /* anonymous capture */ }

  // A signed-in sender is known, so a block closes this door too. An
  // anonymous form post carries no account to check against.
  if (leadUserId && await isBlockedEitherDirection(c.env.DB, leadUserId, realtor.id)) {
    return c.json({ error: 'You cannot contact this person.', code: 'blocked' }, 403)
  }
  const { id, created } = await createRealtorLead(c.env.DB, {
    realtor_id: realtor.id, name, contact, intent,
    message: b.message ? String(b.message).slice(0, 2000) : undefined, user_id: leadUserId,
  })
  if (created) {
    await createNotification(c.env, realtor.id, 'realtor_lead', { lead_id: id, name, intent, user_id: leadUserId })
  }
  return c.json({ ok: true }, 201)
})

async function optionalUserId(c: any): Promise<string | null> {
  // p242: Bearer (app) as well as cookie (website), like Pros/Insights.
  // Cookie-only made every app viewer a guest: signed-in accounts on one
  // IP/UA deduped to a single view and the owner's own view counted.
  // #73: the shared helper behind readSessionToken is now the
  // full-strength check (expiry + absolute cap + account status).
  return optionalSessionUserId(c.env.DB, readSessionToken(c))
}

// GET /api/realtors/:id — public profile (counts a view). Defined after the more specific routes.
realtorsRouter.get('/realtors/:id', async (c) => {
  const realtor = await getUserById(c.env.DB, c.req.param('id'))
  if (!realtor || realtor.role !== 'realtor' || realtor.status !== 'active') return c.json({ error: 'Not found' }, 404)
  const prof = await getRealtorProfile(c.env.DB, realtor.id)
  if (!prof || prof.visibility !== 'live') return c.json({ error: 'Not found' }, 404)
  // Same completeness rule as the directory: no public page until brokerage
  // + service areas are filled in (Gabriel, Nov 24).
  if (!String(prof.brokerage ?? '').trim() || !validAreas(jsonArr(prof.areas_served)).length) {
    return c.json({ error: 'Not found' }, 404)
  }
  const viewerId = await optionalUserId(c)
  const isOwner = viewerId === realtor.id
  // Public contact, Dec 17: only the fields the app editor opts in
  // (public_email, website, and public_phone when show_phone is on),
  // and only to a signed-in active account. A guest or a disallowed
  // viewer receives null fields with the lock flags, so the website
  // can show a clean sign-in card without the JSON carrying the real
  // values. The legacy `contact` string is never published, masked
  // or otherwise: signup fills it with the login email, and the old
  // mask promised signing in would unlock something it never did.
  const clean = (v: unknown) => {
    const text = typeof v === 'string' ? v.trim() : ''
    return text || null
  }
  const realContact = {
    website: clean(prof.website),
    email: clean(prof.public_email),
    phone: prof.show_phone ? clean(prof.public_phone) : null,
  }
  const hasContact = !!(realContact.website || realContact.email || realContact.phone)
  const viewer = viewerId && !isOwner ? await getUserById(c.env.DB, viewerId) : null
  const contactUnlocked = isOwner || (!!viewer && viewer.status === 'active'
    && ['homeowner', 'pro', 'realtor', 'admin', 'representative'].includes(viewer.role))
  const contact = contactUnlocked
    ? realContact
    : { website: null, email: null, phone: null }

  // Public discovery follows the membership (Gabriel, Nov 23): an expired
  // member's profile is hidden from everyone but the owner until they renew.
  if (!isOwner) {
    const sub = await getSubscription(c.env.DB, realtor.id)
    const periodOk = !sub?.current_period_end
      || Number.isNaN(Date.parse(sub.current_period_end))
      || Date.parse(sub.current_period_end) > Date.now()
    if (!sub || (sub.status !== 'active' && sub.status !== 'trialing') || !periodOk) {
      return c.json({ error: 'Not found' }, 404)
    }
  }

  const [listingRows, dealsClosed] = await Promise.all([
    listRealtorListings(c.env.DB, realtor.id, { includeHidden: isOwner }),
    countClosedDealsForRealtor(c.env.DB, realtor.id),
  ])
  const listings = await Promise.all(
    listingRows
      .filter((r: any) => isOwner || r.status !== 'hidden')
      .map(async (r: any) => shapeListing(r, await listRealtorListingPhotos(c.env.DB, r.id))),
  )

  // p235: count this successful load for Business Insights — here, after
  // every 404 check, so failed loads never count. (The old counter fired
  // before the membership check and counted the owner too; it is retired.)
  await recordProfileView(c.env.DB, realtor.id, {
    viewerId,
    ip: c.req.header('CF-Connecting-IP') ?? null,
    userAgent: c.req.header('User-Agent') ?? null,
    fingerprintKey: c.env.SESSION_HMAC_KEY,
  })

  return c.json({
    realtor: {
      id: realtor.id, name: realtor.full_name, bio: prof.bio,
      brokerage: prof.brokerage,
      areas_served: validAreas(jsonArr(prof.areas_served)), years_experience: prof.years_experience,
      languages: jsonArr(prof.languages), photo_key: prof.photo_key,
      profile_verified: realtorSetupComplete(prof),
      // p243/p245: typed career number + in-app closed count only — no
      // client/address/amount, and the typed half is never split out.
      deals_closed: dealsClosedTotal(prof, dealsClosed),
      banner_key: prof.banner_key ?? null,
      website: contact.website,
      email: contact.email,
      phone: contact.phone,
      contact: '',
      contact_locked: hasContact && !contactUnlocked,
      has_contact: hasContact,
    },
    listings,
    // #88: the retired headline, the removed profile-photos gallery,
    // the legacy availability blob, and booked_times (accepted
    // consult times) are no longer serialized here — no client
    // shows them, and booked times were readable by anyone. The
    // stored data stays in its tables untouched.
  })
})
