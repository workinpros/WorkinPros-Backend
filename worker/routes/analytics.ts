// Critical funnel events from the SPA → Workers Logs + D1 (Admin → Analytics).
import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { rateLimit } from '../middleware/rateLimit'
import { log } from '../services/log'
import { recordAnalyticsEvent } from '../db/queries'

const ALLOWED = new Set([
  'page_view',
  'content_viewed',
  'signup_started',
  'signup_completed',
  'login_completed',
  'onboarding_started',
  'onboarding_step_completed',
  'onboarding_completed',
  'project_started',
  'project_posted',
  'project_matches_generated',
  'project_pros_notified',
  'notification_opened',
  'notification_message_cta',
  'project_viewed',
  'lead_opened',
  'pro_responded',
  'pro_profile_viewed',
  'realtor_profile_viewed',
  'realtor_lead_submitted',
  'realtor_consult_requested',
  'realtor_consult_resolved',
  'message_started',
  'subscribe_started',
  'subscribe_completed',
  'quote_submitted',
  'booking_completed',
  'contact_submitted',
  'junk_it_opened',
  'junk_it_post_started',
  'junk_it_photo_added',
  'junk_it_request_posted',
  'junk_it_request_accepted',
  'junk_it_request_cancelled',
  'junk_it_request_expired',
  'junk_it_request_completed',
])

export const analyticsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

// POST /api/client-error — SPA crash / unhandled rejection → Workers Logs only.
// Operational reliability (not marketing analytics); rate-limited; no PII required.
analyticsRouter.post(
  '/client-error',
  rateLimit({ max: 30, windowMs: 60_000, key: 'client-error' }),
  async (c) => {
    const b = await c.req.json().catch(() => null) as any
    const message = typeof b?.message === 'string' ? b.message.slice(0, 400) : ''
    if (!message) return c.json({ ok: false }, 400)
    log.error('client.error', {
      message,
      name: typeof b?.name === 'string' ? b.name.slice(0, 80) : undefined,
      source: typeof b?.source === 'string' ? b.source.slice(0, 64) : undefined,
      path: typeof b?.path === 'string' ? b.path.slice(0, 256) : undefined,
      stack: typeof b?.stack === 'string' ? b.stack.slice(0, 800) : undefined,
      release: typeof b?.release === 'string' ? b.release.slice(0, 64) : undefined,
      locale: typeof b?.locale === 'string' ? b.locale.slice(0, 16) : undefined,
    })
    return c.json({ ok: true })
  },
)

analyticsRouter.post(
  '/event',
  rateLimit({ max: 60, windowMs: 60_000, key: 'analytics' }),
  async (c) => {
    const b = await c.req.json().catch(() => null) as any
    const event = typeof b?.event === 'string' ? b.event.slice(0, 64) : ''
    if (!event || !ALLOWED.has(event)) return c.json({ ok: false }, 400)
    const props = b?.props && typeof b.props === 'object' ? b.props : {}
    const path = typeof b?.path === 'string' ? b.path.slice(0, 256) : ''
    const role = typeof props.role === 'string' ? props.role.slice(0, 32) : undefined
    const plan = typeof props.plan === 'string' ? props.plan.slice(0, 64) : undefined
    const category = typeof props.category === 'string' ? props.category.slice(0, 64) : undefined
    log.info('analytics.event', {
      event,
      path,
      role,
      plan,
      category,
      live: props.live === true || props.live === false ? props.live : undefined,
      notified: typeof props.notified === 'number' ? props.notified : undefined,
      matched: typeof props.matched === 'number' ? props.matched : undefined,
      type: typeof props.type === 'string' ? props.type.slice(0, 64) : undefined,
    })
    void recordAnalyticsEvent(c.env.DB, {
      event,
      path: path || null,
      role: role || null,
      plan: plan || null,
      category: category || null,
      props: {
        live: props.live === true || props.live === false ? props.live : undefined,
        notified: typeof props.notified === 'number' ? props.notified : undefined,
        matched: typeof props.matched === 'number' ? props.matched : undefined,
        type: typeof props.type === 'string' ? props.type.slice(0, 64) : undefined,
        method: typeof props.method === 'string' ? props.method.slice(0, 32) : undefined,
      },
    })
    return c.json({ ok: true })
  },
)
