// Chunked directory scanning (audit #93, #94, #202).
//
// Both public directory routes used to fetch ONE pool — a page (or the
// first 2,000 rows) ordered by rating/experience — and only then apply
// the JS listing rule (isListedDirectoryProRow for Pros; the QA-fixture
// filter + valid-areas shaping for Realtors). Rows the rule dropped had
// already consumed their slot, so pages came back short or empty while
// more listed people existed (#93, #202), and a center (distance) search
// never even considered anyone past the 2,000 cut (#94).
//
// The fix keeps the JS rule as the single exact rule — no SQL copy of it
// to drift — and scans the raw pool in chunks until the page is genuinely
// full or the pool runs out. Plain pages get exact bookkeeping:
// next_offset is the raw offset of the first selected row that did not
// fit, so resuming there loses nothing and repeats nothing. Center
// searches accumulate the whole considered pool (rating/experience
// order, capped at DIRECTORY_CENTER_SCAN_CAP raw rows) and let the
// caller's distance sort cut the page, exactly as before but over a
// pool 10x wider than the old 2,000 cut.

export const DIRECTORY_CHUNK = 500
export const DIRECTORY_CENTER_SCAN_CAP = 20_000

export interface DirectoryPage<T> {
  rows: T[]
  nextOffset: number | null
}

/**
 * Accumulate one page of selected rows from a raw pool.
 * `fetchChunk(offset, limit)` returns raw rows in pool order;
 * `select(row)` returns the output row or null when the listing rule
 * drops it. Scanning stops the moment a (pageLimit + 1)-th row is
 * selected: that row's raw offset becomes nextOffset.
 */
export async function scanDirectoryPage<Raw, T>(
  fetchChunk: (offset: number, limit: number) => Promise<Raw[]>,
  select: (row: Raw) => T | null,
  startOffset: number,
  pageLimit: number,
  chunkSize: number = DIRECTORY_CHUNK,
): Promise<DirectoryPage<T>> {
  const rows: T[] = []
  let scanned = 0 // raw rows examined, relative to startOffset
  for (;;) {
    const chunk = await fetchChunk(startOffset + scanned, chunkSize)
    if (!chunk.length) return { rows, nextOffset: null }
    for (const raw of chunk) {
      const at = scanned
      scanned++
      const picked = select(raw)
      if (picked === null) continue
      if (rows.length < pageLimit) {
        rows.push(picked)
        continue
      }
      return { rows, nextOffset: startOffset + at }
    }
    if (chunk.length < chunkSize) return { rows, nextOffset: null }
  }
}

/**
 * Accumulate every selected row in the pool, up to `cap` raw rows
 * scanned (center searches). Rows come back in pool order; the caller
 * distance-sorts and cuts the page.
 */
export async function scanDirectoryPool<Raw, T>(
  fetchChunk: (offset: number, limit: number) => Promise<Raw[]>,
  select: (row: Raw) => T | null,
  cap: number = DIRECTORY_CENTER_SCAN_CAP,
  chunkSize: number = DIRECTORY_CHUNK,
): Promise<T[]> {
  const rows: T[] = []
  let scanned = 0
  while (scanned < cap) {
    const want = Math.min(chunkSize, cap - scanned)
    const chunk = await fetchChunk(scanned, want)
    if (!chunk.length) break
    scanned += chunk.length
    for (const raw of chunk) {
      const picked = select(raw)
      if (picked !== null) rows.push(picked)
    }
    if (chunk.length < want) break
  }
  return rows
}
