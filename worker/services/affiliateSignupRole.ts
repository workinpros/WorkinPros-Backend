// Valid affiliate referrals sign up as Pros. This does not attribute the referral
// or change commission rules — callers still use the existing attribution path.
//
// The code supplied on this signup is authoritative. A stale pp_rep cookie is
// used only when this request did not submit a referral code.

import { getRepresentativeByCode } from '../db/queries'
import { normalizeReferralCode } from './representative'

/** Same precedence as affiliate attribution: explicit code, then the cookie. */
export function authoritativeSignupReferralCode(
  explicitCodes: Array<string | null | undefined>,
  cookieCode?: string | null,
): string {
  for (const raw of explicitCodes) {
    const code = normalizeReferralCode(raw)
    if (code) return code
  }
  return normalizeReferralCode(cookieCode)
}

export async function signupRoleForAffiliateReferral(
  db: D1Database,
  requestedRole: string,
  explicitCodes: Array<string | null | undefined>,
  cookieCode?: string | null,
): Promise<string> {
  const code = authoritativeSignupReferralCode(explicitCodes, cookieCode)
  if (!code) return requestedRole
  const rep = await getRepresentativeByCode(db, code)
  if (rep?.status === 'active' && rep.user_status === 'active') return 'pro'
  return requestedRole
}
