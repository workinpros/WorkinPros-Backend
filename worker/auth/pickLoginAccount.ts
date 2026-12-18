/** Pick which sibling account to open after a verified login. Never merges rows. */

const ROLE_ORDER = ['homeowner', 'pro', 'realtor', 'representative'] as const

export function accountCanLogin(user: { status?: string | null }): boolean {
  const status = String(user.status || 'active')
  return status !== 'banned' && status !== 'suspended'
}

export function pickAccountFromSiblings<T extends { id: string; role: string; status?: string | null }>(
  siblings: T[],
  opts: { lastUserId?: string | null; preferRole?: string | null } = {},
): T | null {
  const usable = siblings.filter(accountCanLogin)
  if (!usable.length) return null
  const preferRole = String(opts.preferRole || '').trim()
  if (preferRole) {
    const match = usable.find((row) => row.role === preferRole)
    if (match) return match
  }
  const lastUserId = String(opts.lastUserId || '').trim()
  if (lastUserId) {
    const match = usable.find((row) => row.id === lastUserId)
    if (match) return match
  }
  for (const role of ROLE_ORDER) {
    const match = usable.find((row) => row.role === role)
    if (match) return match
  }
  return usable[0]
}
