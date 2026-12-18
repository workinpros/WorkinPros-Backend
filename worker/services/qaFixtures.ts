/** Obvious QA / smoke listings that must not appear on the public directory. */

const NAME_RE = /^(smoke\b|pay plumbing$|gjhgjh$|\s*ihiuhi\b)|\bverify\b|\btest\b|\bqa\b|vadvvbadihj|vbdbvdbvb/i
const BIO_RE = /vadvvbadihj|vbdbvdbvb|nfgowqqegff/i

export function isQaFixtureListing(name?: string | null, bio?: string | null): boolean {
  const n = String(name || '').trim()
  const b = String(bio || '')
  if (!n && !b) return false
  if (NAME_RE.test(n)) return true
  if (BIO_RE.test(n + ' ' + b)) return true
  return false
}
