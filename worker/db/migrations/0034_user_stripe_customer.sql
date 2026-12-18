-- One Stripe customer per user, independent of subscriptions. Property owners have no
-- subscription row, but saving a credit/debit card for chat payments needs a stable
-- customer to attach payment methods to (subscribers keep using their existing customer;
-- this column just caches whichever customer the user resolves to).
ALTER TABLE users ADD COLUMN stripe_customer_id TEXT;
