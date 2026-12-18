-- 0093_moving_shipping.sql — Moving & Shipping service category.
-- Adds the 10 moving/shipping services to the registry (single source of truth)
-- under their own 'Moving & Shipping' group, and folds the existing
-- 'Moving & hauling' service into the same group (name unchanged, so pros who
-- already picked it keep it). Read by the pro service picker, post-project
-- categories, and the leads feed like every other registry service.

INSERT OR IGNORE INTO services (id, name, category_group, icon, requires_verification, sort) VALUES
  (lower(hex(randomblob(16))), 'Local Moving', 'Moving & Shipping', '🚚', 0, 37),
  (lower(hex(randomblob(16))), 'Long-Distance Moving', 'Moving & Shipping', '🚛', 0, 38),
  (lower(hex(randomblob(16))), 'International Moving', 'Moving & Shipping', '🌎', 0, 39),
  (lower(hex(randomblob(16))), 'International Shipping', 'Moving & Shipping', '🚢', 0, 40),
  (lower(hex(randomblob(16))), 'Furniture & Appliance Shipping', 'Moving & Shipping', '🛋️', 0, 41),
  (lower(hex(randomblob(16))), 'Packing & Unpacking', 'Moving & Shipping', '📦', 0, 42),
  (lower(hex(randomblob(16))), 'Loading & Unloading', 'Moving & Shipping', '💪', 0, 43),
  (lower(hex(randomblob(16))), 'Storage Services', 'Moving & Shipping', '🗄️', 0, 44),
  (lower(hex(randomblob(16))), 'Residential Moving', 'Moving & Shipping', '🏠', 0, 45),
  (lower(hex(randomblob(16))), 'Commercial & Office Moving', 'Moving & Shipping', '🏢', 0, 46);

UPDATE services SET category_group = 'Moving & Shipping', sort = 47 WHERE name = 'Moving & hauling';
