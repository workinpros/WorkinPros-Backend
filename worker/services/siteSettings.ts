// Owner-tunable site settings stored in app_config (plain text — not secrets).
// Admins edit these from Admin → Owner Settings without redeploying.

import { getAppConfig, setAppConfig, deleteAppConfig } from '../db/queries'

const KEYS = {
  supportEmail: 'site_support_email',
  supportPhone: 'site_support_phone',
  signupsEnabled: 'site_signups_enabled',
  maintenanceMode: 'site_maintenance_mode',
  maintenanceMessage: 'site_maintenance_message',
} as const

export type TrialPlanKey = 'pro_monthly' | 'realtor_monthly' | 'homeowner_plus'
export type TrialMode = 'off' | 'days' | 'until'

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const TRIAL_TZ = 'America/New_York'
const MAX_TRIAL_UNTIL_MS = 366 * 2 * 86_400_000

export function trialDaysKey(plan: TrialPlanKey | string): string {
  return `trial_days_${plan}`
}

export function trialUntilKey(plan: TrialPlanKey | string): string {
  return `trial_until_${plan}`
}

export type TrialOffer = {
  mode: TrialMode
  /** Configured day count, or remaining whole days when mode is `until`. */
  days: number
  until: string | null
  endUnix: number | null
  active: boolean
}

export const NO_TRIAL: TrialOffer = {
  mode: 'off',
  days: 0,
  until: null,
  endUnix: null,
  active: false,
}

export type SiteSettings = {
  support_email: string
  support_phone: string
  trial_days_pro_monthly: number
  trial_days_realtor_monthly: number
  trial_until_pro_monthly: string | null
  trial_until_realtor_monthly: string | null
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

function clampTrialDays(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(90, Math.round(n))
}

/** YYYY-MM-DD, or null if the value is not a real calendar date. */
export function parseIsoDate(raw: string | null | undefined): string | null {
  const s = String(raw || '').trim().slice(0, 10)
  const m = ISO_DATE.exec(s)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (y < 2020 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null
  const dt = new Date(Date.UTC(y, mo - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null
  return `${m[1]}-${m[2]}-${m[3]}`
}

function zonedOffsetMs(instantMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(instantMs))
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  const asUtc = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(map.hour),
    Number(map.minute),
    Number(map.second),
  )
  return asUtc - instantMs
}

/** Last second of `ymd` in America/New_York, as a Unix timestamp. */
export function endOfZonedDayUnix(ymd: string, timeZone: string = TRIAL_TZ): number {
  const parsed = parseIsoDate(ymd)
  if (!parsed) throw new Error('Invalid trial end date')
  const [y, mo, d] = parsed.split('-').map(Number)
  const wallAsUtc = Date.UTC(y, mo - 1, d, 23, 59, 59)
  let utc = wallAsUtc - zonedOffsetMs(wallAsUtc, timeZone)
  utc = wallAsUtc - zonedOffsetMs(utc, timeZone)
  return Math.floor(utc / 1000)
}

export function assertTrialUntilDate(raw: string, nowMs: number = Date.now()): string {
  const parsed = parseIsoDate(raw)
  if (!parsed) throw new Error('Pick a valid trial end date')
  const endUnix = endOfZonedDayUnix(parsed)
  if (endUnix * 1000 <= nowMs) {
    throw new Error('Trial end date must still have time left today, or be in the future')
  }
  if (endUnix * 1000 > nowMs + MAX_TRIAL_UNTIL_MS) {
    throw new Error('Trial end date cannot be more than 2 years away')
  }
  return parsed
}

export function remainingTrialDays(endUnix: number, nowMs: number = Date.now()): number {
  const ms = endUnix * 1000 - nowMs
  if (ms <= 0) return 0
  return Math.max(1, Math.ceil(ms / 86_400_000))
}

export function trialPeriodEndIso(trial: TrialOffer, fallbackDays: number, nowMs: number = Date.now()): string {
  if (trial.active && trial.mode === 'until' && trial.endUnix) {
    return new Date(trial.endUnix * 1000).toISOString()
  }
  const days = trial.active && trial.mode === 'days' && trial.days > 0 ? trial.days : fallbackDays
  return new Date(nowMs + days * 86_400_000).toISOString()
}

/** Stripe subscription create / Checkout `subscription_data` fields. */
export function stripeSubscriptionTrialParams(
  trial: TrialOffer,
  nested = false,
): Record<string, string> {
  const name = (key: string) => (nested ? `subscription_data[${key}]` : key)
  if (!trial.active) return {}
  if (trial.mode === 'until' && trial.endUnix) {
    return { [name('trial_end')]: String(trial.endUnix) }
  }
  if (trial.mode === 'days' && trial.days > 0) {
    return { [name('trial_period_days')]: String(Math.round(trial.days)) }
  }
  return {}
}

function offerFromStored(daysRaw: string | null, untilRaw: string | null, nowMs: number): TrialOffer {
  const until = parseIsoDate(untilRaw)
  if (until) {
    const endUnix = endOfZonedDayUnix(until)
    const active = endUnix * 1000 > nowMs
    return {
      mode: 'until',
      days: active ? remainingTrialDays(endUnix, nowMs) : 0,
      until,
      endUnix,
      active,
    }
  }
  const days = clampTrialDays(daysRaw != null ? Number(daysRaw) : 0)
  if (days > 0) {
    return { mode: 'days', days, until: null, endUnix: null, active: true }
  }
  return { ...NO_TRIAL }
}

export async function getPlanTrial(
  db: D1Database,
  plan: TrialPlanKey | string,
  nowMs: number = Date.now(),
): Promise<TrialOffer> {
  const [daysRaw, untilRaw] = await Promise.all([
    getAppConfig(db, trialDaysKey(plan)),
    getAppConfig(db, trialUntilKey(plan)),
  ])
  return offerFromStored(daysRaw, untilRaw, nowMs)
}

export async function planTrialDays(db: D1Database, plan: TrialPlanKey | string): Promise<number> {
  const trial = await getPlanTrial(db, plan)
  return trial.active ? trial.days : 0
}

async function applyTrialPatch(
  db: D1Database,
  plan: TrialPlanKey,
  days: number | undefined,
  until: string | null | undefined,
): Promise<void> {
  const hasUntil = until !== undefined
  const hasDays = days !== undefined
  if (!hasUntil && !hasDays) return

  if (hasUntil) {
    const ymd = until ? assertTrialUntilDate(String(until)) : null
    if (ymd) {
      await setAppConfig(db, trialUntilKey(plan), ymd)
      await deleteAppConfig(db, trialDaysKey(plan))
      return
    }
    await deleteAppConfig(db, trialUntilKey(plan))
  }

  if (hasDays) {
    const n = clampTrialDays(Number(days))
    if (n > 0) await setAppConfig(db, trialDaysKey(plan), String(n))
    else await deleteAppConfig(db, trialDaysKey(plan))
    if (!hasUntil) await deleteAppConfig(db, trialUntilKey(plan))
  }
}

export async function getSiteSettings(db: D1Database): Promise<SiteSettings> {
  const [supportEmail, supportPhone, trialPro, trialRealtor, signups, maintenance, maintenanceMsg] =
    await Promise.all([
      getAppConfig(db, KEYS.supportEmail),
      getAppConfig(db, KEYS.supportPhone),
      getPlanTrial(db, 'pro_monthly'),
      getPlanTrial(db, 'realtor_monthly'),
      getAppConfig(db, KEYS.signupsEnabled),
      getAppConfig(db, KEYS.maintenanceMode),
      getAppConfig(db, KEYS.maintenanceMessage),
    ])
  return {
    support_email: (supportEmail || DEFAULT_SUPPORT_EMAIL).trim() || DEFAULT_SUPPORT_EMAIL,
    support_phone: (supportPhone || '').trim(),
    trial_days_pro_monthly: trialPro.days,
    trial_days_realtor_monthly: trialRealtor.days,
    trial_until_pro_monthly: trialPro.until,
    trial_until_realtor_monthly: trialRealtor.until,
    signups_enabled: parseBool(signups, true),
    maintenance_mode: parseBool(maintenance, false),
    maintenance_message: (maintenanceMsg || DEFAULT_MAINTENANCE_MESSAGE).trim() || DEFAULT_MAINTENANCE_MESSAGE,
  }
}

export type SiteSettingsPatch = {
  support_email?: string
  support_phone?: string
  trial_days_pro_monthly?: number
  trial_days_realtor_monthly?: number
  trial_until_pro_monthly?: string | null
  trial_until_realtor_monthly?: string | null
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
  await applyTrialPatch(db, 'pro_monthly', patch.trial_days_pro_monthly, patch.trial_until_pro_monthly)
  await applyTrialPatch(db, 'realtor_monthly', patch.trial_days_realtor_monthly, patch.trial_until_realtor_monthly)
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
