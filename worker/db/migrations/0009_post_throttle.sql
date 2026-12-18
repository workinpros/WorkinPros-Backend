-- Durable per-homeowner posting log for hourly throttling. One row per creation,
-- never deleted (deleting the project/quick job must NOT reset the cooldown).
CREATE TABLE IF NOT EXISTS post_events (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  kind       TEXT NOT NULL CHECK(kind IN ('project','quick_job')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_post_events_user_kind ON post_events(user_id, kind, created_at);
