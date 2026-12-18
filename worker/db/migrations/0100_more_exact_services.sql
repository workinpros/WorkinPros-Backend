-- 0100_more_exact_services.sql — 22 house/property services (p241).
-- Jobs people search for by name that used to hide under broader trades.
-- Parent-trade Pros still match where a clear parent exists:
-- EXACT_SERVICES_BY_PARENT in worker/services/leadCategories.ts.

INSERT OR IGNORE INTO services (id, name, category_group, icon, requires_verification, sort) VALUES
  (lower(hex(randomblob(16))), 'Dryer vent cleaning', 'Interior', '🌬️', 0, 83),
  (lower(hex(randomblob(16))), 'Carpet installation', 'Interior', '🧶', 0, 84),
  (lower(hex(randomblob(16))), 'Blinds & shades', 'Interior', '🪟', 0, 85),
  (lower(hex(randomblob(16))), 'Closet organization', 'Interior', '🗄️', 0, 86),
  (lower(hex(randomblob(16))), 'Glass & shower doors', 'Interior', '🚿', 0, 87),
  (lower(hex(randomblob(16))), 'Leaf removal', 'Outdoor & Property', '🍂', 0, 88),
  (lower(hex(randomblob(16))), 'Retaining walls', 'Exterior', '🧱', 0, 89),
  (lower(hex(randomblob(16))), 'Driveway sealcoating', 'Exterior', '🛣️', 0, 90),
  (lower(hex(randomblob(16))), 'Stump grinding', 'Outdoor & Property', '🪵', 0, 91),
  (lower(hex(randomblob(16))), 'Deck staining', 'Exterior', '🎨', 0, 92),
  (lower(hex(randomblob(16))), 'Outdoor lighting', 'Exterior', '💡', 0, 93),
  (lower(hex(randomblob(16))), 'Sheds', 'Exterior', '🏚️', 0, 94),
  (lower(hex(randomblob(16))), 'Home additions', 'Exterior', '🏗️', 0, 95),
  (lower(hex(randomblob(16))), 'Radon testing', 'Outdoor & Property', '🔍', 0, 96),
  (lower(hex(randomblob(16))), 'Energy audit', 'Outdoor & Property', '⚡', 0, 97),
  (lower(hex(randomblob(16))), 'Appraisal', 'Outdoor & Property', '🏠', 0, 98),
  (lower(hex(randomblob(16))), 'Structural engineering', 'Outdoor & Property', '📐', 0, 99),
  (lower(hex(randomblob(16))), 'Post-construction cleaning', 'Outdoor & Property', '🧹', 0, 100),
  (lower(hex(randomblob(16))), 'Oil tank removal', 'Outdoor & Property', '🛢️', 0, 101),
  (lower(hex(randomblob(16))), 'Sump pump', 'Outdoor & Property', '💧', 0, 102),
  (lower(hex(randomblob(16))), 'Water filtration', 'Outdoor & Property', '💦', 0, 103),
  (lower(hex(randomblob(16))), 'Crawl space work', 'Outdoor & Property', '🏠', 0, 104);
