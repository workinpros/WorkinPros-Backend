# WorkinPros — Release Candidate Audit

**Date:** 2026-07-30  
**Scope:** Determine if the RC is ready for real customers.  
**Constraints:** No feature development. Audit only.

---

## Overall launch score

# **86 / 100**

## Verdict

# **READY — soft launch**

Ready for **real customers in a controlled soft launch** (invite / limited geo / limited paid ads), **not** for unrestricted national acquisition yet.

Product, security, fan-out, polish, and prior ops confirmations support launch. Remaining items are **deployment gates** and **marketplace density risk**, not unfinished product.

---

## True blockers only

Clear these before inviting paying strangers:

| # | Blocker | Why | Clear by |
|---|---------|-----|----------|
| 1 | **D1 migration `0040_project_fanout` on remote** | Project create now queries `project_fanout` synchronously. Missing table → **500 on post project**. | `npm run db:migrate` or `npm run cf:deploy`, then confirm migrations list is clean |
| 2 | **Post-deploy health** | Live Stripe + email must remain green after this deploy. | `GET https://workinpros.com/api/health` → `launch_ready: true`, `stripe_mode: "live"`, email OK |
| 3 | **Smoke path once on production** | Protects against deploy/config drift. | Owner signup → post project → see fanout count; pro subscribe → see lead → quote |

**Not blockers:** Empty directory in cold ZIPs, residual “verified pros” phrasing on How it works / Pricing bullets, admin toast wording, `wrangler.vv.toml` (secondary account — do not use as customer prod).

---

## Phase 1 — First impression (10 seconds)

| Surface | Value clear? | Audience clear? | Next action? | Trustworthy? |
|---------|--------------|-----------------|--------------|--------------|
| Homepage | Yes — find/post local pros, free for owners | Yes — owners / pros / realtors | Yes — Find Pros + Post project | Yes — softened Verified claims |
| Pricing | Yes — $0 / flat pro / realtor | Yes | Yes — role CTAs | Yes — P2P job pay stated |
| How it works | Yes | Yes | Yes | **Mild residual** — “verified local pros” still implies supply/badge for all |
| Find a Pro | Yes | Yes | Yes | Yes — empty state honest |
| Pro signup | Yes via Pro landing + `?role=pro` | Yes | Yes | Yes |
| Owner signup | Yes | Yes | Yes | Yes |

**Meaningful issues only:** How it works / Pricing still say “verified pros” in places; not a stop-ship after Home/SEO polish, but prefer “local pros (Verified badge when reviewed)” before heavy ads.

---

## Phase 2 — User journey results

### Homeowner
| Step | Result | Friction |
|------|--------|----------|
| Discover | Clear | — |
| Create account | Works (email code + phone) | Friction intentional (quality) |
| Create project | Works (auth + photos + geo) | Auth wall before wizard |
| Receive matches | Fan-out notifies pros | Zero-match → honest UI + admin alert |
| Message / quote / book | Built; P2P pay in Messages | Expectation management required |
| Review | After completed booking | Delayed social proof (double-blind) |

**Journey status:** Complete. Main risk is **supply**, not broken flow.

### Professional
| Step | Result | Friction |
|------|--------|----------|
| Discover / register | `?role=pro` CTAs | — |
| Complete profile | Checklist on dashboard | Skip can leave non-matchable |
| Subscribe | Required when Stripe live | CTA on dashboard present |
| Receive lead | Fan-out + Leads pull | Empty if incomplete profile / thin ZIP |
| Respond / quote | Busy states polished | Reminder cron after 4h |
| Booking | Owner accept → schedule | — |

**Journey status:** Complete. Activation completeness is the growth bottleneck.

### Admin
| Step | Result |
|------|--------|
| Marketplace health | 7-day metrics on overview |
| Reports / users / verify | Present |
| Billing / keys | Present |

**Journey status:** Adequate for soft launch ops.

---

## Phase 3 — Trust review

| Topic | Assessment |
|-------|------------|
| Marketing promises | Mostly honest after polish; residual “verified pros” on How it works / Pricing bullets |
| Verification wording | Badge = license/insurance **review** — accurate on Home/FAQ pattern |
| Payments | Subscription vs peer-to-peer job pay clearly separated |
| Reviews | Two-way, delayed publish — no fake testimonials required |
| Security / privacy | Contact lock + ZIP-only before quote; report path in Settings |
| Overpromises | Avoid SLA language (“within hours”) — largely cleaned |

**Trust earned if:** directory isn’t empty in advertised ZIPs and Verified badge isn’t implied for every pro.

---

## Phase 4 — Production safety

| Check | Status |
|-------|--------|
| Demo login block + hourly scrub | Yes |
| Remote seed scripts gated | Yes |
| `/api/dev/marketplace-sim` | 403 in production |
| Stub billing activate | 403 in production |
| Stripe test keys in main `wrangler.toml` | None; runtime rejects test keys in prod |
| Customer marketing → workinpros.com | Yes |
| Debug UI in SPA | None found |
| Temporary banners / staging links in product | None found |
| Migration `0040` on remote | **Must verify at deploy** |

---

## Phase 5 — Brand quality

| Dimension | Notes |
|-----------|--------|
| Typography / colors | Established system; not generic purple AI template |
| Spacing / consistency | Polished in last pass; residual admin/realtor micro-inconsistencies |
| Tone | Professional marketplace; less overclaim than pre-polish |
| Premium feel | Soft-launch premium — strong enough for real users; density + real reviews will raise perceived quality |

No redesign required for RC.

---

## Phase 6 — Final bug hunt (serious only)

| Finding | Severity |
|---------|----------|
| Deploy without `0040` → project create 500 | **Blocker until migrated** |
| Empty marketplace → trust dip despite honest empty states | Residual / ops |
| How it works “verified local pros” | Low copy residual |
| `wrangler.vv.toml` test publishable + production env | Residual footgun for wrong deploy target |

No other broken core workflows identified in code review beyond supply and deploy gates.

---

## Remaining risks (non-blocking)

1. **Cold-start liquidity** — fan-out cannot invent pros; recruit matchable supply in launch ZIPs first.  
2. **Review lag** — double-blind delays social proof.  
3. **P2P job payments** — no platform escrow; policy + messaging must stay clear.  
4. **Pro skip-profile** — incomplete profiles never match.  
5. **Webhook / OAuth** — confirm Stripe webhook URL + Google redirect still correct after deploy.

---

## Final deployment checklist

Before inviting customers:

- [ ] Apply remote migrations through **`0040_project_fanout`**
- [ ] Deploy worker + frontend (`npm run cf:deploy` or equivalent)
- [ ] `GET /api/health` → `launch_ready: true`, Stripe live, email OK
- [ ] Confirm demo scrub still clean (`active_demos = 0`, no temp logins)
- [ ] Smoke: owner signup → post project → notified count / zero-match copy
- [ ] Smoke: pro signup → profile live → subscribe → lead appears → quote
- [ ] Smoke: admin overview marketplace metrics + reports tab
- [ ] Confirm Stripe webhook endpoint + Google OAuth redirect URIs
- [ ] Soft-launch geo/trades chosen; pause broad ads if stale_no_quote rises

Optional polish (not required for RC): soften How it works / Pricing “verified pros” bullets to match Home.

---

## Launch recommendation

**Proceed with soft launch** after the deployment checklist (especially **0040** + health + smoke).

Recommended go-to-market for first 30 days:
1. Limit acquisition to **2–3 ZIPs** and top trades with recruitable pros.  
2. Prioritize **pro matchable activation** over owner ads.  
3. Watch Admin marketplace health daily (matches/project, fanout→quote, stale, supply shortages).  
4. Expand geography only when TTFQ and booking rate look healthy.

**Do not** run national paid acquisition until matchable supply covers advertised markets.

---

## Score breakdown (indicative)

| Area | Score |
|------|------:|
| Security / production config | 92 |
| Core journeys | 88 |
| Marketplace mechanics | 85 |
| Trust / copy | 84 |
| Polish / UX | 86 |
| Ops / deploy readiness | 80* |
| **Weighted overall** | **86** |

\*Deploy readiness scored down until remote `0040` + post-deploy smoke are confirmed.
