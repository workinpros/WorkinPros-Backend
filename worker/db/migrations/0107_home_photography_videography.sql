-- 0107_home_photography_videography.sql — p419 service rename (Gabriel, Dec 16).
-- "Real estate photography & videography" becomes "Home photography & videography".
-- Same service, same registry row: id, group, icon, and sort are untouched,
-- so nothing is re-picked, re-ordered, or duplicated.
--
-- Stored picks and jobs are NAMES, not service ids (pro_profiles.categories
-- and lead_preferences.categories are JSON name arrays; projects.category,
-- quick_jobs.category, pending_signups.profile_json, and the notifications
-- payload category are name strings), so the row rename alone would strand
-- them. Every exact form of the old name is folded into the new one here:
-- the old full name, the pre-0096 "Real estate photography" (0096 renamed
-- only the row), and icon-prefixed legacy picks, case-insensitively.
-- JSON arrays keep their order and every other entry, and a list holding
-- both old and new ends with the new name once. A list that is not a plain
-- JSON array of strings is left exactly as written rather than rewritten.
--
-- Deliberately untouched: free text (titles, descriptions, bios, messages),
-- analytics history, and retired realtor specialties. Timestamps are not
-- bumped - a rename is not an edit. Guarded and idempotent: re-running
-- matches no old name anywhere and is a no-op. If a separate service with
-- the new name somehow already exists, the UNIQUE name stops this file at
-- the first statement instead of silently merging two services.
-- Code-side, the old names stay aliases (leadCategories / serviceRename /
-- CATEGORY_ALIASES), so older clients keep working on either side of this.

UPDATE services
SET name = 'Home photography & videography'
WHERE name = 'Real estate photography & videography';

-- Pro picks and lead preferences (JSON name arrays).
UPDATE pro_profiles
SET categories = COALESCE((
  SELECT json_group_array(name) FROM (
    SELECT name, MIN(pos) AS pos FROM (
      SELECT key AS pos,
             CASE WHEN lower(trim(value)) IN ('real estate photography & videography', '📸 real estate photography & videography',
     'real estate photography', '📸 real estate photography',
     'home photography & videography', '📸 home photography & videography')
                  THEN 'Home photography & videography' ELSE value END AS name,
             CASE WHEN lower(trim(value)) IN ('real estate photography & videography', '📸 real estate photography & videography',
     'real estate photography', '📸 real estate photography',
     'home photography & videography', '📸 home photography & videography')
                  THEN 'renamed' ELSE 'i:' || key END AS dedupe
      FROM json_each(pro_profiles.categories)
    ) GROUP BY dedupe ORDER BY pos
  )
), '[]')
WHERE json_valid(categories) AND json_type(categories) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(categories)
              WHERE type = 'text' AND lower(trim(value)) IN ('real estate photography & videography', '📸 real estate photography & videography',
     'real estate photography', '📸 real estate photography'))
  AND NOT EXISTS (SELECT 1 FROM json_each(categories) WHERE type <> 'text');

UPDATE lead_preferences
SET categories = COALESCE((
  SELECT json_group_array(name) FROM (
    SELECT name, MIN(pos) AS pos FROM (
      SELECT key AS pos,
             CASE WHEN lower(trim(value)) IN ('real estate photography & videography', '📸 real estate photography & videography',
     'real estate photography', '📸 real estate photography',
     'home photography & videography', '📸 home photography & videography')
                  THEN 'Home photography & videography' ELSE value END AS name,
             CASE WHEN lower(trim(value)) IN ('real estate photography & videography', '📸 real estate photography & videography',
     'real estate photography', '📸 real estate photography',
     'home photography & videography', '📸 home photography & videography')
                  THEN 'renamed' ELSE 'i:' || key END AS dedupe
      FROM json_each(lead_preferences.categories)
    ) GROUP BY dedupe ORDER BY pos
  )
), '[]')
WHERE json_valid(categories) AND json_type(categories) = 'array'
  AND EXISTS (SELECT 1 FROM json_each(categories)
              WHERE type = 'text' AND lower(trim(value)) IN ('real estate photography & videography', '📸 real estate photography & videography',
     'real estate photography', '📸 real estate photography'))
  AND NOT EXISTS (SELECT 1 FROM json_each(categories) WHERE type <> 'text');

-- Jobs: live projects and retired quick-job history alike, so an old job
-- shows, matches, and searches under the current name.
UPDATE projects
SET category = 'Home photography & videography'
WHERE lower(trim(category)) IN ('real estate photography & videography', '📸 real estate photography & videography',
     'real estate photography', '📸 real estate photography');

UPDATE quick_jobs
SET category = 'Home photography & videography'
WHERE lower(trim(category)) IN ('real estate photography & videography', '📸 real estate photography & videography',
     'real estate photography', '📸 real estate photography');

-- Held paid signups: the categories inside profile_json, nothing else.
UPDATE pending_signups
SET profile_json = json_set(profile_json, '$.categories', COALESCE((
  SELECT json_group_array(name) FROM (
    SELECT name, MIN(pos) AS pos FROM (
      SELECT key AS pos,
             CASE WHEN lower(trim(value)) IN ('real estate photography & videography', '📸 real estate photography & videography',
     'real estate photography', '📸 real estate photography',
     'home photography & videography', '📸 home photography & videography')
                  THEN 'Home photography & videography' ELSE value END AS name,
             CASE WHEN lower(trim(value)) IN ('real estate photography & videography', '📸 real estate photography & videography',
     'real estate photography', '📸 real estate photography',
     'home photography & videography', '📸 home photography & videography')
                  THEN 'renamed' ELSE 'i:' || key END AS dedupe
      FROM json_each(pending_signups.profile_json, '$.categories')
    ) GROUP BY dedupe ORDER BY pos
  )
), json('[]')))
WHERE json_valid(profile_json)
  AND json_type(profile_json, '$.categories') = 'array'
  AND EXISTS (SELECT 1 FROM json_each(profile_json, '$.categories')
              WHERE type = 'text' AND lower(trim(value)) IN ('real estate photography & videography', '📸 real estate photography & videography',
     'real estate photography', '📸 real estate photography'))
  AND NOT EXISTS (SELECT 1 FROM json_each(profile_json, '$.categories') WHERE type <> 'text');

-- Notification payloads print the category (summaryFor), so an old lead
-- alert reads with the current name. Every other payload field stays.
UPDATE notifications
SET payload = json_set(payload, '$.category', 'Home photography & videography')
WHERE json_valid(payload)
  AND lower(trim(COALESCE(json_extract(payload, '$.category'), ''))) IN ('real estate photography & videography', '📸 real estate photography & videography',
     'real estate photography', '📸 real estate photography');
