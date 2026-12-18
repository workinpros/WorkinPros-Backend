# Production smoke test — the permanent one

**Hard rule (Gabriel, Dec 18 2026): no production deploy is done until
this test has run against the new version and passed, with its result
file saved under `smoke/results/`. If the test cannot run, the deploy
waits.**

One script, the same every time: `smoke.py`. It replaces the old
per-deploy rewritten harnesses (Dec 14 – Dec 18 2026), which kept
getting lost and drifting.

## Run it

On Gabriel's Mac, from the deploy copy for the release (it must contain
`wrangler.toml` + `node_modules`, like every deploy copy):

```bash
cd <deploy-copy>
python3 /path/to/WorkinPros-Backend/smoke/smoke.py \
  --deploy-dir "$PWD" --confirm-production --sha <website-or-backend-sha>
```

Or, from a checkout of this repo after `npm ci`, just:

```bash
python3 smoke/smoke.py --confirm-production --sha <sha>
```

Exit codes: `0` all checks passed and cleanup verified clean ·
`1` a check failed · `2` refused (no `--confirm-production`) ·
`3` cleanup left rows behind (the output names the run id; clear it
with `python3 smoke/smoke.py --cleanup <run_id> --confirm-production`).

## Secrets

**None in these files, ever.** The script needs no passwords or keys:
it creates its synthetic users and sessions directly in D1 through the
deploy copy's wrangler (the Mac's own Cloudflare login), and cleans
them up at the end. Optional environment variables:

| Variable | What it does |
|---|---|
| `SMOKE_BASE` | Site to test. Default `https://www.workinpros.com` |
| `SMOKE_DEPLOY_DIR` | Same as `--deploy-dir` |
| `SMOKE_SHA` | Same as `--sha` (used in the result file name) |
| `SMOKE_LEGAL_VERSION` | Override only if the live-read ever breaks; normally unset |

## The Terms version is read live

Signup checks used to carry a typed-in Terms version, so a Terms
update broke the run at step 2 (Dec 18 2026). Now the script reads the
current version out of the live site's own login bundle at the start
and uses that. If it can't be read, the legal checks fail loudly —
fix the read, don't type a version into the script.

## What it covers

Health + D1/R2 · the homepage, Find a Pro, Find a Realtor, Pricing
and Messages pages · `/favicon.ico` and `/apple-touch-icon.png` ·
the known real inquiry's count, before and after (never opened) ·
lead search wording rules · notifications (visible, mark-unread,
delete) · Realtor Calendar + `profile_verified` (never bare
`verified`) · Buy & Sell deals **without** a client (the held p135
gate stays out), the stable Client Progress link, template deals ·
quote floor/cap ($1 / $100,000) · message double-send dedupe ·
account deletion with a confirm-only body · signup Terms handling
(invented version rejected and writes nothing; live version held at
payment, no account created) · cleanup verified to zero rows.

## Per-deploy checks

Whatever a deploy changes gets its own check in `extra_checks.py`,
edited on the same branch as the change. The first entry is audit
#85 (two-word business-name search). Keep them read-only against real
data or synthetic-only through the fixtures.

## Results

Every run writes `smoke/results/YYYY-MM-DD-<sha>.txt` with every
check line and the pass count, so each deploy's result can be looked
up later. Commit the result file with the deploy's bookkeeping.
