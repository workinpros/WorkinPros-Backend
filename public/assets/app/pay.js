// Embedded Stripe subscription checkout (Payment Element in an on-site modal).
// Any element with data-pp-subscribe="<plan>" opens it, or call PP.pay.subscribe(plan, {onSuccess}).
// Works with zero config beyond the Stripe keys; falls back to instant activation in stub mode.

(function () {
  var cfg = null;
  function money(c) { return '$' + ((c || 0) / 100).toFixed(2); }
  function per(interval) { return interval === 'year' ? '/yr' : '/mo'; }
  function toast(m, t) { if (window.PP && PP.ui && PP.ui.toast) PP.ui.toast(m, t); }
  function planLabel(plan) { var p = cfg && cfg.plans && cfg.plans[plan]; return p ? p.label + ' — ' + money(p.price_cents) + per(p.interval) : 'Subscription'; }

  function loadStripeJs() {
    return new Promise(function (res, rej) {
      if (window.Stripe) return res();
      var s = document.createElement('script'); s.src = 'https://js.stripe.com/v3/';
      s.onload = function () { res(); }; s.onerror = function () { rej(new Error('Could not load Stripe.js')); };
      document.head.appendChild(s);
    });
  }
  function close() {
    var m = document.getElementById('pp-pay-modal');
    if (m) { m.remove(); document.documentElement.style.overflow = ''; }
    payLoadingDone(); // safety: never leave the loading screen up behind a closed modal
  }

  // Full-screen loading screen for payment actions: shown the moment a payment button is
  // clicked, hidden when the secure Stripe form is ready (or the flow completes/fails).
  function payLoading(label) {
    if (window.PP && PP.ui && PP.ui.spin) PP.ui.spin(); // injects the pp-rot spinner keyframes
    var ov = document.getElementById('pp-pay-loading');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'pp-pay-loading';
      ov.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:1200;display:flex;' +
        'flex-direction:column;align-items:center;justify-content:center;gap:14px';
      ov.innerHTML = '<div style="width:42px;height:42px;border:4px solid rgba(255,255,255,.35);' +
        'border-top-color:#fff;border-radius:50%;animation:pp-rot .7s linear infinite"></div>' +
        '<div id="pp-pay-loading-label" style="color:#fff;font:800 14px/1.5 system-ui,sans-serif;text-align:center;padding:0 20px"></div>';
      document.body.appendChild(ov);
    }
    var l = document.getElementById('pp-pay-loading-label');
    if (l) l.textContent = label || 'Preparing secure payment…';
  }
  function payLoadingDone() {
    var ov = document.getElementById('pp-pay-loading');
    if (ov) ov.remove();
  }
  // Hide the loading screen once the Stripe Payment Element has actually rendered
  // (with a timeout fallback so it can never get stuck covering the page).
  function hideWhenReady(paymentElement) {
    var t = setTimeout(payLoadingDone, 6000);
    try { paymentElement.on('ready', function () { clearTimeout(t); payLoadingDone(); }); }
    catch (e) { clearTimeout(t); payLoadingDone(); }
  }
  function modal(html, onClose) {
    var ov = document.createElement('div');
    ov.id = 'pp-pay-modal';
    // The overlay itself scrolls (overflow-y:auto) and the card uses margin:auto, so when the
    // Stripe Payment Element grows taller than the viewport the whole modal stays reachable —
    // centered when it fits, scrollable from the top when it doesn't.
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.6);z-index:1000;display:flex;' +
      'overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;padding:24px 16px;font-family:inherit';
    ov.innerHTML = '<div style="background:#fff;border-radius:18px;max-width:440px;width:100%;margin:auto;padding:26px;box-shadow:0 20px 60px rgba(0,0,0,.3)">' + html + '</div>';
    ov.addEventListener('click', function (e) { if (e.target === ov) { close(); if (onClose) onClose(); } });
    document.documentElement.style.overflow = 'hidden'; // scroll the modal, not the page behind it
    document.body.appendChild(ov);
    return ov;
  }

  // subscribe(plan, { onSuccess, onError, onClose }) — onError fires when checkout can't start
  // (e.g. billing not configured); onClose when the user dismisses the card modal unpaid.
  async function subscribe(plan, opts) {
    opts = opts || {};
    payLoading('Preparing secure checkout…');
    if (!cfg) { try { cfg = await PP.api.billing.config(); } catch (e) { cfg = { live: false, plans: {} }; } }
    var res;
    try { res = await PP.api.billing.createSubscription(plan); }
    catch (e) { payLoadingDone(); toast(e.message || 'Could not start checkout', 'error'); if (opts.onError) opts.onError(e); return; }

    // Stub mode (no Stripe keys) → activated instantly.
    if (res.activated || res.live === false) {
      payLoadingDone();
      toast('✓ Subscription activated');
      if (opts.onSuccess) opts.onSuccess(); else setTimeout(function () { location.reload(); }, 900);
      return;
    }

    try { await loadStripeJs(); } catch (e) { payLoadingDone(); toast(e.message, 'error'); if (opts.onError) opts.onError(e); return; }
    var stripe = Stripe(res.publishable_key);
    var elements = stripe.elements({ clientSecret: res.client_secret, appearance: { theme: 'stripe', variables: { colorPrimary: '#dc2626' } } });
    var price = (cfg.plans[plan] || {}).price_cents || 0;
    modal(
      '<div style="font-size:18px;font-weight:900;margin-bottom:4px">Subscribe</div>' +
      '<div style="font-size:13px;color:#64748b;font-weight:700;margin-bottom:18px">' + planLabel(plan) + '</div>' +
      '<div id="pp-pay-element" style="margin-bottom:16px;min-height:40px"></div>' +
      '<div id="pp-pay-err" style="color:#dc2626;font-size:13px;font-weight:700;margin-bottom:10px;display:none"></div>' +
      '<div style="display:flex;gap:10px">' +
      '<button id="pp-pay-cancel" style="flex:1;padding:12px;border-radius:10px;border:1px solid #e5e7eb;background:#fff;font-weight:800;cursor:pointer;font-family:inherit">Cancel</button>' +
      '<button id="pp-pay-submit" style="flex:2;padding:12px;border-radius:10px;border:none;background:#dc2626;color:#fff;font-weight:800;cursor:pointer;font-family:inherit">Subscribe · ' + money(price) + '</button>' +
      '</div>' +
      '<div style="font-size:11px;color:#94a3b8;font-weight:600;margin-top:12px;text-align:center">🔒 Secured by Stripe · cancel anytime</div>',
      opts.onClose
    );
    var pe = elements.create('payment'); pe.mount('#pp-pay-element');
    hideWhenReady(pe);
    document.getElementById('pp-pay-cancel').onclick = function () { close(); if (opts.onClose) opts.onClose(); };
    document.getElementById('pp-pay-submit').onclick = async function () {
      var btn = this, err = document.getElementById('pp-pay-err');
      btn.disabled = true; btn.textContent = 'Processing…'; err.style.display = 'none';
      var out = await stripe.confirmPayment({ elements: elements, redirect: 'if_required' });
      if (out.error) { err.textContent = out.error.message || 'Payment failed'; err.style.display = 'block'; btn.disabled = false; btn.textContent = 'Subscribe · ' + money(price); return; }
      try { await PP.api.billing.confirm(res.subscription_id); } catch (e) {}
      close(); toast('✓ Subscription active!');
      if (opts.onSuccess) opts.onSuccess(); else setTimeout(function () { location.reload(); }, 900);
    };
  }

  // Add / replace the saved card (SetupIntent) — embedded, same modal style.
  async function addCard(opts) {
    opts = opts || {};
    payLoading('Opening secure card form…');
    if (!cfg) { try { cfg = await PP.api.billing.config(); } catch (e) { cfg = { live: false }; } }
    var res;
    try { res = await PP.api.billing.setupIntent(); }
    catch (e) { payLoadingDone(); toast(e.message || 'Could not start', 'error'); return; }
    if (res.live === false) { payLoadingDone(); toast('Card management goes live once Stripe keys are set.'); return; }
    try { await loadStripeJs(); } catch (e) { payLoadingDone(); toast(e.message, 'error'); return; }
    var stripe = Stripe(res.publishable_key);
    var elements = stripe.elements({ clientSecret: res.client_secret, appearance: { theme: 'stripe', variables: { colorPrimary: '#dc2626' } } });
    modal(
      '<div style="font-size:18px;font-weight:900;margin-bottom:4px">Payment method</div>' +
      '<div style="font-size:13px;color:#64748b;font-weight:700;margin-bottom:18px">Saved securely and charged automatically each period.</div>' +
      '<div id="pp-pay-element" style="margin-bottom:16px;min-height:40px"></div>' +
      '<div id="pp-pay-err" style="color:#dc2626;font-size:13px;font-weight:700;margin-bottom:10px;display:none"></div>' +
      '<div style="display:flex;gap:10px">' +
      '<button id="pp-pay-cancel" style="flex:1;padding:12px;border-radius:10px;border:1px solid #e5e7eb;background:#fff;font-weight:800;cursor:pointer;font-family:inherit">Cancel</button>' +
      '<button id="pp-pay-submit" style="flex:2;padding:12px;border-radius:10px;border:none;background:#dc2626;color:#fff;font-weight:800;cursor:pointer;font-family:inherit">Save card</button>' +
      '</div><div style="font-size:11px;color:#94a3b8;font-weight:600;margin-top:12px;text-align:center">🔒 Secured by Stripe</div>'
    );
    var pe = elements.create('payment'); pe.mount('#pp-pay-element');
    hideWhenReady(pe);
    document.getElementById('pp-pay-cancel').onclick = close;
    document.getElementById('pp-pay-submit').onclick = async function () {
      var btn = this, err = document.getElementById('pp-pay-err');
      btn.disabled = true; btn.textContent = 'Saving…'; err.style.display = 'none';
      var out = await stripe.confirmSetup({ elements: elements, redirect: 'if_required' });
      if (out.error) { err.textContent = out.error.message || 'Could not save card'; err.style.display = 'block'; btn.disabled = false; btn.textContent = 'Save card'; return; }
      var pm = out.setupIntent && out.setupIntent.payment_method;
      try { await PP.api.billing.defaultCard(pm); } catch (e) {}
      close(); toast('✓ Card saved');
      if (opts.onSuccess) opts.onSuccess(); else setTimeout(function () { location.reload(); }, 900);
    };
  }

  // ── Cards on file (billing pages' Payment methods card) ─────────────────────
  // Renders the caller's saved cards with default badge + make-default / remove actions.
  // Stub mode (no Stripe keys) leaves the host's placeholder copy untouched.
  var BRAND_STYLE = {
    visa: 'background:#1a1f71;color:#fff;font-style:italic', mastercard: 'background:#eb001b;color:#fff',
    amex: 'background:#007bc1;color:#fff', discover: 'background:#f76b1c;color:#fff',
  };
  function brandChip(brand) {
    var b = String(brand || 'card').toLowerCase();
    var style = BRAND_STYLE[b] || 'background:#374151;color:#fff';
    var label = b === 'visa' ? 'VISA' : b === 'mastercard' ? 'MC' : b === 'amex' ? 'AMEX' : b.slice(0, 4).toUpperCase();
    return '<div style="width:46px;height:30px;border-radius:6px;display:flex;align-items:center;justify-content:center;' +
      'font-size:11px;font-weight:900;flex-shrink:0;letter-spacing:.5px;' + style + '">' + label + '</div>';
  }
  function cardRow(card) {
    var btn = 'padding:6px 12px;border-radius:8px;font-size:11px;font-weight:800;cursor:pointer;font-family:inherit;border:1px solid #e5e7eb;background:#fff;color:#111827';
    return '<div style="display:flex;align-items:center;gap:14px;padding:14px 16px;border:1px solid ' + (card.default ? '#111827' : '#e5e7eb') + ';' +
      'border-radius:12px;margin-bottom:10px;background:' + (card.default ? '#fafafa' : '#fff') + '">' +
      brandChip(card.brand) +
      '<div style="flex:1;min-width:0;text-align:left">' +
      '<div style="font-size:14px;font-weight:800;color:#111827">•••• •••• •••• ' + card.last4 +
      (card.default ? ' <span style="font-size:10px;font-weight:800;color:#16a34a;background:#f0fdf4;padding:2px 8px;border-radius:999px;margin-left:8px;vertical-align:middle">Default</span>' : '') + '</div>' +
      '<div style="font-size:12px;color:#6b7280;margin-top:2px;font-weight:600">Expires ' + card.exp_month + '/' + card.exp_year + '</div></div>' +
      '<div style="display:flex;gap:6px;flex-shrink:0">' +
      (card.default ? '' :
        '<button style="' + btn + '" onclick="PP.pay._makeDefault(\'' + card.id + '\', this)">Make default</button>' +
        '<button style="' + btn + ';color:#dc2626;border-color:#fecaca" onclick="PP.pay._removeCard(\'' + card.id + '\', this)">Remove</button>') +
      '</div></div>';
  }
  var cardsHost = null;
  async function renderCards(host) {
    if (host) cardsHost = host;
    if (!cardsHost) return;
    var res;
    try { res = await PP.api.billing.paymentMethods(); } catch (e) { return; }
    if (!res || res.live === false) return; // stub mode: keep the page's placeholder copy
    if (!res.cards || !res.cards.length) {
      cardsHost.innerHTML = 'No card on file yet — use “+ Add / update card” to save one for automatic billing.';
      return;
    }
    cardsHost.style.border = 'none';
    cardsHost.style.padding = '0';
    cardsHost.style.textAlign = 'left';
    cardsHost.innerHTML = res.cards.map(cardRow).join('');
  }
  async function makeDefault(pm, btn) {
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    try { await PP.api.billing.defaultCard(pm); toast('✓ Default card updated'); }
    catch (e) { toast(e.message || 'Could not update card', 'error'); }
    renderCards();
  }
  async function removeCardOnFile(pm, btn) {
    if (!confirm('Remove this card from your account?')) return;
    if (btn) { btn.disabled = true; btn.textContent = 'Removing…'; }
    try { await PP.api.billing.removeCard(pm); toast('✓ Card removed'); }
    catch (e) { toast(e.message || 'Could not remove card', 'error'); }
    renderCards();
  }

  // Pay for a job (live Stripe) — accepted quote, awarded Quick Job bid, or pay-later booking.
  // res = API response with a `payment` block. The confirm call after the card succeeds is
  // configurable via opts.confirm(paymentIntentId); the default keeps the original quote flow.
  async function jobPayment(acceptRes, quoteId, opts) {
    opts = opts || {};
    var confirmFn = opts.confirm || function (pi) { return PP.api.quotes.confirmAccept(quoteId, pi); };
    var pay = acceptRes && acceptRes.payment;
    if (!pay || pay.captured || !pay.requires_payment) {
      payLoadingDone();
      if (opts.onSuccess) opts.onSuccess(acceptRes);
      return acceptRes;
    }
    payLoading('Opening secure payment…');
    try { await loadStripeJs(); } catch (e) { payLoadingDone(); toast(e.message, 'error'); if (opts.onError) opts.onError(e); return; }
    var stripe = Stripe(pay.publishable_key);
    var elements = stripe.elements({ clientSecret: pay.client_secret, appearance: { theme: 'stripe', variables: { colorPrimary: '#dc2626' } } });
    var amt = pay.amount_cents || 0;
    modal(
      '<div style="font-size:18px;font-weight:900;margin-bottom:4px">Pay to book this job</div>' +
      '<div style="font-size:13px;color:#64748b;font-weight:700;margin-bottom:8px">Secure payment · ' + money(amt) + ' total</div>' +
      '<div style="font-size:12px;color:#64748b;font-weight:600;margin-bottom:18px;line-height:1.45">Your payment is held by Property Pros until you confirm the job is done — then it releases to your pro. The job can\'t start until this is paid.</div>' +
      '<div id="pp-pay-element" style="margin-bottom:16px;min-height:40px"></div>' +
      '<div id="pp-pay-err" style="color:#dc2626;font-size:13px;font-weight:700;margin-bottom:10px;display:none"></div>' +
      '<div style="display:flex;gap:10px">' +
      '<button id="pp-pay-cancel" style="flex:1;padding:12px;border-radius:10px;border:1px solid #e5e7eb;background:#fff;font-weight:800;cursor:pointer;font-family:inherit">Not now</button>' +
      '<button id="pp-pay-submit" style="flex:2;padding:12px;border-radius:10px;border:none;background:#16a34a;color:#fff;font-weight:800;cursor:pointer;font-family:inherit">Pay ' + money(amt) + '</button>' +
      '</div><div style="font-size:11px;color:#94a3b8;font-weight:600;margin-top:12px;text-align:center">🔒 Secured by Stripe · Held until job completion</div>',
      opts.onClose
    );
    var pe = elements.create('payment'); pe.mount('#pp-pay-element');
    hideWhenReady(pe);
    return new Promise(function (resolve, reject) {
      document.getElementById('pp-pay-cancel').onclick = function () { close(); if (opts.onClose) opts.onClose(); reject(new Error('cancelled')); };
      document.getElementById('pp-pay-submit').onclick = async function () {
        var btn = this, err = document.getElementById('pp-pay-err');
        btn.disabled = true; btn.textContent = 'Processing…'; err.style.display = 'none';
        var out = await stripe.confirmPayment({ elements: elements, redirect: 'if_required' });
        if (out.error) { err.textContent = out.error.message || 'Payment failed'; err.style.display = 'block'; btn.disabled = false; btn.textContent = 'Pay ' + money(amt); return; }
        var pi = out.paymentIntent && out.paymentIntent.id;
        // Stripe charged the card; our backend still has to record the capture. If that
        // call fails, retry once — and never claim success we can't back up (the webhook
        // safety net will still reconcile it server-side).
        var confirmed = false;
        try { await confirmFn(pi); confirmed = true; }
        catch (e1) {
          try { await confirmFn(pi); confirmed = true; } catch (e2) {}
        }
        close();
        toast(confirmed ? '✓ Payment complete — booking confirmed!'
          : 'Payment received — confirmation is still syncing. It will show as paid shortly.', confirmed ? undefined : 'error');
        if (opts.onSuccess) opts.onSuccess(acceptRes); else resolve(acceptRes);
      };
    });
  }

  // ── Payout onboarding INSIDE the site ─────────────────────────────────────
  // Stripe's embedded account-onboarding component in an on-site modal: identity check +
  // the debit card (or bank account) the pro's money goes to. Falls back to the hosted
  // Stripe flow in a popup window when Account Sessions can't serve the account.
  var connectJsPromise = null;
  function loadConnectJs() {
    if (window.StripeConnect && window.StripeConnect.init) return Promise.resolve();
    if (connectJsPromise) return connectJsPromise;
    connectJsPromise = new Promise(function (res, rej) {
      var s = document.createElement('script');
      s.src = 'https://connect-js.stripe.com/v1.0/connect.js';
      s.onload = function () { res(); };
      s.onerror = function () { connectJsPromise = null; rej(new Error('Could not load Stripe onboarding')); };
      document.head.appendChild(s);
    });
    return connectJsPromise;
  }

  async function connectOnboardEmbedded(opts) {
    opts = opts || {};
    payLoadingDone();
    toast('Stripe Connect payouts are retired. Link Venmo, Zelle, Cash App, PayPal, or Apple Pay in Settings.', 'error');
    if (opts.onDone) opts.onDone();
    return;
    /* legacy Connect onboarding below (unreachable) */
    var done = function () { if (opts.onDone) opts.onDone(); };
    payLoading('Opening secure payout setup…');
    var res;
    try { res = await PP.api.billing.embeddedConnectSession(); }
    catch (e) { payLoadingDone(); toast(e.message || 'Could not start payout setup', 'error'); return; }

    // Stub mode (no Stripe keys) — activated instantly.
    if (res.activated || res.live === false) {
      payLoadingDone(); toast('✓ Payouts ready');
      done();
      return;
    }

    // Hosted fallback: same form on Stripe's domain, but in a popup so the site stays open.
    if (res.fallback && res.url) {
      payLoadingDone();
      var w = window.open(res.url, 'pp-connect-onboard', 'popup,width=480,height=760');
      if (!w) { location.href = res.url; return; } // popup blocked → full redirect
      toast('Finish payout setup in the Stripe window, then come back here.');
      var t = setInterval(function () { if (w.closed) { clearInterval(t); done(); } }, 800);
      return;
    }

    try { await loadConnectJs(); } catch (e) { payLoadingDone(); toast(e.message, 'error'); return; }
    var instance;
    try {
      var firstSecret = res.client_secret;
      instance = window.StripeConnect.init({
        publishableKey: res.publishable_key,
        fetchClientSecret: function () {
          // First render uses the secret we already hold; component refreshes mint a new one.
          if (firstSecret) { var cs = firstSecret; firstSecret = null; return Promise.resolve(cs); }
          return PP.api.billing.embeddedConnectSession().then(function (r) {
            if (!r.client_secret) throw new Error('Session expired — reopen payout setup');
            return r.client_secret;
          });
        },
        appearance: { variables: { colorPrimary: '#dc2626', fontFamily: 'system-ui, -apple-system, sans-serif' } },
      });
    } catch (e) {
      payLoadingDone(); toast('Could not open payout setup — please try again.', 'error');
      return;
    }
    var ov = modal(
      '<div style="font-size:18px;font-weight:900;margin-bottom:2px">Set up payouts</div>' +
      '<div style="font-size:12.5px;color:#64748b;font-weight:600;margin-bottom:14px">Verify your identity, then add the debit card (or bank account) your money goes to. Handled entirely by Stripe — Property Pros never sees or stores your numbers.</div>' +
      '<div id="pp-connect-mount" style="min-height:340px"></div>' +
      '<div style="font-size:11px;color:#94a3b8;font-weight:600;margin-top:12px;text-align:center">🔒 Secured by Stripe</div>',
      done // overlay click closes → refresh caller state
    );
    var card = ov.firstElementChild;
    if (card) card.style.maxWidth = '560px'; // onboarding form needs more room than the card modals
    var component = instance.create('account-onboarding');
    try { if (component.setOnExit) component.setOnExit(function () { close(); done(); }); } catch (e) {}
    document.getElementById('pp-connect-mount').appendChild(component);
    payLoadingDone();
  }

  // Save a credit/debit card WITHOUT a subscription (SetupIntent via /payments/setup-card).
  // Property owners use this from Settings → Linked payments so chat sends are one tap.
  async function addPaymentCard(opts) {
    opts = opts || {};
    payLoading('Opening secure card form…');
    var res;
    try { res = await PP.api.payments.setupCard(); }
    catch (e) { payLoadingDone(); toast(e.message || 'Could not start', 'error'); return; }
    if (res.live === false) { payLoadingDone(); toast('Card saving goes live once Stripe keys are set.'); return; }
    try { await loadStripeJs(); } catch (e) { payLoadingDone(); toast(e.message, 'error'); return; }
    var stripe = Stripe(res.publishable_key);
    var elements = stripe.elements({ clientSecret: res.client_secret, appearance: { theme: 'stripe', variables: { colorPrimary: '#16a34a' } } });
    modal(
      '<div style="font-size:18px;font-weight:900;margin-bottom:4px">Add a card</div>' +
      '<div style="font-size:13px;color:#64748b;font-weight:700;margin-bottom:18px">Saved securely by Stripe for sending payments — Property Pros never sees the number.</div>' +
      '<div id="pp-pay-element" style="margin-bottom:16px;min-height:40px"></div>' +
      '<div id="pp-pay-err" style="color:#dc2626;font-size:13px;font-weight:700;margin-bottom:10px;display:none"></div>' +
      '<div style="display:flex;gap:10px">' +
      '<button id="pp-pay-cancel" style="flex:1;padding:12px;border-radius:10px;border:1px solid #e5e7eb;background:#fff;font-weight:800;cursor:pointer;font-family:inherit">Cancel</button>' +
      '<button id="pp-pay-submit" style="flex:2;padding:12px;border-radius:10px;border:none;background:#16a34a;color:#fff;font-weight:800;cursor:pointer;font-family:inherit">Save card</button>' +
      '</div><div style="font-size:11px;color:#94a3b8;font-weight:600;margin-top:12px;text-align:center">🔒 Secured by Stripe</div>'
    );
    var pe = elements.create('payment'); pe.mount('#pp-pay-element');
    hideWhenReady(pe);
    document.getElementById('pp-pay-cancel').onclick = close;
    document.getElementById('pp-pay-submit').onclick = async function () {
      var btn = this, err = document.getElementById('pp-pay-err');
      btn.disabled = true; btn.textContent = 'Saving…'; err.style.display = 'none';
      var out = await stripe.confirmSetup({ elements: elements, redirect: 'if_required' });
      if (out.error) { err.textContent = out.error.message || 'Could not save card'; err.style.display = 'block'; btn.disabled = false; btn.textContent = 'Save card'; return; }
      var pm = out.setupIntent && out.setupIntent.payment_method;
      try { if (pm) await PP.api.payments.defaultCard(pm); } catch (e) {}
      close(); toast('✓ Card saved');
      if (opts.onSuccess) opts.onSuccess();
    };
  }

  // Send money to a pro from chat (credit/debit leg of the Send menu). A saved card is a
  // one-tap charge; otherwise a Payment Element collects the card (and saves it for next
  // time). The backend transfers the full amount to the pro's connected payout account.
  // sendMoney({ toUserId, amountCents, toName, onSuccess, onClose })
  async function sendMoney(opts) {
    opts = opts || {};
    var amt = opts.amountCents || 0;
    payLoading('Starting secure payment…');

    // Saved cards → chooser (one-tap send) with "use another card" falling through.
    var saved = [];
    try {
      var cr = await PP.api.payments.cards();
      if (cr && cr.live && cr.cards && cr.cards.length) saved = cr.cards;
    } catch (e) { /* chooser is optional — fall through to the card form */ }
    if (saved.length) {
      payLoadingDone();
      var rows = saved.slice(0, 4).map(function (card, i) {
        return '<button class="pp-saved-card" data-pm="' + card.id + '" style="display:flex;align-items:center;gap:12px;width:100%;' +
          'padding:12px 14px;border:1px solid ' + (card.default ? '#16a34a' : '#e5e7eb') + ';border-radius:12px;background:#fff;cursor:pointer;' +
          'font-family:inherit;margin-bottom:8px;text-align:left">' + brandChip(card.brand) +
          '<span style="font-size:14px;font-weight:800;color:#111827">•••• ' + card.last4 +
          (card.default ? ' <span style="font-size:10px;font-weight:800;color:#16a34a;background:#f0fdf4;padding:2px 8px;border-radius:999px;margin-left:6px">Default</span>' : '') +
          '</span><span style="margin-left:auto;font-size:12px;font-weight:800;color:#16a34a">Send ' + money(amt) + ' →</span></button>';
      }).join('');
      var ov = modal(
        '<div style="font-size:18px;font-weight:900;margin-bottom:4px">Send ' + money(amt) + '</div>' +
        '<div style="font-size:13px;color:#64748b;font-weight:700;margin-bottom:16px">To ' + (opts.toName || 'your pro') + ' · pick a card</div>' +
        rows +
        '<button id="pp-send-newcard" style="display:block;width:100%;padding:12px;border-radius:12px;border:1px dashed #cbd5e1;background:#f8fafc;font-weight:800;cursor:pointer;font-family:inherit;color:#334155;margin-bottom:10px">+ Use another card</button>' +
        '<button id="pp-pay-cancel" style="display:block;width:100%;padding:11px;border-radius:10px;border:1px solid #e5e7eb;background:#fff;font-weight:800;cursor:pointer;font-family:inherit">Cancel</button>' +
        '<div style="font-size:11px;color:#94a3b8;font-weight:600;margin-top:12px;text-align:center">🔒 Secured by Stripe</div>',
        opts.onClose
      );
      document.getElementById('pp-pay-cancel').onclick = function () { close(); if (opts.onClose) opts.onClose(); };
      document.getElementById('pp-send-newcard').onclick = function () { close(); sendMoneyWithForm(opts); };
      ov.querySelectorAll('.pp-saved-card').forEach(function (btn) {
        btn.onclick = async function () {
          ov.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
          btn.style.opacity = '.6';
          try {
            var r = await PP.api.payments.send({
              to_user_id: opts.toUserId, amount_cents: amt, method: 'debit_card',
              payment_method: btn.getAttribute('data-pm'),
            });
            close(); toast('✓ Sent ' + money(amt));
            if (opts.onSuccess) opts.onSuccess(r);
          } catch (e) {
            close();
            if (e.data && e.data.saved_card_failed) {
              toast('That card could not be charged — enter it manually.', 'warn');
              sendMoneyWithForm(opts);
            } else {
              toast(e.message || 'Could not send payment', 'error');
              if (opts.onError) opts.onError(e);
            }
          }
        };
      });
      return;
    }
    return sendMoneyWithForm(opts, true);
  }

  // The card-form leg (Payment Element). alreadyLoading skips re-showing the spinner.
  async function sendMoneyWithForm(opts, alreadyLoading) {
    opts = opts || {};
    var amt = opts.amountCents || 0;
    if (!alreadyLoading) payLoading('Starting secure payment…');
    var res;
    try {
      res = await PP.api.payments.send({ to_user_id: opts.toUserId, amount_cents: amt, method: 'debit_card' });
    } catch (e) {
      payLoadingDone(); toast(e.message || 'Could not start payment', 'error');
      if (opts.onError) opts.onError(e); return;
    }
    // Stub mode (no Stripe keys) — recorded instantly.
    if (res.captured || res.live === false) {
      payLoadingDone(); toast('✓ Sent ' + money(amt));
      if (opts.onSuccess) opts.onSuccess(res);
      return res;
    }
    try { await loadStripeJs(); } catch (e) { payLoadingDone(); toast(e.message, 'error'); if (opts.onError) opts.onError(e); return; }
    var stripe = Stripe(res.publishable_key);
    var elements = stripe.elements({ clientSecret: res.client_secret, appearance: { theme: 'stripe', variables: { colorPrimary: '#16a34a' } } });
    modal(
      '<div style="font-size:18px;font-weight:900;margin-bottom:4px">Send ' + money(amt) + '</div>' +
      '<div style="font-size:13px;color:#64748b;font-weight:700;margin-bottom:8px">To ' + (opts.toName || 'your pro') + ' · goes straight to their debit card</div>' +
      '<div id="pp-pay-element" style="margin-bottom:16px;min-height:40px"></div>' +
      '<div id="pp-pay-err" style="color:#dc2626;font-size:13px;font-weight:700;margin-bottom:10px;display:none"></div>' +
      '<div style="display:flex;gap:10px">' +
      '<button id="pp-pay-cancel" style="flex:1;padding:12px;border-radius:10px;border:1px solid #e5e7eb;background:#fff;font-weight:800;cursor:pointer;font-family:inherit">Cancel</button>' +
      '<button id="pp-pay-submit" style="flex:2;padding:12px;border-radius:10px;border:none;background:#16a34a;color:#fff;font-weight:800;cursor:pointer;font-family:inherit">Send ' + money(amt) + '</button>' +
      '</div><div style="font-size:11px;color:#94a3b8;font-weight:600;margin-top:12px;text-align:center">🔒 Secured by Stripe</div>',
      opts.onClose
    );
    var pe = elements.create('payment'); pe.mount('#pp-pay-element');
    hideWhenReady(pe);
    document.getElementById('pp-pay-cancel').onclick = function () { close(); if (opts.onClose) opts.onClose(); };
    document.getElementById('pp-pay-submit').onclick = async function () {
      var btn = this, err = document.getElementById('pp-pay-err');
      btn.disabled = true; btn.textContent = 'Sending…'; err.style.display = 'none';
      var out = await stripe.confirmPayment({ elements: elements, redirect: 'if_required' });
      if (out.error) { err.textContent = out.error.message || 'Payment failed'; err.style.display = 'block'; btn.disabled = false; btn.textContent = 'Send ' + money(amt); return; }
      // The card is charged; recording + transfer happen server-side. Retry once — the
      // hourly cron reconciles any send that still slips through.
      var confirmed = false;
      try { await PP.api.payments.confirmSend(res.id); confirmed = true; }
      catch (e1) { try { await PP.api.payments.confirmSend(res.id); confirmed = true; } catch (e2) {} }
      close();
      toast(confirmed ? '✓ Sent ' + money(amt) : 'Payment received — it will show as sent shortly.', confirmed ? undefined : 'error');
      if (opts.onSuccess) opts.onSuccess(res);
    };
  }

  // Pay-later: (re)open payment for a booking the property owner accepted but hasn't paid.
  // Used by the "Pay now" banner and by the complete flow when the API answers 402.
  async function payBooking(bookingId, opts) {
    opts = opts || {};
    payLoading('Starting secure payment…');
    var res;
    try { res = await PP.api.bookings.pay(bookingId); }
    catch (e) { payLoadingDone(); toast(e.message || 'Could not start payment', 'error'); if (opts.onError) opts.onError(e); return; }
    if (res.payment && res.payment.captured) {
      payLoadingDone();
      toast('✓ Payment already complete');
      if (opts.onSuccess) opts.onSuccess(res);
      return res;
    }
    return jobPayment(res, null, {
      confirm: function (pi) { return PP.api.bookings.payConfirm(bookingId, pi); },
      onSuccess: opts.onSuccess, onError: opts.onError, onClose: opts.onClose,
    });
  }

  window.PP = window.PP || {};
  window.PP.pay = {
    subscribe: subscribe, addCard: addCard, renderCards: renderCards, jobPayment: jobPayment,
    payBooking: payBooking, sendMoney: sendMoney, connectOnboardEmbedded: connectOnboardEmbedded,
    addPaymentCard: addPaymentCard,
    loading: payLoading, loadingDone: payLoadingDone,
    _makeDefault: makeDefault, _removeCard: removeCardOnFile,
  };
  document.addEventListener('click', function (e) {
    var s = e.target.closest && e.target.closest('[data-pp-subscribe]');
    if (s) { e.preventDefault(); subscribe(s.getAttribute('data-pp-subscribe')); return; }
    var a = e.target.closest && e.target.closest('[data-pp-add-card]');
    if (a) { e.preventDefault(); addCard(); }
  });
})();
