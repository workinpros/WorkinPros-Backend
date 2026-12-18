/** Same-origin relative path. Blocks protocol-relative and backslash open redirects. */
export function safeRelativeNext(raw: string | null | undefined): string {
  const next = String(raw ?? '').trim()
  if (!next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return ''
  if (/[\u0000-\u001F\u007F]/.test(next)) return ''
  return next.slice(0, 500)
}

const OAUTH_DEAD_ENDS = new Set([
  '/',
  '/login',
  '/admin-login',
  '/complete-profile',
  '/forgot-password',
  '/reset-password',
  '/verify-email',
  '/email-verified',
  '/portal',
])

/**
 * Destination captured during Google login. Same rules as the OAuth callback:
 * a safe relative path, with auth and onboarding dead-ends cleared.
 */
export function oauthLoginNext(raw: string | null | undefined): string {
  const next = safeRelativeNext(raw)
  if (!next) return ''
  const pathOnly = next.split(/[?#]/)[0] || next
  if (OAUTH_DEAD_ENDS.has(pathOnly)) return ''
  return next
}
