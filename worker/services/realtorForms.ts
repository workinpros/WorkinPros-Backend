// #203: shared validation for Realtor form writes (listings, deals,
// deadlines). Before this, the routes stored whatever arrived —
// negative or NaN beds/baths/sqft, unbounded text, made-up deadline
// kinds, unparseable dates — and a bad deal "side" or listing status
// hit a database CHECK constraint and surfaced as a 500. Everything
// here is a pure check the routes turn into a clean 400.

export const LISTING_STATUSES = ['active', 'pending', 'sold', 'hidden']
export const DEAL_SIDES = ['buyer', 'seller', 'both']

export const LISTING_TITLE_MAX = 200
export const LISTING_SUBTITLE_MAX = 200
export const LISTING_PRICE_LABEL_MAX = 100
export const LISTING_BLURB_MAX = 2000
export const FORM_LABEL_MAX = 200

/** A real calendar date: 'YYYY-MM-DD' (exact day, no rollover like
 * Feb 30) or a parseable date/time string. */
export function isValidDateString(v: unknown): boolean {
  if (typeof v !== 'string') return false
  const s = v.trim()
  if (!s) return false
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = new Date(s + 'T00:00:00.000Z')
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
  }
  return !Number.isNaN(new Date(s).getTime())
}

export type MetricResult = { ok: true; value: number | null } | { ok: false; error: string }

/** beds / baths / sqft from a form: empty clears (null); otherwise a
 * finite, non-negative, sane number. sqft must be whole. */
export function parseListingMetric(raw: unknown, kind: 'beds' | 'baths' | 'sqft'): MetricResult {
  if (raw == null || raw === '') return { ok: true, value: null }
  const n = Number(raw)
  const label = kind === 'sqft' ? 'Square feet' : kind === 'beds' ? 'Bedrooms' : 'Bathrooms'
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, error: `${label} must be a number that is 0 or more` }
  }
  if (kind === 'sqft') {
    if (!Number.isInteger(n)) return { ok: false, error: 'Square feet must be a whole number' }
    if (n > 10000000) return { ok: false, error: 'Square feet is too large' }
  } else if (n > 100) {
    return { ok: false, error: `${label} must be 100 or fewer` }
  }
  return { ok: true, value: n }
}
