// Small shared render/format helpers. No framework — just DOM utilities used by page scripts.

(function () {
  function money(cents) {
    if (cents === null || cents === undefined) return '';
    return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  }

  function date(iso, opts) {
    if (!iso) return '';
    const d = new Date(iso);
    return d.toLocaleDateString('en-US', opts || { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function timeAgo(iso) {
    if (!iso) return '';
    const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    if (s < 604800) return Math.floor(s / 86400) + 'd ago';
    return date(iso);
  }

  function escape(str) {
    const div = document.createElement('div');
    div.textContent = str == null ? '' : String(str);
    return div.innerHTML;
  }

  // Lightweight toast. Falls back to alert if no container.
  function toast(message, kind) {
    let host = document.getElementById('pp-toast-host');
    if (!host) {
      host = document.createElement('div');
      host.id = 'pp-toast-host';
      host.style.cssText = 'position:fixed;top:20px;right:20px;z-index:9999;display:flex;flex-direction:column;gap:8px';
      document.body.appendChild(host);
    }
    const el = document.createElement('div');
    el.textContent = message;
    el.style.cssText =
      'padding:12px 16px;border-radius:10px;color:#fff;font:500 14px system-ui;box-shadow:0 6px 20px rgba(0,0,0,.18);' +
      'background:' + (kind === 'error' ? '#dc2626' : kind === 'warn' ? '#d97706' : '#16a34a');
    host.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, 2600);
    setTimeout(() => el.remove(), 3000);
  }

  // Shared inline button spinner (CSS injected once). PP.ui.spin() returns the markup for
  // pages that manage a busy state manually (e.g. "Opening Stripe…" before a redirect).
  function ensureSpinCss() {
    if (document.getElementById('pp-spin-css')) return;
    const s = document.createElement('style');
    s.id = 'pp-spin-css';
    s.textContent =
      '.pp-spin{display:inline-block;width:13px;height:13px;border:2px solid currentColor;' +
      'border-right-color:transparent;border-radius:50%;vertical-align:-2px;margin-right:7px;' +
      'animation:pp-rot .6s linear infinite}' +
      '@keyframes pp-rot{to{transform:rotate(360deg)}}';
    (document.head || document.documentElement).appendChild(s);
  }
  function spin() { ensureSpinCss(); return '<span class="pp-spin"></span>'; }

  // Disable a button + show a spinner while an async action runs; restores the original
  // content after (success OR failure), so the button can always be clicked again.
  async function withButton(btn, fn) {
    if (!btn) return fn();
    const orig = btn.innerHTML;
    const w = btn.offsetWidth;
    if (w) btn.style.minWidth = w + 'px'; // keep the button from collapsing while busy
    btn.disabled = true;
    btn.dataset.loading = '1';
    btn.innerHTML = spin() + orig;
    try { return await fn(); }
    finally {
      btn.disabled = false;
      btn.innerHTML = orig;
      btn.style.minWidth = '';
      delete btn.dataset.loading;
      if (window.lucide) { try { lucide.createIcons(); } catch (e) {} }
    }
  }

  function param(name) {
    return new URLSearchParams(location.search).get(name);
  }

  // Big-button celebration/confirm popup used by the booking flows (quote accepted,
  // job won, optional pay). Title/sub are trusted HTML from page code — callers must
  // escape() any user-supplied names before interpolating.
  //   PP.ui.popup({ icon, title, sub, accent, dismissible, onClose,
  //                 buttons: [{ label, style: 'primary'|'ghost', onclick, keepOpen }] })
  function popup(opts) {
    opts = opts || {};
    var old = document.getElementById('pp-popup');
    if (old) old.remove();
    var accent = opts.accent || '#16a34a';
    var ov = document.createElement('div');
    ov.id = 'pp-popup';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.6);z-index:2500;' +
      'display:flex;align-items:center;justify-content:center;padding:16px;overflow-y:auto';
    var btns = (opts.buttons || []).map(function (b, i) {
      var st = b.style === 'ghost'
        ? 'background:#fff;color:#111827;border:1.5px solid #e5e7eb'
        : 'background:' + accent + ';color:#fff;border:none;box-shadow:0 4px 14px rgba(0,0,0,.12)';
      return '<button data-pp-popup-btn="' + i + '" style="width:100%;padding:15px;border-radius:12px;' +
        'font-size:15px;font-weight:800;cursor:pointer;font-family:inherit;margin-bottom:10px;' + st + '">' +
        b.label + '</button>';
    }).join('');
    ov.innerHTML = '<div style="background:#fff;border-radius:18px;max-width:430px;width:100%;margin:auto;' +
      'padding:30px 26px 20px;text-align:center;box-shadow:0 24px 70px rgba(0,0,0,.35)">' +
      (opts.icon ? '<div style="font-size:46px;line-height:1;margin-bottom:12px">' + opts.icon + '</div>' : '') +
      '<div style="font-size:20px;font-weight:900;color:#0f172a;margin-bottom:8px">' + (opts.title || '') + '</div>' +
      (opts.sub ? '<div style="font-size:13.5px;color:#64748b;font-weight:600;line-height:1.65;margin-bottom:20px">' + opts.sub + '</div>'
        : '<div style="margin-bottom:14px"></div>') +
      btns + '</div>';
    document.body.appendChild(ov);
    function closePopup() { ov.remove(); if (opts.onClose) opts.onClose(); }
    ov.addEventListener('click', function (e) {
      if (e.target === ov && opts.dismissible !== false) closePopup();
    });
    (opts.buttons || []).forEach(function (b, i) {
      var el = ov.querySelector('[data-pp-popup-btn="' + i + '"]');
      if (el) el.onclick = function () {
        if (b.keepOpen) { if (b.onclick) b.onclick(); return; }
        ov.remove();
        if (b.onclick) b.onclick();
      };
    });
    return { close: closePopup };
  }

  window.PP = window.PP || {};
  window.PP.ui = { money, date, timeAgo, escape, toast, withButton, spin, param, popup };
})();
