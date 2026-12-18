-- Pros can REQUEST money in chat (Venmo/Zelle/Apple Pay), mirroring the owner's Send menu.
-- A request row records who owes whom; the money itself settles in the external app
-- (from_user_id = the payer being asked, to_user_id = the pro requesting).
ALTER TABLE chat_payments ADD COLUMN kind TEXT NOT NULL DEFAULT 'send' CHECK (kind IN ('send','request'));
