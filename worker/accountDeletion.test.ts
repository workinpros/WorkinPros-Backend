// Dec 16 2026 audit, WAVE 2 backend: real account deletion (P0-1),
// admin billing source/plan guards (backend 8), expired-subscription
// fan-out, and block enforcement on Requests + the public lead form.
// Synthetic rows only, full migration chain, foreign keys ON, no
// network (Stripe cancel and R2 are fakes that record their calls).
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { hashPassword } from './auth/password'
import { authRouter } from './routes/auth'
import { adminRouter } from './routes/admin'
import { realtorsRouter } from './routes/realtors'
import { deletePersonAccount } from './services/accountDeletion'
import { processMediaDeleteRetries } from './services/mediaDeleteRetries'
import { applyPaidPeriod } from './services/subscriptionEvents'
import { matchProsForProject } from './services/projectFanout'
import { fanoutJunkItToPros } from './services/junkItFanout'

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
sqlite.exec('PRAGMA foreign_keys = ON')
const run = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).run(...a)
const get = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).get(...a) as any
const n = (sql: string, ...a: SQLInputValue[]) => Number(get(sql, ...a).n)
const now = new Date().toISOString()
const future = new Date(Date.now() + 90 * 86400_000).toISOString()
const past = new Date(Date.now() - 90 * 86400_000).toISOString()
const r2Deleted: string[] = []
const env = {
  DB: d1(sqlite), WORKER_ENV: 'local', PUBLIC_ORIGIN: 'http://localhost',
  MEDIA: { delete: async (k: string) => { r2Deleted.push(k) } },
} as any

let ip = 0
async function user(id: string, role: string, email = id + '@example.com', name = id) {
  run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,phone,address,lat,lng,created_at) VALUES (?,?,?,'x','x',?,'401-555-0100','9 Private Ln',41.82,-71.41,?)",
    id, role, email, name, now)
  run('INSERT INTO sessions (id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)',
    's-' + id, id, await hashToken('sess-' + id), future, now)
}
const req = (id: string | null, method: string, body?: unknown) => ({
  method,
  headers: {
    ...(id ? { Authorization: 'Bearer sess-' + id } : {}),
    'Content-Type': 'application/json',
    'CF-Connecting-IP': `10.0.0.${++ip}`,
  },
  body: body === undefined ? undefined : JSON.stringify(body),
})
function sub(id: string, userId: string, plan: string, source: string, end: string, extra = '') {
  run(`INSERT INTO subscriptions (id,user_id,plan,status,current_period_end,source ${extra ? ',' + extra.split('=')[0] : ''})
       VALUES (?,?,?,'active',?,?,${extra ? '?' : ''})`.replace(',)', ')'),
    ...(extra ? [id, userId, plan, end, source, extra.split('=').slice(1).join('=')] : [id, userId, plan, end, source]))
}

test('deletion: whole person erased, other party intact, ledger detached', async () => {
  // Pat holds every customer portal plus an admin row on one email.
  for (const [id, role] of [['pat-h', 'homeowner'], ['pat-p', 'pro'], ['pat-r', 'realtor'],
    ['pat-a', 'representative'], ['pat-admin', 'admin']] as const) {
    await user(id, role, 'pat@example.com', 'Pat Private')
  }
  await user('oth-pro', 'pro'); await user('oth-owner', 'homeowner'); await user('oth-realtor', 'realtor')
  run("UPDATE users SET avatar_key='avatar/pat.jpg', apple_sub='apple-pat', stripe_customer_id='cus_pat' WHERE id='pat-p'")
  run("UPDATE users SET referred_by_representative_id='pat-a' WHERE id='oth-pro'")
  // Live Apple membership with a leftover real Stripe pointer.
  run(`INSERT INTO subscriptions (id,user_id,plan,status,current_period_end,source,external_id,stripe_subscription_id,stripe_customer_id,card_fingerprint)
       VALUES ('sub-pat','pat-p','pro_annual','active',?,'apple','orig-pat','sub_realpat','cus_pat','fp1')`, future)

  run("INSERT INTO pro_profiles (user_id,business_name,categories,logo_key,visibility) VALUES ('pat-p','Pat Co','[\"Plumbing\"]','logo/pat.jpg','live')")
  run("INSERT INTO realtor_profiles (user_id,brokerage,photo_key,visibility) VALUES ('pat-r','Pat Realty','photo/pat.jpg','live')")
  run("INSERT INTO profile_photos (id,pro_id,key) VALUES ('pp1','pat-p','work/pat.jpg')")
  run("INSERT INTO media (id,key,owner_id) VALUES ('m1','work/pat.jpg','pat-p'),('m2','work/other.jpg','oth-pro'),('m3','chat/pat.jpg','pat-p')")
  run("INSERT INTO push_devices (id,user_id,token,platform) VALUES ('pd1','pat-p','ExponentPushToken[pat]','ios')")
  run("INSERT INTO notification_preferences (user_id,matrix) VALUES ('pat-h','{}')")
  run("INSERT INTO saved_pros (homeowner_id,pro_id) VALUES ('pat-h','oth-pro'),('oth-owner','pat-p')")
  run("INSERT INTO blocked_users (blocker_id,blocked_id,created_at) VALUES ('pat-h','oth-pro',?)", now)
  run("INSERT INTO lead_preferences (pro_id,categories) VALUES ('pat-p','[\"Plumbing\"]')")

  // Pat's open project (other pro quoted) and a job Pat was hired for.
  run(`INSERT INTO projects (id,owner_id,title,description,category,address,lat,lng,photo_keys,status,questionnaire_json,created_at,updated_at)
       VALUES ('proj-pat','pat-h','Pat roof','Secret details','Roofing','9 Private Ln',41.82,-71.41,'[\"proj/pat.jpg\"]','open','{\"a\":1}',?,?)`, now, now)
  run("INSERT INTO quotes (id,project_id,pro_id,amount_cents,message,status) VALUES ('q-oth','proj-pat','oth-pro',50000,'I can do it','sent')")
  run(`INSERT INTO projects (id,owner_id,title,description,category,address,status,created_at,updated_at)
       VALUES ('proj-oth','oth-owner','Other leak','Fix','Plumbing','1 Main St','booked',?,?)`, now, now)
  run("INSERT INTO quotes (id,project_id,pro_id,amount_cents,message,status) VALUES ('q-pat','proj-oth','pat-p',70000,'Pat here','accepted')")
  run(`INSERT INTO bookings (id,source_type,source_id,project_id,homeowner_id,pro_id,amount_cents,status,created_at,updated_at)
       VALUES ('bk1','quote','q-pat','proj-oth','oth-owner','pat-p',70000,'confirmed',?,?)`, now, now)
  run("INSERT INTO reviews (id,booking_id,author_id,target_id,direction,rating,comment,is_published) VALUES ('rv1','bk1','oth-owner','pat-p','hw_to_pro',5,'Great',1)")
  run("INSERT INTO conversations (id,participant_a,participant_b) VALUES ('cv1','oth-owner','pat-p')")
  run("INSERT INTO messages (id,conversation_id,sender_id,body,attachment_key,attachment_name) VALUES ('ms1','cv1','pat-p','On my way','chat/pat.jpg','pat.jpg'),('ms2','cv1','oth-owner','Thanks',NULL,NULL)")

  // Documents: sent + draft of Pat's, and one sent TO Pat.
  run(`INSERT INTO documents (id,kind,pro_id,customer_user_id,customer_name,customer_email,status,total_cents,public_token_hash)
       VALUES ('doc-sent','invoice','pat-p','oth-owner','Other Owner','oth@example.com','sent',70000,'tokhash1'),
              ('doc-draft','estimate','pat-p',NULL,'Lead','lead@example.com','draft',100,NULL),
              ('doc-in','invoice','oth-pro','pat-h','Pat Private','pat@example.com','sent',50000,'tokhash2')`)
  run("INSERT INTO document_items (id,document_id,description) VALUES ('di1','doc-sent','Labor'),('di2','doc-draft','Maybe')")

  // Realtor CRM, Client Progress link, listing, calendar, requests.
  run("INSERT INTO clients (id,realtor_id,name,email,notes) VALUES ('cl1','pat-r','Client Name','c@example.com','private')")
  run("INSERT INTO transactions (id,realtor_id,client_id,property_address,cover_key) VALUES ('tx1','pat-r','cl1','9 Private Ln','tx/pat.jpg')")
  run("INSERT INTO portal_tokens (id,transaction_id,token_hash,token_ciphertext) VALUES ('pt1','tx1','portalhash','cipher')")
  run("INSERT INTO checklist_items (id,transaction_id,label) VALUES ('ci1','tx1','Inspect')")
  run("INSERT INTO realtor_listings (id,realtor_id,title,cover_key) VALUES ('ls1','pat-r','Pat listing','ls/pat.jpg')")
  run("INSERT INTO realtor_listing_photos (id,listing_id,key) VALUES ('lp1','ls1','ls/pat2.jpg')")
  run("INSERT INTO realtor_events (id,realtor_id,title,kind,starts_at) VALUES ('ev1','pat-r','Closing','closing',?)", future)
  run("INSERT INTO realtor_leads (id,realtor_id,name,contact,intent) VALUES ('rl1','pat-r','Lead','lead@example.com','buying')")
  run(`INSERT INTO realtor_consult_requests (id,realtor_id,homeowner_id,requested_at,note,status,interest,listing_id)
       VALUES ('cr-pending','pat-r','oth-owner',?,'please','pending','buy','ls1'),
              ('cr-accepted','oth-realtor','pat-h',?,'my secret budget','accepted','sell',NULL)`, now, now)

  run(`INSERT INTO junk_it_requests (id,owner_id,status,description,photo_keys,address,lat,lng,expires_at,pickup_zip)
       VALUES ('jk1','pat-h','active','Couch','[\"jk/pat.jpg\"]','9 Private Ln',41.82,-71.41,?,'02903')`, future)
  run("INSERT INTO junk_it_bids (id,junk_it_id,pro_id,amount_cents,note,status) VALUES ('jb1','jk1','oth-pro',9000,'today','active')")
  run("INSERT INTO notifications (id,user_id,type,payload) VALUES ('nt-own','pat-h','x','{}'),('nt-oth','oth-pro','realtor_consult_request',?)",
    JSON.stringify({ homeowner_id: 'pat-h', homeowner_name: 'Pat Private', title: 'Pat roof', consult_id: 'cr-pending' }))
  run("INSERT INTO profile_view_days (profile_user_id,day,views) VALUES ('pat-p','2026-12-16',3)")
  run("INSERT INTO profile_view_dedupe (profile_user_id,viewer_key,day) VALUES ('oth-pro','u:pat-h','2026-12-16')")
  run("INSERT INTO analytics_events (id,event,path) VALUES ('an1','page_view','/pros/pat-p')")
  run("INSERT INTO security_events (id,kind,ip,email,user_id) VALUES ('se1','login','1.2.3.4','pat@example.com','pat-h')")
  run("INSERT INTO contact_submissions (id,user_id,email,message) VALUES ('cs1','pat-h','pat@example.com','hi')")
  run(`INSERT INTO pending_signups (id,email,token_hash,role,password_hash,password_salt,created_at,expires_at)
       VALUES ('ps1','pat@example.com','h','pro','x','x',?,?)`, now, future)
  run("INSERT INTO signup_codes (id,email,code_hash,token_hash,expires_at) VALUES ('sc1','pat@example.com','h','h',?)", future)

  // Money that must stay, detached.
  run(`INSERT INTO subscription_payment_periods (id,user_id,source,external_subscription_id,external_payment_id,plan,amount_cents,period_end,card_fingerprint)
       VALUES ('per1','pat-p','apple','orig-pat','tx-pat-1','pro_annual',9999,?,'fp1')`, future)
  run("INSERT INTO billing_events (id,user_id,stripe_event_id,type,amount_cents,payload) VALUES ('be1','pat-p','history:apple:tx-pat-1','subscription.active',9999,'{\"email\":\"pat@example.com\"}')")
  run(`INSERT INTO representatives (user_id,referral_code,status,stripe_connect_account_id,bank_holder_name,bank_ciphertext)
       VALUES ('pat-a','PATCODE','active','acct_pat','Pat Private','cipher')`)
  run("INSERT INTO representative_referrals (id,representative_id,referred_user_id,referral_code,referred_role) VALUES ('rr1','pat-a','oth-pro','PATCODE','pro')")
  run(`INSERT INTO representative_commissions (id,representative_id,service_provider_id,stripe_invoice_id,amount_cents,platform_amount_cents,status,failed_reason)
       VALUES ('cm1','pat-a','oth-pro','in_1',300,999,'available','bank of Pat')`)

  // Live Apple: refused without the acknowledgement, nothing touched.
  const denied = await deletePersonAccount(env, 'pat-p')
  assert.equal(denied.ok, false)
  assert.equal((denied as any).status, 409)
  assert.equal((denied as any).code, 'subscription_active')
  assert.equal((denied as any).subscriptions[0].source, 'apple')
  assert.equal(get("SELECT full_name FROM users WHERE id='pat-p'").full_name, 'Pat Private')

  const stripeCancelled: string[] = []
  const done = await deletePersonAccount(env, 'pat-p', {
    acknowledgeSubscription: true,
    // p453 (audit 244): this person carries an available affiliate
    // commission (cm1) — deleting now needs the explicit balance
    // acknowledgement too.
    acknowledgeAffiliateBalance: true,
    cancelStripe: async (id) => { stripeCancelled.push(id) },
  })
  assert.equal(done.ok, true)
  assert.deepEqual(stripeCancelled, ['sub_realpat'], 'leftover real Stripe pointer cancelled too')
  assert.deepEqual(new Set((done as any).deleted_roles), new Set(['homeowner', 'pro', 'realtor', 'representative']))

  // Tombstones; the admin row on the same email is untouched.
  for (const id of ['pat-h', 'pat-p', 'pat-r', 'pat-a']) {
    const u = get('SELECT * FROM users WHERE id = ?', id)
    assert.equal(u.full_name, 'Deleted user'); assert.equal(u.status, 'deactivated')
    assert.ok(u.deleted_at); assert.equal(u.phone, null); assert.equal(u.address, null)
    assert.equal(u.lat, null); assert.equal(u.avatar_key, null); assert.equal(u.apple_sub, null)
    assert.equal(u.stripe_customer_id, null); assert.ok(!u.email.includes('pat@example.com'))
  }
  assert.equal(get("SELECT email, full_name FROM users WHERE id='pat-admin'").email, 'pat@example.com')
  assert.equal(n("SELECT COUNT(*) n FROM sessions WHERE user_id LIKE 'pat-%' AND user_id != 'pat-admin'"), 0)
  for (const [t, w] of [['pro_profiles', "user_id='pat-p'"], ['realtor_profiles', "user_id='pat-r'"],
    ['clients', "realtor_id='pat-r'"], ['transactions', "realtor_id='pat-r'"],
    ['portal_tokens', "id='pt1'"], ['realtor_listings', "realtor_id='pat-r'"],
    ['realtor_events', "realtor_id='pat-r'"], ['realtor_leads', "realtor_id='pat-r'"],
    ['push_devices', "user_id='pat-p'"], ['pending_signups', "id='ps1'"],
    ['signup_codes', "id='sc1'"], ['contact_submissions', "id='cs1'"],
    ['security_events', "id='se1'"], ['analytics_events', "id='an1'"],
    ['profile_view_days', "profile_user_id='pat-p'"], ['profile_view_dedupe', "viewer_key='u:pat-h'"],
    ['blocked_users', "blocker_id='pat-h'"], ['saved_pros', "homeowner_id='pat-h' OR pro_id='pat-p'"],
    ['notifications', "user_id='pat-h'"], ['media', "owner_id='pat-p'"],
    ['representative_referrals', "representative_id='pat-a'"], ['documents', "id='doc-draft'"]] as const) {
    assert.equal(n(`SELECT COUNT(*) n FROM ${t} WHERE ${w}`), 0, `${t} still holds Pat`)
  }
  // Files: Pat's gone from R2, the other pro's never touched.
  for (const k of ['avatar/pat.jpg', 'logo/pat.jpg', 'work/pat.jpg', 'photo/pat.jpg',
    'proj/pat.jpg', 'jk/pat.jpg', 'chat/pat.jpg', 'tx/pat.jpg', 'ls/pat.jpg', 'ls/pat2.jpg']) {
    assert.ok(r2Deleted.includes(k), `R2 key ${k} not deleted`)
  }
  assert.ok(!r2Deleted.includes('work/other.jpg'))

  // Other people's records: present, amounts kept, Pat de-identified.
  const proj = get("SELECT * FROM projects WHERE id='proj-pat'")
  assert.equal(proj.status, 'cancelled'); assert.equal(proj.address, null)
  assert.equal(proj.title, 'Deleted project'); assert.equal(proj.photo_keys, '[]')
  assert.equal(get("SELECT status, amount_cents FROM quotes WHERE id='q-oth'").status, 'declined')
  assert.equal(get("SELECT amount_cents FROM quotes WHERE id='q-oth'").amount_cents, 50000)
  assert.equal(get("SELECT message FROM quotes WHERE id='q-pat'").message, null)
  assert.equal(get("SELECT title, address FROM projects WHERE id='proj-oth'").address, '1 Main St')
  const bk = get("SELECT status, amount_cents FROM bookings WHERE id='bk1'")
  assert.equal(bk.status, 'cancelled'); assert.equal(bk.amount_cents, 70000)
  // #81 (Gabriel's ruling): the review ABOUT the deleted Pro goes
  // with the account, and the deleted person's own chat messages
  // come out of the other party's inbox. The other party's own
  // message stays untouched.
  assert.equal(n("SELECT COUNT(*) n FROM reviews WHERE id='rv1'"), 0)
  assert.equal(n("SELECT COUNT(*) n FROM messages WHERE id='ms1'"), 0)
  assert.equal(get("SELECT body FROM messages WHERE id='ms2'").body, 'Thanks')
  const sent = get("SELECT * FROM documents WHERE id='doc-sent'")
  assert.equal(sent.public_token_hash, null); assert.equal(sent.total_cents, 70000)
  assert.equal(sent.customer_name, 'Other Owner', "the customer's own invoice keeps their name")
  const docIn = get("SELECT * FROM documents WHERE id='doc-in'")
  assert.equal(docIn.customer_name, 'Deleted user'); assert.equal(docIn.customer_email, null)
  assert.equal(docIn.public_token_hash, null)
  assert.equal(get("SELECT status FROM realtor_consult_requests WHERE id='cr-pending'").status, 'cancelled')
  const accepted = get("SELECT status, note FROM realtor_consult_requests WHERE id='cr-accepted'")
  assert.equal(accepted.status, 'accepted'); assert.equal(accepted.note, null)
  const notif = JSON.parse(get("SELECT payload FROM notifications WHERE id='nt-oth'").payload)
  assert.equal(notif.homeowner_name, 'Deleted user'); assert.equal(notif.title, undefined)
  assert.equal(get("SELECT referred_by_representative_id FROM users WHERE id='oth-pro'").referred_by_representative_id, null)

  // Ledger detached: amounts/rail ids stay, personal fields go.
  const s = get("SELECT * FROM subscriptions WHERE user_id='pat-p'")
  assert.equal(s.status, 'canceled'); assert.equal(s.external_id, 'orig-pat')
  assert.equal(s.stripe_subscription_id, null); assert.equal(s.card_fingerprint, null)
  const per = get("SELECT * FROM subscription_payment_periods WHERE id='per1'")
  assert.equal(per.amount_cents, 9999); assert.equal(per.card_fingerprint, null)
  assert.equal(get("SELECT payload FROM billing_events WHERE id='be1'").payload, null)
  const rep = get("SELECT * FROM representatives WHERE user_id='pat-a'")
  assert.equal(rep.status, 'disabled'); assert.equal(rep.bank_ciphertext, null)
  assert.equal(rep.stripe_connect_account_id, null); assert.ok(!rep.referral_code.includes('PATCODE'))
  const cm = get("SELECT amount_cents, failed_reason FROM representative_commissions WHERE id='cm1'")
  assert.equal(cm.amount_cents, 300); assert.equal(cm.failed_reason, null)

  // A store renewal after deletion ledgers but never reactivates.
  const renewal = await applyPaidPeriod(env, {
    userId: 'pat-p', source: 'apple', externalSubscriptionId: 'orig-pat',
    externalPaymentId: 'tx-pat-2', plan: 'pro_annual', amountCents: 9999,
    periodEnd: new Date(Date.now() + 400 * 86400_000).toISOString(), environment: 'Production',
  })
  assert.equal(renewal.commission.reason, 'account_deleted')
  assert.equal(get("SELECT status FROM subscriptions WHERE user_id='pat-p'").status, 'canceled')
  assert.equal(n("SELECT COUNT(*) n FROM subscription_payment_periods WHERE external_payment_id='tx-pat-2'"), 1)

  // Idempotent-ish, and the email is free for a brand-new account.
  assert.equal((await deletePersonAccount(env, 'pat-p')).ok, true)
  run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,created_at) VALUES ('pat-new','pro','pat@example.com','x','x','New Pat',?)", now)
})

test('deletion route: confirm, 409 store shape, acknowledgement, session gone', async () => {
  await user('rt-p', 'pro')
  // #63: the gate is back (clients send the proof now) — rt-p gets a
  // real password and the calls below carry it.
  const rtPw = await hashPassword('route-pw')
  run('UPDATE users SET password_hash=?, password_salt=? WHERE id=?', rtPw.hash, rtPw.salt, 'rt-p')
  sub('sub-rt', 'rt-p', 'pro_monthly', 'apple', future, 'external_id=orig-rt')
  assert.equal((await authRouter.request('http://x/me', req('rt-p', 'DELETE', {}), env)).status, 400)
  const denied = await authRouter.request('http://x/me', req('rt-p', 'DELETE', { confirm: 'DELETE', password: 'route-pw' }), env)
  assert.equal(denied.status, 409)
  const body = await denied.json() as any
  assert.equal(body.code, 'subscription_active')
  assert.equal(body.subscriptions[0].source, 'apple')
  assert.ok(/does not cancel/.test(body.error))
  const ok = await authRouter.request('http://x/me',
    req('rt-p', 'DELETE', { confirm: 'DELETE', password: 'route-pw', acknowledge_subscription: true }), env)
  assert.equal(ok.status, 200)
  assert.equal((await authRouter.request('http://x/me',
    req('rt-p', 'DELETE', { confirm: 'DELETE', password: 'route-pw', acknowledge_subscription: true }), env)).status, 401)
})

test('deletion route p460: affiliate balance + NO acknowledge field still deletes (no 409)', async () => {
  // Claude's Dec 17 catch on p458: the website's Delete account sends
  // only { confirm: 'DELETE' } -- no acknowledge_affiliate_balance and
  // no checkbox. A person with un-withdrawn affiliate money must still
  // be able to delete (Dec 16 behavior) until site + app collect it.
  await user('af-rep', 'representative', 'af@example.com', 'Aff Person')
  const afPw = await hashPassword('route-pw')
  run('UPDATE users SET password_hash=?, password_salt=? WHERE id=?', afPw.hash, afPw.salt, 'af-rep')
  await user('af-pro', 'pro')
  run(`INSERT INTO representatives (user_id,referral_code,status)
       VALUES ('af-rep','AFCODE','active')`)
  run(`INSERT INTO representative_commissions (id,representative_id,service_provider_id,stripe_invoice_id,amount_cents,platform_amount_cents,status)
       VALUES ('cm-af','af-rep','af-pro','in_af',300,999,'available')`)
  const res = await authRouter.request('http://x/me',
    req('af-rep', 'DELETE', { confirm: 'DELETE', password: 'route-pw' }), env)
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.ok(get("SELECT deleted_at FROM users WHERE id='af-rep'").deleted_at)
})

test('deletion: a Stripe cancel failure deletes nothing', async () => {
  await user('sf-p', 'pro')
  run("INSERT INTO subscriptions (id,user_id,plan,status,current_period_end,source,stripe_subscription_id) VALUES ('sub-sf','sf-p','pro_monthly','active',?,'stripe','sub_realsf')", future)
  const res = await deletePersonAccount(env, 'sf-p', {
    cancelStripe: async () => { throw new Error('stripe down') },
  })
  assert.equal(res.ok, false); assert.equal((res as any).status, 502)
  assert.equal((res as any).code, 'stripe_cancel_failed')
  assert.equal(get("SELECT deleted_at, email FROM users WHERE id='sf-p'").deleted_at, null)
  assert.equal(n("SELECT COUNT(*) n FROM sessions WHERE user_id='sf-p'"), 1)
})

test('admin billing: store rail refused, annual kept, role plans only', async () => {
  await user('boss2', 'admin')
  run("INSERT INTO admin_permissions (user_id,title,permissions,is_owner) VALUES ('boss2','Owner','[]',1)")
  await user('ad-apple', 'pro'); await user('ad-annual', 'pro')
  await user('ad-realtor', 'realtor'); await user('ad-expired', 'pro')
  sub('s1', 'ad-apple', 'pro_annual', 'apple', future, 'external_id=orig-ad')
  run("UPDATE subscriptions SET stripe_subscription_id='sub_leftover', cancel_at_period_end=1 WHERE user_id='ad-apple'")
  sub('s2', 'ad-annual', 'pro_annual', 'stripe', future)
  sub('s3', 'ad-realtor', 'realtor_monthly', 'stripe', future)
  sub('s4', 'ad-expired', 'pro_monthly', 'apple', past, 'external_id=orig-old')
  const post = (p: string, b: unknown) => adminRouter.request('http://x' + p, req('boss2', 'POST', b), env)

  for (const [p, b] of [
    ['/subscriptions/ad-apple/cancel', {}],
    ['/subscriptions/ad-apple/resume', {}],
    ['/subscriptions/ad-apple/extend', { days: 30 }],
    ['/subscriptions/ad-apple/change-plan', { plan: 'pro_monthly' }],
    ['/subscriptions/ad-apple/grant', { days: 30 }],
  ] as const) {
    const res = await post(p, b)
    assert.equal(res.status, 409, p)
    assert.equal(((await res.json()) as any).code, 'subscription_store_managed', p)
  }
  const untouched = get("SELECT plan, status, source, stripe_subscription_id FROM subscriptions WHERE user_id='ad-apple'")
  assert.deepEqual({ ...untouched }, { plan: 'pro_annual', status: 'active', source: 'apple', stripe_subscription_id: 'sub_leftover' })

  // Extend keeps the annual plan (it used to map back to monthly).
  assert.equal((await post('/subscriptions/ad-annual/extend', { days: 30 })).status, 200)
  assert.equal(get("SELECT plan FROM subscriptions WHERE user_id='ad-annual'").plan, 'pro_annual')
  // Role-mismatched plans are refused, never silently swapped.
  assert.equal((await post('/subscriptions/ad-realtor/change-plan', { plan: 'pro_monthly' })).status, 400)
  assert.equal((await post('/subscriptions/ad-annual/grant', { days: 30, plan: 'realtor_monthly' })).status, 400)
  assert.equal((await post('/subscriptions/ad-annual/change-plan', { plan: 'pro_monthly' })).status, 200)
  assert.equal((await post('/subscriptions/ad-annual/change-plan', { plan: 'pro_annual' })).status, 200)
  // An ended store row can be granted, and it re-rails off Apple.
  assert.equal((await post('/subscriptions/ad-expired/grant', { days: 30, plan: 'pro_annual' })).status, 200)
  const granted = get("SELECT plan, source, status FROM subscriptions WHERE user_id='ad-expired'")
  assert.deepEqual({ ...granted }, { plan: 'pro_annual', source: 'stripe', status: 'active' })
})

test('fan-out: an expired active row gets no project or Junk It alerts', async () => {
  await user('fo-live', 'pro'); await user('fo-expired', 'pro'); await user('fo-owner', 'homeowner')
  for (const id of ['fo-live', 'fo-expired']) {
    run("INSERT INTO pro_profiles (user_id,business_name,categories,service_area_zip,service_radius_mi,visibility) VALUES (?,?,?,'02903',25,'live')",
      id, id, JSON.stringify(['Plumbing', 'Junk removal']))
    run("INSERT INTO lead_preferences (pro_id,categories) VALUES (?,?)", id, JSON.stringify(['Plumbing']))
    run("INSERT INTO junk_it_pro_preferences (user_id,search_zip,radius_mi,lat,lng,updated_at) VALUES (?,'02903',25,41.82,-71.41,?)", id, now)
  }
  sub('s5', 'fo-live', 'pro_monthly', 'apple', future, 'external_id=orig-live')
  sub('s6', 'fo-expired', 'pro_monthly', 'apple', past, 'external_id=orig-exp')
  // Stripe keys present = live mode, so the subscription gate applies.
  const liveEnv = { ...env, STRIPE_SECRET_KEY: 'sk_test_synthetic' }
  const matched = await matchProsForProject(liveEnv, {
    id: 'fo-proj', owner_id: 'fo-owner', category: 'Plumbing', lat: 41.83, lng: -71.41,
    address: '1 Main St, Providence, RI 02903', budget_min_cents: null, budget_max_cents: null,
  })
  assert.deepEqual(matched.map((m) => m.pro_id), ['fo-live'])
  run(`INSERT INTO junk_it_requests (id,owner_id,status,description,lat,lng,expires_at,pickup_zip)
       VALUES ('fo-junk','fo-owner','active','Couch',41.83,-71.41,?,'02903')`, future)
  const junk = await fanoutJunkItToPros(liveEnv,
    { id: 'fo-junk', owner_id: 'fo-owner', lat: 41.83, lng: -71.41, pickup_zip: '02903' })
  assert.equal(junk.matched, 1)
  assert.equal(n("SELECT COUNT(*) n FROM junk_it_fanout WHERE request_id='fo-junk' AND pro_id='fo-expired'"), 0)
  assert.equal(n("SELECT COUNT(*) n FROM junk_it_fanout WHERE request_id='fo-junk' AND pro_id='fo-live'"), 1)
})

test('blocks: Requests, accept, and the signed-in public lead form', async () => {
  await user('bl-owner', 'homeowner'); await user('bl-realtor', 'realtor')
  run("INSERT INTO realtor_profiles (user_id,brokerage,areas_served,visibility) VALUES ('bl-realtor','Co','[\"Providence, RI\"]','live')")
  sub('s-bl', 'bl-realtor', 'realtor_monthly', 'apple', future)
  run(`INSERT INTO realtor_consult_requests (id,realtor_id,homeowner_id,requested_at,status,interest)
       VALUES ('bl-cr','bl-realtor','bl-owner',?,'pending','buy')`, now)
  run("INSERT INTO blocked_users (blocker_id,blocked_id,created_at) VALUES ('bl-realtor','bl-owner',?)", now)

  const create = await realtorsRouter.request('http://x/realtors/bl-realtor/consult-requests',
    req('bl-owner', 'POST', { interest: 'buy' }), env)
  assert.equal(create.status, 403)
  assert.equal(((await create.json()) as any).code, 'blocked')
  const accept = await realtorsRouter.request('http://x/me/realtor-consult-requests/bl-cr',
    req('bl-realtor', 'PATCH', { status: 'accepted' }), env)
  assert.equal(accept.status, 403)
  const lead = await realtorsRouter.request('http://x/realtors/bl-realtor/leads',
    req('bl-owner', 'POST', { name: 'Bl', contact: 'bl@example.com', intent: 'buying' }), env)
  assert.equal(lead.status, 403)
  assert.equal(n("SELECT COUNT(*) n FROM realtor_leads WHERE realtor_id='bl-realtor'"), 0)
  // Declining still works, and an anonymous lead has no account to check.
  assert.equal((await realtorsRouter.request('http://x/me/realtor-consult-requests/bl-cr',
    req('bl-realtor', 'PATCH', { status: 'declined' }), env)).status, 200)
  assert.equal((await realtorsRouter.request('http://x/realtors/bl-realtor/leads',
    req(null, 'POST', { name: 'Anon', contact: 'a@example.com', intent: 'buying' }), env)).status, 201)
})

test('deletion #81: Pro keeps the customer review, words scrubbed, failed photo delete queued and retried', async () => {
  await user('c81', 'homeowner', 'c81@example.com', 'Cust Eightyone')
  await user('p81', 'pro', 'p81@example.com', 'Pro Eightyone')
  run("UPDATE users SET avatar_key='work/fail81.jpg' WHERE id='c81'")
  run("INSERT INTO media (id,key,owner_id) VALUES ('m81','work/fail81.jpg','c81')")
  run(`INSERT INTO bookings (id,source_type,source_id,homeowner_id,pro_id,amount_cents,status,created_at,updated_at)
       VALUES ('bk81a','quote','q81','c81','p81',10000,'completed',?,?),('bk81b','quote','q81','c81','p81',10000,'completed',?,?)`, now, now, now, now)
  // The customer's review FOR the Pro (must survive) and the Pro's
  // review OF the customer (about the deleted person — must go).
  run("INSERT INTO reviews (id,booking_id,author_id,target_id,direction,rating,comment,is_published) VALUES ('rv81a','bk81a','c81','p81','hw_to_pro',5,'Wonderful work',1)")
  run("INSERT INTO reviews (id,booking_id,author_id,target_id,direction,rating,comment,is_published) VALUES ('rv81b','bk81b','p81','c81','pro_to_hw',4,'Paid on time',1)")
  run("INSERT INTO conversations (id,participant_a,participant_b) VALUES ('cv81','c81','p81')")
  run("INSERT INTO messages (id,conversation_id,sender_id,body) VALUES ('ms81a','cv81','c81','my address is 9 Secret Ln'),('ms81b','cv81','p81','See you Tuesday')")
  run("INSERT INTO reports (id,reporter_id,target_type,target_id,reason) VALUES ('rep81','c81','user','p81','spam in chat')")

  const flakyEnv = {
    ...env,
    MEDIA: {
      delete: async (k: string) => {
        if (k === 'work/fail81.jpg') throw new Error('r2 down')
        r2Deleted.push(k)
      },
    },
  } as any
  const res = await deletePersonAccount(flakyEnv, 'c81')
  assert.equal(res.ok, true)
  if (res.ok) assert.equal(res.files_failed, 1)

  // Gabriel's protection rule: the Pro keeps the review + rating.
  const kept = get("SELECT rating, comment FROM reviews WHERE id='rv81a'")
  assert.equal(kept.rating, 5); assert.equal(kept.comment, 'Wonderful work')
  // Reviews about the deleted person are gone.
  assert.equal(n("SELECT COUNT(*) n FROM reviews WHERE id='rv81b'"), 0)
  // Their chat words are out of the Pro's inbox; the Pro's stay.
  assert.equal(n("SELECT COUNT(*) n FROM messages WHERE id='ms81a'"), 0)
  assert.equal(get("SELECT body FROM messages WHERE id='ms81b'").body, 'See you Tuesday')
  // Their filed report is gone.
  assert.equal(n("SELECT COUNT(*) n FROM reports WHERE id='rep81'"), 0)
  // The failed photo delete is queued for retry, not forgotten.
  const q = get("SELECT attempts FROM media_delete_retries WHERE key='work/fail81.jpg'")
  assert.ok(q); assert.equal(q.attempts, 1)

  // The hourly retry succeeds once R2 is back and clears the queue.
  const out = await processMediaDeleteRetries(env)
  assert.equal(out.deleted, 0) // not due yet (next_try_at is +1h)
  run("UPDATE media_delete_retries SET next_try_at='2000-01-01T00:00:00.000Z' WHERE key='work/fail81.jpg'")
  const out2 = await processMediaDeleteRetries(env)
  assert.equal(out2.deleted, 1)
  assert.equal(n("SELECT COUNT(*) n FROM media_delete_retries WHERE key='work/fail81.jpg'"), 0)
  assert.ok(r2Deleted.includes('work/fail81.jpg'))
})
