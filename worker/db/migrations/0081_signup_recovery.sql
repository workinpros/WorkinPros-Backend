-- 0081: Signup recovery — a payer who lost their browser session can finish
-- a held signup from an emailed single-use link instead of paying again.
-- Additive only: SHA-256 hash of the recovery token + its expiry, stored on
-- the held signup it was issued for. The raw token only ever exists in the
-- email; completion deletes the pending row, which retires the token.
ALTER TABLE pending_signups ADD COLUMN recovery_token_hash TEXT;
ALTER TABLE pending_signups ADD COLUMN recovery_expires_at TEXT;
