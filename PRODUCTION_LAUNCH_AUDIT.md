# WorkinPros — Production Launch Audit

**Date:** 2026-07-30  
**Scope:** Full readiness review after P0–P4. No new features; readiness fixes only.  
**Build:** `npm run type-check` + `npm run build` — **PASS** (post-fix)

---

## Launch decision

# NOT READY

WorkinPros is **code-ready for a controlled soft launch** after the fixes in this audit, but **must not open to real paying users** until the ops blockers below are cleared.

---

## Readiness scores (/100)

| Area | Score | Notes |
|------|------:|-------|
| **Overall** | **72** | Strong marketplace core; blocked by production ops + residual trust/privacy polish |
| **Security** | **78** | P0 intact; media ACL + login-gate gaps fixed this audit; CSP/rate-limit durability remain |
| **Performance** | **80** | Route lazy-load, indexes (0039), query caps — good for early scale |
| **UX** | **76** | Core flows solid; messaging not live-updating; pro review UI incomplete |
| **SEO** | **82** | robots/sitemap/static marketing + schema (P4); domain not cut over |
| **Accessibility** | **74** | P2 touch/labels largely done; pay panel dialog semantics still weak |
| **Scalability** | **70** | Fine for early users; in-memory rate limits and cron fan-out need watching |

---

## Phase 1 — Regression (role flows)

| Flow | Homeowner | Pro | Realtor | Admin |
|------|-----------|-----|---------|-------|
| Signup / login / logout | OK | OK | OK | OK (password portal) |
| Password reset | OK* | OK* | OK* | OK* |
| Profile | OK | OK | OK | N/A |
| Project / leads | OK | OK | OK (clients) | Approvals OK |
| Questionnaire / address / trade | OK | — | OK | — |
| Matching / lead delivery | PARTIAL (pull leads) | OK | Preferred notify | — |
| Messaging | OK† | OK† | OK† | — |
| Quotes / booking | OK | OK | Via projects | — |
| Notifications | OK | OK | OK | Alerts |
| Reviews | OK (UI) | PARTIAL (API, no pro UI) | Blocked correctly | — |
| Pay-in-messages (P2P) | OK | OK | — | — |
| Stripe subscriptions | RISK‡ | RISK‡ | RISK‡ | Keys admin |
| Settings / 2FA | OK | OK | OK | — |
| Account deletion | OK (API + UI added) | OK | OK | — |

\* Depends on live Email Sending.  
† No live polling (navigate/reload to refresh).  
‡ Committed Stripe publishable key is still **test** mode.

**P0 regressions checked:** atomic quote accept / bid award, realtor review pollution block, booking payment always unpaid, demo/temp production scrub — **still present**.

---

## Phase 2 — Security recheck

### Fixed this audit (required for readiness)

| # | Problem | Risk | Solution | Verification |
|---|---------|------|----------|--------------|
| L1 | `photo_keys` accepted without ownership check | Pros could read private media if key attached to open project | `assertOwnedMediaKeys` on project create/patch + quick jobs | Type-check pass; reject foreign keys with 400 |
| L2 | Google OAuth / 2FA skipped demo/temp/deactivated gates | Deactivated/demo users could mint sessions | Shared `assertAccountMayLogin` on password, 2FA, Google | Code path parity with password login |
| L3 | `stubBillingMode` treated any non-`sk_live` as verified | Production with `sk_test` auto-verified pros/realtors | Stub only when `WORKER_ENV !== production` | Production always requires real verification |
| L4 | Verification / logo / banner keys not ownership-checked | Integrity / ACL confusion | Ownership checks on pro + realtor verification + brand media | 400 on foreign keys |
| L5 | `admin-login.sql` shipped plaintext admin password | Credential leak / accidental remote seed | File neutralized to no-op notice | File contains no password |
| L6 | Account deletion API had no UI | Users cannot self-serve deactivate | Settings → Delete account | Build includes Settings delete form |
| L7 | Geo suggest/zip unrate-limited | Maps quota burn | 60/min rate limits | Middleware attached |

### Remaining security (not launch blockers if ops is careful)

| Severity | Item |
|----------|------|
| MEDIUM | In-memory rate limits (per isolate) |
| MEDIUM | Open homeowner→pro cold messaging (spam surface) |
| MEDIUM | CSP `'unsafe-inline'` |
| MEDIUM | Legacy `pp-fallback` decrypt still accepted for old admin keys |
| LOW | Public health exposes integration booleans |
| LOW | Webhook timestamp skew not enforced |

---

## Phase 3 — Database

- Migrations: `0001`–`0039` (39 files; no `0017`; duplicate `0029_*` filenames — OK for D1 filename tracking).
- Latest: `0039_perf_indexes.sql` — confirm applied on **remote** before scale.
- Destructive historical migrations (`0028` users rebuild, subscription drops) — do **not** re-run casually on prod.
- Legacy tables still present (Connect, booking_payments, payment_claims) but API surface retired (410 / no-op). Safe to leave until a cleanup migration is planned.
- **Action:** `wrangler d1 migrations list propertypros-db --remote` and apply pending (esp. 0039).
- **Action:** If `workinpros@gmail.com` was ever seeded from old `admin-login.sql`, rotate/deactivate that account in prod D1.

---

## Phase 4 — Error handling

| Area | Status |
|------|--------|
| API / form validation | Generally toast + JSON errors |
| Geocode / questionnaire | Surfaced (422/400) |
| AI summary | Soft-fail states on Leads |
| Uploads | Toast + structured errors |
| Email when unbound | Stub logs; forgot-password still returns ok — **ops RISK** |
| Stripe without live keys | Stub/demo billing paths |
| Silent `.catch(() => {})` | Still present on some badge/prefs loads — non-blocking |
| Cron failures | Isolated try/catch + structured logs |

---

## Phase 5 — Mobile / a11y

- P2 touch targets, nav lock, messages back control, login tabs: **done**.
- Residual: messages no polling; pay panel not a proper dialog; dense admin/calendar cells.
- **Verdict:** Acceptable for launch UX; not a hard blocker.

---

## Phase 6 — Production configuration (BLOCKERS)

| Item | Current | Required |
|------|---------|----------|
| Domain | `*.workers.dev` live; SEO assumes `workinpros.com` | Attach custom domain |
| `PUBLIC_ORIGIN` | workers.dev | `https://workinpros.com` after DNS |
| `EMAIL_FROM` | `noreply@propertyprosco.com` | Verified WorkinPros sender |
| Email Sending | Must be confirmed live | Or signup/reset/2FA fail silently |
| Stripe | `pk_test_…` in `wrangler.toml` | Live `pk_live` + secrets `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` |
| `WORKER_ENV` | `production` | Keep |
| D1 / R2 / cron | Configured hourly | Confirm 0039 + cron healthy |
| Analytics / error tracking | Not productized | Add before or immediately after launch (Sentry or CF) |
| Backups | D1 snapshots / ops process unclear | Document restore path |

---

## Phase 7 — Development leftovers

| Item | Action taken / remaining |
|------|--------------------------|
| `admin-login.sql` credentials | **Removed** (file neutralized) |
| Demo/temp login blocks + cron scrub | Present (P0) |
| Escrow/Connect routes | Retired (410); tables remain |
| `public-legacy/` prototypes | Unused by main deploy — archive later |
| Dual `wrangler.vv.toml` | Footgun — clarify ownership before freeze |
| Dead `payouts.ts` stubs | Safe leftover; delete in polish pass |

---

## Phase 8 — Launch checklist

### Technical
- [ ] Deploy latest build (includes L1–L7 fixes)
- [ ] `wrangler d1 migrations list/apply --remote` (confirm through 0039)
- [ ] `ALLOW_REMOTE_DEMO_SEED=1 npm run db:scrub:demo:remote`
- [ ] Rotate any account created from old `admin-login.sql`
- [ ] Re-save admin integration secrets under live `SESSION_HMAC_KEY` (drop `pp-fallback` dependence)

### DNS / domain
- [ ] Point `workinpros.com` (+ `www`) to Cloudflare Worker
- [ ] Set `PUBLIC_ORIGIN=https://workinpros.com`
- [ ] Verify TLS and redirects

### Email
- [ ] Cloudflare Email Sending (or provider) live
- [ ] `EMAIL_FROM` on verified domain
- [ ] Test: signup code, password reset, 2FA email

### Stripe
- [ ] Live secret + publishable keys
- [ ] Webhook endpoint + `STRIPE_WEBHOOK_SECRET`
- [ ] Test subscribe / customer portal / cancel for pro + realtor

### SEO
- [ ] Deploy robots.txt + sitemap.xml
- [ ] Submit sitemap in Google Search Console + Bing
- [ ] Rich Results test: `/`, `/how-it-works`, `/pricing`, sample `/pro/:id`

### Analytics / monitoring
- [ ] Error tracking (Worker + frontend)
- [ ] Uptime check on `/api/health`
- [ ] Cron success logs reviewed for 24h

### User testing (smoke)
- [ ] Homeowner: signup → post project → receive quote → message → P2P pay links → review
- [ ] Pro: signup → subscribe → verification submit → lead → quote → schedule
- [ ] Realtor: signup → verify → client → post → referral
- [ ] Admin: approvals + keys
- [ ] Account delete from Settings
- [ ] Mobile smoke (iOS Safari + Android Chrome)

### Rollback plan
1. `wrangler rollback` (or redeploy last known-good Worker version).
2. Do **not** re-run destructive migrations backward; fix forward with a new migration if schema changed.
3. If Stripe misconfigured: set secret to empty / disable checkout in admin and communicate outage.
4. Keep D1 backup/export before any scrub or admin mass action.

---

## Remaining blockers (exact)

1. **Stripe still in test mode** in production Worker config — no real subscription revenue / live billing.
2. **Custom domain + `PUBLIC_ORIGIN` not cut over** — emails, redirects, SEO canonicals disagree with live host.
3. **Email delivery not confirmed production-ready** — signup codes, reset, 2FA depend on it.
4. **Remote migration/scrub confirmation** — ops must verify 0039 applied and demos scrubbed on prod D1.
5. **No error tracking / backup runbook documented** — acceptable for private beta only; required before public launch marketing.

---

## Recommended fixes (priority)

### Before public launch (must)
1. Live Stripe + webhook  
2. Domain + `PUBLIC_ORIGIN` + `EMAIL_FROM`  
3. Prove email end-to-end  
4. Remote migrations + demo scrub + admin credential rotation  

### Soft-launch acceptable (should)
5. Pro pending-review UI  
6. Durable rate limiting (KV/Durable Object)  
7. Tighten cold-message policy or add spam limits  
8. Message polling or SSE  

### Post-launch polish
9. CSP nonces  
10. Drop unused escrow tables after data audit  
11. City×trade SEO pages  
12. Expand i18n beyond header/footer  

---

## Fixes shipped in this audit

Documented above as L1–L7. Files touched:

- `worker/db/queries.ts` — `assertOwnedMediaKeys`, stub billing gate  
- `worker/routes/projects.ts`, `quickjobs.ts`, `pros.ts`, `realtors.ts`, `auth.ts`  
- `worker/db/admin-login.sql` — neutralized  
- `frontend/src/app/pages/SettingsPage.tsx` — delete account UI  

---

## Final verdict

**NOT READY** for open public launch with real customers and live payments.

**READY for private/staging soft launch** once blockers 1–4 are completed and smoke tests pass on the production Worker.

Re-score target after ops checklist: overall **≥ 88** → **READY**.
