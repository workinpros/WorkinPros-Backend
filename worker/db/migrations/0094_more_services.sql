-- 0094_more_services.sql — 25 more services for the registry.
-- Adds cleaning, restoration, and property-service trades to the existing
-- Interior / Exterior / Outdoor & Property groups (single source of truth).
-- Read by the pro service picker, post-project categories, and the leads feed
-- like every other registry service.

INSERT OR IGNORE INTO services (id, name, category_group, icon, requires_verification, sort) VALUES
  (lower(hex(randomblob(16))), 'House cleaning', 'Interior', '🧹', 0, 48),
  (lower(hex(randomblob(16))), 'Commercial cleaning', 'Interior', '🏢', 0, 49),
  (lower(hex(randomblob(16))), 'Appliance repair', 'Interior', '🛠️', 0, 50),
  (lower(hex(randomblob(16))), 'Carpet cleaning', 'Interior', '🧼', 0, 51),
  (lower(hex(randomblob(16))), 'Water damage restoration', 'Interior', '💧', 0, 52),
  (lower(hex(randomblob(16))), 'Fire damage restoration', 'Interior', '🔥', 0, 53),
  (lower(hex(randomblob(16))), 'Mold remediation', 'Interior', '🦠', 0, 54),
  (lower(hex(randomblob(16))), 'Insulation', 'Interior', '🧱', 0, 55),
  (lower(hex(randomblob(16))), 'Countertop installation', 'Interior', '🪨', 0, 56),
  (lower(hex(randomblob(16))), 'Cabinet installation', 'Interior', '🗄️', 0, 57),
  (lower(hex(randomblob(16))), 'Tile installation', 'Interior', '🔲', 0, 58),
  (lower(hex(randomblob(16))), 'Home automation', 'Interior', '📲', 0, 59),
  (lower(hex(randomblob(16))), 'Interior design', 'Interior', '🎨', 0, 60),
  (lower(hex(randomblob(16))), 'Window cleaning', 'Exterior', '🪟', 0, 61),
  (lower(hex(randomblob(16))), 'Waterproofing', 'Exterior', '☔️', 0, 62),
  (lower(hex(randomblob(16))), 'Generator installation', 'Exterior', '⚡', 0, 63),
  (lower(hex(randomblob(16))), 'Home inspection', 'Outdoor & Property', '🔍', 0, 64),
  (lower(hex(randomblob(16))), 'Septic services', 'Outdoor & Property', '🚽', 0, 65),
  (lower(hex(randomblob(16))), 'Well services', 'Outdoor & Property', '💦', 0, 66),
  (lower(hex(randomblob(16))), 'Demolition', 'Outdoor & Property', '💥', 0, 67),
  (lower(hex(randomblob(16))), 'Excavation', 'Outdoor & Property', '🚜', 0, 68),
  (lower(hex(randomblob(16))), 'Architectural services', 'Outdoor & Property', '📐', 0, 69),
  (lower(hex(randomblob(16))), 'Land surveying', 'Outdoor & Property', '🗺️', 0, 70),
  (lower(hex(randomblob(16))), 'Real estate photography', 'Outdoor & Property', '📸', 0, 71),
  (lower(hex(randomblob(16))), 'Home staging', 'Outdoor & Property', '🪑', 0, 72);
