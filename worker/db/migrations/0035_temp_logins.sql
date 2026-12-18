-- Temporary client-demo logins. Rows are purged (user soft-deleted) after expires_at.
CREATE TABLE IF NOT EXISTS temp_logins (
  user_id     TEXT PRIMARY KEY,
  label       TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_temp_logins_expires ON temp_logins(expires_at);
