/**
 * One-shot: normalize every pro_profiles + lead_preferences trade list in remote D1.
 * Usage: node scripts/heal-pro-categories.mjs
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function stripCategoryDecor(name) {
  return String(name || '')
    .replace(/^[^a-z0-9]+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}
function normalizeCategoryKey(name) {
  return stripCategoryDecor(name).toLowerCase()
}
const ALIASES = {
  remodeling: 'General contracting',
  remodel: 'General contracting',
  'home remodeling': 'General contracting',
  'tree removal': 'Tree removal / trimming',
  'tree trimming': 'Tree removal / trimming',
  'tree service': 'Tree removal / trimming',
  trees: 'Tree removal / trimming',
  arborist: 'Tree removal / trimming',
  hvac: 'HVAC / AC',
  'hvac/ac': 'HVAC / AC',
  ac: 'HVAC / AC',
  'air conditioning': 'HVAC / AC',
  plumbing: 'Plumbing',
  electrical: 'Electrical',
  electrician: 'Electrical',
  roofing: 'Roofing',
  roof: 'Roofing',
  landscaping: 'Landscaping',
  landscape: 'Landscaping',
  handyman: 'General handyman',
  'general handyman': 'General handyman',
  painting: 'Exterior painting',
  'exterior paint': 'Exterior painting',
  'interior paint': 'Interior painting',
}

function canonicalizeCategories(raw, serviceNames, max = 15) {
  const byKey = new Map()
  for (const name of serviceNames) {
    const key = normalizeCategoryKey(name)
    if (key && !byKey.has(key)) byKey.set(key, name)
  }
  const list = Array.isArray(raw) ? raw : (() => {
    try { const p = JSON.parse(raw || '[]'); return Array.isArray(p) ? p : [] } catch { return [] }
  })()
  const seen = new Set()
  const out = []
  for (const item of list) {
    const key = normalizeCategoryKey(item)
    if (!key) continue
    const alias = ALIASES[key]
    const canonical =
      (alias ? byKey.get(normalizeCategoryKey(alias)) : undefined)
      || byKey.get(key)
      || stripCategoryDecor(item)
      || String(item).trim()
    const ck = normalizeCategoryKey(canonical)
    if (!ck || ck === 'other' || seen.has(ck)) continue
    seen.add(ck)
    out.push(canonical)
    if (out.length >= max) break
  }
  return out
}

function d1(sql) {
  // PowerShell/cmd need the full SQL as one --command="..." argument.
  const cmdline = `npx wrangler d1 execute propertypros-db --remote --json --command=${JSON.stringify(sql)}`
  const res = spawnSync(cmdline, { cwd: root, encoding: 'utf8', shell: true })
  if (res.status !== 0) {
    throw new Error(res.stderr || res.stdout || 'wrangler failed')
  }
  const text = String(res.stdout || '')
  const start = text.indexOf('[')
  if (start < 0) throw new Error(`No JSON in wrangler output:\n${text.slice(0, 400)}`)
  const parsed = JSON.parse(text.slice(start))
  if (Array.isArray(parsed)) return parsed?.[0]?.results ?? []
  return parsed?.results ?? []
}

function sqlString(s) {
  return `'${String(s).replace(/'/g, "''")}'`
}

const services = d1("SELECT name FROM services WHERE status = 'approved'")
const names = services.map((r) => String(r.name))
console.log('services', names.length)

const profiles = d1(
  "SELECT user_id, categories FROM pro_profiles WHERE categories IS NOT NULL AND TRIM(categories) NOT IN ('', '[]')",
)
const prefs = d1(
  "SELECT pro_id, categories FROM lead_preferences WHERE categories IS NOT NULL AND TRIM(categories) NOT IN ('', '[]')",
)
console.log('scanned', { profiles: profiles.length, prefs: prefs.length })

let profilesFixed = 0
let prefsFixed = 0

for (const row of profiles) {
  let previous
  try { previous = JSON.parse(row.categories) } catch { previous = [] }
  if (!Array.isArray(previous)) previous = []
  const healed = canonicalizeCategories(previous, names, 15)
  if (JSON.stringify(previous) === JSON.stringify(healed)) continue
  d1(
    `UPDATE pro_profiles SET categories = ${sqlString(JSON.stringify(healed))}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id = ${sqlString(row.user_id)}`,
  )
  profilesFixed++
  console.log('profile', row.user_id, previous, '->', healed)
}

for (const row of prefs) {
  let previous
  try { previous = JSON.parse(row.categories) } catch { previous = [] }
  if (!Array.isArray(previous)) previous = []
  const healed = canonicalizeCategories(previous, names, 15)
  if (JSON.stringify(previous) === JSON.stringify(healed)) continue
  d1(
    `UPDATE lead_preferences SET categories = ${sqlString(JSON.stringify(healed))}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE pro_id = ${sqlString(row.pro_id)}`,
  )
  prefsFixed++
  console.log('prefs', row.pro_id, previous, '->', healed)
}

console.log(JSON.stringify({ ok: true, profilesFixed, prefsFixed, scannedProfiles: profiles.length, scannedPrefs: prefs.length }, null, 2))
