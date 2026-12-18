import assert from 'node:assert/strict';
import test from 'node:test';
import { pickSuggestedServices } from './services/searchSuggest';

const REG = ['Plumbing', 'Roofing', 'House Cleaning', 'Drain Cleaning'];

test('AI suggestions keep only registry names, canonical spelling, max 3', () => {
  assert.deepEqual(pickSuggestedServices('["plumbing", "Drain Cleaning"]', REG), ['Plumbing', 'Drain Cleaning']);
  assert.deepEqual(pickSuggestedServices('["Wizardry", "Roofing"]', REG), ['Roofing']);
  assert.deepEqual(pickSuggestedServices('[]', REG), []);
  assert.deepEqual(
    pickSuggestedServices('Plumbing, Roofing, House Cleaning, Drain Cleaning', REG),
    ['Plumbing', 'Roofing', 'House Cleaning'],
  );
  assert.deepEqual(pickSuggestedServices('', REG), []);
  assert.deepEqual(pickSuggestedServices('["Plumbing", "Plumbing"]', REG), ['Plumbing']);
  assert.deepEqual(pickSuggestedServices('The best fits are ["Roofing"] for this.', REG), ['Roofing']);
});
