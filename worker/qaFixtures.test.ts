import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isQaFixtureListing } from './services/qaFixtures';

// The test listings Gabriel spotted on the live directories (Nov 12).
test('catches the spotted QA listings', () => {
  assert.equal(isQaFixtureListing('Verify Realtor', 'Local realtor'), true);
  assert.equal(isQaFixtureListing('Verify KW', ''), true);
  assert.equal(isQaFixtureListing('Mty Referal test', ''), true);
  assert.equal(isQaFixtureListing('Smoke Plumbing', ''), true);
  assert.equal(isQaFixtureListing('QA Bob', ''), true);
});

// Real names and trades must survive - word boundaries do the work.
test('keeps real listings', () => {
  assert.equal(isQaFixtureListing('Bob The Builder', 'Roofing'), false);
  assert.equal(isQaFixtureListing('Victor Vazquez', 'Local realtor'), false);
  assert.equal(isQaFixtureListing('Testa Roofing', ''), false);
  assert.equal(isQaFixtureListing('Attest Home Services', ''), false);
  assert.equal(isQaFixtureListing('Latest Plumbing Co', ''), false);
  assert.equal(isQaFixtureListing('Demo King Demolition', ''), false);
  assert.equal(isQaFixtureListing('', ''), false);
});
