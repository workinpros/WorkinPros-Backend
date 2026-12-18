// Held paid signups (Dec 16): EVERY new Pro/Realtor — email, Google,
// Apple, or add-role — waits in pending_signups until a verified payment
// completes it. No users row exists before payment. The raw token is
// handed only to the caller who just proved the identity (verified email
// code, verified social identity, or a signed-in session); only its hash
// is stored.
import { generateToken, hashToken } from '../auth/session'

export type PendingPaidSignup = {
  origin: 'social' | 'add-role'
  role: 'pro' | 'realtor'
  email: string
  fullName?: string | null
  phone?: string | null
  passwordHash: string
  passwordSalt: string
  address?: string | null
  lat?: number | null
  lng?: number | null
  referralCode?: string | null
  legalVersion: string | null
  attestedAuthorized?: boolean
  authProvider?: string | null
  appleSub?: string | null
  avatarKey?: string | null
  profile?: Record<string, unknown> | null
  sourceUserId?: string | null
}

export async function holdPaidSignup(
  db: D1Database, d: PendingPaidSignup,
): Promise<{ signupToken: string; appleLinkToken: string }> {
  const email = d.email.trim().toLowerCase()
  const prior = await db.prepare(
    'SELECT apple_link_token FROM pending_signups WHERE email = ? AND role = ?',
  ).bind(email, d.role).first<any>()
  await db.prepare('DELETE FROM pending_signups WHERE email = ? AND role = ? AND created_user_id IS NULL')
    .bind(email, d.role).run()
  const signupToken = generateToken()
  const tokenHash = await hashToken(signupToken)
  const appleLinkToken = prior?.apple_link_token || crypto.randomUUID()
  await db.prepare(
    `INSERT INTO pending_signups
       (id, email, token_hash, role, full_name, phone, password_hash, password_salt,
        address, lat, lng, referral_code, representative_code, created_at, expires_at,
        apple_link_token, attested_authorized, legal_version, origin, auth_provider,
        apple_sub, avatar_key, profile_json, source_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    'pending_' + tokenHash.slice(0, 24), email, tokenHash, d.role,
    d.fullName ?? '', d.phone ?? null, d.passwordHash, d.passwordSalt,
    d.address ?? null, d.lat ?? null, d.lng ?? null,
    d.referralCode ?? null, d.referralCode ?? null,
    new Date().toISOString(), new Date(Date.now() + 24 * 3600_000).toISOString(),
    appleLinkToken, d.attestedAuthorized ? 1 : 0, d.legalVersion,
    d.origin, d.authProvider ?? null, d.appleSub ?? null, d.avatarKey ?? null,
    d.profile ? JSON.stringify(d.profile) : null, d.sourceUserId ?? null,
  ).run()
  return { signupToken, appleLinkToken }
}
