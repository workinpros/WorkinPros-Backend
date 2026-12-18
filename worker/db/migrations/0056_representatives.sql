-- Representative referral portal + Stripe Connect commissions.
-- Expands users.role CHECK with 'representative' and stores a permanent
-- referred_by_representative_id on every attributed signup.
--
-- D1 does not let us ALTER a CHECK constraint, so users is rebuilt in place
-- with foreign_keys off (same approach as 0028, without parking every child
-- table — children keep their user_id values across the rename).

PRAGMA foreign_keys = OFF;

CREATE TABLE users_0056 (
  id              TEXT PRIMARY KEY,
  role            TEXT NOT NULL CHECK(role IN ('homeowner','pro','realtor','admin','representative')),
  email           TEXT NOT NULL,
  password_hash   TEXT NOT NULL,
  password_salt   TEXT NOT NULL,
  full_name       TEXT NOT NULL DEFAULT '',
  phone           TEXT,
  address         TEXT,
  lat             REAL,
  lng             REAL,
  status          TEXT NOT NULL DEFAULT 'active'
                    CHECK(status IN ('active','suspended','banned','deactivated')),
  email_verified_at TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at      TEXT,
  auth_provider   TEXT NOT NULL DEFAULT 'password',
  avatar_key      TEXT,
  twofa_enabled   INTEGER NOT NULL DEFAULT 0,
  stripe_customer_id TEXT,
  terms_accepted_at TEXT,
  terms_version   TEXT,
  privacy_accepted_at TEXT,
  privacy_version TEXT,
  apple_sub       TEXT,
  referred_by_representative_id TEXT,
  UNIQUE(email, role)
);

INSERT INTO users_0056 (
  id, role, email, password_hash, password_salt, full_name, phone, address, lat, lng,
  status, email_verified_at, created_at, updated_at, deleted_at, auth_provider,
  avatar_key, twofa_enabled, stripe_customer_id, terms_accepted_at, terms_version,
  privacy_accepted_at, privacy_version, apple_sub, referred_by_representative_id
)
SELECT
  id, role, email, password_hash, password_salt, full_name, phone, address, lat, lng,
  status, email_verified_at, created_at, updated_at, deleted_at, auth_provider,
  avatar_key, twofa_enabled, stripe_customer_id, terms_accepted_at, terms_version,
  privacy_accepted_at, privacy_version, apple_sub, NULL
FROM users;

DROP TABLE users;
ALTER TABLE users_0056 RENAME TO users;

CREATE INDEX IF NOT EXISTS idx_users_role   ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);
CREATE INDEX IF NOT EXISTS idx_users_geo    ON users(lat, lng);
CREATE INDEX IF NOT EXISTS idx_users_email  ON users(email);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_apple_sub
  ON users(apple_sub) WHERE apple_sub IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_users_referred_by_rep
  ON users(referred_by_representative_id);

-- One row per representative portal (user.role = 'representative').
CREATE TABLE IF NOT EXISTS representatives (
  user_id                    TEXT PRIMARY KEY REFERENCES users(id),
  referral_code              TEXT NOT NULL UNIQUE,
  status                     TEXT NOT NULL DEFAULT 'active'
                               CHECK(status IN ('active','disabled')),
  stripe_connect_account_id  TEXT,
  stripe_connect_onboarded_at TEXT,
  created_at                 TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at                 TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_representatives_code
  ON representatives(referral_code);

-- Permanent customer / provider attribution (never inferred from names).
CREATE TABLE IF NOT EXISTS representative_referrals (
  id                 TEXT PRIMARY KEY,
  representative_id  TEXT NOT NULL REFERENCES users(id),
  referred_user_id   TEXT NOT NULL UNIQUE REFERENCES users(id),
  referral_code      TEXT NOT NULL,
  referred_role      TEXT NOT NULL CHECK(referred_role IN ('homeowner','pro','realtor')),
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_rep_referrals_rep
  ON representative_referrals(representative_id, created_at);

-- One commission per Stripe invoice (idempotent even if webhooks retry).
CREATE TABLE IF NOT EXISTS representative_commissions (
  id                         TEXT PRIMARY KEY,
  representative_id          TEXT NOT NULL REFERENCES users(id),
  service_provider_id        TEXT NOT NULL REFERENCES users(id),
  stripe_invoice_id          TEXT NOT NULL UNIQUE,
  stripe_payment_intent_id   TEXT,
  stripe_transfer_id         TEXT,
  stripe_transfer_reversal_id TEXT,
  amount_cents               INTEGER NOT NULL,
  platform_amount_cents      INTEGER NOT NULL,
  status                     TEXT NOT NULL
                               CHECK(status IN ('pending','processing','paid','failed','reversed')),
  billing_period_start       TEXT,
  billing_period_end         TEXT,
  failed_reason              TEXT,
  created_at                 TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  paid_at                    TEXT,
  reversed_at                TEXT
);
CREATE INDEX IF NOT EXISTS idx_rep_commissions_rep
  ON representative_commissions(representative_id, created_at);
CREATE INDEX IF NOT EXISTS idx_rep_commissions_provider
  ON representative_commissions(service_provider_id);

CREATE TABLE IF NOT EXISTS representative_audit_log (
  id                 TEXT PRIMARY KEY,
  admin_id           TEXT NOT NULL REFERENCES users(id),
  action             TEXT NOT NULL,
  representative_id  TEXT,
  referred_user_id   TEXT,
  commission_id      TEXT,
  previous_value     TEXT,
  new_value          TEXT,
  reason             TEXT NOT NULL,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_rep_audit_created
  ON representative_audit_log(created_at);

PRAGMA foreign_keys = ON;
