import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  directoryCacheKey,
  directoryCacheGet,
  directoryCacheSet,
  directoryCacheClear,
} from './directoryCache';

test('cache key ignores parameter order but not values or door', () => {
  const a = directoryCacheKey('pros', 'https://x.test/api/directory/pros?limit=10&offset=0');
  const b = directoryCacheKey('pros', 'https://x.test/api/directory/pros?offset=0&limit=10');
  assert.equal(a, b);
  const c = directoryCacheKey('pros', 'https://x.test/api/directory/pros?limit=10&offset=10');
  assert.notEqual(a, c);
  const d = directoryCacheKey('realtors', 'https://x.test/api/directory/pros?limit=10&offset=0');
  assert.notEqual(a, d);
});

test('get returns the stored payload until the TTL passes', () => {
  directoryCacheClear();
  const db = {};
  const payload = { pros: [{ id: 'p1' }], total: 1, next_offset: null };
  directoryCacheSet(db, 'k1', payload, 1_000_000);
  assert.deepEqual(directoryCacheGet(db, 'k1', 1_000_000 + 59_999), payload);
  assert.equal(directoryCacheGet(db, 'k1', 1_000_000 + 60_000), null);
  assert.equal(directoryCacheGet(db, 'never-set', 1_000_000), null);
});

test('entries are scoped per DB binding: another DB never sees them', () => {
  directoryCacheClear();
  const dbA = {};
  const dbB = {};
  directoryCacheSet(dbA, 'k1', { pros: ['a'] }, 2_000_000);
  assert.equal(directoryCacheGet(dbB, 'k1', 2_000_000), null);
  assert.deepEqual(directoryCacheGet(dbA, 'k1', 2_000_000), { pros: ['a'] });
});

test('cache evicts the oldest entry past the size cap', () => {
  directoryCacheClear();
  const db = {};
  for (let i = 0; i < 201; i++) directoryCacheSet(db, `k${i}`, { i }, 5_000_000);
  assert.equal(directoryCacheGet(db, 'k0', 5_000_000), null);
  assert.deepEqual(directoryCacheGet(db, 'k200', 5_000_000), { i: 200 });
});
