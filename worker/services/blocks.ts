// Block a user (Dec 16 2026, audit P0-5). One row per direction in
// blocked_users (migration 0105): blocker_id chose to block blocked_id.
// Enforcement is either-direction — while a row exists between a pair,
// neither side can start a conversation, send a message, or open a new
// contact door (quote / Junk It bid or interest / appointment proposal)
// with the other. Only the blocker can remove their own row.
//
// Blocking never deletes anything: existing conversations and messages
// stay readable by both parties, and filing a report stays allowed.

/** True when either person has blocked the other. */
export async function isBlockedEitherDirection(
  db: D1Database, a: string, b: string,
): Promise<boolean> {
  if (!a || !b || a === b) return false
  const row = await db.prepare(
    `SELECT 1 AS x FROM blocked_users
     WHERE (blocker_id = ?1 AND blocked_id = ?2)
        OR (blocker_id = ?2 AND blocked_id = ?1)
     LIMIT 1`,
  ).bind(a, b).first<{ x: number }>()
  return !!row
}

export interface BlockedUserCard {
  user_id: string
  full_name: string | null
  role: string | null
  avatar_key: string | null
  created_at: string
}

/** The people THIS user blocked (never who blocked them), newest first. */
export async function listBlockedUsers(db: D1Database, blockerId: string): Promise<BlockedUserCard[]> {
  const { results } = await db.prepare(
    `SELECT b.blocked_id AS user_id, u.full_name, u.role, u.avatar_key, b.created_at
     FROM blocked_users b
     LEFT JOIN users u ON u.id = b.blocked_id
     WHERE b.blocker_id = ?
     ORDER BY b.created_at DESC`,
  ).bind(blockerId).all<BlockedUserCard>()
  return results ?? []
}

/** Block; true when a new row landed, false when already blocked. */
export async function blockUser(db: D1Database, blockerId: string, blockedId: string): Promise<boolean> {
  const res = await db.prepare(
    'INSERT OR IGNORE INTO blocked_users (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)',
  ).bind(blockerId, blockedId, new Date().toISOString()).run()
  return Number(res.meta?.changes ?? 0) > 0
}

/** Unblock own row only; true when a row was removed. */
export async function unblockUser(db: D1Database, blockerId: string, blockedId: string): Promise<boolean> {
  const res = await db.prepare(
    'DELETE FROM blocked_users WHERE blocker_id = ? AND blocked_id = ?',
  ).bind(blockerId, blockedId).run()
  return Number(res.meta?.changes ?? 0) > 0
}

/** Every user id that has a block either way with this user (feed filters). */
export async function listBlockedCounterpartIds(db: D1Database, userId: string): Promise<Set<string>> {
  const { results } = await db.prepare(
    `SELECT blocker_id, blocked_id FROM blocked_users
     WHERE blocker_id = ? OR blocked_id = ?`,
  ).bind(userId, userId).all<{ blocker_id: string; blocked_id: string }>()
  const out = new Set<string>()
  for (const r of results ?? []) out.add(r.blocker_id === userId ? r.blocked_id : r.blocker_id)
  return out
}
