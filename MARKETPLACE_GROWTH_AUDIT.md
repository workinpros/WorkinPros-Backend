# WorkinPros — Marketplace Growth Audit

**Date:** 2026-07-30  
**Context:** Fan-out live, simulation 21/21, funnel analytics present.  
**Scope:** Measurable liquidity, activation, response, and conversion — not a rebuild.

---

## Current marketplace health

### What works
- Project fan-out notifies ranked matchable pros (trade + radius + live + prefs).
- Privacy-safe lead payloads (ZIP until quote).
- Zero-match → honest owner UI + admin `supply_shortage` alert.
- Spam controls (cap 40/project, 8/pro/2h, dedupe receipts).
- Funnel events: project → notify → view → respond → quote → booking.

### Structural reality (soft launch)
Liquidity is gated by **matchable supply** (live profile + trades + geo + subscription when Stripe live), not by code. Empty ZIPs/trades still produce zero-match projects — that is a recruitment problem, now visible to admins.

### Metrics now in Admin (7-day window)
Admin → overview includes:

| Metric | Purpose |
|--------|---------|
| Matchable / live / verified / subscribed pros | Supply health |
| Projects/day, avg matches/project | Demand + fan-out coverage |
| Fanout → quote % | Pro response rate |
| Avg hours to first quote | Speed |
| Booking rate % | Transaction conversion |
| Stale open (no quote >24h) | Stuck demand |
| Weak trades (unanswered) | Where to recruit |
| MRR + active projects | Revenue + pipeline |

---

## Biggest growth blockers

1. **Thin matchable supply** — Pros who signup but skip trades / ZIP / visibility never enter fan-out.
2. **Paywall before value** — Live Stripe blocks Leads until subscribe; dashboard previously lacked a clear Activate CTA.
3. **Slow / missing pro responses** — No reminder existed for notified-but-silent pros (now added, 4–48h).
4. **Homeowner wait anxiety** — Empty quote state was a dead end (now expectation copy).
5. **Verification lag on gated trades** — Licensed & Insured required before quoting high-liability categories.
6. **Cold ZIP/trade imbalance** — Demand can concentrate where no matchable pros exist.

---

## Professional supply health

### Definitions
| Segment | Rule |
|---------|------|
| Total pros | `role=pro`, not deleted |
| Live | `visibility=live` + active |
| Verified | `verified_status=approved` |
| Subscribed | sub `active`/`trialing` |
| **Matchable** | live + lat/lng + non-empty categories (fan-out pool) |

### How to read shortages
- **Weak trades** list (admin): unanswered projects by category → recruit those trades first.
- **Supply shortage alerts**: zero-match posts → ZIP × trade recruitment targets.
- **Matchable ≪ total**: activation problem, not acquisition problem.

### Supply recommendations
1. Recruit **matchable** plumbers/electricians/HVAC in launch ZIPs before paid owner acquisition.
2. Weekly: chase incomplete profiles (no trades / hidden / no ZIP) via email or in-app.
3. Prioritize verification queue &lt; 48h for gated categories.
4. Prefer density in 2–3 metros over thin national coverage.

---

## Professional activation funnel

```
Signup → Profile (trades+ZIP+live) → Verified (as needed) → Subscribed
  → First lead (fan-out/browse) → Respond (quote) → First booking
```

### Drop-offs
| Stage | Friction |
|-------|----------|
| Complete profile | Google path allows Skip — no trades required |
| Profile → matchable | Hidden visibility / empty categories |
| Subscribe | 402 on Leads with weak dashboard CTA (**fixed:** Activate subscription) |
| First response | No urgency / no reminder (**fixed:** Leads “Respond soon” + 4h reminder cron) |
| First booking | Owner must accept quote; P2P pay education |

### Improvements shipped this pass
- Pro dashboard: subscribe CTA when inactive; quote-speed tip when leads waiting.
- Leads list: age + “Respond soon” on fresh leads (&lt;6h).
- Cron: `lead-response-reminder` (one shot, 4–48h after fan-out, if no quote).

### Still recommended (ops / later)
- Soft-block Skip on CompleteProfile until trades + ZIP set.
- Checklist item: “Activate subscription” when Stripe live.

---

## Response rate optimization

### Measure (admin)
- Fanout → quote %
- Avg hours to first quote
- Stale open projects

### Improvements shipped
- Urgency on lead cards
- Pro response reminder notifications/emails
- Dashboard tip to quote fast

### Next levers (if rate stays low)
- Highlight “0 quotes yet” badge on lead cards
- Sort Leads by freshness by default
- Cap reminders strictly (already one per project/pro)

---

## Homeowner conversion

```
Start project → Posted → Pros notified → Quotes → Accept → Booking → Complete
```

### Friction
- Auth + photo required before post (quality vs drop-off tradeoff — keep for now).
- Wait state after post (mitigated by notified count + project page copy).
- P2P payment model needs clear trust messaging (already on post-success).

### Improvements shipped
- Owner project empty quotes: clear timeline + notification expectation + 24h nudge mention.

### Conversion recommendations
1. Keep post-success notified count prominent.
2. When first quote arrives, deep-link notification to project (already via `project_id`).
3. Do not buy owner traffic into ZIPs with high stale_no_quote.

---

## Marketplace quality

### Present
- Fan-out ranking: distance, rating, verified, bio, recent quote activity
- Directory: rating × count
- Verification gates on high-liability trades
- Admin verify / report / suspend / ban
- Double-blind reviews

### Gaps
- No automated “low quality” score beyond ranking
- Spam quotes still possible within cooldown
- Fake profiles → rely on verification + reports

### Recommendations
1. Prefer verified + rated pros in ranking (already weighted) — monitor gaming.
2. Warn/suspend repeat no-shows via booking cancel patterns (manual first).
3. Keep contact locked until engagement (already).

---

## Business metrics (reporting)

### Marketplace (Admin 7d)
Projects/day · Matches/project · Fanout→quote · Quotes/project · Booking rate · TTFQ · Stale

### Supply
Matchable · Live · Verified · Subscribed · Weak trades

### Revenue (Admin)
Active subs · MRR · (Stripe for failed payments / churn detail) · Billing events lifetime

### Ops cadence
- **Daily:** supply_shortage alerts, stale count, payment failures (Stripe)
- **Weekly:** weak trades, response rate, matchable growth, churn
- **Monthly:** booking rate, MRR, geo expansion decision

---

## Revenue opportunities

1. Convert incomplete → matchable → subscribed (highest ROI).
2. Realtor plan attach when agents post for clients.
3. Do not discount pro price until density supports retention.
4. Reduce churn by delivering first lead within days of subscribe (recruit demand in same ZIPs).

---

## Next 90-day priorities

### Days 1–30 — Density
1. Pick 2–3 launch ZIPs × top 5 trades; recruit to matchable targets.
2. Clear verification queue daily.
3. Watch Admin marketplace panel + shortage alerts; pause broad owner ads if stale rises.

### Days 31–60 — Activation
4. Drive profile completion (trades/ZIP/live) for all signed-up pros.
5. Push subscribe after checklist ≥80%.
6. Target fanout→quote % upward via reminders + education.

### Days 61–90 — Conversion
7. Improve quote→booking with owner compare UX polish (only if data shows drop-off).
8. Publish real reviews/social proof once double-blind unlocks.
9. Decide expand vs densify based on TTFQ + booking rate by ZIP.

---

## Shipped in this growth pass (targeted only)

| Change | Why |
|--------|-----|
| Admin marketplace health block | Visibility without a new product |
| Pro dashboard subscribe CTA + quote tip | Activation drop-off |
| Leads freshness / “Respond soon” | Response rate |
| Pro lead-response reminder cron | Response rate |
| Owner waiting copy on project page | Homeowner trust |
| This audit doc | Prioritization |

**Not built (intentionally):** new marketplace, escrow, full BI warehouse, redesigns.

---

## How to verify

1. Admin login → see Marketplace health (7 days) metrics.
2. Pro with inactive sub (live Stripe) → dashboard shows Activate subscription.
3. Fresh lead card → shows age + Respond soon.
4. After deploy, cron `lead-response-reminders` appears in Workers logs.
