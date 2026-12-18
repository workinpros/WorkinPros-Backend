# Production Audit — High Priority (P1) status

Source: WorkinPros Production Readiness Audit (2026-07-30).  
Depends on: `PRODUCTION_AUDIT_P0.md` (Critical complete except SEO1).

| ID | Issue | Status | Notes |
|----|--------|--------|-------|
| S2 | `pp-fallback` secret encrypt | **DONE** | Encrypt requires `SESSION_HMAC_KEY` in non-local. Decrypt still tries legacy fallback + warns. |
| S3 | Media ACL any-auth read | **DONE** | Project/quick_job photos: owner, admin, or eligible pro only. |
| S4 | `GET /leads/:id` ungated | **DONE** | Same distance/trade/verification gates as feed. |
| M3 | `max_distance_mi` unused | **DONE** | Pref distance preferred over profile radius. |
| M4 | Empty prefs = all “matched” | **DONE** | Empty categories → empty matched feed; falls back to profile trades. Pref min budget applied. |
| M5 | Null geo → invisible leads | **DONE** | Projects + Quick Jobs require successful geocode (422). Google ZIP component path. |
| M6 | Quote `available_dates` | **DONE** | Required server-side + date picker on Leads quote form. |
| M10* | Questionnaire server validation | **DONE** | Server catalog + required-field check on create (*was Medium; needed for marketplace quality). |
| P3 | Leads N+1 quotes | **DONE** | `quoteStatsForProjects` + `userRolesByIds`. |
| P4 | Quick Job alert N+1 verify | **DONE** | `listLicensedInsuredProIds` batch. |
| U1 | Owner project photos/Q&A | **DONE** | Owner project page shows photos + questionnaire. |
| AI | Soft-fail / status semantics | **DONE** | No key → `none`; timeout + 1 retry; area-only location; clearer UI states. |
| M9* | Reminder TZ UTC | **DONE** | Job reminders use `America/New_York` civil dates (*High-impact ops reliability). |
| OPS | Health check | **DONE** | D1 + R2 + HMAC + integration flags; 503 if D1/HMAC fail. |
| OPS3 | Nested legacy `pay.js` path | **DONE** | `merge-legacy-public.mjs` flattens `assets/assets/app` → `assets/app`. |

### Deferred High (not in this pass)

| ID | Issue | Why deferred |
|----|--------|--------------|
| S5 | CSP nonces | Large markup/Stripe refactor |
| S6→14 | Durable rate limit (KV/DO) | Infra change |
| P2 | Route lazy-load | App-wide split; risk without dedicated QA |
| U2 | Homeowner Records | New feature surface |
| U3 | i18n completeness | XL |
| U4 | Admin dark mode | Visual polish |
| SEO2 | Sitemap/robots/canonical | Explicitly out of scope this phase |
| OPS1/2 | Live email + Stripe ops | Manual ops checklist (see below) |

### Ops checklist (manual)

- [ ] Confirm Cloudflare Email Sending domain onboarded; `EMAIL_FROM` matches it  
- [ ] Confirm Stripe live keys + webhook `/api/webhooks/stripe` in Dashboard  
- [ ] Re-save admin API keys once so they re-encrypt under `SESSION_HMAC_KEY`  
- [ ] Hit `/api/health` after deploy — expect `ok: true`, `d1: true`, `secrets_hmac: true`
