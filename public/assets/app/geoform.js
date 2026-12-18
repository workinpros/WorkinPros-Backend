// US state dropdowns + ZIP→state autofill for signup/address forms. Fully self-contained
// (no network — the CSP blocks third-party APIs), so it works offline and in stub mode.
//
// Markup contract:
//   <select data-pp-state>…</select>   → populated with US states (value = 2-letter code)
//   <input  data-pp-zip>               → on a valid 5-digit ZIP, auto-selects the state in the
//                                        nearest scope (.form-step → .right-panel → document),
//                                        unless the user has manually changed that state select.
// Call PP.geoform.init() after the DOM is ready (or let the auto-init on DOMContentLoaded run).

(function () {
  var STATES = [
    ['AL', 'Alabama'], ['AK', 'Alaska'], ['AZ', 'Arizona'], ['AR', 'Arkansas'], ['CA', 'California'],
    ['CO', 'Colorado'], ['CT', 'Connecticut'], ['DE', 'Delaware'], ['DC', 'District of Columbia'],
    ['FL', 'Florida'], ['GA', 'Georgia'], ['HI', 'Hawaii'], ['ID', 'Idaho'], ['IL', 'Illinois'],
    ['IN', 'Indiana'], ['IA', 'Iowa'], ['KS', 'Kansas'], ['KY', 'Kentucky'], ['LA', 'Louisiana'],
    ['ME', 'Maine'], ['MD', 'Maryland'], ['MA', 'Massachusetts'], ['MI', 'Michigan'], ['MN', 'Minnesota'],
    ['MS', 'Mississippi'], ['MO', 'Missouri'], ['MT', 'Montana'], ['NE', 'Nebraska'], ['NV', 'Nevada'],
    ['NH', 'New Hampshire'], ['NJ', 'New Jersey'], ['NM', 'New Mexico'], ['NY', 'New York'],
    ['NC', 'North Carolina'], ['ND', 'North Dakota'], ['OH', 'Ohio'], ['OK', 'Oklahoma'], ['OR', 'Oregon'],
    ['PA', 'Pennsylvania'], ['RI', 'Rhode Island'], ['SC', 'South Carolina'], ['SD', 'South Dakota'],
    ['TN', 'Tennessee'], ['TX', 'Texas'], ['UT', 'Utah'], ['VT', 'Vermont'], ['VA', 'Virginia'],
    ['WA', 'Washington'], ['WV', 'West Virginia'], ['WI', 'Wisconsin'], ['WY', 'Wyoming'],
  ];

  // First-3-digit ZIP prefix ranges → state (the standard USPS ZIP3 assignment).
  var ZIP3 = [
    [5, 5, 'NY'], [10, 27, 'MA'], [28, 29, 'RI'], [30, 38, 'NH'], [39, 49, 'ME'], [50, 59, 'VT'],
    [60, 69, 'CT'], [70, 89, 'NJ'], [100, 149, 'NY'], [150, 196, 'PA'], [197, 199, 'DE'],
    [200, 205, 'DC'], [206, 219, 'MD'], [220, 246, 'VA'], [247, 268, 'WV'], [270, 289, 'NC'],
    [290, 299, 'SC'], [300, 319, 'GA'], [320, 349, 'FL'], [350, 369, 'AL'], [370, 385, 'TN'],
    [386, 397, 'MS'], [398, 399, 'GA'], [400, 427, 'KY'], [430, 459, 'OH'], [460, 479, 'IN'],
    [480, 499, 'MI'], [500, 528, 'IA'], [530, 549, 'WI'], [550, 567, 'MN'], [569, 577, 'SD'],
    [580, 588, 'ND'], [590, 599, 'MT'], [600, 629, 'IL'], [630, 658, 'MO'], [660, 679, 'KS'],
    [680, 693, 'NE'], [700, 714, 'LA'], [716, 729, 'AR'], [730, 749, 'OK'], [750, 799, 'TX'],
    [800, 816, 'CO'], [820, 831, 'WY'], [832, 838, 'ID'], [840, 847, 'UT'], [850, 865, 'AZ'],
    [870, 884, 'NM'], [889, 898, 'NV'], [900, 961, 'CA'], [967, 968, 'HI'], [970, 979, 'OR'],
    [980, 994, 'WA'], [995, 999, 'AK'],
  ];

  function stateFromZip(zip) {
    var m = String(zip == null ? '' : zip).match(/(\d{5})/);
    if (!m) return null;
    var p = parseInt(m[1].slice(0, 3), 10);
    for (var i = 0; i < ZIP3.length; i++) {
      if (p >= ZIP3[i][0] && p <= ZIP3[i][1]) return ZIP3[i][2];
    }
    return null;
  }

  function fillStateSelect(sel) {
    if (!sel || sel.getAttribute('data-pp-filled') === '1') return;
    var placeholder = sel.getAttribute('data-pp-placeholder') || 'Select state…';
    var html = '<option value="">' + placeholder + '</option>';
    for (var i = 0; i < STATES.length; i++) {
      html += '<option value="' + STATES[i][0] + '">' + STATES[i][1] + '</option>';
    }
    sel.innerHTML = html;
    sel.setAttribute('data-pp-filled', '1');
    // Remember when the user picks a state themselves, so ZIP autofill won't overwrite it.
    sel.addEventListener('change', function () { sel.setAttribute('data-pp-manual', '1'); });
  }

  function scopeOf(el) {
    return el.closest('.form-step') || el.closest('.right-panel') || el.closest('form') || document;
  }

  function wireZip(input) {
    if (input.getAttribute('data-pp-wired') === '1') return;
    input.setAttribute('data-pp-wired', '1');
    input.addEventListener('input', function () {
      var st = stateFromZip(input.value);
      if (!st) return;
      var sel = scopeOf(input).querySelector('[data-pp-state]');
      if (!sel || sel.getAttribute('data-pp-manual') === '1') return;
      if (sel.value !== st) sel.value = st;
    });
  }

  function init(root) {
    root = root || document;
    [].slice.call(root.querySelectorAll('select[data-pp-state]')).forEach(fillStateSelect);
    [].slice.call(root.querySelectorAll('input[data-pp-zip]')).forEach(wireZip);
  }

  window.PP = window.PP || {};
  window.PP.geoform = { STATES: STATES, stateFromZip: stateFromZip, fillStateSelect: fillStateSelect, init: init };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { init(); });
  } else {
    init();
  }
})();
