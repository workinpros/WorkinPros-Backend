-- Admin staff permissions + titles. Owner account cannot be deleted via the UI.
CREATE TABLE IF NOT EXISTS admin_permissions (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'Admin',
  permissions TEXT NOT NULL DEFAULT '[]',
  is_owner INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_admin_permissions_owner ON admin_permissions(is_owner);

-- Allow credential-change verification codes (email 2FA for admin login updates).
CREATE TABLE twofa_codes_new (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  code_hash  TEXT NOT NULL,
  token_hash TEXT UNIQUE,
  purpose    TEXT NOT NULL CHECK(purpose IN ('login','enable','credentials')),
  attempts   INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO twofa_codes_new SELECT id, user_id, code_hash, token_hash, purpose, attempts, expires_at, used_at, created_at FROM twofa_codes;
DROP TABLE twofa_codes;
ALTER TABLE twofa_codes_new RENAME TO twofa_codes;
CREATE INDEX IF NOT EXISTS idx_twofa_user ON twofa_codes(user_id);
