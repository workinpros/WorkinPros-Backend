-- 0110_services_registry_parity.sql — p456 (audit item 254, Dec 17)
-- Production's live registry has 106 approved services; a fresh replay of
-- 0001-0109 builds only 104 and keeps the retired name 'Locks & security'.
-- Production (edited outside migrations at some point in the past) instead
-- has 'Home security' (Interior), 'Locksmith' (Interior) and 'Snow Plow'
-- (Outdoor & Property) — the names the app, questionnaires and lead search
-- already use (worker/services/leadSearch.ts, questionnaire.ts).
-- This migration makes a rebuilt or staging database match production
-- exactly. It is idempotent and a no-op on production itself: every
-- statement is guarded on the name it creates or removes.
-- Pro categories are stored by NAME, so the rename below is the parity
-- fix; a staging row still carrying 'Locks & security' becomes
-- 'Home security', matching what production Pros already have.

UPDATE services SET name = 'Home security', icon = '🔐'
 WHERE name = 'Locks & security'
   AND NOT EXISTS (SELECT 1 FROM services WHERE name = 'Home security');

INSERT OR IGNORE INTO services (id, name, category_group, icon, requires_verification, sort)
SELECT lower(hex(randomblob(16))), 'Home security', 'Interior', '🔐', 0, 21
 WHERE NOT EXISTS (SELECT 1 FROM services WHERE name = 'Home security');

DELETE FROM services WHERE name = 'Locks & security';

INSERT OR IGNORE INTO services (id, name, category_group, icon, requires_verification, sort)
SELECT lower(hex(randomblob(16))), 'Locksmith', 'Interior', '🔑', 0, 105
 WHERE NOT EXISTS (SELECT 1 FROM services WHERE name = 'Locksmith');

INSERT OR IGNORE INTO services (id, name, category_group, icon, requires_verification, sort)
SELECT lower(hex(randomblob(16))), 'Snow Plow', 'Outdoor & Property', '❄️', 0, 106
 WHERE NOT EXISTS (SELECT 1 FROM services WHERE name = 'Snow Plow');
