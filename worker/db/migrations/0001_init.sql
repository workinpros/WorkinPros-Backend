-- 0001_init.sql — Accounts, roles, authentication (module 1)

CREATE TABLE IF NOT EXISTS users (
  id              TEXT PRIMARY KEY,
  role            TEXT NOT NULL CHECK(role IN ('homeowner','pro','realtor','admin')),
  email           TEXT NOT NULL UNIQUE,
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
  deleted_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_users_role   ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);
CREATE INDEX IF NOT EXISTS idx_users_geo    ON users(lat, lng);

-- Pro business profile (extends a user with role='pro'). Aggregates from reviews live here.
CREATE TABLE IF NOT EXISTS pro_profiles (
  user_id          TEXT PRIMARY KEY REFERENCES users(id),
  business_name    TEXT NOT NULL DEFAULT '',
  categories       TEXT NOT NULL DEFAULT '[]',   -- JSON array of service categories
  service_area_zip TEXT,
  service_radius_mi INTEGER NOT NULL DEFAULT 25,
  bio              TEXT,
  license_no       TEXT,
  years_in_business INTEGER,
  logo_key         TEXT,
  contact          TEXT,
  visibility       TEXT NOT NULL DEFAULT 'live' CHECK(visibility IN ('live','hidden')),
  avg_rating       REAL NOT NULL DEFAULT 0,
  rating_count     INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Realtor marketing profile (extends a user with role='realtor').
CREATE TABLE IF NOT EXISTS realtor_profiles (
  user_id          TEXT PRIMARY KEY REFERENCES users(id),
  headline         TEXT,
  bio              TEXT,
  brokerage        TEXT,
  specialties      TEXT NOT NULL DEFAULT '[]',   -- JSON array
  areas_served     TEXT NOT NULL DEFAULT '[]',   -- JSON array
  years_experience INTEGER,
  languages        TEXT NOT NULL DEFAULT '[]',   -- JSON array
  photo_key        TEXT,
  contact          TEXT,
  visibility       TEXT NOT NULL DEFAULT 'hidden' CHECK(visibility IN ('live','hidden')),
  view_count       INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Sessions: only the SHA-256 hash of the cookie token is stored. Revoked on logout/ban.
CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- Email verification + password reset tokens (hash stored, single-use).
CREATE TABLE IF NOT EXISTS email_tokens (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  purpose    TEXT NOT NULL CHECK(purpose IN ('verify','reset')),
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_email_tokens_user ON email_tokens(user_id);
