-- 0071_junk_it_bids.sql — Real dollar bids on Junk It requests (Phase 2).
-- One active bid per pro per request: revising a bid updates the same row.
-- Bids are private — pros never see each other's prices; only the homeowner
-- (and the bidding pro, for their own bid) can read them.

CREATE TABLE IF NOT EXISTS junk_it_bids (
  id              TEXT PRIMARY KEY,
  junk_it_id      TEXT NOT NULL REFERENCES junk_it_requests(id),
  pro_id          TEXT NOT NULL REFERENCES users(id),
  amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
  availability    TEXT CHECK (availability IN ('today','tomorrow','this_week')),
  note            TEXT NOT NULL DEFAULT '',
  conversation_id TEXT,
  status          TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active','accepted','declined','closed')),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (junk_it_id, pro_id)
);
CREATE INDEX IF NOT EXISTS idx_junk_it_bids_job ON junk_it_bids(junk_it_id, amount_cents);
CREATE INDEX IF NOT EXISTS idx_junk_it_bids_pro ON junk_it_bids(pro_id, created_at);
