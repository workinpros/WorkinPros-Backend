-- 0101_realtor_deals_closed_before.sql — Career deals closed (Gabriel,
-- Dec 11): a realtor can type how many deals they closed before
-- WorkinPros, the same self-reported way as years of experience. The
-- profile total is this number plus Buy & Sell deals marked Closed in
-- the app. Nullable; every existing row stays NULL (nothing typed).

ALTER TABLE realtor_profiles ADD COLUMN deals_closed_before INTEGER;
