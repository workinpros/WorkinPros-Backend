// #228: the free-trial tool is removed — site settings carry no
// trial fields, plan pricing carries no trial fields, and the
// remaining settings (support contact, signups pause, maintenance)
// round-trip as before. Synthetic rows, full migrations.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { getSiteSettings, updateSiteSettings, assertSignupsOpen } from './services/siteSettings'
import { getPlanPricing } from './services/stripe'

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const bound = (args: SQLInputValue[]) => ({
        sql, args,
        async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...args).changes ?? 0) } } },
        async first<T>() { return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null },
        async all() { return { results: sqlite.prepare(sql).all(...args) } },
      })
      return { ...bound([]), bind: (...args: SQLInputValue[]) => bound(args) }
    },
    async batch(stmts: { sql: string; args: SQLInputValue[] }[]) {
      sqlite.exec('BEGIN')
      try {
        const out = stmts.map((s) => ({ meta: { changes: Number(sqlite.prepare(s.sql).run(...s.args).changes ?? 0) } }))
        sqlite.exec('COMMIT')
        return out
      } catch (e) { sqlite.exec('ROLLBACK'); throw e }
    },
  }
}

const sqlite = new DatabaseSync(':memory:')
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'db/migrations')
for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
  sqlite.exec(readFileSync(path.join(dir, f), 'utf8'))
}
const db = d1(sqlite) as any

test('#228 site settings: no trial fields anywhere, the rest round-trips', async () => {
  const s0 = await getSiteSettings(db)
  assert.equal(s0.support_email, 'support@workinpros.com')
  assert.equal(s0.signups_enabled, true)
  assert.equal('trial_days_pro_monthly' in s0, false)
  assert.equal('trial_until_pro_monthly' in s0, false)
  assert.equal('trial_days_realtor_monthly' in s0, false)
  assert.equal('trial_until_realtor_monthly' in s0, false)

  const s1 = await updateSiteSettings(db, { support_email: 'help@workinpros.com', signups_enabled: false })
  assert.equal(s1.support_email, 'help@workinpros.com')
  assert.equal(s1.signups_enabled, false)
  assert.match((await assertSignupsOpen(db)) || '', /paused/)
})

test('#228 plan pricing: no trial fields on any plan', async () => {
  const pricing = await getPlanPricing(db)
  for (const [key, plan] of Object.entries(pricing)) {
    assert.equal('trial_days' in plan, false, key)
    assert.equal('trial_until' in plan, false, key)
    assert.equal('trial_mode' in plan, false, key)
    assert.ok(plan.price_cents > 0, key)
  }
})
