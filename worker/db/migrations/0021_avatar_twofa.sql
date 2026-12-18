-- 0021_avatar_twofa.sql — User profile photos (all roles) + email-code two-factor auth.
-- avatar_key: R2 key of the user's profile photo (uploaded via /api/files purpose=profile).
-- twofa_enabled: when 1, login requires a 6-digit code emailed to the account address.

ALTER TABLE users ADD COLUMN avatar_key TEXT;
ALTER TABLE users ADD COLUMN twofa_enabled INTEGER NOT NULL DEFAULT 0;

-- One-time 2FA codes. purpose='login' rows also carry a token_hash: the pending-login
-- ticket returned to the client after a correct password, exchanged (with the code)
-- for a real session. purpose='enable' rows confirm turning 2FA on from Settings.
-- Only hashes are stored (same rule as sessions/email_tokens).
CREATE TABLE IF NOT EXISTS twofa_codes (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  code_hash  TEXT NOT NULL,
  token_hash TEXT UNIQUE,
  purpose    TEXT NOT NULL CHECK(purpose IN ('login','enable')),
  attempts   INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_twofa_user ON twofa_codes(user_id);
