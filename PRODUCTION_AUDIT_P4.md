# P4 — SEO, Internationalization, Search Visibility & Marketing Readiness

**Status:** Complete (implementation + build verified)  
**Date:** 2026-07-30  
**Scope:** Discoverability / indexability / i18n only. No marketplace features, redesigns, or final polish.

---

## Summary

WorkinPros was a single Astro SPA shell (`index.html` + React). Crawlers only saw home meta; portals risked being treated like public pages; i18n covered dashboard nav only.

P4 ships:

1. **Static marketing HTML** for key public pages (crawlable without JS)
2. **robots.txt + sitemap.xml** targeting `https://workinpros.com`
3. **Canonical / OG / Twitter / JSON-LD** on marketing pages + SPA meta sync
4. **Language switcher** on the public header + expanded EN/ES catalogs
5. **Portal/auth noindex** so authenticated surfaces stay out of search

---

## Phase 1 — SEO audit fixes

| Area | Finding | Fix |
|------|---------|-----|
| Titles / descriptions | Home hardcoded to workers.dev; SPA titles only | `index.astro` + `SeoHead` + marketing layouts |
| Canonical / OG / Twitter | Wrong origin / incomplete | Canonical + OG + Twitter on static pages; SPA updates on route change |
| robots.txt | Missing | `frontend/public/robots.txt` → `dist/robots.txt` |
| sitemap.xml | Missing | `frontend/public/sitemap.xml` |
| H1 / crawl content | SPA-only home | `#seo-home` crawl block on index; static H1s on marketing pages |
| Internal links | Weak footer/header on static | MarketingLayout nav/footer |
| Image alt | Empty alts on some pro media | Banner/logo/directory alts |
| 404 | Soft SPA 404 only | React `NotFoundPage` (translated); CF SPA fallback unchanged |
| Redirects | Legacy aliases already in Worker/App | Left as-is (P1/P0) |

---

## Phase 2 — SPA indexing strategy

**Chosen approach:** hybrid static HTML for marketing + SPA for interactive/auth routes.

- Cloudflare `not_found_handling = "single-page-application"` still serves the React app for unknown paths.
- Real files win when present: `how-it-works.html`, `pricing.html`, `about.html`, landings, `terms.html`, `privacy.html`.
- Dev `spaFallback` **excludes** those static routes so local serves Astro pages.
- Interactive public routes stay SPA-only: `/find-a-pro`, `/post-project`, `/login`, `/pro/:id` (JS rendering + client meta/JSON-LD).
- Authenticated portals remain SPA + `noindex` + robots `Disallow`.

---

## Phase 3 — Structured data

| Schema | Where |
|--------|--------|
| Organization | `index.astro`, `about.astro` |
| WebSite + SearchAction | `index.astro` |
| Service | `index.astro` |
| FAQPage | `how-it-works.astro` |
| Product / Offer | `pricing.astro` |
| BreadcrumbList | how-it-works, pricing, about, terms, privacy |
| WebPage | role landings |
| LocalBusiness (+ AggregateRating / Review) | `/pro/:id` via client JSON-LD |
| ItemList of LocalBusiness | `/find-a-pro` when results load |

Validate in Google Rich Results Test after deploy to the production origin.

---

## Phase 4 — i18n

**Done**

- Expanded `en.ts` keys: header, footer, marketing shell, common errors
- Full Spanish (`es.ts`) for those keys
- `pt` / `ht` / `cv` fall back to English for new keys (existing portal keys remain)
- Header language `<select>` (all 5 locales)
- Footer + skip link + 404 use `useT()`
- `document.documentElement.lang` still updated by `LocaleProvider`

**Remaining (not XL-blocking for launch)**

- Most marketing React page body copy still English (`HomePage`, `HowItWorksPage`, etc.)
- Portal page bodies / toasts / form labels largely English
- Email templates (Worker) English-only
- Static Astro marketing HTML is English-only (correct for primary SEO locale)

---

## Phase 5 — Marketing pages

Static + SPA content answers:

- **What is WorkinPros?** — home SEO block, About, How it works  
- **Why homeowners?** — owner landing, how-it-works, pricing (free for owners)  
- **Why pros?** — pro landing, pricing (flat monthly, no per-lead)  
- **Why realtors?** — realtor landing  

---

## Phase 6 — Technical cleanup

- Fixed portal detection so `/property-owner-landing` is **not** treated as a portal (header/footer/SEO restored)
- Auth routes: robots Disallow + SeoHead `noindex` (`/login`, password reset, verify, portals)
- Canonical origin centralized in `frontend/src/lib/site.ts` → `https://workinpros.com`
- `PUBLIC_ORIGIN` in `wrangler.toml` still workers.dev until DNS cutover (comment added)

---

## Build verification

`npm run build` — **passed**

Confirmed in `dist/`:

- `robots.txt`, `sitemap.xml`
- `index.html`, `how-it-works.html`, `pricing.html`, `about.html`, `terms.html`, `privacy.html`, landings

---

## Remaining SEO issues

1. **Custom domain:** SEO URLs assume `workinpros.com`; live Worker is still `*.workers.dev` until DNS attaches.
2. **Dynamic pro sitemap:** individual `/pro/:id` URLs are Allow’d but not enumerated in sitemap (needs a generated sitemap index when directory scale justifies it).
3. **Location / service landing pages:** no city×trade programmatic pages yet (future growth SEO).
4. **`/find-a-pro` / `/contact` / `/blog`:** SPA-first; rely on JS rendering + client meta (no static HTML twin).
5. **Duplicate content:** hard refresh on marketing URLs serves Astro HTML; in-SPA navigation serves React twins — content aligned but not identical; use consistent canonicals (done).

---

## Launch recommendations

1. Point `workinpros.com` at the Worker; set `PUBLIC_ORIGIN=https://workinpros.com`.
2. Deploy so `dist` static HTML + robots/sitemap ship.
3. Submit sitemap in Google Search Console / Bing Webmaster.
4. Run Rich Results Test on `/`, `/how-it-works`, `/pricing`, a sample `/pro/:id`.
5. Keep portals Disallow’d; spot-check that `/dashboard` returns `noindex` after login navigation.
6. Next i18n tranche: Home + How it works + Pricing React copy → ES (then HT/PT/CV).
