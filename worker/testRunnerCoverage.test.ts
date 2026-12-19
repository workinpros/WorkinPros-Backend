import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// #258: the test:security script used to name test paths by hand —
// worker/services/junkDetect.test.ts, frontend legacyAliases and
// quoteDates were on disk but never ran, so green hid stale tests.
// The runner is glob-based now; this meta-test fails loudly if a
// test file ever lands somewhere the runner's patterns don't reach.

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function patternsFromScript(): string[] {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const script: string = pkg.scripts?.['test:security'] ?? '';
  return [...script.matchAll(/"([^"]+\.test\.ts)"/g)].map((m) => m[1]);
}

const norm = (p: string) => p.replaceAll('\\', '/');

test('the test runner patterns are globs, not a hand-kept file list', () => {
  const patterns = patternsFromScript();
  assert.ok(patterns.length > 0, 'test:security names no test patterns');
  for (const p of patterns) {
    assert.ok(p.includes('*'), `pattern is a literal file and will silently miss new test files: ${p}`);
  }
});

test('every test file on disk is matched by the runner patterns', () => {
  const onDisk = [
    ...globSync('worker/**/*.test.ts', { cwd: root }),
    ...globSync('frontend/src/lib/*.test.ts', { cwd: root }),
  ].map(norm).sort();
  const covered = new Set(
    patternsFromScript().flatMap((p) => globSync(p, { cwd: root }).map(norm)),
  );
  const missing = onDisk.filter((f) => !covered.has(f));
  assert.deepEqual(missing, [], `test files the runner never executes: ${missing.join(', ')}`);
  assert.ok(
    covered.has('worker/services/junkDetect.test.ts'),
    'the Junk It detect tests are covered by the runner',
  );
});
