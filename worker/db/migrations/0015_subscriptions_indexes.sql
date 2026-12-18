-- Restore the subscriptions indexes dropped when 0014_billing_plus rebuilt the table.
-- upsertSubscription() / setSubscriptionStatusByStripeId() rely on ON CONFLICT(user_id),
-- which SILENTLY requires a UNIQUE index on user_id — without it every billing write throws.
-- (No de-dupe needed: with the index missing, ON CONFLICT errored, so no rows were inserted.)
CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_user ON subscriptions(user_id);
CREATE INDEX IF NOT EXISTS idx_sub_stripe ON subscriptions(stripe_subscription_id);
