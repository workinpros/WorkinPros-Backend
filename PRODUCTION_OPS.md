# WorkinPros — Production Operations Runbook

Canonical origin: **https://www.workinpros.com**
Worker name: `workinpros`  
D1: `propertypros-db`  
R2: `propertypros-media`

---

## 1. Error monitoring (recommended setup)

WorkinPros does not ship a third-party APM SDK. Use Cloudflare-native tooling first:

### Cloudflare (required minimum)
1. **Workers → workinpros → Logs / Observability** — enable Workers Logs.
2. Alert on `api.uncaught`, `client.error`, and `[email] NOT SENT` / `[email] send failed` in log search.
3. Hit `/api/health` every 1–5 minutes (UptimeRobot, Better Stack, or Cloudflare Health Checks).
   - `ok: true` = D1 + SESSION_HMAC_KEY healthy.
   - `launch_ready: true` = also Stripe live + email configured (production).
4. SPA crashes POST to `/api/analytics/client-error` with `release` from
   `<meta name="workinpros-release">` — filter logs by that release tag after deploys.
5. Conversion funnels land as `analytics.event` (signup → onboarding → project → quote →
   booking / subscribe). Admin → Analytics also persists allowed events in D1.

### Optional (recommended within 7 days of launch)
| Tool | Purpose |
|------|---------|
| **Sentry** (Worker + frontend) | Exception tracking with richer stack grouping |
| **Cloudflare Analytics** | Traffic / status codes |
| **Stripe Dashboard → Developers → Webhooks** | Failed delivery retries |

Frontend already reports `window.onerror` / unhandled rejections / React error boundary to
Workers Logs. Add Sentry only after a DSN is provisioned.

---

## 2. Backup procedure

### D1 (database)
```bash
# Export a point-in-time SQL dump (run from repo root)
npx wrangler d1 export propertypros-db --remote --output=backups/d1-$(date +%Y%m%d-%H%M%S).sql
```

- Schedule: **daily** (or before every deploy that touches schema).
- Store dumps off-account (encrypted S3/Drive) for 30 days minimum.
- Cloudflare also retains D1 Time Travel / bookmarks for short windows — do not rely on that alone.

### R2 (media)
```bash
# List / sync critical prefixes if needed (requires R2 API token)
npx wrangler r2 object list propertypros-media
```
- R2 versioning: enable in dashboard if available on the plan.
- Before mass deletes, export object inventory.

### Secrets
- Keep a sealed record of which secrets exist (`wrangler secret list`) — **never** store secret values in git.
- Rotate `SESSION_HMAC_KEY` only with a planned re-encrypt of Admin API keys.

---

## 3. Restore procedure

### D1 restore from SQL export
1. Create a temporary D1 database or restore into a staging DB first.
2. Import:
   ```bash
   npx wrangler d1 execute propertypros-db --remote --file=backups/d1-YYYYMMDD.sql
   ```
3. Re-run pending migrations if the dump predates latest migration:
   ```bash
   npx wrangler d1 migrations apply propertypros-db --remote
   ```
4. Smoke-test `/api/health` and admin login.

### R2
- Re-upload from backup inventory or recover via R2 versioning.
- Media keys in D1 must still resolve; orphaned DB rows are safer than broken URLs.

### Wrong-account / wrong-Worker deploy
- Confirm `wrangler.toml` `account_id`, `database_id`, and Worker `name = "workinpros"`.
- Redeploy last good version (see Rollback).

---

## 4. Deployment

```bash
npm run build:ci
npx wrangler d1 migrations apply propertypros-db --remote
npx wrangler deploy
```

Or: `npm run cf:deploy` (migrations + deploy).

Post-deploy:
1. `curl https://www.workinpros.com/api/health` → `ok` and eventually `launch_ready`
2. Spot-check `/`, `/how-it-works`, `/robots.txt`, `/sitemap.xml`
3. Admin login + Approvals tab loads

---

## 5. Rollback

1. **Worker code:** Cloudflare Dashboard → Workers → workinpros → Deployments → **Rollback** to previous version  
   or redeploy a known-good git SHA: `git checkout <sha> && npm run cf:deploy`
2. **Do not** reverse-apply destructive SQL migrations. Fix forward with a new migration.
3. **Stripe:** If live keys are wrong, remove/replace secrets immediately; billing endpoints return 503 until fixed (by design).
4. **DNS:** If domain mis-pointed, restore previous Worker custom-domain / DNS records in Cloudflare.

---

## 6. Incident response (short)

| Symptom | First checks | Action |
|---------|--------------|--------|
| Site 5xx | `/api/health`, Workers logs | Rollback Worker if deploy-related |
| Login / signup codes fail | `email_binding`, `email_from`, Email Sending domain | Fix EMAIL_FROM / onboard domain |
| Subscribe fails | `stripe_mode`, `stripe_error` on health | Set `sk_live_` / `pk_live_` / webhook secret |
| Images 403 | R2 binding, media ACL | Check MEDIA binding + file ownership |
| D1 errors | health `d1` | Check account/DB id; restore from backup if corrupt |

Severity:
- **P0** — auth down, payments charging wrong mode, data loss → page status + rollback within 15m
- **P1** — email down, billing 503 → fix secrets same day
- **P2** — SEO/CDN → next business day

---

## 7. Environment recovery checklist

- [ ] `WORKER_ENV=production`
- [ ] `PUBLIC_ORIGIN=https://www.workinpros.com`
- [ ] `EMAIL_FROM=noreply@workinpros.com` (domain onboarded)
- [ ] `SESSION_HMAC_KEY` secret set
- [ ] Admin → API keys: `STRIPE_SECRET_KEY` = `sk_live_…` (not wrangler)
- [ ] Admin → API keys: `STRIPE_PUBLISHABLE_KEY` = `pk_live_…`
- [ ] Admin → API keys: `STRIPE_WEBHOOK_SECRET` = `whsec_…`
- [ ] `/api/health` shows `stripe_secret_kind: "live"` (keys overlay from Admin)
- [ ] Custom domain attached to Worker
- [ ] Google OAuth redirect: `https://www.workinpros.com/api/auth/google/callback`
- [ ] Stripe webhook URL: `https://www.workinpros.com/api/webhooks/stripe`
- [ ] Migrations applied (`wrangler d1 migrations list --remote` → none pending)
- [ ] Demo scrub verified (`active_demos = 0`)

## 8. Launch-hardening checks (2026-08-11)

- Migrations must be current through `0051_legal_acceptance.sql`.
- The owner admin is `montyvillmix99@gmail.com`; after migration `0049`, use
  `/forgot-password?portal=admin` to establish a private password. Never restore the
  retired shared credential. Confirm old sessions no longer work.
- Remove `BOOTSTRAP_SECRET` after confirming owner recovery. Keep
  `SESSION_HMAC_KEY`; rotating it requires re-encrypting managed integration keys.
- The service-pro **Profile Verified** badge confirms only name, business name, and
  phone. It never gates trades/leads and never represents a license, insurance,
  identity, background, or workmanship check. Realtor license review is separate.
- Before broad commercial launch, have qualified counsel approve Terms and Privacy.
- Run `npm run type-check`, `npm run test:security`, both production dependency
  audits, a D1 export, and the full role/billing/email smoke test before each launch.

## 9. Human gates still required (cannot be finished in code)

### Owner admin password reset
1. Inbox for **montyvillmix99@gmail.com** — open the latest WorkinPros reset email
   (request again at https://www.workinpros.com/forgot-password?portal=admin if needed).
2. Set a unique password; store it in your password manager only.
3. Confirm you can sign in at `/admin` and that any old shared credential fails.
4. After recovery, remove `BOOTSTRAP_SECRET` from Worker secrets if still present.

### Attorney approval (Terms & Privacy)
1. Send counsel the live pages:
   - https://www.workinpros.com/terms
   - https://www.workinpros.com/privacy
2. Ask them to review marketplace liability, verification disclaimers, payment/subscription
   language, account closure, and cookie/analytics consent.
3. Track approval date and counsel name offline; if copy must change, update
   `frontend/src/lib/i18n/bundles/legal.ts` (and bump `legal_acceptance` if required).
4. Do not market “licensed / insured / background-checked” beyond what the product actually verifies.
