-- Linked peer-to-peer payment handles (Apple Pay / Zelle / Venmo) — both sides link
-- handles in Settings → Linked Payments; a property owner's chat "Send" menu only offers
-- the methods the pro has linked. Debit card is NOT stored here: it rides the existing
-- Stripe Connect rails (connect_accounts) so no card numbers ever touch our database.

CREATE TABLE IF NOT EXISTS payment_links (
  user_id     TEXT NOT NULL REFERENCES users(id),
  method      TEXT NOT NULL CHECK (method IN ('apple_pay','zelle','venmo')),
  handle      TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, method)
);

-- Direct money sends from the chat "Send" menu. Only debit_card sends move real money
-- (Stripe charge → transfer to the pro's Connect account); external methods complete in
-- the Venmo/Zelle/Apple Pay app and are recorded here for history only.
CREATE TABLE IF NOT EXISTS chat_payments (
  id                        TEXT PRIMARY KEY,
  conversation_id           TEXT REFERENCES conversations(id),
  from_user_id              TEXT NOT NULL REFERENCES users(id),
  to_user_id                TEXT NOT NULL REFERENCES users(id),
  amount_cents              INTEGER NOT NULL,
  method                    TEXT NOT NULL CHECK (method IN ('debit_card','apple_pay','zelle','venmo')),
  -- pending → captured → transferred (debit_card), or pending_transfer when the
  -- platform→pro transfer failed and the hourly cron retries it. external = the
  -- money moved in an outside app. failed = charge never succeeded.
  status                    TEXT NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending','captured','pending_transfer','transferred','external','failed')),
  stripe_payment_intent_id  TEXT,
  stripe_transfer_id        TEXT,
  created_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_chat_payments_from ON chat_payments(from_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_payments_to ON chat_payments(to_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_payments_status ON chat_payments(status);
