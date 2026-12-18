// Settings → Linked payments wiring, shared by the property-owner and pro settings pages.
// Markup contract (per method m in apple_pay|venmo|zelle):
//   #pl-<m>-meta    → "Not linked" / "Linked — handle"
//   #pl-<m>-input   → the handle field
//   #pl-<m>-unlink  → Unlink button (hidden until linked)
// Buttons call ppSaveLink(m, this) / ppUnlinkPay(m, this).
// Pro-only debit card row (rides Stripe Connect, no handle stored):
//   #pl-debit-meta + #pl-debit-btn — painted from GET /me/payment-links `debit_card.linked`.

(function () {
  var METHODS = { apple_pay: 'Apple Pay', zelle: 'Zelle', venmo: 'Venmo' };
  function el(id) { return document.getElementById(id); }
  function toast(m, t) { if (window.PP && PP.ui && PP.ui.toast) PP.ui.toast(m, t); }

  function paint(res) {
    var links = (res && res.links) || [];
    Object.keys(METHODS).forEach(function (m) {
      var meta = el('pl-' + m + '-meta');
      if (!meta) return;
      var link = null;
      links.forEach(function (l) { if (l.method === m) link = l; });
      var input = el('pl-' + m + '-input');
      var un = el('pl-' + m + '-unlink');
      if (link) {
        meta.textContent = '✓ Linked — ' + (m === 'venmo' ? '@' : '') + link.handle;
        meta.style.color = '#16a34a';
        meta.style.fontWeight = '800';
        if (input && !input.value) input.value = link.handle;
        if (un) un.style.display = '';
      } else {
        meta.textContent = 'Not linked';
        meta.style.color = '';
        if (un) un.style.display = 'none';
      }
    });
    // Pro debit card row: linked == Stripe Connect payouts onboarded.
    var dMeta = el('pl-debit-meta'), dBtn = el('pl-debit-btn');
    if (dMeta && res && res.debit_card) {
      if (res.debit_card.linked) {
        dMeta.textContent = '✓ Linked — clients can send straight to your debit card';
        dMeta.style.color = '#16a34a';
        dMeta.style.fontWeight = '800';
        if (dBtn) { dBtn.textContent = '✓ Linked'; dBtn.style.background = '#16a34a'; dBtn.style.borderColor = '#16a34a'; }
      } else {
        dMeta.textContent = 'Not linked — set up payouts to receive debit card payments';
        if (dBtn) dBtn.textContent = 'Link debit card';
      }
    }
  }

  // Saved credit/debit cards (owner settings) — rendered into #pl-cards-host when present.
  function paintCards() {
    var host = el('pl-cards-host');
    if (!host || !(window.PP && PP.api && PP.api.payments && PP.api.payments.cards)) return;
    PP.api.payments.cards().then(function (r) {
      if (!r || r.live === false) { host.innerHTML = ''; return; }
      var meta = el('pl-cards-meta');
      if (!r.cards || !r.cards.length) {
        host.innerHTML = '';
        if (meta) { meta.textContent = 'Save a card to send payments in one tap from Messages.'; meta.style.color = ''; meta.style.fontWeight = ''; }
        return;
      }
      if (meta) { meta.textContent = '✓ ' + r.cards.length + ' card' + (r.cards.length === 1 ? '' : 's') + ' saved — one-tap sends in Messages'; meta.style.color = '#16a34a'; meta.style.fontWeight = '800'; }
      host.innerHTML = r.cards.map(function (card) {
        return '<div style="display:flex;align-items:center;gap:10px;padding:10px 12px;border:1px solid ' + (card.default ? '#16a34a' : '#e5e7eb') + ';border-radius:10px;margin-top:8px">' +
          '<span style="font-size:13px;font-weight:900;text-transform:uppercase">' + String(card.brand || 'card').slice(0, 10) + '</span>' +
          '<span style="font-size:13px;font-weight:800;color:#111827">•••• ' + card.last4 + '</span>' +
          '<span style="font-size:12px;color:#6b7280;font-weight:600">exp ' + card.exp_month + '/' + card.exp_year + '</span>' +
          (card.default ? '<span style="font-size:10px;font-weight:800;color:#16a34a;background:#f0fdf4;padding:2px 8px;border-radius:999px">Default</span>' : '') +
          '<span style="margin-left:auto;display:flex;gap:6px">' +
          (card.default ? '' : '<button onclick="ppSendCardDefault(\'' + card.id + '\', this)" style="padding:5px 10px;border-radius:8px;border:1px solid #e5e7eb;background:#fff;font-size:11px;font-weight:800;cursor:pointer;font-family:inherit">Make default</button>') +
          '<button onclick="ppSendCardRemove(\'' + card.id + '\', this)" style="padding:5px 10px;border-radius:8px;border:1px solid #fecaca;background:#fff;color:#dc2626;font-size:11px;font-weight:800;cursor:pointer;font-family:inherit">Remove</button>' +
          '</span></div>';
      }).join('');
    }).catch(function () { /* leave defaults */ });
  }

  window.ppAddSendCard = function (btn) {
    if (!(window.PP && PP.pay && PP.pay.addPaymentCard)) { toast('Card saving is unavailable on this page', 'error'); return; }
    PP.pay.addPaymentCard({ onSuccess: paintCards });
  };
  window.ppSendCardDefault = function (pm, btn) {
    if (btn) btn.disabled = true;
    PP.api.payments.defaultCard(pm).then(function () { toast('✓ Default card updated'); paintCards(); })
      .catch(function (e) { toast((e && e.message) || 'Could not update card', 'error'); if (btn) btn.disabled = false; });
  };
  window.ppSendCardRemove = function (pm, btn) {
    if (!confirm('Remove this card?')) return;
    if (btn) btn.disabled = true;
    PP.api.payments.removeCard(pm).then(function () { toast('✓ Card removed'); paintCards(); })
      .catch(function (e) { toast((e && e.message) || 'Could not remove card', 'error'); if (btn) btn.disabled = false; });
  };

  function load() {
    if (!(window.PP && PP.api && PP.api.paymentLinks)) return;
    PP.api.paymentLinks.mine().then(paint).catch(function () { /* leave defaults */ });
    paintCards();
  }

  window.ppSaveLink = function (method, btn) {
    var input = el('pl-' + method + '-input');
    var handle = ((input && input.value) || '').trim();
    if (!handle) {
      toast('Enter your ' + METHODS[method] + ' ' + (method === 'venmo' ? 'username' : 'phone or email'), 'error');
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    PP.api.paymentLinks.set(method, handle).then(function () {
      toast('✓ ' + METHODS[method] + ' linked');
      load();
    }).catch(function (e) {
      toast((e && e.message) || 'Could not link', 'error');
    }).then(function () {
      if (btn) { btn.disabled = false; btn.textContent = 'Link'; }
    });
  };

  window.ppUnlinkPay = function (method, btn) {
    if (btn) btn.disabled = true;
    PP.api.paymentLinks.remove(method).then(function () {
      var input = el('pl-' + method + '-input');
      if (input) input.value = '';
      toast(METHODS[method] + ' unlinked');
      load();
    }).catch(function (e) {
      toast((e && e.message) || 'Could not unlink', 'error');
    }).then(function () {
      if (btn) btn.disabled = false;
    });
  };

  // Debit-card / Stripe Connect onboarding retired — use Venmo/Zelle/etc. handles.
  window.ppDebitOnboard = function () {
    toast('Stripe Connect payouts are retired. Link Venmo, Zelle, Cash App, PayPal, or Apple Pay instead.', 'error');
  };

  document.addEventListener('pp:auth', load);
})();
