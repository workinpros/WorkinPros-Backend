-- New Pro accounts must finish the existing Stripe subscription payment before
-- the Pro dashboard. Existing rows stay 0, so current Pros are not sent through
-- signup payment again. Safe to apply once: ADD COLUMN with a constant default.
ALTER TABLE users ADD COLUMN pro_signup_payment_required INTEGER NOT NULL DEFAULT 0;
