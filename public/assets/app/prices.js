// Live plan pricing for public/marketing pages. Fills every element carrying
//   data-pp-price="<plan>"      → "$9.99"            (amount only)
//   data-pp-price-per="<plan>"  → "$9.99/mo"         (amount + cadence)
// from GET /api/plans (admin-set price overrides included), so page copy can never
// disagree with what Stripe actually charges. The hardcoded text stays as a fallback
// if the request fails. Pages that inject content later can call PP.prices.fill(root).
// Requires api.js (the single fetch boundary).

(function () {
  var plans = null;

  function money(c) { return '$' + (c % 100 === 0 ? (c / 100) : (c / 100).toFixed(2)); }
  function per(interval) { return interval === 'year' ? '/yr' : '/mo'; }

  function apply(root) {
    if (!plans) return;
    var scope = root || document;
    scope.querySelectorAll('[data-pp-price]').forEach(function (el) {
      var p = plans[el.getAttribute('data-pp-price')];
      if (p && p.price_cents) el.textContent = money(p.price_cents);
    });
    scope.querySelectorAll('[data-pp-price-per]').forEach(function (el) {
      var p = plans[el.getAttribute('data-pp-price-per')];
      if (p && p.price_cents) el.textContent = money(p.price_cents) + per(p.interval);
    });
  }

  function fill(root) {
    if (plans) { apply(root); return Promise.resolve(); }
    return PP.api.billing.plans().then(function (r) {
      plans = (r && r.plans) || {};
      apply(root);
    }).catch(function () { /* fallback copy stays */ });
  }

  window.PP = window.PP || {};
  window.PP.prices = { fill: fill, money: money };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { fill(); });
  else fill();
})();
