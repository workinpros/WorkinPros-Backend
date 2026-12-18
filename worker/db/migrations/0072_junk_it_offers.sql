-- 0072_junk_it_offers.sql — Counteroffers + locked agreed price (Phase 3).
-- Offers live inside the pair's existing chat conversation: either side can
-- offer a price, the other side accepts (deal locks), declines, or counters.
-- After a deal, the winning pro can ask for a higher price (kind 'increase');
-- the agreed price on the request only moves when the homeowner approves.

CREATE TABLE IF NOT EXISTS junk_it_offers (
  id              TEXT PRIMARY KEY,
  junk_it_id      TEXT NOT NULL REFERENCES junk_it_requests(id),
  conversation_id TEXT NOT NULL,
  from_user_id    TEXT NOT NULL REFERENCES users(id),
  amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
  kind            TEXT NOT NULL DEFAULT 'counter'
                    CHECK (kind IN ('counter','increase')),
  status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','accepted','declined','superseded')),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_junk_it_offers_job ON junk_it_offers(junk_it_id, created_at);
CREATE INDEX IF NOT EXISTS idx_junk_it_offers_conversation ON junk_it_offers(conversation_id, created_at);

ALTER TABLE junk_it_requests ADD COLUMN agreed_price_cents INTEGER;
