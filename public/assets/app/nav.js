// Faster, smoother portal navigation: prefetch tab pages on hover + instant badge restore.
(function () {
  var PORTAL_RE = /^(realtor|property-owner|admin|dashboard|leads|quotes|messages|notifications|settings|billing|schedule|saved)/;

  function pageName(href) {
    return (href || '').split('/').pop().split('?')[0].split('#')[0].toLowerCase();
  }

  function isPortalLink(a) {
    if (!a || !a.href) return false;
    try {
      var u = new URL(a.href, location.origin);
      if (u.origin !== location.origin) return false;
      var p = pageName(u.pathname);
      return !!p && (p.endsWith('.html') || PORTAL_RE.test(p.replace(/\.html$/, '')));
    } catch (e) { return false; }
  }

  var prefetched = {};
  function prefetch(href) {
    var p = pageName(href);
    if (!p || prefetched[p]) return;
    prefetched[p] = true;
    var link = document.createElement('link');
    link.rel = 'prefetch';
    link.href = href;
    link.as = 'document';
    document.head.appendChild(link);
  }

  document.addEventListener('mouseover', function (e) {
    var a = e.target.closest && e.target.closest('a[href]');
    if (!isPortalLink(a)) return;
    prefetch(a.getAttribute('href'));
  }, { passive: true });

  document.addEventListener('touchstart', function (e) {
    var a = e.target.closest && e.target.closest('a[href]');
    if (!isPortalLink(a)) return;
    prefetch(a.getAttribute('href'));
  }, { passive: true });

  // Navigate feedback (dims the page + shows the loading dial from guard.js's boot CSS) —
  // avoids the "dead click" feel on full page loads.
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href]');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target === '_blank') return;
    if (!isPortalLink(a)) return;
    if (pageName(a.getAttribute('href')) === pageName(location.pathname)) return;
    document.documentElement.classList.add('pp-navigating');
    // If the navigation never happens (a gate blocked the click), drop the loading state.
    setTimeout(function () { document.documentElement.classList.remove('pp-navigating'); }, 4000);
  }, true);

  // Coming back via the browser back button (bfcache) restores the page exactly as it was —
  // including a stale loading state. Clear it so the page isn't stuck dimmed with a spinner.
  window.addEventListener('pageshow', function () {
    document.documentElement.classList.remove('pp-navigating');
  });

  // Restore sidebar/header badges from the last poll so counts don't flash wrong values.
  function applyCachedBadges() {
    try {
      var raw = sessionStorage.getItem('pp_badges');
      if (!raw) return;
      var b = JSON.parse(raw);
      if (!b || Date.now() - (b.ts || 0) > 120000) return;
      if (window.PP && PP._applyBadges) PP._applyBadges(b);
    } catch (e) { /* ignore */ }
  }

  window.PP = window.PP || {};
  window.PP.nav = { prefetch: prefetch, applyCachedBadges: applyCachedBadges };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', applyCachedBadges);
  } else {
    applyCachedBadges();
  }
})();
