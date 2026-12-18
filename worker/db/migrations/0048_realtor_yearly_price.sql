-- Realtor plan is $24.99 / year (not month). Drop any cached Stripe Price id so checkout
-- mints a yearly recurring price on the next subscribe.

DELETE FROM app_config WHERE key = 'stripe_price_realtor_monthly';
