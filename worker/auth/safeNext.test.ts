import assert from 'node:assert/strict'
import { test } from 'node:test'
import { safeRelativeNext } from './safeNext'

test('safeRelativeNext keeps same-origin paths', () => {
  assert.equal(safeRelativeNext('/billing?success=1'), '/billing?success=1')
  assert.equal(safeRelativeNext('/property-owner-dashboard'), '/property-owner-dashboard')
})

test('safeRelativeNext rejects open redirects', () => {
  assert.equal(safeRelativeNext('https://evil.example'), '')
  assert.equal(safeRelativeNext('//evil.example'), '')
  assert.equal(safeRelativeNext('/\\evil.example'), '')
  assert.equal(safeRelativeNext('/\\/evil.example'), '')
  assert.equal(safeRelativeNext(decodeURIComponent('/%5Cevil.example')), '')
  assert.equal(safeRelativeNext('/\nevil.example'), '')
})
