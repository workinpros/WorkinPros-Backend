# Production Audit — P2 UX / Mobile / Accessibility / Conversion

Depends on: `PRODUCTION_AUDIT_P0.md`, `PRODUCTION_AUDIT_P1.md`.

Scope: improve existing surfaces only — no SEO, performance refactors, or new features.

| Area | Status | Notes |
|------|--------|-------|
| Landing value prop + CTAs | **DONE** | Brand badge “WorkinPros”; hero lead names product; post-project alt CTA; how-it-works links; clearer pro CTAs |
| Post-project flow | **DONE** | Labeled progress + `aria-current`; yes/no + service `aria-pressed`; alert errors; success next steps + project link |
| Owner job management | **DONE** | Human status labels; photos/Q&A already from P1; mobile-stacked Q&A; DashLoading |
| Pro dashboard / leads | **DONE** | Checklist ARIA; empty-match guidance; labeled quote form; filter `aria-pressed`; DashLoading |
| Messages | **DONE** | Thread `aria-current`; compose label; larger back control; clearer empty copy |
| Login | **DONE** | Tabs with `role="tab"` / `aria-selected`; error `role="alert"` |
| Mobile touch targets | **DONE** | Geo, toast close, bell, avatar, nav toggle, msg back, photo remove, pro btn-sm |
| A11y | **DONE** | Live regions, reduced-motion CSS, scroll-lock on mobile nav, focus-visible |
| Trust / conversion | **DONE** | Profile trust note + empty reviews; verification tooltip; post-success payment guidance |

### Deferred (out of P2 scope or larger)

- Full Settings `htmlFor` pass on every field
- ProjectTabs `aria-controls` wiring
- Messages live polling (feature)
- Homeowner Records page (new feature)
- Brand redesign / visual system overhaul
