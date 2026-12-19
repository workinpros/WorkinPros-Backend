// Runtime-editable integration keys. Cloudflare Worker secrets can't be rewritten at runtime from
// inside the Worker, so admin-set keys are stored AES-GCM encrypted in D1 (app_config) and overlaid
// onto `env` per request. The encryption key is derived from SESSION_HMAC_KEY (a Cloudflare secret,
// never in the DB), so a DB dump alone can't reveal the values. Values are never returned to the UI.

import type { Env } from '../types'
import { setAppConfig } from '../db/queries'

export interface ManagedKey {
  name: string
  label: string
  group: string
  hint: string
  secret: boolean
  /** Short where-to-get text shown in the admin UI. */
  where: string
  /** Optional prefix check before save (e.g. sk_live_ / sk_test_). */
  startsWith?: string[]
}

// Every integration key an admin can manage from the portal.
// Plan PRICES are not keys — admins set them in the Plan prices tab.
export const MANAGED_KEYS: ManagedKey[] = [
  {
    name: 'STRIPE_SECRET_KEY',
    label: 'Stripe secret key',
    group: 'Stripe',
    hint: 'sk_live_… (production) or sk_test_… (local only)',
    secret: true,
    where: 'Stripe Dashboard → Developers → API keys → Secret key. Production MUST use sk_live_.',
    startsWith: ['sk_live_', 'sk_test_'],
  },
  {
    name: 'STRIPE_PUBLISHABLE_KEY',
    label: 'Stripe publishable key',
    group: 'Stripe',
    hint: 'pk_live_… (production) or pk_test_… (local only)',
    secret: false,
    where: 'Stripe Dashboard → Developers → API keys → Publishable key (must match test/live of the secret). Production MUST use pk_live_.',
    startsWith: ['pk_live_', 'pk_test_'],
  },
  {
    name: 'STRIPE_WEBHOOK_SECRET',
    label: 'Stripe webhook signing secret',
    group: 'Stripe',
    hint: 'whsec_…',
    secret: true,
    where: 'Stripe → Developers → Webhooks → endpoint → Signing secret. Endpoint URL: /api/webhooks/stripe',
    startsWith: ['whsec_'],
  },
  {
    name: 'GOOGLE_CLIENT_ID',
    label: 'Google OAuth client ID',
    group: 'Google',
    hint: '….apps.googleusercontent.com',
    secret: false,
    where: 'Google Cloud Console → APIs & Services → Credentials → OAuth 2.0 Client ID',
  },
  {
    name: 'GOOGLE_CLIENT_SECRET',
    label: 'Google OAuth client secret',
    group: 'Google',
    hint: 'GOCSPX-…',
    secret: true,
    where: 'Same OAuth client as above → Client secret',
  },
  {
    name: 'GOOGLE_IOS_CLIENT_ID',
    label: 'Google iOS OAuth client ID',
    group: 'Google',
    hint: '….apps.googleusercontent.com',
    secret: false,
    where: 'Google Cloud → Credentials → iOS OAuth client (bundle com.workinpros.app). Used as an ID-token audience for the official app.',
  },
  {
    name: 'GOOGLE_ANDROID_CLIENT_ID',
    label: 'Google Android OAuth client ID',
    group: 'Google',
    hint: '….apps.googleusercontent.com',
    secret: false,
    where: 'Google Cloud → Credentials → Android OAuth client (package com.workinpros.app + Play SHA-1). ID-token audience for the official app.',
  },
  {
    name: 'APPLE_TEAM_ID',
    label: 'Apple Team ID',
    group: 'Apple',
    hint: '10-character Team ID',
    secret: false,
    where: 'Apple Developer → Membership → Team ID. Fills /.well-known/apple-app-site-association for Universal Links.',
  },
  {
    name: 'APPLE_CLIENT_ID',
    label: 'Apple Services ID',
    group: 'Apple',
    hint: 'com.workinpros.web',
    secret: false,
    where: 'Apple Developer → Identifiers → Services IDs. Enable Sign in with Apple and add the website redirect URI shown on this page. The login button stays hidden until this is set.',
  },
  {
    name: 'APPLE_BUNDLE_ID',
    label: 'Apple app bundle ID',
    group: 'Apple',
    hint: 'com.workinpros.app',
    secret: false,
    where: 'Official iPhone app bundle ID. Used as the Sign in with Apple identity-token audience. Defaults to com.workinpros.app if empty.',
  },
  {
    name: 'ANDROID_SHA256_FINGERPRINTS',
    label: 'Play App Signing SHA-256 fingerprints',
    group: 'Android',
    hint: 'AB:CD:… (comma-separated if several)',
    secret: false,
    where: 'Play Console → App integrity → App signing key certificate → SHA-256. Fills /.well-known/assetlinks.json.',
  },
  {
    name: 'GOOGLE_MAPS_KEY',
    label: 'Google Maps geocoding key',
    group: 'Google',
    hint: 'AIza…',
    secret: true,
    where: 'Google Cloud → Credentials → API key (enable Geocoding + Places). Optional — site works without it.',
    startsWith: ['AIza'],
  },
  {
    name: 'EMAIL_FROM',
    label: 'Email “from” address',
    group: 'Email',
    hint: 'noreply@yourdomain.com',
    secret: false,
    where: 'Must be an address on a domain onboarded for Cloudflare Email Sending (e.g. noreply@workinpros.com). workers.dev cannot send mail. Onboard workinpros.com in Cloudflare → Email Service → Email Sending.',
  },
  {
    name: 'OPENAI_API_KEY',
    label: 'OpenAI API key (AI job summaries)',
    group: 'AI',
    hint: 'sk-…',
    secret: true,
    where: 'platform.openai.com → API keys. Optional — pros can still quote without AI.',
    startsWith: ['sk-'],
  },
]
const NAMES = new Set(MANAGED_KEYS.map((k) => k.name))
const PREFIX = 'apikey:'

export function configKey(name: string): string { return PREFIX + name }
export function isManagedKey(name: string): boolean { return NAMES.has(name) }

function toB64(bytes: Uint8Array): string { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s) }
function fromB64(s: string): Uint8Array { return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)) }

async function aesKeyFromMaterial(material: string): Promise<CryptoKey> {
  const dig = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material))
  return crypto.subtle.importKey('raw', dig, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

function isLocalEnv(env: Env): boolean {
  return (env.WORKER_ENV || '').toLowerCase() === 'local'
}

function hmacMaterial(env: Env): string | null {
  const k = (env.SESSION_HMAC_KEY || '').trim()
  return k || null
}

async function aesKey(env: Env): Promise<CryptoKey> {
  const material = hmacMaterial(env)
  if (!material) {
    if (isLocalEnv(env)) return aesKeyFromMaterial('pp-fallback')
    throw new Error('SESSION_HMAC_KEY is required to encrypt secrets in production')
  }
  return aesKeyFromMaterial(material)
}

export async function encryptSecret(env: Env, plain: string): Promise<string> {
  const key = await aesKey(env)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain)))
  const out = new Uint8Array(iv.length + ct.length); out.set(iv); out.set(ct, iv.length)
  return toB64(out)
}

async function decryptWithMaterial(material: string, blob: string): Promise<string> {
  const bytes = fromB64(blob)
  const key = await aesKeyFromMaterial(material)
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12))
  return new TextDecoder().decode(pt)
}

export async function decryptSecret(env: Env, blob: string): Promise<string> {
  const tryKeys: string[] = []
  const hmac = hmacMaterial(env)
  if (hmac) tryKeys.push(hmac)
  // Local may still have blobs sealed with the old hardcoded material.
  if (isLocalEnv(env)) tryKeys.push('pp-fallback')
  let lastErr: unknown
  for (const material of [...new Set(tryKeys)]) {
    try {
      return await decryptWithMaterial(material, blob)
    } catch (e) { lastErr = e }
  }
  throw lastErr instanceof Error ? lastErr : new Error('decrypt failed')
}

/**
 * Decrypt an admin overlay, migrating legacy pp-fallback ciphertext onto SESSION_HMAC_KEY
 * when needed so production launch_ready can recover without a manual re-paste.
 */
export async function decryptOverlayValue(
  env: Env, name: string, blob: string,
): Promise<{ value: string; migrated: boolean }> {
  try {
    return { value: await decryptSecret(env, blob), migrated: false }
  } catch {
    /* try legacy seal below */
  }
  const hmac = hmacMaterial(env)
  if (!hmac || isLocalEnv(env)) throw new Error('decrypt failed')
  try {
    const value = await decryptWithMaterial('pp-fallback', blob)
    // Re-seal under the real HMAC so the next request does not need the legacy path.
    await setAppConfig(env.DB, configKey(name), await encryptSecret(env, value))
    console.warn('[secrets] migrated legacy overlay to SESSION_HMAC_KEY', name)
    return { value, migrated: true }
  } catch {
    throw new Error('decrypt failed')
  }
}

/** True when production has a real HMAC key for admin-managed API secrets. */
export function secretsHmacConfigured(env: Env): boolean {
  return !!hmacMaterial(env) || isLocalEnv(env)
}

export const SECRET_OVERRIDE_CACHE_TTL_MS = 60_000

interface SecretOverrideCacheEntry {
  expiresAt: number
  values: Promise<Record<string, string>>
}

// In-isolate only: a value rotated in the admin portal can remain in use here
// for up to SECRET_OVERRIDE_CACHE_TTL_MS. Admin saves/deletes through this
// isolate invalidate immediately below; other isolates converge within TTL.
const secretOverrideCache = new Map<string, SecretOverrideCacheEntry>()
const secretOverrideCacheScopes = new WeakMap<object, number>()
let nextSecretOverrideCacheScope = 1

function secretOverrideCacheKey(env: Env): string {
  let scope = secretOverrideCacheScopes.get(env.DB as unknown as object)
  if (!scope) {
    scope = nextSecretOverrideCacheScope++
    secretOverrideCacheScopes.set(env.DB as unknown as object, scope)
  }
  return [
    String(scope),
    env.WORKER_ENV || '',
    hmacMaterial(env) ? 'hmac' : 'fallback',
  ].join(':')
}

export function invalidateSecretOverrideCache(env: Env): void {
  secretOverrideCache.delete(secretOverrideCacheKey(env))
}

async function loadSecretOverrides(env: Env): Promise<Record<string, string>> {
  const { results } = await env.DB.prepare('SELECT key, value FROM app_config WHERE key LIKE ?')
    .bind(PREFIX + '%').all<{ key: string; value: string }>()
  const values: Record<string, string> = {}
  for (const row of results || []) {
    const name = row.key.slice(PREFIX.length)
    if (!NAMES.has(name)) continue
    try {
      const { value } = await decryptOverlayValue(env, name, row.value)
      values[name] = value
    } catch {
      console.warn('[secrets] overlay decrypt failed', name)
    }
  }
  return values
}

// Overlay admin-saved key overrides (decrypted) onto env for the current request. Fails open to the
// deployed env values on any error, so a bad row can never take the integrations down.
export async function mergeSecretOverrides(env: Env): Promise<Env> {
  const cacheKey = secretOverrideCacheKey(env)
  const now = Date.now()
  let entry = secretOverrideCache.get(cacheKey)
  if (!entry || entry.expiresAt <= now) {
    entry = {
      expiresAt: now + SECRET_OVERRIDE_CACHE_TTL_MS,
      values: loadSecretOverrides(env),
    }
    secretOverrideCache.set(cacheKey, entry)
  }
  try {
    const values = await entry.values
    if (!Object.keys(values).length) return env
    return { ...env, ...values } as Env
  } catch {
    if (secretOverrideCache.get(cacheKey) === entry) {
      secretOverrideCache.delete(cacheKey)
    }
    return env
  }
}
