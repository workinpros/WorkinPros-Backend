# Client call — API Keys setup (cheat sheet)

**Site:** https://workinpros.propertypros.workers.dev  
**Admin:** https://workinpros.propertypros.workers.dev/admin-login → then **Admin → API Keys** tab  
**Goal:** paste each key into its labeled box; box turns **green** when saved.

---

## What to tell the client (30-second opener)

> “We’re going to drop your integration keys into the Admin → API Keys screen.  
> Each key has its own box. Paste → Save → it turns green.  
> Nothing needs a code deploy — keys apply immediately.”

---

## Order to do it (recommended)

1. **Stripe** (secret + publishable together — both test OR both live)
2. **Stripe webhook** (create endpoint, then paste signing secret)
3. **Email from address** (only if their domain is ready on Cloudflare Email Sending)
4. **Google OAuth** (Client ID + Secret + redirect URI registered)
5. **Google Maps** (optional — site works without it)

---

## Exact URLs they must copy (also on the API Keys tab)

| Purpose | URL |
|--------|-----|
| Stripe webhook endpoint | `https://workinpros.propertypros.workers.dev/api/webhooks/stripe` |
| Google OAuth redirect URI | `https://workinpros.propertypros.workers.dev/api/auth/google/callback` |

*(When a custom domain goes live later, update these two URLs in Stripe + Google to match the new domain.)*

---

## Key-by-key guide

### 1) Stripe secret key — `STRIPE_SECRET_KEY`
- **Where:** Stripe Dashboard → **Developers → API keys → Secret key** (Reveal)
- **Looks like:** `sk_test_…` (sandbox) or `sk_live_…` (real money)
- **Paste into:** Admin → API Keys → Stripe secret key → Save → green

### 2) Stripe publishable key — `STRIPE_PUBLISHABLE_KEY`
- **Where:** Same page → **Publishable key**
- **Looks like:** `pk_test_…` or `pk_live_…`
- **Rule:** Must match mode of the secret (test with test, live with live). The admin UI rejects mismatches.

### 3) Stripe webhook secret — `STRIPE_WEBHOOK_SECRET`
- **Where:** Stripe → **Developers → Webhooks → Add endpoint**
  - Endpoint URL: `https://workinpros.propertypros.workers.dev/api/webhooks/stripe`
  - Events to send (minimum): `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`, `payment_intent.succeeded`
  - After create → **Reveal** signing secret (`whsec_…`)
- **Paste into:** Stripe webhook signing secret → Save → green

### 4) Email from — `EMAIL_FROM`
- **Where:** Any address on a domain enabled for **Cloudflare Email Sending**
- **Looks like:** `noreply@their-domain.com`
- **Caveat:** Just pasting the address is not enough if Cloudflare Email Sending isn’t enabled on that domain. Until then, emails log instead of sending.
- **One-time Cloudflare step (you or client):** enable Email Sending for their domain in the Cloudflare dashboard / Wrangler, then set EMAIL_FROM.

### 5) Google Client ID — `GOOGLE_CLIENT_ID`
- **Where:** [Google Cloud Console](https://console.cloud.google.com/) → APIs & Services → **Credentials** → Create **OAuth 2.0 Client ID** (Web application)
- **Authorized redirect URI:** paste  
  `https://workinpros.propertypros.workers.dev/api/auth/google/callback`
- **Looks like:** `….apps.googleusercontent.com`
- **Also needed:** OAuth consent screen configured (External / Testing is fine for demo)

### 6) Google Client Secret — `GOOGLE_CLIENT_SECRET`
- **Where:** Same OAuth client → Client secret  
- **Looks like:** `GOCSPX-…`

### 7) Google Maps key — `GOOGLE_MAPS_KEY` (optional)
- **Where:** Google Cloud → Credentials → API key  
- Enable **Geocoding API** (+ Places if they use address suggest)
- Restrict by HTTP referrer / API later for safety
- Site already falls back to free geocoding if this is missing

---

## What is already OK without keys

| Feature | Without key |
|--------|-------------|
| Browse / post projects / quotes / messages | Works |
| Pro profile photos / portfolio | Works (R2) |
| Stripe subscriptions / card checkout | **Stub** until secret key is set |
| Google “Continue with Google” | Hidden / disabled until both Google keys set |
| Transactional email | Console-only until Email Sending + EMAIL_FROM |
| Maps quality | Free Nominatim fallback |

---

## Pitfalls to avoid on the call

1. **Mixing test + live Stripe keys** — rejected by admin validation. Use a matching pair.
2. **Wrong Google redirect URI** — must be exactly `/api/auth/google/callback` on the live origin.
3. **Webhook missing** — subscriptions may not update after payment; create the endpoint and paste `whsec_`.
4. **Going live (`sk_live_`) mid-demo** — real charges start. Prefer `sk_test_` / `pk_test_` for the call unless they insist on live.
5. **EMAIL_FROM domain not verified** — address saves green, but mail still won’t deliver until Cloudflare Email Sending is enabled.
6. **Don’t paste keys into chat / Slack** — paste straight into Admin boxes. Values are never shown back after save.

---

## After keys are green — quick smoke checks

1. Open **/billing** as a pro → Subscribe → Stripe payment form appears (test card `4242 4242 4242 4242`).
2. Open **/login** → “Continue with Google” works (if Google keys set).
3. Post a project with an address → map/ZIP geocoding works.
4. Trigger forgot-password → email arrives (if Email Sending ready).

---

## Your pre-call checklist

- [ ] Log into admin yourself first: confirm **API Keys** tab loads and shows 7 slots
- [ ] Have the two URLs ready to copy (webhook + Google redirect)
- [ ] Agree with client: **test mode today** vs live
- [ ] Client has Stripe login + Google Cloud project access open
- [ ] Optional: Cloudflare access if they’ll enable Email Sending

---

## If something fails

| Symptom | Likely cause | Fix |
|--------|--------------|-----|
| Save rejected / red toast | Wrong prefix (not `sk_`, `pk_`, `whsec_`, etc.) or test/live mismatch | Paste the matching key |
| Box green but Google login fails | Redirect URI not registered in Google | Add the exact callback URL |
| Box green but no payment modal | Publishable key missing / wrong | Save matching `pk_` key |
| Payments succeed but status stuck | Webhook secret missing / wrong endpoint | Fix webhook + `whsec_` |
| Emails never arrive | Domain not on Cloudflare Email Sending | Enable sending, then set EMAIL_FROM |

---

*Admin UI: each key card turns green when configured. Progress counter shows X/7.*
