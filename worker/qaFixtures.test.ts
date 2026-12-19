import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isQaFixtureListing, isTestAccountEmail } from './services/qaFixtures';

// #102: fixture accounts are caught by their test email domain, never
// by ordinary words in a business name. (The Nov 12 spotted listings —
// "Verify Realtor", "QA Bob" — were QA accounts on test emails.)
test('catches fixture accounts by test email domain', () => {
  assert.equal(isQaFixtureListing('Verify Realtor', 'Local realtor', 'qa@workinpros.demo'), true);
  assert.equal(isQaFixtureListing('Verify KW', '', 'verify@example.invalid'), true);
  assert.equal(isQaFixtureListing('Mty Referal test', '', 'mty@example.invalid'), true);
  assert.equal(isQaFixtureListing('Smoke Plumbing', '', 'smoke-1@example.invalid'), true);
  assert.equal(isQaFixtureListing('QA Bob', '', 'bob@test.example'), true);
  assert.equal(isQaFixtureListing('Bob The Builder', 'Roofing', 'smoke-x@mail.localhost'), true);
});

test('catches keyboard-mash fixture names even without an email', () => {
  assert.equal(isQaFixtureListing('gjhgjh', ''), true);
  assert.equal(isQaFixtureListing('Pay Plumbing', ''), true);
  assert.equal(isQaFixtureListing('Real Name', 'vadvvbadihj'), true);
});

// Real businesses whose names contain test / qa / verify stay listed.
test('keeps real listings whose names contain test, qa or verify', () => {
  assert.equal(isQaFixtureListing('Verify Home Services', '', 'owner@verifyhomeservices.com'), false);
  assert.equal(isQaFixtureListing('Verify Realtor', 'Local realtor', 'v.realtor@gmail.com'), false);
  assert.equal(isQaFixtureListing('QA Home Inspections', '', 'qa@qahomeinspections.com'), false);
  assert.equal(isQaFixtureListing('Testa Roofing', '', 'info@testaroofing.com'), false);
  assert.equal(isQaFixtureListing('Attest Home Services', '', 'hello@attesthomes.com'), false);
  assert.equal(isQaFixtureListing('Latest Plumbing Co', '', 'latestplumbing@gmail.com'), false);
  assert.equal(isQaFixtureListing('Bob The Builder', 'Roofing', 'bob@gmail.com'), false);
  assert.equal(isQaFixtureListing('Victor Vazquez', 'Local realtor', 'victor@gmail.com'), false);
  assert.equal(isQaFixtureListing('Demo King Demolition', '', 'demoking@gmail.com'), false);
  assert.equal(isQaFixtureListing('', ''), false);
});

test('isTestAccountEmail', () => {
  assert.equal(isTestAccountEmail('a@example.invalid'), true);
  assert.equal(isTestAccountEmail('a@workinpros.demo'), true);
  assert.equal(isTestAccountEmail('a@foo.invalid'), true);
  assert.equal(isTestAccountEmail('a@foo.test'), true);
  assert.equal(isTestAccountEmail('a@example.com'), false);
  assert.equal(isTestAccountEmail('a@gmail.com'), false);
  assert.equal(isTestAccountEmail('a@workinpros.com'), false);
  assert.equal(isTestAccountEmail(''), false);
  assert.equal(isTestAccountEmail(null), false);
  assert.equal(isTestAccountEmail('not-an-email'), false);
});
