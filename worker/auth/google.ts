// Google OAuth (Authorization Code flow) on Web Crypto. Enabled when GOOGLE_CLIENT_ID +
// GOOGLE_CLIENT_SECRET are set. The redirect URI is derived from the request origin so it works on
// any domain — register `${origin}/api/auth/google/callback` in the Google Cloud OAuth client.

import type { Env } from '../types'
import { fetchWithTimeout } from '../services/fetchTimeout'

// p362: bounded, never retried — a timed-out code exchange may still
// have consumed the code, so the user simply signs in again.
const GOOGLE_TIMEOUT_MS = 8000

export function googleConfigured(env: Env): boolean {
  return !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET)
}

export function redirectUri(origin: string): string {
  return `${origin}/api/auth/google/callback`
}

export function buildAuthUrl(env: Env, origin: string, state: string): string {
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID!,
    redirect_uri: redirectUri(origin),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    access_type: 'online',
    prompt: 'select_account',
  })
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`
}

export interface GoogleProfile {
  email: string
  email_verified: boolean
  name?: string
  /** Stable Google subject. Never put this, or any Google token, in the browser URL. */
  sub?: string
}

export async function exchangeCode(env: Env, origin: string, code: string): Promise<string> {
  const res = await fetchWithTimeout('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID!,
      client_secret: env.GOOGLE_CLIENT_SECRET!,
      redirect_uri: redirectUri(origin),
      grant_type: 'authorization_code',
    }).toString(),
  }, GOOGLE_TIMEOUT_MS)
  const data = (await res.json()) as any
  if (!res.ok || !data.access_token) throw new Error(data?.error_description || 'Token exchange failed')
  return data.access_token
}

export async function fetchProfile(accessToken: string): Promise<GoogleProfile> {
  const res = await fetchWithTimeout('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  }, GOOGLE_TIMEOUT_MS)
  const data = (await res.json()) as any
  if (!res.ok || !data.email) throw new Error('Could not read Google profile')
  return {
    email: String(data.email).toLowerCase(),
    email_verified: !!data.email_verified,
    name: data.name,
    sub: data.sub ? String(data.sub) : undefined,
  }
}

export function googleAudienceIds(env: Env): string[] {
  return [env.GOOGLE_CLIENT_ID, env.GOOGLE_IOS_CLIENT_ID, env.GOOGLE_ANDROID_CLIENT_ID]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
}

export function nativeGoogleConfigured(env: Env): boolean {
  return googleAudienceIds(env).length > 0
}

const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com'])

/** Verify a Google Sign-In ID token (mobile). Uses tokeninfo — no client secret. */
export async function verifyGoogleIdToken(env: Env, idToken: string): Promise<GoogleProfile> {
  const token = String(idToken || '').trim()
  if (!token || token.length > 4096) throw new Error('Google token required')
  const allowed = googleAudienceIds(env)
  if (!allowed.length) throw new Error('Google sign-in is not configured')
  const res = await fetchWithTimeout('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(token), undefined, GOOGLE_TIMEOUT_MS)
  const data = (await res.json().catch(() => ({}))) as any
  if (!res.ok || !data?.email) throw new Error('Invalid Google token')
  if (!GOOGLE_ISSUERS.has(String(data.iss || ''))) throw new Error('Invalid Google token issuer')
  if (!allowed.includes(String(data.aud || ''))) throw new Error('Google token was not issued for this app')
  const verified = data.email_verified === true || data.email_verified === 'true'
  if (!verified) throw new Error('Your Google email is not verified. Verify it in your Google account, then try again.')
  return {
    email: String(data.email).toLowerCase(),
    email_verified: true,
    name: data.name ? String(data.name) : undefined,
    sub: data.sub ? String(data.sub) : undefined,
  }
}
