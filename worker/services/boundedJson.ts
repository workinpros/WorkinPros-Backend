/**
 * #78: one bounded-JSON check for the two places a client hands us a
 * whole JSON blob to store (the notification-preference matrix and a
 * realtor's weekly availability). Both are small, shallow structures
 * of short keys and scalar leaves in every real client; anything
 * bigger, deeper, or stranger is refused at the door instead of
 * landing in D1 unbounded.
 */
export function isBoundedJson(
  value: unknown,
  opts: { maxBytes?: number; maxDepth?: number; maxKeys?: number; maxString?: number } = {},
): boolean {
  const maxBytes = opts.maxBytes ?? 16_384
  const maxDepth = opts.maxDepth ?? 4
  const maxKeys = opts.maxKeys ?? 64
  const maxString = opts.maxString ?? 128
  let text: string
  try {
    text = JSON.stringify(value) ?? ''
  } catch {
    return false
  }
  if (text.length > maxBytes) return false
  const walk = (v: unknown, depth: number): boolean => {
    if (depth > maxDepth) return false
    if (v === null || typeof v === 'boolean') return true
    if (typeof v === 'number') return Number.isFinite(v)
    if (typeof v === 'string') return v.length <= maxString
    if (Array.isArray(v)) return v.length <= maxKeys && v.every((x) => walk(x, depth + 1))
    if (typeof v === 'object') {
      const entries = Object.entries(v as Record<string, unknown>)
      return entries.length <= maxKeys
        && entries.every(([k, x]) => k.length <= 64 && walk(x, depth + 1))
    }
    return false
  }
  return walk(value, 0)
}
