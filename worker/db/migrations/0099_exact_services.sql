-- 0099_exact_services.sql — 10 exact house/property services (p239).
-- Jobs people search for by name that used to hide under broader trades
-- (Lawn mowing under Landscaping, Water heater under Plumbing, and so on).
-- Parent-trade Pros still match these jobs: EXACT_SERVICES_BY_PARENT in
-- worker/services/leadCategories.ts expands a parent trade to its exact
-- services for the matched Leads feed and the notification fan-out.

INSERT OR IGNORE INTO services (id, name, category_group, icon, requires_verification, sort) VALUES
  (lower(hex(randomblob(16))), 'Duct cleaning', 'Interior', '🌬️', 0, 73),
  (lower(hex(randomblob(16))), 'Water heater installation & repair', 'Interior', '🔥', 0, 74),
  (lower(hex(randomblob(16))), 'Drain cleaning', 'Interior', '🪠', 0, 75),
  (lower(hex(randomblob(16))), 'EV charger installation', 'Interior', '🔌', 0, 76),
  (lower(hex(randomblob(16))), 'TV mounting', 'Interior', '📺', 0, 77),
  (lower(hex(randomblob(16))), 'Hardwood refinishing', 'Interior', '🪵', 0, 78),
  (lower(hex(randomblob(16))), 'Concrete & patios', 'Exterior', '🧱', 0, 79),
  (lower(hex(randomblob(16))), 'Lawn mowing', 'Outdoor & Property', '🌿', 0, 80),
  (lower(hex(randomblob(16))), 'Sprinkler & irrigation', 'Outdoor & Property', '💧', 0, 81),
  (lower(hex(randomblob(16))), 'Estate cleanout', 'Outdoor & Property', '📦', 0, 82);
