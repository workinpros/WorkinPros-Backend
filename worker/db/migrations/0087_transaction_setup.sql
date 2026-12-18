-- 0087: transaction setup upgrades (Nov 28, local-first).
-- Custom title, sale price, optional linked listing, checklist step kind
-- (kind links a checklist step to the deadline of the same kind).
ALTER TABLE transactions ADD COLUMN title TEXT;
ALTER TABLE transactions ADD COLUMN sale_price_cents INTEGER;
ALTER TABLE transactions ADD COLUMN listing_id TEXT;
ALTER TABLE checklist_items ADD COLUMN kind TEXT;
