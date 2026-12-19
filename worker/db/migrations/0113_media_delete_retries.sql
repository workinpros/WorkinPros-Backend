-- 0113_media_delete_retries.sql — #81: when an R2 delete fails during
-- account deletion, the key lands here and the hourly job retries it
-- until the file is actually gone (a failed photo delete is never
-- just logged and forgotten again).
CREATE TABLE IF NOT EXISTS media_delete_retries (
  key         TEXT PRIMARY KEY,
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_try_at TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_delete_retries_due
  ON media_delete_retries(next_try_at);
