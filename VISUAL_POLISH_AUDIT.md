# Visual Polish Audit

**Date:** July 30, 2026
**Scope:** Visual-only polish pass on the logged-in experience. No functionality, routes, backend code, colors, fonts, branding, or user flows were changed.

---

## Goal

Make the authenticated portals (homeowner, pro, realtor, admin) feel premium and "alive" instead of like an empty default dashboard — using only safe CSS enhancements within the existing design system (existing tokens, brand red, Inter, current layouts).

---

## What was improved

### Shared shell — lifts every logged-in page at once (`DashboardShell.css`)

Most portal pages are built from shared `dash-*` classes (`dash-panel`, `dash-stat`, `dash-list`, `dash-empty`, `dash-welcome`), so polishing the shell improved the homeowner dashboard, owner project page, leads, quotes, billing, settings, realtor pages, and more simultaneously.

- **Workspace background:** faint brand-tinted radial washes at the top edges of the workspace so the canvas no longer feels flat.
- **Page entrance:** subtle 320 ms fade-and-rise animation on the main content area (`dash-enter`), disabled under `prefers-reduced-motion`.
- **Top bar:** hairline shadow under the sticky bar for separation from content.
- **Stat tiles (`dash-stat`):** layered card shadows (new `--shadow-card` / `--shadow-card-hover` tokens, light + dark variants), a 3 px brand-gradient hairline across the top, gentle hover lift, tabular numerals on values, and uppercase micro-labels for stronger hierarchy (matches the existing admin stat style).
- **Panels (`dash-panel`):** layered depth shadow with soft hover elevation; panel `h2` headings now carry a small brand-gradient tick for scannable hierarchy.
- **List rows (`dash-list li`):** smooth hover state — border warms toward brand, soft shadow.
- **Welcome strip (`dash-welcome`):** extra corner radial glow plus card shadow so it reads as a proper hero, not a flat box.
- **Avatar menu:** small scale/fade pop-in on open (reduced-motion safe).
- **Empty states (`dash-empty` / `EmptyState`):** decorative circular house icon in a soft brand-tinted badge, subtle radial glow behind the card, better spacing, card shadow. The existing title/body/action content and behavior are untouched.

### Homeowner dashboard & project pages

Covered by the shared shell polish above: project command-center feel via elevated project cards, hover feedback on project rows, richer welcome hero, engaging "no projects yet" empty state with illustration, polished waiting-for-quotes panels.

### Pro dashboard (`ProDashboardPage.css`) — business growth platform feel

- **Hero:** brand-tinted radial + linear gradient wash and card shadow.
- **Metric cards:** depth shadows, hover lift with brand hairline reveal, tabular numerals.
- **Lead cards:** hover lift with brand-warmed border and shadow — opportunities feel clickable and alive.
- **Panels:** card shadows, hover elevation, brand tick on headings (consistent with the shell).
- **Profile completion bar:** brand gradient fill (was flat).
- **"Live" profile pill:** breathing status dot animation signaling the profile is actively live in search (reduced-motion safe).
- **Inline empty state:** soft radial glow backdrop.

### Admin dashboard (`AdminDashboardPage.css`)

- Hero: corner radial glow + card shadow.
- Stat cards: depth shadows, gentle hover lift, tabular numerals.
- Panels: card shadows.
- List rows: tokenized background (was hard-coded `#fafafa`, which also broke dark mode), hover border/shadow feedback.

### Records & Schedule (pro portal)

- Records table: row hover highlight for cleaner scanning.
- Schedule calendar: smooth transitions on day-cell hover/selection.

### Design tokens (`tokens.css`) — additive only

- Added `--shadow-card` and `--shadow-card-hover` (light and dark theme variants). No existing token values were changed.

---

## Files changed

| File | Change |
|------|--------|
| `frontend/src/styles/tokens.css` | Added two shadow tokens (light + dark). Nothing modified. |
| `frontend/src/components/DashboardShell.css` | Shell polish: background washes, entrance animation, stat/panel/list/empty/welcome/menu styling. |
| `frontend/src/components/DashboardShell.tsx` | `EmptyState` only: added a purely decorative, `aria-hidden` inline SVG icon. No logic, props, or behavior changed. |
| `frontend/src/app/pages/ProDashboardPage.css` | Hero, metrics, leads, panels, progress bar, live pill, inline empty. |
| `frontend/src/app/pages/AdminDashboardPage.css` | Hero, stats, panels, list rows. |
| `frontend/src/app/pages/RecordsPage.css` | Table row hover. |
| `frontend/src/app/pages/SchedulePage.css` | Calendar cell transitions. |

---

## Safety confirmation

- **No functionality modified.** All changes are CSS plus one decorative `aria-hidden` SVG in `EmptyState`. No component logic, props, state, API calls, routes, auth, permissions, or business logic were touched.
- **No colors, fonts, branding, or layouts changed.** All new styles use existing design tokens (`--primary`, `--panel`, `--dash-border`, etc.); the two new shadow tokens are additive.
- **Dark mode respected.** New shadow tokens have dark variants; brand washes use `color-mix` against tokens; one hard-coded light background in the admin list was tokenized (improves dark mode).
- **Accessibility & motion:** all new animations (page entrance, menu pop, live-pill pulse, shimmer) are disabled under `prefers-reduced-motion`; the empty-state icon is `aria-hidden`.
- **Mobile:** no layout, breakpoint, or grid changes — only shadows, gradients, transitions, and typography refinements on existing elements.
- **Performance:** no new images, no new dependencies, no new network requests. CSS grew by roughly 1.5 KB gzipped across the affected chunks.

## Verification

- `npm run build` (Astro + Vite production build): **passes**.
- `npm run type-check` (worker TypeScript): **passes**.
- Frontend `tsc --noEmit`: 4 **pre-existing** type errors in `AdminDashboardPage.tsx` / `SettingsPage.tsx` (files not modified by this pass; they do not affect the production build, which compiles via Vite).
- Routes unchanged; login, dashboard loading, and all flows untouched (no JS behavior was modified).
