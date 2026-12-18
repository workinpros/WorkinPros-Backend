// Public intake: waitlist, contact, user reports, public site settings.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { rateLimit } from '../middleware/rateLimit'
import { createReport, createWaitlistEntry, createContactSubmission, getUserById } from '../db/queries'
import { sendEmail } from '../services/email'
import { alertAdmins } from '../services/notify'
import { getSiteSettings } from '../services/siteSettings'
import { getPlanPricing } from '../services/stripe'

export const publicFormsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

// GET /api/site-settings — public, non-secret owner settings for marketing pages.
publicFormsRouter.get('/site-settings', async (c) => {
  const settings = await getSiteSettings(c.env.DB)
  const plans = await getPlanPricing(c.env.DB)
  return c.json({
    support_email: settings.support_email,
    support_phone: settings.support_phone,
    signups_enabled: settings.signups_enabled,
    maintenance_mode: settings.maintenance_mode,
    maintenance_message: settings.maintenance_mode ? settings.maintenance_message : null,
    trials: {
      pro_monthly: plans.pro_monthly.trial_days,
      realtor_monthly: plans.realtor_monthly.trial_days,
      pro_monthly_until: plans.pro_monthly.trial_until,
      realtor_monthly_until: plans.realtor_monthly.trial_until,
    },
  })
})

publicFormsRouter.post('/waitlist', rateLimit({ max: 10, windowMs: 60_000, key: 'waitlist' }), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const email = String(b.email ?? '').trim().toLowerCase()
  if (!EMAIL_RE.test(email)) return c.json({ error: 'Valid email required' }, 400)
  await createWaitlistEntry(c.env.DB, {
    email,
    first_name: b.first_name ? String(b.first_name).trim().slice(0, 80) : undefined,
    last_name: b.last_name ? String(b.last_name).trim().slice(0, 80) : undefined,
    zip: b.zip ? String(b.zip).trim().slice(0, 10) : undefined,
    referral_code: b.referral ? String(b.referral).trim().slice(0, 64) : undefined,
  })
  return c.json({ ok: true }, 201)
})

publicFormsRouter.post('/contact', rateLimit({ max: 10, windowMs: 60_000, key: 'contact' }), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const email = String(b.email ?? '').trim().toLowerCase()
  const message = String(b.message ?? '').trim().slice(0, 5000)
  const name = b.name ? String(b.name).replace(/[\r\n]+/g, ' ').trim().slice(0, 120) : ''
  const subject = b.subject
    ? String(b.subject).replace(/[\r\n]+/g, ' ').trim().slice(0, 120)
    : ''
  if (!EMAIL_RE.test(email) || email.length > 200) return c.json({ error: 'Valid email required' }, 400)
  if (!message) return c.json({ error: 'Message required' }, 400)
  await createContactSubmission(c.env.DB, {
    name: name || undefined,
    email,
    subject: subject || undefined,
    message,
  })
  const to = (await getSiteSettings(c.env.DB)).support_email || c.env.EMAIL_FROM
  if (to) {
    await sendEmail(c.env, {
      to,
      subject: `Contact form: ${subject || 'General inquiry'}`,
      text: `From: ${name || email}\nEmail: ${email}\n\n${message}`,
    })
  }
  return c.json({ ok: true }, 201)
})

publicFormsRouter.post('/reports', sessionGuard, rateLimit({ max: 15, windowMs: 60_000, key: 'report' }), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const target_type = String(b.target_type ?? '').trim()
  const reason = String(b.reason ?? '').trim().slice(0, 2000)
  // 'other' = a general issue from the portals' Report-an-issue form (no specific record).
  const allowed = ['user', 'review', 'project', 'message', 'quick_job', 'booking', 'other', 'invoice', 'estimate']
  if (!allowed.includes(target_type)) return c.json({ error: 'Invalid target type' }, 400)
  const target_id = String(b.target_id ?? '').trim().slice(0, 120) || (target_type === 'other' ? 'general' : '')
  if (!target_id || !reason) return c.json({ error: 'target_id and reason required' }, 400)
  // p454 (audit 177): the target must exist, and one open report per
  // reporter+target is enough -- repeats used to mint a row AND an
  // admin email every time, for targets that were never real.
  if (target_type !== 'other') {
    const TARGET_TABLE: Record<string, string> = {
      user: 'users', review: 'reviews', project: 'projects', message: 'messages',
      quick_job: 'quick_jobs', booking: 'bookings', invoice: 'documents', estimate: 'documents',
    }
    const table = TARGET_TABLE[target_type]
    const exists = table
      ? await c.env.DB.prepare(`SELECT 1 AS x FROM ${table} WHERE id = ?`).bind(target_id).first()
      : null
    if (!exists) return c.json({ error: 'That item could not be found.' }, 404)
    const dupe = await c.env.DB.prepare(
      "SELECT id FROM reports WHERE reporter_id = ? AND target_type = ? AND target_id = ? AND status = 'open' LIMIT 1",
    ).bind(c.get('userId'), target_type, target_id).first<{ id: string }>()
    if (dupe) return c.json({ id: dupe.id, deduped: true }, 200)
  }
  const id = await createReport(c.env.DB, {
    reporter_id: c.get('userId'), target_type, target_id, reason,
  })
  const reporter = await getUserById(c.env.DB, c.get('userId'))
  await alertAdmins(c.env, 'report', `New user report — ${target_type}`,
    `${reporter?.full_name || 'A user'} (${reporter?.email || 'unknown'}, ${c.get('role')}) filed a report` +
    `${target_type === 'other' ? '' : ` against a ${target_type}`}.\n\nReason: ${reason}\n\n` +
    `Review it in the admin portal → Reports & moderation tab.`)
  return c.json({ id }, 201)
})
