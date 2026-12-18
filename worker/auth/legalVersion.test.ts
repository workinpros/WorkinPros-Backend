import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { acceptedLegalVersion } from './legalVersion'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(path.join(here, p), 'utf8')

test('p366: both known legal versions accepted exactly as submitted, others rejected', () => {
  assert.equal(acceptedLegalVersion('2026-08-11'), '2026-08-11')
  assert.equal(acceptedLegalVersion('2026-12-14'), '2026-12-14')
  for (const bad of ['', '2026-12-15', '2026-08-11 ', ' 2026-12-14', null, undefined, 20261214, true, {}]) {
    assert.equal(acceptedLegalVersion(bad), null, JSON.stringify(bad))
  }
})

test('p366: every signup path validates and records the submitted version', () => {
  const auth = read('../routes/auth.ts')
  const apple = read('./appleAccount.ts')
  // No single exact-match constant left in the routes.
  assert.doesNotMatch(auth, /const LEGAL_VERSION =/)
  assert.doesNotMatch(auth, /expectedLegal/)
  assert.doesNotMatch(apple, /expectedLegal/)
  // Email register, held-signup completion, Google native, Google web
  // start + callback cookie, Apple web start.
  assert.equal(auth.match(/acceptedLegalVersion\(/g)?.length, 6)
  assert.match(apple, /acceptedLegalVersion\(legalVersion\)/)
  // The version recorded is the validated submitted one, never a constant.
  assert.equal(auth.match(/bind\(acceptedAt, legalVersion, acceptedAt, legalVersion/g)?.length, 4)
  assert.match(apple, /bind\(acceptedAt, acceptedLegal, acceptedAt, acceptedLegal/)
  // Held paid signups carry it through pending_signups (migration 0102);
  // a pre-p366 NULL row could only have validated under the old version.
  assert.match(auth, /apple_link_token, attested_authorized, legal_version\)/)
  assert.match(auth, /pending\.legal_version == null/)
  assert.match(read('../db/migrations/0102_pending_signup_legal_version.sql'),
    /ALTER TABLE pending_signups ADD COLUMN legal_version TEXT;/)
})
