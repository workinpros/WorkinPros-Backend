-- 0002_marketplace.sql — Projects, quotes, quick jobs, bookings, availability, lead prefs
-- (modules 2,3,4,5,6). Plus minimal notifications + media tables that these flows write to;
-- module 9 (Step 4) extends notifications with the preferences matrix.

CREATE TABLE IF NOT EXISTS projects (
  id                   TEXT PRIMARY KEY,
  owner_id             TEXT NOT NULL REFERENCES users(id),
  on_behalf_of_client_id TEXT,                      -- realtor posting for a client (module 13)
  title                TEXT NOT NULL,
  description          TEXT NOT NULL DEFAULT '',
  category             TEXT NOT NULL DEFAULT '',
  budget_min_cents     INTEGER,
  budget_max_cents     INTEGER,
  timeline             TEXT,
  address              TEXT,
  lat                  REAL,
  lng                  REAL,
  photo_keys           TEXT NOT NULL DEFAULT '[]',  -- JSON array of R2 keys
  status               TEXT NOT NULL DEFAULT 'open'
                         CHECK(status IN ('open','quoted','booked','in_progress','completed','closed','cancelled')),
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_projects_owner  ON projects(owner_id);
CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status);
CREATE INDEX IF NOT EXISTS idx_projects_geo    ON projects(lat, lng);
CREATE INDEX IF NOT EXISTS idx_projects_cat    ON projects(category);

CREATE TABLE IF NOT EXISTS quotes (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id),
  pro_id          TEXT NOT NULL REFERENCES users(id),
  amount_cents    INTEGER NOT NULL,
  message         TEXT,
  available_dates TEXT NOT NULL DEFAULT '[]',       -- JSON array
  status          TEXT NOT NULL DEFAULT 'sent'
                    CHECK(status IN ('sent','accepted','declined','withdrawn')),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_quotes_project ON quotes(project_id);
CREATE INDEX IF NOT EXISTS idx_quotes_pro     ON quotes(pro_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_quotes_project_pro ON quotes(project_id, pro_id);

CREATE TABLE IF NOT EXISTS quick_jobs (
  id             TEXT PRIMARY KEY,
  owner_id       TEXT NOT NULL REFERENCES users(id),
  category       TEXT NOT NULL DEFAULT '',
  description    TEXT NOT NULL DEFAULT '',
  photo_keys     TEXT NOT NULL DEFAULT '[]',        -- JSON array; at least one required
  preferred_date TEXT,
  address        TEXT,
  lat            REAL,
  lng            REAL,
  status         TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','awarded','cancelled')),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_qj_owner  ON quick_jobs(owner_id);
CREATE INDEX IF NOT EXISTS idx_qj_status ON quick_jobs(status);
CREATE INDEX IF NOT EXISTS idx_qj_geo    ON quick_jobs(lat, lng);

CREATE TABLE IF NOT EXISTS quick_job_bids (
  id            TEXT PRIMARY KEY,
  quick_job_id  TEXT NOT NULL REFERENCES quick_jobs(id),
  pro_id        TEXT NOT NULL REFERENCES users(id),
  amount_cents  INTEGER NOT NULL,
  note          TEXT,
  availability  TEXT,
  status        TEXT NOT NULL DEFAULT 'sent' CHECK(status IN ('sent','accepted','declined')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_qjb_job ON quick_job_bids(quick_job_id);
CREATE INDEX IF NOT EXISTS idx_qjb_pro ON quick_job_bids(pro_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_qjb_job_pro ON quick_job_bids(quick_job_id, pro_id);

CREATE TABLE IF NOT EXISTS bookings (
  id            TEXT PRIMARY KEY,
  source_type   TEXT NOT NULL CHECK(source_type IN ('quote','quick_job')),
  source_id     TEXT NOT NULL,                      -- quote id or quick_job_bid id
  project_id    TEXT,                               -- set for quote-sourced bookings
  quick_job_id  TEXT,                               -- set for quick-job-sourced bookings
  homeowner_id  TEXT NOT NULL REFERENCES users(id),
  pro_id        TEXT NOT NULL REFERENCES users(id),
  amount_cents  INTEGER,
  scheduled_at  TEXT,
  status        TEXT NOT NULL DEFAULT 'confirmed'
                  CHECK(status IN ('confirmed','in_progress','completed','cancelled')),
  completed_at  TEXT,
  cancel_reason TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_bookings_hw  ON bookings(homeowner_id);
CREATE INDEX IF NOT EXISTS idx_bookings_pro ON bookings(pro_id);
CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(status);

CREATE TABLE IF NOT EXISTS pro_availability (
  pro_id     TEXT PRIMARY KEY REFERENCES users(id),
  slots      TEXT NOT NULL DEFAULT '{}',            -- JSON: weekly availability / blocked dates
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS lead_preferences (
  pro_id        TEXT PRIMARY KEY REFERENCES users(id),
  categories    TEXT NOT NULL DEFAULT '[]',         -- JSON array
  max_distance_mi INTEGER,
  min_budget_cents INTEGER,
  min_rating    REAL,
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Minimal notifications (module 9 extends with preferences). Used by quote/booking events now.
CREATE TABLE IF NOT EXISTS notifications (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  type       TEXT NOT NULL,
  payload    TEXT NOT NULL DEFAULT '{}',            -- JSON
  read_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read_at);

-- R2 object metadata (module 16 storage). Shared by projects, quick jobs, profiles, chat.
CREATE TABLE IF NOT EXISTS media (
  id         TEXT PRIMARY KEY,
  key        TEXT NOT NULL UNIQUE,
  owner_id   TEXT REFERENCES users(id),
  mime       TEXT,
  size       INTEGER,
  purpose    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_media_owner ON media(owner_id);
