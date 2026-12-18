-- Affiliates get paid to a US bank account after a 30-day hold.
-- Stripe Connect is no longer required for affiliate commissions.

ALTER TABLE representatives ADD COLUMN bank_holder_name TEXT;
ALTER TABLE representatives ADD COLUMN bank_account_type TEXT;
ALTER TABLE representatives ADD COLUMN bank_routing_last4 TEXT;
ALTER TABLE representatives ADD COLUMN bank_account_last4 TEXT;
ALTER TABLE representatives ADD COLUMN bank_ciphertext TEXT;
ALTER TABLE representatives ADD COLUMN bank_updated_at TEXT;

ALTER TABLE representative_commissions ADD COLUMN release_at TEXT;
