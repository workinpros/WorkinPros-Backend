-- 0118_link_drafts.sql — per-person link maker (Gabriel, Dec 24, 2026):
-- Benny's lead-hunter bot stores ONE pre-filled Post a Project draft
-- per lead here and sends the person a /post-project?d=<code> link.
-- Drafts expire after a few days and die with the first project
-- created from them (one person, one job). The payload is only what
-- the person's own public post already said — service, title, their
-- words, ZIP, and any clearly-given answers.
CREATE TABLE IF NOT EXISTS link_drafts (
  code         TEXT PRIMARY KEY,
  service      TEXT NOT NULL,
  title        TEXT NOT NULL DEFAULT '',
  details      TEXT NOT NULL DEFAULT '',
  zip          TEXT NOT NULL DEFAULT '',
  answers_json TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  used_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_link_drafts_expires
  ON link_drafts(expires_at);
