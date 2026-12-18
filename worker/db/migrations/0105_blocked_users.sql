-- 0105_blocked_users.sql — Block a user (Dec 16 2026, audit P0-5).
-- One row per direction: blocker_id blocked blocked_id. Enforcement is
-- either-direction in the worker (neither side can start a conversation
-- or send a message while a row exists), but the row keeps who chose it
-- so only the blocker can unblock. History is never deleted: existing
-- conversations and messages stay readable, and reports stay allowed.
-- Additive only. The primary key IS the duplicate guard, so blocking
-- twice is a no-op (INSERT OR IGNORE).

CREATE TABLE IF NOT EXISTS blocked_users (
  blocker_id TEXT NOT NULL REFERENCES users(id),
  blocked_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);

-- The either-direction check also looks rows up by the blocked side.
CREATE INDEX IF NOT EXISTS idx_blocked_users_blocked
  ON blocked_users (blocked_id, blocker_id);
