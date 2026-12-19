// Owner-tunable site settings stored in app_config (plain text — not secrets).
// Admins edit these from Admin → Owner Settings without redeploying.
//
// #228 (Gabriel's ruling, Dec 18 2026): there are no free trials.
// The trial tool that used to live here (per-plan trial days /
// trial-until dates, Stripe trial params, trial period math) is
// removed entirely — nothing can grant a free period any more, and
// the leftover trial_* app_config keys are inert.

import { getAppConfig, setAppConfig, deleteAppConfig } from '../db/queries'

const KEYS = {
  supportEmail: 'site_support_email',
  supportPhone: 'site_support_phone',
  signupsEnabled: 'site_signups_enabled',
  maintenanceMode: 'site_maintenance_mode',
  maintenanceMessage: 'site_maintenance_message',
} as const

export type SiteSettings = {
  support_email: string
  support_phone: string
  signups_enabled: boolean
  maintenance_mode: boolean
  maintenance_message: string
}

const DEFAULT_SUPPORT_EMAIL = 'support@workinpros.com'
const DEFAULT_MAINTENANCE_MESSAGE =
  'WorkinPros is temporarily unavailable while we perform maintenance. Please check back soon.'

function parseBool(raw: string | null, defaultValue: boolean): boolean {
  if (raw == null || raw === '') return defaultValue
  const v = raw.trim().toLowerCase()
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true
  return defaultValue
}

export async function getSiteSettings(db: D1Database): Promise<SiteSettings> {
  const [supportEmail, supportPhone, signups, maintenance, maintenanceMsg] =
    await Promise.all([
      getAppConfig(db, KEYS.supportEmail),
      getAppConfig(db, KEYS.supportPhone),
      getAppConfig(db, KEYS.signupsEnabled),
      getAppConfig(db, KEYS.maintenanceMode),
      getAppConfig(db, KEYS.maintenanceMessage),
    ])
  return {
    support_email: (supportEmail || DEFAULT_SUPPORT_EMAIL).trim() || DEFAULT_SUPPORT_EMAIL,
    support_phone: (supportPhone || '').trim(),
    signups_enabled: parseBool(signups, true),
    maintenance_mode: parseBool(maintenance, false),
    maintenance_message: (maintenanceMsg || DEFAULT_MAINTENANCE_MESSAGE).trim() || DEFAULT_MAINTENANCE_MESSAGE,
  }
}

export type SiteSettingsPatch = {
  support_email?: string
  support_phone?: string
  signups_enabled?: boolean
  maintenance_mode?: boolean
  maintenance_message?: string
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

export async function updateSiteSettings(
  db: D1Database,
  patch: SiteSettingsPatch,
): Promise<SiteSettings> {
  if (patch.support_email !== undefined) {
    const email = String(patch.support_email).trim().toLowerCase()
    if (!EMAIL_RE.test(email)) throw new Error('Support email must be a valid email address')
    await setAppConfig(db, KEYS.supportEmail, email)
  }
  if (patch.support_phone !== undefined) {
    const phone = String(patch.support_phone).trim().slice(0, 40)
    if (phone) await setAppConfig(db, KEYS.supportPhone, phone)
    else await deleteAppConfig(db, KEYS.supportPhone)
  }
  if (patch.signups_enabled !== undefined) {
    await setAppConfig(db, KEYS.signupsEnabled, patch.signups_enabled ? '1' : '0')
  }
  if (patch.maintenance_mode !== undefined) {
    await setAppConfig(db, KEYS.maintenanceMode, patch.maintenance_mode ? '1' : '0')
  }
  if (patch.maintenance_message !== undefined) {
    const msg = String(patch.maintenance_message).trim().slice(0, 500)
    if (msg) await setAppConfig(db, KEYS.maintenanceMessage, msg)
    else await deleteAppConfig(db, KEYS.maintenanceMessage)
  }
  return getSiteSettings(db)
}

/** Public signup paths should refuse when owners pause new accounts. */
export async function assertSignupsOpen(db: D1Database): Promise<string | null> {
  const settings = await getSiteSettings(db)
  if (!settings.signups_enabled) {
    return 'New account signups are temporarily paused. Please try again later or contact support.'
  }
  return null
}
