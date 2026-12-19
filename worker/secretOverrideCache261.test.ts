import test from 'node:test'
import assert from 'node:assert/strict'
import {
  encryptSecret,
  mergeSecretOverrides,
  SECRET_OVERRIDE_CACHE_TTL_MS,
} from './services/secrets'

class FakeStatement {
  constructor(private readonly db: FakeDb, private readonly sql: string) {}
  bind(..._args: unknown[]) { return this }
  async all() {
    this.db.prepareCalls += 1
    if (this.db.failReads) throw new Error('read failed')
    return { results: this.db.rows }
  }
}

class FakeDb {
  prepareCalls = 0
  failReads = false
  rows: Array<{ key: string; value: string }> = []
  prepare(_sql: string) { return new FakeStatement(this, _sql) }
}

function envFor(db: FakeDb): any {
  return {
    DB: db,
    WORKER_ENV: 'local',
    SESSION_HMAC_KEY: '',
    GOOGLE_MAPS_KEY: 'deployed-value',
  }
}

test('#261: repeated requests reuse decrypted admin overrides inside the TTL', async () => {
  const db = new FakeDb()
  const env = envFor(db)
  db.rows = [{
    key: 'apikey:GOOGLE_MAPS_KEY',
    value: await encryptSecret(env, 'AIzaOverrideValue'),
  }]

  const first: any = await mergeSecretOverrides(env)
  const second: any = await mergeSecretOverrides(env)

  assert.equal(first.GOOGLE_MAPS_KEY, 'AIzaOverrideValue')
  assert.equal(second.GOOGLE_MAPS_KEY, 'AIzaOverrideValue')
  assert.equal(db.prepareCalls, 1)
})

test('#261: the admin override cache expires at the approved TTL', async () => {
  const db = new FakeDb()
  const env = envFor(db)
  db.rows = [{
    key: 'apikey:GOOGLE_MAPS_KEY',
    value: await encryptSecret(env, 'AIzaFirstValue'),
  }]
  await mergeSecretOverrides(env)
  db.rows = [{
    key: 'apikey:GOOGLE_MAPS_KEY',
    value: await encryptSecret(env, 'AIzaRotatedValue'),
  }]

  const realNow = Date.now
  try {
    Date.now = () => realNow() + SECRET_OVERRIDE_CACHE_TTL_MS + 1
    const rotated: any = await mergeSecretOverrides(env)
    assert.equal(rotated.GOOGLE_MAPS_KEY, 'AIzaRotatedValue')
    assert.equal(db.prepareCalls, 2)
  } finally {
    Date.now = realNow
  }
})

test('#261: a failed override read fails open and is not cached', async () => {
  const db = new FakeDb()
  const env = envFor(db)
  db.failReads = true
  const fallenBack: any = await mergeSecretOverrides(env)
  assert.equal(fallenBack.GOOGLE_MAPS_KEY, 'deployed-value')

  db.failReads = false
  db.rows = [{
    key: 'apikey:GOOGLE_MAPS_KEY',
    value: await encryptSecret(env, 'AIzaRecoveredValue'),
  }]
  const recovered: any = await mergeSecretOverrides(env)
  assert.equal(recovered.GOOGLE_MAPS_KEY, 'AIzaRecoveredValue')
  assert.equal(db.prepareCalls, 2)
})
