import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDetectedItems } from './junkDetect';

test('parses a comma list of detected items', () => {
  assert.deepEqual(parseDetectedItems('Couch, mattress, boxes'), ['Couch', 'mattress', 'boxes']);
  assert.deepEqual(parseDetectedItems('  Hot tub. '), ['Hot tub']);
});

test('not sure and junk input yield no items', () => {
  assert.deepEqual(parseDetectedItems('Not sure'), []);
  assert.deepEqual(parseDetectedItems(''), []);
  assert.deepEqual(parseDetectedItems(null), []);
  assert.deepEqual(parseDetectedItems(undefined), []);
});

test('caps the list at eight items', () => {
  const many = Array.from({ length: 12 }, (_, i) => 'Item' + i).join(', ');
  assert.equal(parseDetectedItems(many).length, 8);
});
