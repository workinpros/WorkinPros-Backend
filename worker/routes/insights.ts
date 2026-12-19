// Business Insights (p235) — owner-only stats endpoint + the phone-tap
// signal. All numbers are the signed-in member's own; nothing here is public.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { rateLimit } from '../middleware/rateLimit'
import { readSessionToken, hashToken } from '../auth/session'
import { getProProfile, getRealtorProfile, getSessionByTokenHash, getSubscription, getUserById, nowIso } from '../db/queries'
import { isLive } from '../services/stripe'
import { isProDirectoryListed } from '../services/proVisibility'
import { validAreas } from '../services/areas'
import { getInsights, recordPhoneTap, type InsightsPeriod } from '../db/insights'

export const insightsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

async function optionalUserId(c: any): Promise<string | null> {
  const token = readSessionToken(c)
  if (!token) return null
  try {
    const tokenHash = await hashToken(token)
    const session = await getSessionByTokenHash(c.env.DB, tokenHash)
    if (!session || session.expires_at < nowIso()) return null
    return session.user_id
  } catch {
    return null
  }
}

function viewerCtx(c: any, viewerId: string | null) {
  return {
    viewerId,
    ip: c.req.header('CF-Connecting-IP') ?? null,
    userAgent: c.req.header('User-Agent') ?? null,
    fingerprintKey: c.env.SESSION_HMAC_KEY,
  }
}

// GET /api/me/insights?period=7|30|90|all — the member's own numbers only.
insightsRouter.get('/me/insights', sessionGuard, requireRole('pro', 'realtor'), async (c) => {
  const raw = c.req.query('period') ?? '30'
  const period: InsightsPeriod = raw === '7' || raw === '90' || raw === 'all' ? raw : '30'
  const data = await getInsights(c.env.DB, c.get('userId'), c.get('role') as 'pro' | 'realtor', period)
  return c.json(data)
})

// POST /api/insights/phone-tap { user_id } — fired when someone taps the call
// button on a public pro/realtor profile. Counted server-side with the same
// honesty rules as profile views (owner excluded, one per viewer per day,
// bots skipped). A tap is recorded as a tap — never as a completed call.
insightsRouter.post(
  '/insights/phone-tap',
  rateLimit({ max: 60, windowMs: 60_000, key: 'phone-tap' }),
  async (c) => {
    const b = await c.req.json().catch(() => null) as any
    const targetId = typeof b?.user_id === 'string' ? b.user_id : ''
    if (!targetId) return c.json({ ok: false }, 400)
    const target = await getUserById(c.env.DB, targetId)
    if (!target || (target.role !== 'pro' && target.role !== 'realtor') || target.status !== 'active') {
      return c.json({ ok: false }, 404)
    }
    // Dec 16: only a listed profile with a public phone can be tapped.
    const sub = await getSubscription(c.env.DB, targetId)
    const paid = !!sub && (sub.status === 'active' || sub.status === 'trialing')
      && (!sub.current_period_end || Date.parse(sub.current_period_end) > Date.now())
    let eligible = false
    if (target.role === 'pro') {
      const prof = await getProProfile(c.env.DB, targetId)
      let phone = ''
      try {
        const o = JSON.parse(prof?.contact || '{}')
        phone = o?.phone_public === false ? '' : String(o?.phone ?? '')
      } catch { phone = String(prof?.contact ?? '').includes('@') ? '' : String(prof?.contact ?? '') }
      eligible = !!prof && !!phone.trim() && isProDirectoryListed({
        visibility: prof.visibility, categories: prof.categories,
        businessName: prof.business_name, fullName: target.full_name,
        serviceAreaZip: prof.service_area_zip, accountStatus: target.status,
        email: target.email,
        stripeLive: isLive(c.env), subscriptionStatus: sub?.status,
        subscriptionPeriodEnd: sub?.current_period_end, bio: prof.bio,
      })
    } else {
      const prof = await getRealtorProfile(c.env.DB, targetId)
      let areas: unknown = []
      try { areas = JSON.parse(prof?.areas_served || '[]') } catch { areas = [] }
      eligible = !!prof && paid && prof.visibility === 'live' && !!prof.show_phone
        && !!String(prof.public_phone ?? '').trim()
        && !!String(prof.brokerage ?? '').trim() && validAreas(areas as any).length > 0
    }
    if (!eligible) return c.json({ ok: false }, 404)
    const viewerId = await optionalUserId(c)
    const counted = await recordPhoneTap(c.env.DB, targetId, viewerCtx(c, viewerId))
    return c.json({ ok: true, counted })
  },
)
