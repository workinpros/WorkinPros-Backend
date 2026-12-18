-- Payment claims: homeowner disputes held escrow (e.g. pro never showed).
-- Admin reviews in the Approvals-style queue and can refund withheld funds.

CREATE TABLE IF NOT EXISTS payment_claims (
  id              TEXT PRIMARY KEY,
  booking_id      TEXT NOT NULL REFERENCES bookings(id),
  homeowner_id    TEXT NOT NULL REFERENCES users(id),
  pro_id          TEXT NOT NULL REFERENCES users(id),
  reason          TEXT NOT NULL,
  details         TEXT,
  status          TEXT NOT NULL DEFAULT 'open'
                  CHECK (status IN ('open','refunded','denied','withdrawn')),
  amount_cents    INTEGER NOT NULL,
  admin_id        TEXT REFERENCES users(id),
  admin_notes     TEXT,
  resolved_at     TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_payment_claims_status ON payment_claims(status, created_at);
CREATE INDEX IF NOT EXISTS idx_payment_claims_booking ON payment_claims(booking_id);
CREATE INDEX IF NOT EXISTS idx_payment_claims_homeowner ON payment_claims(homeowner_id, created_at);

-- At most one open claim per booking.
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_claims_open_booking
  ON payment_claims(booking_id) WHERE status = 'open';
