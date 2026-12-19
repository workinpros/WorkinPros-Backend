// Module 16 storage — upload (multipart) + authenticated proxy read of private R2 objects.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { rateLimit } from '../middleware/rateLimit'
import { hasPaidAccess } from '../middleware/requireSubscription'
import { leadAccessDenied } from './leads'
import { readSessionToken, hashToken } from '../auth/session'
import { optionalSessionUserId } from '../auth/optionalSession'
import { storeFile, getObject, parseRangeHeader, type UploadPurpose } from '../services/storage'
import { directoryListedForPro, listedRealtorProfile } from '../services/listedGates'
import {
  recordMedia, getMediaByKey, getSessionByTokenHash, nowIso, getUserById, getProjectById, proOffersJunkRemoval,
  getProProfile, getRealtorProfile,
} from '../db/queries'

export const filesRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

const PUBLIC_PURPOSES = new Set(['profile', 'portfolio', 'logo', 'avatar', 'pro_profile'])

async function optionalUserId(c: any): Promise<string | null> {
  // p454 (audit 73): the side doors must not be weaker than
  // sessionGuard -- the shared full-strength check lives in
  // auth/optionalSession (expiry + absolute cap + account status).
  return optionalSessionUserId(c.env.DB, readSessionToken(c))
}

// p406: 'quick_job' is no longer an upload purpose (Quick Jobs are
// retired). Historical quick_job photos keep the read gate below.
const VALID_PURPOSES = new Set<string>(['project', 'junk_it', 'profile', 'portfolio', 'chat', 'verification', 'transaction'])

filesRouter.post('/', sessionGuard, rateLimit({ max: 40, windowMs: 60_000, key: 'upload', perAccount: true }), async (c) => {
  const form = await c.req.formData().catch(() => null)
  if (!form) return c.json({ error: 'Expected multipart form data' }, 400)
  const file = form.get('file') as unknown as File | null
  const rawPurpose = String(form.get('purpose') ?? 'project')
  if (!VALID_PURPOSES.has(rawPurpose)) return c.json({ error: 'Invalid upload purpose' }, 400)
  const purpose = rawPurpose as UploadPurpose
  if (!file || typeof (file as any).arrayBuffer !== 'function') {
    return c.json({ error: 'No file provided' }, 400)
  }

  // Dec 16: an upload purpose belongs to the roles that use it.
  const UPLOAD_ROLES: Record<string, string[]> = {
    project: ['homeowner', 'realtor', 'admin'],
    junk_it: ['homeowner', 'admin'],
    profile: ['homeowner', 'pro', 'realtor', 'representative', 'admin'],
    portfolio: ['pro', 'realtor', 'admin'],
    chat: ['homeowner', 'pro', 'realtor', 'representative', 'admin'],
    verification: ['pro', 'admin'],
    transaction: ['realtor', 'admin'],
  }
  if (!(UPLOAD_ROLES[purpose] ?? []).includes(c.get('role'))) {
    return c.json({ error: 'Forbidden' }, 403)
  }
  const res = await storeFile(c.env, file, purpose)
  if (!res.ok) return c.json({ error: res.error }, res.status as 400)

  await recordMedia(c.env.DB, res.object.key, c.get('userId'), res.object.mime, res.object.size, purpose)
  return c.json({ key: res.object.key, mime: res.object.mime, size: res.object.size }, 201)
})

async function isChatParticipant(db: D1Database, key: string, userId: string): Promise<boolean> {
  const row = await db.prepare(
    `SELECT 1 FROM messages m JOIN conversations cv ON cv.id = m.conversation_id
     WHERE m.attachment_key = ? AND (cv.participant_a = ? OR cv.participant_b = ?) LIMIT 1`,
  ).bind(key, userId, userId).first()
  return !!row
}

/** Project / Quick Job photos: owner, admin, or a pro with a legitimate marketplace relationship. */
async function canReadMarketplaceMedia(
  env: Env, key: string, userId: string, purpose: string,
): Promise<boolean> {
  const db = env.DB
  const user = await getUserById(db, userId)
  if (!user) return false
  if (user.role === 'admin') return true

  if (purpose === 'project') {
    const row = await db.prepare(
      `SELECT p.id, p.owner_id, p.status
       FROM projects p, json_each(p.photo_keys) AS j
       WHERE j.value = ?
       LIMIT 1`,
    ).bind(key).first<{ id: string; owner_id: string; status: string }>()
    if (!row) {
      // Orphan media still owned by uploader is handled by caller (owner_id check).
      return false
    }
    if (row.owner_id === userId) return true
    if (user.role !== 'pro') return false
    // Dec 16: exactly the lead gate (paid + radius/budget/live quote),
    // never broader than GET /api/leads/:id.
    if (row.status === 'open' || row.status === 'quoted') {
      if (!(await hasPaidAccess(env, userId, 'pro'))) return false
      const project = await getProjectById(db, row.id)
      return !!project && !(await leadAccessDenied(env, userId, project, { requireMatch: false }))
    }
    const linked = await db.prepare(
      `SELECT 1 FROM project_fanout WHERE project_id = ? AND pro_id = ?
       UNION
       SELECT 1 FROM quotes WHERE project_id = ? AND pro_id = ? AND status != 'withdrawn'
       UNION
       SELECT 1 FROM bookings WHERE project_id = ? AND pro_id = ?
       LIMIT 1`,
    ).bind(row.id, userId, row.id, userId, row.id, userId).first()
    return !!linked
  }

  if (purpose === 'quick_job') {
    const row = await db.prepare(
      `SELECT q.id, q.owner_id, q.status
       FROM quick_jobs q, json_each(q.photo_keys) AS j
       WHERE j.value = ?
       LIMIT 1`,
    ).bind(key).first<{ id: string; owner_id: string; status: string }>()
    if (!row) return false
    if (row.owner_id === userId) return true
    if (user.role !== 'pro') return false
    // Retired: no open feed, so only a bid/booking relationship reads photos.
    const linked = await db.prepare(
      `SELECT 1 FROM quick_job_bids WHERE quick_job_id = ? AND pro_id = ?
       UNION
       SELECT 1 FROM bookings WHERE quick_job_id = ? AND pro_id = ?
       LIMIT 1`,
    ).bind(row.id, userId, row.id, userId).first()
    return !!linked
  }

  if (purpose === 'junk_it') {
    const row = await db.prepare(
      `SELECT q.id, q.owner_id, q.pro_id, q.status, q.expires_at
       FROM junk_it_requests q, json_each(q.photo_keys) AS j
       WHERE j.value = ?
       LIMIT 1`,
    ).bind(key).first<{ id: string; owner_id: string; pro_id: string | null; status: string; expires_at: string }>()
    if (!row) return false
    if (row.owner_id === userId || row.pro_id === userId) return true
    if (user.role !== 'pro') return false
    const linked = await db.prepare(
      `SELECT 1 FROM junk_it_bids WHERE junk_it_id = ? AND pro_id = ?
       UNION SELECT 1 FROM junk_it_interests WHERE junk_it_id = ? AND pro_id = ? LIMIT 1`,
    ).bind(row.id, userId, row.id, userId).first()
    if (linked) return true
    // Same door as Junk It detail: paid Junk Removal pro, live request.
    return row.status === 'active' && row.expires_at > nowIso()
      && (await hasPaidAccess(env, userId, 'pro'))
      && (await proOffersJunkRemoval(db, userId))
  }

  return false
}

filesRouter.get('/:key{.+}', async (c) => {
  const key = c.req.param('key')
  const meta = await getMediaByKey(c.env.DB, key)
  const isPublic = meta && PUBLIC_PURPOSES.has(meta.purpose || '')
  const userId = await optionalUserId(c)
  // p454 (audit 74): a public-purpose photo is public only while its
  // owner is. A hidden or lapsed pro/realtor (or a gone account) must
  // not keep a live photo CDN just because the key leaked earlier.
  // The owner always keeps access to their own files.
  // #74 completion: the full listing gates decide, not just the
  // visibility toggle — a membership lapse alone now hides the
  // photos too, exactly like the directory and the profile pages.
  if (isPublic && meta && meta.owner_id && meta.owner_id !== userId) {
    const owner = await getUserById(c.env.DB, meta.owner_id)
    if (!owner || owner.status !== 'active') return c.json({ error: 'Not found' }, 404)
    if (owner.role === 'pro') {
      if (!(await directoryListedForPro(c.env, owner.id))) return c.json({ error: 'Not found' }, 404)
    } else if (owner.role === 'realtor') {
      if (!(await listedRealtorProfile(c.env.DB, owner))) return c.json({ error: 'Not found' }, 404)
    }
  }
  if (!isPublic) {
    if (!userId) return c.json({ error: 'Not authenticated' }, 401)
    if (!meta) return c.json({ error: 'Not found' }, 404)
    if (meta.owner_id !== userId) {
      const purpose = meta.purpose || ''
      if (purpose === 'chat') {
        const user = await getUserById(c.env.DB, userId)
        const isAdmin = user?.role === 'admin'
        if (!isAdmin && !(await isChatParticipant(c.env.DB, key, userId))) {
          return c.json({ error: 'Forbidden' }, 403)
        }
      } else if (purpose === 'project' || purpose === 'quick_job' || purpose === 'junk_it') {
        if (!(await canReadMarketplaceMedia(c.env, key, userId, purpose))) {
          return c.json({ error: 'Forbidden' }, 403)
        }
      } else if (purpose === 'verification') {
        const user = await getUserById(c.env.DB, userId)
        if (user?.role !== 'admin') return c.json({ error: 'Forbidden' }, 403)
      } else {
        return c.json({ error: 'Forbidden' }, 403)
      }
    }
  }
  // #163: honor Range so chat videos/audio stream and seek instead
  // of downloading whole (up to 100 MB) before playing.
  const range = parseRangeHeader(c.req.header('range'))
  const obj = await getObject(c.env, key, range ?? undefined)
  if (!obj) return c.json({ error: 'Not found' }, 404)
  const headers = new Headers()
  obj.writeHttpMetadata(headers)
  headers.set('etag', obj.httpEtag)
  headers.set('x-content-type-options', 'nosniff')
  headers.set('accept-ranges', 'bytes')
  let status = 200
  if (range && obj.range) {
    const total = obj.size
    const served = obj.range as { offset?: number; length?: number; suffix?: number }
    const start = served.suffix != null
      ? Math.max(0, total - served.suffix)
      : (served.offset ?? 0)
    const len = served.suffix != null
      ? Math.min(served.suffix, total)
      : (served.length ?? Math.max(0, total - start))
    if (len > 0 && start < total) {
      headers.set('content-range', `bytes ${start}-${start + len - 1}/${total}`)
      headers.set('content-length', String(len))
      status = 206
    }
  }
  if ((meta?.mime || '').includes('svg')) headers.set('content-security-policy', "sandbox; default-src 'none'")
  headers.set('cache-control', isPublic ? 'public, max-age=86400' : 'private, max-age=3600')
  return new Response(obj.body, { headers, status })
})
