// Binding contract + shared domain types. Single source of truth for env access (c.env.*).

// Cloudflare Email Sending binding (`send_email` in wrangler.toml). Typed locally because the
// pinned @cloudflare/workers-types predates the object-form send() API.
export interface CloudflareEmailSend {
  send(message: {
    to: string | string[]
    from: { email: string; name?: string }
    replyTo?: string
    subject: string
    text?: string
    html?: string
  }): Promise<{ messageId?: string }>
}

export interface Env {
  DB: D1Database
  MEDIA: R2Bucket
  ASSETS: Fetcher
  /** Durable rate-limit buckets (optional locally). */
  RATE_LIMIT?: KVNamespace

  // Cloudflare Email Sending binding (absent → email adapter logs instead of sending).
  EMAIL?: CloudflareEmailSend

  // Required
  SESSION_HMAC_KEY: string
  BOOTSTRAP_SECRET: string
  WORKER_ENV?: string

  // Optional integrations (absent → that adapter runs in stub/test mode)
  GOOGLE_MAPS_KEY?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  /** Extra Google OAuth client IDs allowed as ID-token audiences (iOS / Android store clients). */
  GOOGLE_IOS_CLIENT_ID?: string
  GOOGLE_ANDROID_CLIENT_ID?: string
  /** Apple Team ID for `.well-known/apple-app-site-association` (Universal Links). */
  APPLE_TEAM_ID?: string
  /** Sign in with Apple Services ID (website). Audience for web identity tokens. */
  APPLE_CLIENT_ID?: string
  /** Official iPhone bundle id. Audience for native identity tokens. Defaults to com.workinpros.app. */
  APPLE_BUNDLE_ID?: string
  /** Play App signing SHA-256 fingerprints, colon-separated hex, comma-separated if several. */
  ANDROID_SHA256_FINGERPRINTS?: string
  /** Trusted Apple root CA public keys (base64 DER SPKI, comma-separated) anchoring
   *  App Store Server Notification JWS chains. Absent → Apple webhooks are ignored. */
  APPLE_ROOT_SPKI_B64?: string
  /** Expected App Store environment ('Sandbox' | 'Production'); absent → accept either. */
  APPLE_ENVIRONMENT?: string
  /** Explicit TestFlight gate: only the exact string 'true' lets a
   *  production Worker accept Apple Sandbox purchases/notifications.
   *  Absent (the public-launch default) = Sandbox is refused. */
  APPLE_ALLOW_SANDBOX_IN_PRODUCTION?: string
  /** App Store Connect product id for the Pro membership (Phase 3). */
  APPLE_PRO_PRODUCT_ID?: string
  APPLE_PRO_ANNUAL_PRODUCT_ID?: string
  APPLE_REALTOR_PRODUCT_ID?: string
  /** Google Play package name. Defaults to com.workinpros.app. */
  GOOGLE_PLAY_PACKAGE_NAME?: string
  /** Play Developer API service-account key JSON. SECRET: set only via
   *  wrangler secret / vault — never a value in wrangler.toml or code.
   *  Absent -> Google verify/webhook routes acknowledge and ignore. */
  GOOGLE_PLAY_SERVICE_ACCOUNT_JSON?: string
  /** Play product ids (same ids as Apple unless overridden). */
  GOOGLE_PRO_PRODUCT_ID?: string
  GOOGLE_PRO_ANNUAL_PRODUCT_ID?: string
  GOOGLE_REALTOR_PRODUCT_ID?: string
  EMAIL_FROM?: string   // verified sender, e.g. noreply@workinpros.com
  PUBLIC_ORIGIN?: string // canonical site origin for email/checkout links (https://www.workinpros.com)
  /** AES key (base64, 32 bytes) encrypting Client Progress link tokens at rest,
   *  so the owning realtor can re-share the SAME link. Public lookup stays hash-only. */
  PORTAL_LINK_KEY?: string
  /** Per-person link maker key (Dec 24, 2026). SECRET: set only via
   *  wrangler secret / vault — never a value in wrangler.toml or code.
   *  Benny's bot sends it as the x-link-maker-key header to create
   *  pre-filled Post a Project drafts. Absent -> the create door
   *  answers 503 and no drafts can be made. */
  LINK_MAKER_KEY?: string
  /** Extra CSRF-trusted origins, comma-separated, one * wildcard allowed per entry.
   *  Set ONLY on staging (Netlify preview hosts). Never set in production. */
  ALLOWED_PREVIEW_ORIGINS?: string
  STRIPE_SECRET_KEY?: string
  STRIPE_PUBLISHABLE_KEY?: string
  STRIPE_WEBHOOK_SECRET?: string
  STRIPE_PRICE_PRO?: string
  STRIPE_PRICE_REALTOR?: string
  STRIPE_PRICE_PLUS?: string
  OPENAI_API_KEY?: string
}

export type Role = 'homeowner' | 'pro' | 'realtor' | 'admin' | 'representative'
export type UserStatus = 'active' | 'suspended' | 'banned' | 'deactivated'

// Variables set on the Hono context by sessionGuard.
export type Vars = {
  userId: string
  role: Role
  status: UserStatus
  email: string
}

export interface UserRow {
  id: string
  role: Role
  email: string
  password_hash: string
  password_salt: string
  full_name: string
  phone: string | null
  address: string | null
  lat: number | null
  lng: number | null
  status: UserStatus
  email_verified_at: string | null
  auth_provider: string
  apple_sub: string | null
  avatar_key: string | null
  twofa_enabled: number
  terms_accepted_at: string | null
  terms_version: string | null
  privacy_accepted_at: string | null
  privacy_version: string | null
  referred_by_representative_id: string | null
  /** 1 when this Pro account was created after signup payment became required. */
  pro_signup_payment_required?: number
  created_at: string
  updated_at: string
  deleted_at: string | null
}

export type ProjectStatus =
  | 'open' | 'quoted' | 'booked' | 'in_progress' | 'completed' | 'closed' | 'cancelled'
export type QuoteStatus = 'sent' | 'accepted' | 'declined' | 'withdrawn'
export type QuickJobStatus = 'open' | 'awarded' | 'cancelled'
export type BidStatus = 'sent' | 'accepted' | 'declined'
export type BookingStatus = 'confirmed' | 'in_progress' | 'completed' | 'cancelled'
export type JunkItStatus = 'active' | 'accepted' | 'expired' | 'cancelled' | 'completed'

export interface ProjectRow {
  id: string
  owner_id: string
  on_behalf_of_client_id: string | null
  title: string
  description: string
  category: string
  budget_min_cents: number | null
  budget_max_cents: number | null
  timeline: string | null
  address: string | null
  lat: number | null
  lng: number | null
  photo_keys: string // JSON
  questionnaire_json?: string
  ai_summary?: string | null
  ai_summary_status?: 'none' | 'pending' | 'ready' | 'failed'
  status: ProjectStatus
  expiry_warned_at?: string | null
  expired_at?: string | null
  created_at: string
  updated_at: string
}

export interface QuoteRow {
  id: string
  project_id: string
  pro_id: string
  amount_cents: number
  message: string | null
  available_dates: string // JSON
  status: QuoteStatus
  declined_kind?: string | null
  created_at: string
  updated_at: string
}

export interface QuickJobRow {
  id: string
  owner_id: string
  category: string
  description: string
  photo_keys: string // JSON
  preferred_date: string | null
  address: string | null
  lat: number | null
  lng: number | null
  status: QuickJobStatus
  created_at: string
  updated_at: string
}

export interface JunkItProPreferencesRow {
  user_id: string
  search_zip: string | null
  radius_mi: number | null
  sort: string
  lat: number | null
  lng: number | null
  updated_at: string
}

export interface JunkItRequestRow {
  id: string
  owner_id: string
  pro_id: string | null
  status: JunkItStatus
  description: string
  photo_keys: string
  address: string | null
  lat: number | null
  lng: number | null
  access: string | null
  stairs: number
  heavy: number
  quantity: string | null
  pickup_zip: string | null
  urgency: string | null
  created_at: string
  updated_at: string
  expires_at: string
  accepted_at: string | null
  completed_at: string | null
  cancelled_at: string | null
  agreed_price_cents: number | null
}

export interface BidRow {
  id: string
  quick_job_id: string
  pro_id: string
  amount_cents: number
  note: string | null
  availability: string | null
  status: BidStatus
  created_at: string
}

export interface BookingRow {
  id: string
  source_type: 'quote' | 'quick_job' | 'junk_it'
  source_id: string
  project_id: string | null
  quick_job_id: string | null
  junk_it_id: string | null
  homeowner_id: string
  pro_id: string
  amount_cents: number | null
  scheduled_at: string | null
  status: BookingStatus
  pro_marked_done_at: string | null
  auto_close_warned_at?: string | null
  completed_at: string | null
  cancel_reason: string | null
  reminder_day_before_at: string | null
  reminder_day_of_at: string | null
  created_at: string
  updated_at: string
}

// Public-safe user shape (never leak hash/salt).
export interface PublicUser {
  id: string
  role: Role
  email: string
  full_name: string
  phone: string | null
  address: string | null
  status: UserStatus
  email_verified: boolean
  auth_provider: string
  avatar_key: string | null
  twofa_enabled: boolean
  /** Server-owned. True only for a new Pro who has not finished subscription payment. */
  pro_signup_payment_required: boolean
  created_at: string
}

export function toPublicUser(u: UserRow): PublicUser {
  return {
    id: u.id,
    role: u.role,
    email: u.email,
    full_name: u.full_name,
    phone: u.phone,
    address: u.address,
    status: u.status,
    email_verified: !!u.email_verified_at,
    auth_provider: u.auth_provider || 'password',
    avatar_key: u.avatar_key ?? null,
    twofa_enabled: !!u.twofa_enabled,
    pro_signup_payment_required: u.role === 'pro' && !!u.pro_signup_payment_required,
    created_at: u.created_at,
  }
}
