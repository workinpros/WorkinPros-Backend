// Audit #93/#94/#202: chunked directory scanning. The listing rule
// stays in JS (one exact rule per directory); these tests pin the scan
// bookkeeping the routes now rely on: pages fill past dropped rows,
// next_offset resumes exactly at the first row that did not fit, and
// the center pool scans past the old 2,000 cut up to the 20,000 cap.

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DIRECTORY_CENTER_SCAN_CAP,
  scanDirectoryPage,
  scanDirectoryPool,
} from './services/directoryScan'

function poolFetcher(pool: number[]) {
  const calls: { offset: number; limit: number }[] = []
  const fetch = async (offset: number, limit: number) => {
    calls.push({ offset, limit })
    return pool.slice(offset, offset + limit)
  }
  return { fetch, calls }
}

const evensOnly = (n: number) => (n % 2 === 0 ? n : null)

test('#93: a page fills past dropped rows instead of coming back short', async () => {
  // Raw pool: odd rows are dropped by the rule. Page of 3 listed rows
  // must reach raw row 4 (0,2,4), not stop at the first 3 raw rows.
  const { fetch } = poolFetcher([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  const page = await scanDirectoryPage(fetch, evensOnly, 0, 3, 4)
  assert.deepEqual(page.rows, [0, 2, 4])
  // The next selected row is raw 6 — the next page starts exactly there.
  assert.equal(page.nextOffset, 6)
})

test('#93: resuming at next_offset loses nothing and repeats nothing', async () => {
  const pool = Array.from({ length: 25 }, (_, i) => i)
  const { fetch } = poolFetcher(pool)
  const seen: number[] = []
  let offset: number | null = 0
  while (offset !== null) {
    const page: { rows: number[]; nextOffset: number | null } =
      await scanDirectoryPage(fetch, evensOnly, offset, 4, 6)
    seen.push(...page.rows)
    offset = page.nextOffset
  }
  assert.deepEqual(seen, pool.filter((n) => n % 2 === 0))
})

test('#93: a pool with no selected rows ends with next_offset null', async () => {
  const { fetch } = poolFetcher([1, 3, 5, 7])
  const page = await scanDirectoryPage(fetch, evensOnly, 0, 5, 2)
  assert.deepEqual(page.rows, [])
  assert.equal(page.nextOffset, null)
})

test('#93: an exact-fit last page has no next page', async () => {
  const { fetch } = poolFetcher([0, 2, 4])
  const page = await scanDirectoryPage(fetch, evensOnly, 0, 3, 2)
  assert.deepEqual(page.rows, [0, 2, 4])
  assert.equal(page.nextOffset, null)
})

test('#94: the center pool scans past the old 2,000 cut', async () => {
  const pool = Array.from({ length: 2600 }, (_, i) => i)
  const { fetch, calls } = poolFetcher(pool)
  const rows = await scanDirectoryPool(fetch, evensOnly, DIRECTORY_CENTER_SCAN_CAP, 500)
  assert.equal(rows.length, 1300)
  assert.equal(rows[rows.length - 1], 2598)
  assert.ok(calls.length >= 6, `expected chunked scanning, got ${calls.length} fetches`)
})

test('#94: the center pool stops at the raw scan cap', async () => {
  const pool = Array.from({ length: 30_000 }, (_, i) => i)
  const { fetch, calls } = poolFetcher(pool)
  const rows = await scanDirectoryPool(fetch, (n) => n, DIRECTORY_CENTER_SCAN_CAP, 500)
  assert.equal(rows.length, DIRECTORY_CENTER_SCAN_CAP)
  const scanned = calls.reduce((sum, c) => sum + Math.min(c.limit, Math.max(0, pool.length - c.offset)), 0)
  assert.ok(scanned <= DIRECTORY_CENTER_SCAN_CAP, `scanned ${scanned} past the cap`)
})

test('#202: realtor-style shaping (select returns a new row or null) pages exactly', async () => {
  const raw = Array.from({ length: 12 }, (_, i) => ({ id: i, ok: i % 3 !== 0 }))
  const fetch = async (offset: number, limit: number) => raw.slice(offset, offset + limit)
  const select = (r: { id: number; ok: boolean }) => (r.ok ? { id: r.id } : null)
  const page1 = await scanDirectoryPage(fetch, select, 0, 5, 4)
  assert.deepEqual(page1.rows.map((r) => r.id), [1, 2, 4, 5, 7])
  assert.equal(page1.nextOffset, 8)
  const page2 = await scanDirectoryPage(fetch, select, page1.nextOffset ?? 0, 5, 4)
  assert.deepEqual(page2.rows.map((r) => r.id), [8, 10, 11])
  assert.equal(page2.nextOffset, null)
})
