# Production Audit — P3 Performance / Scalability / Reliability

Depends on: P0, P1, P2 docs.

| Item | Status | Notes |
|------|--------|-------|
| Route-level code splitting | **DONE** | `React.lazy` + `Suspense` in `App.tsx`; PortalPages barrel re-exports removed |
| Query LIMITs | **DONE** | Conversations 100; directory 100; owner/pro lists 200; reviews 100; cron lists 100 |
| Perf indexes | **DONE** | Migration `0039_perf_indexes.sql` |
| QJ fan-out | **DONE** | Background `waitUntil`, cap 100, concurrency 8; pros scan LIMIT 400 |
| Notify bulk email | **DONE** | `new_quick_job` / `preferred_project` skip rich enrich |
| Structured logging | **DONE** | `worker/services/log.ts` on API errors + cron |
| Image lazy-load | **DONE** | Leads, Owner project, Find-a-Pro |
| Health checks | **Prior** | D1/R2/HMAC from P1 |

### Deferred

- Full APM / Sentry integration
- Durable rate limiting (KV/DO)
- Conversation query denormalization rewrite
- Cursor pagination UI for directory
- Dead `public-legacy` tree removal (not in deploy path)
