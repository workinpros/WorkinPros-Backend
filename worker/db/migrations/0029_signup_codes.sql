-- Pre-registration email verification: a 6-digit code is emailed to the address the
-- visitor typed, BEFORE any account exists. Verifying the code mints a short-lived
-- signup token that /auth/register requires, so accounts are created with a proven
-- (already-verified) email. Keyed by email — no users row exists yet.
CREATE TABLE IF NOT EXISTS signup_codes (
  id          TEXT PRIMARY KEY,
  email       TEXT NOT NULL,
  code_hash   TEXT NOT NULL,
  token_hash  TEXT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  verified_at TEXT,
  consumed_at TEXT,
  expires_at  TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_signup_codes_email ON signup_codes(email, created_at);
