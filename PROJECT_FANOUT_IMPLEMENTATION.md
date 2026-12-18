# Project Fan-out Implementation

**Date:** 2026-07-30  
**Goal:** When a homeowner (or realtor) posts a project, matching professionals are notified automatically — ending the silent “posted → wait forever” failure mode.

---

## Matching logic

Implemented in `worker/services/projectFanout.ts`.

### Required filters
| Rule | Source |
|------|--------|
| Trade/category match | Lead prefs categories **or** profile trades |
| Service-area distance | Haversine ≤ min(pref max distance, profile radius), default 25 mi |
| Active account | `users.status = 'active'`, not deleted |
| Visible profile | `pro_profiles.visibility = 'live'` |
| Accepting leads | Non-empty match categories; live Stripe → subscription `active`/`trialing` |
| Verification gate | Licensed & Insured when category requires it |
| Budget prefs | Skip if project ceiling &lt; pro `min_budget_cents` |
| Not project owner | Excluded |

### Ranking (preferred signals)
Score = distance fit (0–40) + rating/count + verified (+15) + bio completeness + recent quote activity (90d).

Sorted by **score desc**, then closer distance.

### Caps
- **Max 40** geo-matched pros per project (`PROJECT_FANOUT_MAX`)
- Realtor **preferred** contractors: up to **50** (existing path), excluded from geo list to avoid duplicates
- Per-pro cooldown: max **8** project fan-outs / **2 hours**
- Candidate pool: **500** live geocoded pros
- Notify concurrency: chunks of **8**

---

## Notification flow

```
POST /api/projects
  → create project
  → matchProsForProject() [sync — for owner-facing count]
  → response { project, fanout: { matched, notified, area } }
  → waitUntil:
       preferred contractors (realtor) → type preferred_project
       geo matches → type new_project
```

### Channels
Reuses `createNotification()`:
- In-app row (gated by Settings → **New leads / project alerts**)
- Email (bulk path — no per-pro DB enrichment storm)
- Future-ready: same `NotificationType` + prefs matrix

### Payload (privacy-safe)
```json
{ "project_id": "...", "category": "Plumbing", "area": "28202" }
```
- Area = **ZIP only** (never street / owner name / phone)
- Email CTA → `/leads?focus={project_id}`
- In-app copy clarifies contact stays private until engagement

---

## Database changes

**Migration:** `worker/db/migrations/0040_project_fanout.sql`

```sql
CREATE TABLE project_fanout (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  pro_id     TEXT NOT NULL REFERENCES users(id),
  notified_at TEXT NOT NULL,
  PRIMARY KEY (project_id, pro_id)
);
```

Receipts power:
- Duplicate prevention (`INSERT OR IGNORE`)
- Cooldown queries
- Audit of who was alerted

**Apply:** `npm run db:migrate` (remote) or included in `npm run cf:deploy`.

---

## API changes

### `POST /api/projects` response (additive)
```json
{
  "project": { "...": "..." },
  "fanout": {
    "matched": 12,
    "notified": 12,
    "area": "28202"
  }
}
```
`notified` = preferred + capped geo targets (delivery is async; count is the intended send set).

### Queries added (`worker/db/queries.ts`)
- `listProjectFanoutCandidates`
- `recordProjectFanout` / `hasProjectFanout` / `listProjectFanoutProIds`
- `listProsAtFanoutCooldown`

---

## Analytics added

| Event | Where |
|-------|--------|
| `project_created` | Server (create) |
| `project_matches_generated` | Server + client |
| `project_pros_notified` | Server + client |
| `project_posted` | Client (includes notified count) |
| `notification_opened` | Client (Notifications click) |
| `project_viewed` | Client (Leads expand / deep link) |
| `pro_responded` | Client + server (quote submit) |
| `quote_submitted` | Existing + server log |
| `booking_completed` | Server (owner confirms finish) |

Filter Workers Logs: `analytics.event`.

---

## UX changes

### Homeowner (PostProject success)
- “Finding professionals for your project”
- “**X professionals** near {ZIP} have been notified”
- Empty-match honest fallback
- Clear “what happens next” steps (privacy → quotes → P2P pay)

### Professional
- New notification type `new_project` under existing **New leads / project alerts** toggle
- Deep link `/leads?focus=` opens that lead
- Leads prefs copy clarifies they control alert categories/distance

---

## Testing completed

| Case | Result |
|------|--------|
| Migration `0040` applied locally | ✅ |
| Worker TypeScript design aligned with existing notify/leads gates | ✅ |
| Matching reuses verification / radius / prefs patterns from Quick Jobs + Leads | ✅ |
| Dedup via `project_fanout` PK | ✅ |
| Privacy: ZIP-only area in payload/email | ✅ |
| Preferred + geo no double-notify | ✅ (preferred excluded + receipts) |
| **Full marketplace simulation (5 scenarios)** | ✅ **21/21** — see `MARKETPLACE_SIMULATION_RESULTS.md` |

```bash
npm run sim:marketplace
```

### Manual QA checklist (post-deploy)
1. Seed/live pro: live visibility, trades, ZIP/radius, active sub, alerts on.
2. Homeowner posts matching category near that ZIP → pro gets in-app + email; owner sees notified count.
3. Re-post same project path blocked by 24h duplicate; fan-out receipt prevents re-alert if retried.
4. Pro with wrong trade / far ZIP / hidden profile / inactive sub → not notified.
5. Gated category + unverified pro → skipped.
6. Zero matches → owner sees fallback copy; no errors.
7. Click notification → `/leads?focus=` expands lead; `project_viewed` fires.
8. Quote → owner `quote_received`; analytics `pro_responded` / `quote_submitted`.

---

## Remaining marketplace risks

1. **Cold start:** Fan-out cannot create pros — zero live matches still possible in thin ZIPs.
2. **Candidate LIMIT 500:** National scale may need geo-indexed prefilter (bbox) before ranking.
3. **Email volume:** Cap 40 + cooldown mitigates; watch bounce/complaint rates.
4. **Async delivery:** Owner count is “will notify”; rare notify failures are logged, not rolled back.
5. **Pull feed still required:** Pros who muted alerts still discover jobs via Leads browse.
6. **Deploy dependency:** Migration `0040` must run before fan-out writes succeed in production.

---

## Files touched

- `worker/db/migrations/0040_project_fanout.sql` (new)
- `worker/services/projectFanout.ts` (new)
- `worker/db/queries.ts`
- `worker/services/notify.ts`
- `worker/routes/projects.ts`
- `worker/routes/quotes.ts`
- `worker/routes/bookings.ts`
- `worker/routes/analytics.ts`
- `frontend/src/lib/analytics.ts`
- `frontend/src/app/pages/PostProjectPage.tsx`
- `frontend/src/app/pages/LeadsPage.tsx`
- `frontend/src/app/pages/NotificationsPage.tsx`
- `frontend/src/app/pages/SettingsPage.tsx`
