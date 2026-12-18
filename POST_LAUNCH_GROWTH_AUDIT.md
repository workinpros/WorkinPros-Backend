# WorkinPros — Post-Launch Growth Audit

**Date:** 2026-07-30  
**Scope:** Real user journeys, analytics, conversion, marketplace health, trust, support readiness, first-30-days monitoring.  
**Out of scope:** Technical launch blockers (P0–P4 already complete). No unrelated feature development.

**Shipped in this pass (targeted only):**
- Critical first-party funnel events → Workers Logs (`POST /api/analytics/event`)
- Pro/realtor CTA deep-links (`/login?role=pro|realtor`)
- Honest P2P / verification copy on Home, Pricing, Pro landing
- Settings → **Report an issue** (wires existing `POST /reports`)

---

## Executive summary

The product is production-ready operationally. Growth risk is concentrated in **marketplace liquidity** (homeowner projects are pull-only for pros), **pro signup friction** (wrong role default + paywall before density), and **visibility** (funnel was previously untracked). Trust and support backends exist; a few UX gaps still block confidence and abuse reporting.

---

## 1. User experience findings

### Homeowner journey (search → hire → review)

| Step | Finding | Severity |
|------|---------|----------|
| Landing | Value prop is clear: free for owners, find/post, trust bullets. | OK |
| Signup | Email code + phone required before account — quality vs impulse drop-off. | High |
| Post project | Auth wall before wizard; 4 steps + **required photo**; good quality, high friction. | High |
| Matches | Success copy implied push (“pros will send quotes”); **standard projects do not notify nearby pros** — pull Leads only. Empty quote inbox is the main drop-off. | Critical |
| Messaging | Works after login; clear “pay in Messages.” | OK |
| Booking / pay | Accept quote → P2P pay. Honest, but no escrow/dispute path for job money. | High (trust) |
| Review | Only after completed booking; double-blind delay slows early social proof. | Medium |

**Drop-off points:** signup gate before post; silent post-success wait; empty Find a Pro in cold ZIPs; P2P payment anxiety on larger jobs.

### Professional journey (landing → first booking)

| Step | Finding | Severity |
|------|---------|----------|
| Landing CTAs | Were bare `/login` (homeowner default). **Fixed** → `?role=pro`. | Was Critical |
| Overpromise | “First leads typically within a day” — unsafe in thin markets. **Softened.** | High |
| Verification | Admin-gated L&I; tier-gated categories block quoting until approved. | Medium |
| Profile / area | Checklist exists; directory needs `visibility=live` + trades + ZIP. Incomplete = invisible. | High |
| Leads | Pull feed; empty if prefs/trades missing or no local demand. | Critical (cold start) |
| Paywall | Subscription required for leads/quotes/messaging — pay before seeing local density. | High |
| Incentives | Flat fee + keep 100% of jobs is strong; weak if lead volume is zero. | High |

**Why pros leave:** pay before value, empty Leads, verification lag, no push when owners post.

---

## 2. Conversion opportunities

### What we improved (no redesign)
- Pro CTAs → `/login?role=pro` (Home, Pricing, ProLanding, Astro static pages)
- Realtor pricing CTA → `/login?role=realtor`
- Hero trust: “Pay pros directly — no job fees”; “License & insurance reviewed”
- Pricing / Pro landing: explicit **no platform job fees / keep 100%**
- Post-success: accurate pull wording + P2P clarification

### Remaining opportunities (do not ship unless prioritized)
1. Guest project draft → signup only on submit (reduce early auth drop-off).
2. Post-success: show “X pros in your ZIP” or expected quote window when data exists.
3. Guided pro onboarding: subscribe → trades/ZIP → go live → first lead tip.
4. Replace empty homepage profile mock reviews with real testimonials when available.
5. Soften remaining “verified” marketing until verification rate supports it.

---

## 3. Analytics audit

### Before
No third-party analytics. Funnel events were not emitted.

### Now (critical only)
First-party beacon → `POST /api/analytics/event` → Workers Logs `analytics.event`.

| Event | When |
|-------|------|
| `page_view` | Marketing / auth routes |
| `signup_started` / `signup_completed` | Email code send / register (+ Google start) |
| `login_completed` | Successful login / 2FA |
| `project_started` / `project_posted` | Post-project visit / submit |
| `pro_profile_viewed` | Pro profile load |
| `message_started` | Start conversation from profile |
| `quote_submitted` | Pro sends quote from Leads |
| `subscribe_started` / `subscribe_completed` | Billing checkout |

### Still missing (document; do not implement yet)
- Traffic source / UTM attribution (needs referrer or CF Web Analytics)
- `matches_received` / time-to-first-quote
- `booking_completed` / `review_submitted`
- Revenue: `payment_failed`, `subscription_canceled` (Stripe webhooks already update DB — not funnel-logged)
- Pro: `profile_completed`, `first_lead_received`, `first_response`

**Ops tip:** filter Cloudflare Workers Logs for `analytics.event` daily in week 1.

Optional next: enable **Cloudflare Web Analytics** on the zone for acquisition (no code SDK required).

---

## 4. Marketplace health & risks

### Mechanics
| Surface | Matching | Notify |
|---------|----------|--------|
| Homeowner project | Pull (`/api/leads`) | Owner on quote; **no pro fan-out** |
| Realtor preferred | Push preferred pros | Yes |
| Quick job | Push nearby + pull | Yes (`new_quick_job`) |

### Supply risks
- Few live directory profiles (visibility + completeness gates)
- Subscription + verification gates before productive quoting
- Thin ZIP coverage → empty Find a Pro

### Demand risks
- Projects enter a silent pool if no pros are browsing Leads
- Lead quality is good (photos, questionnaire, geocode) — volume/response is the bottleneck

### Metrics to watch (manual / SQL / admin until dashboards exist)
- Time to first quote on new projects
- % projects with ≥1 quote in 24h / 72h
- Pro response rate on viewed leads
- Quote → accept → booking conversion
- Live pros per metro / trade

### Critical marketplace bottleneck
**Homeowner project create does not fan out to matching pros** (unlike quick jobs). This is the largest soft-launch liquidity risk.

---

## 5. Trust system

### Present
- Verification workflow + badge when approved
- Portfolio media, ratings, years in business
- Two-way reviews with delayed release
- Contact locking until engagement
- Explicit P2P payment messaging in product/legal

### Gaps preventing trust
- Marketing “verified” can outpace actual approval rate
- No in-thread Report on messages/profiles (Settings report added; contextual report still missing)
- No escrow / job-payment protection for large jobs
- License numbers not shown publicly (badge only)
- Slow review publish → empty social proof early
- Safety tips before first in-person meet are light/absent

---

## 6. Customer support readiness

| Capability | Status |
|------------|--------|
| Contact page + `support@workinpros.com` | Ready |
| Contact API | Ready |
| User reports API + admin resolve | Ready |
| User-facing report form | **Added** in Settings |
| Contextual report (message/profile) | Not yet |
| Subscription refunds / cancels | Stripe + Billing portal + admin |
| Job payment disputes | Outside platform (P2P) — policy must set expectations |
| Abuse / moderation | Admin Reports tab |

Admins can resolve open reports and manage verification/billing. Job-money disputes require policy + human mediation, not platform refunds.

---

## 7. First 30 days monitoring plan

### Daily
- [ ] Worker errors / 5xx spikes (CF Observability)
- [ ] Failed cron / scheduled jobs (review release, reminders)
- [ ] Signups (`signup_completed` count by role)
- [ ] Projects posted vs quotes submitted (ratio)
- [ ] Email send failures (auth, notifications)
- [ ] Stripe `invoice.payment_failed` / checkout errors
- [ ] Open admin reports count

### Weekly
- [ ] User feedback from Contact + Reports themes
- [ ] Marketplace balance: new pros live vs new projects by ZIP/trade
- [ ] Retention: D7 return login / second project or quote
- [ ] Revenue: new subs, churn, failed payments recovered
- [ ] Verification queue age (pending > 48h)
- [ ] % projects with first quote &lt; 24h

### Day 30 review
- Decide whether to ship **project fan-out to nearby pros** based on quote response data
- Decide geo expansion vs densify current ZIPs
- Publish real social proof if reviews unlocked
- Revisit pro pricing/trial only if paywall churn is measurable

---

## 8. Recommended improvements (ranked)

### Critical
1. **Push-notify matching pros when a homeowner project is created** (parity with quick jobs) — fixes silent demand.
2. **Monitor critical funnel events daily** (now instrumented) — act on signup→post and post→quote gaps.
3. **Seed / recruit pros in launch ZIPs before heavy owner acquisition** — empty directory kills trust.

### High impact
4. Soft-gate post-project (draft before auth) or shorten signup for owners.
5. Guided pro onboarding to live + first Leads check within session.
6. Contextual Report on Messages / Pro profile.
7. Tone remaining “verified everywhere” claims; show real verification counts when possible.
8. Surface expected quote timing / local pro count after post when data exists.

### Medium impact
9. Cloudflare Web Analytics or UTM capture for acquisition sources.
10. Admin marketplace health panel (TTFQ, live pros/ZIP, quote coverage %).
11. Public license credential display on verified profiles.
12. Safety checklist before first booking confirm.
13. Track `booking_completed` / `review_submitted` / Stripe cancel & fail events.

### Low impact
14. Homepage real testimonials when volume allows.
15. Pro trial or first-month discount experiments (only with density).
16. In-app NPS pulse after first booking.

---

## 9. Revenue readiness

| Lever | Status |
|-------|--------|
| Owner free forever | Clear — acquisition lever |
| Pro $9.99 / Realtor $24.99 flat | Live Stripe path ready |
| No job commission | Differentiator — now called out on Pricing/Pro landing |
| Subscription cancel / restart | Billing portal + API |
| Job payments | P2P — not a platform GMV stream |

**Revenue opportunities (growth, not engineering blockers):**
- Convert more pros who complete profile → subscribe (onboarding nudge)
- Realtor plan attach when agents post for clients
- Avoid heavy paid owner ads until quote coverage &gt; target threshold

---

## 10. What we deliberately did not build

- Full analytics product / third-party CDP
- Marketplace redesign or escrow
- Project fan-out (recommended Critical — needs product decision + careful rate limits)
- Guest checkout / redesign of signup
- New marketing sections or card-heavy layouts

---

## Appendix — how to query new analytics

In Cloudflare Workers Logs, filter:

```
analytics.event
```

Useful fields: `event`, `path`, `role`, `plan`, `category`, `live`.

Client helper: `frontend/src/lib/analytics.ts`  
API: `worker/routes/analytics.ts` mounted at `/api/analytics`.
