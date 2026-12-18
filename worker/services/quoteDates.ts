/**
 * Quote available dates stay YYYY-MM-DD civil dates.
 * "Today" is the America/New_York calendar day, matching job reminders, so a
 * US evening is not treated as the next day by a UTC timestamp.
 */

export const QUOTE_TIME_ZONE = 'America/New_York'

export const QUOTE_DATE_REQUIRED = 'Add at least one available date so the job can be scheduled.'
export const QUOTE_DATE_FORMAT = 'Available dates must be YYYY-MM-DD.'
export const QUOTE_DATE_PAST = 'Available dates cannot be in the past.'

export function quoteTodayKey(now = new Date(), timeZone = QUOTE_TIME_ZONE): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const year = parts.find((part) => part.type === 'year')?.value ?? ''
  const month = parts.find((part) => part.type === 'month')?.value ?? ''
  const day = parts.find((part) => part.type === 'day')?.value ?? ''
  if (!/^\d{4}$/.test(year) || !/^\d{2}$/.test(month) || !/^\d{2}$/.test(day)) {
    return now.toISOString().slice(0, 10)
  }
  return `${year}-${month}-${day}`
}

const CIVIL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/** True when the string is a real calendar day. The stored value stays that string. */
export function isCivilQuoteDate(day: string): boolean {
  const match = CIVIL_DATE.exec(day)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const date = Number(match[3])
  const utc = new Date(Date.UTC(year, month - 1, date))
  return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === date
}

export const QUOTE_DATE_MAX_COUNT = 14
export const QUOTE_DATE_MAX_HORIZON_DAYS = 366
export const QUOTE_DATE_COUNT = 'Offer at most 14 available dates.'
export const QUOTE_DATE_HORIZON = 'Available dates can be at most a year out.'

function addDaysKey(day: string, n: number): string {
  const ms = Date.parse(day + 'T00:00:00.000Z')
  if (!Number.isFinite(ms)) return day
  return new Date(ms + n * 86_400_000).toISOString().slice(0, 10)
}

/** Keep each offered day as the trimmed civil string. Reject missing,
 *  malformed, and past days. p449 (audit C29/137): deduped, capped at
 *  14 dates and a 1-year horizon, and 'today' gets a one-day grace --
 *  the stored 'today' is New York's, so a Pacific or Hawaii pro in
 *  their own evening is not told their today is already past. */
export function normalizeQuoteDates(
  input: unknown,
  today: string,
): { dates: string[]; error: string | null } {
  const raw = Array.isArray(input)
    ? input.map((value) => String(value).trim()).filter(Boolean)
    : []
  const dates = [...new Set(raw)].sort()
  if (!dates.length) return { dates, error: QUOTE_DATE_REQUIRED }
  if (dates.length > QUOTE_DATE_MAX_COUNT) return { dates, error: QUOTE_DATE_COUNT }
  const earliest = addDaysKey(today, -1)
  const latest = addDaysKey(today, QUOTE_DATE_MAX_HORIZON_DAYS)
  for (const day of dates) {
    if (!isCivilQuoteDate(day)) return { dates, error: QUOTE_DATE_FORMAT }
    if (day < earliest) return { dates, error: QUOTE_DATE_PAST }
    if (day > latest) return { dates, error: QUOTE_DATE_HORIZON }
  }
  return { dates, error: null }
}
