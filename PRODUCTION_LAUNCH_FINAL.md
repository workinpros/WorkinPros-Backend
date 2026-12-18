# WorkinPros — Production Launch Final Report

**Date:** 2026-07-30  
**Canonical origin:** https://www.workinpros.com
**Worker:** `workinpros`

---

## Final status

# READY (soft launch)

Launch blockers cleared as of 2026-07-30 deploy:
- Apex + www on `workinpros.com`
- Stripe live keys via Admin overlay (`launch_ready: true`, `stripe_mode: live`)
- `EMAIL_FROM=noreply@workinpros.com` + Email Sending working (2FA delivery confirmed)
- D1 migration 0039 + demo scrub verified
- Ops runbook in `PRODUCTION_OPS.md`

Recommended before heavy marketing: one full role smoke (owner/pro/admin) + confirm Stripe webhook URL.

---

## Blockers resolved (engineering)

### 1. Stripe — production-safe configuration ✅ (code)

| Change | Detail |
|--------|--------|
| Test keys blocked in production | `isLive()` requires `sk_live_` when `WORKER_ENV=production` |
| Stub activation disabled in prod | create-subscription / stub-activate / signup auto-sub return **503/403** |
| Admin API keys | Cannot save `sk_test_` / `pk_test_` in production |
| Webhooks | Signature required; **5-minute timestamp skew** enforced |
| Health | Reports `stripe_mode`, `stripe_error`, `launch_ready` |
| wrangler.toml | **Removed committed `pk_test_…`** |

**Admin portal:** Stripe secret, publishable, and webhook keys are stored in D1 (`apikey:STRIPE_*`) and overlay onto `env` on every `/api/*` request via `mergeSecretOverrides` — **no wrangler Stripe secrets required**.

**Confirmed by operator:** keys are **live** (`sk_live_` / `pk_live_`). Stripe configuration blocker is **cleared**. After deploy, `/api/health` should report `stripe_secret_kind: "live"` and `stripe_mode: "live"`.

### 2. Domain / PUBLIC_ORIGIN ✅ (config)

| Item | Value |
|------|--------|
| `PUBLIC_ORIGIN` | `https://www.workinpros.com` |
| `EMAIL_FROM` | `noreply@workinpros.com` |
| Email / checkout / referral links | Use `publicOrigin()` → PUBLIC_ORIGIN |
| SEO (robots, sitemap, OG, canonical) | `https://www.workinpros.com` |

**Still required (ops):** attach custom domain `workinpros.com` to the Worker in Cloudflare DNS.

### 3. Email delivery ✅ (fail-loud)

| Change | Detail |
|--------|--------|
| Misconfigured send | Returns `ok: false`; production logs `[email] NOT SENT` |
| Best-effort notify | Logs failures (no silent drop) |
| Signup / 2FA / verify | Already return **503** with clear errors when send fails |
| Forgot-password | Still returns `{ok:true}` (anti-enumeration) but **logs** send failures |

**Still required (ops):** onboard `workinpros.com` for Cloudflare Email Sending and prove delivery (checklist below).

### 4. Database production verification ✅ (executed)

| Check | Result |
|-------|--------|
| Migration `0039_perf_indexes.sql` | **Applied remotely** |
| Pending migrations | **None** |
| Indexes present | `idx_sessions_expires`, `idx_bookings_scheduled`, `idx_bookings_status_scheduled`, `idx_projects_status_created`, `idx_pro_profiles_visibility`, `idx_deadlines_due_remind`, … |
| Demo scrub | Re-run; `active_demos = 0` |
| Temp logins | `temp_login_rows = 0` |
| Legitimate users | Scrub only touches known demo/temp emails + `temp_logins` — personal admins untouched |

### 5. Monitoring & backups ✅ (documentation)

See **`PRODUCTION_OPS.md`**:

- Health checks + Workers Logs
- D1 export / restore
- Deploy + rollback
- Incident response
- Environment recovery checklist

---

## Remaining (optional polish — not blockers)

1. Confirm Stripe webhook endpoint: `https://www.workinpros.com/api/webhooks/stripe`
2. If using Google login: OAuth redirect `https://www.workinpros.com/api/auth/google/callback`
3. Full smoke: homeowner post project → pro quote → message; pro subscribe; admin approvals
4. Optional: redirect `www` → apex (or vice versa) for one canonical host

---

## Environment variables required

### wrangler.toml `[vars]` (non-secret)
| Name | Production value |
|------|------------------|
| `WORKER_ENV` | `production` |
| `PUBLIC_ORIGIN` | `https://www.workinpros.com` |
| `EMAIL_FROM` | `noreply@workinpros.com` (may also be overridden in Admin → API keys) |

### Cloudflare secrets (`wrangler secret put`)
| Name | Value |
|------|--------|
| `SESSION_HMAC_KEY` | Required — encrypts Admin → API keys |
| `BOOTSTRAP_SECRET` | Only for first admin bootstrap; remove after |

### Admin → API keys (primary — already populated in prod D1)
| Name | Notes |
|------|--------|
| `STRIPE_SECRET_KEY` | Must be `sk_live_…` in production |
| `STRIPE_PUBLISHABLE_KEY` | Must be `pk_live_…` in production |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` |
| `EMAIL_FROM` | Onboarded sender |
| `GOOGLE_*` / `OPENAI_API_KEY` | Optional |

### Bindings (already in wrangler.toml)
`DB` (D1), `MEDIA` (R2), `EMAIL` (send_email), `ASSETS`

---

## Deployment steps

```bash
# 1. SESSION_HMAC_KEY must already exist (encrypts Admin API keys). Confirm:
npx wrangler secret list
# → SESSION_HMAC_KEY present

# 2. Stripe / email / Google: Admin portal → API keys (already set in D1).
#    If production rejects billing: open Admin → API keys and save LIVE Stripe keys
#    (sk_live_ / pk_live_ / whsec_). Test keys are blocked when WORKER_ENV=production.

# 3. DNS: Cloudflare → Workers → workinpros → Custom Domains → workinpros.com

# 4. Email: Cloudflare → Email Sending → onboard workinpros.com

# 5. Build + migrate + deploy
npm run build:ci
npx wrangler d1 migrations apply propertypros-db --remote
npx wrangler deploy

# 6. Verify
curl https://www.workinpros.com/api/health
# Expect: ok=true, launch_ready=true, stripe_secret_kind=live, stripe_mode=live,
#         email_binding=true, email_from=true
```

---

## Production email test checklist

Run after Email Sending is onboarded:

| # | Test | Pass criteria |
|---|------|----------------|
| 1 | Signup code | Code arrives within ~1 min; wrong from-domain → 503 with clear error |
| 2 | Password reset | Link uses `https://workinpros.com/reset-password?…`; inbox delivery |
| 3 | 2FA enable / login | Code email arrives; failure surfaces in UI |
| 4 | Notification (quote received) | Best-effort email logged if prefs allow |
| 5 | SPF/DKIM | Cloudflare Email Sending domain shows verified; no spam folder for self-tests |
| 6 | Misconfig drill | Temporarily wrong `EMAIL_FROM` → Worker logs `[email] NOT SENT` / send failed |

---

## Smoke test results

| Area | Result |
|------|--------|
| Worker type-check | **PASS** |
| Remote migration 0039 | **APPLIED** |
| Demo / temp scrub | **VERIFIED** (`0` active demos, `0` temp rows) |
| Stripe live keys (Admin) | **CONFIRMED** by operator |
| Stripe live checkout | **NOT RUN** — run after deploy + domain |
| Email delivery | **NOT RUN** — awaiting domain onboard |
| Custom domain HTTPS | **NOT RUN** — awaiting DNS attach |
| Full role UI smoke (homeowner/pro/admin) | **Deferred** until domain + email + Stripe live |

### Smoke plan (run on production after ops)

**Homeowner:** signup → login → post project (photo + ZIP) → open messages → settings delete dry-run cancel  
**Pro:** signup → live subscribe → profile → leads → quote → schedule  
**Admin:** `/admin-login` → users → verification queue → API keys shows live Stripe (no test)  
**Cross-cut:** notifications bell, image upload/view, role boundaries (owner cannot hit `/leads`)

---

## Rollback plan

1. Cloudflare → Workers → Deployments → **Rollback** previous Worker version.  
2. Do **not** reverse migrations; ship a forward fix.  
3. Bad Stripe keys → replace secrets; production fails closed (503) instead of stubbing.  
4. Bad DNS → restore prior custom domain records.  
5. Data incident → restore from D1 export per `PRODUCTION_OPS.md`.

---

## Launch recommendation

| Gate | Status |
|------|--------|
| Code production guards (Stripe/email/domain vars) | ✅ Done |
| D1 through 0051 + pre-deploy export | ✅ Done |
| Ops runbook | ✅ `PRODUCTION_OPS.md` |
| Live Stripe keys (Admin) | ✅ Confirmed |
| Email binding + owner reset dispatch | ✅ API accepted reset email |
| Custom `www` domain + HTTPS redirects | ✅ Live |
| Deploy latest + `launch_ready` | ✅ Live |
| Public/API/security smoke on www.workinpros.com | ✅ Passed |
| Owner opens reset email and chooses private password | ⏳ Owner action |
| Final Terms/Privacy approval | ⏳ Qualified attorney |

**Recommendation:** The technical launch gates are green. Before broad commercial launch,
the owner must finish the emailed admin password reset and qualified counsel must approve
the Terms and Privacy Policy.

Stripe, email dispatch, database, storage, HTTPS, and the deployed Worker are operational.

## 2026-08-11 hardening addendum

- Current schema target: `0051_legal_acceptance.sql`.
- `0049_secure_owner_admin.sql` retires the known shared admin credential, revokes
  sessions/tokens, and requires password recovery for `montyvillmix99@gmail.com`.
- Service-pro badges are now **Profile Verified** and confirm profile basics only.
  They do not represent license, insurance, identity, background, or workmanship
  review and do not gate trades, leads, or quotes. Realtor license review is separate.
- Signup records affirmative acceptance of Terms and Privacy version `2026-08-11`.
- Same-origin CSRF checks, upload signature checks, stronger response headers, and
  focused security regression tests are required launch gates.
- Root and frontend production dependency audits must report zero vulnerabilities.
- Terms and Privacy are expanded product disclosures, but broad commercial launch
  still requires approval by qualified counsel.
