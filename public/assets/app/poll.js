// Header bell + unread badge, browser DESKTOP NOTIFICATIONS for new messages, and REAL sidebar nav
// badges (unread messages/notifications, available leads, pending quotes, etc.). Polls
// /notifications/unread-count; role-specific counts are fetched once per page load. Starts after the
// auth guard. Loaded on every authenticated portal page, so all sidebars stay consistent.

(function () {
  var POLL_MS = 15000;
  var timer = null;
  var lastMessages = null;     // null until the first poll establishes a baseline
  var lastCount = null;        // baseline for total unread notifications
  var notifyGranted = false;
  var desktopOn = true;        // "Desktop notifications" preference (default on)

  function setBadges(count) {
    // Header bell badge (separate from the sidebar nav badges below).
    var sels = ['.notif-badge', '.notification-badge', '#notif-badge', '#pro-notif-badge',
      '.bell-badge', '[data-unread-badge]'];
    document.querySelectorAll(sels.join(',')).forEach(function (el) {
      if (count > 0) { el.textContent = count > 99 ? '99+' : String(count); el.style.display = ''; }
      else { el.textContent = ''; el.style.display = 'none'; }
    });
    // Header dot indicators (realtor brown-header pages).
    document.querySelectorAll('.hw-bell-dot, header .dot').forEach(function (el) {
      if (count > 0) { el.style.display = ''; el.setAttribute('data-live', '1'); }
      else { el.style.display = 'none'; }
    });
  }

  function cacheBadges(data) {
    try {
      sessionStorage.setItem('pp_badges', JSON.stringify({
        count: data.count || 0,
        messages: data.messages || 0,
        notifications: data.notifications || 0,
        ts: Date.now(),
      }));
    } catch (e) { /* ignore */ }
  }

  window.PP._applyBadges = function (b) {
    setBadges(b.count || 0);
    applyUnread({ messages: b.messages || 0, notifications: b.notifications || 0 });
  };

  // ── Sidebar nav badges (real counts) ──────────────────────────────────────────
  var SIDEBAR_SEL = 'aside, .sidebar, .hw-rail, .drawer, .hw-drawer, #hw-drawer';

  function navLinks() {
    var seen = [], out = [];
    document.querySelectorAll(SIDEBAR_SEL).forEach(function (scope) {
      scope.querySelectorAll('a[href]').forEach(function (a) {
        if (seen.indexOf(a) === -1) { seen.push(a); out.push(a); }
      });
    });
    return out;
  }
  function linkFile(a) {
    return (a.getAttribute('href') || '').split('/').pop().split('?')[0].split('#')[0].toLowerCase();
  }
  // Find an existing count badge inside a nav link (known classes, or a span that is just a number).
  function badgeOf(a) {
    var known = a.querySelector('.nav-count, .nav-badge, .cat-count, .pill, .count, .badge-count');
    if (known) return known;
    var spans = a.querySelectorAll('span');
    for (var i = 0; i < spans.length; i++) {
      if (/^\s*\d+\+?\s*$/.test(spans[i].textContent || '')) return spans[i];
    }
    return null;
  }
  // Hide every fake count badge in the sidebar up front; real ones are re-shown by setNavBadge.
  function hideAllNavBadges() {
    navLinks().forEach(function (a) { var b = badgeOf(a); if (b) b.style.display = 'none'; });
  }
  function setNavBadge(file, count) {
    navLinks().forEach(function (a) {
      if (linkFile(a) !== file) return;
      var b = badgeOf(a);
      if (count > 0) {
        if (!b) {
          b = document.createElement('span');
          b.className = 'pp-nav-badge';
          b.style.cssText = 'margin-left:auto;background:#dc2626;color:#fff;font-size:10px;font-weight:900;' +
            'padding:2px 7px;border-radius:999px;min-width:18px;text-align:center;line-height:1.4';
          a.appendChild(b);
        }
        b.textContent = count > 99 ? '99+' : String(count);
        b.style.display = '';
      } else if (b) {
        b.style.display = 'none';
      }
    });
  }

  // Messages + notifications come from the cheap unread-count endpoint (polled every tick).
  function applyUnread(res) {
    var msgs = res.messages || 0, notifs = res.notifications || 0;
    ['messages.html', 'property-owner-messages.html', 'realtor-messages.html'].forEach(function (f) { setNavBadge(f, msgs); });
    ['notifications.html', 'property-owner-notifications.html', 'realtor-notifications.html'].forEach(function (f) { setNavBadge(f, notifs); });
  }

  // Role-specific counts (available leads, pending quotes, open quick jobs, …). Fetched once on load.
  async function syncRoleBadges() {
    var user = window.PP && PP.auth && PP.auth.current && PP.auth.current();
    var role = user && user.role;
    try {
      if (role === 'pro') {
        var r = await Promise.allSettled([PP.api.leads.list({}), PP.api.quotes.mine()]);
        var leads = (r[0].value && r[0].value.leads) || [];
        var quotes = (r[1].value && r[1].value.quotes) || [];
        setNavBadge('leads.html', leads.length);
        setNavBadge('quotes.html', quotes.filter(function (q) { return q.status === 'sent'; }).length);
      } else if (role === 'homeowner') {
        var h = await PP.api.projects.list();
        var projects = (h && h.projects) || [];
        // My Projects badge: active (non-completed) projects only.
        var activeProjects = projects.filter(function (p) {
          return p.status !== 'completed' && p.status !== 'closed' && p.status !== 'cancelled';
        }).length;
        setNavBadge('property-owner-projects.html', activeProjects);
      } else if (role === 'realtor') {
        var rr = await Promise.allSettled([PP.api.realtors.myLeads(), PP.api.projects.list()]);
        var rleads = (rr[0].value && rr[0].value.leads) || [];
        var rprojects = (rr[1].value && rr[1].value.projects) || [];
        setNavBadge('realtor-clients.html', rleads.length);
        setNavBadge('realtor-projects.html', rprojects.filter(function (p) {
          return p.status !== 'completed' && p.status !== 'closed' && p.status !== 'cancelled';
        }).length);
      }
    } catch (e) { /* ignore */ }
  }

  // ── Desktop notifications for new messages ────────────────────────────────────
  function ensurePermission() {
    if (!('Notification' in window)) return;
    if (Notification.permission === 'granted') { notifyGranted = true; return; }
    if (Notification.permission === 'denied') { notifyGranted = false; return; }
    try {
      Notification.requestPermission().then(function (p) { notifyGranted = (p === 'granted'); });
    } catch (_) { /* older browsers: requestPermission may take a callback — ignore */ }
  }
  function messagesPage() {
    return (location.pathname.split('/').pop() || '').toLowerCase().indexOf('messages') !== -1;
  }
  function messagesUrl() {
    var u = window.PP && PP.auth && PP.auth.current && PP.auth.current();
    var role = u && u.role;
    if (role === 'homeowner') return 'property-owner-messages.html';
    if (role === 'realtor') return 'realtor-messages.html';
    return 'messages.html';
  }
  function notificationsUrl() {
    var u = window.PP && PP.auth && PP.auth.current && PP.auth.current();
    var role = u && u.role;
    if (role === 'homeowner') return 'property-owner-notifications.html';
    if (role === 'realtor') return 'realtor-notifications.html';
    return 'notifications.html';
  }
  function maybeNotifyMessages(messages) {
    if (lastMessages === null) { lastMessages = messages; return; }
    if (messages > lastMessages && notifyGranted && desktopOn && !messagesPage()) {
      var delta = messages - lastMessages;
      try {
        var note = new Notification('Property Pros', {
          body: delta === 1 ? 'You have a new message' : ('You have ' + delta + ' new messages'),
          tag: 'pp-new-messages', renotify: true,
        });
        note.onclick = function () { window.focus(); location.href = messagesUrl(); note.close(); };
      } catch (_) { /* ignore */ }
    }
    lastMessages = messages;
  }
  // Browser desktop popup for any new notification (leads, quotes, bookings, reviews…),
  // gated by the user's "Desktop notifications" preference.
  function maybeNotifyGeneral(count) {
    if (lastCount === null) { lastCount = count; return; }
    if (count > lastCount && notifyGranted && desktopOn) {
      var delta = count - lastCount;
      try {
        var note = new Notification('Property Pros', {
          body: delta === 1 ? 'You have a new notification' : ('You have ' + delta + ' new notifications'),
          tag: 'pp-new-notifs', renotify: true,
        });
        note.onclick = function () { window.focus(); location.href = notificationsUrl(); note.close(); };
      } catch (_) { /* ignore */ }
    }
    lastCount = count;
  }

  // ── "You won the job!" popup for pros ──────────────────────────────────────
  // When a pro's quote is accepted (or their Quick Job bid is awarded), show a
  // celebration popup on whatever portal page they're on. The unread notification
  // is marked read when shown, so it pops exactly once across tabs/pages.
  var winPopupBusy = false;
  async function checkProWins() {
    var user = window.PP && PP.auth && PP.auth.current && PP.auth.current();
    if (!user || user.role !== 'pro' || winPopupBusy) return;
    if (!(PP.ui && PP.ui.popup) || document.getElementById('pp-popup')) return;
    winPopupBusy = true;
    try {
      var r = await PP.api.notifications.list();
      var win = (r.notifications || []).find(function (n) {
        return !n.read && (n.type === 'quote_accepted' || n.type === 'quick_job_awarded');
      });
      if (!win) { winPopupBusy = false; return; }
      PP.api.notifications.markRead(win.id).catch(function () {});
      PP.ui.popup({
        icon: '🎉',
        accent: '#dc2626',
        title: win.type === 'quote_accepted' ? 'Your quote was accepted!' : 'You won the Quick Job!',
        sub: 'The client just booked you — this job is on your schedule now. ' +
          'Reach out to coordinate timing and get started.',
        buttons: [
          { label: '📅 View my schedule', onclick: function () { location.href = 'schedule.html'; } },
          { label: '💬 Open messages', style: 'ghost', onclick: function () { location.href = 'messages.html'; } },
          { label: 'Got it', style: 'ghost' },
        ],
        onClose: function () { winPopupBusy = false; },
      });
    } catch (_) { winPopupBusy = false; }
  }

  var tickCount = 0;
  async function tick() {
    try {
      var res = await window.PP.api.notifications.unreadCount();
      var prevCount = lastCount, prevMsgs = lastMessages;
      setBadges(res.count || 0);
      applyUnread(res);
      cacheBadges(res);
      maybeNotifyMessages(res.messages || 0);
      maybeNotifyGeneral(res.count || 0);
      if (res.count > 0) checkProWins();
      // Counters moved since the last tick → the sidebar tab badges (leads, quotes,
      // projects, …) refresh and pages get a pp:activity signal to reload their lists.
      var changed = prevCount !== null &&
        ((res.count || 0) !== prevCount || (res.messages || 0) !== prevMsgs);
      var increased = prevCount !== null &&
        ((res.count || 0) > prevCount || (res.messages || 0) > prevMsgs);
      // Re-sync the role badges on change AND on a slow heartbeat (every 4th tick ≈ 60s):
      // some counts move without raising a notification (e.g. a lead expiring), so the
      // sidebar numbers stay live without anyone refreshing the page.
      tickCount++;
      if (changed || tickCount % 4 === 0) syncRoleBadges();
      if (increased) {
        document.dispatchEvent(new CustomEvent('pp:activity', {
          detail: { count: res.count || 0, messages: res.messages || 0 },
        }));
      }
    } catch (_) { /* ignore transient errors */ }
  }

  function start() {
    ensurePermission();
    // Respect the "Desktop notifications" preference for browser popups.
    if (window.PP && PP.api && PP.api.notifications && PP.api.notifications.getPreferences) {
      PP.api.notifications.getPreferences().then(function (r) {
        var s = (r && (r.preferences || r) || {})._settings; var t = s && s.toggles;
        if (t && t.t_desktop_notifications === false) desktopOn = false;
      }).catch(function () {});
    }
    hideAllNavBadges();
    if (window.PP && PP.nav && PP.nav.applyCachedBadges) PP.nav.applyCachedBadges();
    tick();
    syncRoleBadges();
    if (timer) clearInterval(timer);
    timer = setInterval(tick, POLL_MS);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') tick();
    });
  }

  // ── Live updates ─────────────────────────────────────────────────────────────
  // When the unread counters move, sidebar tab badges refresh immediately and a
  // pp:activity event fires so pages can reload their lists without a refresh.
  window.PP = window.PP || {};
  window.PP.onActivity = function (fn) {
    var last = 0;
    document.addEventListener('pp:activity', function (e) {
      var now = Date.now();
      if (now - last < 8000) return; // throttle bursts
      last = now;
      try { fn(e.detail || {}); } catch (err) { /* never break the page */ }
    });
  };

  document.addEventListener('pp:auth', start);

  // Hide fake sidebar counts as early as possible (before auth finishes).
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', hideAllNavBadges);
  } else {
    hideAllNavBadges();
  }
})();
