-- 0097_insights.sql — Business Insights (p235): honest, deduped daily counters.
--
-- Profile views are counted server-side inside GET /pros/:id and
-- GET /realtors/:id (app + website counted once, in one place): one counted
-- view per viewer per profile per day, the profile owner's own views never
-- count, known bots are skipped, and only successful loads count. Phone taps
-- (on public pro/realtor profiles) and Client Progress portal views use the
-- same dedupe + daily-total pattern.
--
-- Reads never scan raw events: each counter folds into a daily-totals table
-- (one row per profile per day). The dedupe tables are the only per-viewer
-- rows and stay small by the one-per-day rule.

CREATE TABLE IF NOT EXISTS profile_view_days (
  profile_user_id TEXT NOT NULL REFERENCES users(id),
  day             TEXT NOT NULL,  -- UTC 'YYYY-MM-DD'
  views           INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (profile_user_id, day)
);

CREATE TABLE IF NOT EXISTS profile_view_dedupe (
  profile_user_id TEXT NOT NULL,
  viewer_key      TEXT NOT NULL,  -- 'u:<account id>' or 'g:<ip+ua hash>'
  day             TEXT NOT NULL,
  PRIMARY KEY (profile_user_id, viewer_key, day)
);

CREATE TABLE IF NOT EXISTS phone_tap_days (
  profile_user_id TEXT NOT NULL REFERENCES users(id),
  day             TEXT NOT NULL,
  taps            INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (profile_user_id, day)
);

CREATE TABLE IF NOT EXISTS phone_tap_dedupe (
  profile_user_id TEXT NOT NULL,
  viewer_key      TEXT NOT NULL,
  day             TEXT NOT NULL,
  PRIMARY KEY (profile_user_id, viewer_key, day)
);

CREATE TABLE IF NOT EXISTS portal_view_days (
  realtor_id TEXT NOT NULL REFERENCES users(id),
  day        TEXT NOT NULL,
  views      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (realtor_id, day)
);

CREATE TABLE IF NOT EXISTS portal_view_dedupe (
  token_hash TEXT NOT NULL,
  viewer_key TEXT NOT NULL,
  day        TEXT NOT NULL,
  PRIMARY KEY (token_hash, viewer_key, day)
);
