// p366 (Dec 14, 2026): legal-version transition, worker side only.
//
// The updated Terms/Privacy are version 2026-12-14, but clients already in
// the wild still submit 2026-08-11: the app (mobile/src/legal.ts) and the
// website (hardcoded in LoginPage.tsx / AffiliateLandingPage.tsx). Exact-
// matching a single version means bumping any one side first breaks signup
// on the others, so during the transition the worker accepts BOTH known
// versions and records the exact version the person submitted. Anything
// else (missing, mistyped, invented) is rejected.
//
// Remove LEGAL_VERSION_PREVIOUS only in a later, separately approved change,
// after the website and a shipped app build both submit the new version and
// old builds are no longer a concern.

export const LEGAL_VERSION_PREVIOUS = '2026-08-11'
export const LEGAL_VERSION_CURRENT = '2026-12-14'

/** The submitted version if it is a known one, otherwise null. */
export function acceptedLegalVersion(value: unknown): string | null {
  return value === LEGAL_VERSION_PREVIOUS || value === LEGAL_VERSION_CURRENT
    ? value
    : null
}
