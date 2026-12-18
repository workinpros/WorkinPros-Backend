-- Audit #1: the Apple WEB sign-in role chooser reuses the same OAuth role
-- ticket path as Google. The 0061 table only allowed provider = 'google'
-- and had nowhere to keep the Apple subject. Rebuild it with both
-- providers allowed and an apple_sub column. Existing rows (10-minute
-- tickets) are copied across unchanged.
CREATE TABLE IF NOT EXISTS oauth_role_tickets_new (
  id            TEXT PRIMARY KEY,
  token_hash    TEXT NOT NULL UNIQUE,
  provider      TEXT NOT NULL CHECK (provider IN ('google', 'apple')),
  google_sub    TEXT,
  apple_sub     TEXT,
  email_hash    TEXT NOT NULL,
  accounts_json TEXT NOT NULL,
  next_path     TEXT,
  expires_at    TEXT NOT NULL,
  used_at       TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO oauth_role_tickets_new
  (id, token_hash, provider, google_sub, apple_sub, email_hash, accounts_json, next_path, expires_at, used_at, created_at)
SELECT id, token_hash, provider, google_sub, NULL, email_hash, accounts_json, next_path, expires_at, used_at, created_at
FROM oauth_role_tickets;
DROP TABLE oauth_role_tickets;
ALTER TABLE oauth_role_tickets_new RENAME TO oauth_role_tickets;
CREATE INDEX IF NOT EXISTS idx_oauth_role_tickets_expires ON oauth_role_tickets(expires_at);
