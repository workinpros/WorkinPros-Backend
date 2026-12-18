// p419: Real estate photography & videography -> Home photography &
// videography. Same registry row; stored names (picks are JSON name
// arrays, jobs are name strings - never service ids) are folded by
// migration 0107, and the old names stay aliases for older clients.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { categoryMatchKey, directoryCategoryNames, mergeCategoryLists, renamedServiceName, resolveMatchCategories } from './services/leadCategories'
import { resolveLeadQuery, scoreLeadForQuery } from './services/leadSearch'
import { questionnaireForService, validateQuestionnaireAnswers } from './services/questionnaire'
import { canonicalizeCategories } from './services/serviceCategories'

const OLD = 'Real estate photography & videography'
const PRIOR = 'Real estate photography'
const NEW = 'Home photography & videography'
const REGISTRY = [NEW, 'Estate cleanout', 'Property management', 'Home security', 'House cleaning', 'Plumbing', 'Roofing']

test('old picks canonicalize to the new name once, never twice', () => {
  assert.deepEqual(canonicalizeCategories([OLD], REGISTRY), [NEW])
  assert.deepEqual(canonicalizeCategories([PRIOR, NEW, 'Plumbing'], REGISTRY), [NEW, 'Plumbing'])
  assert.deepEqual(canonicalizeCategories([`📸 ${OLD}`], REGISTRY), [NEW])
  assert.deepEqual(canonicalizeCategories(['property video'], REGISTRY), [NEW])
  assert.deepEqual(mergeCategoryLists([OLD], [NEW, 'Roofing']), [NEW, 'Roofing'])
  assert.equal(renamedServiceName(OLD), NEW)
  assert.equal(renamedServiceName('Estate cleanout'), 'Estate cleanout')
})

test('matching and the directory answer to both names', () => {
  assert.deepEqual(
    resolveMatchCategories(null, { categories: JSON.stringify([OLD]) }),
    [categoryMatchKey(NEW)],
  )
  for (const asked of [OLD, NEW, PRIOR]) {
    const names = directoryCategoryNames(asked)
    assert.ok(names.includes('home photography & videography'), asked)
    assert.ok(names.includes('real estate photography & videography'), asked)
  }
  assert.deepEqual(directoryCategoryNames('Roofing'), ['roofing'])
})

test('Leads search: the old words find the new service and nothing else', () => {
  for (const q of [
    'real estate photography', 'real estate photography & videography jobs near me',
    'real estate videography', 'real estate video', 'property video',
    'property photography', 'listing photos', 'listing video',
    'home photography', 'home videography', 'drone shots',
    'photography', 'videography',
  ]) {
    const r = resolveLeadQuery(q, REGISTRY)
    assert.deepEqual(r.services.map((s) => s.name), [NEW], q)
    assert.deepEqual(r.keywords, [], q)
  }
  assert.deepEqual(resolveLeadQuery('estate cleanout', REGISTRY).services.map((s) => s.name), ['Estate cleanout'])
  // A job still carrying the old name scores as the new service.
  const r = resolveLeadQuery('home photography', REGISTRY)
  assert.equal(scoreLeadForQuery({ title: 'Listing shots', category: OLD, description: '' }, r), 100)
  assert.equal(scoreLeadForQuery({ title: 'Cleanout', category: 'Estate cleanout', description: '' }, r), 0)
})

test('the questions answer to both names and an old payload still posts', () => {
  assert.deepEqual(questionnaireForService(OLD), questionnaireForService(NEW))
  const answers = { work: 'Photos and video', size: '2–3 bed', urgency: 'Within a week', budget_band: 'Not sure yet' }
  assert.equal(validateQuestionnaireAnswers(OLD, answers), null)
  assert.equal(validateQuestionnaireAnswers(NEW, answers), null)
})

const here = dirname(fileURLToPath(import.meta.url))
const MIGRATION = readFileSync(join(here, 'db/migrations/0107_home_photography_videography.sql'), 'utf8')

function fixture() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE services (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, category_group TEXT, icon TEXT, sort INTEGER);
    CREATE TABLE pro_profiles (user_id TEXT PRIMARY KEY, categories TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE lead_preferences (pro_id TEXT PRIMARY KEY, categories TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE projects (id TEXT PRIMARY KEY, title TEXT, category TEXT NOT NULL DEFAULT '');
    CREATE TABLE quick_jobs (id TEXT PRIMARY KEY, category TEXT NOT NULL DEFAULT '');
    CREATE TABLE pending_signups (id TEXT PRIMARY KEY, profile_json TEXT);
    CREATE TABLE notifications (id TEXT PRIMARY KEY, payload TEXT NOT NULL DEFAULT '{}');
  `)
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...(args as any[]))
  run("INSERT INTO services VALUES ('svc-photo', ?, 'Outdoor & Property', '📸', 71)", OLD)
  run("INSERT INTO services VALUES ('svc-plumb', 'Plumbing', 'Interior', '🚿', 18)")
  run('INSERT INTO pro_profiles VALUES (?, ?)', 'pro1', JSON.stringify(['Plumbing', OLD, 'Roofing']))
  run('INSERT INTO pro_profiles VALUES (?, ?)', 'pro2', JSON.stringify([NEW, `📸 ${OLD}`, PRIOR]))
  run('INSERT INTO pro_profiles VALUES (?, ?)', 'pro3', JSON.stringify([OLD, 7]))
  run('INSERT INTO pro_profiles VALUES (?, ?)', 'pro4', 'not json')
  run('INSERT INTO lead_preferences VALUES (?, ?)', 'pro1', JSON.stringify([PRIOR]))
  run('INSERT INTO projects VALUES (?, ?, ?)', 'p1', 'Listing shots', OLD)
  run('INSERT INTO projects VALUES (?, ?, ?)', 'p2', 'Old shots', `📸 ${PRIOR}`)
  run('INSERT INTO projects VALUES (?, ?, ?)', 'p3', `${OLD} in a title only`, 'Plumbing')
  run('INSERT INTO quick_jobs VALUES (?, ?)', 'q1', OLD)
  run('INSERT INTO pending_signups VALUES (?, ?)', 's1', JSON.stringify({ business_name: 'Shots Co', categories: [OLD, 'Plumbing'] }))
  run('INSERT INTO pending_signups VALUES (?, ?)', 's2', null)
  run('INSERT INTO notifications VALUES (?, ?)', 'n1', JSON.stringify({ project_id: 'p1', category: OLD, area: '02908' }))
  return db
}

test('migration 0107 renames the same row and every stored name, twice safely', () => {
  const db = fixture()
  db.exec(MIGRATION)
  db.exec(MIGRATION) // idempotent: no old name left to match
  const one = (sql: string) => db.prepare(sql).get() as any
  assert.deepEqual(
    { ...one("SELECT id, name, category_group, icon, sort FROM services WHERE id = 'svc-photo'") },
    { id: 'svc-photo', name: NEW, category_group: 'Outdoor & Property', icon: '📸', sort: 71 },
  )
  assert.equal(one('SELECT COUNT(*) n FROM services').n, 2)
  const cats = (t: string, k: string, id: string) => JSON.parse(one(`SELECT categories FROM ${t} WHERE ${k} = '${id}'`).categories)
  assert.deepEqual(cats('pro_profiles', 'user_id', 'pro1'), ['Plumbing', NEW, 'Roofing'])
  assert.deepEqual(cats('pro_profiles', 'user_id', 'pro2'), [NEW])
  assert.deepEqual(cats('pro_profiles', 'user_id', 'pro3'), [OLD, 7]) // not plain strings: left alone
  assert.equal(one("SELECT categories FROM pro_profiles WHERE user_id = 'pro4'").categories, 'not json')
  assert.deepEqual(cats('lead_preferences', 'pro_id', 'pro1'), [NEW])
  assert.equal(one("SELECT category FROM projects WHERE id = 'p1'").category, NEW)
  assert.equal(one("SELECT category FROM projects WHERE id = 'p2'").category, NEW)
  assert.deepEqual(
    { ...one("SELECT title, category FROM projects WHERE id = 'p3'") },
    { title: `${OLD} in a title only`, category: 'Plumbing' },
  )
  assert.equal(one("SELECT category FROM quick_jobs WHERE id = 'q1'").category, NEW)
  assert.deepEqual(
    JSON.parse(one("SELECT profile_json FROM pending_signups WHERE id = 's1'").profile_json),
    { business_name: 'Shots Co', categories: [NEW, 'Plumbing'] },
  )
  assert.deepEqual(
    JSON.parse(one("SELECT payload FROM notifications WHERE id = 'n1'").payload),
    { project_id: 'p1', category: NEW, area: '02908' },
  )
})

test('migration 0107 stops loudly if a separate new-name service exists', () => {
  const db = fixture()
  db.prepare("INSERT INTO services VALUES ('svc-dupe', ?, 'Custom', '🧰', 999)").run(NEW)
  assert.throws(() => db.exec(MIGRATION), /UNIQUE/)
})
