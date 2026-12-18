// After Google (or Apple, on the web) has verified an email with more than one
// WorkinPros role, the callback stores a short-lived ticket and sends the
// browser to the role picker. Choosing a role posts back to WorkinPros. It
// does not start the provider sign-in again. One shared ticket path serves
// both providers; the ticket row records which provider issued it, and a
// ticket can only be spent at that same provider's choose-role endpoint.

import type { D1Database } from '@cloudflare/workers-types'
import { hashToken, generateToken } from '../auth/session'
import { oauthLoginNext } from '../auth/safeNext'
import {
  consumeOauthRoleTicket, getOauthRoleTicketByHash, insertOauthRoleTicket,
} from '../db/queries'
import { isPublicRegisterRole } from './representative'
import { pickAccountFromSiblings } from '../auth/pickLoginAccount'

export const ROLE_TICKET_COOKIE = 'pp_role_ticket'
export const ROLE_TICKET_TTL_MS = 10 * 60 * 1000
export const ROLE_TICKET_MAX_AGE = 600

export type RoleTicketAccounts = Record<string, string>

export function accountsFromSiblings(
  siblings: { id: string; role: string }[],
): RoleTicketAccounts {
  const accounts: RoleTicketAccounts = {}
  for (const user of siblings) {
    if (!isPublicRegisterRole(user.role)) continue
    if (!user.id || accounts[user.role]) continue
    accounts[user.role] = user.id
  }
  return accounts
}

export type GoogleCallbackPlan =
  | { action: 'choose_role'; accounts: RoleTicketAccounts }
  | { action: 'role_unavailable'; accounts: RoleTicketAccounts }
  | { action: 'login'; userId: string; role: string }
  | { action: 'signup'; role: string }
  | { action: 'no_account' }

/** What the Google callback should do after the profile is verified. */
export function planGoogleCallback(input: {
  mode: 'login' | 'signup'
  explicitRole: string | null
  siblings: { id: string; role: string; status?: string | null }[]
  preferredUserId?: string | null
}): GoogleCallbackPlan {
  const accounts = accountsFromSiblings(input.siblings)
  const explicit = input.explicitRole && isPublicRegisterRole(input.explicitRole)
    ? input.explicitRole
    : null
  const login = input.mode !== 'signup'
  const count = Object.keys(accounts).length
  const picked = pickAccountFromSiblings(input.siblings, {
    lastUserId: input.preferredUserId,
    preferRole: explicit,
  })

  if (explicit && accounts[explicit]) {
    return { action: 'login', userId: accounts[explicit], role: explicit }
  }
  if (login && picked && accounts[picked.role]) {
    return { action: 'login', userId: picked.id, role: picked.role }
  }
  if (login && !explicit && count === 1) {
    const only = Object.keys(accounts)[0]
    return { action: 'login', userId: accounts[only], role: only }
  }
  if (login && explicit && count > 0 && picked && accounts[picked.role]) {
    return { action: 'login', userId: picked.id, role: picked.role }
  }
  if (!login && count > 0 && picked && accounts[picked.role]) {
    return { action: 'login', userId: picked.id, role: picked.role }
  }
  if (!login) return { action: 'signup', role: explicit || 'homeowner' }
  return { action: 'no_account' }
}

export type RoleTicketProvider = 'google' | 'apple'

export function rolePickerLocation(accounts: RoleTicketAccounts, provider: RoleTicketProvider): string {
  const roles = Object.keys(accounts).join(',')
  return '/login?choose_role=1&provider=' + provider + '&roles=' + encodeURIComponent(roles)
}

export function googleRolePickerLocation(accounts: RoleTicketAccounts): string {
  return rolePickerLocation(accounts, 'google')
}

export function appleRolePickerLocation(accounts: RoleTicketAccounts): string {
  return rolePickerLocation(accounts, 'apple')
}

export function roleTicketSetCookie(token: string, secure: boolean): string {
  const parts = [
    `${ROLE_TICKET_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${ROLE_TICKET_MAX_AGE}`,
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

/** Cookie wins. A body token that disagrees with the cookie is rejected. */
export function presentedRoleTicket(
  cookieToken: string | null,
  bodyToken: unknown,
): string | null | 'mismatch' {
  const cookie = String(cookieToken || '').trim()
  const body = typeof bodyToken === 'string' ? bodyToken.trim() : ''
  if (cookie && body && cookie !== body) return 'mismatch'
  const token = cookie || body
  if (!token || token.length > 200) return null
  return token
}

export function userIdForTicketRole(accounts: RoleTicketAccounts, role: unknown): string | null {
  if (!isPublicRegisterRole(role)) return null
  const id = accounts[String(role)]
  if (!id || typeof id !== 'string') return null
  return id
}

function parseAccounts(raw: string): RoleTicketAccounts {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const accounts: RoleTicketAccounts = {}
    for (const [role, id] of Object.entries(parsed)) {
      if (!isPublicRegisterRole(role) || typeof id !== 'string' || !id) continue
      accounts[role] = id
    }
    return accounts
  } catch {
    return {}
  }
}

export async function issueRoleTicket(
  db: D1Database,
  input: {
    provider: RoleTicketProvider
    email: string
    googleSub?: string | null
    appleSub?: string | null
    accounts: RoleTicketAccounts
    nextPath?: string | null
  },
): Promise<{ token: string; expiresAt: string }> {
  const token = generateToken()
  const expiresAt = new Date(Date.now() + ROLE_TICKET_TTL_MS).toISOString().replace(/\.\d+Z$/, '.000Z')
  const nextPath = oauthLoginNext(input.nextPath)
  await insertOauthRoleTicket(db, {
    tokenHash: await hashToken(token),
    provider: input.provider,
    googleSub: input.googleSub ? String(input.googleSub).slice(0, 255) : null,
    appleSub: input.appleSub ? String(input.appleSub).slice(0, 255) : null,
    emailHash: await hashToken(String(input.email || '').trim().toLowerCase()),
    accountsJson: JSON.stringify(input.accounts),
    nextPath: nextPath || null,
    expiresAt,
  })
  return { token, expiresAt }
}

export async function issueGoogleRoleTicket(
  db: D1Database,
  input: {
    email: string
    googleSub?: string | null
    accounts: RoleTicketAccounts
    nextPath?: string | null
  },
): Promise<{ token: string; expiresAt: string }> {
  return issueRoleTicket(db, { ...input, provider: 'google' })
}

export async function buildRoleHandoff(
  db: D1Database,
  input: {
    provider: RoleTicketProvider
    email: string
    googleSub?: string | null
    appleSub?: string | null
    accounts: RoleTicketAccounts
    nextPath?: string | null
    secure: boolean
    unavailable?: boolean
  },
): Promise<{ location: string; cookie: string; token: string }> {
  const { token } = await issueRoleTicket(db, input)
  let location = rolePickerLocation(input.accounts, input.provider)
  if (input.unavailable) {
    const label = input.provider === 'apple' ? 'Apple' : 'Google'
    location += '&error=' + encodeURIComponent(
      `No account for that role with this ${label} email. Pick another role.`,
    )
  }
  return { location, cookie: roleTicketSetCookie(token, input.secure), token }
}

export async function buildGoogleRoleHandoff(
  db: D1Database,
  input: {
    email: string
    googleSub?: string | null
    accounts: RoleTicketAccounts
    nextPath?: string | null
    secure: boolean
    unavailable?: boolean
  },
): Promise<{ location: string; cookie: string; token: string }> {
  return buildRoleHandoff(db, { ...input, provider: 'google' })
}

export async function buildAppleRoleHandoff(
  db: D1Database,
  input: {
    email: string
    appleSub?: string | null
    accounts: RoleTicketAccounts
    nextPath?: string | null
    secure: boolean
    unavailable?: boolean
  },
): Promise<{ location: string; cookie: string; token: string }> {
  return buildRoleHandoff(db, { ...input, provider: 'apple' })
}

export type TicketPeek =
  | {
    state: 'ok'
    provider: RoleTicketProvider
    accounts: RoleTicketAccounts
    nextPath: string
    emailHash: string
    googleSub: string | null
    appleSub: string | null
  }
  | { state: 'missing' | 'expired' | 'used' }

export async function peekGoogleRoleTicket(db: D1Database, rawToken: string): Promise<TicketPeek> {
  const token = String(rawToken || '').trim()
  if (!token) return { state: 'missing' }
  const row = await getOauthRoleTicketByHash(db, await hashToken(token))
  if (!row) return { state: 'missing' }
  if (row.used_at) return { state: 'used' }
  if (row.expires_at <= new Date().toISOString().replace(/\.\d+Z$/, '.000Z')) return { state: 'expired' }
  return {
    state: 'ok',
    provider: row.provider === 'apple' ? 'apple' : 'google',
    accounts: parseAccounts(row.accounts_json),
    nextPath: oauthLoginNext(row.next_path),
    emailHash: row.email_hash,
    googleSub: row.google_sub ?? null,
    appleSub: row.apple_sub ?? null,
  }
}

export type TakenRoleTicket = {
  provider: RoleTicketProvider
  accounts: RoleTicketAccounts
  nextPath: string
  emailHash: string
  googleSub: string | null
  appleSub: string | null
}

export async function takeGoogleRoleTicket(
  db: D1Database, rawToken: string,
): Promise<TakenRoleTicket | null> {
  const token = String(rawToken || '').trim()
  if (!token) return null
  const row = await consumeOauthRoleTicket(db, await hashToken(token))
  if (!row) return null
  return {
    provider: row.provider === 'apple' ? 'apple' : 'google',
    accounts: parseAccounts(row.accounts_json),
    nextPath: oauthLoginNext(row.next_path),
    emailHash: row.email_hash,
    googleSub: row.google_sub ?? null,
    appleSub: row.apple_sub ?? null,
  }
}

export function ticketFailureMessage(
  state: 'missing' | 'expired' | 'used' | 'mismatch',
  provider: RoleTicketProvider = 'google',
): string {
  const label = provider === 'apple' ? 'Apple' : 'Google'
  if (state === 'used') return `That role selection was already used. Continue with ${label} again.`
  if (state === 'mismatch') return `Role selection could not be verified. Continue with ${label} again.`
  return `Role selection expired. Continue with ${label} again.`
}
