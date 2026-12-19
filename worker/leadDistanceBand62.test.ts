import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bandLeadDistance } from './services/geocode'
import { shapeLeadForPro } from './services/leadPrivacy'

// #62: lead distances before engagement are a range band, not the exact
// tenth-of-a-mile number — the Pro controls the center the distance is
// measured from, so precision would pinpoint a hidden home.

test('#62 band ceilings round up to the next band', () => {
  assert.deepEqual(bandLeadDistance(0), { distance_mi: 1, distance_band: 'within 1 mi' })
  assert.deepEqual(bandLeadDistance(0.4), { distance_mi: 1, distance_band: 'within 1 mi' })
  assert.deepEqual(bandLeadDistance(1), { distance_mi: 1, distance_band: 'within 1 mi' })
  assert.deepEqual(bandLeadDistance(1.01), { distance_mi: 2, distance_band: 'within 2 mi' })
  assert.deepEqual(bandLeadDistance(3.45), { distance_mi: 5, distance_band: 'within 5 mi' })
  assert.deepEqual(bandLeadDistance(5), { distance_mi: 5, distance_band: 'within 5 mi' })
  assert.deepEqual(bandLeadDistance(5.01), { distance_mi: 10, distance_band: 'within 10 mi' })
  assert.deepEqual(bandLeadDistance(25.04), { distance_mi: 30, distance_band: 'within 30 mi' })
  assert.deepEqual(bandLeadDistance(100), { distance_mi: 100, distance_band: 'within 100 mi' })
  assert.deepEqual(bandLeadDistance(101), { distance_mi: 125, distance_band: 'within 125 mi' })
})

test('#62 banding is monotonic (feed sort order survives)', () => {
  let prev = 0
  for (let d = 0; d <= 60; d += 0.37) {
    const banded = bandLeadDistance(d).distance_mi
    assert.ok(banded >= prev, `band(${d})=${banded} < ${prev}`)
    prev = banded
  }
})

test('#62 lead payload bands the distance before engagement, exact after a live quote', () => {
  const project: any = {
    id: 'p1',
    address: '12 Main St, Providence, RI 02903',
    lat: 41.8,
    lng: -71.4,
    distance_mi: 3.45,
  }
  const before = shapeLeadForPro(project, { revealExactLocation: false })
  assert.equal(before.distance_mi, 5)
  assert.equal((before as any).distance_band, 'within 5 mi')
  assert.equal(before.lat, null)

  const after = shapeLeadForPro(project, { revealExactLocation: true })
  assert.equal(after.distance_mi, 3.45)
  assert.equal((after as any).distance_band, undefined)
})

test('#62 lead payload without a distance stays distancless', () => {
  const project: any = { id: 'p2', address: null, lat: null, lng: null, distance_mi: null }
  const shaped = shapeLeadForPro(project, { revealExactLocation: false })
  assert.equal(shaped.distance_mi, null)
  assert.equal((shaped as any).distance_band, undefined)
})
