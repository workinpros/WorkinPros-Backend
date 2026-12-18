-- Paid signups (pro / realtor) can be held until payment completes: the
-- verified signup details wait here and the account is only created by
-- POST /auth/complete-signup after the payment step succeeds.
CREATE TABLE IF NOT EXISTS pending_signups (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,
  full_name TEXT,
  phone TEXT,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  address TEXT,
  lat REAL,
  lng REAL,
  referral_code TEXT,
  representative_code TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_signups_email ON pending_signups (email);
