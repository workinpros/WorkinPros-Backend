// Module 15 — Admin console & moderation. Every route is admin-only; every action is audit-logged.

import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { createNotification, ADMIN_NOTIFY_TYPES, ADMIN_NOTIFY_CONFIG_KEY } from '../services/notify'
import { sendEmail, codeEmailMessage } from '../services/email'
import { refundJobPayment } from '../services/jobPayments'
import { hashPassword, verifyPassword } from '../auth/password'
import { hashToken, expiryIso, readSessionCookie } from '../auth/session'
import {
  isLive, PLANS, type PlanKey, getPlanPricing, planPriceCents, setPlanPrice,
  ensurePriceId, updateSubscriptionPrice, clearCachedStripePrices,
  stripeMode, stripeSecretKind, stripePublishableKind, stripeProductionBlockReason,
  probeStripeConnection, cancelSubscription, cancelSubscriptionNow, resumeSubscription,
  extendStripeSubscription, getSubscriptionState, scheduleSubscriptionPriceChange,
} from '../services/stripe'
import {
  MANAGED_KEYS, configKey, isManagedKey, encryptSecret, decryptSecret, decryptOverlayValue,
  secretsHmacConfigured, invalidateSecretOverrideCache,
} from '../services/secrets'
import { publicOrigin } from '../services/origin'
import { healAllProCategories } from '../services/healProCategories'
import { storeManagedSubscription, storeManageMessage } from '../services/billingState'
import { getAppConfig, setAppConfig, deleteAppConfig } from '../db/queries'
import { getSiteSettings, updateSiteSettings } from '../services/siteSettings'
import {
  adminOverview, adminListUsers, getUserById, setUserStatus, banUserCascade, logAdminAction,
  releaseJunkItJobsForBan,
  clearPendingPlanChange, setPendingPlanChange,
  adminSearchAccounts, adminAccountManagementDetail, retireAdminAccount, validAccountId,
  adminAccountUser, extendSubscriptionIfUnchanged, applySubscriptionTransitionIfUnchanged,
  syncExtendedSubscriptionIfUnchanged, grantSubscriptionIfUnchanged, revertSubscriptionGrantIfUnchanged,
  adminSelfGrantDenied, sameAdminPermissionSet, updateAdminPermissionsIfUnchanged,
  adminListReports, getReport, resolveReport, adminListSubscriptions, getSubscription,
  nowIso, listCharities,
  createCharity, setCharityStatus, deleteSessionsForUser, disableRepresentativeRecordIfActive, deactivateAdminAccount,
  adminListProjects, adminListQuickJobs, adminCancelProject, adminCancelQuickJob, adminUserActivity,
  listPendingVerifications, reviewVerification, getVerificationById, activeSubscriptionsByPlan, countCurrentSubscriptionsForPlan,
  listServices, getServiceById, setServiceStatus,
  listActiveSubscriptionsForPlan, adminGlobalSearch,
  listActiveBookingsForUser, reopenProjectAfterCancel,
  createUser, markEmailVerified, setPassword, setUserEmail, getUserByEmailAndRole,
  updateUserProfile,
  ADMIN_PERMISSION_KEYS, type AdminPermission, parseAdminPermissions,
  getAdminPermissions, upsertAdminPermissions, listAdminStaff, adminHasPermission,
  adminHasAnyPermission, adminAnalytics, adminSiteHealth, deleteOtherSessions,
  createTwofaCode, getLatestTwofaCredentialsCode, bumpTwofaAttempts, markTwofaUsed,
  adminUpdateReview, adminDeleteReview, adminListConversations, adminListMessages, getConversation,
  listAllRepresentatives, getRepresentativeByUserId, insertRepresentative, uniqueRepresentativeCode,
  disableRepresentativeIfActive, enableRepresentativeIfDisabled,
  listRepresentativeReferrals, listRepresentativeCommissions,
  representativeCommissionTotals, adminListCommissions, getCommissionById,
  adjustCommissionAmountIfUnchanged,
  adminSetUserRepresentative, insertRepresentativeAudit, listRepresentativeAudit,
  insertCommission,
  listPushLog,
} from '../db/queries'
import { affiliateEarnsCommissions, generateReferralCode, membershipFromSubscription, referralUrl } from '../services/representative'
import { qrSvg } from '../services/qrSvg'
import { reverseCommissionForInvoice } from '../services/repCommission'
import {
  parseAffiliateCommissionCents,
  resolveAffiliateCommissionCents,
  saveAffiliateCommissionCents,
} from '../services/affiliateCommissionSetting'

const EMAIL_RE_ADMIN_LOGIN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const CRED_PENDING_PREFIX = 'admin_cred_pending:'

const requireAdminPerm = (perm: AdminPermission): MiddlewareHandler<{ Bindings: Env; Variables: Vars }> =>
  async (c, next) => {
    if (await adminHasPermission(c.env.DB, c.get('userId'), perm)) return next()
    return c.json({ error: 'You do not have permission for this action.' }, 403)
  }

const requireOneOfAdminPerms = (...perms: AdminPermission[]): MiddlewareHandler<{ Bindings: Env; Variables: Vars }> =>
  async (c, next) => {
    for (const perm of perms) {
      if (await adminHasPermission(c.env.DB, c.get('userId'), perm)) return next()
    }
    return c.json({ error: 'You do not have permission for this action.' }, 403)
  }

const requireAnyAdminPerm: MiddlewareHandler<{ Bindings: Env; Variables: Vars }> =
  async (c, next) => {
    if (await adminHasAnyPermission(c.env.DB, c.get('userId'))) return next()
    return c.json({ error: 'You do not have permission for this action.' }, 403)
  }

/** Dec 16 audit: only the owner, or a caller who already holds EVERY
 *  permission being added, may grant it. Before this, staff with only
 *  `admins` could create a second account they controlled, grant it
 *  every key, and walk around the self-grant guard. Removing keys is
 *  not a grant and stays allowed; the owner row (is_owner) bypasses
 *  every key in adminHasPermission, so the owner is never locked out. */
async function adminGrantDenied(
  db: D1Database, callerId: string, added: readonly string[],
): Promise<boolean> {
  if (!added.length) return false
  const caller = await getAdminPermissions(db, callerId)
  if (!caller) return true
  if (caller.is_owner) return false
  const have = new Set<string>(parseAdminPermissions(caller.permissions))
  return added.some((key) => !have.has(key))
}

function credentialsCode(): string {
  return String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0')
}

// Full ban propagation. banUserCascade handles the banned user's own rows (status, sessions,
// projects, quick jobs, quotes, bids); this adds the cross-party pieces: cancel every booking
// still in flight, refund any LEGACY escrow row if present, tell the innocent party, and —
// when the banned user is the pro — put the job back on the market for its owner.
/** p453 (audit 227): moderation must stop the money. Returns what
 *  happened so the caller can say it plainly in the response/log:
 *  'canceled' (Stripe closed, local row closed), 'period_end' (Stripe
 *  will not renew), 'store' (Apple/Google own it — only the store can
 *  cancel it), 'none' (no subscription), 'failed' (Stripe refused —
 *  the person may still be charged; retry from the Subscriptions tab). */
async function cancelBillingForModeration(
  env: Env, userId: string, immediate: boolean,
): Promise<'canceled' | 'period_end' | 'store' | 'none' | 'failed'> {
  try {
    const sub = await getSubscription(env.DB, userId)
    if (!sub) return 'none'
    if (storeManagedSubscription(sub)) return 'store'
    if (isLive(env) && isRealStripeSubId(sub.stripe_subscription_id)) {
      if (immediate) {
        await cancelSubscriptionNow(env, sub.stripe_subscription_id, `admin-ban:${sub.stripe_subscription_id}`)
      } else {
        await cancelSubscription(env, sub.stripe_subscription_id, `admin-suspend:${sub.stripe_subscription_id}`)
      }
    }
    if (immediate) {
      await env.DB.prepare(
        "UPDATE subscriptions SET status = 'canceled', cancel_at_period_end = 0, updated_at = ? WHERE user_id = ?",
      ).bind(nowIso(), userId).run()
      return 'canceled'
    }
    await env.DB.prepare(
      'UPDATE subscriptions SET cancel_at_period_end = 1, updated_at = ? WHERE user_id = ?',
    ).bind(nowIso(), userId).run()
    return 'period_end'
  } catch (e) {
    console.error('[admin] moderation billing cancel failed', userId, e)
    return 'failed'
  }
}

async function banUserEverywhere(env: Env, userId: string): Promise<boolean> {
  const db = env.DB
  const active = await listActiveBookingsForUser(db, userId)
  const applied = await banUserCascade(db, userId)
  if (!applied) return false
  // p453 (audit 227): a banned person must not keep paying for an
  // account they can never open again.
  const billing = await cancelBillingForModeration(env, userId, true)
  if (billing === 'failed' || billing === 'store') {
    console.warn('[admin] ban billing not closed', userId, billing)
  }
  for (const b of active) {
    try {
      const cancelled = await db.prepare(
        "UPDATE bookings SET status='cancelled', cancel_reason=?, updated_at=? WHERE id=? AND status IN ('confirmed','in_progress')",
      ).bind('Account removed by WorkinPros', nowIso(), b.id).run()
      if ((cancelled.meta?.changes ?? 0) < 1) continue
      const bannedIsPro = b.pro_id === userId
      const other = bannedIsPro ? b.homeowner_id : b.pro_id
      // Legacy escrow only — new jobs never hold funds on the platform.
      try {
        const refund = await refundJobPayment(env, db, b.id)
        if (refund.refunded && b.homeowner_id !== userId) {
          await createNotification(env, b.homeowner_id, 'payment_refunded', { booking_id: b.id, amount_cents: refund.amount_cents })
        }
      } catch (e) { console.error('[ban refund]', b.id, e) }
      await createNotification(env, other, 'booking_cancelled', {
        booking_id: b.id, reason: 'The other party is no longer on WorkinPros.',
      })
      // The innocent owner's project goes back on the market (mirrors a
      // pro-cancelled booking). p406: a historical Quick Job does not --
      // Quick Jobs are retired, so it stays as history with no reopen
      // notifications; admin cancel above can still close it.
      if (bannedIsPro && b.source_type === 'quote' && b.project_id && b.source_id) {
        await reopenProjectAfterCancel(db, b.project_id, b.source_id, true)
      }
    } catch (e) { console.error('[ban booking cascade]', b.id, e) }
  }
  // #115: the loop above cancels the booking rows, but an accepted
  // Junk It request itself stayed 'accepted' forever — address still
  // revealed, no way out, no repost. Release every Junk It job on
  // either side of the ban through the one cancel path and tell the
  // other party the job itself is cancelled.
  try {
    const released = await releaseJunkItJobsForBan(db, userId)
    for (const job of released) {
      const other = job.owner_id === userId ? job.pro_id : job.owner_id
      if (other) {
        await createNotification(env, other, 'junk_it_cancelled', { junk_it_id: job.id })
      }
    }
  } catch (e) { console.error('[ban junk release]', userId, e) }
  return true
}

export const adminRouter = new Hono<{ Bindings: Env; Variables: Vars }>()
adminRouter.use('*', sessionGuard, requireRole('admin'))

adminRouter.get('/overview', requireAnyAdminPerm, async (c) => {
  const overview = await adminOverview(c.env.DB) as any
  // Monthly revenue (MRR): every active/trialing subscription × its monthly-equivalent
  // EFFECTIVE price (admin overrides applied; annual plans amortize to a month). Computed
  // straight from the subscriptions table so it always reflects the current subscriber base.
  let mrr = 0
  for (const row of await activeSubscriptionsByPlan(c.env.DB)) {
    const p = PLANS[row.plan as PlanKey]
    if (!p) continue
    const cents = await planPriceCents(c.env.DB, row.plan as PlanKey)
    mrr += row.n * (p.interval === 'year' ? Math.round(cents / 12) : cents)
  }
  overview.est_monthly_revenue_cents = mrr
  overview.open_payment_claims = 0 // escrow claims retired
  return c.json(overview)
})

// GET /admin/analytics?days=30 — growth series + marketplace funnel for Analytics tab.
adminRouter.get('/analytics', requireAnyAdminPerm, async (c) => {
  const days = Number(c.req.query('days') || 30)
  return c.json(await adminAnalytics(c.env.DB, days))
})

// GET /admin/site-health — attack signals, sessions, audit trail for Site Health tab.
adminRouter.get('/site-health', requireAnyAdminPerm, async (c) => {
  const health = await adminSiteHealth(c.env.DB) as any
  const envName = (c.env.WORKER_ENV || '').toLowerCase()
  const stripeBlock = stripeProductionBlockReason(c.env)
  health.config = {
    env: envName || 'unknown',
    public_origin: publicOrigin(c.env),
    secrets_hmac: secretsHmacConfigured(c.env),
    email_binding: !!c.env.EMAIL,
    email_from: !!c.env.EMAIL_FROM,
    stripe_live: isLive(c.env),
    stripe_mode: stripeMode(c.env),
    stripe_webhook: !!c.env.STRIPE_WEBHOOK_SECRET,
    stripe_error: stripeBlock,
  }
  return c.json(health)
})

// ── Plan pricing (admin-set, applies platform-wide) ──
const EDITABLE_PLANS: PlanKey[] = ['pro_monthly', 'realtor_monthly']

// GET /admin/site-settings — owner-facing knobs (support contact, maintenance, signups).
adminRouter.get('/site-settings', requireAdminPerm('site_settings'), async (c) => {
  const settings = await getSiteSettings(c.env.DB)
  return c.json({ settings, stripe_live: isLive(c.env) })
})

// PUT /admin/site-settings — partial update of owner settings (no secrets).
adminRouter.put('/site-settings', requireAdminPerm('site_settings'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  try {
    const patch: Parameters<typeof updateSiteSettings>[1] = {}
    if ('support_email' in b) patch.support_email = b.support_email
    if ('support_phone' in b) patch.support_phone = b.support_phone
    if ('signups_enabled' in b) patch.signups_enabled = !!b.signups_enabled
    if ('maintenance_mode' in b) patch.maintenance_mode = !!b.maintenance_mode
    if ('maintenance_message' in b) patch.maintenance_message = b.maintenance_message
    const settings = await updateSiteSettings(c.env.DB, patch)
    await logAdminAction(c.env.DB, c.get('userId'), 'update_site_settings', 'site', 'settings',
      JSON.stringify({
        signups: settings.signups_enabled,
        maintenance: settings.maintenance_mode,
      }))
    return c.json({ ok: true, settings })
  } catch (err: any) {
    return c.json({ error: err?.message || 'Could not save settings' }, 400)
  }
})

// GET /admin/plan-prices — each paid plan's default + current effective price + payer count.
adminRouter.get('/plan-prices', requireAdminPerm('plan_prices'), async (c) => {
  const pricing = await getPlanPricing(c.env.DB)
  const plans = []
  for (const key of EDITABLE_PLANS) {
    // Admin-cleanup (Dec 22, 2026): the payer count shown here is the
    // current-subscription count (in-period, non-stub), the same
    // definition as Overview/MRR -- it used to include past_due and
    // lapsed stub rows (36 shown vs 6 current for Pro).
    const activeCount = await countCurrentSubscriptionsForPlan(c.env.DB, key)
    plans.push({ plan: key, ...pricing[key], active_subscribers: activeCount })
  }
  // Full catalog pricing for display lookups (e.g. legacy homeowner_plus
  // rows in the Subscriptions list showed "Price not loaded" because only
  // the two editable plans were returned). Editing stays EDITABLE_PLANS.
  return c.json({ plans, catalog: pricing, stripe_live: isLive(c.env) })
})

// POST /admin/plan-prices { plan, price_cents } — change what a plan charges. Takes effect
// immediately for new signups; existing Stripe subscriptions are rolled to the new price with
// NO proration, so each subscriber simply pays the new amount from their next billing cycle.
// Every affected pro/realtor gets an in-app notification + email about the change.
adminRouter.post('/plan-prices', requireAdminPerm('plan_prices'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const plan = String(b.plan ?? '') as PlanKey
  const cents = Math.round(Number(b.price_cents))
  if (!EDITABLE_PLANS.includes(plan)) return c.json({ error: 'Unknown plan' }, 400)
  if (!Number.isFinite(cents) || cents < 100 || cents > 100_000) {
    return c.json({ error: 'Price must be between $1.00 and $1,000.00' }, 400)
  }
  const oldCents = await planPriceCents(c.env.DB, plan)
  // p453 (audit 225): re-saving the SAME price is the retry for a
  // failed subscription roll — it used to short-circuit as "no
  // change", so a missed roll could never be repaired the way the
  // code claimed. The price write is skipped when unchanged, but the
  // roll below still runs (idempotent at Stripe).
  const priceChanged = cents !== oldCents

  if (priceChanged) await setPlanPrice(c.env.DB, plan, cents) // stores override + clears the cached Stripe price id
  if (priceChanged) await logAdminAction(c.env.DB, c.get('userId'), 'set_plan_price', 'plan', plan,
    `$${(oldCents / 100).toFixed(2)} → $${(cents / 100).toFixed(2)}`)

  // Roll every existing paying subscription onto a Price at the new amount (live mode only —
  // stub subscriptions have no Stripe object). Failures are collected, never fatal: the new
  // price is already live for checkout, and a missed roll can be retried by saving again.
  const subs = await listActiveSubscriptionsForPlan(c.env.DB, plan)
  let updated = 0
  const failures: string[] = []
  if (isLive(c.env)) {
    const newPriceId = await ensurePriceId(c.env, c.env.DB, plan)
    for (const s of subs) {
      if (!s.stripe_subscription_id || s.stripe_subscription_id.startsWith('sub_stub')) continue
      try {
        await updateSubscriptionPrice(c.env, s.stripe_subscription_id, newPriceId)
        updated++
      } catch (err: any) {
        console.error('[plan-prices] reprice failed', s.stripe_subscription_id, err?.message)
        failures.push(s.stripe_subscription_id)
      }
    }
  }

  // Alert every affected subscriber whose price actually moves and
  // who pays through Stripe. p453 (audit 225): Apple/Google members
  // are charged the STORE price — telling them "your card will be
  // charged the new amount" was a lie; their price only changes when
  // it is changed in the store, so they are counted, not notified.
  let storeMembers = 0
  let notified = 0
  if (priceChanged) {
    for (const s of subs) {
      const row = await getSubscription(c.env.DB, s.user_id).catch(() => null)
      if (row && (row as any).source && (row as any).source !== 'stripe') { storeMembers++; continue }
      notified++
      await createNotification(c.env, s.user_id, 'price_change', {
        plan, plan_label: PLANS[plan].label, interval: PLANS[plan].interval,
        old_price_cents: oldCents, new_price_cents: cents,
      })
    }
  }

  return c.json({
    ok: true, changed: priceChanged, old_price_cents: oldCents, new_price_cents: cents,
    subscribers_notified: notified, store_members_skipped: storeMembers,
    stripe_subscriptions_updated: updated,
    failed_subscription_ids: failures,
  })
})

adminRouter.get('/users', requireAdminPerm('users'), async (c) => {
  const users = await adminListUsers(c.env.DB, {
    role: c.req.query('role'), status: c.req.query('status'), q: c.req.query('q'),
  })
  return c.json({ users })
})

// GET /admin/search?q= — cross-entity global search.
// Step 12 (Q8): push delivery diagnostics — one row per token per
// send, with the Expo ticket and the reconciled receipt.
adminRouter.get('/push-log', requireAdminPerm('users'), async (c) => {
  const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') || 50) || 50))
  return c.json({ entries: await listPushLog(c.env.DB, limit) })
})

adminRouter.get('/search', requireAdminPerm('search'), async (c) => {
  const q = c.req.query('q') || ''
  if (q.trim().length < 2) return c.json({ users: [], projects: [], quick_jobs: [], reports: [], clients: [] })
  return c.json(await adminGlobalSearch(c.env.DB, q))
})

adminRouter.post('/users/:id/suspend', requireAdminPerm('users'), async (c) => {
  const target = await getUserById(c.env.DB, c.req.param('id'))
  if (!target) return c.json({ error: 'Not found' }, 404)
  if (target.role === 'admin') return c.json({ error: 'Cannot suspend an admin' }, 403)
  const { reason } = await c.req.json().catch(() => ({})) as any
  const changed = await setUserStatus(c.env.DB, target.id, 'suspended', ['active'], true)
  if (!changed) {
    const again = await getUserById(c.env.DB, target.id)
    if (again?.role === 'admin') return c.json({ error: 'Cannot suspend an admin' }, 403)
    return c.json({ error: 'Account is not active' }, 409)
  }
  await disableRepresentativeRecordIfActive(c.env.DB, target.id)
  await deleteSessionsForUser(c.env.DB, target.id)
  // p453 (audit 227): a suspended member's subscription stops renewing
  // (cancel at period end; reinstate undoes it below).
  const billing = await cancelBillingForModeration(c.env, target.id, false)
  await logAdminAction(c.env.DB, c.get('userId'), 'suspend', 'user', target.id, reason)
  return c.json({ ok: true, billing })
})

adminRouter.post('/users/:id/ban', requireAdminPerm('users'), async (c) => {
  const target = await getUserById(c.env.DB, c.req.param('id'))
  if (!target) return c.json({ error: 'Not found' }, 404)
  if (target.role === 'admin') return c.json({ error: 'Cannot ban an admin' }, 403)
  const { reason } = await c.req.json().catch(() => ({})) as any
  const applied = await banUserEverywhere(c.env, target.id)
  if (!applied) {
    const again = await getUserById(c.env.DB, target.id)
    if (again?.role === 'admin') return c.json({ error: 'Cannot ban an admin' }, 403)
    return c.json({ error: 'Account is already banned' }, 409)
  }
  await logAdminAction(c.env.DB, c.get('userId'), 'ban', 'user', target.id, reason)
  return c.json({ ok: true })
})

adminRouter.post('/users/:id/reinstate', requireAdminPerm('users'), async (c) => {
  const target = await getUserById(c.env.DB, c.req.param('id'))
  if (!target) return c.json({ error: 'Not found' }, 404)
  const { reason } = await c.req.json().catch(() => ({})) as any
  const changed = await setUserStatus(c.env.DB, target.id, 'active', ['suspended', 'banned'])
  if (!changed) return c.json({ error: 'Account is not suspended or banned' }, 409)
  // p453 (audit 227): if the suspend scheduled a billing cancel and the
  // paid period is still running, unschedule it — the member paid for
  // this period and is back. A ban's immediate cancel cannot be undone
  // (the Stripe subscription is gone; they re-subscribe if wanted).
  try {
    const sub = await getSubscription(c.env.DB, target.id)
    if (sub && sub.cancel_at_period_end && sub.status !== 'canceled'
      && isLive(c.env) && isRealStripeSubId(sub.stripe_subscription_id)) {
      await resumeSubscription(c.env, sub.stripe_subscription_id)
      await c.env.DB.prepare(
        'UPDATE subscriptions SET cancel_at_period_end = 0, updated_at = ? WHERE user_id = ?',
      ).bind(nowIso(), target.id).run()
    }
  } catch (e) { console.error('[admin] reinstate billing resume failed', e) }
  await logAdminAction(c.env.DB, c.get('userId'), 'reinstate', 'user', target.id, reason)
  return c.json({ ok: true })
})

// Account management. Search and retirement stay on the admin router: the session
// and the users permission are checked on the server for every request.
adminRouter.get('/accounts', requireAdminPerm('users'), async (c) => {
  const accounts = await adminSearchAccounts(c.env.DB, c.get('userId'), {
    q: c.req.query('q'),
    role: c.req.query('role'),
    status: c.req.query('status'),
  })
  return c.json({ accounts })
})

adminRouter.get('/accounts/:id', requireAdminPerm('users'), async (c) => {
  const detail = await adminAccountManagementDetail(c.env.DB, c.get('userId'), c.req.param('id'))
  if ('error' in detail) {
    if (detail.error === 'invalid_id') return c.json({ error: 'That account id is not valid.' }, 400)
    return c.json({ error: 'Account not found' }, 404)
  }
  return c.json(detail)
})

adminRouter.post('/accounts/:id/retire', requireAdminPerm('users'), async (c) => {
  const id = c.req.param('id')
  if (!validAccountId(id)) return c.json({ error: 'That account id is not valid.' }, 400)
  const body = await c.req.json().catch(() => ({})) as { confirm_id?: string }
  if (body.confirm_id !== id) return c.json({ error: 'Confirm the account before deleting it.' }, 400)
  try {
    const result = await retireAdminAccount(c.env.DB, c.get('userId'), id)
    if (!result.ok) {
      if (result.error === 'invalid_id') return c.json({ error: 'That account id is not valid.' }, 400)
      if (result.error === 'not_found') return c.json({ error: 'Account not found' }, 404)
      if (result.error === 'self') return c.json({ error: 'You cannot delete your own account.' }, 403)
      return c.json({ error: 'Admin accounts cannot be deleted.' }, 403)
    }
    return c.json({
      ok: true,
      already_retired: result.already_retired,
      account_id: result.account_id,
      email_reusable: true,
      stripe_changed: false,
      r2_deleted: false,
    })
  } catch {
    console.error('[admin retire]', id)
    return c.json({ error: 'Could not delete this account. No changes were saved.' }, 500)
  }
})

// ── Marketplace transactions & disputes ──
adminRouter.get('/projects', requireAdminPerm('users'), async (c) => c.json({
  projects: await adminListProjects(c.env.DB, { q: c.req.query('q'), status: c.req.query('status') }),
}))
adminRouter.get('/quick-jobs', requireAdminPerm('users'), async (c) => c.json({ quick_jobs: await adminListQuickJobs(c.env.DB) }))

adminRouter.get('/users/:id/activity', requireAdminPerm('users'), async (c) => {
  const target = await getUserById(c.env.DB, c.req.param('id'))
  if (!target) return c.json({ error: 'Not found' }, 404)
  return c.json({ user: adminAccountUser(target), activity: await adminUserActivity(c.env.DB, target.id) })
})

// PATCH /admin/reviews/:id — change rating / comment / publish state (moderation).
adminRouter.patch('/reviews/:id', requireAdminPerm('users'), async (c) => {
  const body = await c.req.json().catch(() => ({})) as any
  const fields: { rating?: number; comment?: string | null; is_published?: boolean; expected_comment?: string | null } = {}
  if (body.rating !== undefined) {
    const rating = Math.round(Number(body.rating))
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return c.json({ error: 'Rating must be 1–5' }, 400)
    }
    fields.rating = rating
  }
  if (body.comment !== undefined) {
    if (!Object.prototype.hasOwnProperty.call(body, 'expected_comment')) {
      return c.json({ error: 'expected_comment must be the review text currently stored.' }, 400)
    }
    fields.comment = body.comment == null ? null : String(body.comment)
    fields.expected_comment = body.expected_comment == null ? null : String(body.expected_comment)
  }
  if (body.is_published !== undefined) {
    fields.is_published = !!body.is_published
  }
  const updated = await adminUpdateReview(c.env.DB, c.req.param('id'), fields)
  if (updated === 'conflict') {
    return c.json({ error: 'Review text changed. Refresh and try again.' }, 409)
  }
  if (!updated) return c.json({ error: 'Not found' }, 404)
  await logAdminAction(c.env.DB, c.get('userId'), 'moderate_review', 'review', updated.id, body.reason)
  return c.json({ review: updated })
})

// DELETE /admin/reviews/:id — permanently remove a rating.
adminRouter.delete('/reviews/:id', requireAdminPerm('users'), async (c) => {
  const removed = await adminDeleteReview(c.env.DB, c.req.param('id'))
  if (!removed) return c.json({ error: 'Not found' }, 404)
  const { reason } = await c.req.json().catch(() => ({})) as any
  await logAdminAction(c.env.DB, c.get('userId'), 'delete_review', 'review', removed.id, reason)
  return c.json({ ok: true })
})

// GET /admin/conversations — all message threads (moderation inbox).
adminRouter.get('/conversations', requireAdminPerm('users'), async (c) => {
  const rows = await adminListConversations(c.env.DB, 150)
  return c.json({ conversations: rows })
})

// GET /admin/conversations/:id/messages — full message history for a thread.
adminRouter.get('/conversations/:id/messages', requireAdminPerm('users'), async (c) => {
  const conv = await getConversation(c.env.DB, c.req.param('id'))
  if (!conv) return c.json({ error: 'Not found' }, 404)
  await logAdminAction(c.env.DB, c.get('userId'), 'read_conversation', 'conversation', conv.id)
  const messages = await adminListMessages(c.env.DB, conv.id)
  return c.json({ conversation: conv, messages })
})

adminRouter.post('/projects/:id/cancel', requireAdminPerm('users'), async (c) => {
  const projectId = c.req.param('id')
  const { reason } = await c.req.json().catch(() => ({})) as any
  const parties = await adminCancelProject(c.env.DB, projectId)
  if (!parties.ok) {
    if (parties.reason === 'missing') return c.json({ error: 'Not found' }, 404)
    return c.json({ error: 'This project can no longer be cancelled.' }, 409)
  }
  await logAdminAction(c.env.DB, c.get('userId'), 'cancel_project', 'project', projectId, reason)
  let refunded = false
  let refund_cents = 0
  for (const b of parties.bookings) {
    try {
      const refund = await refundJobPayment(c.env, c.env.DB, b.id)
      if (refund.refunded) {
        refunded = true
        refund_cents += refund.amount_cents
        await createNotification(c.env, b.homeowner_id, 'payment_refunded', {
          booking_id: b.id, amount_cents: refund.amount_cents, reason: reason || 'Cancelled by admin',
        })
      }
    } catch (e) { console.error('[admin project cancel refund]', b.id, e) }
  }
  await createNotification(c.env, parties.owner_id, 'booking_cancelled', { project_id: projectId, reason })
  if (parties.pro_id) await createNotification(c.env, parties.pro_id, 'booking_cancelled', { project_id: projectId, reason })
  return c.json({ ok: true, refunded, refund_cents })
})

adminRouter.post('/quick-jobs/:id/cancel', requireAdminPerm('users'), async (c) => {
  const jobId = c.req.param('id')
  const { reason } = await c.req.json().catch(() => ({})) as any
  const parties = await adminCancelQuickJob(c.env.DB, jobId)
  if (!parties.ok) {
    if (parties.reason === 'missing') return c.json({ error: 'Not found' }, 404)
    return c.json({ error: 'This Quick Job can no longer be cancelled.' }, 409)
  }
  await logAdminAction(c.env.DB, c.get('userId'), 'cancel_quick_job', 'quick_job', jobId, reason)
  let refunded = false
  let refund_cents = 0
  for (const b of parties.bookings) {
    try {
      const refund = await refundJobPayment(c.env, c.env.DB, b.id)
      if (refund.refunded) {
        refunded = true
        refund_cents += refund.amount_cents
        await createNotification(c.env, b.homeowner_id, 'payment_refunded', {
          booking_id: b.id, amount_cents: refund.amount_cents, reason: reason || 'Cancelled by admin',
        })
      }
    } catch (e) { console.error('[admin quick job cancel refund]', b.id, e) }
  }
  await createNotification(c.env, parties.owner_id, 'booking_cancelled', { quick_job_id: jobId, reason })
  if (parties.pro_id) await createNotification(c.env, parties.pro_id, 'booking_cancelled', { quick_job_id: jobId, reason })
  return c.json({ ok: true, refunded, refund_cents })
})

// ── Pro verification approvals ──
adminRouter.get('/verifications', requireAdminPerm('verifications'), async (c) => {
  // Realtor license review is retired (Gabriel, Nov 24): realtor rows never
  // appear in the approvals queue. The queue serves the Pro profile badge only.
  const rows = (await listPendingVerifications(c.env.DB, c.req.query('status')))
    .filter((v: any) => v.user_role !== 'realtor')
  return c.json({ verifications: rows.map((v: any) => ({ ...v, other_keys: (() => { try { return JSON.parse(v.other_keys) } catch { return [] } })() })) })
})

// ── Payment claims retired (platform never holds job funds) ──
const CLAIMS_RETIRED =
  'Payment claims are retired — WorkinPros does not hold job money. Settlements happen in Messages.'

adminRouter.get('/payment-claims', requireAdminPerm('subscriptions'), async (c) => {
  return c.json({ error: CLAIMS_RETIRED, claims: [], open_count: 0 }, 410)
})

adminRouter.post('/payment-claims/:id/refund', requireAdminPerm('subscriptions'), async (c) => {
  return c.json({ error: CLAIMS_RETIRED }, 410)
})

adminRouter.post('/payment-claims/:id/deny', requireAdminPerm('subscriptions'), async (c) => {
  return c.json({ error: CLAIMS_RETIRED }, 410)
})

adminRouter.post('/verifications/:id/approve', requireAdminPerm('verifications'), async (c) => {
  const { notes } = await c.req.json().catch(() => ({})) as any
  // Realtor license review is retired (Gabriel, Nov 24): a legacy realtor
  // row must never be mutated or notified through this Pro-only queue.
  const verification = await getVerificationById(c.env.DB, c.req.param('id'))
  if (!verification) return c.json({ error: 'Not found' }, 404)
  const verificationUser = await getUserById(c.env.DB, verification.user_id)
  if (verificationUser?.role === 'realtor') {
    return c.json({ error: 'Realtor license review is retired' }, 409)
  }
  const v = await reviewVerification(c.env.DB, c.req.param('id'), 'approved', c.get('userId'), notes)
  if (!v) {
    const existing = await getVerificationById(c.env.DB, c.req.param('id'))
    if (existing) return c.json({ error: 'Verification is no longer pending' }, 409)
    return c.json({ error: 'Not found' }, 404)
  }
  await logAdminAction(c.env.DB, c.get('userId'), 'approve_verification', 'verification', v.id, notes)
  await createNotification(c.env, v.user_id, 'verification_approved', { tier: v.tier })
  const u = await getUserById(c.env.DB, v.user_id)
  if (u) {
    await sendEmail(c.env, {
      to: u.email,
      subject: 'Your WorkinPros Profile Verified badge is live',
      text: 'Your Profile Verified badge confirms that your name, business name, and phone are complete. It is not a license, insurance, identity, background, or workmanship check.',
    })
  }
  return c.json({ ok: true })
})

adminRouter.post('/verifications/:id/deny', requireAdminPerm('verifications'), async (c) => {
  const { notes, revoke } = await c.req.json().catch(() => ({})) as any
  // Realtor license review is retired (Gabriel, Nov 24): a legacy realtor
  // row must never be mutated or notified through this Pro-only queue.
  const verification = await getVerificationById(c.env.DB, c.req.param('id'))
  if (!verification) return c.json({ error: 'Not found' }, 404)
  const verificationUser = await getUserById(c.env.DB, verification.user_id)
  if (verificationUser?.role === 'realtor') {
    return c.json({ error: 'Realtor license review is retired' }, 409)
  }
  // Deny/revoke clears the badge only — trades are never stripped.
  // A pending denial cannot also revoke a badge a concurrent approve just wrote.
  const v = await reviewVerification(
    c.env.DB, c.req.param('id'), 'denied', c.get('userId'), notes, revoke ? 'approved' : 'pending',
  )
  if (!v) {
    const existing = await getVerificationById(c.env.DB, c.req.param('id'))
    if (existing) return c.json({ error: 'Verification can no longer be denied' }, 409)
    return c.json({ error: 'Not found' }, 404)
  }
  await logAdminAction(c.env.DB, c.get('userId'), 'deny_verification', 'verification', v.id, notes)
  await createNotification(c.env, v.user_id, 'verification_denied', { reason: notes || '' })
  const u = await getUserById(c.env.DB, v.user_id)
  if (u) {
    await sendEmail(c.env, {
      to: u.email,
      subject: 'WorkinPros verification update',
      text: `Your Profile Verified badge was removed.${notes ? '\n\nReason: ' + notes : ''}\n\nReview Settings for the next available step.`,
    })
  }
  return c.json({ ok: true })
})

// ── Services registry (approve custom services; pro badges never gate trades) ──
adminRouter.get('/services', requireAdminPerm('services'), async (c) => {
  const rows = await listServices(c.env.DB, { all: true })
  return c.json({
    services: rows.map((s: any) => ({
      // Admin-cleanup (Dec 22, 2026): the admin page reads category_group;
      // this mapper only sent `group`, so every row showed "Uncategorized".
      id: s.id, name: s.name, group: s.category_group, category_group: s.category_group, icon: s.icon,
      requires_verification: false, status: s.status, created_by: s.created_by,
    })),
  })
})

adminRouter.post('/services/:id/approve', requireAdminPerm('services'), async (c) => {
  const svc = await getServiceById(c.env.DB, c.req.param('id'))
  if (!svc) return c.json({ error: 'Not found' }, 404)
  const changed = await setServiceStatus(c.env.DB, svc.id, 'approved')
  if (!changed) return c.json({ error: 'Service is no longer pending' }, 409)
  await logAdminAction(c.env.DB, c.get('userId'), 'approve_service', 'service', svc.id)
  return c.json({ ok: true })
})

adminRouter.post('/services/:id/reject', requireAdminPerm('services'), async (c) => {
  const svc = await getServiceById(c.env.DB, c.req.param('id'))
  if (!svc) return c.json({ error: 'Not found' }, 404)
  const changed = await setServiceStatus(c.env.DB, svc.id, 'rejected')
  if (!changed) return c.json({ error: 'Service is no longer pending' }, 409)
  await logAdminAction(c.env.DB, c.get('userId'), 'reject_service', 'service', svc.id)
  return c.json({ ok: true })
})

adminRouter.get('/reports', requireAdminPerm('reports'), async (c) => {
  return c.json({ reports: await adminListReports(c.env.DB, c.req.query('status') || 'open') })
})

adminRouter.post('/reports/:id/resolve', requireAdminPerm('reports'), async (c) => {
  const report = await getReport(c.env.DB, c.req.param('id'))
  if (!report) return c.json({ error: 'Not found' }, 404)
  const { resolution, reason } = await c.req.json().catch(() => ({})) as any
  const valid = ['dismiss', 'warn', 'suspend', 'ban']
  if (!valid.includes(resolution)) return c.json({ error: 'Invalid resolution' }, 400)
  if (report.target_type === 'user' && (resolution === 'suspend' || resolution === 'ban')) {
    const target = await getUserById(c.env.DB, report.target_id)
    if (target?.role === 'admin') return c.json({ error: 'Cannot suspend or ban an admin' }, 403)
  }
  // Punishment runs before the report is closed. A failed ban or suspend leaves
  // the report open so the moderation action can be retried. Dismiss and warn
  // have no account write.
  let punished = false
  if (report.target_type === 'user' && (resolution === 'suspend' || resolution === 'ban')) {
    if (resolution === 'ban') punished = await banUserEverywhere(c.env, report.target_id)
    else {
      punished = await setUserStatus(c.env.DB, report.target_id, 'suspended', ['active'], true)
      // p453 (audit 227): same billing stop as the direct suspend door.
      if (punished) await cancelBillingForModeration(c.env, report.target_id, false)
    }
    if (punished && resolution === 'suspend') {
      await disableRepresentativeRecordIfActive(c.env.DB, report.target_id)
      await deleteSessionsForUser(c.env.DB, report.target_id)
    }
    if (!punished) {
      const again = await getUserById(c.env.DB, report.target_id)
      if (again?.role === 'admin') return c.json({ error: 'Cannot suspend or ban an admin' }, 403)
      const already = resolution === 'ban' ? again?.status === 'banned' : again?.status === 'suspended'
      if (!already) {
        return c.json({ error: 'Account could not be updated. The report is still open.' }, 409)
      }
      await disableRepresentativeRecordIfActive(c.env.DB, report.target_id)
    }
  }
  const resolved = await resolveReport(c.env.DB, report.id, resolution, c.get('userId'))
  if (!resolved) {
    if (punished) {
      await logAdminAction(
        c.env.DB, c.get('userId'), resolution === 'ban' ? 'ban' : 'suspend', 'user', report.target_id, reason,
      )
    }
    return c.json({ error: 'Report is no longer open' }, 409)
  }
  await logAdminAction(c.env.DB, c.get('userId'), 'resolve_report:' + resolution, 'report', report.id, reason)
  return c.json({ ok: true })
})

adminRouter.get('/subscriptions', requireAdminPerm('subscriptions'), async (c) => {
  const q = (c.req.query('q') || '').trim()
  const status = (c.req.query('status') || '').trim()
  const role = (c.req.query('role') || '').trim()
  return c.json({ subscriptions: await adminListSubscriptions(c.env.DB, { q: q || undefined, status: status || undefined, role: role || undefined }) })
})

// POST /admin/heal-pro-categories — normalize trade names on every pro profile + lead prefs.
adminRouter.post('/heal-pro-categories', requireAdminPerm('services'), async (c) => {
  const result = await healAllProCategories(c.env.DB)
  await logAdminAction(
    c.env.DB,
    c.get('userId'),
    `heal_pro_categories:profiles=${result.profiles}:prefs=${result.prefs}`,
    'services',
  )
  return c.json({ ok: true, ...result })
})

// Dec 16 audit (backend 8): pro_annual is a real plan — extend used
// to silently map it back to pro_monthly — and a plan is only valid
// for its own role.
const ADMIN_EDITABLE_PLANS = new Set<PlanKey>(['pro_monthly', 'pro_annual', 'realtor_monthly'])
const ADMIN_PLANS_BY_ROLE: Record<string, PlanKey[]> = {
  pro: ['pro_monthly', 'pro_annual'],
  realtor: ['realtor_monthly'],
}
function adminPlanAllowed(role: string, plan: string): boolean {
  return (ADMIN_PLANS_BY_ROLE[role] ?? []).includes(plan as PlanKey)
}

function isRealStripeSubId(id?: string | null): boolean {
  return !!id && !id.startsWith('sub_stub') && !id.startsWith('sub_demo')
}

function planForUserRole(role: string): PlanKey {
  if (role === 'realtor') return 'realtor_monthly'
  if (role === 'homeowner') return 'homeowner_plus'
  return 'pro_monthly'
}

function addDaysIso(fromIso: string | null | undefined, days: number): string {
  const baseMs = fromIso ? Date.parse(fromIso) : NaN
  const start = Number.isFinite(baseMs) && baseMs > Date.now() ? baseMs : Date.now()
  return new Date(start + days * 86_400_000).toISOString()
}

async function loadManagedSubscription(c: any, userId: string): Promise<
  | { user: any; sub: any; error?: undefined; status?: undefined }
  | { error: string; status: 400 | 404; user?: undefined; sub?: undefined }
> {
  const user = await getUserById(c.env.DB, userId)
  if (!user || user.role === 'admin') return { error: 'User not found', status: 404 }
  if (user.role !== 'pro' && user.role !== 'realtor' && user.role !== 'homeowner') {
    return { error: 'Subscriptions only apply to pro, realtor, or homeowner accounts.', status: 400 }
  }
  const sub = await getSubscription(c.env.DB, userId)
  return { user, sub }
}

function subscriptionSnapshot(sub: any) {
  return {
    plan: String(sub.plan || ''),
    status: String(sub.status || ''),
    cancel_at_period_end: sub.cancel_at_period_end ? 1 : 0,
    current_period_end: sub.current_period_end ?? null,
  }
}

const SUBSCRIPTION_CONFLICT = 'Subscription changed while this request was in progress.'

/** Dec 16 audit (backend 8): admin billing is not source-blind. While
 *  Apple/Google owns a live membership, no admin cancel / resume /
 *  extend / change-plan / grant may paint a local row over it (or call
 *  Stripe on a leftover id) and claim it worked. An ENDED store row is
 *  free again: extend/grant re-rail it in the query layer. */
function adminStoreRefusal(c: any, sub: any) {
  return storeManagedSubscription(sub)
    ? c.json({
        error: `${storeManageMessage(sub)} Admin billing cannot change a live store subscription.`,
        code: 'subscription_store_managed',
        source: sub.source,
      }, 409)
    : null
}

// POST /admin/subscriptions/:userId/cancel — withdraw at period end (or immediately when ?now=1).
adminRouter.post('/subscriptions/:userId/cancel', requireAdminPerm('subscriptions'), async (c) => {
  const userId = c.req.param('userId')
  const immediate = c.req.query('now') === '1' || !!(await c.req.json().catch(() => ({})) as any)?.immediate
  const loaded = await loadManagedSubscription(c, userId)
  if (loaded.error) return c.json({ error: loaded.error }, loaded.status)
  const { user, sub } = loaded
  if (!sub) return c.json({ error: 'No subscription on this account.' }, 404)
  const storeDenied = adminStoreRefusal(c, sub)
  if (storeDenied) return storeDenied
  const seen = subscriptionSnapshot(sub)

  // Stripe stays before the local write. A lost local update returns 409 and does not
  // audit. If Stripe already accepted this call, D1 keeps the newer row instead of
  // painting the stale snapshot back over it.
  if (immediate) {
    if (seen.status === 'canceled') return c.json({ error: SUBSCRIPTION_CONFLICT }, 409)
    if (isLive(c.env) && isRealStripeSubId(sub.stripe_subscription_id)) {
      try { await cancelSubscriptionNow(c.env, sub.stripe_subscription_id, `admin-cancel-now:${sub.stripe_subscription_id}`) }
      catch (err: any) {
        console.error('[admin] cancel-now stripe', err?.message)
        return c.json({ error: err?.message || 'Could not cancel with Stripe.' }, 502)
      }
    }
    const applied = await applySubscriptionTransitionIfUnchanged(c.env.DB, user.id, seen, {
      status: 'canceled',
      cancel_at_period_end: 0,
      current_period_end: nowIso(),
      touch_period_end: true,
    })
    if (!applied) return c.json({ error: SUBSCRIPTION_CONFLICT }, 409)
    await clearPendingPlanChange(c.env.DB, user.id) // p411: no switch survives a cancel
    await logAdminAction(c.env.DB, c.get('userId'), 'subscription_cancel_now', 'user', user.id)
    return c.json({ ok: true, subscription: await getSubscription(c.env.DB, user.id) })
  }

  const live = seen.status === 'active' || seen.status === 'trialing'
  if (!live) return c.json({ error: 'No active subscription to withdraw.' }, 400)
  if (seen.cancel_at_period_end) return c.json({ error: SUBSCRIPTION_CONFLICT }, 409)
  if (isLive(c.env) && isRealStripeSubId(sub.stripe_subscription_id)) {
    try {
      await cancelSubscription(
        c.env,
        sub.stripe_subscription_id,
        `admin-cancel-eop:${sub.stripe_subscription_id}:${seen.current_period_end ?? 'none'}`,
      )
    }
    catch (err: any) {
      console.error('[admin] cancel stripe', err?.message)
      return c.json({ error: err?.message || 'Could not cancel with Stripe.' }, 502)
    }
  }
  const applied = await applySubscriptionTransitionIfUnchanged(c.env.DB, user.id, seen, {
    cancel_at_period_end: 1,
  })
  if (!applied) return c.json({ error: SUBSCRIPTION_CONFLICT }, 409)
  await clearPendingPlanChange(c.env.DB, user.id) // p411: cancel released the schedule
  await logAdminAction(c.env.DB, c.get('userId'), 'subscription_cancel_at_period_end', 'user', user.id)
  return c.json({ ok: true, subscription: await getSubscription(c.env.DB, user.id) })
})

// POST /admin/subscriptions/:userId/resume — undo a pending period-end cancel.
adminRouter.post('/subscriptions/:userId/resume', requireAdminPerm('subscriptions'), async (c) => {
  const userId = c.req.param('userId')
  const loaded = await loadManagedSubscription(c, userId)
  if (loaded.error) return c.json({ error: loaded.error }, loaded.status)
  const { user, sub } = loaded
  if (!sub) return c.json({ error: 'No subscription on this account.' }, 404)
  const storeDenied = adminStoreRefusal(c, sub)
  if (storeDenied) return storeDenied
  if (!sub.cancel_at_period_end) return c.json({ error: SUBSCRIPTION_CONFLICT }, 409)
  const seen = subscriptionSnapshot(sub)
  if (isLive(c.env) && isRealStripeSubId(sub.stripe_subscription_id)) {
    try {
      await resumeSubscription(
        c.env,
        sub.stripe_subscription_id,
        `admin-resume:${sub.stripe_subscription_id}:${seen.current_period_end ?? 'none'}`,
      )
    }
    catch (err: any) {
      console.error('[admin] resume stripe', err?.message)
      return c.json({ error: err?.message || 'Could not resume with Stripe.' }, 502)
    }
  }
  const applied = await applySubscriptionTransitionIfUnchanged(c.env.DB, user.id, seen, {
    status: seen.status === 'canceled' ? 'active' : seen.status,
    cancel_at_period_end: 0,
  })
  if (!applied) return c.json({ error: SUBSCRIPTION_CONFLICT }, 409)
  await logAdminAction(c.env.DB, c.get('userId'), 'subscription_resume', 'user', user.id)
  return c.json({ ok: true, subscription: await getSubscription(c.env.DB, user.id) })
})

// POST /admin/subscriptions/:userId/extend { days } — push current_period_end forward.
adminRouter.post('/subscriptions/:userId/extend', requireAdminPerm('subscriptions'), async (c) => {
  const userId = c.req.param('userId')
  const body = await c.req.json().catch(() => ({})) as any
  const days = Math.round(Number(body.days))
  if (!Number.isFinite(days) || days < 1 || days > 3660) {
    return c.json({ error: 'days must be between 1 and 3660.' }, 400)
  }
  const loaded = await loadManagedSubscription(c, userId)
  if (loaded.error) return c.json({ error: loaded.error }, loaded.status)
  const { user, sub } = loaded
  const storeDenied = adminStoreRefusal(c, sub)
  if (storeDenied) return storeDenied
  const plan = (sub?.plan && ADMIN_EDITABLE_PLANS.has(sub.plan) && adminPlanAllowed(user.role, sub.plan)
    ? sub.plan : planForUserRole(user.role)) as PlanKey
  const expectedEnd = sub?.current_period_end ?? null
  let periodEnd = addDaysIso(expectedEnd, days)
  let status = sub?.status === 'canceled' || !sub ? 'active' : sub.status
  if (status !== 'active' && status !== 'trialing') status = 'active'

  // Complimentary / stub accounts get a stable comp id so requireSubscription keeps them.
  let stripeSubId = sub?.stripe_subscription_id || null
  if (!isRealStripeSubId(stripeSubId)) {
    stripeSubId = stripeSubId?.startsWith('sub_stub_comp_')
      ? stripeSubId
      : `sub_stub_comp_${user.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 18) || 'admin'}`
  }

  // Write D1 only if the period end we read is still current, then sync Stripe.
  // A second extend that read the same end loses here and does not call Stripe.
  const applied = await extendSubscriptionIfUnchanged(c.env.DB, {
    user_id: user.id,
    plan,
    status,
    current_period_end: periodEnd,
    expected_period_end: expectedEnd,
    stripe_subscription_id: stripeSubId,
    stripe_customer_id: sub?.stripe_customer_id,
  })
  if (!applied) return c.json({ error: 'Subscription changed while this request was in progress.' }, 409)

  if (isLive(c.env) && isRealStripeSubId(sub?.stripe_subscription_id)) {
    try {
      const unix = Math.floor(Date.parse(periodEnd) / 1000)
      const stripe = await extendStripeSubscription(
        c.env,
        sub.stripe_subscription_id,
        unix,
        `admin-extend:${sub.stripe_subscription_id}:${expectedEnd ?? 'none'}:${days}`,
      )
      const nextEnd = stripe.currentPeriodEnd || periodEnd
      const nextStatus = stripe.status || status
      // Stripe can return a different period than the one just written. Sync
      // that only while this extend is still the current row. A newer cancel,
      // plan change, or grant must keep its own plan and cancel flag.
      if (nextEnd !== periodEnd || nextStatus !== status) {
        const synced = await syncExtendedSubscriptionIfUnchanged(c.env.DB, {
          user_id: user.id,
          expected_plan: plan,
          expected_status: status,
          expected_period_end: periodEnd,
          status: nextStatus,
          current_period_end: nextEnd,
        })
        if (synced) periodEnd = nextEnd
        else console.warn('[admin] extend stripe sync skipped; a newer subscription write won')
      }
    } catch (err: any) {
      // p453 (audit 226): Stripe refused the extension — the old code
      // still answered success, and the next billing sync quietly
      // restored Stripe's real period end, undoing the "extension".
      // Roll the local row back to the end we read at the start and
      // answer honestly so the admin can retry or investigate.
      console.error('[admin] extend stripe failed; rolling back', err?.message)
      const rolled = await syncExtendedSubscriptionIfUnchanged(c.env.DB, {
        user_id: user.id,
        expected_plan: plan,
        expected_status: status,
        expected_period_end: periodEnd,
        status,
        current_period_end: expectedEnd,
      }).catch(() => false)
      if (!rolled) console.error('[admin] extend rollback lost a race for', user.id)
      return c.json({ error: 'Stripe refused the extension, so nothing was extended. Try again, or check the subscription in Stripe.' }, 502)
    }
  }
  await logAdminAction(c.env.DB, c.get('userId'), `subscription_extend:${days}d`, 'user', user.id, periodEnd)
  return c.json({ ok: true, subscription: await getSubscription(c.env.DB, user.id) })
})

// POST /admin/subscriptions/:userId/change-plan { plan } — switch plan (and Stripe price when live).
adminRouter.post('/subscriptions/:userId/change-plan', requireAdminPerm('subscriptions'), async (c) => {
  const userId = c.req.param('userId')
  const body = await c.req.json().catch(() => ({})) as any
  const plan = String(body.plan || '') as PlanKey
  if (!ADMIN_EDITABLE_PLANS.has(plan)) {
    return c.json({ error: 'Invalid plan. Use pro_monthly, pro_annual, or realtor_monthly.' }, 400)
  }
  const loaded = await loadManagedSubscription(c, userId)
  if (loaded.error) return c.json({ error: loaded.error }, loaded.status)
  const { user, sub } = loaded
  if (!sub) return c.json({ error: 'No subscription on this account. Extend or grant access first.' }, 404)
  if (!adminPlanAllowed(user.role, plan)) {
    return c.json({ error: `The ${plan} plan does not belong to a ${user.role} account.` }, 400)
  }
  const storeDenied = adminStoreRefusal(c, sub)
  if (storeDenied) return storeDenied
  const seen = subscriptionSnapshot(sub)
  if (seen.plan === plan && seen.status !== 'canceled') {
    return c.json({ error: SUBSCRIPTION_CONFLICT }, 409)
  }

  // p453 (audit 215): a monthly<->yearly switch must NEVER swap the
  // Stripe price in place — Stripe resets the billing date on an
  // interval change even with no proration, which is the p411
  // free-months bug. Route it through the same deferred schedule the
  // member door uses, and record the pending plan; the local plan
  // flips when the renewal invoice pays. Same-interval changes keep
  // the immediate amount-only swap below, which cannot move dates.
  if (isLive(c.env) && isRealStripeSubId(sub.stripe_subscription_id)
    && PLANS[seen.plan as PlanKey] && PLANS[plan].interval !== PLANS[seen.plan as PlanKey].interval) {
    try {
      const priceId = await ensurePriceId(c.env, c.env.DB, plan)
      const scheduled = await scheduleSubscriptionPriceChange(
        c.env, sub.stripe_subscription_id, priceId, PLANS[plan].interval,
      )
      await setPendingPlanChange(c.env.DB, user.id, plan, scheduled.effectiveAt)
      await logAdminAction(c.env.DB, c.get('userId'), `subscription_change_plan_scheduled:${plan}`, 'user', user.id, scheduled.effectiveAt)
      return c.json({
        ok: true, pending_plan: plan, effective_at: scheduled.effectiveAt,
        subscription: await getSubscription(c.env.DB, user.id),
      })
    } catch (err: any) {
      console.error('[admin] change-plan schedule', err?.message)
      return c.json({ error: err?.message || 'Could not schedule the plan change in Stripe.' }, 502)
    }
  }
  let nextStatus = seen.status === 'canceled' ? 'active' : seen.status
  let nextPeriod = seen.current_period_end
  let nextCancel = seen.cancel_at_period_end
  let touchPeriod = false
  if (isLive(c.env) && isRealStripeSubId(sub.stripe_subscription_id)) {
    try {
      const priceId = await ensurePriceId(c.env, c.env.DB, plan)
      await updateSubscriptionPrice(
        c.env,
        sub.stripe_subscription_id,
        priceId,
        `admin-plan:${sub.stripe_subscription_id}:${seen.plan}:${plan}`,
      )
      const state = await getSubscriptionState(c.env, sub.stripe_subscription_id)
      nextStatus = state.status || nextStatus
      nextPeriod = state.currentPeriodEnd
      nextCancel = state.cancelAtPeriodEnd ? 1 : 0
      touchPeriod = true
    } catch (err: any) {
      console.error('[admin] change-plan stripe', err?.message)
      return c.json({ error: err?.message || 'Could not change plan in Stripe.' }, 502)
    }
  }
  const applied = await applySubscriptionTransitionIfUnchanged(c.env.DB, user.id, seen, {
    plan,
    status: nextStatus,
    cancel_at_period_end: touchPeriod ? nextCancel : undefined,
    current_period_end: nextPeriod,
    touch_period_end: touchPeriod,
  })
  if (!applied) return c.json({ error: SUBSCRIPTION_CONFLICT }, 409)
  await logAdminAction(c.env.DB, c.get('userId'), `subscription_change_plan:${plan}`, 'user', user.id)
  return c.json({ ok: true, subscription: await getSubscription(c.env.DB, user.id) })
})

// POST /admin/subscriptions/:userId/grant { days?, plan? } — complimentary access (no Stripe charge).
adminRouter.post('/subscriptions/:userId/grant', requireAdminPerm('subscriptions'), async (c) => {
  const userId = c.req.param('userId')
  const body = await c.req.json().catch(() => ({})) as any
  const days = Math.round(Number(body.days ?? 365))
  if (!Number.isFinite(days) || days < 1 || days > 3660) {
    return c.json({ error: 'days must be between 1 and 3660.' }, 400)
  }
  const loaded = await loadManagedSubscription(c, userId)
  if (loaded.error) return c.json({ error: loaded.error }, loaded.status)
  const { user, sub } = loaded
  // #249 (Gabriel ruled Dec 19, 2026): homeowners are free — the manual
  // 'homeowner plus' grant is removed. There is no homeowner plan to grant.
  if (user.role === 'homeowner') {
    return c.json({ error: 'Homeowners are free — there is no homeowner plan to grant.' }, 400)
  }
  if (body.plan && !adminPlanAllowed(user.role, String(body.plan))) {
    return c.json({ error: `The ${String(body.plan)} plan does not belong to a ${user.role} account.` }, 400)
  }
  const storeDenied = adminStoreRefusal(c, sub)
  if (storeDenied) return storeDenied
  const plan = (body.plan ? String(body.plan) : planForUserRole(user.role)) as PlanKey

  const periodEnd = addDaysIso(null, days)
  const compId = `sub_stub_comp_${user.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 18) || 'admin'}`
  const previousStripeId = sub?.stripe_subscription_id ?? null
  // The local grant has to win before Stripe is canceled. A stale grant must
  // not replace a newer subscription, and it must not cancel that newer Stripe
  // subscription either. Stripe and D1 still cannot commit together: if the
  // cancel fails, this request puts its own grant back only while that row is
  // still untouched.
  const applied = await grantSubscriptionIfUnchanged(c.env.DB, {
    user_id: user.id,
    plan,
    current_period_end: periodEnd,
    stripe_subscription_id: compId,
    stripe_customer_id: sub?.stripe_customer_id,
    expected: sub ? subscriptionSnapshot(sub) : null,
    expected_stripe_subscription_id: previousStripeId,
  })
  if (!applied) return c.json({ error: SUBSCRIPTION_CONFLICT }, 409)
  if (isLive(c.env) && isRealStripeSubId(previousStripeId)) {
    try {
      await cancelSubscriptionNow(c.env, previousStripeId, `admin-grant-cancel:${previousStripeId}`)
    } catch (err: any) {
      console.error('[admin] grant cancel stripe', err?.message)
      await revertSubscriptionGrantIfUnchanged(c.env.DB, {
        user_id: user.id,
        granted_plan: plan,
        granted_period_end: periodEnd,
        granted_stripe_subscription_id: compId,
        previous: sub ? { ...subscriptionSnapshot(sub), stripe_subscription_id: previousStripeId } : null,
      })
      return c.json({ error: err?.message || 'Could not replace the live Stripe subscription.' }, 502)
    }
  }
  await logAdminAction(c.env.DB, c.get('userId'), `subscription_grant:${days}d:${plan}`, 'user', user.id, periodEnd)
  return c.json({ ok: true, subscription: await getSubscription(c.env.DB, user.id) })
})

// ── Integration API keys (managed at runtime, encrypted at rest) ──
// Values are never returned to the browser — only whether each key is configured and its source.
// ── Admin notification emails (who gets platform alert emails, and which kinds) ──
// Stored in app_config as JSON: [{ email, types: { new_user: true, … } }]. When the
// list is empty, alerts fall back to every admin account's email.
const EMAIL_RE_ADMIN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

adminRouter.get('/notify-emails', requireOneOfAdminPerms('api_keys', 'site_settings'), async (c) => {
  let emails: any[] = []
  try {
    const raw = await getAppConfig(c.env.DB, ADMIN_NOTIFY_CONFIG_KEY)
    if (raw) emails = JSON.parse(raw)
    if (!Array.isArray(emails)) emails = []
  } catch { emails = [] }
  return c.json({ emails, types: ADMIN_NOTIFY_TYPES })
})

adminRouter.post('/notify-emails', requireOneOfAdminPerms('api_keys', 'site_settings'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  if (!Array.isArray(b.emails)) return c.json({ error: 'emails must be a list' }, 400)
  if (b.emails.length > 15) return c.json({ error: 'At most 15 notification emails' }, 400)
  const typeKeys = ADMIN_NOTIFY_TYPES.map((t) => t.key as string)
  const clean = []
  for (const e of b.emails) {
    const email = String(e?.email ?? '').trim().toLowerCase()
    if (!EMAIL_RE_ADMIN.test(email)) return c.json({ error: `Invalid email: ${email || '(empty)'}` }, 400)
    const types: Record<string, boolean> = {}
    for (const k of typeKeys) types[k] = !(e?.types && e.types[k] === false)
    clean.push({ email, types })
  }
  await setAppConfig(c.env.DB, ADMIN_NOTIFY_CONFIG_KEY, JSON.stringify(clean))
  await logAdminAction(c.env.DB, c.get('userId'), 'set_notify_emails', 'config',
    ADMIN_NOTIFY_CONFIG_KEY, clean.map((e) => e.email).join(', '))
  return c.json({ ok: true, emails: clean })
})

adminRouter.get('/api-keys', requireAdminPerm('api_keys'), async (c) => {
  const keys = []
  for (const k of MANAGED_KEYS) {
    const override = await getAppConfig(c.env.DB, configKey(k.name))
    let overrideOk = false
    if (override) {
      try {
        await decryptOverlayValue(c.env, k.name, override)
        overrideOk = true
      } catch { /* unreadable — needs re-save */ }
    }
    const hasValue = overrideOk || !!(c.env as any)[k.name]
    keys.push({
      name: k.name, label: k.label, group: k.group, hint: k.hint, secret: k.secret,
      where: k.where, startsWith: k.startsWith || [],
      configured: hasValue,
      needs_resave: !!override && !overrideOk,
      source: overrideOk ? 'override' : (override && !overrideOk ? 'broken' : (hasValue ? 'env' : 'none')),
    })
  }
  const origin = c.env.PUBLIC_ORIGIN || new URL(c.req.url).origin
  const stripeProbe = await probeStripeConnection(c.env)
  return c.json({
    keys,
    stripe_live: isLive(c.env),
    stripe_mode: stripeMode(c.env),
    stripe_secret_kind: stripeSecretKind(c.env),
    stripe_publishable_kind: stripePublishableKind(c.env),
    stripe_error: stripeProductionBlockReason(c.env),
    stripe_api_ok: stripeProbe.ok,
    stripe_api_livemode: stripeProbe.livemode,
    stripe_api_error: stripeProbe.error || null,
    origin,
    google_redirect_uri: `${origin}/api/auth/google/callback`,
    apple_redirect_uri: `${origin}/api/auth/apple/callback`,
    stripe_webhook_url: `${origin}/api/webhooks/stripe`,
  })
})

// POST /admin/api-keys { name, value } — encrypt + store an override for a managed key.
adminRouter.post('/api-keys', requireAdminPerm('api_keys'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const name = String(b.name || '')
  // Strip messy paste whitespace (newlines/spaces) for secrets; keep spaces only for EMAIL_FROM.
  let value = String(b.value ?? '').trim()
  if (name !== 'EMAIL_FROM') value = value.replace(/\s+/g, '')
  if (!isManagedKey(name)) return c.json({ error: 'Unknown key' }, 400)
  if (!value) return c.json({ error: 'A value is required' }, 400)
  const meta = MANAGED_KEYS.find((k) => k.name === name)
  if (meta?.startsWith?.length) {
    const ok = meta.startsWith.some((p) => value.startsWith(p))
    if (!ok) {
      return c.json({
        error: `That does not look like a valid ${meta.label}. Expected something starting with ${meta.startsWith.join(' or ')}.`,
      }, 400)
    }
  }
  // Production: refuse Stripe test keys so live traffic cannot charge test mode.
  if ((c.env.WORKER_ENV || '').toLowerCase() === 'production') {
    if (name === 'STRIPE_SECRET_KEY' && !value.startsWith('sk_live_')) {
      return c.json({ error: 'Production requires a live Stripe secret key (sk_live_…).' }, 400)
    }
    if (name === 'STRIPE_PUBLISHABLE_KEY' && !value.startsWith('pk_live_')) {
      return c.json({ error: 'Production requires a live Stripe publishable key (pk_live_…).' }, 400)
    }
  }
  if (name === 'EMAIL_FROM' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) {
    return c.json({ error: 'Enter a valid email address (e.g. noreply@yourdomain.com).' }, 400)
  }
  if (name === 'GOOGLE_CLIENT_ID' && !value.includes('apps.googleusercontent.com') && !value.includes('.googleusercontent.com')) {
    return c.json({ error: 'Google Client ID usually ends with .apps.googleusercontent.com' }, 400)
  }
  // Keep Stripe secret/publishable modes aligned (both test or both live).
  if (name === 'STRIPE_SECRET_KEY' || name === 'STRIPE_PUBLISHABLE_KEY') {
    const otherName = name === 'STRIPE_SECRET_KEY' ? 'STRIPE_PUBLISHABLE_KEY' : 'STRIPE_SECRET_KEY'
    const otherOverride = await getAppConfig(c.env.DB, configKey(otherName))
    let otherVal = ''
    if (otherOverride) {
      try { otherVal = await decryptSecret(c.env, otherOverride) } catch { /* ignore */ }
    }
    if (!otherVal) otherVal = String((c.env as any)[otherName] || '')
    if (otherVal) {
      const thisLive = value.includes('_live_')
      const otherLive = otherVal.includes('_live_')
      if (thisLive !== otherLive) {
        return c.json({
          error: `Stripe secret and publishable keys must both be test or both be live. The other key looks like ${otherLive ? 'live' : 'test'} mode.`,
        }, 400)
      }
    }
  }
  await setAppConfig(c.env.DB, configKey(name), await encryptSecret(c.env, value))
  invalidateSecretOverrideCache(c.env)
  // Stripe key rotation invalidates Price ids minted under the previous account.
  if (name === 'STRIPE_SECRET_KEY' || name === 'STRIPE_PUBLISHABLE_KEY') {
    try { await clearCachedStripePrices(c.env.DB) }
    catch (e) { console.error('[admin] clear stripe price cache', e) }
  }
  await logAdminAction(c.env.DB, c.get('userId'), 'set_api_key', 'api_key', name)
  return c.json({ ok: true })
})

// DELETE /admin/api-keys/:name — remove an override (revert to the deployed env/secret value).
adminRouter.delete('/api-keys/:name', requireAdminPerm('api_keys'), async (c) => {
  const name = c.req.param('name')
  if (!isManagedKey(name)) return c.json({ error: 'Unknown key' }, 400)
  await deleteAppConfig(c.env.DB, configKey(name))
  invalidateSecretOverrideCache(c.env)
  await logAdminAction(c.env.DB, c.get('userId'), 'clear_api_key', 'api_key', name)
  return c.json({ ok: true })
})

adminRouter.get('/charities', requireAdminPerm('reports'), async (c) => {
  return c.json({ charities: await listCharities(c.env.DB, c.req.query('status')) })
})

adminRouter.post('/charities', requireAdminPerm('reports'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  if (!String(b.name ?? '').trim()) return c.json({ error: 'Charity name required' }, 400)
  const id = await createCharity(c.env.DB, {
    name: String(b.name).trim(), ein: b.ein ? String(b.ein) : undefined,
    description: b.description ? String(b.description) : undefined,
    website: b.website ? String(b.website) : undefined, nominated_by: c.get('userId'),
  })
  return c.json({ id }, 201)
})

adminRouter.post('/charities/:id/approve', requireAdminPerm('reports'), async (c) => {
  const result = await setCharityStatus(c.env.DB, c.req.param('id'), 'approved', c.get('userId'))
  if (result === 'missing') return c.json({ error: 'Not found' }, 404)
  if (result === 'conflict') return c.json({ error: 'Charity is no longer pending.' }, 409)
  await logAdminAction(c.env.DB, c.get('userId'), 'approve_charity', 'charity', c.req.param('id'))
  return c.json({ ok: true })
})

adminRouter.post('/charities/:id/reject', requireAdminPerm('reports'), async (c) => {
  const result = await setCharityStatus(c.env.DB, c.req.param('id'), 'rejected', c.get('userId'))
  if (result === 'missing') return c.json({ error: 'Not found' }, 404)
  if (result === 'conflict') return c.json({ error: 'Charity is no longer pending.' }, 409)
  await logAdminAction(c.env.DB, c.get('userId'), 'reject_charity', 'charity', c.req.param('id'))
  return c.json({ ok: true })
})

// ── Admin staff (roles / permissions) ─────────────────────────────────────────

adminRouter.get('/me', async (c) => {
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  const row = await getAdminPermissions(c.env.DB, user.id)
  // Owner → all keys. No row / empty grants → no elevated permissions.
  const isOwner = !!row?.is_owner
  const permissions = isOwner
    ? [...ADMIN_PERMISSION_KEYS]
    : parseAdminPermissions(row?.permissions)
  return c.json({
    id: user.id,
    email: user.email,
    full_name: user.full_name,
    title: row?.title || 'Admin',
    is_owner: isOwner,
    permissions,
    permission_keys: ADMIN_PERMISSION_KEYS,
  })
})

adminRouter.get('/admins', requireAdminPerm('admins'), async (c) => {
  return c.json({ admins: await listAdminStaff(c.env.DB), permission_keys: ADMIN_PERMISSION_KEYS })
})

adminRouter.post('/admins', requireAdminPerm('admins'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const email = String(b.email ?? '').trim().toLowerCase()
  const password = String(b.password ?? '')
  const fullName = String(b.full_name ?? '').trim() || 'Admin'
  const title = String(b.title ?? 'Admin').trim() || 'Admin'
  if (!EMAIL_RE_ADMIN_LOGIN.test(email)) return c.json({ error: 'Enter a valid email address.' }, 400)
  if (password.length < 8) return c.json({ error: 'Password must be at least 8 characters.' }, 400)
  if (await getUserByEmailAndRole(c.env.DB, email, 'admin')) {
    return c.json({ error: 'An admin account already exists for that email.' }, 409)
  }
  const perms = Array.isArray(b.permissions)
    ? [...new Set<AdminPermission>(b.permissions.map(String).filter((p: string): p is AdminPermission =>
      (ADMIN_PERMISSION_KEYS as readonly string[]).includes(p)))]
    : []
  if (await adminGrantDenied(c.env.DB, c.get('userId'), perms)) {
    return c.json({ error: 'You can only grant permissions you already hold.' }, 403)
  }
  const { hash, salt } = await hashPassword(password)
  const admin = await createUser(c.env.DB, {
    role: 'admin', email, password_hash: hash, password_salt: salt, full_name: fullName,
  })
  await markEmailVerified(c.env.DB, admin.id)
  await upsertAdminPermissions(c.env.DB, {
    user_id: admin.id, title, permissions: perms, is_owner: false,
  })
  await logAdminAction(c.env.DB, c.get('userId'), 'create_admin', 'user', admin.id, email)
  return c.json({
    admin: {
      id: admin.id, email: admin.email, full_name: admin.full_name, title,
      permissions: perms, is_owner: false, status: 'active',
    },
  }, 201)
})

adminRouter.patch('/admins/:id', requireAdminPerm('admins'), async (c) => {
  const target = await getUserById(c.env.DB, c.req.param('id'))
  if (!target || target.role !== 'admin') return c.json({ error: 'Admin not found' }, 404)
  const existing = await getAdminPermissions(c.env.DB, target.id)
  if (existing?.is_owner && c.get('userId') !== target.id) {
    return c.json({ error: 'Cannot edit the owner admin account permissions here.' }, 403)
  }
  const b = await c.req.json().catch(() => ({})) as any
  const title = b.title !== undefined ? String(b.title).trim() || 'Admin' : (existing?.title || 'Admin')
  const current = existing ? parseAdminPermissions(existing.permissions) : []
  let permissions = current
  if (Array.isArray(b.permissions)) {
    permissions = b.permissions.map(String).filter((p: string): p is AdminPermission =>
      (ADMIN_PERMISSION_KEYS as readonly string[]).includes(p))
    if (adminSelfGrantDenied(c.get('userId'), target.id, !!existing?.is_owner, current, permissions)) {
      return c.json({ error: 'You cannot grant yourself additional permissions.' }, 403)
    }
    const added = permissions.filter((key) => !current.includes(key))
    if (await adminGrantDenied(c.env.DB, c.get('userId'), added)) {
      return c.json({ error: 'You can only grant permissions you already hold.' }, 403)
    }
    if (!Array.isArray(b.expected_permissions)) {
      return c.json({ error: 'expected_permissions must be the permissions currently stored.' }, 400)
    }
    if (!sameAdminPermissionSet(b.expected_permissions, current)) {
      return c.json({ error: 'Staff permissions changed. Refresh and try again.' }, 409)
    }
  }
  const applied = await updateAdminPermissionsIfUnchanged(c.env.DB, {
    user_id: target.id,
    title,
    permissions,
    expected_permissions_json: existing?.permissions ?? '[]',
    is_owner: !!existing?.is_owner,
  })
  if (!applied) return c.json({ error: 'Staff permissions changed. Refresh and try again.' }, 409)
  await logAdminAction(c.env.DB, c.get('userId'), 'update_admin', 'user', target.id, title)
  return c.json({ ok: true })
})

adminRouter.delete('/admins/:id', requireAdminPerm('admins'), async (c) => {
  const target = await getUserById(c.env.DB, c.req.param('id'))
  if (!target || target.role !== 'admin') return c.json({ error: 'Admin not found' }, 404)
  if (target.id === c.get('userId')) return c.json({ error: 'You cannot remove your own admin account.' }, 400)
  const existing = await getAdminPermissions(c.env.DB, target.id)
  if (existing?.is_owner) return c.json({ error: 'The owner admin account cannot be removed.' }, 403)
  const removed = await deactivateAdminAccount(c.env.DB, target.id)
  if (!removed) return c.json({ error: 'Admin account is no longer active.' }, 409)
  await deleteSessionsForUser(c.env.DB, target.id)
  await logAdminAction(c.env.DB, c.get('userId'), 'remove_admin', 'user', target.id, target.email)
  return c.json({ ok: true })
})

// POST /admin/me/password — rotate own password immediately (no email code).
// Any signed-in admin may change their own password; other devices are signed out.
adminRouter.post('/me/password', async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const currentPassword = String(b.current_password ?? '')
  const newPassword = String(b.new_password ?? '')
  const confirmPassword = String(b.confirm_password ?? b.new_password_confirm ?? '')
  if (newPassword.length < 8) {
    return c.json({ error: 'New password must be at least 8 characters.' }, 400)
  }
  if (newPassword !== confirmPassword) {
    return c.json({ error: 'New password and confirmation do not match.' }, 400)
  }
  if (currentPassword === newPassword) {
    return c.json({ error: 'Choose a different password than your current one.' }, 400)
  }
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  if (!(await verifyPassword(currentPassword, user.password_hash, user.password_salt))) {
    return c.json({ error: 'Current password is incorrect.' }, 401)
  }
  const { hash, salt } = await hashPassword(newPassword)
  await setPassword(c.env.DB, user.id, hash, salt)
  const token = readSessionCookie(c)
  if (token) await deleteOtherSessions(c.env.DB, user.id, await hashToken(token))
  else await deleteSessionsForUser(c.env.DB, user.id)
  await logAdminAction(c.env.DB, user.id, 'rotate_password', 'user', user.id)
  return c.json({ ok: true })
})

// Change own admin email/password — requires a code sent to the NEW email (2-step).
adminRouter.post('/me/credentials/request', requireAdminPerm('credentials'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const newEmail = String(b.new_email ?? '').trim().toLowerCase()
  const newPassword = b.new_password != null ? String(b.new_password) : ''
  const currentPassword = String(b.current_password ?? '')
  if (!EMAIL_RE_ADMIN_LOGIN.test(newEmail)) {
    return c.json({ error: 'Enter the email address you want to change this login to.' }, 400)
  }
  if (newPassword && newPassword.length < 6) {
    return c.json({ error: 'New password must be at least 6 characters.' }, 400)
  }
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  if (!(await verifyPassword(currentPassword, user.password_hash, user.password_salt))) {
    return c.json({ error: 'Current password is incorrect.' }, 401)
  }
  if (newEmail !== user.email) {
    const taken = await getUserByEmailAndRole(c.env.DB, newEmail, 'admin')
    if (taken && taken.id !== user.id) {
      return c.json({ error: 'That email is already used by another admin account.' }, 409)
    }
  }
  const code = credentialsCode()
  await createTwofaCode(c.env.DB, {
    user_id: user.id,
    code_hash: await hashToken(code),
    purpose: 'credentials',
    expires_at: expiryIso(10 / 1440), // 10 minutes
  })
  let password_hash: string | null = null
  let password_salt: string | null = null
  if (newPassword) {
    const hashed = await hashPassword(newPassword)
    password_hash = hashed.hash
    password_salt = hashed.salt
  }
  await setAppConfig(c.env.DB, CRED_PENDING_PREFIX + user.id, JSON.stringify({
    new_email: newEmail,
    password_hash,
    password_salt,
    created_at: new Date().toISOString(),
  }))
  const sent = await sendEmail(c.env, codeEmailMessage(
    newEmail,
    code,
    'Confirm your WorkinPros admin login change. Enter this code in the admin portal to finish updating your email'
      + (newPassword ? ' and password' : '') + '.',
  ))
  if (!sent.ok) {
    return c.json({
      error: 'Could not send the verification code to that email. Check EMAIL_FROM / Cloudflare Email Sending.',
    }, 502)
  }
  await logAdminAction(c.env.DB, user.id, 'credentials_request', 'user', user.id, newEmail)
  return c.json({ ok: true, sent_to: newEmail.replace(/(.{2}).+(@.+)/, '$1***$2') })
})

adminRouter.post('/me/credentials/confirm', requireAdminPerm('credentials'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const code = String(b.code ?? '').trim()
  if (!/^\d{6}$/.test(code)) return c.json({ error: 'Enter the 6-digit verification code.' }, 400)
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  const row = await getLatestTwofaCredentialsCode(c.env.DB, user.id)
  if (!row) return c.json({ error: 'Code expired. Request a new one.' }, 400)
  if ((await bumpTwofaAttempts(c.env.DB, row.id)) > 5) {
    await markTwofaUsed(c.env.DB, row.id)
    return c.json({ error: 'Too many attempts. Request a new code.' }, 429)
  }
  if (await hashToken(code) !== row.code_hash) {
    return c.json({ error: 'Incorrect code.' }, 401)
  }
  const raw = await getAppConfig(c.env.DB, CRED_PENDING_PREFIX + user.id)
  if (!raw) return c.json({ error: 'No pending credential change. Start again.' }, 400)
  let pending: { new_email: string; password_hash: string | null; password_salt: string | null }
  try { pending = JSON.parse(raw) } catch {
    return c.json({ error: 'Pending change is invalid. Start again.' }, 400)
  }
  if (!EMAIL_RE_ADMIN_LOGIN.test(pending.new_email)) {
    return c.json({ error: 'Pending email is invalid. Start again.' }, 400)
  }
  // Dec 16: claim the code atomically BEFORE any credential write, so a
  // concurrent replay of the same code can never apply twice.
  if (!(await markTwofaUsed(c.env.DB, row.id))) {
    return c.json({ error: 'Code expired. Request a new one.' }, 400)
  }
  await setUserEmail(c.env.DB, user.id, pending.new_email)
  if (pending.password_hash && pending.password_salt) {
    await setPassword(c.env.DB, user.id, pending.password_hash, pending.password_salt)
  }
  await deleteAppConfig(c.env.DB, CRED_PENDING_PREFIX + user.id)
  await deleteSessionsForUser(c.env.DB, user.id)
  await logAdminAction(c.env.DB, user.id, 'credentials_changed', 'user', user.id, pending.new_email)
  return c.json({
    ok: true,
    email: pending.new_email,
    password_changed: !!(pending.password_hash && pending.password_salt),
    reauth: true,
  })
})

// Dec 16 audit: `users` no longer opens representative/commission money.
const requireRepAdmin = requireAdminPerm('representatives')

adminRouter.get('/representatives', requireRepAdmin, async (c) => {
  const rows = await listAllRepresentatives(c.env.DB)
  const origin = publicOrigin(c.env)
  const out = []
  for (const r of rows) {
    const totals = await representativeCommissionTotals(c.env.DB, r.id)
    out.push({
      ...r,
      referral_url: referralUrl(origin, r.referral_code),
      stripe_status: r.stripe_connect_onboarded_at || (r.stripe_connect_account_id && r.stripe_connect_account_id !== 'acct_stub')
        ? 'Connected' : 'Not Connected',
      month_commission_cents: totals.month_cents,
      lifetime_commission_cents: totals.lifetime_cents,
      pending_commission_cents: totals.pending_cents,
      available_commission_cents: totals.available_cents,
      paid_commission_cents: totals.paid_cents,
    })
  }
  const commission = await resolveAffiliateCommissionCents(c.env.DB)
  return c.json({
    representatives: out,
    affiliate_commission: commission.ok
      ? { amount_cents: commission.amountCents, configured: commission.configured }
      : { amount_cents: null, configured: false, error: commission.error },
  })
})

adminRouter.get('/representatives/commission', requireRepAdmin, async (c) => {
  const commission = await resolveAffiliateCommissionCents(c.env.DB)
  if (!commission.ok) {
    return c.json({ error: commission.error, amount_cents: null, configured: false }, 400)
  }
  return c.json({
    amount_cents: commission.amountCents,
    configured: commission.configured,
    currency: 'usd',
    per: 'qualifying_pro_subscription',
  })
})

adminRouter.put('/representatives/commission', requireRepAdmin, async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const reason = String(b.reason || '').trim()
  if (!reason) return c.json({ error: 'Reason required' }, 400)
  const parsed = parseAffiliateCommissionCents(b.amount_cents)
  if (!parsed.ok) return c.json({ error: parsed.error }, 400)
  const previous = await resolveAffiliateCommissionCents(c.env.DB)
  const saved = await saveAffiliateCommissionCents(c.env.DB, parsed.amountCents)
  if (!saved.ok) return c.json({ error: saved.error }, 400)
  await insertRepresentativeAudit(c.env.DB, {
    adminId: c.get('userId'),
    action: 'set_affiliate_commission',
    reason,
    previousValue: previous.ok ? String(previous.amountCents) : null,
    newValue: String(saved.amountCents),
  })
  await logAdminAction(c.env.DB, c.get('userId'), 'set_affiliate_commission', 'app_config', 'affiliate_commission_cents', reason)
  return c.json({
    ok: true,
    amount_cents: saved.amountCents,
    configured: true,
    currency: 'usd',
    per: 'qualifying_pro_subscription',
  })
})

adminRouter.post('/representatives', requireRepAdmin, async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const email = String(b.email ?? '').trim().toLowerCase()
  const fullName = String(b.full_name ?? '').trim()
  const password = String(b.password ?? '')
  if (!EMAIL_RE_ADMIN_LOGIN.test(email)) return c.json({ error: 'Valid email required' }, 400)
  if (!fullName) return c.json({ error: 'Name required' }, 400)
  if (password.length < 8) return c.json({ error: 'Password must be at least 8 characters' }, 400)
  if (await getUserByEmailAndRole(c.env.DB, email, 'representative')) {
    return c.json({ error: 'An affiliate already exists for that email' }, 409)
  }
  const { hash, salt } = await hashPassword(password)
  const user = await createUser(c.env.DB, {
    role: 'representative', email, password_hash: hash, password_salt: salt, full_name: fullName,
    phone: b.phone ? String(b.phone) : null,
  })
  const acceptedAt = new Date().toISOString()
  await c.env.DB.prepare(
    `UPDATE users SET email_verified_at = ?, terms_accepted_at = ?, terms_version = ?,
       privacy_accepted_at = ?, privacy_version = ?, updated_at = ? WHERE id = ?`,
  ).bind(acceptedAt, acceptedAt, '2026-08-11', acceptedAt, '2026-08-11', acceptedAt, user.id).run()
  const code = await uniqueRepresentativeCode(c.env.DB, generateReferralCode)
  await insertRepresentative(c.env.DB, user.id, code)
  await logAdminAction(c.env.DB, c.get('userId'), 'create_representative', 'user', user.id, email)
  await insertRepresentativeAudit(c.env.DB, {
    adminId: c.get('userId'), action: 'create_representative', reason: String(b.reason || 'Admin created WorkinPros Affiliate'),
    representativeId: user.id, newValue: code,
  })
  return c.json({
    ok: true,
    representative: {
      id: user.id, email, full_name: fullName, referral_code: code,
      referral_url: referralUrl(publicOrigin(c.env), code),
    },
  }, 201)
})

adminRouter.get('/representatives/:id', requireRepAdmin, async (c) => {
  const id = c.req.param('id')
  const user = await getUserById(c.env.DB, id)
  const rep = await getRepresentativeByUserId(c.env.DB, id)
  if (!user || !rep || user.role !== 'representative') return c.json({ error: 'Not found' }, 404)
  const referrals = await listRepresentativeReferrals(c.env.DB, id)
  const commissions = await listRepresentativeCommissions(c.env.DB, id)
  const totals = await representativeCommissionTotals(c.env.DB, id)
  return c.json({
    representative: {
      id, email: user.email, full_name: user.full_name, status: user.status,
      referral_code: rep.referral_code,
      referral_url: referralUrl(publicOrigin(c.env), rep.referral_code),
      rep_status: rep.status,
      stripe_connect_account_id: rep.stripe_connect_account_id,
      stripe_status: rep.stripe_connect_onboarded_at ? 'Connected' : 'Not Connected',
    },
    totals,
    referrals: referrals.map((r) => ({
      ...r,
      membership: r.referred_role === 'pro' ? membershipFromSubscription(r.subscription_status) : 'NONE',
    })),
    commissions,
  })
})

adminRouter.get('/representatives/:id/qr', requireRepAdmin, async (c) => {
  const rep = await getRepresentativeByUserId(c.env.DB, c.req.param('id'))
  if (!rep) return c.json({ error: 'Not found' }, 404)
  const svg = qrSvg(referralUrl(publicOrigin(c.env), rep.referral_code))
  return new Response(svg, { headers: { 'Content-Type': 'image/svg+xml; charset=utf-8' } })
})

adminRouter.post('/representatives/:id/disable', requireRepAdmin, async (c) => {
  const id = c.req.param('id')
  const b = await c.req.json().catch(() => ({})) as any
  const reason = String(b.reason || '').trim()
  if (!reason) return c.json({ error: 'Reason required' }, 400)
  const changed = await disableRepresentativeIfActive(c.env.DB, id)
  if (changed === 'missing') return c.json({ error: 'Not found' }, 404)
  if (changed === 'conflict') return c.json({ error: 'Affiliate is not active.' }, 409)
  await insertRepresentativeAudit(c.env.DB, {
    adminId: c.get('userId'), action: 'disable_representative', reason,
    representativeId: id, previousValue: 'active', newValue: 'disabled',
  })
  await logAdminAction(c.env.DB, c.get('userId'), 'disable_representative', 'user', id, reason)
  return c.json({ ok: true })
})

adminRouter.post('/representatives/:id/enable', requireRepAdmin, async (c) => {
  const id = c.req.param('id')
  const b = await c.req.json().catch(() => ({})) as any
  const reason = String(b.reason || '').trim()
  if (!reason) return c.json({ error: 'Reason required' }, 400)
  const changed = await enableRepresentativeIfDisabled(c.env.DB, id)
  if (changed === 'missing') return c.json({ error: 'Not found' }, 404)
  if (changed === 'not_suspended') {
    return c.json({ error: 'This affiliate account is not suspended.' }, 409)
  }
  if (changed === 'conflict') return c.json({ error: 'Affiliate is not disabled.' }, 409)
  await insertRepresentativeAudit(c.env.DB, {
    adminId: c.get('userId'), action: 'enable_representative', reason,
    representativeId: id, previousValue: 'disabled', newValue: 'active',
  })
  await logAdminAction(c.env.DB, c.get('userId'), 'enable_representative', 'user', id, reason)
  return c.json({ ok: true })
})

adminRouter.patch('/representatives/:id', requireRepAdmin, async (c) => {
  const id = c.req.param('id')
  const user = await getUserById(c.env.DB, id)
  const rep = await getRepresentativeByUserId(c.env.DB, id)
  if (!user || !rep || user.role !== 'representative') return c.json({ error: 'Not found' }, 404)
  const b = await c.req.json().catch(() => ({})) as any
  const reason = String(b.reason || '').trim()
    if (!reason) return c.json({ error: 'Reason required for affiliate edits' }, 400)
  const previous = JSON.stringify({ email: user.email, full_name: user.full_name })
  const fullName = b.full_name != null ? String(b.full_name).trim() : ''
  if (fullName) await updateUserProfile(c.env.DB, id, { full_name: fullName })
  if (b.email) {
    const email = String(b.email).trim().toLowerCase()
    if (!EMAIL_RE_ADMIN_LOGIN.test(email)) return c.json({ error: 'Valid email required' }, 400)
    const clash = await getUserByEmailAndRole(c.env.DB, email, 'representative')
    if (clash && clash.id !== id) return c.json({ error: 'An affiliate already exists for that email' }, 409)
    await setUserEmail(c.env.DB, id, email)
  }
  if (b.password) {
    const password = String(b.password)
    if (password.length < 8) return c.json({ error: 'Password must be at least 8 characters' }, 400)
    const { hash, salt } = await hashPassword(password)
    await setPassword(c.env.DB, id, hash, salt)
  }
  const next = await getUserById(c.env.DB, id)
  await insertRepresentativeAudit(c.env.DB, {
    adminId: c.get('userId'), action: 'edit_representative', reason, representativeId: id,
    previousValue: previous,
    newValue: JSON.stringify({ email: next?.email, full_name: next?.full_name }),
  })
  await logAdminAction(c.env.DB, c.get('userId'), 'edit_representative', 'user', id, reason)
  return c.json({ ok: true })
})

adminRouter.post('/users/:id/representative', requireRepAdmin, async (c) => {
  const userId = c.req.param('id')
  const b = await c.req.json().catch(() => ({})) as any
  const reason = String(b.reason || '').trim()
  if (!reason) return c.json({ error: 'Reason required for attribution changes' }, 400)
  const representativeId = b.representative_id ? String(b.representative_id) : null
  if (representativeId) {
    const rep = await getRepresentativeByUserId(c.env.DB, representativeId)
    if (!rep) return c.json({ error: 'Affiliate not found' }, 404)
    const repUser = await getUserById(c.env.DB, representativeId)
    if (!affiliateEarnsCommissions({
      representativeStatus: rep.status,
      userRole: repUser?.role,
      userStatus: repUser?.status,
    })) {
      return c.json({ error: 'That affiliate cannot receive referrals.' }, 409)
    }
  }
  const result = await adminSetUserRepresentative(c.env.DB, userId, representativeId)
  if (!result.ok) {
    if (result.reason === 'missing') return c.json({ error: 'Not found' }, 404)
    if (result.reason === 'conflict') {
      return c.json({ error: 'Attribution changed. Refresh and try again.' }, 409)
    }
    return c.json({ error: 'Attribution only applies to homeowner, pro, and realtor accounts.' }, 409)
  }
  await insertRepresentativeAudit(c.env.DB, {
    adminId: c.get('userId'), action: 'reattribute', reason,
    representativeId, referredUserId: userId,
    previousValue: result.previous, newValue: representativeId,
  })
  await logAdminAction(c.env.DB, c.get('userId'), 'reattribute_referral', 'user', userId, reason)
  return c.json({ ok: true, previous: result.previous, representative_id: representativeId })
})

adminRouter.get('/commissions', requireRepAdmin, async (c) => {
  return c.json({ commissions: await adminListCommissions(c.env.DB), audit: await listRepresentativeAudit(c.env.DB) })
})

adminRouter.post('/commissions/:id/adjust', requireRepAdmin, async (c) => {
  const row = await getCommissionById(c.env.DB, c.req.param('id'))
  if (!row) return c.json({ error: 'Not found' }, 404)
  const b = await c.req.json().catch(() => ({})) as any
  const reason = String(b.reason || '').trim()
  if (!reason) return c.json({ error: 'Reason required' }, 400)
  const amount = Math.round(Number(b.amount_cents))
  const expected = Math.round(Number(b.expected_amount_cents))
  if (!Number.isInteger(amount) || amount < 0 || amount > 100000) return c.json({ error: 'amount_cents must be between 0 and 100000' }, 400)
  if (!Number.isInteger(expected) || expected < 0) {
    return c.json({ error: 'expected_amount_cents must be the amount currently stored.' }, 400)
  }
  const applied = await adjustCommissionAmountIfUnchanged(c.env.DB, row.id, amount, expected)
  if (!applied) {
    const again = await getCommissionById(c.env.DB, row.id)
    if (!again) return c.json({ error: 'Not found' }, 404)
    if (!['pending', 'available', 'failed'].includes(again.status)) {
      return c.json({ error: 'A paid, processing, or reversed commission cannot be rewritten.' }, 409)
    }
    return c.json({ error: 'Commission amount changed. Refresh and try again.' }, 409)
  }
  await insertRepresentativeAudit(c.env.DB, {
    adminId: c.get('userId'), action: 'adjust_commission', reason, commissionId: row.id,
    representativeId: row.representative_id, previousValue: String(expected), newValue: String(amount),
  })
  return c.json({ ok: true })
})

adminRouter.post('/commissions/:id/reverse', requireRepAdmin, async (c) => {
  const row = await getCommissionById(c.env.DB, c.req.param('id'))
  if (!row) return c.json({ error: 'Not found' }, 404)
  const b = await c.req.json().catch(() => ({})) as any
  const reason = String(b.reason || '').trim()
  if (!reason) return c.json({ error: 'Reason required' }, 400)
  const reversed = await reverseCommissionForInvoice(c.env, row.stripe_invoice_id, row.stripe_payment_intent_id)
  const again = await getCommissionById(c.env.DB, row.id)
  if (!again) return c.json({ error: 'Not found' }, 404)
  if (again.status === 'paid') {
    if (!reversed) {
      return c.json({ error: 'This payout was already recorded. The completed payout stays intact.' }, 409)
    }
    await insertRepresentativeAudit(c.env.DB, {
      adminId: c.get('userId'), action: 'refund_after_payout', reason, commissionId: row.id,
      representativeId: row.representative_id, previousValue: 'paid', newValue: 'paid',
    })
    return c.json({ ok: true, payout_left_intact: true })
  }
  if (!reversed) {
    if (again.status === 'failed') {
      return c.json({ error: again.failed_reason || 'Transfer reversal failed. The commission was not reversed.' }, 502)
    }
    return c.json({ error: 'Commission can no longer be reversed.' }, 409)
  }
  await insertRepresentativeAudit(c.env.DB, {
    adminId: c.get('userId'), action: 'reverse_commission', reason, commissionId: row.id,
    representativeId: row.representative_id, previousValue: row.status, newValue: 'reversed',
  })
  return c.json({ ok: true })
})

adminRouter.post('/commissions/manual', requireRepAdmin, async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const reason = String(b.reason || '').trim()
  if (!reason) return c.json({ error: 'Reason required' }, 400)
  const representativeId = String(b.representative_id || '')
  const providerId = String(b.service_provider_id || '')
  const setting = await resolveAffiliateCommissionCents(c.env.DB)
  if (!setting.ok) return c.json({ error: setting.error }, 400)
  const amount = setting.amountCents
  const rep = await getRepresentativeByUserId(c.env.DB, representativeId)
  const provider = await getUserById(c.env.DB, providerId)
  if (!rep || !provider) return c.json({ error: 'Affiliate and service provider required' }, 400)
  const repUser = await getUserById(c.env.DB, representativeId)
  if (!affiliateEarnsCommissions({
    representativeStatus: rep.status, userRole: repUser?.role, userStatus: repUser?.status,
  })) return c.json({ error: 'That affiliate cannot receive commissions.' }, 409)
  if ((provider.role !== 'pro' && provider.role !== 'realtor') || provider.status !== 'active') {
    return c.json({ error: 'Service provider must be an active Pro or Realtor.' }, 409)
  }
  if (provider.referred_by_representative_id !== representativeId) {
    return c.json({ error: 'That provider is not attributed to this affiliate.' }, 409)
  }
  // A caller-supplied idempotency key makes a retry the same commission.
  const idem = String(b.idempotency_key ?? '').trim().slice(0, 80)
  const invoiceId = idem && /^[A-Za-z0-9_-]+$/.test(idem)
    ? `manual_${representativeId}_${providerId}_${idem}`
    : `manual_${crypto.randomUUID()}`
  const id = await insertCommission(c.env.DB, {
    representativeId, serviceProviderId: providerId, stripeInvoiceId: invoiceId,
    amountCents: amount, platformAmountCents: 0, status: 'pending',
  })
  if (!id) return c.json({ error: 'Could not record that commission.' }, 409)
  await insertRepresentativeAudit(c.env.DB, {
    adminId: c.get('userId'), action: 'manual_commission', reason, commissionId: id,
    representativeId, referredUserId: providerId, newValue: String(amount),
  })
  return c.json({ ok: true, id })
})
