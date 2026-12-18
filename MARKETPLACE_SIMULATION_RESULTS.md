# Marketplace Fan-out Simulation Results

**Date:** 2026-07-30  
**Runner:** `node scripts/run-marketplace-sim.mjs`  
**Endpoint:** `POST /api/dev/marketplace-sim` (403 in production)  
**Result:** **21/21 checks passed** (`ok: true`)

---

## Scenario 1 — Normal homeowner

| Expectation | Result |
|-------------|--------|
| 20 matching plumbers | ✅ `matched=20` |
| 20 notifications | ✅ in-app + fan-out receipts |
| Emails sent | ✅ 20 stub sends (`[email:stub]` — local EMAIL unbound) |
| Pros see open project | ✅ `status=open` |
| Homeowner count honest | ✅ `fanout.notified=20`, area `02301` |

---

## Scenario 2 — No matching pros

| Expectation | Result |
|-------------|--------|
| No fake success | ✅ `matched=0`, `notified=0` |
| Fallback UI condition | ✅ `notified===0` drives honest PostProject copy |
| Admin knows supply shortage | ✅ `alertAdmins('supply_shortage')` + `marketplace.supply_shortage` log |

---

## Scenario 3 — Spam protection

| Expectation | Result |
|-------------|--------|
| Duplicate on same project blocked | ✅ second notify = 0 |
| Burst posts don’t spam same pro | ✅ cooldown: `[20×7, 0, 0]`; pro capped at 8 / 2h |

---

## Scenario 4 — Privacy (before response)

| Expectation | Result |
|-------------|--------|
| No homeowner email/phone on lead | ✅ stripped |
| No private street address | ✅ `Near 02301` until quoted |
| Notification has no street/PII | ✅ ZIP + category only |
| After quote, address may reveal | ✅ exact address unlocked when `i_quoted` |

---

## Scenario 5 — Ranking

| Expectation | Result |
|-------------|--------|
| Best pro first | ✅ `simfan_pro_01` score 130 |
| Scores non-increasing | ✅ |
| Weak pro ranks below elite | ✅ idx1=0, idx20=19 |

Top 3: pro_01 (130) → pro_02 (123.3) → pro_03 (122.3)

---

## Fixes applied during simulation

1. **Privacy redaction** — `worker/services/leadPrivacy.ts` + Leads API shaping (ZIP until pro quotes).
2. **Supply shortage admin alert** — `supply_shortage` admin notify type when `matched === 0`.
3. **Sim harness** — `worker/routes/devMarketplaceSim.ts` + `scripts/run-marketplace-sim.mjs`.

---

## How to re-run

```bash
node scripts/run-marketplace-sim.mjs
```

Requires local D1 (persist). Gate uses `WORKER_ENV=local` override in the runner.

---

## Verdict

All five scenarios passed. Safe to proceed to the next growth phase after deploying migration `0040` + these privacy/shortage fixes.
