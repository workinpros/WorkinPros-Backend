/**
 * Lead payloads for pros must not expose homeowner contact PII before engagement.
 * Exact street address is revealed only after the pro has quoted (responded),
 * and so is the exact project point (p370): coordinates to six decimals are
 * the address by another name. Distance is measured on the server, so no
 * client needs the point before engagement.
 * Email / phone are never included on lead cards.
 * Display name + customer rating are intentionally shown so pros know who posted.
 */

export function areaLabelFromAddress(address: string | null | undefined): string {
  const zip = String(address || '').match(/\b(\d{5})\b/)?.[1]
  return zip ? `Near ${zip}` : 'Local area'
}

import { bandLeadDistance } from './geocode'

/** Strip owner PII and gate exact address until the pro has responded (quoted). */
export function shapeLeadForPro<T extends Record<string, unknown>>(
  project: T,
  opts: { revealExactLocation: boolean },
): T & {
  address: string
  location_label: string
  exact_address_revealed: boolean
  owner_email?: undefined
  owner_phone?: undefined
  email?: undefined
  phone?: undefined
} {
  const rawAddress = typeof project.address === 'string' ? project.address : null
  const location_label = areaLabelFromAddress(rawAddress)
  const address = opts.revealExactLocation && rawAddress ? rawAddress : location_label

  const out: any = {
    ...project,
    address,
    location_label,
    exact_address_revealed: !!(opts.revealExactLocation && rawAddress),
  }
  if (!opts.revealExactLocation) {
    out.lat = null
    out.lng = null
  }
  delete out.owner_email
  delete out.owner_phone
  delete out.email
  delete out.phone
  // Prefer the shaped owner_name; never leak a raw full_name field alias.
  if (out.owner_name == null && typeof out.full_name === 'string') {
    out.owner_name = out.full_name
  }
  delete out.full_name
  // #62: before engagement the distance is a range band, not the exact
  // tenth-of-a-mile number — the Pro controls the center it is measured
  // from, so the exact figure would pinpoint the home. Engagement here
  // is the same line as the exact address: a live quote. After it, the
  // real distance stands.
  if (!opts.revealExactLocation && typeof out.distance_mi === 'number' && Number.isFinite(out.distance_mi)) {
    const band = bandLeadDistance(out.distance_mi)
    out.distance_mi = band.distance_mi
    out.distance_band = band.distance_band
  }
  return out
}

/** True if a lead JSON (or notification payload) leaked private owner fields. */
export function leadPrivacyViolations(payload: Record<string, unknown>): string[] {
  const violations: string[] = []
  for (const key of ['owner_email', 'owner_phone', 'email', 'phone']) {
    if (payload[key] != null && String(payload[key]).trim() !== '') {
      violations.push(key)
    }
  }
  const addr = String(payload.address || '')
  const revealed = payload.exact_address_revealed === true
  // Street-like address before reveal: has a number + street token and is not ZIP-only label.
  if (!revealed && /\d+\s+\w+/.test(addr) && !/^near\s+\d{5}$/i.test(addr)) {
    violations.push('street_address_before_engagement')
  }
  if (!revealed && (payload.lat != null || payload.lng != null)) {
    violations.push('exact_coordinates_before_engagement')
  }
  return violations
}
