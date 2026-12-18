-- 0098_realtor_reviews.sql — Simple Realtor reviews (p238, Gabriel Dec 9).
-- Only a real client can review: the Request between them must have been
-- accepted, both sides confirm ("Was [name] your Realtor?" / "Was [name]
-- your client?"), and then the homeowner can leave ONE review for that
-- Request. No open profile-page reviews, no flagging system — Gabriel
-- explicitly ruled that too much security. Showing requests ride the same
-- Requests table, so an accepted showing request works the same way.

ALTER TABLE realtor_consult_requests ADD COLUMN homeowner_confirmed_at TEXT;
ALTER TABLE realtor_consult_requests ADD COLUMN realtor_confirmed_at TEXT;

CREATE TABLE IF NOT EXISTS realtor_reviews (
  id            TEXT PRIMARY KEY,
  request_id    TEXT NOT NULL UNIQUE REFERENCES realtor_consult_requests(id),
  realtor_id    TEXT NOT NULL REFERENCES users(id),
  homeowner_id  TEXT NOT NULL REFERENCES users(id),
  rating        INTEGER NOT NULL,
  comment       TEXT,
  created_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_realtor_reviews_realtor
  ON realtor_reviews (realtor_id, created_at DESC);
