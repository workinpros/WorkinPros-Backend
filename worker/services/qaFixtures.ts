/** Obvious QA / smoke listings that must not appear on the public directory. */

// #102: test accounts are detected by their EMAIL, never by ordinary
// words in a business name — a real business called "Verify Home
// Services" or "QA Home Inspections" is not a fixture. The domains
// this system itself uses for fixtures — the smoke harness
// (@example.invalid) and the seeded demo accounts (@workinpros.demo)
// — plus reserved TLDs no real account can use.
const TEST_EMAIL_DOMAINS = new Set([
  'example.invalid', 'workinpros.demo',
])
const TEST_EMAIL_TLDS = new Set(['invalid', 'test', 'example', 'localhost'])

export function isTestAccountEmail(email?: string | null): boolean {
  const e = String(email || '').trim().toLowerCase()
  const at = e.lastIndexOf('@')
  if (at < 1) return false
  const domain = e.slice(at + 1)
  if (!domain || domain.includes(' ')) return false
  if (TEST_EMAIL_DOMAINS.has(domain)) return true
  const tld = domain.split('.').pop() || ''
  return TEST_EMAIL_TLDS.has(tld)
}

// Keyboard-mash / spotted fixture names only — strings no real business
// carries. Ordinary words (test, qa, verify, smoke) are NOT matched here
// any more (#102); fixture accounts using them are caught by email above.
const NAME_RE = /^(pay plumbing$|gjhgjh$|\s*ihiuhi\b)|vadvvbadihj|vbdbvdbvb/i
const BIO_RE = /vadvvbadihj|vbdbvdbvb|nfgowqqegff/i

export function isQaFixtureListing(name?: string | null, bio?: string | null, email?: string | null): boolean {
  if (isTestAccountEmail(email)) return true
  const n = String(name || '').trim()
  const b = String(bio || '')
  if (!n && !b) return false
  if (NAME_RE.test(n)) return true
  if (BIO_RE.test(n + ' ' + b)) return true
  return false
}
