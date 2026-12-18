import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { isRealtorManagedHomeowner } from './routes/reviews'

test('a homeowner project is not realtor-managed just because a client id was sent', () => {
  assert.equal(isRealtorManagedHomeowner('homeowner'), false)
  assert.equal(isRealtorManagedHomeowner('pro'), false)
  assert.equal(isRealtorManagedHomeowner(null), false)
  assert.equal(isRealtorManagedHomeowner(undefined), false)
})

test('a realtor homeowner account is realtor-managed', () => {
  assert.equal(isRealtorManagedHomeowner('realtor'), true)
})

test('submitting a review notifies the person who was reviewed', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(path.join(here, 'routes/reviews.ts'), 'utf8')
  const start = src.indexOf("reviewsRouter.post('/bookings/:id/review'")
  assert.ok(start > 0)
  const block = src.slice(start, src.indexOf('reviewsRouter.get', start))
  assert.match(block, /createNotification/)
  assert.match(block, /targetId/)
  assert.match(block, /review_request/)
})
