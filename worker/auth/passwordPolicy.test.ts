import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { passwordPolicyError } from './passwordPolicy'

describe('passwordPolicyError', () => {
  it('rejects weakpass', () => {
    assert.ok(passwordPolicyError('weakpass'))
  })
  it('accepts a mixed password', () => {
    assert.equal(passwordPolicyError('GoodPass1!'), null)
  })
})
