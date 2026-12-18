// Find or create a WorkinPros account from a verified Apple identity.
// `sub` is the stable key. Email may be missing after the first authorization.

import { hashPassword } from './password'
import { generateToken } from './session'
import type { AppleProfile } from './apple'
import type { Env, Role, UserRow } from '../types'
import {
  createUser,
  getUserByAppleSub,
  getUserByEmail,
  latestSessionUserId,
  listUsersByEmail,
  markEmailVerified,
  setAppleSub,
  setAuthProvider,
  attributeSignupToRepresentative,
  getRepresentativeByCode,
  insertRepresentative,
  uniqueRepresentativeCode,
} from '../db/queries'
import { generateReferralCode, isPublicRegisterRole } from '../services/representative'
import { ensureAffiliatePortal } from '../services/affiliatePortal'
import { signupRoleForAffiliateReferral } from '../services/affiliateSignupRole'
import { markNewProSignupPaymentRequired } from '../services/proSignupPayment'
import { createNotification } from '../services/notify'
import { alertAdmins } from '../services/notify'
import { assertSignupsOpen } from '../services/siteSettings'
import { accountCanLogin, pickAccountFromSiblings } from './pickLoginAccount'
import { acceptedLegalVersion } from './legalVersion'
import { holdPaidSignup } from '../services/pendingSignup'

export type AppleAuthMode = 'login' | 'signup'

export type AppleAccountResult =
  | { type: 'user'; user: UserRow; isNewUser: boolean }
  | { type: 'choose'; roles: string[]; error?: string }
  | { type: 'pending'; role: Role; signupToken: string; appleLinkToken: string }
  | { type: 'error'; status: number; error: string }

export async function resolveAppleAccount(opts: {
  env: Env
  profile: AppleProfile
  mode: AppleAuthMode
  role: Role
  hasExplicitRole: boolean
  acceptTerms: boolean
  legalVersion: string
  referralCode?: string
  attestedAuthorized?: boolean
}): Promise<AppleAccountResult> {
  const { env, profile, mode, acceptTerms, legalVersion } = opts
  const acceptedLegal = acceptedLegalVersion(legalVersion)
  let role = opts.role
  let hasExplicitRole = opts.hasExplicitRole
  if (mode === 'signup') {
    const forced = await signupRoleForAffiliateReferral(env.DB, role, [opts.referralCode])
    if (forced === 'pro') {
      role = 'pro'
      hasExplicitRole = true
    }
  }
  const bySub = profile.sub ? await getUserByAppleSub(env.DB, profile.sub) : null

  if (mode === 'signup') {
    const signupBlocked = await assertSignupsOpen(env.DB)
    if (signupBlocked) return { type: 'error', status: 403, error: signupBlocked }
    if (!acceptTerms || !acceptedLegal) {
      return {
        type: 'error',
        status: 400,
        error: 'You must accept the current Terms of Service and Privacy Policy before signing up.',
      }
    }
    if (role === 'realtor' && opts.attestedAuthorized !== true) {
      return {
        type: 'error', status: 400,
        error: 'Please confirm you are legally authorized to provide real estate services in your service areas.',
      }
    }
  }

  if (!bySub && !profile.email) {
    return {
      type: 'error',
      status: mode === 'signup' ? 400 : 404,
      error: mode === 'signup'
        ? 'Apple did not share an email. Share your email with Apple, or sign up with email.'
        : 'No account found for that Apple ID. Sign up first, or use email.',
    }
  }

  const email = (profile.email || bySub?.email || '').toLowerCase()
  const siblings = email
    ? (await listUsersByEmail(env.DB, email)).filter((u) => u.role !== 'admin')
    : (bySub && bySub.role !== 'admin' ? [bySub] : [])
  const lastId = await latestSessionUserId(env.DB, siblings.map((u) => u.id))
  // p455 (audit 1): several usable accounts, no role asked for, and no
  // last-used account to prefer — the person must choose. The 'choose'
  // result existed in the type but was never produced, so sign-in
  // silently auto-picked (or, on surfaces that expected a choice, did
  // nothing at all). Signup mode keeps auto-pick: the role was chosen
  // on the signup screen already.
  if (mode === 'login' && !hasExplicitRole && !lastId && !bySub) {
    const usableRoles = [...new Set(
      siblings.filter((u) => accountCanLogin(u)).map((u) => u.role),
    )]
    if (usableRoles.length > 1) return { type: 'choose', roles: usableRoles }
  }
  let user = siblings.length
    ? pickAccountFromSiblings(siblings, {
      lastUserId: lastId || (bySub && bySub.role !== 'admin' ? bySub.id : null),
      preferRole: hasExplicitRole ? role : null,
    })
    : undefined

  if (siblings.length && !user) {
    return { type: 'error', status: 403, error: 'This account cannot sign in.' }
  }

  if (!siblings.length && email && await getUserByEmail(env.DB, email)) {
    return { type: 'error', status: 403, error: 'Administrators must sign in with email and password.' }
  }

  let isNewUser = false
  if (!user) {
    if (mode !== 'signup') {
      return { type: 'error', status: 404, error: 'No account found for that Apple ID. Sign up first, or pick another account.' }
    }
    if (!isPublicRegisterRole(role)) {
      return { type: 'error', status: 400, error: 'Choose a role to sign up.' }
    }
    if (!acceptedLegal) {
      return { type: 'error', status: 400, error: 'You must accept the current Terms of Service and Privacy Policy before signing up.' }
    }
    if (!email) {
      return { type: 'error', status: 400, error: 'Apple did not share an email. Share your email with Apple, or sign up with email.' }
    }
    const { hash, salt } = await hashPassword(generateToken())
    if (role === 'pro' || role === 'realtor') {
      const held = await holdPaidSignup(env.DB, {
        origin: 'social', role, email, fullName: profile.name ?? '',
        passwordHash: hash, passwordSalt: salt,
        referralCode: opts.referralCode || null, legalVersion: acceptedLegal,
        attestedAuthorized: role === 'realtor', authProvider: 'apple',
        appleSub: profile.sub || null,
      })
      return { type: 'pending', role, signupToken: held.signupToken, appleLinkToken: held.appleLinkToken }
    }
    user = await createUser(env.DB, {
      role, email, password_hash: hash, password_salt: salt,
      full_name: profile.name ?? '',
    })
    const acceptedAt = new Date().toISOString()
    await env.DB.prepare(
      `UPDATE users
       SET terms_accepted_at = ?, terms_version = ?,
           privacy_accepted_at = ?, privacy_version = ?, age_18_attested_at = COALESCE(age_18_attested_at, ?), updated_at = ?
       WHERE id = ?`,
    ).bind(acceptedAt, acceptedLegal, acceptedAt, acceptedLegal, acceptedAt, acceptedAt, user.id).run()
    if ((role as Role) === 'realtor') {
      await env.DB.prepare('UPDATE users SET authorized_attested_at = ? WHERE id = ?').bind(acceptedAt, user.id).run()
    }
    if (profile.email_verified !== false) await markEmailVerified(env.DB, user.id)
    isNewUser = true
    await alertAdmins(env, 'new_user', `New ${role} signup — ${user.full_name || user.email}`,
      `${user.full_name || 'A new user'} just created a ${role} account via Apple.\n\n` +
      `Email: ${user.email}\n\nSee them in the admin portal → Users tab.`)
    if (role === 'representative') {
      const code = await uniqueRepresentativeCode(env.DB, generateReferralCode)
      await insertRepresentative(env.DB, user.id, code)
    }
    // Phase 1: every account gets an affiliate portal — no separate affiliate signup.
    await ensureAffiliatePortal(env.DB, user.id)

    const repCode = String(opts.referralCode || '').trim()
    if (repCode && role !== 'admin' && role !== 'representative') {
      const rep = await getRepresentativeByCode(env.DB, repCode)
      if (rep && rep.status === 'active' && rep.user_status === 'active') {
        await attributeSignupToRepresentative(env.DB, {
          representativeId: rep.user_id,
          userId: user.id,
          referralCode: rep.referral_code,
          role,
        })
      }
    }
    await markNewProSignupPaymentRequired(env.DB, user)
  }

  if (profile.sub && !user.apple_sub) {
    const taken = await getUserByAppleSub(env.DB, profile.sub)
    if (!taken) await setAppleSub(env.DB, user.id, profile.sub)
  }
  if (user.auth_provider !== 'apple') await setAuthProvider(env.DB, user.id, 'apple')
  if (profile.name && !user.full_name) {
    await env.DB.prepare('UPDATE users SET full_name = ?, updated_at = ? WHERE id = ?')
      .bind(profile.name, new Date().toISOString(), user.id).run()
    user = { ...user, full_name: profile.name }
  }

  return { type: 'user', user, isNewUser }
}
