/** Official app ids. Association files claim these only when real credentials are configured. */
export const IOS_BUNDLE_ID = 'com.workinpros.app'
export const ANDROID_PACKAGE = 'com.workinpros.app'

export const APP_ASSOCIATION_PATHS = [
  '/.well-known/apple-app-site-association',
  '/.well-known/assetlinks.json',
] as const

/** Paths the installed app can open. Must stay aligned with the mobile intent filters. */
export const AASA_PATHS = [
  '/reset-password',
  '/reset-password/*',
  '/pro',
  '/pro/*',
  '/realtor',
  '/realtor/*',
  '/property-owner-projects',
  '/property-owner-projects/*',
  '/find-a-pro',
  '/find-a-realtor',
  '/login',
  // p383: exact only, so a scanned affiliate QR opens the installed
  // app. Never '/signup/*' — /signup/complete is a website page.
  '/signup',
  '/forgot-password',
  '/leads',
  '/quotes',
  '/schedule',
  '/messages',
  '/property-owner-messages',
  '/realtor-messages',
  '/notifications',
  '/saved-pros',
  '/settings',
  '/billing',
  '/records',
  '/realtor-schedule',
  '/realtor-listings',
  '/post-project',
  // p478 (#5): email-linked pages the app already routes — claim
  // them so those links open the app instead of the website.
  // '/pricing' and '/signup/complete' stay website-only on purpose.
  '/realtor-clients',
  '/realtor-transactions',
  '/property-owner-dashboard',
  '/dashboard',
  '/realtor-dashboard',
  '/notification-preferences',
] as const

export function isAppAssociationPath(pathname: string): boolean {
  return (APP_ASSOCIATION_PATHS as readonly string[]).includes(pathname)
}

/** Apple Team IDs are 10 letters or digits. A missing or other value is not an app id. */
export function appleAppId(raw: unknown): string | null {
  const team = String(raw ?? '').trim()
  if (!/^[A-Za-z0-9]{10}$/.test(team)) return null
  return `${team}.${IOS_BUNDLE_ID}`
}

export function appleAppSiteAssociation(rawTeamId: unknown) {
  const appID = appleAppId(rawTeamId)
  return {
    applinks: {
      apps: [] as string[],
      details: appID ? [{ appID, paths: [...AASA_PATHS] }] : [],
    },
  }
}

/** Colon-separated SHA-256 (32 octets). Other tokens, including placeholders, are dropped. */
export function androidSha256Fingerprints(raw: unknown): string[] {
  const seen = new Set<string>()
  for (const part of String(raw ?? '').split(',')) {
    const fingerprint = part.trim().toUpperCase()
    if (/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint)) seen.add(fingerprint)
  }
  return [...seen]
}

export function androidAssetLinks(rawFingerprints: unknown) {
  const fingerprints = androidSha256Fingerprints(rawFingerprints)
  if (!fingerprints.length) return []
  return [{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app' as const,
      package_name: ANDROID_PACKAGE,
      sha256_cert_fingerprints: fingerprints,
    },
  }]
}

export function associationJson(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=300',
    },
  })
}
