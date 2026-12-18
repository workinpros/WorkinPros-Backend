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

/** Keep each offered day as the trimmed civil string. Reject missing, malformed, and past days. */
export function normalizeQuoteDates(
  input: unknown,
  today: string,
): { dates: string[]; error: string | null } {
  const dates = Array.isArray(input)
    ? input.map((value) => String(value).trim()).filter(Boolean)
    : []
  if (!dates.length) return { dates, error: QUOTE_DATE_REQUIRED }
  for (const day of dates) {
    if (!isCivilQuoteDate(day)) return { dates, error: QUOTE_DATE_FORMAT }
    if (day < today) return { dates, error: QUOTE_DATE_PAST }
  }
  return { dates, error: null }
}
