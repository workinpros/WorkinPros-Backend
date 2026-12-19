# WorkinPros — Production Operations Runbook

> **IN FORCE — Gabriel approved this runbook on Dec 19, 2026 (audit
> #250), swapping in the safe draft prepared Dec 17 (p456). The old
> runbook's section 4 (Deployment) and the git-checkout rollback line
> were DANGEROUS and must never be followed: they caused the Dec 2, 2026
> rollback (see "Never do this" below).**
>
> **Dec 19, 2026 amendment — how the flow has evolved since the draft:**
> the backend's source of truth is now the private GitHub repo
> `workinpros/WorkinPros-Backend` (branch `main`). Deploy copies are
> built FROM THE REPOS: `worker/` + `wrangler.toml` from a fresh
> worktree of backend main, `dist` built fresh from website repo main,
> and the deploy guard (`smoke/guard_branch.sh`) must pass — it proves
> the copy's backend matches backend main exactly and that the website
> branch contains live main. This supersedes §1 steps 1–2 and rule 1's
> "frozen snapshot" wording: the website repo's own `worker/` is still
> NOT the backend source, so the Dec 2 lesson stands. Rule 3 update:
> the p135 gate now lives only on the backend repo branch
> `hold/p135-client-required` (and in the Mac source tree) — it stays
> out of main and out of every deploy copy, verified by grep + the
> guard on every ship. Rule 4 update: the site-loading fallback now
> lives in the backend repo code itself, so a copy built from current
> backend main carries it. §2 update: migrations are applied explicitly
> BY HAND (the named migration file, from the deploy copy, after the
> backup) and verified against the live schema — production does not
> use `wrangler d1 migrations apply`. §5 update: the permanent saved
> smoke test (backend repo `smoke/smoke.py`, run against the new
> production version after every deploy, result saved to
> `smoke/results/`) is the mandatory post-deploy test; the manual list
> in §5 remains a quick spot-check.

Canonical origin: **https://www.workinpros.com**
Worker name: `workinpros` · D1: `propertypros-db` · R2: `propertypros-media`

---

## 0. The five rules that outrank everything else

1. **Production deploys happen ONLY from a Mac deploy copy** — never from
   the Mac source tree directly, and never, ever from a GitHub/website
   checkout. The GitHub repo's `worker/` folder is a frozen, stale
   snapshot; deploying it rolls the live backend back (Dec 2, ~11 hours).
2. **D1 backup first.** No deploy starts until a fresh production dump
   exists in `~/workinpros-backups/` and its off-Mac copy is planned
   (see the backup plan in this batch).
3. **The p135 client-required transaction gate stays OUT of every deploy
   copy.** It lives in the Mac source only (`worker/routes/transactions.ts`
   requires `client_id` on new Buy & Sell deals) until Kev confirms the
   website works with it AND Gabriel approves it separately.
4. **The site-loading fallback must survive.** Deploy copies start from
   the newest known-good copy — today that is `~/deploy-site-choices-dec17`
   (or a newer one that contains it) — OR the loading patch is reapplied
   (`~/workspace/phase2-patches/site-loading-worker/patch_site_loading_worker.py`).
   A deploy copy is correct only if its `wrangler.toml` says
   `not_found_handling = "none"` and its `worker/services/publicRoutes.ts`
   carries the fallback. The Mac source tree says
   `single-page-application` — that is exactly why rule 1 exists.
5. **No production deploy without Gabriel's explicit approval for that
   deploy.** (Website-only fixes Gabriel names are covered by his Dec 16
   live rule; backend deploys and anything outside the named scope are
   not.) Post-deploy smoke test is mandatory — a deploy is not "done"
   until the smoke test passes.

## 1. Build the deploy copy

1. Start from the newest deploy copy that contains the site-loading
   fallback (today: `~/deploy-site-choices-dec17`). Copy it to a fresh
   folder named for the release, e.g. `~/deploy-<thing>-dec17`.
2. **Backend code comes from the Mac source tree**
   (`~/Desktop/WorkinPros-Source-Code/worker/`) — the only true backend —
   copied into the deploy copy, with these two deliberate exceptions:
   - **p135 OUT:** in the deploy copy's `worker/routes/transactions.ts`,
     a new transaction validates `client_id` only when one is supplied
     (the deploy-copy behaviour), it does NOT 400 when it is missing.
   - **Site-loading fallback IN:** keep the deploy copy's
     `worker/services/publicRoutes.ts` and `worker/index.ts` fallback
     code — do not overwrite them with the Mac source versions.
3. **Website `dist` is built fresh from GitHub `main`** of the website
   repo (`~/github-push/repo`) and placed in the deploy copy. Never build
   `dist` from a stale checkout; check the branch and commit first.
4. **Fingerprint check (before deploying):** confirm the freshly built
   `dist` matches what the change is supposed to ship — spot-check that a
   page changed by this release contains the new content and an unchanged
   page matches the live site. If the fingerprint does not match, stop.
5. **Diff check:** diff the deploy copy's `worker/` against the previous
   production deploy copy. The only differences should be (a) this
   release's intended backend changes, (b) p135 held out, (c) the
   site-loading fallback. Any other difference = stop and explain it.

## 2. Migrations

- Migrations are **never** a silent side effect of deploying. The old
  runbook's `wrangler deploy` flow applied them automatically — that line
  is deleted on purpose.
- A migration ships only when it is named in the release, reviewed, and
  Gabriel has approved the deploy. Apply it explicitly, from the deploy
  copy, AFTER the section-3 backup:
  `npx wrangler d1 migrations apply propertypros-db --remote`
  and record which migration numbers landed in the release note.
- Never reverse-apply a migration. Fix forward with a new migration.

## 3. Backup before deploy (mandatory)

```bash
cd <deploy copy>
npx wrangler d1 export propertypros-db --remote \
  --output=~/workinpros-backups/prod-d1-$(date +%Y-%m-%d-%H%M)-pre-<release>.sql
ls -la ~/workinpros-backups/ | tail -3   # confirm the file exists and is non-trivial in size
```

Then run the off-Mac backup copy step from the backup plan
(`backup_offmac.sh --run`) so this dump does not exist only on the Mac.

## 4. Deploy

```bash
cd <deploy copy>          # NOT the Mac source tree, NOT a GitHub checkout
npx wrangler deploy
```

- No `npm run build:ci`, no `cf:deploy`, no `git checkout <sha>` —
  those belong to the old, dangerous runbook.
- TestFlight builds are a separate flow (Gabriel's own script in his
  Terminal) and are not part of this runbook.

## 5. Post-deploy smoke test (mandatory, in this order)

1. `curl https://www.workinpros.com/api/health` → `ok: true`,
   `launch_ready: true`.
2. Synthetic notification round-trip with a test session: insert a
   notification → DELETE returns 200 → confirm it is gone; mark-unread
   works. (A 401/403 probe proves nothing about a route existing.)
3. Realtor calendar endpoint returns 200.
4. Spot-check `/`, `/how-it-works`, `/robots.txt`, `/sitemap.xml` load.
5. Admin login + Approvals tab loads.
6. If any step fails: go to Rollback. Do not "watch it for a while."

## 6. Rollback

**Named rollback for every release: the previous Cloudflare Worker
deployment + the pre-deploy D1 dump from section 3.**

1. **Worker code:** Cloudflare Dashboard → Workers & Pages → `workinpros`
   → Deployments → roll back to the deployment that was live immediately
   before this release (note its version ID in the release note BEFORE
   deploying). A Worker rollback does not touch the database.
2. **Database:** migrations are not reversed. If the release's migration
   itself is the problem, fix forward with a new migration. Restoring the
   section-3 dump is the last resort and follows section 7 — into a fresh
   database, never over the live one — with Gabriel's explicit go.
3. **Stripe:** if live keys are wrong, replace the secrets immediately;
   billing endpoints return 503 until fixed (by design).
4. **DNS:** if the domain is mis-pointed, restore the previous Worker
   custom-domain / DNS records in Cloudflare.

## 7. Restore (rewritten — the old text poured a dump over the live DB)

1. Create a **new, scratch D1 database** (Cloudflare dashboard or
   `wrangler d1 create workinpros-restore-check`). Never import a dump
   into `propertypros-db` itself: the dump's CREATE TABLEs collide with
   the live schema and a half-finished import leaves the live database
   in a mixed state.
2. Import the dump into the scratch database:
   `npx wrangler d1 execute workinpros-restore-check --remote --file=<dump.sql>`
3. Verify the scratch copy: row counts on `users`, `projects`,
   `bookings`; `/api/services` shape if pointed at a staging Worker.
4. Only with Gabriel's explicit go, and a fresh backup of the current
   live database first, swap production to the restored data (D1 Time
   Travel / point-in-time restore is preferred over dump import when the
   window allows).
5. **R2 media:** there is no R2 dump in the current backup set — see the
   backup plan in this batch (media inventory from the D1 `media` table
   + an off-Cloudflare copy is a decision still owed). A D1 restore alone
   does not bring back deleted photos.

## 8. Monitoring (kept from the old runbook — this part was fine)

1. Workers → `workinpros` → Logs / Observability: Workers Logs on.
2. Alert on `api.uncaught`, `client.error`, `[email] NOT SENT` /
   `[email] send failed`.
3. `/api/health` checked every 1–5 minutes (UptimeRobot, Better Stack,
   or Cloudflare Health Checks).
4. SPA crashes POST to `/api/analytics/client-error` with the release tag
   from `<meta name="workinpros-release">` — filter logs by it after a
   deploy.

## Never do this (the Dec 2 list)

- Never `wrangler deploy` from `~/github-push/repo` or any website
  checkout — its `worker/` is a frozen snapshot (Dec 2: the production
  backend silently rolled back ~11 hours; no data lost, by luck).
- Never deploy the Mac source tree as-is: it contains held p135 and the
  `single-page-application` fallback that loses the site-loading fix.
- Never let a deploy apply migrations as a side effect.
- Never import a backup dump over the live database.
- Never treat a 401/403 smoke probe as proof a route exists.
