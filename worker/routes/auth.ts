// Module 1 — Accounts, roles & authentication.

import { Hono } from 'hono'
import type { Env, Role, Vars } from '../types'
import { toPublicUser } from '../types'
import { hashPassword, verifyPassword, dummyVerify } from '../auth/password'
import { passwordPolicyError } from '../auth/passwordPolicy'
import {
  generateToken, hashToken, expiryIso, setSessionCookie, clearSessionCookie, readSessionCookie, readSessionToken, readBearerToken, withMobileSession, cookieSecure,
} from '../auth/session'
import { oauthLoginNext, safeRelativeNext } from '../auth/safeNext'
import { sessionGuard } from '../middleware/sessionGuard'
import { rateLimit } from '../middleware/rateLimit'
import { csrfRequestAllowed } from '../middleware/csrf'
import {
  sendEmail, verifyEmailMessage, resetPasswordMessage, signupRecoveryMessage,
  codeEmailMessage, actionEmail, type SendEmailResult,
} from '../services/email'
import { alertAdmins } from '../services/notify'
import { createNotification } from '../services/notify'
import { generateReferralCode, isAffiliateSelfReferral, isPublicRegisterRole } from '../services/representative'
import { ensureAffiliatePortal } from '../services/affiliatePortal'
import { signupRoleForAffiliateReferral } from '../services/affiliateSignupRole'
import {
  ROLE_TICKET_COOKIE, accountsFromSiblings, buildAppleRoleHandoff, buildGoogleRoleHandoff,
  peekGoogleRoleTicket, planGoogleCallback,
  presentedRoleTicket, takeGoogleRoleTicket, ticketFailureMessage, userIdForTicketRole,
} from '../services/googleRoleTicket'
import { readRepCookie } from './representative'
import {
  googleConfigured, nativeGoogleConfigured, buildAuthUrl, exchangeCode, fetchProfile, verifyGoogleIdToken,
} from '../auth/google'
import { readGoogleState, signGoogleState } from '../auth/googleState'
import { agePromiseError } from '../auth/agePromise'
import { getLoginLockUntil, recordLoginFailure, clearLoginFailures } from '../auth/loginLockout'
import {
  appleNativeConfigured, appleWebConfigured, buildAppleAuthUrl, parseAppleFullName, parseAppleUserForm,
  readAppleState, signAppleState, verifyAppleIdentityToken,
} from '../auth/apple'
import { resolveAppleAccount } from '../auth/appleAccount'
import { acceptedLegalVersion, LEGAL_VERSION_PREVIOUS } from '../auth/legalVersion'
import { accountCanLogin, pickAccountFromSiblings } from '../auth/pickLoginAccount'
import {
  getUserByEmail, getUserById, createUser, countUsers, updateUserProfile, markEmailVerified,
  getTempLoginExpiry, purgeExpiredTempLogins, BLOCKED_DEMO_LOGIN_EMAILS,
  setPassword, createSession, rotateSession, deletePushToken, deleteSessionByTokenHash, createEmailToken, consumeEmailToken,
  invalidateEmailTokens,
  setAuthProvider, listSessionsForUser, deleteOtherSessions, deleteSessionsForUser,
  setTwofaEnabled, createTwofaCode, getTwofaByTokenHash, getLatestTwofaEnableCode, getLatestTwofaCredentialsCode,
  bumpTwofaAttempts, markTwofaUsed, updateTwofaCodeHash, upsertSubscription,
  listUsersByEmail, getUserByEmailAndRole, latestSessionUserId,
  createSignupCode, claimSignupCodeSend, releaseSignupCodeClaim, activateSignupCode,
  getVerifiedSignupProofForHeldSignup,
  claimRateLimitBucket, getLatestSignupCode, bumpSignupAttempts, markSignupVerified,
  getVerifiedSignupByTokenHash, consumeSignupCode, getSubscriptionByStripeId,
  getProProfile, logSecurityEvent, upsertAdminPermissions,
  attributeSignupToRepresentative, getRepresentativeByCode, getRepresentativeByUserId,
  insertRepresentative, uniqueRepresentativeCode,
  getUserByAppleSub, setAppleSub,
} from '../db/queries'
import { geocode } from '../services/geocode'
import { mergeCategoryLists } from '../services/leadCategories'
import {
  PLANS, type PlanKey, isLive, isProductionEnv,
  createCheckout, ensurePriceId, getSignupCheckoutResult, stripePriceMatchesPlan,
  expireCheckoutSession,
} from '../services/stripe'
import { markNewProSignupPaymentRequired, releaseProSignupPaymentIfEntitled, shouldMintDevSubscription, unpaidNewProBillingPath } from '../services/proSignupPayment'
import { APPLE_OTHER_ACCOUNT_ERROR, appleSubscriptionBelongsToAnother, resolveAppleTransaction, type AppleTxn } from '../services/appleTransactions'
import { GOOGLE_OTHER_ACCOUNT_ERROR, googleSubscriptionBelongsToAnother, resolveGoogleTransaction, type GoogleTxn } from '../services/googleTransactions'
import { getPaymentPeriodByExternalPaymentId } from '../db/queries'
import { applyPaidPeriod, recordStripePaidPeriod } from '../services/subscriptionEvents'
import { processPaidInvoiceForRepresentative } from '../services/repCommission'
import { publicOrigin } from '../services/origin'
import { assertSignupsOpen } from '../services/siteSettings'
import { log } from '../services/log'
import { holdPaidSignup } from '../services/pendingSignup'
import { deletePersonAccount } from '../services/accountDeletion'

// Device/IP captured on each new session for the Active Sessions settings view.
function sessionMeta(c: any) {
  return { userAgent: c.req.header('User-Agent') ?? null, ip: c.req.header('CF-Connecting-IP') ?? null }
}

// Dec 13 portal switch: the app hands its stored Expo push token to
// the switch/add-role request itself (the logout precedent), so the
// device row moves in the same batch that rotates the session
// instead of a separate DELETE /devices round trip first. Only an
// Expo-shaped token on a phone platform is accepted; anything else
// (the website sends nothing) rotates the session alone.
function pushHandoffFrom(body: any): { pushToken?: string; pushPlatform?: 'ios' | 'android' } {
  const token = typeof body?.push_token === 'string' ? body.push_token.trim() : ''
  const platform = body?.push_platform
  if (token.length > 200 || !/^ExponentPushToken\[[^\[\]]+\]$/.test(token)) return {}
  if (platform !== 'ios' && platform !== 'android') return {}
  return { pushToken: token, pushPlatform: platform }
}

function planForRole(role: string): PlanKey {
  return role === 'realtor' ? 'realtor_monthly' : 'pro_monthly'
}

const SWITCH_ROLES: Role[] = ['homeowner', 'pro', 'realtor', 'representative']
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

/** Shared gate for password login, 2FA completion, and Google OAuth. */
async function assertAccountMayLogin(
  env: Env,
  user: { id: string; email: string; status: string },
): Promise<string | null> {
  if (user.status === 'banned' || user.status === 'suspended') {
    return `Account ${user.status}. Contact support.`
  }
  if (user.status === 'deactivated') {
    return 'This account has been deactivated.'
  }
  const isProd = (env.WORKER_ENV || '').toLowerCase() === 'production'
  // Time-boxed walkthrough accounts (temp_logins) are allowed until expires_at —
  // even in production. Permanent seeded demos stay blocked below.
  const tempExpiry = await getTempLoginExpiry(env.DB, user.id)
  if (tempExpiry) {
    if (tempExpiry < new Date().toISOString()) {
      await purgeExpiredTempLogins(env.DB)
      return 'This temporary login has expired and been removed.'
    }
    return null
  }
  if (isProd && BLOCKED_DEMO_LOGIN_EMAILS.has(user.email.toLowerCase())) {
    return 'This demo account is disabled in production.'
  }
  return null
}

function baseUrl(c: any): string {
  // Prefer PUBLIC_ORIGIN so email/OAuth links stay on the canonical domain.
  return publicOrigin(c.env, c.req.url)
}

const OAUTH_STATE_COOKIE = 'pp_oauth_state'
const OAUTH_NEXT_COOKIE = 'pp_oauth_next'
const OAUTH_REF_COOKIE = 'pp_oauth_ref'
const OAUTH_LEGAL_COOKIE = 'pp_oauth_legal'
const PENDING_SIGNUP_COOKIE = 'wp_pending_signup'
/** Web social signups carry the held token only in an HttpOnly cookie. */
function signupTokenFrom(c: any, body: any): string {
  const raw = String(body?.signup_token ?? '')
  if (raw && raw !== '__cookie__') return raw
  return readNamedCookie(c, PENDING_SIGNUP_COOKIE) || ''
}
function setPendingSignupCookie(c: any, token: string): void {
  const secure = cookieSecure(c)
  c.header('Set-Cookie',
    `${PENDING_SIGNUP_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secure ? '; Secure' : ''}`,
    { append: true })
}
const DASHBOARD: Record<string, string> = {
  homeowner: '/property-owner-dashboard', pro: '/dashboard',
  realtor: '/realtor-dashboard', admin: '/admin-dashboard',
  representative: '/affiliate-dashboard',
}

export const authRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

async function maybeAttributeRepresentative(
  env: Env,
  c: { req: { header: (n: string) => string | undefined } },
  user: { id: string; role: Role; email?: string | null; referred_by_representative_id?: string | null },
  bodyCode?: string,
): Promise<void> {
  if (user.role === 'admin' || user.role === 'representative') return
  const fromBody = String(bodyCode || '').trim()
  const fromCookie = readRepCookie(c.req.header('Cookie')) || ''
  const code = fromBody || fromCookie
  if (!code) return
  const rep = await getRepresentativeByCode(env.DB, code)
  if (!rep || rep.status !== 'active' || rep.user_status !== 'active') return
  if (isAffiliateSelfReferral(user, rep)) return
  await attributeSignupToRepresentative(env.DB, {
    representativeId: rep.user_id,
    userId: user.id,
    referralCode: rep.referral_code,
    role: user.role,
  })
}

// Phone must be a real US number (10 digits, optionally with a leading 1).
function validPhone(raw: unknown): string | null {
  const s = String(raw ?? '').trim()
  const digits = s.replace(/\D/g, '')
  if (digits.length === 10) return s
  if (digits.length === 11 && digits.startsWith('1')) return s
  return null
}

// POST /auth/register — requires a signup_token from /auth/verify-signup-code, proving
// the visitor owns the email BEFORE the account exists (so accounts start verified).
authRouter.post('/register', rateLimit({ max: 5, windowMs: 60_000, key: 'register' }), async (c) => {
  const body = await c.req.json().catch(() => null) as any
  if (!body) return c.json({ error: 'Invalid request body' }, 400)

  const signupBlocked = await assertSignupsOpen(c.env.DB)
  if (signupBlocked) return c.json({ error: signupBlocked }, 403)

  let role = body.role as Role
  const email = String(body.email ?? '').trim().toLowerCase()
  const password = String(body.password ?? '')

  if (!isPublicRegisterRole(role)) return c.json({ error: 'Invalid role' }, 400)
  // A valid affiliate referral cannot be kept on another role. The submitted
  // code wins over a stale pp_rep cookie. Invalid codes do not change the request.
  role = await signupRoleForAffiliateReferral(c.env.DB, role, [
    body.representative_code, body.referral_code,
  ], readRepCookie(c.req.header('Cookie'))) as Role
  if (!EMAIL_RE.test(email)) return c.json({ error: 'Invalid email address' }, 400)
  const pwErr = passwordPolicyError(password)
  if (pwErr) return c.json({ error: pwErr }, 400)
  const legalVersion = acceptedLegalVersion(body.legal_version)
  if (body.accept_terms !== true || !legalVersion) {
    return c.json({ error: 'You must accept the current Terms of Service and Privacy Policy.' }, 400)
  }
  // The signup checkbox is "I am 18+ and accept…"; an explicit age_18
  // false can never ride along with it.
  // #71: the promise must be sent explicitly (combined checkbox or
  // age_18 itself); an explicit false never rides along.
  const ageErr71 = agePromiseError(body)
  if (ageErr71) return c.json({ error: ageErr71 }, 400)
  if (role === 'realtor' && body.attest_authorized !== true) {
    return c.json({ error: 'Please confirm you are legally authorized to provide real estate services in your service areas.' }, 400)
  }
  const phone = validPhone(body.phone)
  if (!phone) return c.json({ error: 'A valid 10-digit phone number is required' }, 400)

  // Public signup requires a brand-new email. Existing users (any role) add portals
  // from inside their account instead (/auth/add-role), which skips this path.
  if ((await listUsersByEmail(c.env.DB, email)).length > 0) {
    return c.json({ error: 'Email already in use — log in instead. You can add another portal from your dashboard.' }, 409)
  }

  // The email must have been verified with the emailed 6-digit code.
  const signupToken = String(body.signup_token ?? '')
  const proof = signupToken
    ? await getVerifiedSignupByTokenHash(c.env.DB, await hashToken(signupToken))
    : null
  if (!proof || proof.email !== email) {
    return c.json({ error: 'Please verify your email first — we sent a 6-digit code to your inbox.', code_required: true }, 403)
  }

  // Dec 16: pay-at-signup is a backend invariant, not a client flag.
  // EVERY new Pro/Realtor is held here and NO account is created;
  // POST /auth/complete-signup creates it only after verified payment.
  if (role === 'pro' || role === 'realtor') {
    const { hash, salt } = await hashPassword(password)
    const heldAddress = body.address ? String(body.address) : null
    const heldPoint = heldAddress ? await geocode(c.env, heldAddress) : null
    const tokenHash = await hashToken(signupToken)
    const priorHeld = await c.env.DB.prepare('SELECT apple_link_token FROM pending_signups WHERE email = ?').bind(email).first<any>()
    await c.env.DB.prepare('DELETE FROM pending_signups WHERE email = ?').bind(email).run()
    // Reuse the previous attempt's link token: if a first try died after the
    // Apple purchase but before completion, the restored purchase still
    // carries this token and must match this signup.
    const appleLinkToken = priorHeld?.apple_link_token || crypto.randomUUID()
    await c.env.DB.prepare(
      `INSERT INTO pending_signups
         (id, email, token_hash, role, full_name, phone, password_hash, password_salt, address, lat, lng, referral_code, representative_code, created_at, expires_at, apple_link_token, attested_authorized, legal_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      'pending_' + tokenHash.slice(0, 24), email, tokenHash, role,
      String(body.full_name ?? body.name ?? '').trim(), phone,
      hash, salt, heldAddress, heldPoint?.lat ?? null, heldPoint?.lng ?? null,
      body.referral_code ? String(body.referral_code) : null,
      body.representative_code ? String(body.representative_code) : null,
      new Date().toISOString(), expiryIso(1), appleLinkToken,
      role === 'realtor' ? 1 : 0, legalVersion,
    ).run()
    return c.json({ pending_payment: true, role, apple_link_token: appleLinkToken }, 200)
  }

  await consumeSignupCode(c.env.DB, proof.id)

  const { hash, salt } = await hashPassword(password)
  const address = body.address ? String(body.address) : null
  const point = address ? await geocode(c.env, address) : null

  const user = await createUser(c.env.DB, {
    role, email, password_hash: hash, password_salt: salt,
    full_name: String(body.full_name ?? body.name ?? '').trim(),
    phone,
    address, lat: point?.lat ?? null, lng: point?.lng ?? null,
  })
  const acceptedAt = new Date().toISOString()
  await c.env.DB.prepare(
    `UPDATE users
     SET terms_accepted_at = ?, terms_version = ?,
         privacy_accepted_at = ?, privacy_version = ?, age_18_attested_at = COALESCE(age_18_attested_at, ?), updated_at = ?
     WHERE id = ?`,
  ).bind(acceptedAt, legalVersion, acceptedAt, legalVersion, acceptedAt, acceptedAt, user.id).run()
  if ((role as Role) === 'realtor') {
    await c.env.DB.prepare('UPDATE users SET authorized_attested_at = ? WHERE id = ?').bind(acceptedAt, user.id).run()
  }
  // The signup code already proved they own this inbox. (Reflected in the response
  // snapshot too, so the client sees email_verified: true immediately.)
  await markEmailVerified(c.env.DB, user.id)
  user.email_verified_at = new Date().toISOString()

  // Role-specific profile fields captured at signup.
  if ((role as Role) === 'pro') {
    await c.env.DB.prepare(
      `UPDATE pro_profiles SET business_name = ?, categories = ?, service_area_zip = ?, contact = ?
       WHERE user_id = ?`,
    ).bind(
      String(body.business_name ?? ''),
      JSON.stringify(Array.isArray(body.categories) ? body.categories : []),
      body.service_area_zip ? String(body.service_area_zip) : null,
      body.contact ? String(body.contact) : email,
      user.id,
    ).run()
  } else if ((role as Role) === 'realtor') {
    await c.env.DB.prepare(
      `UPDATE realtor_profiles SET brokerage = ?, contact = ? WHERE user_id = ?`,
    ).bind(String(body.brokerage ?? ''), body.contact ? String(body.contact) : email, user.id).run()
  } else if (role === 'representative') {
    const code = await uniqueRepresentativeCode(c.env.DB, generateReferralCode)
    await insertRepresentative(c.env.DB, user.id, code)
  }
  // Phase 1: every account gets an affiliate portal — no separate affiliate signup.
  await ensureAffiliatePortal(c.env.DB, user.id)

  await maybeAttributeRepresentative(c.env, c, user, body.representative_code || body.referral_code)
  await markNewProSignupPaymentRequired(c.env.DB, user)

  // Local/dev stub only for realtors. New pros stay unpaid until they finish the
  // existing billing step (stub-activate locally, Stripe when live). Production
  // never auto-activates either role.
  if (shouldMintDevSubscription(role, c.env)) {
    const plan = planForRole(role)
    const periodEnd = new Date(Date.now() + (PLANS[plan].interval === 'year' ? 365 : 30) * 86_400_000).toISOString()
    const stubSubId = 'sub_stub_' + user.id.slice(0, 8)
    await upsertSubscription(c.env.DB, {
      user_id: user.id, plan, status: 'active', stripe_customer_id: 'cus_stub',
      stripe_subscription_id: stubSubId, current_period_end: periodEnd,
    })
  }

  // Log the user in immediately (their email was verified by the signup code).
  const session = generateToken()
  const expiresAt = expiryIso()
  await createSession(c.env.DB, user.id, await hashToken(session), expiresAt, sessionMeta(c))
  setSessionCookie(c, session, user.role)

  // Alert the configured admin notification emails about the signup (never blocks it).
  await alertAdmins(c.env, 'new_user', `New ${role} signup — ${user.full_name || email}`,
    `${user.full_name || 'A new user'} just created a ${role} account.\n\nEmail: ${email}\n` +
    (body.phone ? `Phone: ${body.phone}\n` : '') +
    `\nSee them in the admin portal → Users tab.`)

  return c.json(withMobileSession(c, { user: toPublicUser(user), email_verified: true }, session), 201)
})

// POST /auth/signup-checkout { signup_token, plan } — start Stripe Checkout for a
// HELD signup (no account exists yet). The session carries the pending signup id
// in its metadata; /auth/complete-signup verifies it with Stripe before creating
// anything. Stub mode bounces straight back, like /billing/subscribe does.
authRouter.post('/signup-checkout', rateLimit({ max: 5, windowMs: 60_000, key: 'signup-checkout' }), async (c) => {
  const body = await c.req.json().catch(() => null) as any
  if (!body) return c.json({ error: 'Invalid request body' }, 400)
  const signupBlocked = await assertSignupsOpen(c.env.DB)
  if (signupBlocked) return c.json({ error: signupBlocked }, 403)
  const signupToken = signupTokenFrom(c, body)
  const tokenHash = signupToken ? await hashToken(signupToken) : ''
  const pending = tokenHash
    ? await c.env.DB.prepare('SELECT * FROM pending_signups WHERE token_hash = ?').bind(tokenHash).first<any>()
    : null
  if (!pending || String(pending.expires_at) <= new Date().toISOString()) {
    return c.json({ error: 'This signup session expired — start again.', code_required: true }, 410)
  }
  // Social/add-role holds already proved the identity; email holds
  // still need the verified-code proof. p453 (audit 216): the proof is
  // the verified token — the code's 10-minute expiry gated verifying,
  // not finishing, so a slow payer is not locked out of paying.
  const proof = pending.origin ? null : await getVerifiedSignupProofForHeldSignup(c.env.DB, tokenHash)
  if (!pending.origin && (!proof || proof.email !== pending.email)) {
    return c.json({ error: 'This signup session expired — start again.', code_required: true }, 410)
  }
  let plan: PlanKey
  if (pending.role === 'pro') {
    const raw = body.plan ? String(body.plan) : ''
    if (raw && raw !== 'pro_monthly' && raw !== 'pro_annual') {
      return c.json({ error: 'That plan is not available for a Pro account.' }, 400)
    }
    plan = raw === 'pro_annual' ? 'pro_annual' : 'pro_monthly'
  } else if (pending.role === 'realtor') {
    plan = 'realtor_monthly'
  } else {
    return c.json({ error: 'Only Pro and Realtor signups check out here.' }, 400)
  }
  const origin = publicOrigin(c.env, c.req.url)
  const successUrl = `${origin}/signup/complete?session_id={CHECKOUT_SESSION_ID}`
  const cancelUrl = `${origin}/signup?payment=canceled`
  if (!isLive(c.env)) {
    if (isProductionEnv(c.env)) {
      return c.json({ error: 'Billing is not configured for production.', live: false }, 503)
    }
    await c.env.DB.prepare('UPDATE pending_signups SET requested_plan = ? WHERE id = ?')
      .bind(plan, pending.id).run()
    const checkout = await createCheckout(c.env, {
      plan, email: pending.email, successUrl, cancelUrl,
    })
    return c.json({ url: checkout.url, live: false })
  }
  try {
    // p453 (audit 217): a re-start (e.g. the payer switched plan) must
    // kill the previous Checkout session first — a still-payable old
    // session that gets paid mints a renewing subscription attached to
    // nobody. If the old session turns out to be already PAID, refuse:
    // that payment completes THIS signup, it is never sold twice.
    if (pending.stripe_checkout_session_id) {
      const old = await expireCheckoutSession(c.env, String(pending.stripe_checkout_session_id))
      if (old.paymentStatus === 'paid') {
        return c.json({ error: 'That earlier payment already went through — finish creating your account instead of paying again.', code: 'already_paid' }, 409)
      }
      if (!old.expired) {
        return c.json({ error: 'We could not close your earlier checkout. Nothing was charged — try again in a moment.' }, 502)
      }
    }
    const priceId = await ensurePriceId(c.env, c.env.DB, plan)
    const checkout = await createCheckout(c.env, {
      plan, priceId, email: pending.email, successUrl, cancelUrl,
      metadata: { pending_signup_id: pending.id, kind: 'held_signup' },
      idempotencyKey: `wp-held-checkout-${pending.id}-${plan}-${priceId}`,
    })
    if (!checkout.sessionId) throw new Error('Stripe did not return a checkout session')
    await c.env.DB.prepare(
      'UPDATE pending_signups SET stripe_checkout_session_id = ?, requested_plan = ? WHERE id = ?',
    ).bind(checkout.sessionId, plan, pending.id).run()
    return c.json({ url: checkout.url, live: true })
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Stripe checkout failed'
    console.error('[auth] signup-checkout', msg)
    return c.json({ error: msg }, 502)
  }
})

// POST /auth/complete-signup { signup_token } — second half of a held paid
// signup: the payment step succeeded, so NOW the account is created. Until
// this call lands, a held Pro/Realtor signup has no account at all.
authRouter.post('/complete-signup', rateLimit({ max: 5, windowMs: 60_000, key: 'complete-signup' }), async (c) => {
  const body = await c.req.json().catch(() => null) as any
  if (!body) return c.json({ error: 'Invalid request body' }, 400)

  const signupBlocked = await assertSignupsOpen(c.env.DB)
  if (signupBlocked) return c.json({ error: signupBlocked }, 403)

  const signupToken = signupTokenFrom(c, body)
  const tokenHash = signupToken ? await hashToken(signupToken) : ''
  const recoveryToken = String(body.recovery_token ?? '')
  const recoveryHash = recoveryToken ? await hashToken(recoveryToken) : ''
  let pending = tokenHash
    ? await c.env.DB.prepare('SELECT * FROM pending_signups WHERE token_hash = ?').bind(tokenHash).first<any>()
    : null
  // Signup recovery: an emailed finish link (see /auth/signup-recovery)
  // replaces the short-lived browser session. Only the token's hash is
  // stored, it expires in 24 hours, and the Stripe verification below still
  // re-proves the payment before anything is created — the link alone never
  // creates an account, and it can only unlock the one held signup it was
  // issued for.
  let viaRecovery = false
  if (!pending && recoveryHash) {
    const row = await c.env.DB.prepare('SELECT * FROM pending_signups WHERE recovery_token_hash = ?').bind(recoveryHash).first<any>()
    if (row && String(row.recovery_expires_at ?? '') > new Date().toISOString()) {
      pending = row
      viaRecovery = true
    }
  }
  if (!pending) {
    return c.json({ error: 'This signup session expired — start again.', code_required: true }, 410)
  }
  // p366: the exact version accepted at /register. NULL = held before p366,
  // when the worker only accepted the previous version.
  const legalVersion = pending.legal_version == null
    ? LEGAL_VERSION_PREVIOUS
    : acceptedLegalVersion(pending.legal_version)
  if (!legalVersion) {
    return c.json({ error: 'You must accept the current Terms of Service and Privacy Policy.' }, 400)
  }
  let proof: Awaited<ReturnType<typeof getVerifiedSignupByTokenHash>> = null
  if (!viaRecovery) {
    if (String(pending.expires_at) <= new Date().toISOString()) {
      return c.json({ error: 'This signup session expired — start again.', code_required: true }, 410)
    }
    if (!pending.origin) {
      // p453 (audit 216): verified token is the credential (see
      // getVerifiedSignupProofForHeldSignup) — the hold's own 24-hour
      // expiry above is the clock that matters for finishing.
      proof = await getVerifiedSignupProofForHeldSignup(c.env.DB, tokenHash)
      if (!proof || proof.email !== pending.email) {
        return c.json({ error: 'This signup session expired — start again.', code_required: true }, 410)
      }
    }
  }
  if (!pending.created_user_id) {
    // Email signup is brand-new-email only; social/add-role may add a
    // sibling portal, but never a second account in the same role.
    const clash = pending.origin
      ? !!(await getUserByEmailAndRole(c.env.DB, pending.email, pending.role))
      : (await listUsersByEmail(c.env.DB, pending.email)).length > 0
    if (clash) {
      await c.env.DB.prepare('DELETE FROM pending_signups WHERE id = ?').bind(pending.id).run()
      return c.json({ error: 'Email already in use — log in instead. You can add another portal from your dashboard.' }, 409)
    }
  }

  // Payment gate: an Apple in-app purchase completes the signup in any
  // mode — the transaction is verified against Apple's signature before
  // anything is created. Without one, stub mode (local/dev) activates at
  // once, exactly like /billing/create-subscription does there; live mode
  // still refuses, and no account is created.
  let appleTxn: AppleTxn | null = null
  let googleTxn: GoogleTxn | null = null
  let stripeSignup: {
    subscriptionId: string; customerId: string | null; status: string;
    periodEnd: string | null; plan: PlanKey; latestInvoice: any | null;
  } | null = null
  if (body.apple_transaction_jws || body.apple_transaction) {
    const resolved = await resolveAppleTransaction(c.env, body)
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status)
    appleTxn = resolved.txn
    const planMatchesRole = pending.role === 'realtor'
      ? appleTxn.plan === 'realtor_monthly'
      : pending.role === 'pro' && (appleTxn.plan === 'pro_monthly' || appleTxn.plan === 'pro_annual')
    if (!planMatchesRole) {
      return c.json({ error: pending.role === 'realtor' ? 'That purchase does not match a Realtor plan.' : 'That purchase does not match a Pro plan.' }, 400)
    }
    if (pending.apple_link_token && appleTxn.appAccountToken && pending.apple_link_token !== appleTxn.appAccountToken) {
      return c.json({ error: 'That purchase belongs to a different signup.' }, 400)
    }
    const priorPeriod = await getPaymentPeriodByExternalPaymentId(c.env.DB, appleTxn.transactionId)
    if (priorPeriod && priorPeriod.user_id !== pending.created_user_id) {
      return c.json({ error: 'That purchase was already used to open an account.' }, 409)
    }
    // p368: a never-seen renewal transaction is not a new subscription.
    // If the Apple original subscription is already tied to an account,
    // it cannot open a different one (Dec 14: it did).
    if (await appleSubscriptionBelongsToAnother(c.env.DB, appleTxn.originalTransactionId, pending.created_user_id || null)) {
      return c.json({ error: APPLE_OTHER_ACCOUNT_ERROR }, 409)
    }
  } else if (body.google_purchase_token || body.google_purchase) {
    // Google Play pay-at-signup: the mirror of the Apple branch above.
    // The purchase token is verified with Google's Play Developer API
    // before anything is created, and the same checks apply: plan
    // matches the role, the purchase was not already used, and the
    // subscription is not tied to another account. The hold-token check
    // compares the raw account id the app set on the purchase (read
    // back from the device; Google's API returns only a hash of it)
    // against the held signup token, exactly like appAccountToken.
    const resolved = await resolveGoogleTransaction(c.env, body)
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status)
    googleTxn = resolved.txn
    const planMatchesRole = pending.role === 'realtor'
      ? googleTxn.plan === 'realtor_monthly'
      : pending.role === 'pro' && (googleTxn.plan === 'pro_monthly' || googleTxn.plan === 'pro_annual')
    if (!planMatchesRole) {
      return c.json({ error: pending.role === 'realtor' ? 'That purchase does not match a Realtor plan.' : 'That purchase does not match a Pro plan.' }, 400)
    }
    if (pending.apple_link_token && googleTxn.obfuscatedAccountId && pending.apple_link_token !== googleTxn.obfuscatedAccountId) {
      return c.json({ error: 'That purchase belongs to a different signup.' }, 400)
    }
    const priorPeriod = await getPaymentPeriodByExternalPaymentId(c.env.DB, googleTxn.orderId)
    if (priorPeriod && priorPeriod.user_id !== pending.created_user_id) {
      return c.json({ error: 'That purchase was already used to open an account.' }, 409)
    }
    if (await googleSubscriptionBelongsToAnother(c.env.DB, googleTxn.purchaseToken, pending.created_user_id || null)) {
      return c.json({ error: GOOGLE_OTHER_ACCOUNT_ERROR }, 409)
    }
  } else if (body.stripe_checkout_session_id) {
    // Website signup: the visitor paid on Stripe Checkout BEFORE the account
    // exists. Verify the session against Stripe — never trust the redirect.
    if (!isLive(c.env)) {
      return c.json({ error: 'Stripe checkout is not active in this environment.' }, 400)
    }
    const sessionId = String(body.stripe_checkout_session_id || (viaRecovery ? pending.stripe_checkout_session_id ?? '' : ''))
    if (!pending.stripe_checkout_session_id || pending.stripe_checkout_session_id !== sessionId) {
      return c.json({ error: 'That payment belongs to a different signup.' }, 400)
    }
    const heldPlan = pending.requested_plan as PlanKey | null
    const expectedPlan: PlanKey = heldPlan && PLANS[heldPlan] ? heldPlan : planForRole(pending.role)
    const result = await getSignupCheckoutResult(c.env, sessionId)
    if (!result || result.metadata?.pending_signup_id !== pending.id) {
      return c.json({ error: 'We could not verify that payment. If you were charged, contact support before trying again.' }, 400)
    }
    if (!result.subscriptionId || (result.subscriptionStatus !== 'active' && result.subscriptionStatus !== 'trialing')) {
      return c.json({ error: 'That payment has not completed yet.' }, 402)
    }
    if (!result.priceId || !(await stripePriceMatchesPlan(c.env, c.env.DB, result.priceId, expectedPlan))) {
      return c.json({ error: 'That purchase does not match the plan you picked.' }, 400)
    }
    const consumed = await getSubscriptionByStripeId(c.env.DB, result.subscriptionId)
    if (consumed && consumed.user_id !== pending.created_user_id) {
      return c.json({ error: 'That purchase was already used to open an account.' }, 409)
    }
    stripeSignup = {
      subscriptionId: result.subscriptionId,
      customerId: result.customerId,
      status: result.subscriptionStatus === 'trialing' ? 'trialing' : 'active',
      periodEnd: result.currentPeriodEnd,
      plan: expectedPlan,
      latestInvoice: result.latestInvoice,
    }
  } else if (isLive(c.env) || isProductionEnv(c.env)) {
    return c.json({ error: 'In-app payment is not available yet.', live: true }, 503)
  }

  // Dec 16 atomicity: one completion claims the held row before any
  // consumption or creation. A concurrent loser creates nothing; a
  // dead claim expires, and created_user_id (below) lets a retry
  // resume the SAME account and re-land payment idempotently instead
  // of leaving an unpaid account behind.
  const completionClaim = crypto.randomUUID()
  const claimed = await c.env.DB.prepare(
    `UPDATE pending_signups SET completion_claim = ?, completion_claim_expires_at = ?
      WHERE id = ? AND (completion_claim IS NULL OR completion_claim_expires_at IS NULL
        OR completion_claim_expires_at <= ?)`,
  ).bind(completionClaim, new Date(Date.now() + 2 * 60_000).toISOString(), pending.id, new Date().toISOString()).run()
  if ((claimed.meta?.changes ?? 0) === 0) {
    return c.json({ error: 'This signup is already being finished. Wait a moment and try again.' }, 409)
  }
  if (proof) {
    await consumeSignupCode(c.env.DB, proof.id)
  } else if (!pending.origin) {
    // Recovery completion: retire any outstanding signup code for the email.
    await c.env.DB.prepare('UPDATE signup_codes SET consumed_at = ? WHERE email = ? AND consumed_at IS NULL')
      .bind(new Date().toISOString(), pending.email).run()
  }
  let landingFailed = false
  const role = pending.role as Role
  const email = pending.email as string
  const user = pending.created_user_id
    ? await getUserById(c.env.DB, pending.created_user_id)
    : await createUser(c.env.DB, {
      role, email, password_hash: pending.password_hash, password_salt: pending.password_salt,
      full_name: pending.full_name ?? '', phone: pending.phone,
      address: pending.address, lat: pending.lat, lng: pending.lng,
    })
  if (!user) return c.json({ error: 'This signup could not be finished. Contact support.' }, 500)
  if (!pending.created_user_id) {
    await c.env.DB.prepare('UPDATE pending_signups SET created_user_id = ? WHERE id = ?')
      .bind(user.id, pending.id).run()
  }
  const acceptedAt = new Date().toISOString()
  await c.env.DB.prepare(
    `UPDATE users
     SET terms_accepted_at = ?, terms_version = ?,
         privacy_accepted_at = ?, privacy_version = ?, age_18_attested_at = COALESCE(age_18_attested_at, ?), updated_at = ?
     WHERE id = ?`,
  ).bind(acceptedAt, legalVersion, acceptedAt, legalVersion, acceptedAt, acceptedAt, user.id).run()
  if (role === 'realtor' && pending.attested_authorized) {
    await c.env.DB.prepare('UPDATE users SET authorized_attested_at = ? WHERE id = ?').bind(acceptedAt, user.id).run()
  }
  await markEmailVerified(c.env.DB, user.id)
  user.email_verified_at = new Date().toISOString()
  // Social/add-role identity + wizard fields held with the signup.
  if (pending.auth_provider || pending.apple_sub || pending.avatar_key) {
    await c.env.DB.prepare(
      `UPDATE users SET auth_provider = COALESCE(?, auth_provider),
         apple_sub = COALESCE(?, apple_sub), avatar_key = COALESCE(?, avatar_key)
       WHERE id = ?`,
    ).bind(pending.auth_provider ?? null, pending.apple_sub ?? null, pending.avatar_key ?? null, user.id).run()
  }
  let heldProfile: any = null
  try { heldProfile = pending.profile_json ? JSON.parse(pending.profile_json) : null } catch { heldProfile = null }
  if (heldProfile && role === 'pro') {
    await c.env.DB.prepare(
      `UPDATE pro_profiles SET business_name = ?, categories = ?, service_area_zip = ?, contact = ?
       WHERE user_id = ?`,
    ).bind(String(heldProfile.business_name ?? ''),
      // p419: a held signup carrying an old service name lands on the new one.
      JSON.stringify(mergeCategoryLists(Array.isArray(heldProfile.categories) ? heldProfile.categories.map(String) : [])),
      heldProfile.service_area_zip ? String(heldProfile.service_area_zip) : null,
      heldProfile.contact ? String(heldProfile.contact) : email, user.id).run()
  } else if (heldProfile && role === 'realtor') {
    await c.env.DB.prepare('UPDATE realtor_profiles SET brokerage = ?, contact = ? WHERE user_id = ?')
      .bind(String(heldProfile.brokerage ?? ''), heldProfile.contact ? String(heldProfile.contact) : email, user.id).run()
  }

  // Phase 1: every account gets an affiliate portal — no separate affiliate signup.
  await ensureAffiliatePortal(c.env.DB, user.id)
  await maybeAttributeRepresentative(c.env, c, user, pending.representative_code || pending.referral_code)
  await markNewProSignupPaymentRequired(c.env.DB, user)

  if (appleTxn) {
    // Apple paid period: land it through the unified doorway (membership +
    // payment ledger + affiliate commission), exactly as an Apple server
    // notification would — a notification for the same purchase dedupes
    // against this landing.
    await applyPaidPeriod(c.env, {
      userId: user.id,
      source: 'apple',
      externalSubscriptionId: appleTxn.originalTransactionId,
      externalPaymentId: appleTxn.transactionId,
      plan: appleTxn.plan,
      amountCents: appleTxn.amountCents,
      periodStart: appleTxn.periodStart,
      periodEnd: appleTxn.periodEnd,
      environment: appleTxn.environment,
    })
  } else if (googleTxn) {
    // Google paid period: land it through the unified doorway, exactly
    // as a Play server notification would — a notification for the same
    // purchase dedupes against this landing.
    await applyPaidPeriod(c.env, {
      userId: user.id,
      source: 'google',
      externalSubscriptionId: googleTxn.purchaseToken,
      externalPaymentId: googleTxn.orderId,
      plan: googleTxn.plan,
      amountCents: googleTxn.amountCents,
      periodStart: googleTxn.periodStart,
      periodEnd: googleTxn.periodEnd,
      environment: googleTxn.environment,
    })
  } else if (stripeSignup) {
    // Stripe paid at checkout: attach the real subscription. The first paid
    // period + affiliate commission land through the same doorway the webhook
    // uses; both calls dedupe by invoice id, so whichever runs second no-ops.
    await upsertSubscription(c.env.DB, {
      user_id: user.id, plan: stripeSignup.plan, status: stripeSignup.status,
      stripe_customer_id: stripeSignup.customerId ?? undefined,
      stripe_subscription_id: stripeSignup.subscriptionId,
      current_period_end: stripeSignup.periodEnd, source: 'stripe',
    })
    if (stripeSignup.latestInvoice) {
      // p453 (audit 218): a failed landing must stay retryable. The
      // hold is NOT deleted below when a landing failed: the account
      // exists (created_user_id is set), so a retry — or the recovery
      // email — resumes the SAME account and re-lands both writes,
      // which dedupe by invoice id.
      try { await processPaidInvoiceForRepresentative(c.env, stripeSignup.latestInvoice) }
      catch (e) { landingFailed = true; console.warn('[complete-signup] commission landing failed', e) }
      try { await recordStripePaidPeriod(c.env, stripeSignup.latestInvoice, stripeSignup.subscriptionId) }
      catch (e) { landingFailed = true; console.warn('[complete-signup] period landing failed', e) }
    }
  } else {
    // The payment step just succeeded (stub): activate the plan and release
    // the signup payment flag, mirroring /billing/create-subscription in stub mode.
    const heldPlan = pending.requested_plan as PlanKey | null
    const plan: PlanKey = heldPlan && PLANS[heldPlan]
      && (role === 'pro' ? (heldPlan === 'pro_monthly' || heldPlan === 'pro_annual') : heldPlan === 'realtor_monthly')
      ? heldPlan : planForRole(role)
    const periodEnd = new Date(Date.now() + (PLANS[plan].interval === 'year' ? 365 : 30) * 86_400_000).toISOString()
    await upsertSubscription(c.env.DB, {
      user_id: user.id, plan, status: 'active', stripe_customer_id: 'cus_stub',
      stripe_subscription_id: 'sub_stub_' + user.id.slice(0, 8), current_period_end: periodEnd,
    })
  }
  await releaseProSignupPaymentIfEntitled(c.env, user.id)

  // p453 (audit 218): only a fully-landed completion retires the hold.
  if (!landingFailed) {
    await c.env.DB.prepare('DELETE FROM pending_signups WHERE id = ?').bind(pending.id).run()
  } else {
    await c.env.DB.prepare('UPDATE pending_signups SET completion_claim = NULL, completion_claim_expires_at = NULL WHERE id = ?')
      .bind(pending.id).run().catch(() => {})
    console.warn('[complete-signup] hold kept for landing retry', pending.id)
  }

  const session = generateToken()
  const expiresAt = expiryIso()
  await createSession(c.env.DB, user.id, await hashToken(session), expiresAt, sessionMeta(c))
  setSessionCookie(c, session, user.role)

  await alertAdmins(c.env, 'new_user', `New ${role} signup — ${user.full_name || email}`,
    `${user.full_name || 'A new user'} just created a ${role} account.\n\nEmail: ${email}\n` +
    (pending.phone ? `Phone: ${pending.phone}\n` : '') +
    `\nSee them in the admin portal → Users tab.`)

  return c.json(withMobileSession(c, { user: toPublicUser(user), email_verified: true }, session), 201)
})

// POST /auth/signup-recovery { email } — always returns ok (no enumeration).
// When a held signup for this email has a PAID, unconsumed Stripe
// subscription, email a single-use finish link to the signup address itself:
// a payer who lost their browser session (or came back in another browser)
// can finish creating the account without paying again. The link can only
// ever unlock the one held signup it was issued for — the token's hash is
// stored on that row, it expires in 24 hours, completion deletes the row,
// and /auth/complete-signup re-verifies the payment with Stripe in full
// before creating anything. Nothing is sent for unpaid or completed signups.
authRouter.post('/signup-recovery', rateLimit({ max: 5, windowMs: 60_000, key: 'signup-recovery' }), async (c) => {
  const body = await c.req.json().catch(() => null) as any
  const email = String(body?.email ?? '').trim().toLowerCase()
  if (EMAIL_RE.test(email)) {
    try {
      const pending = await c.env.DB.prepare(
        'SELECT * FROM pending_signups WHERE email = ? ORDER BY created_at DESC LIMIT 1',
      ).bind(email).first<any>()
      // p453 (audit 218): "has an account" must mean a COMPLETED
      // account for this role. An add-a-role hold always has a sibling
      // account (that is its purpose), and a half-finished completion
      // has created_user_id set — both must still be able to recover.
      const hasAccount = pending?.created_user_id
        ? false
        : pending?.origin
          ? !!(await getUserByEmailAndRole(c.env.DB, email, pending.role))
          : (await listUsersByEmail(c.env.DB, email)).length > 0
      if (pending && !hasAccount) {
        const heldPlan = pending.requested_plan as PlanKey | null
        const expectedPlan: PlanKey = heldPlan && PLANS[heldPlan] ? heldPlan : planForRole(pending.role)
        let paid = false
        if (isLive(c.env)) {
          if (pending.stripe_checkout_session_id) {
            const result = await getSignupCheckoutResult(c.env, pending.stripe_checkout_session_id)
            if (result
              && result.metadata?.pending_signup_id === pending.id
              && result.subscriptionId
              && (result.subscriptionStatus === 'active' || result.subscriptionStatus === 'trialing')
              && !(await getSubscriptionByStripeId(c.env.DB, result.subscriptionId))
              && result.priceId
              && (await stripePriceMatchesPlan(c.env, c.env.DB, result.priceId, expectedPlan))) {
              paid = true
            }
          }
        } else if (!isProductionEnv(c.env) && pending.requested_plan) {
          // Stub/dev parity: checkout was started; stub mode treats it as paid,
          // exactly like stub /auth/complete-signup does.
          paid = true
        }
        if (paid) {
          const token = generateToken()
          await c.env.DB.prepare(
            'UPDATE pending_signups SET recovery_token_hash = ?, recovery_expires_at = ? WHERE id = ?',
          ).bind(await hashToken(token), expiryIso(1), pending.id).run()
          const sessionParam = pending.stripe_checkout_session_id
            ? `session_id=${pending.stripe_checkout_session_id}&` : ''
          const link = `${baseUrl(c)}/signup/complete?${sessionParam}recovery_token=${token}`
          const sent = await sendEmail(c.env, signupRecoveryMessage(email, link))
          if (!sent.ok) console.error(`[auth] signup-recovery email failed email=${email} — ${sent.error}`)
        }
      }
    } catch (e) {
      console.error('[auth] signup-recovery', e instanceof Error ? e.message : e)
    }
  }
  return c.json({ ok: true })
})

// POST /auth/check-email — anti-enumeration: always looks "available". Real checks
// happen at send-signup-code / register without revealing existing accounts.
authRouter.post('/check-email', rateLimit({ max: 20, windowMs: 60_000, key: 'check-email' }), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const email = String(b.email ?? '').trim().toLowerCase()
  if (!EMAIL_RE.test(email)) return c.json({ error: 'Invalid email address' }, 400)
  // Flatten timing vs a real DB lookup.
  await dummyVerify()
  return c.json({ available: true, email })
})

// ── Signup email verification (code sent BEFORE the account exists) ───────────

const SIGNUP_CODE_MAX = 5
const SIGNUP_CODE_WINDOW_MS = 60_000
const SIGNUP_CODE_COOLDOWN_MS = 60_000
const SIGNUP_MAIL_ERROR = 'We could not send the verification email. Please try again shortly.'

function signupCodeResponse(email: string, retryAfter?: number) {
  if (retryAfter != null) {
    return { ok: true as const, sent_to: maskEmail(email), throttled: true as const, retry_after: retryAfter }
  }
  return { ok: true as const, sent_to: maskEmail(email) }
}

// POST /auth/send-signup-code { email } — email a 6-digit code to prove ownership.
// The public response does not say whether that address already has an account.
// The in-memory limiter above is only a first gate. The D1 claims below are the
// ones that hold when several requests arrive together.
authRouter.post('/send-signup-code', rateLimit({ max: 5, windowMs: 60_000, key: 'signup-code' }), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const email = String(b.email ?? '').trim().toLowerCase()
  if (!EMAIL_RE.test(email)) return c.json({ error: 'Enter a valid email address' }, 400)

  const ip = c.req.header('CF-Connecting-IP') ?? 'local'
  const ipClaim = await claimRateLimitBucket(
    c.env.DB, `signup-code:${ip}`, SIGNUP_CODE_MAX, SIGNUP_CODE_WINDOW_MS, Date.now(),
  )
  if (!ipClaim.ok) {
    c.header('Retry-After', String(ipClaim.retryAfter))
    return c.json({ error: 'Too many requests. Try again shortly.' }, 429)
  }

  // Paused signups refuse every address the same way. Account creation stays
  // blocked later, on /auth/register, as well.
  const signupBlocked = await assertSignupsOpen(c.env.DB)
  if (signupBlocked) return c.json({ error: signupBlocked }, 403)

  const claim = await claimSignupCodeSend(c.env.DB, email, Date.now(), SIGNUP_CODE_COOLDOWN_MS)
  if (!claim.won) return c.json(signupCodeResponse(email, claim.retryAfter))

  // Same work for an address that already has an account and one that does not,
  // so the response time does not become an existence check. dummyVerify is the
  // slow step; both winners run it.
  const already = (await listUsersByEmail(c.env.DB, email)).length > 0
  await dummyVerify()
  if (already) {
    const sent = await sendEmail(c.env, actionEmail(
      email,
      'You already have a WorkinPros account',
      'You already have an account',
      'Someone tried to sign up with this email. If that was you, log in instead — you can add another portal (pro, realtor, or owner) from your dashboard after signing in.',
      'Log in',
      `${baseUrl(c)}/login`,
    ))
    if (!sent.ok) {
      await releaseSignupCodeClaim(c.env.DB, email, claim.claimedAt)
      console.error(`[auth] signup email failed — ${sent.error}`)
      return c.json({ error: SIGNUP_MAIL_ERROR }, 503)
    }
    return c.json(signupCodeResponse(email))
  }

  const code = twofaCode()
  const token = generateToken()
  const codeId = await createSignupCode(
    c.env.DB, email, await hashToken(code), await hashToken(token), expiryIso(TWOFA_TTL_DAYS), true,
  )
  const sent = await sendEmail(c.env, codeEmailMessage(email, code,
    'Welcome to WorkinPros! Enter this code on the signup page to confirm your email address.'))
  if (!sent.ok) {
    // The pending row stays consumed, so it never verifies and the previous
    // code is still the latest open one. Releasing the claim lets them retry.
    await releaseSignupCodeClaim(c.env.DB, email, claim.claimedAt)
    console.error(`[auth] signup email failed — ${sent.error}`)
    return c.json({ error: SIGNUP_MAIL_ERROR }, 503)
  }
  await activateSignupCode(c.env.DB, email, codeId)
  return c.json(signupCodeResponse(email))
})

// POST /auth/verify-signup-code { email, code } — exchange the emailed code for a
// short-lived signup token that /auth/register requires.
authRouter.post('/verify-signup-code', rateLimit({ max: 10, windowMs: 60_000, key: 'signup-verify' }), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const email = String(b.email ?? '').trim().toLowerCase()
  const code = String(b.code ?? '').trim()
  if (!email || !code) return c.json({ error: 'Code required' }, 400)
  const row = await getLatestSignupCode(c.env.DB, email)
  if (!row) return c.json({ error: 'Code expired — request a new one.' }, 400)
  const attempts = await bumpSignupAttempts(c.env.DB, row.id)
  if (attempts > 5) {
    await consumeSignupCode(c.env.DB, row.id)
    return c.json({ error: 'Too many incorrect codes — request a new one.' }, 429)
  }
  if (await hashToken(code) !== row.code_hash) {
    return c.json({ error: 'Incorrect code. Check your email and try again.' }, 401)
  }
  // The raw token from send time was never revealed; mint the one register will present.
  const token = generateToken()
  await markSignupVerified(c.env.DB, row.id, await hashToken(token))
  return c.json({ ok: true, signup_token: token })
})

// DELETE /auth/me { confirm: 'DELETE', acknowledge_subscription? } —
// REAL deletion (Dec 16 audit P0-1), not deactivation: the whole
// person (every non-admin portal on the email) is erased, other
// people's records de-identified, money ledger detached. A live
// Apple/Google subscription refuses 409 code 'subscription_active'
// until the caller acknowledges the store keeps charging; a real
// Stripe subscription is cancelled first or nothing is deleted.
// See services/accountDeletion.ts for the table-by-table contract.
authRouter.delete('/me', sessionGuard, rateLimit({ max: 3, windowMs: 60_000, key: 'delete-account' }), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const confirm = String(b.confirm ?? '')
  if (confirm !== 'DELETE') return c.json({ error: 'Type DELETE to confirm deleting your account' }, 400)
  // #63 (Gabriel's Dec 18 ruling): deleting an account asks for the
  // password first. p454's gate was reverted in p458 because no client
  // sent the proof; that is no longer true — the app has collected and
  // sent `password` since p479, and the site delete panel sends it too
  // (same ship), so the gate cannot strand a real user. The contract:
  //   password account + no password field -> 403 'password_required'
  //   password account + wrong password    -> 403 'wrong_password'
  //   social-only account (Google/Apple — the stored hash is a random
  //     token, so there is no password to ask for) -> an emailed code:
  //     no code field -> 403 'code_required'; POST
  //     /auth/credentials/send-code sends it (the same code check
  //     set-password uses); a wrong/expired code -> 403 'invalid_code'.
  // A confirm-only call is REFUSED and deletes nothing.
  const me63 = await getUserById(c.env.DB, c.get('userId'))
  if (!me63) return c.json({ error: 'Not found' }, 404)
  if (me63.auth_provider === 'google' || me63.auth_provider === 'apple') {
    const code = String(b.code ?? '').trim()
    if (!code) {
      return c.json({ error: 'A code check is needed to delete this account', code: 'code_required' }, 403)
    }
    if (!(await consumeCredentialsCode(c, me63.id, code))) {
      return c.json({ error: 'That code is not correct or has expired', code: 'invalid_code' }, 403)
    }
  } else {
    const password = String(b.password ?? '')
    if (!password) {
      return c.json({ error: 'Enter your password to delete your account', code: 'password_required' }, 403)
    }
    if (!(await verifyPassword(password, me63.password_hash, me63.password_salt))) {
      return c.json({ error: 'That password is not correct', code: 'wrong_password' }, 403)
    }
  }
  const result = await deletePersonAccount(c.env, c.get('userId'), {
    acknowledgeSubscription: b.acknowledge_subscription === true,
    // p460 (Claude review of p458, Dec 17): the affiliate-balance
    // acknowledgement is NOT collected yet -- neither the website
    // (SettingsPage sends only confirm:'DELETE') nor the app sends
    // acknowledge_affiliate_balance or shows a checkbox, so deriving
    // this from the request body made every affiliate with an
    // un-withdrawn balance hit a 409 and become unable to delete.
    // Dec 16 behavior restored: pass true here. Return to a body-driven
    // flag ONLY when site + app ship the acknowledgement checkbox.
    acknowledgeAffiliateBalance: true,
  })
  if (!result.ok) {
    return c.json(
      { error: result.error, code: result.code, subscriptions: result.subscriptions },
      result.status,
    )
  }
  clearSessionCookie(c)
  return c.json({
    ok: true,
    deleted_roles: result.deleted_roles,
    files_deleted: result.files_deleted,
    files_failed: result.files_failed,
  })
})

// POST /auth/verify-email
authRouter.post('/verify-email', rateLimit({ max: 10, windowMs: 60_000, key: 'verify-email' }), async (c) => {
  const { token } = await c.req.json().catch(() => ({})) as any
  if (!token) return c.json({ error: 'Missing token' }, 400)
  const res = await consumeEmailToken(c.env.DB, await hashToken(String(token)), 'verify')
  if (!res) return c.json({ error: 'Invalid or expired token' }, 400)
  await markEmailVerified(c.env.DB, res.user_id)
  return c.json({ ok: true })
})

// POST /auth/resend-verification — signed-in user re-requests their verification email.
authRouter.post('/resend-verification', sessionGuard,
  rateLimit({ max: 3, windowMs: 60_000, key: 'resend-verify' }), async (c) => {
    const user = await getUserById(c.env.DB, c.get('userId'))
    if (!user) return c.json({ error: 'Not found' }, 404)
    if (user.email_verified_at) return c.json({ ok: true, already_verified: true })
    await invalidateEmailTokens(c.env.DB, user.id, 'verify')
    const token = generateToken()
    await createEmailToken(c.env.DB, user.id, await hashToken(token), 'verify', expiryIso(1))
    const sent = await sendEmail(c.env, verifyEmailMessage(user.email, `${baseUrl(c)}/verify-email?token=${token}`))
    if (!sent.ok) {
      return c.json({
        error: 'Could not send verification email. Email sending is not configured correctly.',
        detail: sent.error,
      }, 503)
    }
    return c.json({ ok: true })
  })

// Cryptographically random 6-digit 2FA code.
function twofaCode(): string {
  return String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0')
}
const TWOFA_TTL_DAYS = 10 / 1440 // 10 minutes
const TWOFA_SEND_COOLDOWN_MS = 10_000
const TWOFA_PENDING = '__pending__'

// Per-user / per-ticket send cooldown (best-effort in-memory; also enforced client-side).
const twofaSendCooldown = new Map<string, number>()

function twofaSendBlocked(key: string): number | null {
  const last = twofaSendCooldown.get(key) ?? 0
  const wait = TWOFA_SEND_COOLDOWN_MS - (Date.now() - last)
  return wait > 0 ? Math.ceil(wait / 1000) : null
}

function markTwofaSent(key: string): void {
  twofaSendCooldown.set(key, Date.now())
}

async function pendingCodeHash(): Promise<string> {
  return hashToken(TWOFA_PENDING)
}

function maskEmail(email: string): string {
  const [local, domain] = email.split('@')
  if (!domain) return email
  const head = local.slice(0, 1)
  return `${head}${local.length > 1 ? '•••' : ''}@${domain}`
}

async function sendTwofaCode(env: Env, to: string, code: string): Promise<SendEmailResult> {
  return sendEmail(env, codeEmailMessage(to, code,
    'Here is the sign-in code for your WorkinPros account.'))
}

// POST /auth/login — one email can hold one account per role. The password is checked
// against every sibling account (accounts made via add-role share a hash; independently
// created ones may differ). One match → straight in; several → the client re-submits
// with `role` after the user picks which portal to enter.
authRouter.post('/login', rateLimit({ max: 8, windowMs: 60_000, key: 'login' }), async (c) => {
  const { email, password, role } = await c.req.json().catch(() => ({})) as any
  const emailNorm = String(email ?? '').trim().toLowerCase()
  const ip = c.req.header('CF-Connecting-IP') ?? null
  const candidates = await listUsersByEmail(c.env.DB, emailNorm)

  // #64: a locked account is refused before the password is even checked —
  // the correct password does not open a locked account.
  if (candidates.length) {
    const lockUntil = await getLoginLockUntil(c.env.DB, emailNorm, Date.now()).catch(() => null)
    if (lockUntil) {
      const retryAfter = Math.max(1, Math.ceil((lockUntil - Date.now()) / 1000))
      void logSecurityEvent(c.env.DB, {
        kind: 'blocked_login', ip, email: emailNorm || null, path: 'login', detail: 'login_locked',
      })
      return c.json({
        error: `This account is locked after too many wrong passwords. Try again in about ${Math.max(1, Math.ceil(retryAfter / 60))} minutes, or reset your password.`,
        code: 'account_locked', retry_after: retryAfter,
      }, 429)
    }
  }

  // Generic error + dummy hash on unknown user to flatten timing.
  if (!candidates.length) {
    await dummyVerify()
    void logSecurityEvent(c.env.DB, {
      kind: 'failed_login', ip, email: emailNorm || null, path: 'login', detail: 'unknown_email',
    })
    return c.json({ error: 'Invalid email or password' }, 401)
  }
  const matches = []
  for (const u of candidates) {
    if (await verifyPassword(String(password ?? ''), u.password_hash, u.password_salt)) matches.push(u)
  }
  if (!matches.length) {
    void logSecurityEvent(c.env.DB, {
      kind: 'failed_login', ip, email: emailNorm || null, path: 'login', detail: 'bad_password',
    })
    // #64: count the miss toward the lockout (10 inside 15 minutes locks).
    await recordLoginFailure(c.env.DB, emailNorm, Date.now()).catch(() => {})
    return c.json({ error: 'Invalid email or password' }, 401)
  }

  // #64: a correct password clears the failure count.
  await clearLoginFailures(c.env.DB, emailNorm).catch(() => {})

  let user = matches[0]
  if (role) {
    // Explicit portal request (admin login, role picker) — only that role may win.
    const picked = matches.find((u) => u.role === role)
    if (!picked) {
      void logSecurityEvent(c.env.DB, {
        kind: 'failed_login', ip, email: emailNorm || null, path: 'login', detail: 'role_mismatch',
      })
      return c.json({ error: role === 'admin'
        ? 'No administrator account found for that email.'
        : role === 'representative'
          ? 'No WorkinPros Affiliate account found for that email.'
          : `No ${role} account found for that email.` }, 401)
    }
    user = picked
  } else if (matches.length > 1) {
    const lastId = await latestSessionUserId(c.env.DB, matches.map((u) => u.id))
    const picked = pickAccountFromSiblings(matches, { lastUserId: lastId })
    if (!picked) {
      void logSecurityEvent(c.env.DB, {
        kind: 'blocked_login', ip, email: emailNorm || null, path: 'login', detail: 'no_usable_role',
      })
      return c.json({ error: 'This account cannot sign in.' }, 403)
    }
    user = picked
  }
  const loginBlock = await assertAccountMayLogin(c.env, user)
  if (loginBlock) {
    void logSecurityEvent(c.env.DB, {
      kind: 'blocked_login', ip, email: user.email, user_id: user.id, path: 'login', detail: loginBlock,
    })
    return c.json({ error: loginBlock }, 403)
  }

  // Two-factor: correct password earns a short-lived ticket; user must request the emailed code.
  if (user.twofa_enabled) {
    const ticket = generateToken()
    await createTwofaCode(c.env.DB, {
      user_id: user.id, code_hash: await pendingCodeHash(), token_hash: await hashToken(ticket),
      purpose: 'login', expires_at: expiryIso(TWOFA_TTL_DAYS),
    })
    return c.json({ twofa_required: true, twofa_token: ticket, email_hint: maskEmail(user.email) })
  }

  const session = generateToken()
  await createSession(c.env.DB, user.id, await hashToken(session), expiryIso(), sessionMeta(c))
  setSessionCookie(c, session, user.role)
  return c.json(withMobileSession(c, { user: toPublicUser(user) }, session))
})

// POST /auth/2fa/send-login { twofa_token } — email a login code (once per 10s).
authRouter.post('/2fa/send-login', rateLimit({ max: 6, windowMs: 60_000, key: '2fa-send-login' }), async (c) => {
  const { twofa_token } = await c.req.json().catch(() => ({})) as any
  if (!twofa_token) return c.json({ error: 'Sign-in session expired. Please log in again.' }, 400)
  const tokenHash = await hashToken(String(twofa_token))
  const wait = twofaSendBlocked(`login:${tokenHash}`)
  if (wait) return c.json({ error: `Please wait ${wait}s before requesting another code.`, retry_after: wait }, 429)
  const row = await getTwofaByTokenHash(c.env.DB, tokenHash)
  if (!row) return c.json({ error: 'This sign-in attempt expired. Please log in again.' }, 400)
  const user = await getUserById(c.env.DB, row.user_id)
  if (!user) return c.json({ error: 'Account not found' }, 404)
  const code = twofaCode()
  await updateTwofaCodeHash(c.env.DB, row.id, await hashToken(code))
  const sentLogin = await sendTwofaCode(c.env, user.email, code)
  if (!sentLogin.ok) {
    return c.json({
      error: 'Could not send the sign-in code email. Check EMAIL_FROM / Cloudflare Email Sending setup.',
      detail: sentLogin.error,
    }, 503)
  }
  markTwofaSent(`login:${tokenHash}`)
  return c.json({ ok: true, sent_to: maskEmail(user.email), retry_after: 10 })
})

// POST /auth/2fa/verify { twofa_token, code } — exchange the login ticket + emailed code for a session.
authRouter.post('/2fa/verify', rateLimit({ max: 10, windowMs: 60_000, key: '2fa-verify' }), async (c) => {
  const { twofa_token, code } = await c.req.json().catch(() => ({})) as any
  if (!twofa_token || !code) return c.json({ error: 'Code required' }, 400)
  const row = await getTwofaByTokenHash(c.env.DB, await hashToken(String(twofa_token)))
  if (!row) return c.json({ error: 'This sign-in attempt expired. Please log in again.' }, 400)
  if (row.code_hash === await pendingCodeHash()) {
    return c.json({ error: 'Click “Email me a code” first, then enter the code from your inbox.' }, 400)
  }
  const attempts = await bumpTwofaAttempts(c.env.DB, row.id)
  const ip = c.req.header('CF-Connecting-IP') ?? null
  if (attempts > 5) {
    await markTwofaUsed(c.env.DB, row.id)
    void logSecurityEvent(c.env.DB, {
      kind: 'locked_2fa', ip, user_id: row.user_id, path: '2fa/verify', detail: 'too_many_attempts',
    })
    return c.json({ error: 'Too many incorrect codes. Please log in again.' }, 429)
  }
  if (await hashToken(String(code).trim()) !== row.code_hash) {
    void logSecurityEvent(c.env.DB, {
      kind: 'bad_2fa', ip, user_id: row.user_id, path: '2fa/verify', detail: `attempt=${attempts}`,
    })
    return c.json({ error: 'Incorrect code. Check your email and try again.' }, 401)
  }
  if (!(await markTwofaUsed(c.env.DB, row.id))) {
    return c.json({ error: 'This sign-in attempt expired. Please log in again.' }, 400)
  }
  const user = await getUserById(c.env.DB, row.user_id)
  if (!user) return c.json({ error: 'Account not found' }, 404)
  const loginBlock = await assertAccountMayLogin(c.env, user)
  if (loginBlock) return c.json({ error: loginBlock }, 403)
  const session = generateToken()
  await createSession(c.env.DB, user.id, await hashToken(session), expiryIso(), sessionMeta(c))
  setSessionCookie(c, session, user.role)
  return c.json(withMobileSession(c, { user: toPublicUser(user) }, session))
})

// POST /auth/2fa/enable — begin turning 2FA on (confirmation code sent via /2fa/send-enable).
authRouter.post('/2fa/enable', sessionGuard, rateLimit({ max: 5, windowMs: 60_000, key: '2fa-enable' }), async (c) => {
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  if (user.twofa_enabled) return c.json({ error: 'Two-factor authentication is already on' }, 409)
  return c.json({ ok: true, email: maskEmail(user.email) })
})

// POST /auth/2fa/send-enable — email a confirmation code to turn 2FA on (once per 10s).
authRouter.post('/2fa/send-enable', sessionGuard, rateLimit({ max: 6, windowMs: 60_000, key: '2fa-send-enable' }), async (c) => {
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  if (user.twofa_enabled) return c.json({ error: 'Two-factor authentication is already on' }, 409)
  const wait = twofaSendBlocked(`enable:${user.id}`)
  if (wait) return c.json({ error: `Please wait ${wait}s before requesting another code.`, retry_after: wait }, 429)
  const code = twofaCode()
  await createTwofaCode(c.env.DB, {
    user_id: user.id, code_hash: await hashToken(code), purpose: 'enable',
    expires_at: expiryIso(TWOFA_TTL_DAYS),
  })
  const sentEnable = await sendTwofaCode(c.env, user.email, code)
  if (!sentEnable.ok) {
    return c.json({
      error: 'Could not send the confirmation code email. Check EMAIL_FROM / Cloudflare Email Sending setup.',
      detail: sentEnable.error,
    }, 503)
  }
  markTwofaSent(`enable:${user.id}`)
  return c.json({ ok: true, sent_to: maskEmail(user.email), retry_after: 10 })
})

// POST /auth/2fa/confirm { code } — verify the emailed code and switch 2FA on.
authRouter.post('/2fa/confirm', sessionGuard, rateLimit({ max: 10, windowMs: 60_000, key: '2fa-confirm' }), async (c) => {
  const { code } = await c.req.json().catch(() => ({})) as any
  if (!code) return c.json({ error: 'Code required' }, 400)
  const row = await getLatestTwofaEnableCode(c.env.DB, c.get('userId'))
  if (!row) return c.json({ error: 'No pending code — click “Email me a code” first.' }, 400)
  const attempts = await bumpTwofaAttempts(c.env.DB, row.id)
  if (attempts > 5) {
    await markTwofaUsed(c.env.DB, row.id)
    return c.json({ error: 'Too many incorrect codes. Request a new one.' }, 429)
  }
  if (await hashToken(String(code).trim()) !== row.code_hash) {
    return c.json({ error: 'Incorrect code. Check your email and try again.' }, 401)
  }
  if (!(await markTwofaUsed(c.env.DB, row.id))) return c.json({ error: 'No pending code — click “Email me a code” first.' }, 400)
  await setTwofaEnabled(c.env.DB, c.get('userId'), true)
  return c.json({ ok: true, twofa_enabled: true })
})

// Emailed credentials code (Dec 16): social-only accounts have no password
// they know, so session + inbox proof sets one / turns 2FA off.
async function consumeCredentialsCode(c: any, userId: string, code: unknown): Promise<boolean> {
  if (!code) return false
  const row = await getLatestTwofaCredentialsCode(c.env.DB, userId)
  if (!row) return false
  if ((await bumpTwofaAttempts(c.env.DB, row.id)) > 5) { await markTwofaUsed(c.env.DB, row.id); return false }
  if (await hashToken(String(code).trim()) !== row.code_hash) return false
  return markTwofaUsed(c.env.DB, row.id)
}

authRouter.post('/credentials/send-code', sessionGuard, rateLimit({ max: 6, windowMs: 60_000, key: 'cred-send' }), async (c) => {
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  const wait = twofaSendBlocked(`credentials:${user.id}`)
  if (wait) return c.json({ error: `Please wait ${wait}s before requesting another code.`, retry_after: wait }, 429)
  const code = twofaCode()
  await createTwofaCode(c.env.DB, {
    user_id: user.id, code_hash: await hashToken(code), purpose: 'credentials',
    expires_at: expiryIso(TWOFA_TTL_DAYS),
  })
  const sent = await sendTwofaCode(c.env, user.email, code)
  if (!sent.ok) return c.json({ error: 'Could not send the code email.' }, 503)
  markTwofaSent(`credentials:${user.id}`)
  return c.json({ ok: true, sent_to: maskEmail(user.email), retry_after: 10 })
})

authRouter.post('/set-password', sessionGuard, rateLimit({ max: 10, windowMs: 60_000, key: 'set-pw' }), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const next = String(b.new_password ?? '')
  const err = passwordPolicyError(next)
  if (err) return c.json({ error: err }, 400)
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  if (!(await consumeCredentialsCode(c, user.id, b.code))) {
    return c.json({ error: 'Incorrect or expired code. Request a new one.' }, 403)
  }
  const { hash, salt } = await hashPassword(next)
  const token = readSessionToken(c)
  const keepHash = token ? await hashToken(token) : null
  if (user.role !== 'admin') {
    for (const u of await listUsersByEmail(c.env.DB, user.email)) {
      if (u.role === 'admin') continue
      await setPassword(c.env.DB, u.id, hash, salt)
      if (u.id === user.id && keepHash) await deleteOtherSessions(c.env.DB, u.id, keepHash)
      else await deleteSessionsForUser(c.env.DB, u.id)
    }
  } else {
    await setPassword(c.env.DB, user.id, hash, salt)
    if (keepHash) await deleteOtherSessions(c.env.DB, user.id, keepHash)
  }
  return c.json({ ok: true })
})

// POST /auth/2fa/disable { password } or { code } — turn 2FA off.
authRouter.post('/2fa/disable', sessionGuard, rateLimit({ max: 10, windowMs: 60_000, key: '2fa-disable' }), async (c) => {
  const { password, code } = await c.req.json().catch(() => ({})) as any
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  const ok = code
    ? await consumeCredentialsCode(c, user.id, code)
    : await verifyPassword(String(password ?? ''), user.password_hash, user.password_salt)
  if (!ok) return c.json({ error: code ? 'Incorrect or expired code.' : 'Incorrect password' }, 403)
  await setTwofaEnabled(c.env.DB, user.id, false)
  return c.json({ ok: true, twofa_enabled: false })
})

// POST /auth/logout
authRouter.post('/logout', async (c) => {
  const bearer = readBearerToken(c)
  const token = bearer || readSessionCookie(c)
  if (token && !bearer && !csrfRequestAllowed(c.req.raw, c.env.ALLOWED_PREVIEW_ORIGINS)) {
    return c.json({ error: 'Cross-site request blocked' }, 403)
  }
  if (token) {
    await deleteSessionByTokenHash(c.env.DB, await hashToken(token))
    // Round 1: sign-out must also detach this device's push rows.
    // The client sends its stored Expo token; possessing the session
    // token (checked above) plus the device token is the proof. This
    // works even when the session already expired, because this
    // endpoint deliberately does not sit behind the session guard.
    const b = await c.req.json().catch(() => ({})) as any
    const pushToken = typeof b?.push_token === 'string' ? b.push_token : ''
    if (pushToken) await deletePushToken(c.env.DB, pushToken)
  }
  clearSessionCookie(c)
  return c.json({ ok: true })
})

// POST /auth/forgot-password — always returns ok (no account enumeration).
// The admin login passes role:'admin' so a shared email targets the ADMIN account
// (its reset link carries portal=admin and never touches sibling portal accounts).
authRouter.post('/forgot-password', rateLimit({ max: 5, windowMs: 60_000, key: 'forgot' }), async (c) => {
  const { email, role } = await c.req.json().catch(() => ({})) as any
  const candidates = await listUsersByEmail(c.env.DB, String(email ?? '').trim().toLowerCase())
  const user = role === 'admin'
    ? candidates.find((u) => u.role === 'admin')
    : (candidates.find((u) => u.role !== 'admin') ?? candidates[0])
  if (user) {
    // p454 (audit 64): per-account cap (3/hour, durable D1 bucket) on
    // top of the per-IP limit. When the cap is hit we answer ok and
    // send nothing -- crucially the live reset link is NOT invalidated,
    // so bombing the form can no longer kill a real reset email.
    const claim = await claimRateLimitBucket(c.env.DB, `forgot-email:${user.id}`, 3, 60 * 60 * 1000, Date.now())
    if (!claim.ok) return c.json({ ok: true })
    // Only the newest reset link stays valid — a stale forwarded email can't reset later.
    await invalidateEmailTokens(c.env.DB, user.id, 'reset')
    const token = generateToken()
    await createEmailToken(c.env.DB, user.id, await hashToken(token), 'reset', expiryIso(1 / 24))
    const link = `${baseUrl(c)}/reset-password?token=${token}${user.role === 'admin' ? '&portal=admin' : ''}`
    const sent = await sendEmail(c.env, resetPasswordMessage(user.email, link))
    if (!sent.ok) {
      console.error(`[auth] forgot-password email failed user=${user.id} — ${sent.error}`)
      // Prefer a clear user error over a silent "success" when delivery is broken.
      // Ops detail stays in logs only — never instruct end users to open Cloudflare.
      return c.json({
        error: 'We could not send the reset email. Please try again in a few minutes, or contact support@workinpros.com if it keeps failing.',
        code: sent.code,
      }, 503)
    }
  }
  // No account (or email sent): same ok response to avoid account enumeration.
  return c.json({ ok: true })
})

// POST /auth/reset-password
authRouter.post('/reset-password', rateLimit({ max: 10, windowMs: 60_000, key: 'reset-pw' }), async (c) => {
  const { token, password } = await c.req.json().catch(() => ({})) as any
  const resetPwErr = passwordPolicyError(String(password ?? ''))
  if (!token || resetPwErr) {
    return c.json({ error: resetPwErr || 'Invalid token or password too short' }, 400)
  }
  const res = await consumeEmailToken(c.env.DB, await hashToken(String(token)), 'reset')
  if (!res) return c.json({ error: 'Invalid or expired token' }, 400)
  const { hash, salt } = await hashPassword(String(password))
  // One password per email: apply the reset to every sibling portal account too
  // (admin accounts only reset via their own token, never as a sibling). A reset means
  // the account may be compromised — sign out every device on each affected account.
  const owner = await getUserById(c.env.DB, res.user_id)
  if (owner && owner.role !== 'admin') {
    for (const u of await listUsersByEmail(c.env.DB, owner.email)) {
      if (u.role === 'admin') continue
      await setPassword(c.env.DB, u.id, hash, salt)
      await deleteSessionsForUser(c.env.DB, u.id)
    }
  } else {
    await setPassword(c.env.DB, res.user_id, hash, salt)
    await deleteSessionsForUser(c.env.DB, res.user_id)
  }
  return c.json({ ok: true })
})

// GET /auth/me
authRouter.get('/me', sessionGuard, async (c) => {
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  const pub = toPublicUser(user)
  // Pros who set a logo on their public profile should see it in the top-bar avatar
  // even if users.avatar_key was never set separately.
  if (!pub.avatar_key && user.role === 'pro') {
    const prof = await getProProfile(c.env.DB, user.id)
    if (prof?.logo_key) pub.avatar_key = prof.logo_key
  }
  return c.json({ user: pub })
})

// PATCH /auth/me — update own basic profile (role-specific profiles handled in pros/realtors).
authRouter.patch('/me', sessionGuard, async (c) => {
  const body = await c.req.json().catch(() => ({})) as any
  const fields: Record<string, unknown> = {}
  if (typeof body.full_name === 'string') fields.full_name = body.full_name.trim()
  // A phone change must still be a valid US number — never save junk over a good one.
  if (typeof body.phone === 'string' && body.phone.trim() !== '') {
    const phone = validPhone(body.phone)
    if (!phone) return c.json({ error: 'Enter a valid 10-digit phone number' }, 400)
    fields.phone = phone
  }
  if (typeof body.address === 'string') {
    fields.address = body.address
    const point = body.address.trim() ? await geocode(c.env, body.address) : null
    // Never keep the old point under a new address.
    fields.lat = point?.lat ?? null; fields.lng = point?.lng ?? null
  }
  // Profile photo: an R2 key from a prior /files upload (purpose=profile); null clears it.
  // Ownership check: only keys the caller actually uploaded can be used.
  if (body.avatar_key !== undefined) {
    if (body.avatar_key) {
      const media = await c.env.DB.prepare('SELECT owner_id FROM media WHERE key = ?')
        .bind(String(body.avatar_key)).first<{ owner_id: string | null }>()
      if (!media || media.owner_id !== c.get('userId')) {
        return c.json({ error: 'Invalid avatar upload' }, 400)
      }
      fields.avatar_key = String(body.avatar_key)
    } else {
      fields.avatar_key = null
    }
  }
  await updateUserProfile(c.env.DB, c.get('userId'), fields as any)
  const user = await getUserById(c.env.DB, c.get('userId'))
  return c.json({ user: user ? toPublicUser(user) : null })
})

// POST /auth/change-password — signed-in user changes their own password.
authRouter.post('/change-password', sessionGuard,
  rateLimit({ max: 10, windowMs: 60_000, key: 'change-pw' }), async (c) => {
    const body = await c.req.json().catch(() => ({})) as any
    const current = String(body.current_password ?? '')
    const next = String(body.new_password ?? '')
    const nextErr = passwordPolicyError(next)
    if (nextErr) return c.json({ error: nextErr }, 400)
    const user = await getUserById(c.env.DB, c.get('userId'))
    if (!user) return c.json({ error: 'Not found' }, 404)
    const ok = await verifyPassword(current, user.password_hash, user.password_salt)
    if (!ok) return c.json({ error: 'Current password is incorrect' }, 403)
    const { hash, salt } = await hashPassword(next)
    const token = readSessionToken(c)
    const keepHash = token ? await hashToken(token) : null
    // Keep one password across sibling portal accounts (admin excluded) and revoke
    // their sessions so a stolen sibling cookie cannot survive the change.
    if (user.role !== 'admin') {
      for (const u of await listUsersByEmail(c.env.DB, user.email)) {
        if (u.role === 'admin') continue
        await setPassword(c.env.DB, u.id, hash, salt)
        if (u.id === user.id && keepHash) await deleteOtherSessions(c.env.DB, u.id, keepHash)
        else await deleteSessionsForUser(c.env.DB, u.id)
      }
    } else {
      await setPassword(c.env.DB, user.id, hash, salt)
      if (keepHash) await deleteOtherSessions(c.env.DB, user.id, keepHash)
    }
    return c.json({ ok: true })
  })

// GET /auth/sessions — the signed-in user's active sessions (for Settings → Security).
authRouter.get('/sessions', sessionGuard, async (c) => {
  const token = readSessionToken(c)
  const currentHash = token ? await hashToken(token) : ''
  const rows = await listSessionsForUser(c.env.DB, c.get('userId'))
  const sessions = rows
    .filter((s: any) => s.expires_at >= new Date().toISOString())
    .map((s: any) => ({
      id: s.id,
      created_at: s.created_at,
      expires_at: s.expires_at,
      user_agent: s.user_agent,
      ip: s.ip,
      current: s.token_hash === currentHash,
    }))
  return c.json({ sessions })
})

// POST /auth/sessions/revoke-others — sign out every other device.
authRouter.post('/sessions/revoke-others', sessionGuard, async (c) => {
  const token = readSessionToken(c)
  if (!token) return c.json({ error: 'Not authenticated' }, 401)
  await deleteOtherSessions(c.env.DB, c.get('userId'), await hashToken(token))
  return c.json({ ok: true })
})

// ── Linked portal accounts (same email, one account per role) ─────────────────

// GET /auth/accounts — every sibling account sharing the caller's email (drives the
// portal switcher: existing roles are switch targets, missing ones are "create" links).
authRouter.get('/accounts', sessionGuard, async (c) => {
  const siblings = await listUsersByEmail(c.env.DB, c.get('email'))
  return c.json({
    accounts: siblings.map((u) => ({
      id: u.id, role: u.role, status: u.status, current: u.id === c.get('userId'),
    })),
  })
})

// POST /auth/switch { role } — re-authenticate into the sibling account for that role:
// the current session is revoked and a fresh one is issued for the target account.
authRouter.post('/switch', sessionGuard,
  rateLimit({ max: 10, windowMs: 60_000, key: 'switch-role', backgroundWrite: true }), async (c) => {
    const body = await c.req.json().catch(() => ({})) as any
    const { role } = body
    if (!SWITCH_ROLES.includes(role)) return c.json({ error: 'Invalid role' }, 400)
    const target = await getUserByEmailAndRole(c.env.DB, c.get('email'), role)
    if (!target) return c.json({ error: `You don't have a ${role} account yet` }, 404)
    if (target.status !== 'active') {
      return c.json({ error: `That account is ${target.status}.` }, 403)
    }
    // p454 (audit 56): two-step login protects the TARGET account, not
    // just the one the person happened to sign into first. Switching
    // into a sibling that has 2FA on earns the same emailed-code ticket
    // a fresh login would -- the current session is NOT rotated until
    // /2fa/verify completes for the target.
    if (target.twofa_enabled) {
      const ticket = generateToken()
      await createTwofaCode(c.env.DB, {
        user_id: target.id, code_hash: await pendingCodeHash(), token_hash: await hashToken(ticket),
        purpose: 'login', expires_at: expiryIso(TWOFA_TTL_DAYS),
      })
      return c.json({ twofa_required: true, twofa_token: ticket, email_hint: maskEmail(target.email) })
    }
    const token = readSessionToken(c)
    const session = generateToken()
    await rotateSession(c.env.DB, {
      oldTokenHash: token ? await hashToken(token) : null,
      userId: target.id,
      tokenHash: await hashToken(session),
      expiresAt: expiryIso(),
      meta: sessionMeta(c),
      ...pushHandoffFrom(body),
    })
    setSessionCookie(c, session, target.role)
    return c.json(withMobileSession(c, { user: toPublicUser(target) }, session))
  })

// POST /auth/add-role { role, ... } — a signed-in user opens a second portal account
// under the same email. Identity (name/phone/address/avatar) and the password hash are
// copied so the signup wizard can skip its Account step; role-specific fields ride in
// the body exactly like /register. The session switches to the new account so a
// pro/realtor wizard can continue straight into checkout.
authRouter.post('/add-role', sessionGuard,
  rateLimit({ max: 5, windowMs: 60_000, key: 'add-role' }), async (c) => {
    const body = await c.req.json().catch(() => ({})) as any
    const role = body.role as Role
    // Same public roles as /register. Admin stays rejected by isPublicRegisterRole.
    if (!isPublicRegisterRole(role)) return c.json({ error: 'Invalid role' }, 400)
    const signupBlocked = await assertSignupsOpen(c.env.DB)
    if (signupBlocked) return c.json({ error: signupBlocked }, 403)
    const me = await getUserById(c.env.DB, c.get('userId'))
    if (!me) return c.json({ error: 'Not found' }, 404)
    if (me.role === 'admin') return c.json({ error: 'Admin accounts cannot add portals' }, 403)
    if (role === 'realtor' && body.attest_authorized !== true) {
      return c.json({ error: 'Please confirm you are legally authorized to provide real estate services in your service areas.' }, 400)
    }
    if (await getUserByEmailAndRole(c.env.DB, me.email, role)) {
      return c.json({ error: `You already have a ${role} account — switch to it instead` }, 409)
    }
    // Dec 16: a paid portal is held until verified payment, exactly
    // like a new signup. Homeowner/representative still open at once.
    if (role === 'pro' || role === 'realtor') {
      let referralCode = body.representative_code || body.referral_code || null
      if (!referralCode && me.referred_by_representative_id) {
        const rep = await getRepresentativeByUserId(c.env.DB, me.referred_by_representative_id)
        referralCode = rep?.referral_code || null
      }
      const held = await holdPaidSignup(c.env.DB, {
        origin: 'add-role', role, email: me.email, fullName: me.full_name, phone: me.phone,
        passwordHash: me.password_hash, passwordSalt: me.password_salt,
        address: me.address, lat: me.lat, lng: me.lng,
        referralCode: referralCode ? String(referralCode) : null,
        legalVersion: me.terms_version, attestedAuthorized: role === 'realtor',
        avatarKey: me.avatar_key, sourceUserId: me.id,
        profile: {
          business_name: body.business_name, categories: body.categories,
          service_area_zip: body.service_area_zip, brokerage: body.brokerage, contact: body.contact,
        },
      })
      setPendingSignupCookie(c, held.signupToken)
      return c.json({
        pending_payment: true, role,
        signup_token: held.signupToken, apple_link_token: held.appleLinkToken,
      }, 200)
    }

    const user = await createUser(c.env.DB, {
      role, email: me.email, password_hash: me.password_hash, password_salt: me.password_salt,
      full_name: me.full_name, phone: me.phone, address: me.address, lat: me.lat, lng: me.lng,
    })
    await c.env.DB.prepare(
      `UPDATE users
       SET terms_accepted_at = ?, terms_version = ?,
           privacy_accepted_at = ?, privacy_version = ?, age_18_attested_at = COALESCE(age_18_attested_at, ?), updated_at = ?
       WHERE id = ?`,
    ).bind(
      me.terms_accepted_at, me.terms_version,
      me.privacy_accepted_at, me.privacy_version,
      (me as any).age_18_attested_at ?? me.terms_accepted_at,
      new Date().toISOString(), user.id,
    ).run()
    if ((role as Role) === 'realtor') {
      await c.env.DB.prepare('UPDATE users SET authorized_attested_at = ? WHERE id = ?').bind(new Date().toISOString(), user.id).run()
    }
    if (me.avatar_key) await updateUserProfile(c.env.DB, user.id, { avatar_key: me.avatar_key })
    if (me.email_verified_at) {
      await markEmailVerified(c.env.DB, user.id)
      user.email_verified_at = me.email_verified_at
    }

    // Role-specific profile fields captured by the wizard (same shape as /register).
    if ((role as Role) === 'pro') {
      await c.env.DB.prepare(
        `UPDATE pro_profiles SET business_name = ?, categories = ?, service_area_zip = ?, contact = ?
         WHERE user_id = ?`,
      ).bind(
        String(body.business_name ?? ''),
        JSON.stringify(Array.isArray(body.categories) ? body.categories : []),
        body.service_area_zip ? String(body.service_area_zip) : null,
        body.contact ? String(body.contact) : me.email,
        user.id,
      ).run()
    } else if ((role as Role) === 'realtor') {
      await c.env.DB.prepare(
        `UPDATE realtor_profiles SET brokerage = ?, contact = ? WHERE user_id = ?`,
      ).bind(String(body.brokerage ?? ''), body.contact ? String(body.contact) : me.email, user.id).run()
    } else if (role === 'representative') {
      const code = await uniqueRepresentativeCode(c.env.DB, generateReferralCode)
      await insertRepresentative(c.env.DB, user.id, code)
    }
    // Phase 1: every account gets an affiliate portal — no separate affiliate signup.
    await ensureAffiliatePortal(c.env.DB, user.id)

    if (me.referred_by_representative_id) {
      const existingRep = await getRepresentativeByUserId(c.env.DB, me.referred_by_representative_id)
      if (existingRep) {
        await attributeSignupToRepresentative(c.env.DB, {
          representativeId: existingRep.user_id,
          userId: user.id,
          referralCode: existingRep.referral_code,
          role,
        })
      }
    } else {
      await maybeAttributeRepresentative(c.env, c, user, body.representative_code || body.referral_code)
    }
    await markNewProSignupPaymentRequired(c.env.DB, user)

    await alertAdmins(c.env, 'new_user', `New ${role} portal — ${user.full_name || user.email}`,
      `${user.full_name || 'A user'} (existing ${me.role}) just opened a ${role} account under the ` +
      `same email.\n\nEmail: ${user.email}\n\nSee them in the admin portal → Users tab.`)

    // Re-authenticate as the new account (old session revoked, fresh one issued).
    const token = readSessionToken(c)
    const session = generateToken()
    await rotateSession(c.env.DB, {
      oldTokenHash: token ? await hashToken(token) : null,
      userId: user.id,
      tokenHash: await hashToken(session),
      expiresAt: expiryIso(),
      meta: sessionMeta(c),
      ...pushHandoffFrom(body),
    })
    setSessionCookie(c, session, user.role)
    return c.json(withMobileSession(c, { user: toPublicUser(user) }, session), 201)
  })

// POST /auth/bootstrap — one-time first-admin creation. Inert once any user exists.
// After first admin: delete BOOTSTRAP_SECRET from Worker secrets (ops checklist).
authRouter.post('/bootstrap', rateLimit({ max: 3, windowMs: 60_000, key: 'bootstrap' }), async (c) => {
  const { secret, email, password } = await c.req.json().catch(() => ({})) as any
  // If BOOTSTRAP_SECRET isn't configured, the endpoint is disabled — otherwise a fresh
  // deployment with no secret set would accept `secret: undefined === undefined`.
  if (!c.env.BOOTSTRAP_SECRET || secret !== c.env.BOOTSTRAP_SECRET) return c.json({ error: 'Forbidden' }, 403)
  if (await countUsers(c.env.DB) > 0) return c.json({ error: 'Already initialized' }, 409)
  if (!EMAIL_RE.test(String(email ?? '')) || String(password ?? '').length < 8) {
    return c.json({ error: 'Invalid email or password' }, 400)
  }
  const { hash, salt } = await hashPassword(String(password))
  const admin = await createUser(c.env.DB, {
    role: 'admin', email: String(email), password_hash: hash, password_salt: salt, full_name: 'Admin',
  })
  await markEmailVerified(c.env.DB, admin.id)
  // Owner row required — admin routes deny-by-default when admin_permissions is missing.
  await upsertAdminPermissions(c.env.DB, {
    user_id: admin.id, title: 'Owner', permissions: [], is_owner: true,
  })
  log.warn('auth.bootstrap_used', {
    email: String(email).toLowerCase(),
    note: 'Delete BOOTSTRAP_SECRET from Worker secrets immediately',
  })
  return c.json({
    user: toPublicUser(admin),
    warning: 'Delete BOOTSTRAP_SECRET from Cloudflare Worker secrets now.',
  }, 201)
})

// ── Google OAuth ────────────────────────────────────────────────────────────

// GET /auth/google/status — whether Google OAuth credentials are present (for the login UI).
authRouter.get('/google/status', (c) => c.json({
  configured: googleConfigured(c.env),
  native: nativeGoogleConfigured(c.env),
}))

// POST /auth/google/native { id_token, role?, mode?, accept_terms?, legal_version? }
// Mobile Google Sign-In: verify the ID token and return the same JSON session as password login.
authRouter.post('/google/native', rateLimit({ max: 20, windowMs: 60_000, key: 'google-native' }), async (c) => {
  const body = await c.req.json().catch(() => ({})) as any
  const roleParam = body.role as Role | undefined
  let hasExplicitRole = isPublicRegisterRole(roleParam)
  let role = (hasExplicitRole ? roleParam : 'homeowner') as Role
  const mode = body.mode === 'signup' ? 'signup' : 'login'

  if (!nativeGoogleConfigured(c.env)) {
    return c.json({ error: 'Google sign-in is not set up yet.' }, 503)
  }

  let profile
  try {
    profile = await verifyGoogleIdToken(c.env, String(body.id_token ?? ''))
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Google sign-in failed. Please try again.'
    const status = msg.includes('not configured') ? 503 : 401
    return c.json({ error: msg }, status)
  }

  const legalVersion = acceptedLegalVersion(body.legal_version)
  if (mode === 'signup') {
    const signupBlocked = await assertSignupsOpen(c.env.DB)
    if (signupBlocked) return c.json({ error: signupBlocked }, 403)
    if (body.accept_terms !== true || !legalVersion) {
      return c.json({ error: 'You must accept the current Terms of Service and Privacy Policy before signing up.' }, 400)
    }
    const ageErr71n = agePromiseError(body)
    if (ageErr71n) return c.json({ error: ageErr71n }, 400)
    const forced = await signupRoleForAffiliateReferral(c.env.DB, role, [
      body.representative_code, body.referral_code,
    ], readRepCookie(c.req.header('Cookie')))
    if (forced === 'pro') {
      role = 'pro'
      hasExplicitRole = true
    }
    if (role === 'realtor' && body.attest_authorized !== true) {
      return c.json({ error: 'Please confirm you are legally authorized to provide real estate services in your service areas.' }, 400)
    }
  }

  const siblings = (await listUsersByEmail(c.env.DB, profile.email)).filter((u) => u.role !== 'admin')
  const lastId = await latestSessionUserId(c.env.DB, siblings.map((u) => u.id))
  let user = siblings.length
    ? pickAccountFromSiblings(siblings, {
      lastUserId: lastId,
      preferRole: hasExplicitRole ? role : null,
    })
    : undefined

  if (siblings.length && !user) {
    return c.json({ error: 'This account cannot sign in.' }, 403)
  }

  if (!siblings.length && await getUserByEmail(c.env.DB, profile.email)) {
    return c.json({ error: 'Administrators must sign in with email and password.' }, 403)
  }

  if (!user) {
    if (mode !== 'signup') {
      return c.json({ error: 'No account found for that Google email. Sign up first, or pick another account.' }, 404)
    }
    if (!legalVersion) {
      return c.json({ error: 'You must accept the current Terms of Service and Privacy Policy before signing up.' }, 400)
    }
    const { hash, salt } = await hashPassword(generateToken())
    if (role === 'pro' || role === 'realtor') {
      const held = await holdPaidSignup(c.env.DB, {
        origin: 'social', role, email: profile.email, fullName: profile.name ?? '',
        passwordHash: hash, passwordSalt: salt,
        referralCode: body.referral_code || body.representative_code || null,
        legalVersion, attestedAuthorized: role === 'realtor', authProvider: 'google',
      })
      return c.json({ pending_payment: true, role, signup_token: held.signupToken, apple_link_token: held.appleLinkToken })
    }
    user = await createUser(c.env.DB, {
      role, email: profile.email, password_hash: hash, password_salt: salt,
      full_name: profile.name ?? '',
    })
    const acceptedAt = new Date().toISOString()
    await c.env.DB.prepare(
      `UPDATE users
       SET terms_accepted_at = ?, terms_version = ?,
           privacy_accepted_at = ?, privacy_version = ?, age_18_attested_at = COALESCE(age_18_attested_at, ?), updated_at = ?
       WHERE id = ?`,
    ).bind(acceptedAt, legalVersion, acceptedAt, legalVersion, acceptedAt, acceptedAt, user.id).run()
    if ((role as Role) === 'realtor') {
      await c.env.DB.prepare('UPDATE users SET authorized_attested_at = ? WHERE id = ?').bind(acceptedAt, user.id).run()
    }
    if (profile.email_verified) await markEmailVerified(c.env.DB, user.id)
    await alertAdmins(c.env, 'new_user', `New ${role} signup — ${user.full_name || user.email}`,
      `${user.full_name || 'A new user'} just created a ${role} account via Google.\n\n` +
      `Email: ${user.email}\n\nSee them in the admin portal → Users tab.`)
    if (role === 'representative') {
      const code = await uniqueRepresentativeCode(c.env.DB, generateReferralCode)
      await insertRepresentative(c.env.DB, user.id, code)
    }
    // Phase 1: every account gets an affiliate portal — no separate affiliate signup.
    await ensureAffiliatePortal(c.env.DB, user.id)
    await maybeAttributeRepresentative(c.env, c, user, body.referral_code || body.representative_code)
    await markNewProSignupPaymentRequired(c.env.DB, user)
  }

  const loginBlock = await assertAccountMayLogin(c.env, user)
  if (loginBlock) return c.json({ error: loginBlock }, 403)

  if (user.auth_provider !== 'google') await setAuthProvider(c.env.DB, user.id, 'google')

  if (user.twofa_enabled) {
    const ticket = generateToken()
    await createTwofaCode(c.env.DB, {
      user_id: user.id, code_hash: await pendingCodeHash(), token_hash: await hashToken(ticket),
      purpose: 'login', expires_at: expiryIso(TWOFA_TTL_DAYS),
    })
    return c.json({ twofa_required: true, twofa_token: ticket, email_hint: maskEmail(user.email) })
  }

  const session = generateToken()
  await createSession(c.env.DB, user.id, await hashToken(session), expiryIso(), sessionMeta(c))
  setSessionCookie(c, session, user.role)
  return c.json(withMobileSession(c, { user: toPublicUser(user) }, session))
})

// GET /auth/google?role=homeowner|pro|realtor — start the OAuth flow.
authRouter.get('/google', async (c) => {
  if (!googleConfigured(c.env)) {
    return c.redirect('/login?error=' + encodeURIComponent(
      'Google sign-in is not set up yet. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (Admin → API Keys, or .dev.vars locally).'
    ))
  }
  const roleParam = c.req.query('role') as Role | undefined
  const safeRole = roleParam && isPublicRegisterRole(roleParam) ? roleParam : ''
  // Explicit ?mode= wins. Otherwise: role without mode = signup (legacy signup buttons);
  // no role = login.
  const modeParam = c.req.query('mode')
  const mode = modeParam === 'login' ? 'login'
    : modeParam === 'signup' ? 'signup'
    : (safeRole ? 'signup' : 'login')
  const legalVersion = acceptedLegalVersion(c.req.query('legal_version'))
  if (mode === 'signup') {
    const signupBlocked = await assertSignupsOpen(c.env.DB)
    if (signupBlocked) {
      return c.redirect('/login?error=' + encodeURIComponent(signupBlocked))
    }
    if (c.req.query('accept_terms') !== '1' || !legalVersion) {
      return c.redirect('/login?error=' + encodeURIComponent(
        'You must accept the current Terms of Service and Privacy Policy before signing up.'
      ))
    }
    if (safeRole === 'realtor' && c.req.query('attest_authorized') !== '1') {
      return c.redirect('/login?error=' + encodeURIComponent(
        'Please confirm you are legally authorized to provide real estate services in your service areas.'
      ))
    }
  }
  const nonce = generateToken()
  // Use "none" when login has no role so the callback can detect multi-account emails.
  const state = await signGoogleState(c.env, { n: nonce, r: safeRole || 'none', m: mode })
  // CSRF: store the nonce in a short-lived cookie and compare on callback.
  const secure = cookieSecure(c)
  c.header('Set-Cookie',
    `${OAUTH_STATE_COOKIE}=${nonce}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure ? '; Secure' : ''}`,
    { append: true })
  c.header('Set-Cookie',
    mode === 'signup'
      ? `${OAUTH_LEGAL_COOKIE}=${legalVersion}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure ? '; Secure' : ''}`
      : `${OAUTH_LEGAL_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`,
    { append: true })
  // Optional post-login redirect (from /login?next=/…). Only same-origin relative paths.
  const nextSafe = safeRelativeNext(c.req.query('next'))
  if (nextSafe) {
    c.header('Set-Cookie',
      `${OAUTH_NEXT_COOKIE}=${encodeURIComponent(nextSafe)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure ? '; Secure' : ''}`,
      { append: true })
  } else {
    c.header('Set-Cookie',
      `${OAUTH_NEXT_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`,
      { append: true })
  }
  // Realtor referral code for homeowner Google signup attribution.
  const refRaw = String(c.req.query('ref') ?? '').trim().slice(0, 64)
  if (refRaw && /^[A-Za-z0-9_-]+$/.test(refRaw)) {
    c.header('Set-Cookie',
      `${OAUTH_REF_COOKIE}=${encodeURIComponent(refRaw)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure ? '; Secure' : ''}`,
      { append: true })
  } else {
    c.header('Set-Cookie',
      `${OAUTH_REF_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`,
      { append: true })
  }
  return c.redirect(buildAuthUrl(c.env, baseUrl(c), state))
})

// GET /auth/google/callback — exchange code, find/create user, set session, redirect.
authRouter.get('/google/callback', async (c) => {
  const code = c.req.query('code')
  const state = c.req.query('state') ?? ''
  // #70: the state is HMAC-sealed (auth/googleState) — role/mode are
  // trusted only after the signature verifies, exactly like Apple's.
  const sealed = await readGoogleState(c.env, state)
  if (!sealed) {
    return c.redirect('/login?error=' + encodeURIComponent('Sign-in could not be verified. Please try again.'))
  }
  const nonce = sealed.n
  const roleRaw = sealed.r
  const modeRaw = sealed.m
  let hasExplicitRole = isPublicRegisterRole(roleRaw)
  let role = (hasExplicitRole ? roleRaw : 'homeowner') as Role
  const mode = modeRaw === 'signup' ? 'signup' : 'login'
  const legalVersion = acceptedLegalVersion(readNamedCookie(c, OAUTH_LEGAL_COOKIE))

  // Verify CSRF state.
  const cookieNonce = readNamedCookie(c, OAUTH_STATE_COOKIE)
  c.header('Set-Cookie', `${OAUTH_STATE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`, { append: true })
  c.header('Set-Cookie', `${OAUTH_LEGAL_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`, { append: true })
  if (!code || !nonce || !cookieNonce || cookieNonce !== nonce) {
    return c.redirect('/login?error=' + encodeURIComponent('Sign-in could not be verified. Please try again.'))
  }

  try {
    const accessToken = await exchangeCode(c.env, baseUrl(c), code)
    const profile = await fetchProfile(accessToken)
    // Reject unverified Google emails — otherwise anyone could claim an address Google has not confirmed.
    if (!profile.email_verified) {
      return c.redirect('/login?error=' + encodeURIComponent(
        'Your Google email is not verified. Verify it in your Google account, then try again.'
      ))
    }

    let refCode = ''
    try { refCode = decodeURIComponent(readNamedCookie(c, OAUTH_REF_COOKIE) || '') } catch { /* ignore */ }
    refCode = refCode.trim().slice(0, 64)
    if (mode === 'signup') {
      const forced = await signupRoleForAffiliateReferral(c.env.DB, role, [
        refCode,
      ], readRepCookie(c.req.header('Cookie')))
      if (forced === 'pro') {
        role = 'pro'
        hasExplicitRole = true
      }
    }

    // One account per role per email: pick the sibling that matches the requested role.
    // Login without an explicit role + multiple siblings → role picker backed by a
    // short-lived ticket. Google already verified this email, so choosing a role
    // must not start Google again.
    // Login without an explicit role + one sibling → that account.
    // Only an explicit signup (?mode=signup&role=) may create a new role account.
    const siblings = (await listUsersByEmail(c.env.DB, profile.email))
      .filter((u) => u.role !== 'admin')
    const lastId = await latestSessionUserId(c.env.DB, siblings.map((u) => u.id))
    const plan = planGoogleCallback({
      mode,
      explicitRole: hasExplicitRole ? role : null,
      siblings: siblings.map((u) => ({ id: u.id, role: u.role, status: u.status })),
      preferredUserId: lastId,
    })

    if (plan.action === 'choose_role' || plan.action === 'role_unavailable') {
      let nextRaw = ''
      try { nextRaw = decodeURIComponent(readNamedCookie(c, OAUTH_NEXT_COOKIE) || '') } catch { nextRaw = '' }
      const handoff = await buildGoogleRoleHandoff(c.env.DB, {
        email: profile.email,
        googleSub: profile.sub ?? null,
        accounts: plan.accounts,
        nextPath: nextRaw,
        secure: cookieSecure(c),
        unavailable: plan.action === 'role_unavailable',
      })
      c.header('Set-Cookie', handoff.cookie, { append: true })
      c.header('Set-Cookie', `${OAUTH_NEXT_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`, { append: true })
      c.header('Set-Cookie', `${OAUTH_REF_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`, { append: true })
      return c.redirect(handoff.location)
    }

    let user = plan.action === 'login'
      ? siblings.find((u) => u.id === plan.userId)
      : undefined

    // Admin is privileged: never created or signed in via Google. Admins use the password-only
    // admin portal. Public signup roles are validated with isPublicRegisterRole, so OAuth
    // can never mint an admin.
    if (!siblings.length && await getUserByEmail(c.env.DB, profile.email)) {
      return c.redirect('/admin-login?error=' +
        encodeURIComponent('Administrators must sign in with email and password.'))
    }

    let isNewUser = false
    if (!user) {
      // Login must never mint accounts — only explicit signup may create.
      if (plan.action !== 'signup') {
        return c.redirect('/login?error=' + encodeURIComponent(
          'No account found for that Google email. Sign up first, or pick another account.'
        ))
      }
      const signupRole = plan.role as Role
      if (!legalVersion) {
        return c.redirect('/login?error=' + encodeURIComponent(
          'Terms acceptance expired. Return to signup and accept the current policies.'
        ))
      }
      const signupBlocked = await assertSignupsOpen(c.env.DB)
      if (signupBlocked) {
        return c.redirect('/login?error=' + encodeURIComponent(signupBlocked))
      }
      // New account via Google — random unusable password; verified since Google confirms email.
      const { hash, salt } = await hashPassword(generateToken())
      if (signupRole === 'pro' || signupRole === 'realtor') {
        const held = await holdPaidSignup(c.env.DB, {
          origin: 'social', role: signupRole, email: profile.email, fullName: profile.name ?? '',
          passwordHash: hash, passwordSalt: salt, referralCode: refCode || null,
          legalVersion, attestedAuthorized: signupRole === 'realtor', authProvider: 'google',
        })
        setPendingSignupCookie(c, held.signupToken)
        c.header('Set-Cookie', `${OAUTH_REF_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`, { append: true })
        return c.redirect(`/signup?pending_payment=1&role=${signupRole}`)
      }
      user = await createUser(c.env.DB, {
        role: signupRole, email: profile.email, password_hash: hash, password_salt: salt,
        full_name: profile.name ?? '',
      })
      const acceptedAt = new Date().toISOString()
      await c.env.DB.prepare(
        `UPDATE users
         SET terms_accepted_at = ?, terms_version = ?,
             privacy_accepted_at = ?, privacy_version = ?, age_18_attested_at = COALESCE(age_18_attested_at, ?), updated_at = ?
         WHERE id = ?`,
      ).bind(acceptedAt, legalVersion, acceptedAt, legalVersion, acceptedAt, acceptedAt, user.id).run()
      if ((signupRole as Role) === 'realtor') {
        await c.env.DB.prepare('UPDATE users SET authorized_attested_at = ? WHERE id = ?').bind(acceptedAt, user.id).run()
      }
      if (profile.email_verified) await markEmailVerified(c.env.DB, user.id)
      isNewUser = true
      await alertAdmins(c.env, 'new_user', `New ${signupRole} signup — ${user.full_name || user.email}`,
        `${user.full_name || 'A new user'} just created a ${signupRole} account via Google.\n\n` +
        `Email: ${user.email}\n\nSee them in the admin portal → Users tab.`)
      if (signupRole === 'representative') {
        const code = await uniqueRepresentativeCode(c.env.DB, generateReferralCode)
        await insertRepresentative(c.env.DB, user.id, code)
      }
      // Phase 1: every account gets an affiliate portal — no separate affiliate signup.
      await ensureAffiliatePortal(c.env.DB, user.id)

      await maybeAttributeRepresentative(c.env, c, user, refCode)
      await markNewProSignupPaymentRequired(c.env.DB, user)
    }

    // Always clear the OAuth referral cookie after callback (used or not).
    c.header('Set-Cookie', `${OAUTH_REF_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`, { append: true })
    const loginBlock = await assertAccountMayLogin(c.env, user)
    if (loginBlock) {
      return c.redirect('/login?error=' + encodeURIComponent(loginBlock))
    }

    // Record the Google linkage so Settings → Connected accounts reflects it.
    if (user.auth_provider !== 'google') await setAuthProvider(c.env.DB, user.id, 'google')

    // 2FA parity: an account with two-step verification on must enter the emailed code
    // even via Google — otherwise OAuth would be a bypass. Same ticket flow as password login.
    if (user.twofa_enabled) {
      const ticket = generateToken()
      await createTwofaCode(c.env.DB, {
        user_id: user.id, code_hash: await pendingCodeHash(), token_hash: await hashToken(ticket),
        purpose: 'login', expires_at: expiryIso(TWOFA_TTL_DAYS),
      })
      return c.redirect(`/login?twofa=${encodeURIComponent(ticket)}&hint=${encodeURIComponent(maskEmail(user.email))}`)
    }

    const session = generateToken()
    await createSession(c.env.DB, user.id, await hashToken(session), expiryIso(), sessionMeta(c))
    setSessionCookie(c, session, user.role)
    const nextCookie = readNamedCookie(c, OAUTH_NEXT_COOKIE)
    c.header('Set-Cookie', `${OAUTH_NEXT_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`, { append: true })
    let next = ''
    try { next = nextCookie ? decodeURIComponent(nextCookie) : '' } catch { next = '' }
    // Ignore auth/onboarding dead-ends so returning users land on their dashboard.
    next = oauthLoginNext(next)
    // First-time Google users finish their profile (phone, location); returning users honor ?next=.
    // Pros/realtors must subscribe before using the marketplace — send them to Billing after setup.
    if (isNewUser) {
      if (user.role === 'representative') {
        return c.redirect(DASHBOARD.representative)
      }
      const afterProfile =
        (user.role === 'pro' || user.role === 'realtor')
          ? '/billing'
          : next
      return c.redirect(
        '/complete-profile' + (afterProfile ? `?next=${encodeURIComponent(afterProfile)}` : ''),
      )
    }
    const paymentPath = unpaidNewProBillingPath(user)
    if (paymentPath) return c.redirect(paymentPath)
    return c.redirect(next || (DASHBOARD[user.role] ?? '/'))
  } catch (err) {
    console.error('[google oauth]', err)
    return c.redirect('/login?error=' + encodeURIComponent('Google sign-in failed. Please try again.'))
  }
})

function clearRoleTicketCookie(c: any) {
  const secure = cookieSecure(c)
  c.header('Set-Cookie',
    `${ROLE_TICKET_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`,
    { append: true })
}

// POST /auth/google/choose-role { role, ticket? }
// Completes a multi-role Google login using the ticket from the first Google
// callback. Does not talk to Google. Admin and any role outside the ticket fail.
authRouter.post('/google/choose-role', rateLimit({ max: 12, windowMs: 60_000, key: 'google-choose-role' }), async (c) => {
  const body = await c.req.json().catch(() => ({})) as any
  const presented = presentedRoleTicket(readNamedCookie(c, ROLE_TICKET_COOKIE), body?.ticket)
  if (presented === 'mismatch' || !presented) {
    return c.json({
      error: ticketFailureMessage(presented === 'mismatch' ? 'mismatch' : 'missing'),
    }, 401)
  }

  const peeked = await peekGoogleRoleTicket(c.env.DB, presented)
  if (peeked.state !== 'ok') {
    clearRoleTicketCookie(c)
    return c.json({ error: ticketFailureMessage(peeked.state) }, 401)
  }
  // A ticket only spends at the provider that issued it (audit #1: Apple web
  // tickets share this table now — an Apple ticket is not a Google ticket).
  if (peeked.provider !== 'google') {
    clearRoleTicketCookie(c)
    return c.json({ error: ticketFailureMessage('missing') }, 401)
  }
  const requestedId = userIdForTicketRole(peeked.accounts, body?.role)
  if (!requestedId) {
    return c.json({ error: 'That role is not available for this Google sign-in.' }, 403)
  }

  const consumed = await takeGoogleRoleTicket(c.env.DB, presented)
  if (!consumed || consumed.provider !== 'google') {
    clearRoleTicketCookie(c)
    return c.json({ error: ticketFailureMessage('used') }, 401)
  }
  const userId = userIdForTicketRole(consumed.accounts, body?.role)
  if (!userId || userId !== requestedId) {
    clearRoleTicketCookie(c)
    return c.json({ error: 'That role is not available for this Google sign-in.' }, 403)
  }

  const user = await getUserById(c.env.DB, userId)
  if (!user || user.role !== body?.role || await hashToken(user.email.toLowerCase()) !== consumed.emailHash) {
    clearRoleTicketCookie(c)
    return c.json({ error: 'That account is no longer available. Continue with Google again.' }, 403)
  }
  const loginBlock = await assertAccountMayLogin(c.env, user)
  if (loginBlock) {
    clearRoleTicketCookie(c)
    return c.json({ error: loginBlock }, 403)
  }

  clearRoleTicketCookie(c)
  if (user.auth_provider !== 'google') await setAuthProvider(c.env.DB, user.id, 'google')

  // 2FA parity: Google verified the email, but the selected account still requires
  // the emailed code before a session exists.
  if (user.twofa_enabled) {
    const ticket = generateToken()
    await createTwofaCode(c.env.DB, {
      user_id: user.id, code_hash: await pendingCodeHash(), token_hash: await hashToken(ticket),
      purpose: 'login', expires_at: expiryIso(TWOFA_TTL_DAYS),
    })
    return c.json({
      twofa_required: true,
      twofa_token: ticket,
      email_hint: maskEmail(user.email),
      next: unpaidNewProBillingPath(user) || consumed.nextPath,
    })
  }

  const session = generateToken()
  await createSession(c.env.DB, user.id, await hashToken(session), expiryIso(), sessionMeta(c))
  setSessionCookie(c, session, user.role)
  return c.json(withMobileSession(c, {
    user: toPublicUser(user),
    next: unpaidNewProBillingPath(user) || consumed.nextPath,
  }, session))
})

// POST /auth/apple/choose-role { role, ticket? }
// Audit #1: completes a multi-role Apple WEB login using the same role
// ticket the Google flow above uses (one shared ticket path — the Apple web
// callback issues a provider='apple' ticket, and this endpoint is the only
// place that can spend it). Does not talk to Apple again. Admin and any
// role outside the ticket fail.
authRouter.post('/apple/choose-role', rateLimit({ max: 12, windowMs: 60_000, key: 'apple-choose-role' }), async (c) => {
  const body = await c.req.json().catch(() => ({})) as any
  const presented = presentedRoleTicket(readNamedCookie(c, ROLE_TICKET_COOKIE), body?.ticket)
  if (presented === 'mismatch' || !presented) {
    return c.json({
      error: ticketFailureMessage(presented === 'mismatch' ? 'mismatch' : 'missing', 'apple'),
    }, 401)
  }

  const peeked = await peekGoogleRoleTicket(c.env.DB, presented)
  if (peeked.state !== 'ok') {
    clearRoleTicketCookie(c)
    return c.json({ error: ticketFailureMessage(peeked.state, 'apple') }, 401)
  }
  if (peeked.provider !== 'apple') {
    clearRoleTicketCookie(c)
    return c.json({ error: ticketFailureMessage('missing', 'apple') }, 401)
  }
  const requestedId = userIdForTicketRole(peeked.accounts, body?.role)
  if (!requestedId) {
    return c.json({ error: 'That role is not available for this Apple sign-in.' }, 403)
  }

  const consumed = await takeGoogleRoleTicket(c.env.DB, presented)
  if (!consumed || consumed.provider !== 'apple') {
    clearRoleTicketCookie(c)
    return c.json({ error: ticketFailureMessage('used', 'apple') }, 401)
  }
  const userId = userIdForTicketRole(consumed.accounts, body?.role)
  if (!userId || userId !== requestedId) {
    clearRoleTicketCookie(c)
    return c.json({ error: 'That role is not available for this Apple sign-in.' }, 403)
  }

  const user = await getUserById(c.env.DB, userId)
  if (!user || user.role !== body?.role || await hashToken(user.email.toLowerCase()) !== consumed.emailHash) {
    clearRoleTicketCookie(c)
    return c.json({ error: 'That account is no longer available. Continue with Apple again.' }, 403)
  }
  const loginBlock = await assertAccountMayLogin(c.env, user)
  if (loginBlock) {
    clearRoleTicketCookie(c)
    return c.json({ error: loginBlock }, 403)
  }

  clearRoleTicketCookie(c)
  // Record the Apple linkage the verified callback proved, same as the
  // direct Apple login path does in resolveAppleAccount.
  if (consumed.appleSub && !user.apple_sub) {
    const taken = await getUserByAppleSub(c.env.DB, consumed.appleSub)
    if (!taken) await setAppleSub(c.env.DB, user.id, consumed.appleSub)
  }
  if (user.auth_provider !== 'apple') await setAuthProvider(c.env.DB, user.id, 'apple')

  // 2FA parity: Apple verified the email, but the selected account still
  // requires the emailed code before a session exists.
  if (user.twofa_enabled) {
    const ticket = generateToken()
    await createTwofaCode(c.env.DB, {
      user_id: user.id, code_hash: await pendingCodeHash(), token_hash: await hashToken(ticket),
      purpose: 'login', expires_at: expiryIso(TWOFA_TTL_DAYS),
    })
    return c.json({
      twofa_required: true,
      twofa_token: ticket,
      email_hint: maskEmail(user.email),
      next: unpaidNewProBillingPath(user) || consumed.nextPath,
    })
  }

  const session = generateToken()
  await createSession(c.env.DB, user.id, await hashToken(session), expiryIso(), sessionMeta(c))
  setSessionCookie(c, session, user.role)
  return c.json(withMobileSession(c, {
    user: toPublicUser(user),
    next: unpaidNewProBillingPath(user) || consumed.nextPath,
  }, session))
})

// ── Sign in with Apple ───────────────────────────────────────────────────────

authRouter.get('/apple/status', (c) => c.json({
  configured: appleWebConfigured(c.env),
  native: appleNativeConfigured(c.env),
}))

// POST /auth/apple/native { identity_token, full_name?, role?, mode?, accept_terms?, legal_version? }
authRouter.post('/apple/native', rateLimit({ max: 20, windowMs: 60_000, key: 'apple-native' }), async (c) => {
  const body = await c.req.json().catch(() => ({})) as any
  const roleParam = body.role as Role | undefined
  const hasExplicitRole = isPublicRegisterRole(roleParam)
  const role = (hasExplicitRole ? roleParam : 'homeowner') as Role
  const mode = body.mode === 'signup' ? 'signup' : 'login'

  if (!appleNativeConfigured(c.env)) {
    return c.json({ error: 'Apple sign-in is not set up yet.' }, 503)
  }

  let profile
  try {
    profile = await verifyAppleIdentityToken(c.env, String(body.identity_token ?? body.id_token ?? ''))
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Apple sign-in failed. Please try again.'
    const status = msg.includes('not configured') ? 503 : 401
    return c.json({ error: msg }, status)
  }
  const extraName = parseAppleFullName(body.full_name)
  if (extraName && !profile.name) profile = { ...profile, name: extraName }

  if (mode === 'signup') {
    const ageErr71a = agePromiseError(body)
    if (ageErr71a) return c.json({ error: ageErr71a }, 400)
  }

  const resolved = await resolveAppleAccount({
    env: c.env,
    profile,
    mode,
    role,
    hasExplicitRole,
    acceptTerms: body.accept_terms === true,
    legalVersion: String(body.legal_version ?? ''),
    referralCode: body.referral_code || body.representative_code || readRepCookie(c.req.header('Cookie')) || '',
    attestedAuthorized: body.attest_authorized === true,
  })
  if (resolved.type === 'error') return c.json({ error: resolved.error }, resolved.status as any)
  if (resolved.type === 'pending') {
    return c.json({ pending_payment: true, role: resolved.role, signup_token: resolved.signupToken, apple_link_token: resolved.appleLinkToken })
  }
  if (resolved.type === 'choose') {
    return c.json({
      choose_role: true,
      roles: resolved.roles,
      ...(resolved.error ? { error: resolved.error } : {}),
    }, resolved.error ? 409 : 200)
  }

  const user = resolved.user
  const loginBlock = await assertAccountMayLogin(c.env, user)
  if (loginBlock) return c.json({ error: loginBlock }, 403)

  if (user.twofa_enabled) {
    const ticket = generateToken()
    await createTwofaCode(c.env.DB, {
      user_id: user.id, code_hash: await pendingCodeHash(), token_hash: await hashToken(ticket),
      purpose: 'login', expires_at: expiryIso(TWOFA_TTL_DAYS),
    })
    return c.json({ twofa_required: true, twofa_token: ticket, email_hint: maskEmail(user.email) })
  }

  const session = generateToken()
  await createSession(c.env.DB, user.id, await hashToken(session), expiryIso(), sessionMeta(c))
  setSessionCookie(c, session, user.role)
  return c.json(withMobileSession(c, { user: toPublicUser(user) }, session))
})

authRouter.get('/apple', async (c) => {
  if (!appleWebConfigured(c.env)) {
    return c.redirect('/login?error=' + encodeURIComponent(
      'Apple sign-in is not set up yet. Add APPLE_CLIENT_ID (Admin → API Keys).'
    ))
  }
  const roleParam = c.req.query('role') as Role | undefined
  const safeRole = roleParam && isPublicRegisterRole(roleParam) ? roleParam : ''
  const modeParam = c.req.query('mode')
  const mode = modeParam === 'login' ? 'login'
    : modeParam === 'signup' ? 'signup'
    : (safeRole ? 'signup' : 'login')
  const legalVersion = acceptedLegalVersion(c.req.query('legal_version'))
  if (mode === 'signup') {
    const signupBlocked = await assertSignupsOpen(c.env.DB)
    if (signupBlocked) {
      return c.redirect('/login?error=' + encodeURIComponent(signupBlocked))
    }
    if (c.req.query('accept_terms') !== '1' || !legalVersion) {
      return c.redirect('/login?error=' + encodeURIComponent(
        'You must accept the current Terms of Service and Privacy Policy before signing up.'
      ))
    }
    if (safeRole === 'realtor' && c.req.query('attest_authorized') !== '1') {
      return c.redirect('/login?error=' + encodeURIComponent(
        'Please confirm you are legally authorized to provide real estate services in your service areas.'
      ))
    }
  }
  const nextSafe = safeRelativeNext(c.req.query('next'))
  const refRaw = String(c.req.query('ref') ?? '').trim().slice(0, 64)
  const ref = refRaw && /^[A-Za-z0-9_-]+$/.test(refRaw) ? refRaw : ''
  let state: string
  try {
    state = await signAppleState(c.env, {
      r: safeRole,
      m: mode,
      next: nextSafe,
      ref,
      legal: mode === 'signup' ? legalVersion ?? '' : '',
    })
  } catch (err) {
    console.error('[apple oauth]', err)
    return c.redirect('/login?error=' + encodeURIComponent('Apple sign-in is not set up yet.'))
  }
  return c.redirect(buildAppleAuthUrl(c.env, baseUrl(c), state))
})

async function finishAppleWebCallback(c: any): Promise<Response> {
  const body = c.req.method === 'POST'
    ? await c.req.parseBody().catch(() => ({}))
    : {}
  const q = c.req.query.bind(c.req)
  const idToken = String((body as any).id_token || q('id_token') || '')
  const stateRaw = String((body as any).state || q('state') || '')
  const userForm = parseAppleUserForm((body as any).user)
  const errQ = String((body as any).error || q('error') || '')
  if (errQ) {
    return c.redirect('/login?error=' + encodeURIComponent(
      errQ === 'user_cancelled_authorize' ? 'Apple sign-in was cancelled.' : 'Apple sign-in failed. Please try again.'
    ))
  }
  const state = await readAppleState(c.env, stateRaw)
  if (!state || !idToken) {
    return c.redirect('/login?error=' + encodeURIComponent('Sign-in could not be verified. Please try again.'))
  }
  const hasExplicitRole = isPublicRegisterRole(state.r)
  const role = (hasExplicitRole ? state.r : 'homeowner') as Role
  const mode = state.m === 'signup' ? 'signup' : 'login'

  try {
    let profile = await verifyAppleIdentityToken(c.env, idToken)
    if (userForm.email && !profile.email) profile = { ...profile, email: userForm.email }
    if (userForm.name && !profile.name) profile = { ...profile, name: userForm.name }

    const resolved = await resolveAppleAccount({
      env: c.env,
      profile,
      mode,
      role,
      hasExplicitRole,
      acceptTerms: mode === 'signup',
      legalVersion: state.legal,
      referralCode: state.ref,
      attestedAuthorized: mode === 'signup' && role === 'realtor',
    })
    if (resolved.type === 'error') {
      const dest = resolved.status === 403 && resolved.error.includes('Administrator')
        ? '/admin-login'
        : '/login'
      return c.redirect(`${dest}?error=` + encodeURIComponent(resolved.error))
    }
    if (resolved.type === 'pending') {
      setPendingSignupCookie(c, resolved.signupToken)
      return c.redirect(`/signup?pending_payment=1&role=${resolved.role}`)
    }
    if (resolved.type === 'choose') {
      // Audit #1: same role-ticket handoff the Google web callback uses.
      // Apple already verified this email, so choosing a role must not start
      // Apple again — the ticket (HttpOnly cookie, hash in D1) carries the
      // allowed role → account map and POST /auth/apple/choose-role finishes
      // the sign-in. Before this, the callback only named the roles in the
      // URL and the login page had no working way to spend the choice.
      const siblings = (await listUsersByEmail(c.env.DB, profile.email || ''))
        .filter((u) => u.role !== 'admin' && accountCanLogin(u))
      const accounts = accountsFromSiblings(siblings)
      const usable = resolved.roles.filter((r) => accounts[r])
      if (profile.email && usable.length > 1) {
        const handoff = await buildAppleRoleHandoff(c.env.DB, {
          email: profile.email,
          appleSub: profile.sub ?? null,
          accounts: Object.fromEntries(usable.map((r) => [r, accounts[r]])),
          nextPath: state.next,
          secure: cookieSecure(c),
        })
        c.header('Set-Cookie', handoff.cookie, { append: true })
        return c.redirect(handoff.location)
      }
      const roles = resolved.roles.join(',')
      return c.redirect(
        '/login?choose_role=1&roles=' + encodeURIComponent(roles) +
        '&error=' + encodeURIComponent(resolved.error || 'You have more than one account. Pick a role, then continue with Apple.')
      )
    }

    const user = resolved.user
    const loginBlock = await assertAccountMayLogin(c.env, user)
    if (loginBlock) {
      return c.redirect('/login?error=' + encodeURIComponent(loginBlock))
    }

    if (user.twofa_enabled) {
      const ticket = generateToken()
      await createTwofaCode(c.env.DB, {
        user_id: user.id, code_hash: await pendingCodeHash(), token_hash: await hashToken(ticket),
        purpose: 'login', expires_at: expiryIso(TWOFA_TTL_DAYS),
      })
      return c.redirect(`/login?twofa=${encodeURIComponent(ticket)}&hint=${encodeURIComponent(maskEmail(user.email))}`)
    }

    const session = generateToken()
    await createSession(c.env.DB, user.id, await hashToken(session), expiryIso(), sessionMeta(c))
    setSessionCookie(c, session, user.role)
    let next = safeRelativeNext(state.next)
    const nextPath = next.split(/[?#]/)[0] || next
    if (
      !next ||
      nextPath === '/' ||
      nextPath === '/login' ||
      nextPath === '/admin-login' ||
      nextPath === '/complete-profile' ||
      nextPath === '/forgot-password' ||
      nextPath === '/reset-password' ||
      nextPath === '/verify-email' ||
      nextPath === '/email-verified' ||
      nextPath === '/portal'
    ) {
      next = ''
    }
    if (resolved.isNewUser) {
      if (user.role === 'representative') {
        return c.redirect(DASHBOARD.representative)
      }
      const afterProfile =
        (user.role === 'pro' || user.role === 'realtor')
          ? '/billing'
          : next
      return c.redirect(
        '/complete-profile' + (afterProfile ? `?next=${encodeURIComponent(afterProfile)}` : ''),
      )
    }
    const paymentPath = unpaidNewProBillingPath(user)
    if (paymentPath) return c.redirect(paymentPath)
    return c.redirect(next || (DASHBOARD[user.role] ?? '/'))
  } catch (err) {
    console.error('[apple oauth]', err)
    return c.redirect('/login?error=' + encodeURIComponent('Apple sign-in failed. Please try again.'))
  }
}

authRouter.post('/apple/callback', rateLimit({ max: 30, windowMs: 60_000, key: 'apple-cb' }), (c) => finishAppleWebCallback(c))
authRouter.get('/apple/callback', rateLimit({ max: 30, windowMs: 60_000, key: 'apple-cb' }), (c) => finishAppleWebCallback(c))

function readNamedCookie(c: any, name: string): string | null {
  const raw = c.req.header('Cookie') ?? ''
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return v.join('=') || null
  }
  return null
}
