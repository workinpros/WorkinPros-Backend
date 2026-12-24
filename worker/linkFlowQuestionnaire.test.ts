// Link flow (Gabriel, Dec 24, 2026): project creations that arrive
// through a Benny lead-hunter link validate with a relaxed required
// set — the service questions and "How soon" may be skipped, but
// "What's your estimated budget?" (budget_band) stays required.
// Every other creation (app, regular site users) validates exactly
// as before. The route passes { linkFlow: true } only when the create
// body carries link_flow, which the app never sends.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { validateQuestionnaireAnswers } from './services/questionnaire'

const PLUMBING = 'Plumbing'
// Current Plumbing template: issue + where (service questions),
// urgency, budget_band; notes optional.
const FULL = { issue: 'Leak', where: 'Bathroom', urgency: 'Within a week', budget_band: '$250–$500' }
const BUDGET_ONLY = { budget_band: '$250–$500' }

test('link flow: skipped service questions and urgency still pass when budget is answered', () => {
  assert.equal(validateQuestionnaireAnswers(PLUMBING, BUDGET_ONLY, { linkFlow: true }), null)
})

test('link flow: budget stays required — missing budget is rejected and names the budget question', () => {
  const err = validateQuestionnaireAnswers(PLUMBING, { issue: 'Leak', where: 'Bathroom', urgency: 'ASAP / emergency' }, { linkFlow: true })
  assert.equal(err, "Please answer: What's your estimated budget?")
})

test('link flow: an empty-string budget counts as missing', () => {
  const err = validateQuestionnaireAnswers(PLUMBING, { budget_band: '' }, { linkFlow: true })
  assert.equal(err, "Please answer: What's your estimated budget?")
})

test('link flow: a fully answered questionnaire passes, same as today', () => {
  assert.equal(validateQuestionnaireAnswers(PLUMBING, FULL, { linkFlow: true }), null)
})

test('normal flow is unchanged: budget alone does NOT pass without the marker', () => {
  const err = validateQuestionnaireAnswers(PLUMBING, BUDGET_ONLY)
  assert.equal(err, 'Please answer: What is the main plumbing issue?')
})

test('normal flow is unchanged: explicit linkFlow false behaves exactly like no marker', () => {
  const err = validateQuestionnaireAnswers(PLUMBING, BUDGET_ONLY, { linkFlow: false })
  assert.equal(err, 'Please answer: What is the main plumbing issue?')
  assert.equal(validateQuestionnaireAnswers(PLUMBING, FULL), null)
  assert.equal(validateQuestionnaireAnswers(PLUMBING, FULL, { linkFlow: false }), null)
})

test('normal flow is unchanged: missing budget still names the first missing current question', () => {
  const err = validateQuestionnaireAnswers(PLUMBING, { issue: 'Leak' })
  assert.equal(err, 'Please answer: Where is the problem?')
})

test('the projects route wires the link_flow body flag into validation (app never sends it)', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(join(here, 'routes', 'projects.ts'), 'utf8')
  assert.match(src, /validateQuestionnaireAnswers\(category, questionnaire, \{ linkFlow: b\.link_flow === true \}\)/)
})
