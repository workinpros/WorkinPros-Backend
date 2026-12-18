-- 0018_services.sql — Service registry (single source of truth for the marketplace).
-- Admin classifies which services require Licensed & Insured verification (requires_verification=1)
-- and approves custom services submitted by contractors. Read by the pro service picker,
-- post-project categories, the leads feed (gating), and the admin Services tab.

CREATE TABLE IF NOT EXISTS services (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL UNIQUE,
  category_group        TEXT NOT NULL DEFAULT 'Other',
  icon                  TEXT NOT NULL DEFAULT '🔧',
  requires_verification INTEGER NOT NULL DEFAULT 0,   -- 1 = needs approved Licensed & Insured verification
  status                TEXT NOT NULL DEFAULT 'approved' CHECK(status IN ('approved','pending','rejected')),
  created_by            TEXT,                          -- contractor user id for custom submissions
  sort                  INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_services_status ON services(status);

INSERT OR IGNORE INTO services (id, name, category_group, icon, requires_verification, sort) VALUES
  (lower(hex(randomblob(16))), 'Roofing', 'Exterior', '🏠', 1, 0),
  (lower(hex(randomblob(16))), 'Driveway paving', 'Exterior', '🛣️', 0, 1),
  (lower(hex(randomblob(16))), 'Masonry', 'Exterior', '🧱', 1, 2),
  (lower(hex(randomblob(16))), 'Fence installation', 'Exterior', '🚧', 0, 3),
  (lower(hex(randomblob(16))), 'Deck building', 'Exterior', '🪵', 0, 4),
  (lower(hex(randomblob(16))), 'Window replacement', 'Exterior', '🪟', 0, 5),
  (lower(hex(randomblob(16))), 'Door installation', 'Exterior', '🚪', 0, 6),
  (lower(hex(randomblob(16))), 'Siding', 'Exterior', '🏡', 0, 7),
  (lower(hex(randomblob(16))), 'Gutters & downspouts', 'Exterior', '🪜', 0, 8),
  (lower(hex(randomblob(16))), 'Exterior painting', 'Exterior', '🎨', 0, 9),
  (lower(hex(randomblob(16))), 'Pressure washing', 'Exterior', '🧹', 0, 10),
  (lower(hex(randomblob(16))), 'Chimney service', 'Exterior', '🏚️', 1, 11),
  (lower(hex(randomblob(16))), 'Bathroom remodel', 'Interior', '🛁', 0, 12),
  (lower(hex(randomblob(16))), 'Kitchen remodel', 'Interior', '🍳', 0, 13),
  (lower(hex(randomblob(16))), 'Basement finishing', 'Interior', '🏗️', 0, 14),
  (lower(hex(randomblob(16))), 'Interior painting', 'Interior', '🎨', 0, 15),
  (lower(hex(randomblob(16))), 'Flooring', 'Interior', '🪵', 0, 16),
  (lower(hex(randomblob(16))), 'Electrical', 'Interior', '🔌', 1, 17),
  (lower(hex(randomblob(16))), 'Plumbing', 'Interior', '🚿', 1, 18),
  (lower(hex(randomblob(16))), 'HVAC / AC', 'Interior', '❄️', 1, 19),
  (lower(hex(randomblob(16))), 'Lighting installation', 'Interior', '💡', 0, 20),
  (lower(hex(randomblob(16))), 'Locks & security', 'Interior', '🔒', 0, 21),
  (lower(hex(randomblob(16))), 'Drywall & plastering', 'Interior', '🧱', 0, 22),
  (lower(hex(randomblob(16))), 'Furniture assembly', 'Interior', '🪛', 0, 23),
  (lower(hex(randomblob(16))), 'General handyman', 'Interior', '🔧', 0, 24),
  (lower(hex(randomblob(16))), 'Landscaping', 'Outdoor & Property', '🌿', 0, 25),
  (lower(hex(randomblob(16))), 'Tree removal / trimming', 'Outdoor & Property', '🌳', 0, 26),
  (lower(hex(randomblob(16))), 'Pool service', 'Outdoor & Property', '🏊', 0, 27),
  (lower(hex(randomblob(16))), 'Junk removal', 'Outdoor & Property', '🚛', 0, 28),
  (lower(hex(randomblob(16))), 'Snow removal', 'Outdoor & Property', '❄️', 0, 29),
  (lower(hex(randomblob(16))), 'General contracting', 'Outdoor & Property', '🏗️', 1, 30),
  (lower(hex(randomblob(16))), 'Foundation repair', 'Outdoor & Property', '🧱', 1, 31),
  (lower(hex(randomblob(16))), 'Moving & hauling', 'Outdoor & Property', '📦', 0, 32),
  (lower(hex(randomblob(16))), 'Property management', 'Outdoor & Property', '🔑', 0, 33),
  (lower(hex(randomblob(16))), 'Pest control', 'Outdoor & Property', '🐜', 0, 34),
  (lower(hex(randomblob(16))), 'Solar panel installation', 'Outdoor & Property', '🔆', 1, 35),
  (lower(hex(randomblob(16))), 'Garage door repair', 'Outdoor & Property', '🚗', 0, 36);
