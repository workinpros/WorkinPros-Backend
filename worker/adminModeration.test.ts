import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { D1Database } from '@cloudflare/workers-types'
import { resolveReport, reviewVerification, setUserStatus, setServiceStatus, banUserCascade, adminListProjects, adminListSubscriptions, adminListUsers, adminAccountUser, adminSelfGrantDenied, sameAdminPermissionSet, extendSubscriptionIfUnchanged, applySubscriptionTransitionIfUnchanged, adminDeleteReview, adminListMessages, adminCancelProject, adminCancelQuickJob, adjustCommissionAmountIfUnchanged, enableRepresentativeIfDisabled, disableRepresentativeIfActive, claimCommissionReversed, deactivateAdminAccount, adminSetUserRepresentative, setCharityStatus, updateAdminPermissionsIfUnchanged, adminUpdateReview, syncExtendedSubscriptionIfUnchanged, grantSubscriptionIfUnchanged, revertSubscriptionGrantIfUnchanged, sqlLikeContains, adminGlobalSearch } from './db/queries'

function fakeDb(opts: {
  changes?: number
  row?: Record<string, unknown> | null
}) {
  const sqls: string[] = []
  const db = {
    prepare(sql: string) {
      sqls.push(sql)
      const stmt = {
        bind() { return stmt },
        async run() { return { meta: { changes: opts.changes ?? 1 } } },
        async first() { return opts.row ?? null },
        async all() { return { results: [] } },
      }
      return stmt
    },
  } as unknown as D1Database
  return { db, sqls }
}

test('suspend only matches an active account', async () => {
  const { db, sqls } = fakeDb({ changes: 0 })
  const changed = await setUserStatus(db, 'user-1', 'suspended', ['active'])
  assert.equal(changed, false)
  assert.match(sqls[0], /status IN \(\?\)/)
  assert.doesNotMatch(sqls[0], /role != 'admin'/)
})

test('suspending a user can exclude admin accounts in the same update', async () => {
  const { db, sqls } = fakeDb({ changes: 0 })
  const changed = await setUserStatus(db, 'user-1', 'suspended', ['active'], true)
  assert.equal(changed, false)
  assert.match(sqls[0], /status IN \(\?\)/)
  assert.match(sqls[0], /role != 'admin'/)
})

test('admin activity user drops password material and keeps verification time', () => {
  const view = adminAccountUser({
    id: 'u1',
    role: 'pro',
    email: 'pro@example.com',
    password_hash: 'hash',
    password_salt: 'salt',
    full_name: 'Pro',
    phone: null,
    address: null,
    lat: null,
    lng: null,
    status: 'active',
    email_verified_at: '2026-01-01T00:00:00.000Z',
    auth_provider: 'password',
    apple_sub: 'apple-sub',
    avatar_key: null,
    twofa_enabled: 0,
    terms_accepted_at: null,
    terms_version: null,
    privacy_accepted_at: null,
    privacy_version: null,
    referred_by_representative_id: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    deleted_at: null,
  })
  assert.equal(view.email_verified_at, '2026-01-01T00:00:00.000Z')
  assert.equal('password_hash' in view, false)
  assert.equal('password_salt' in view, false)
  assert.equal('apple_sub' in view, false)
})

test('a non-owner cannot add permissions to their own staff record', () => {
  assert.equal(adminSelfGrantDenied('admin-1', 'admin-1', false, ['users'], ['users', 'reports']), true)
  assert.equal(adminSelfGrantDenied('admin-1', 'admin-1', false, ['users', 'reports'], ['users']), false)
  assert.equal(adminSelfGrantDenied('admin-1', 'admin-2', false, ['users'], ['users', 'reports']), false)
  assert.equal(adminSelfGrantDenied('owner', 'owner', true, [], ['users']), false)
})

test('subscription extend only writes when the read period end is still current', async () => {
  const { db, sqls } = fakeDb({ changes: 0 })
  const applied = await extendSubscriptionIfUnchanged(db, {
    user_id: 'user-1',
    plan: 'pro_monthly',
    current_period_end: '2026-10-01T00:00:00.000Z',
    expected_period_end: '2026-09-01T00:00:00.000Z',
    status: 'active',
  })
  assert.equal(applied, false)
  assert.match(sqls[0], /subscriptions\.current_period_end = \?/)
  assert.match(sqls[0], /current_period_end IS NULL/)
})

test('deleting a review that already disappeared does not recompute ratings', async () => {
  const { db, sqls } = fakeDb({
    changes: 0,
    row: { id: 'r1', direction: 'hw_to_pro', target_id: 'pro-1', rating: 5, is_published: 1 },
  })
  const removed = await adminDeleteReview(db, 'r1')
  assert.equal(removed, null)
  assert.equal(sqls.some((sql) => /pro_profiles/.test(sql)), false)
})

test('thread messages keep the newest rows, then show them in order', async () => {
  const { db, sqls } = fakeDb({})
  await adminListMessages(db, 'conv-1', 200)
  assert.match(sqls[0], /ORDER BY m\.created_at DESC/)
  assert.match(sqls[0], /LIMIT \?/)
  assert.match(sqls[0], /ORDER BY created_at ASC/)
})

test('denying a pending verification does not also revoke an approved badge', async () => {
  const { db, sqls } = fakeDb({
    changes: 0,
    row: { id: 'v1', status: 'pending', user_id: 'u1', tier: 1 },
  })
  const result = await reviewVerification(db, 'v1', 'denied', 'admin-1')
  assert.equal(result, null)
  assert.match(sqls[1], /AND status = 'pending'/)
  assert.doesNotMatch(sqls[1], /approved/)
})

test('revoking a badge only updates a verification that is still approved', async () => {
  const { db, sqls } = fakeDb({
    changes: 0,
    row: { id: 'v1', status: 'approved', user_id: 'u1', tier: 1 },
  })
  const result = await reviewVerification(db, 'v1', 'denied', 'admin-1', undefined, 'approved')
  assert.equal(result, null)
  assert.match(sqls[1], /AND status = 'approved'/)
})

test('verification approve does not write unless the row is still pending', async () => {
  const { db, sqls } = fakeDb({
    changes: 0,
    row: { id: 'v1', status: 'pending', user_id: 'u1', tier: 1 },
  })
  const result = await reviewVerification(db, 'v1', 'approved', 'admin-1')
  assert.equal(result, null)
  assert.match(sqls[1], /AND status = 'pending'/)
})

test('subscription status filter is applied in the query', async () => {
  const { db, sqls } = fakeDb({})
  await adminListSubscriptions(db, { status: 'past_due' })
  assert.match(sqls[0], /s\.status = \?/)
})

test('project search is applied in the query', async () => {
  const { db, sqls } = fakeDb({})
  await adminListProjects(db, { q: 'roof', status: 'open' })
  assert.match(sqls[0], /p\.status = \?/)
  assert.match(sqls[0], /LOWER\(p\.title\) LIKE \?/)
  assert.match(sqls[0], /ESCAPE '\\'/)
})

test('admin search treats percent and underscore as literal characters', async () => {
  assert.equal(sqlLikeContains('100%'), '%100\\%%')
  assert.equal(sqlLikeContains('_'), '%\\_%')
  assert.equal(sqlLikeContains('a\\b'), '%a\\\\b%')
  const binds: unknown[][] = []
  const sqls: string[] = []
  const db = {
    prepare(sql: string) {
      sqls.push(sql)
      const stmt = {
        bind(...args: unknown[]) {
          binds.push(args)
          return stmt
        },
        async all() { return { results: [] } },
      }
      return stmt
    },
  } as unknown as D1Database
  await adminGlobalSearch(db, '100%_')
  await adminListUsers(db, { q: '%%%' })
  await adminListProjects(db, { q: '%%%' })
  await adminListSubscriptions(db, { q: '%%%' })
  assert.ok(sqls.every((sql) => sql.includes("ESCAPE '\\'")))
  assert.deepEqual(binds[0], ['%100\\%\\_%', '%100\\%\\_%'])
  // Admin-cleanup (Dec 22, 2026): global search also binds the escaped
  // term for contact-form submissions (x4) and message bodies (x1).
  assert.deepEqual(binds[5], ['%100\\%\\_%', '%100\\%\\_%', '%100\\%\\_%', '%100\\%\\_%'])
  assert.deepEqual(binds[6], ['%100\\%\\_%'])
  assert.deepEqual(binds[7], ['%\\%\\%\\%%', '%\\%\\%\\%%'])
  assert.deepEqual(binds[8], ['%\\%\\%\\%%', '%\\%\\%\\%%', '%\\%\\%\\%%'])
  assert.equal(binds[9][0], '%\\%\\%\\%%')
  assert.equal(binds[9][2], '%%%')
})

test('service approval only updates a service that is still pending', async () => {
  const { db, sqls } = fakeDb({ changes: 0 })
  const changed = await setServiceStatus(db, 'svc-1', 'approved')
  assert.equal(changed, false)
  assert.match(sqls[0], /AND status = 'pending'/)
})

test('a ban that loses the status race does not revoke sessions or cancel work', async () => {
  const sqls: string[] = []
  let batches = 0
  const db = {
    prepare(sql: string) {
      sqls.push(sql)
      const stmt = {
        bind() { return stmt },
        async run() { return { meta: { changes: 0 } } },
      }
      return stmt
    },
    batch() {
      batches += 1
      return Promise.resolve([])
    },
  }
  const applied = await banUserCascade(db as unknown as D1Database, 'user-1')
  assert.equal(applied, false)
  assert.equal(batches, 0)
  assert.equal(sqls.length, 1)
  assert.match(sqls[0], /role != 'admin'/)
  assert.match(sqls[0], /status != 'banned'/)
  assert.equal(sqls.some((sql) => /DELETE FROM sessions/.test(sql)), false)
})

test('resolving a report only updates a report that is still open', async () => {
  const { db, sqls } = fakeDb({ changes: 0 })
  const resolved = await resolveReport(db, 'report-1', 'dismiss', 'admin-1')
  assert.equal(resolved, false)
  assert.match(sqls[0], /AND status='open'/)
})

test('the first project cancel matches a still-cancellable status and then withdraws quotes', async () => {
  const { db, sqls } = fakeDb({
    changes: 1,
    row: { id: 'p1', owner_id: 'owner-1', pro_id: 'pro-1' },
  })
  const result = await adminCancelProject(db, 'p1')
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.owner_id, 'owner-1')
    assert.equal(result.pro_id, 'pro-1')
  }
  assert.match(sqls[0], /UPDATE projects SET status='cancelled'/)
  assert.match(sqls[0], /status IN \('open','quoted','booked','in_progress'\)/)
  assert.doesNotMatch(sqls[0], /'completed'/)
  assert.doesNotMatch(sqls[0], /'closed'/)
  assert.equal(sqls.some((sql) => /UPDATE quotes SET status='withdrawn'/.test(sql)), true)
  assert.equal(sqls.some((sql) => /UPDATE bookings/.test(sql) && /'completed'/.test(sql)), false)
})

test('a second project cancel does not withdraw quotes or cancel bookings', async () => {
  const { db, sqls } = fakeDb({ changes: 0, row: { id: 'p1', status: 'cancelled' } })
  const result = await adminCancelProject(db, 'p1')
  assert.deepEqual(result, { ok: false, reason: 'conflict' })
  assert.equal(sqls.some((sql) => /UPDATE quotes/.test(sql)), false)
  assert.equal(sqls.some((sql) => /UPDATE bookings/.test(sql)), false)
  assert.equal(sqls.some((sql) => /INSERT INTO notifications/.test(sql)), false)
})

test('project cancel does not overwrite a completed project', async () => {
  const { db, sqls } = fakeDb({ changes: 0, row: { id: 'p1', status: 'completed' } })
  const result = await adminCancelProject(db, 'p1')
  assert.deepEqual(result, { ok: false, reason: 'conflict' })
  assert.match(sqls[0], /status IN \('open','quoted','booked','in_progress'\)/)
  assert.doesNotMatch(sqls[0], /'completed'/)
  assert.equal(sqls.filter((sql) => sql.startsWith('UPDATE')).length, 1)
})

test('a missing project cancel is not a conflict', async () => {
  const { db } = fakeDb({ changes: 0, row: null })
  const result = await adminCancelProject(db, 'missing')
  assert.deepEqual(result, { ok: false, reason: 'missing' })
})

test('quick job cancel only matches open or awarded, and a lost race does not decline bids', async () => {
  const lost = fakeDb({ changes: 0, row: { id: 'j1', status: 'cancelled' } })
  const lostResult = await adminCancelQuickJob(lost.db, 'j1')
  assert.deepEqual(lostResult, { ok: false, reason: 'conflict' })
  assert.match(lost.sqls[0], /status IN \('open','awarded'\)/)
  assert.equal(lost.sqls.some((sql) => /UPDATE quick_job_bids/.test(sql)), false)

  const won = fakeDb({ changes: 1, row: { id: 'j1', owner_id: 'owner-1', pro_id: 'pro-1' } })
  const wonResult = await adminCancelQuickJob(won.db, 'j1')
  assert.equal(wonResult.ok, true)
  assert.equal(won.sqls.some((sql) => /UPDATE quick_job_bids SET status='declined'/.test(sql)), true)
  assert.match(
    won.sqls.find((sql) => /quick_job_bids SET status='declined'/.test(sql)) || '',
    /status IN \('sent','accepted'\)/,
  )
})

test('a booking that is no longer confirmed or in progress is not cancelled or returned for refund', async () => {
  const sqls: string[] = []
  const db = {
    prepare(sql: string) {
      sqls.push(sql)
      const stmt = {
        bind() { return stmt },
        async run() {
          return { meta: { changes: /UPDATE bookings/.test(sql) ? 0 : 1 } }
        },
        async first() { return { id: 'p1', owner_id: 'owner-1', pro_id: 'pro-1' } },
        async all() { return { results: [{ id: 'b1', homeowner_id: 'home-1' }] } },
      }
      return stmt
    },
  }
  const result = await adminCancelProject(db as unknown as D1Database, 'p1')
  assert.equal(result.ok, true)
  if (result.ok) assert.deepEqual(result.bookings, [])
  const bookingSql = sqls.find((sql) => /UPDATE bookings/.test(sql)) || ''
  assert.match(bookingSql, /status IN \('confirmed','in_progress'\)/)
  assert.doesNotMatch(bookingSql, /'completed'/)
})

test('commission amount edit only updates the cents the admin read', async () => {
  const lost = fakeDb({ changes: 0 })
  const applied = await adjustCommissionAmountIfUnchanged(lost.db, 'c1', 500, 300)
  assert.equal(applied, false)
  assert.match(lost.sqls[0], /SET amount_cents = \? WHERE id = \? AND amount_cents = \?/)

  const won = fakeDb({ changes: 1 })
  assert.equal(await adjustCommissionAmountIfUnchanged(won.db, 'c1', 500, 300), true)
})

test('an approved verification badge is written only while that verification stays approved', async () => {
  const { db, sqls } = fakeDb({
    changes: 1,
    row: { id: 'v1', status: 'pending', user_id: 'u1', tier: 1 },
  })
  const result = await reviewVerification(db, 'v1', 'approved', 'admin-1')
  assert.equal(result?.id, 'v1')
  const profile = sqls.find((sql) => /UPDATE pro_profiles/.test(sql)) || ''
  assert.match(profile, /EXISTS/)
  assert.match(profile, /pro_verifications WHERE id=\? AND status=\?/)
})

function affiliateDb(opts: { rep: Record<string, unknown> | null; user: Record<string, unknown> | null; repChanges: number }) {
  const sqls: string[] = []
  const db = {
    prepare(sql: string) {
      sqls.push(sql)
      const stmt = {
        bind() { return stmt },
        async run() {
          return { meta: { changes: /UPDATE representatives/.test(sql) ? opts.repChanges : 1 } }
        },
        async first() {
          if (/FROM representatives/.test(sql)) return opts.rep
          if (/FROM users/.test(sql)) return opts.user
          return null
        },
        async all() { return { results: [] } },
      }
      return stmt
    },
    async batch(stmts: { run: () => Promise<unknown> }[]) {
      const results = []
      for (const stmt of stmts) results.push(await stmt.run())
      return results
    },
  }
  return { db: db as unknown as D1Database, sqls }
}

test('enabling an id that is not an affiliate does not activate that user', async () => {
  const { db, sqls } = affiliateDb({ rep: null, user: { id: 'pro-1', role: 'pro', status: 'banned' }, repChanges: 0 })
  assert.equal(await enableRepresentativeIfDisabled(db, 'pro-1'), 'missing')
  assert.equal(sqls.some((sql) => /UPDATE users/.test(sql)), false)
})

test('enabling an affiliate reactivates the portal without touching the account', async () => {
  const lost = affiliateDb({
    rep: { user_id: 'rep-1', status: 'active' },
    user: { id: 'rep-1', role: 'representative', status: 'suspended' },
    repChanges: 0,
  })
  assert.equal(await enableRepresentativeIfDisabled(lost.db, 'rep-1'), 'conflict')
  assert.equal(lost.sqls.some((sql) => /UPDATE users/.test(sql)), false)

  const won = affiliateDb({
    rep: { user_id: 'rep-1', status: 'disabled' },
    user: { id: 'rep-1', role: 'representative', status: 'suspended' },
    repChanges: 1,
  })
  assert.equal(await enableRepresentativeIfDisabled(won.db, 'rep-1'), 'changed')
  // The account stays suspended — affiliate reactivation never reinstates it.
  assert.equal(won.sqls.some((sql) => /UPDATE users/.test(sql)), false)
  assert.match(won.sqls.find((sql) => /UPDATE representatives/.test(sql)) || '', /status = 'disabled'/)
})

test('enabling a banned affiliate does not open the referral row', async () => {
  const { db, sqls } = affiliateDb({
    rep: { user_id: 'rep-1', status: 'disabled' },
    user: { id: 'rep-1', role: 'representative', status: 'banned' },
    repChanges: 1,
  })
  assert.equal(await enableRepresentativeIfDisabled(db, 'rep-1'), 'not_suspended')
  assert.equal(sqls.some((sql) => /UPDATE/.test(sql)), false)
})

test('enabling a reinstated affiliate opens the referral row without changing the account', async () => {
  const { db, sqls } = affiliateDb({
    rep: { user_id: 'rep-1', status: 'disabled' },
    user: { id: 'rep-1', role: 'representative', status: 'active' },
    repChanges: 1,
  })
  assert.equal(await enableRepresentativeIfDisabled(db, 'rep-1'), 'changed')
  assert.equal(sqls.some((sql) => /UPDATE users/.test(sql)), false)
  const repSql = sqls.find((sql) => /UPDATE representatives/.test(sql)) || ''
  assert.match(repSql, /SET status = 'active'/)
  assert.match(repSql, /status = 'disabled'/)
})

test('enabling loses cleanly when the portal flip loses the race', async () => {
  const { db, sqls } = affiliateDb({
    rep: { user_id: 'rep-1', status: 'disabled' },
    user: { id: 'rep-1', role: 'representative', status: 'active' },
    repChanges: 0,
  })
  assert.equal(await enableRepresentativeIfDisabled(db, 'rep-1'), 'conflict')
  const referralWrites = sqls.filter((sql) => /UPDATE representatives/.test(sql))
  assert.equal(referralWrites.length, 1)
  assert.equal(sqls.some((sql) => /UPDATE users/.test(sql)), false)
})

test('disabling an affiliate flips only the portal and loses when already disabled', async () => {
  const lost = affiliateDb({
    rep: { user_id: 'rep-1', status: 'disabled' },
    user: { id: 'rep-1', role: 'representative', status: 'banned' },
    repChanges: 0,
  })
  assert.equal(await disableRepresentativeIfActive(lost.db, 'rep-1'), 'conflict')
  assert.equal(lost.sqls.some((sql) => /UPDATE users/.test(sql)), false)

  const won = affiliateDb({
    rep: { user_id: 'rep-1', status: 'active' },
    user: { id: 'rep-1', role: 'representative', status: 'active' },
    repChanges: 1,
  })
  assert.equal(await disableRepresentativeIfActive(won.db, 'rep-1'), 'changed')
  // No account write at all: the person's WorkinPros account is untouched.
  assert.equal(won.sqls.some((sql) => /UPDATE users/.test(sql)), false)
})

test('a second commission reverse loses and does not match an already reversed row', async () => {
  const { db, sqls } = fakeDb({ changes: 0 })
  assert.equal(await claimCommissionReversed(db, 'c1'), false)
  assert.match(sqls[0], /status = 'reversed'/)
  assert.match(sqls[0], /status NOT IN \('reversed', 'canceled'\)/)
})

test('staff removal only deactivates a living non-owner admin', async () => {
  const lost = fakeDb({ changes: 0 })
  assert.equal(await deactivateAdminAccount(lost.db, 'admin-1'), false)
  assert.match(lost.sqls[0], /role = 'admin'/)
  assert.match(lost.sqls[0], /deleted_at IS NULL/)
  assert.match(lost.sqls[0], /is_owner = 1/)

  const won = fakeDb({ changes: 1 })
  assert.equal(await deactivateAdminAccount(won.db, 'admin-1'), true)
})

test('attribution refuses an admin id before any referral write', async () => {
  const { db, sqls } = affiliateDb({
    rep: { user_id: 'rep-1', referral_code: 'CODE' },
    user: { id: 'admin-1', role: 'admin', referred_by_representative_id: null },
    repChanges: 1,
  })
  const result = await adminSetUserRepresentative(db, 'admin-1', 'rep-1')
  assert.deepEqual(result, { ok: false, reason: 'not_customer' })
  assert.equal(sqls.some((sql) => /UPDATE users/.test(sql)), false)
  assert.equal(sqls.some((sql) => /representative_referrals/.test(sql)), false)
})

test('attribution of a missing user does not write a referral', async () => {
  const { db, sqls } = affiliateDb({ rep: null, user: null, repChanges: 0 })
  const result = await adminSetUserRepresentative(db, 'gone', 'rep-1')
  assert.deepEqual(result, { ok: false, reason: 'missing' })
  assert.equal(sqls.some((sql) => /UPDATE users/.test(sql)), false)
})

test('attribution of a customer loses when the previous affiliate no longer matches', async () => {
  const sqls: string[] = []
  const db = {
    prepare(sql: string) {
      sqls.push(sql)
      const stmt = {
        bind() { return stmt },
        async run() { return { meta: { changes: 0 } } },
        async first() {
          if (/FROM users/.test(sql)) {
            return { id: 'pro-1', role: 'pro', referred_by_representative_id: null }
          }
          return null
        },
        async all() { return { results: [] } },
      }
      return stmt
    },
    async batch(stmts: { run: () => Promise<{ meta: { changes: number } }> }[]) {
      const results = []
      for (const stmt of stmts) results.push(await stmt.run())
      return results
    },
  } as unknown as D1Database
  const result = await adminSetUserRepresentative(db, 'pro-1', 'rep-1')
  assert.deepEqual(result, { ok: false, reason: 'conflict' })
  const update = sqls.find((sql) => /UPDATE users SET referred_by_representative_id/.test(sql)) || ''
  assert.match(update, /role IN \('homeowner','pro','realtor'\)/)
  assert.match(update, /referred_by_representative_id IS NULL/)
  assert.match(update, /OR referred_by_representative_id = \?/)
  assert.match(update, /r\.status = 'active'/)
  assert.match(update, /ru\.status = 'active'/)
  // Phase 1: universal portals — the target portal may be owned by any role row.
  assert.doesNotMatch(update, /ru\.role = /)
  const referralDelete = sqls.find((sql) => /DELETE FROM representative_referrals/.test(sql)) || ''
  assert.match(referralDelete, /EXISTS/)
  assert.doesNotMatch(referralDelete, /DELETE FROM representative_referrals WHERE referred_user_id = \?\s*$/)
})

test('attribution rewrites the referral only after the previous affiliate still matches', async () => {
  const { db, sqls } = affiliateDb({
    rep: { user_id: 'rep-1', referral_code: 'CODE' },
    user: { id: 'pro-1', role: 'pro', referred_by_representative_id: 'rep-old' },
    repChanges: 1,
  })
  const result = await adminSetUserRepresentative(db, 'pro-1', 'rep-1')
  assert.deepEqual(result, { ok: true, previous: 'rep-old' })
  const updateAt = sqls.findIndex((sql) => /UPDATE users SET referred_by_representative_id/.test(sql))
  const deleteAt = sqls.findIndex((sql) => /DELETE FROM representative_referrals/.test(sql))
  assert.equal(updateAt >= 0 && updateAt < deleteAt, true)
  assert.match(sqls[updateAt], /OR referred_by_representative_id = \?/)
})

test('a lost attribution and a missing manual commission do not audit success', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'routes/admin.ts'), 'utf8')
  const enable = src.slice(
    src.indexOf("post('/representatives/:id/enable'"),
    src.indexOf("patch('/representatives/:id'"),
  )
  assert.match(enable, /logAdminAction\([\s\S]*'enable_representative'/)
  const attr = src.slice(
    src.indexOf("post('/users/:id/representative'"),
    src.indexOf("get('/commissions'"),
  )
  assert.equal(attr.indexOf("reason === 'conflict'") < attr.indexOf('insertRepresentativeAudit'), true)
  const manual = src.slice(src.indexOf("post('/commissions/manual'"))
  assert.equal(manual.indexOf('if (!id)') < manual.indexOf('insertRepresentativeAudit'), true)
})

test('a subscription transition loses when the read snapshot no longer matches', async () => {
  const { db, sqls } = fakeDb({ changes: 0 })
  const applied = await applySubscriptionTransitionIfUnchanged(db, 'user-1', {
    plan: 'pro_monthly',
    status: 'active',
    cancel_at_period_end: 0,
    current_period_end: '2026-10-01T00:00:00.000Z',
  }, { cancel_at_period_end: 1 })
  assert.equal(applied, false)
  assert.match(sqls[0], /AND plan = \?/)
  assert.match(sqls[0], /AND status = \?/)
  assert.match(sqls[0], /AND cancel_at_period_end = \?/)
  assert.match(sqls[0], /current_period_end IS NULL/)
})

test('a stripe extend sync does not clear a newer cancellation or rewrite the plan', async () => {
  const { db, sqls } = fakeDb({ changes: 0 })
  const applied = await syncExtendedSubscriptionIfUnchanged(db, {
    user_id: 'user-1',
    expected_plan: 'pro_monthly',
    expected_status: 'active',
    expected_period_end: '2026-11-01T00:00:00.000Z',
    status: 'trialing',
    current_period_end: '2026-11-01T00:00:01.000Z',
  })
  assert.equal(applied, false)
  assert.match(sqls[0], /SET status = \?, current_period_end = \?/)
  assert.match(sqls[0], /cancel_at_period_end = 0/)
  assert.doesNotMatch(sqls[0], /SET plan/)
  assert.doesNotMatch(sqls[0], /cancel_at_period_end = \?/)
})

test('a complimentary grant does not overwrite a newer subscription', async () => {
  const { db, sqls } = fakeDb({ changes: 0 })
  const applied = await grantSubscriptionIfUnchanged(db, {
    user_id: 'user-1',
    plan: 'pro_monthly',
    current_period_end: '2027-01-01T00:00:00.000Z',
    stripe_subscription_id: 'sub_stub_comp_user1',
    expected: {
      plan: 'pro_monthly',
      status: 'active',
      cancel_at_period_end: 0,
      current_period_end: '2026-10-01T00:00:00.000Z',
    },
    expected_stripe_subscription_id: 'sub_live',
  })
  assert.equal(applied, false)
  assert.match(sqls[0], /WHERE \? = 1/)
  assert.match(sqls[0], /subscriptions\.stripe_subscription_id = \?/)
})

test('reverting a grant only matches the complimentary row this request wrote', async () => {
  const { db, sqls } = fakeDb({ changes: 0 })
  const applied = await revertSubscriptionGrantIfUnchanged(db, {
    user_id: 'user-1',
    granted_plan: 'pro_monthly',
    granted_period_end: '2027-01-01T00:00:00.000Z',
    granted_stripe_subscription_id: 'sub_stub_comp_user1',
    previous: {
      plan: 'pro_monthly',
      status: 'active',
      cancel_at_period_end: 1,
      current_period_end: '2026-10-01T00:00:00.000Z',
      stripe_subscription_id: 'sub_live',
    },
  })
  assert.equal(applied, false)
  assert.match(sqls[0], /stripe_subscription_id = \?/)
  assert.match(sqls[0], /status = 'active' AND cancel_at_period_end = 0/)
})

test('banning an account disables an active affiliate row only after the ban wins', async () => {
  const sqls: string[] = []
  let batches = 0
  const db = {
    prepare(sql: string) {
      sqls.push(sql)
      const stmt = {
        bind() { return stmt },
        async run() { return { meta: { changes: 1 } } },
      }
      return stmt
    },
    batch(stmts: unknown[]) {
      batches += 1
      return Promise.resolve(stmts.map(() => ({ meta: { changes: 1 } })))
    },
  }
  assert.equal(await banUserCascade(db as unknown as D1Database, 'rep-1'), true)
  assert.equal(batches, 1)
  const referral = sqls.find((sql) => /UPDATE representatives/.test(sql)) || ''
  assert.match(referral, /status = 'disabled'/)
  assert.match(referral, /status = 'active'/)
})

test('subscription stripe calls stay ahead of the conditional local write', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'routes/admin.ts'), 'utf8')
  const cancel = src.slice(src.indexOf("'/subscriptions/:userId/cancel'"), src.indexOf("'/subscriptions/:userId/resume'"))
  const resume = src.slice(src.indexOf("'/subscriptions/:userId/resume'"), src.indexOf("'/subscriptions/:userId/extend'"))
  const plan = src.slice(src.indexOf("'/subscriptions/:userId/change-plan'"), src.indexOf("'/subscriptions/:userId/grant'"))
  assert.equal(cancel.indexOf('cancelSubscriptionNow') < cancel.indexOf('applySubscriptionTransitionIfUnchanged'), true)
  assert.equal(cancel.indexOf('await cancelSubscription(') < cancel.lastIndexOf('applySubscriptionTransitionIfUnchanged'), true)
  assert.equal(cancel.indexOf('if (!applied)') < cancel.indexOf('logAdminAction'), true)
  assert.equal(resume.indexOf('resumeSubscription') < resume.indexOf('applySubscriptionTransitionIfUnchanged'), true)
  assert.equal(resume.indexOf('if (!applied)') < resume.indexOf('logAdminAction'), true)
  // p453 (audit 215): change-plan gained an early deferred-schedule
  // branch for interval switches, which logs its own action. The
  // ordering guard below covers the immediate-swap path it falls
  // through to, which is what it was written for.
  const planSwap = plan.slice(plan.indexOf('let nextStatus'))
  assert.equal(planSwap.indexOf('updateSubscriptionPrice') < planSwap.indexOf('applySubscriptionTransitionIfUnchanged'), true)
  assert.equal(planSwap.indexOf('if (!applied)') < planSwap.indexOf('logAdminAction'), true)
  assert.match(cancel, /admin-cancel-now:/)
  assert.match(cancel, /admin-cancel-eop:/)
  assert.match(resume, /admin-resume:/)
  assert.match(plan, /admin-plan:/)
})

test('extend sync and grant do not let a stale write audit success', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'routes/admin.ts'), 'utf8')
  const extend = src.slice(src.indexOf("'/subscriptions/:userId/extend'"), src.indexOf("'/subscriptions/:userId/change-plan'"))
  const grant = src.slice(src.indexOf("'/subscriptions/:userId/grant'"), src.indexOf("Integration API keys"))
  const list = src.slice(src.indexOf("get('/subscriptions'"), src.indexOf("post('/heal-pro-categories'"))
  const resolve = src.slice(src.indexOf("'/reports/:id/resolve'"), src.indexOf("get('/subscriptions'"))
  const suspend = src.slice(src.indexOf("'/users/:id/suspend'"), src.indexOf("'/users/:id/ban'"))
  assert.equal(extend.includes('upsertSubscription'), false)
  assert.equal(extend.indexOf('extendSubscriptionIfUnchanged') < extend.indexOf('syncExtendedSubscriptionIfUnchanged'), true)
  assert.equal(extend.indexOf('if (!applied)') < extend.indexOf('logAdminAction'), true)
  assert.match(extend, /admin-extend:/)
  assert.equal(grant.indexOf('grantSubscriptionIfUnchanged') < grant.indexOf('cancelSubscriptionNow'), true)
  assert.equal(grant.indexOf('if (!applied)') < grant.indexOf('logAdminAction'), true)
  assert.equal(grant.indexOf('revertSubscriptionGrantIfUnchanged') < grant.indexOf('logAdminAction'), true)
  assert.match(grant, /admin-grant-cancel:/)
  assert.equal(list.includes('healAllProCategories'), false)
  assert.equal(resolve.indexOf('banUserEverywhere') < resolve.indexOf('resolveReport'), true)
  assert.equal(resolve.indexOf('setUserStatus') < resolve.indexOf('resolveReport'), true)
  assert.equal(resolve.indexOf('The report is still open') < resolve.indexOf('resolveReport'), true)
  assert.equal(resolve.indexOf('resolveReport') < resolve.indexOf('resolve_report:'), true)
  assert.equal(suspend.indexOf('disableRepresentativeRecordIfActive') < suspend.indexOf('logAdminAction'), true)
  const attribute = src.slice(src.indexOf("'/users/:id/representative'"), src.indexOf("get('/commissions'"))
  assert.equal(attribute.indexOf('affiliateEarnsCommissions') < attribute.indexOf('adminSetUserRepresentative'), true)
})

test('charity approve only updates a pending row', async () => {
  const missing = fakeDb({ row: null })
  assert.equal(await setCharityStatus(missing.db, 'gone', 'approved', 'admin-1'), 'missing')
  assert.equal(missing.sqls.some((sql) => /UPDATE charities/.test(sql)), false)

  const lost = fakeDb({ changes: 0, row: { id: 'c1' } })
  assert.equal(await setCharityStatus(lost.db, 'c1', 'rejected', 'admin-1'), 'conflict')
  assert.match(lost.sqls.find((sql) => /UPDATE charities/.test(sql)) || '', /status = 'pending'/)

  const won = fakeDb({ changes: 1, row: { id: 'c1' } })
  assert.equal(await setCharityStatus(won.db, 'c1', 'approved', 'admin-1'), 'changed')
})

test('staff permission writes match the stored permission JSON', async () => {
  assert.equal(sameAdminPermissionSet(['reports', 'users'], ['users', 'reports']), true)
  assert.equal(sameAdminPermissionSet(['users'], ['users', 'reports']), false)
  const lost = fakeDb({ changes: 0 })
  assert.equal(await updateAdminPermissionsIfUnchanged(lost.db, {
    user_id: 'admin-1',
    title: 'Admin',
    permissions: ['users', 'reports'],
    expected_permissions_json: '["users"]',
    is_owner: false,
  }), false)
  assert.match(lost.sqls[0], /admin_permissions\.permissions = \?/)
  assert.match(lost.sqls[0], /is_owner = excluded\.is_owner/)
})

test('a review text edit loses when the stored comment changed', async () => {
  const lost = fakeDb({ changes: 0, row: { id: 'r1', direction: 'hw_to_pro', target_id: 'pro-1' } })
  const result = await adminUpdateReview(lost.db, 'r1', {
    comment: 'newer',
    expected_comment: 'stale',
  })
  assert.equal(result, 'conflict')
  assert.match(lost.sqls[0], /comment = \?/)
  assert.match(lost.sqls[0], /comment IS NULL/)
  assert.equal(lost.sqls.some((sql) => /pro_profiles/.test(sql)), false)
})

test('a rating edit does not write the comment back', async () => {
  const { db, sqls } = fakeDb({ changes: 1, row: { id: 'r1', direction: 'pro_to_hw', target_id: 'hw-1' } })
  const result = await adminUpdateReview(db, 'r1', { rating: 4 })
  assert.equal(result && typeof result === 'object' ? result.id : '', 'r1')
  assert.doesNotMatch(sqls[0], /comment/)
})
