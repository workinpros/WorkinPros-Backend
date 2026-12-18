/** Bulk + per-user normalization of pro trade lists (emoji prefixes, aliases, casing). */

import {
  getLeadPreferences,
  listServices,
  saveLeadPreferences,
  updateProProfile,
} from '../db/queries'
import { mergeCategoryLists, parseCategoryList } from './leadCategories'
import {
  canonicalizeCategories,
  categoriesEqual,
} from './serviceCategories'

const MAX_PRO_SERVICES = 15

async function approvedServiceNames(db: D1Database): Promise<string[]> {
  const rows = await listServices(db)
  return rows.map((r) => String(r.name))
}

export async function healProCategories(
  db: D1Database,
  userId: string,
  raw: unknown,
): Promise<string[]> {
  const names = await approvedServiceNames(db)
  const previous = parseCategoryList(raw as any)
  const healed = canonicalizeCategories(previous, names, MAX_PRO_SERVICES)
  const existing = await getLeadPreferences(db, userId)
  const prefCats = existing ? parseCategoryList(existing.categories) : []
  const healedPrefs = canonicalizeCategories(
    mergeCategoryLists(healed, prefCats),
    names,
    MAX_PRO_SERVICES,
  )
  const prefsNeedWrite =
    !!existing
    && !categoriesEqual(canonicalizeCategories(prefCats, names, MAX_PRO_SERVICES), healedPrefs)

  if (!categoriesEqual(previous, healed)) {
    await updateProProfile(db, userId, { categories: healed })
  }
  if (existing && (prefsNeedWrite || !categoriesEqual(previous, healed))) {
    await saveLeadPreferences(db, userId, {
      categories: healedPrefs,
      max_distance_mi: existing.max_distance_mi ?? null,
      min_budget_cents: existing.min_budget_cents ?? null,
      min_rating: existing.min_rating ?? null,
    })
  }
  return healed
}

/** Normalize every stored pro profile + lead-preference trade list. */
export async function healAllProCategories(
  db: D1Database,
): Promise<{ profiles: number; prefs: number }> {
  const names = await approvedServiceNames(db)
  const { results: profiles } = await db.prepare(
    `SELECT user_id, categories FROM pro_profiles
     WHERE categories IS NOT NULL AND TRIM(categories) NOT IN ('', '[]')`,
  ).all<{ user_id: string; categories: string }>()
  let profilesFixed = 0
  for (const row of profiles ?? []) {
    const previous = parseCategoryList(row.categories)
    const healed = canonicalizeCategories(previous, names, MAX_PRO_SERVICES)
    if (!categoriesEqual(previous, healed)) {
      await updateProProfile(db, row.user_id, { categories: healed })
      profilesFixed++
    }
  }
  const { results: prefs } = await db.prepare(
    `SELECT pro_id, categories, max_distance_mi, min_budget_cents, min_rating
     FROM lead_preferences
     WHERE categories IS NOT NULL AND TRIM(categories) NOT IN ('', '[]')`,
  ).all<any>()
  let prefsFixed = 0
  for (const row of prefs ?? []) {
    const previous = parseCategoryList(row.categories)
    const healed = canonicalizeCategories(previous, names, MAX_PRO_SERVICES)
    if (!categoriesEqual(previous, healed)) {
      await saveLeadPreferences(db, row.pro_id, {
        categories: healed,
        max_distance_mi: row.max_distance_mi ?? null,
        min_budget_cents: row.min_budget_cents ?? null,
        min_rating: row.min_rating ?? null,
      })
      prefsFixed++
    }
  }
  return { profiles: profilesFixed, prefs: prefsFixed }
}
