-- Waitlist signups and contact form submissions.

CREATE TABLE IF NOT EXISTS waitlist_entries (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL,
  first_name    TEXT,
  last_name     TEXT,
  zip           TEXT,
  referral_code TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_waitlist_email ON waitlist_entries(email);

CREATE TABLE IF NOT EXISTS contact_submissions (
  id         TEXT PRIMARY KEY,
  user_id    TEXT REFERENCES users(id),
  name       TEXT,
  email      TEXT NOT NULL,
  subject    TEXT,
  message    TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
