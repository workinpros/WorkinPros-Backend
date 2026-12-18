// Shared "view reviews" modal. Lets a property owner check a contractor's reviews before accepting a
// quote/bid, and a contractor check a property owner's reviews before quoting/bidding.
//   PP.reviews.showPro(proId, name)         → hw→pro reviews  (GET /pros/:id/reviews)
//   PP.reviews.showHomeowner(userId, name)  → pro→hw reviews  (GET /homeowners/:id/reviews)
// Trigger helper markup:  <button ... onclick="PP.reviews.showPro('<id>','<name>')">⭐ Reviews</button>

(function () {
  function esc(s) { var d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }
  function starStr(n) { n = Math.round(Number(n) || 0); return '★★★★★☆☆☆☆☆'.slice(5 - Math.max(0, Math.min(5, n)), 10 - Math.max(0, Math.min(5, n))); }
  function fmtDate(iso) {
    if (!iso) return '';
    try { return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }); } catch (e) { return ''; }
  }

  function close() { var m = document.getElementById('pp-reviews-modal'); if (m) m.remove(); }
  function shell(inner) {
    close();
    var ov = document.createElement('div');
    ov.id = 'pp-reviews-modal';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:2000;display:flex;align-items:center;justify-content:center;padding:16px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif';
    ov.innerHTML = '<div style="background:#fff;border-radius:16px;max-width:480px;width:100%;max-height:82vh;overflow:auto;box-shadow:0 20px 60px rgba(0,0,0,.3)">' + inner + '</div>';
    ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
    document.body.appendChild(ov);
    return ov;
  }
  function header(title) {
    return '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:18px 20px;border-bottom:1px solid #eef2f7;position:sticky;top:0;background:#fff">' +
      '<div style="font-size:16px;font-weight:900;color:#0f172a">' + esc(title) + '</div>' +
      '<button onclick="PP.reviews.close()" style="background:none;border:none;font-size:20px;line-height:1;color:#94a3b8;cursor:pointer">✕</button></div>';
  }

  function renderBody(reviews, emptyText) {
    if (!reviews.length) {
      return '<div style="padding:34px 20px;text-align:center;color:#64748b;font-weight:700;font-size:14px">' + esc(emptyText) + '</div>';
    }
    var sum = reviews.reduce(function (s, r) { return s + (Number(r.rating) || 0); }, 0);
    var avg = Math.round((sum / reviews.length) * 10) / 10;
    var summary = '<div style="padding:16px 20px;background:#fffbeb;border-bottom:1px solid #fef3c7;display:flex;align-items:center;gap:12px">' +
      '<div style="font-size:26px;font-weight:900;color:#b45309">' + avg.toFixed(1) + '</div>' +
      '<div><div style="color:#f59e0b;font-size:16px;letter-spacing:1px">' + starStr(avg) + '</div>' +
      '<div style="font-size:12px;font-weight:700;color:#92400e">' + reviews.length + ' review' + (reviews.length === 1 ? '' : 's') + '</div></div></div>';
    var list = reviews.map(function (r) {
      return '<div style="padding:14px 20px;border-bottom:1px solid #f1f5f9">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px">' +
        '<div style="color:#f59e0b;font-size:14px;letter-spacing:1px">' + starStr(r.rating) + '</div>' +
        '<div style="font-size:11px;font-weight:700;color:#94a3b8">' + fmtDate(r.published_at) + '</div></div>' +
        (r.comment ? '<div style="font-size:13px;color:#334155;line-height:1.6">' + esc(r.comment) + '</div>' : '<div style="font-size:12px;color:#94a3b8;font-style:italic">No written comment</div>') +
        '</div>';
    }).join('');
    return summary + list;
  }

  async function show(title, fetcher, emptyText) {
    shell(header(title) + '<div id="pp-reviews-body" style="padding:26px 20px;text-align:center;color:#64748b;font-weight:700">Loading reviews…</div>');
    try {
      var data = await fetcher();
      var body = document.getElementById('pp-reviews-body');
      if (body) body.outerHTML = '<div id="pp-reviews-body">' + renderBody(data.reviews || [], emptyText) + '</div>';
    } catch (e) {
      var b2 = document.getElementById('pp-reviews-body');
      if (b2) b2.textContent = (e && e.message) || 'Could not load reviews';
    }
  }

  window.PP = window.PP || {};
  window.PP.reviews = {
    close: close,
    showPro: function (id, name) {
      if (!id) return;
      show((name ? name : 'Contractor') + ' — reviews', function () { return PP.api.reviews.forPro(id); },
        'No reviews yet for this contractor.');
    },
    showHomeowner: function (id, name) {
      if (!id) return;
      show((name ? name : 'Customer') + ' — reviews', function () { return PP.api.reviews.forHomeowner(id); },
        'No reviews yet for this customer.');
    },
  };

  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
})();
