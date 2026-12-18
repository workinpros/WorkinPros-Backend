-- Short-lived single-use handoff after Google has already verified an email that
-- belongs to more than one WorkinPros role. Only the SHA-256 of the ticket is
-- stored. accounts_json is the server's role → user id map. The browser never
-- sends an email or a user id to finish this step.
CREATE TABLE IF NOT EXISTS oauth_role_tickets (
  id            TEXT PRIMARY KEY,
  token_hash    TEXT NOT NULL UNIQUE,
  provider      TEXT NOT NULL CHECK (provider = 'google'),
  google_sub    TEXT,
  email_hash    TEXT NOT NULL,
  accounts_json TEXT NOT NULL,
  next_path     TEXT,
  expires_at    TEXT NOT NULL,
  used_at       TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_oauth_role_tickets_expires ON oauth_role_tickets(expires_at);
