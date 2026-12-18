// Shared US address autocomplete. Attaches to any `input[data-pp-address]` and shows suggestions
// from /api/geo/suggest (same-origin, so it works within the site CSP — the Worker calls the
// geocoder server-side). Picking a suggestion fills the input and fires input/change events, so any
// existing "geocode on save" logic still runs. Call PP.address.init(root) after injecting new inputs.
(function () {
  function suggest(q) {
    return fetch('/api/geo/suggest?q=' + encodeURIComponent(q), { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : { suggestions: [] }; })
      .then(function (d) { return (d && d.suggestions) || []; })
      .catch(function () { return []; });
  }

  function attach(input) {
    if (!input || input.getAttribute('data-pp-ac') === '1') return;
    input.setAttribute('data-pp-ac', '1');
    input.setAttribute('autocomplete', 'off');
    var box = null, timer = null;

    function close() { if (box) { box.remove(); box = null; } }

    function open(list) {
      close();
      if (!list.length) return;
      var wrap = input.parentElement || input;
      if (getComputedStyle(wrap).position === 'static') wrap.style.position = 'relative';
      box = document.createElement('div');
      box.className = 'pp-ac';
      box.style.cssText = 'position:absolute;top:100%;left:0;right:0;z-index:9999;background:#fff;border:1px solid #e5e7eb;' +
        'border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.14);margin-top:4px;max-height:250px;overflow:auto';
      list.forEach(function (s) {
        var it = document.createElement('div');
        it.textContent = s.label;
        it.style.cssText = 'padding:10px 13px;font-size:13px;color:#111827;cursor:pointer;border-bottom:1px solid #f1f5f9;line-height:1.4';
        it.addEventListener('mouseenter', function () { it.style.background = '#f8fafc'; });
        it.addEventListener('mouseleave', function () { it.style.background = '#fff'; });
        // mousedown (not click) so it fires before the input's blur closes the box.
        it.addEventListener('mousedown', function (e) {
          e.preventDefault();
          input.value = s.label;
          close();
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        });
        box.appendChild(it);
      });
      wrap.appendChild(box);
    }

    input.addEventListener('input', function () {
      var q = input.value.trim();
      if (timer) clearTimeout(timer);
      if (q.length < 3) { close(); return; }
      timer = setTimeout(function () { suggest(q).then(open); }, 280);
    });
    input.addEventListener('blur', function () { setTimeout(close, 160); });
    input.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
  }

  function init(root) {
    var scope = root || document;
    var nodes = scope.querySelectorAll ? scope.querySelectorAll('input[data-pp-address]') : [];
    [].slice.call(nodes).forEach(attach);
  }

  // Best-effort parse of a saved US address string ("123 Main St, Brockton, MA 02301" or a
  // verbose Nominatim label "123, Main Street, Brockton, Plymouth County, Massachusetts, 02301,
  // United States") into { street, city, state, zip } for prefilling settings forms.
  var STATE_ABBR = { alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT', delaware: 'DE', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY' };
  function parseUS(a) {
    a = String(a || '').trim();
    var out = { street: '', city: '', state: '', zip: '' };
    if (!a) return out;
    var parts = a.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    var m = a.match(/\b([A-Z]{2})\s+(\d{5})(?:-\d{4})?\b/);
    if (m) { out.state = m[1]; out.zip = m[2]; }
    if (!out.zip) { var z = a.match(/\b(\d{5})(?:-\d{4})?\b/); if (z) out.zip = z[1]; }
    if (!out.state) {
      var low = a.toLowerCase();
      for (var name in STATE_ABBR) { if (low.indexOf(name) !== -1) { out.state = STATE_ABBR[name]; break; } }
    }
    // Nominatim labels split the house number into its own part: "123, Main Street, City, …".
    var cityIdx = 1;
    if (/^\d+[A-Za-z]?$/.test(parts[0] || '') && parts[1]) { out.street = parts[0] + ' ' + parts[1]; cityIdx = 2; }
    else out.street = parts[0] || '';
    if (parts.length > cityIdx) out.city = (parts[cityIdx] || '').replace(/\b[A-Z]{2}\b\s*\d{5}(?:-\d{4})?\s*$/, '').trim();
    return out;
  }

  window.PP = window.PP || {};
  window.PP.address = { init: init, attach: attach, parseUS: parseUS };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { init(); });
  else init();
})();
