-- 0047_normalize_pro_categories.sql
-- Heal legacy icon-prefixed / alias trade names so checkboxes and the profile bio stay in sync.
-- Runtime heal also runs on GET/PATCH /me/pro-profile and public pro profiles.

UPDATE pro_profiles
SET categories = REPLACE(categories, '"🏠 Roofing"', '"Roofing"'),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE categories LIKE '%🏠 Roofing%';

UPDATE pro_profiles
SET categories = REPLACE(categories, '"🛠️ Remodeling"', '"General contracting"'),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE categories LIKE '%🛠️ Remodeling%';

UPDATE pro_profiles
SET categories = REPLACE(categories, '"Tree removal"', '"Tree removal / trimming"'),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE categories LIKE '%"Tree removal"%'
  AND categories NOT LIKE '%Tree removal / trimming%';
