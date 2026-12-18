-- 0080: Deferred plan switching + Stripe-held signup completion.
-- Additive only: new nullable columns, no data changes, no drops.
-- subscriptions.pending_plan: plan the member chose to switch to at the next
-- renewal (pro_monthly <-> pro_annual). pending_plan_effective_at is the
-- current period end at the moment the change was scheduled; the Stripe
-- invoice.paid webhook flips plan -> pending_plan when a paid period starts
-- at or after that moment, then clears both columns.
ALTER TABLE subscriptions ADD COLUMN pending_plan TEXT;
ALTER TABLE subscriptions ADD COLUMN pending_plan_effective_at TEXT;
-- pending_signups: the Stripe Checkout session created for a held signup and
-- the plan the visitor picked at the payment step, so /auth/complete-signup
-- can verify the payment belongs to this signup and open the right plan.
ALTER TABLE pending_signups ADD COLUMN stripe_checkout_session_id TEXT;
ALTER TABLE pending_signups ADD COLUMN requested_plan TEXT;
