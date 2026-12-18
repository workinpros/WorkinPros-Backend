-- 0065_junk_it_interests.sql — Pros express interest; the homeowner chooses who gets the job.
-- A Junk It request stays 'active' while pros are interested. It becomes 'accepted' only when
-- the owner picks one interested pro (junk_it_requests.pro_id).

CREATE TABLE IF NOT EXISTS junk_it_interests (
  id              TEXT PRIMARY KEY,
  junk_it_id      TEXT NOT NULL REFERENCES junk_it_requests(id),
  pro_id          TEXT NOT NULL REFERENCES users(id),
  conversation_id TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (junk_it_id, pro_id)
);
CREATE INDEX IF NOT EXISTS idx_junk_it_interests_job ON junk_it_interests(junk_it_id, created_at);
CREATE INDEX IF NOT EXISTS idx_junk_it_interests_pro ON junk_it_interests(pro_id, created_at);
