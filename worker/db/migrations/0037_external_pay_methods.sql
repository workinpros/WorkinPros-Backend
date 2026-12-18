-- Expand linked payment methods for peer-to-peer settlement in Messages.
-- WorkinPros does not escrow or charge job money — Stripe is subscriptions only.
-- Pros/owners link handles; money moves in Venmo / Zelle / Apple Pay / Cash App / PayPal.

CREATE TABLE payment_links_v37 (
  user_id     TEXT NOT NULL REFERENCES users(id),
  method      TEXT NOT NULL CHECK (method IN ('apple_pay','zelle','venmo','cashapp','paypal')),
  handle      TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, method)
);
INSERT INTO payment_links_v37 (user_id, method, handle, created_at, updated_at)
  SELECT user_id, method, handle, created_at, updated_at FROM payment_links
  WHERE method IN ('apple_pay','zelle','venmo','cashapp','paypal');
DROP TABLE payment_links;
ALTER TABLE payment_links_v37 RENAME TO payment_links;

CREATE TABLE chat_payments_v37 (
  id                        TEXT PRIMARY KEY,
  conversation_id           TEXT REFERENCES conversations(id),
  from_user_id              TEXT NOT NULL REFERENCES users(id),
  to_user_id                TEXT NOT NULL REFERENCES users(id),
  amount_cents              INTEGER NOT NULL,
  method                    TEXT NOT NULL CHECK (method IN (
                              'debit_card','apple_pay','zelle','venmo','cashapp','paypal'
                            )),
  status                    TEXT NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending','captured','pending_transfer','transferred','external','failed')),
  stripe_payment_intent_id  TEXT,
  stripe_transfer_id        TEXT,
  kind                      TEXT NOT NULL DEFAULT 'send' CHECK (kind IN ('send','request')),
  created_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO chat_payments_v37 (
  id, conversation_id, from_user_id, to_user_id, amount_cents, method, status,
  stripe_payment_intent_id, stripe_transfer_id, kind, created_at, updated_at
)
SELECT
  id, conversation_id, from_user_id, to_user_id, amount_cents, method, status,
  stripe_payment_intent_id, stripe_transfer_id,
  COALESCE(kind, 'send'), created_at, updated_at
FROM chat_payments;
DROP TABLE chat_payments;
ALTER TABLE chat_payments_v37 RENAME TO chat_payments;

CREATE INDEX IF NOT EXISTS idx_chat_payments_from ON chat_payments(from_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_payments_to ON chat_payments(to_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_payments_status ON chat_payments(status);
