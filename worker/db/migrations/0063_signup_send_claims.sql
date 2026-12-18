-- Atomic signup-code sends. One row per address and one row per rate-limit key,
-- so concurrent Workers serialize on the primary key instead of read-then-write.
-- Does not change signup_codes or any earlier migration.
CREATE TABLE IF NOT EXISTS signup_code_claims (
  email TEXT PRIMARY KEY,
  claimed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  id TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);
