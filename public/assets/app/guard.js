// Page auth guard. Loaded on every authenticated app page. Looks up the required role(s) for the
// current page from PAGE_ROLES and redirects unauthenticated/incorrect-role users to login.
// Protected content is hidden until auth resolves to prevent a flash of demo/empty UI.

(function () {
  // ── Instant boot: hide prototype placeholders + apply cached identity before first paint ──
  (function immediateBoot() {
    var html = document.documentElement;
    html.classList.add('pp-booting');
    if (!document.getElementById('pp-boot-css')) {
      var boot = document.createElement('style');
      boot.id = 'pp-boot-css';
      boot.textContent =
        'html.pp-booting .nav-badge,html.pp-booting .pp-nav-badge,html.pp-booting [data-pp-fake-badge]{display:none!important}' +
        'html.pp-booting .hw-bell-dot,html.pp-booting header .dot{display:none!important}' +
        'html.pp-booting body{opacity:0}' +
        'html.pp-ready body{opacity:1;transition:opacity .12s ease-out}' +
        'html.pp-navigating body{cursor:progress;opacity:.92}' +
        'html.pp-booting [data-pp-live-content]{visibility:hidden}' +
        // Visible loading dial while the page boots (auth resolving) or navigates to another tab.
        'html.pp-booting::after,html.pp-navigating::after{content:"";position:fixed;top:50%;left:50%;' +
        'width:36px;height:36px;margin:-18px 0 0 -18px;border:3px solid rgba(148,163,184,.35);' +
        'border-top-color:#dc2626;border-radius:50%;animation:pp-rot .7s linear infinite;z-index:99999}' +
        '@keyframes pp-rot{to{transform:rotate(360deg)}}';
      (document.head || html).appendChild(boot);
    }
  })();

  function readCachedUser() {
    try {
      if (window.PP && PP.auth && PP.auth.cached) return PP.auth.cached();
      var raw = sessionStorage.getItem('pp_user');
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  var PAGE_ROLES = {
    // Property Owner
    'property-owner-dashboard.html': ['homeowner'],
    'property-owner-projects.html': ['homeowner'],
    'property-owner-messages.html': ['homeowner'],
    'property-owner-notifications.html': ['homeowner'],
    'property-owner-settings.html': ['homeowner'],
    'property-owner-billing.html': ['homeowner'],
    'property-owner-pay.html': ['homeowner'],
    'post-project.html': ['homeowner'],
    // quick-jobs.html / quick-jobs-booking.html were retired for property owners —
    // the Worker 301s them to the dashboard (see worker/index.ts).
    'saved-pros.html': ['homeowner'],
    // Pro
    'dashboard.html': ['pro'],
    'leads.html': ['pro'],
    'saved-leads.html': ['pro'],
    'quotes.html': ['pro'],
    'schedule.html': ['pro'],
    'messages.html': ['pro'],
    'notifications.html': ['pro'],
    'settings.html': ['pro'],
    'billing.html': ['pro'],
    // Realtor
    'realtor-dashboard.html': ['realtor'],
    'realtor-projects.html': ['realtor'],
    'realtor-clients.html': ['realtor'],
    'realtor-messages.html': ['realtor'],
    'realtor-notifications.html': ['realtor'],
    'realtor-billing.html': ['realtor'],
    'realtor-settings.html': ['realtor'],
    'realtor-profile.html': ['realtor'],
    'realtor-referrals.html': ['realtor'],
    'realtor-post-project.html': ['realtor'],
    // Admin
    'admin-dashboard.html': ['admin'],
    'admin-users.html': ['admin'],
    'admin-reports.html': ['admin'],
    'admin-charities.html': ['admin'],
    'admin-subscriptions.html': ['admin'],
    // Any authenticated user
    // (find-a-pro.html and pro-profile.html are PUBLIC — browsing the directory and
    //  viewing profiles never requires an account; auth only gates actions like saving.)
    'notification-preferences.html': ['homeowner', 'pro', 'realtor', 'admin'],
    'complete-profile.html': ['homeowner', 'pro', 'realtor'],
  };

  // Works for both clean URLs (/leads) and legacy .html URLs (/leads.html).
  var file = (location.pathname.split('/').pop() || 'index').toLowerCase().replace(/\.html$/, '');
  var need = PAGE_ROLES[file + '.html'];
  if (!need) { reveal(); return; } // public page — no guard; show it immediately

  // Watchdog: if auth never resolves (network hang), reveal anyway — a broken page
  // beats an infinite spinner over a blank screen.
  setTimeout(function () {
    if (document.documentElement.classList.contains('pp-booting')) reveal();
  }, 6000);

  function reveal() {
    var s = document.getElementById('pp-guard-hide');
    if (s) s.remove();
    document.documentElement.classList.remove('pp-booting');
    document.documentElement.classList.add('pp-ready');
    document.querySelectorAll('[data-pp-live-content]').forEach(function (el) {
      el.style.visibility = '';
    });
  }

  // Apply cached session identity synchronously so avatars/names don't flash "SR" etc.
  var cachedEarly = readCachedUser();
  if (cachedEarly) {
    document.addEventListener('DOMContentLoaded', function () {
      try { fillIdentity(cachedEarly); } catch (e) {}
    }, { once: true });
  }

  // Realtor verification gate. An unverified realtor can't open the Clients / My Projects /
  // Messages tabs or run their gated actions (add/edit client, post project, send message).
  // Dashboard, Notifications, Billing, and Settings stay open so they can submit their license
  // and get verified. Server-side checks enforce the same rules; this is the UX layer.
  function realtorVerificationGate(user) {
    if (!user || user.role !== 'realtor') return;
    if (!(window.PP && PP.api && PP.api.realtors && PP.api.realtors.verification)) return;
    var GATED = ['realtor-projects', 'realtor-clients', 'realtor-messages', 'realtor-post-project'];
    var MSG = "You're not verified yet — get verified in Settings → Verification to do this.";
    function warn() { if (window.PP && PP.ui && PP.ui.toast) PP.ui.toast(MSG, 'warn'); }
    function norm(s) { return (s || '').split('/').pop().split('?')[0].split('#')[0].toLowerCase().replace(/\.html$/, ''); }

    PP.api.realtors.verification().then(function (r) {
      var v = r && r.verification;
      if (v && v.status === 'approved') return; // verified — no restrictions
      applyGate();
    }).catch(function () { /* never lock someone out on a fetch error */ });

    function applyGate() {
      var gateOn = true;

      // 1) Block clicks that navigate to a gated tab/link (capture phase beats inline handlers).
      document.addEventListener('click', function (e) {
        if (!gateOn) return;
        var a = e.target.closest && e.target.closest('a[href]');
        if (!a || GATED.indexOf(norm(a.getAttribute('href'))) === -1) return;
        e.preventDefault(); e.stopPropagation();
        warn();
      }, true);

      // 2) Block the gated actions. Each rejects with MSG; the calling page's own catch renders
      //    it as the top-right toast, so there's exactly one popup per attempt.
      var orig = {
        clientsCreate: PP.api.clients && PP.api.clients.create,
        clientsUpdate: PP.api.clients && PP.api.clients.update,
        projectsCreate: PP.api.projects && PP.api.projects.create,
        msgSend: PP.api.messages && PP.api.messages.send,
        msgSendForm: PP.api.messages && PP.api.messages.sendForm,
        msgStart: PP.api.messages && PP.api.messages.start,
      };
      function block() { return Promise.reject(new Error(MSG)); }
      if (PP.api.clients) { PP.api.clients.create = block; PP.api.clients.update = block; }
      if (PP.api.projects) PP.api.projects.create = block;
      if (PP.api.messages) { PP.api.messages.send = block; PP.api.messages.sendForm = block; PP.api.messages.start = block; }

      // 3) If they deep-linked straight onto a gated page, tell them right away.
      if (GATED.indexOf(file) !== -1) setTimeout(warn, 500);

      // 4) Dynamic unlock — no refresh needed. Admin approval raises a notification, which
      //    poll.js surfaces as a pp:activity event; a slow heartbeat covers the quiet case.
      //    The moment the verification flips to approved, the gate lifts in place.
      function lift() {
        if (!gateOn) return;
        gateOn = false;
        clearInterval(timer);
        if (PP.api.clients) { PP.api.clients.create = orig.clientsCreate; PP.api.clients.update = orig.clientsUpdate; }
        if (PP.api.projects) PP.api.projects.create = orig.projectsCreate;
        if (PP.api.messages) { PP.api.messages.send = orig.msgSend; PP.api.messages.sendForm = orig.msgSendForm; PP.api.messages.start = orig.msgStart; }
        if (window.PP && PP.ui && PP.ui.toast) {
          PP.ui.toast('🎉 You\'re verified — all realtor tools are unlocked!');
        }
      }
      var checking = false;
      function recheck() {
        if (!gateOn || checking) return;
        checking = true;
        PP.api.realtors.verification().then(function (r) {
          checking = false;
          var v = r && r.verification;
          if (v && v.status === 'approved') lift();
        }).catch(function () { checking = false; });
      }
      var timer = setInterval(recheck, 30000);
      document.addEventListener('pp:activity', recheck);
    }
  }

  // Subscription lock for the paid roles. When Stripe is live and the pro/realtor has no
  // active (or trialing) subscription — e.g. their card stopped charging — the work areas of
  // the portal lock, exactly like the realtor verification gate. Billing, Settings,
  // Notifications, and the dashboard stay open so they can fix their payment method.
  // Server-side the same rule returns 402 on the gated APIs.
  function subscriptionGate(user) {
    if (!user || (user.role !== 'pro' && user.role !== 'realtor')) return;
    if (!(window.PP && PP.api && PP.api.billing && PP.api.billing.summary)) return;
    var GATED = user.role === 'pro'
      ? ['leads', 'saved-leads', 'quotes', 'schedule', 'messages']
      : ['realtor-projects', 'realtor-clients', 'realtor-messages', 'realtor-post-project'];
    var BILLING = user.role === 'pro' ? 'billing.html' : 'realtor-billing.html';
    var MSG = 'Your subscription is inactive — update your payment method in Billing to regain access.';
    function norm(s) { return (s || '').split('/').pop().split('?')[0].split('#')[0].toLowerCase().replace(/\.html$/, ''); }

    PP.api.billing.summary().then(function (r) {
      if (!r || r.mode !== 'live') return; // billing not configured -> never lock
      var s = r.subscription;
      // Active or trialing (includes cancel-at-period-end while still paid through).
      if (s && (s.status === 'active' || s.status === 'trialing')) return;
      // No subscription row yet — user hasn't finished signup checkout; don't banner on dashboard.
      if (!s) return;
      applyLock();
    }).catch(function () { /* never lock on a fetch error */ });

    function applyLock() {
      // Persistent banner with the fix-it link.
      var b = document.createElement('div');
      b.style.cssText = 'position:sticky;top:0;z-index:600;background:#7f1d1d;color:#fff;padding:10px 16px;' +
        'font:800 13px/1.5 system-ui,sans-serif;display:flex;gap:10px;align-items:center;justify-content:center;flex-wrap:wrap;text-align:center';
      b.innerHTML = '⚠️ ' + MSG + ' <a href="' + BILLING + '" style="color:#fecaca;text-decoration:underline;font-weight:900;white-space:nowrap">Update payment →</a>';
      document.body.prepend(b);
      // Block navigation into the gated work tabs (capture phase beats inline handlers).
      document.addEventListener('click', function (e) {
        var a = e.target.closest && e.target.closest('a[href]');
        if (!a || GATED.indexOf(norm(a.getAttribute('href'))) === -1) return;
        e.preventDefault(); e.stopPropagation();
        if (PP.ui && PP.ui.toast) PP.ui.toast(MSG, 'warn');
      }, true);
      // Deep-linked straight onto a gated page -> bounce to Billing to fix payment.
      if (GATED.indexOf(file) !== -1) {
        if (PP.ui && PP.ui.toast) PP.ui.toast(MSG, 'warn');
        setTimeout(function () { location.href = BILLING; }, 1200);
      }
    }
  }

  // Connect payout nag retired — pros collect via payment links in Messages.
  function payoutOnboardingNag(_user) { /* no-op */ }

  // Portal switcher. One email can hold a property owner + pro + realtor account; this
  // renders a "My portals" block at the bottom of the sidebar: the current portal,
  // one-click switches into sibling accounts (server re-authenticates by revoking the
  // session and issuing one for the target account), and "+ Create" links that send
  // roles you don't have yet through signup with the Account step skipped.
  var ROLE_META = {
    homeowner: { label: 'Property Owner', icon: '🏠', dash: 'property-owner-dashboard.html' },
    pro: { label: 'Service Pro', icon: '🛠️', dash: 'dashboard.html' },
    realtor: { label: 'Realtor', icon: '🏢', dash: 'realtor-dashboard.html' },
  };

  function portalSwitcher(user) {
    if (!user || user.role === 'admin') return;
    if (!(PP.api && PP.api.auth && PP.api.auth.accounts)) return;
    var aside = document.querySelector('aside.sidebar') || document.querySelector('aside');
    if (!aside || document.getElementById('pp-portal-switch')) return;

    // Match the portal's own sidebar theme by sampling the computed styles of its
    // existing section label ("Main") and a resting nav link, whatever markup the
    // page uses (.sb-label classes on pro/realtor, inline-styled divs on property owner).
    function sampleLabelStyle() {
      var el = aside.querySelector('.sb-label');
      if (!el) {
        var divs = aside.querySelectorAll('div');
        for (var i = 0; i < divs.length; i++) {
          var t = (divs[i].textContent || '').trim();
          if (t && t.length <= 20 && !divs[i].querySelector('a') &&
              getComputedStyle(divs[i]).textTransform === 'uppercase') { el = divs[i]; break; }
        }
      }
      return el ? getComputedStyle(el) : null;
    }
    function sampleLinkStyle() {
      var links = aside.querySelectorAll('a[href]');
      var pick = null;
      for (var i = 0; i < links.length; i++) {
        var cs = getComputedStyle(links[i]);
        // Prefer a resting (non-active, non-logout) link so we copy the muted color.
        if (cs.backgroundColor === 'rgba(0, 0, 0, 0)' || cs.backgroundColor === 'transparent') { pick = cs; if (i > 0) break; }
      }
      return pick || (links[0] ? getComputedStyle(links[0]) : null);
    }

    PP.api.auth.accounts().then(function (res) {
      var accounts = (res && res.accounts) || [];
      var have = {};
      accounts.forEach(function (a) { have[a.role] = a; });

      var labelCs = sampleLabelStyle();
      var linkCs = sampleLinkStyle();
      var labelColor = labelCs ? labelCs.color : 'rgba(255,255,255,.55)';
      var linkColor = linkCs ? linkCs.color : 'rgba(255,255,255,.65)';
      var linkSize = linkCs ? linkCs.fontSize : '13px';
      var linkWeight = linkCs ? linkCs.fontWeight : '700';

      var wrap = document.createElement('div');
      wrap.id = 'pp-portal-switch';
      wrap.style.cssText = 'margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid rgba(255,255,255,.10)';

      var label = document.createElement('div');
      label.textContent = 'My Portals';
      label.style.cssText = (labelCs
        ? 'font-size:' + labelCs.fontSize + ';font-weight:' + labelCs.fontWeight +
          ';letter-spacing:' + labelCs.letterSpacing + ';text-transform:' + labelCs.textTransform +
          ';padding:' + labelCs.padding + ';'
        : 'font-size:10px;font-weight:800;letter-spacing:.9px;text-transform:uppercase;padding:14px 8px 6px;') +
        'color:' + labelColor;
      wrap.appendChild(label);

      Object.keys(ROLE_META).forEach(function (role) {
        var meta = ROLE_META[role];
        var row = document.createElement('a');
        row.style.cssText = 'display:flex;align-items:center;gap:10px;padding:10px;border-radius:9px;' +
          'font-size:' + linkSize + ';font-weight:' + linkWeight + ';text-decoration:none;cursor:pointer;' +
          'margin-bottom:2px;color:' + linkColor;
        function restore() { row.style.background = 'transparent'; row.style.color = linkColor; }
        function hover() { row.style.background = 'rgba(255,255,255,.08)'; row.style.color = '#fff'; }
        if (role === user.role) {
          row.innerHTML = meta.icon + ' ' + meta.label +
            ' <span style="margin-left:auto;font-size:9px;font-weight:900;background:rgba(255,255,255,.18);' +
            'padding:2px 7px;border-radius:999px;letter-spacing:.5px">CURRENT</span>';
          row.style.cursor = 'default';
          row.style.background = 'rgba(255,255,255,.10)';
          row.style.color = '#fff';
          row.style.fontWeight = '800';
        } else if (have[role]) {
          row.innerHTML = meta.icon + ' ' + meta.label + ' <span style="margin-left:auto;opacity:.6">→</span>';
          row.addEventListener('click', function (e) {
            e.preventDefault();
            row.style.opacity = '.5';
            PP.api.auth.switchRole(role).then(function () {
              location.href = meta.dash;
            }).catch(function (err) {
              row.style.opacity = '1';
              if (PP.ui && PP.ui.toast) PP.ui.toast((err && err.message) || 'Could not switch portal', 'error');
            });
          });
          row.addEventListener('mouseover', hover);
          row.addEventListener('mouseout', restore);
        } else {
          row.href = 'login.html?add=' + role;
          row.style.opacity = '.7';
          row.innerHTML = meta.icon + ' ' + meta.label +
            ' <span style="margin-left:auto;font-size:11px;font-weight:900">+ Create</span>';
          row.addEventListener('mouseover', function () { hover(); row.style.opacity = '1'; });
          row.addEventListener('mouseout', function () { restore(); row.style.opacity = '.7'; });
        }
        wrap.appendChild(row);
      });

      // Sit at the very top of the sidebar, above the portal's "Main" section.
      aside.insertBefore(wrap, aside.firstElementChild);
    }).catch(function () { /* switcher is optional chrome — never break the page */ });
  }

  // ── "Report an issue" — a Settings-area sidebar item on every portal page. Files a
  // report into the admin portal's Reports & moderation queue (POST /api/reports).
  function reportIssueLink(user) {
    if (!user || user.role === 'admin') return;
    if (!(PP.api && PP.api.public && PP.api.public.report)) return;
    var aside = document.querySelector('aside.sidebar') || document.querySelector('aside');
    if (!aside || document.getElementById('pp-report-link')) return;
    var a = document.createElement('a');
    a.id = 'pp-report-link';
    a.href = 'javascript:void(0)';
    a.style.cssText = 'display:flex;align-items:center;gap:10px;padding:10px;border-radius:9px;' +
      'font-size:13px;font-weight:800;color:#fbbf24;text-decoration:none;cursor:pointer';
    a.innerHTML = '🚩 Report an issue';
    a.addEventListener('mouseover', function () { a.style.background = 'rgba(251,191,36,.12)'; });
    a.addEventListener('mouseout', function () { a.style.background = 'transparent'; });
    a.addEventListener('click', openReportModal);
    // Sit with the account controls at the bottom of the sidebar, just above Log out.
    var logout = aside.querySelector('[data-logout]');
    if (logout && logout.parentElement && logout.parentElement !== aside) {
      logout.parentElement.insertBefore(a, logout);
    } else if (logout) {
      aside.insertBefore(a, logout);
    } else {
      aside.appendChild(a);
    }
  }

  function openReportModal() {
    var old = document.getElementById('pp-report-modal'); if (old) old.remove();
    var ov = document.createElement('div');
    ov.id = 'pp-report-modal';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.6);z-index:2600;display:flex;' +
      'align-items:center;justify-content:center;padding:16px;overflow-y:auto;font-family:inherit';
    var inputCss = 'width:100%;padding:10px 12px;border:1px solid #e5e7eb;border-radius:10px;' +
      'font-size:13px;font-family:inherit;background:#fff;color:#111827;box-sizing:border-box';
    var labelCss = 'display:block;font-size:11px;font-weight:800;text-transform:uppercase;' +
      'letter-spacing:.6px;color:#64748b;margin-bottom:6px';
    ov.innerHTML = '<div style="background:#fff;border-radius:16px;max-width:440px;width:100%;margin:auto;padding:24px;box-shadow:0 20px 60px rgba(0,0,0,.3)">' +
      '<div style="font-size:17px;font-weight:900;color:#0f172a;margin-bottom:4px">🚩 Report an issue</div>' +
      '<div style="font-size:12.5px;color:#64748b;font-weight:600;margin-bottom:16px">Goes straight to the Property Pros team — we review every report.</div>' +
      '<label style="' + labelCss + '">Who or what is it about?</label>' +
      '<select id="pp-report-who" style="' + inputCss + ';margin-bottom:14px">' +
      '<option value="">Something else / general issue</option></select>' +
      '<label style="' + labelCss + '">What happened?</label>' +
      '<textarea id="pp-report-reason" rows="4" placeholder="Describe the problem…" style="' + inputCss + ';resize:vertical;margin-bottom:16px"></textarea>' +
      '<div style="display:flex;gap:10px">' +
      '<button id="pp-report-cancel" style="flex:1;padding:11px;border-radius:10px;border:1px solid #e5e7eb;background:#fff;font-weight:800;cursor:pointer;font-family:inherit;color:#111827">Cancel</button>' +
      '<button id="pp-report-send" style="flex:2;padding:11px;border-radius:10px;border:none;background:#dc2626;color:#fff;font-weight:800;cursor:pointer;font-family:inherit">Send report</button>' +
      '</div></div>';
    document.body.appendChild(ov);
    ov.addEventListener('click', function (e) { if (e.target === ov) ov.remove(); });
    document.getElementById('pp-report-cancel').onclick = function () { ov.remove(); };
    // People you've messaged — the most common report target.
    if (PP.api.messages && PP.api.messages.conversations) {
      PP.api.messages.conversations().then(function (r) {
        var sel = document.getElementById('pp-report-who'); if (!sel) return;
        var seen = {};
        (r.conversations || []).forEach(function (cv) {
          if (!cv.other_id || seen[cv.other_id]) return;
          seen[cv.other_id] = 1;
          var o = document.createElement('option');
          o.value = cv.other_id;
          o.textContent = cv.other_name || 'User';
          sel.appendChild(o);
        });
      }).catch(function () { /* the general option always works */ });
    }
    document.getElementById('pp-report-send').onclick = function () {
      var btn = this;
      var who = (document.getElementById('pp-report-who') || {}).value || '';
      var reason = ((document.getElementById('pp-report-reason') || {}).value || '').trim();
      if (!reason) { if (PP.ui && PP.ui.toast) PP.ui.toast('Describe what happened first', 'error'); return; }
      PP.ui.withButton(btn, function () {
        return PP.api.public.report({
          target_type: who ? 'user' : 'other',
          target_id: who || 'general',
          reason: reason,
        });
      }).then(function () {
        ov.remove();
        if (PP.ui && PP.ui.toast) PP.ui.toast('✓ Report sent — our team will review it.');
      }).catch(function (e) {
        if (PP.ui && PP.ui.toast) PP.ui.toast((e && e.message) || 'Could not send report', 'error');
      });
    };
  }

  function start() {
    PP.auth.require(need).then(function (user) {
      if (user) {
        try { sessionStorage.setItem('pp_user', JSON.stringify(user)); } catch (e) {}
        reveal();
        try { wireLogout(); } catch (e) {}
        try { fillIdentity(user); } catch (e) {}
        document.dispatchEvent(new CustomEvent('pp:auth', { detail: user }));
        try { realtorVerificationGate(user); } catch (e) {}
        try { subscriptionGate(user); } catch (e) {}
        try { payoutOnboardingNag(user); } catch (e) {}
        try { portalSwitcher(user); } catch (e) {}
        try { reportIssueLink(user); } catch (e) {}
      }
    });
  }

  // Replace hardcoded placeholder names/avatars in the shared drawer, header, and sidebar with the
  // signed-in user. Two passes: (1) known identity classes / data attributes; (2) a scoped swap of
  // leftover prototype placeholder strings, but ONLY inside nav/drawer/sidebar containers so chat
  // peers, reviews, and page content are never touched. Page scripts that set a more specific value
  // (e.g. a dashboard showing the pro's business name) run afterward and win.
  var PLACEHOLDER_NAMES = ['Maria Santos', 'Kevin Hernandez', 'Kev Hernandez Contracting', 'Kev Hernandez', 'Sarah Rivera'];
  var PLACEHOLDER_ROLES = ['Pro · Apex Roofing Group', 'Realtor Pro · Keller Williams RI', 'Pro account', 'Realtor Pro', 'Property Owner account'];

  // Every element that represents the SIGNED-IN user's avatar across the portal pages'
  // varying markup (dashboards, quick-jobs headers, realtor headers, settings navs, drawers).
  // Content avatars (chat peers, clients, quote cards) use other classes and are never touched.
  var IDENTITY_AVATAR_SEL = '.hw-avatar-btn, .hw-drawer-avatar, .hw-avatar, .h-avatar, ' +
    '.sb-avatar, .sn-avatar, .nav-avatar, .me .avatar, [data-pp-initials], #rs-avatar, ' +
    'header div[onclick*="toggleHwMenu"]:not(button)';

  // Paint the signed-in user's photo onto every identity avatar element. Exposed as
  // PP.applyAvatar(key) so settings pages can sync the header the moment a photo uploads.
  function applyAvatarKey(key) {
    if (!key) return;
    document.querySelectorAll(IDENTITY_AVATAR_SEL).forEach(function (el) {
      el.textContent = '';
      el.style.backgroundImage = 'url(/api/files/' + key + ')';
      el.style.backgroundSize = 'cover';
      el.style.backgroundPosition = 'center';
      el.style.color = 'transparent';
    });
  }

  function fillIdentity(user) {
    if (!user) return;
    // Admin portal header always reads "Admin" — the console represents the platform, not a person.
    var name = user.role === 'admin' ? 'Admin' : (user.full_name || (user.email || '').split('@')[0] || 'Account');
    var parts = name.split(/\s+/).filter(Boolean);
    var initials = (parts.length > 1 ? (parts[0][0] + parts[1][0]) : (parts[0] || '').slice(0, 2)).toUpperCase() || '··';
    var roleLabel = { homeowner: 'Property Owner', pro: 'Service Pro', realtor: 'Realtor', admin: 'Admin' }[user.role] || '';

    function setText(sel, val) {
      document.querySelectorAll(sel).forEach(function (el) { el.textContent = val; });
    }
    // Avatar elements show the user's uploaded profile photo when one exists (all roles),
    // else their initials (replacing the prototype's hardcoded "KH"/"MS"/"SR").
    function setAvatar(sel, val) {
      if (user.avatar_key) { applyAvatarKey(user.avatar_key); return; }
      document.querySelectorAll(sel).forEach(function (el) {
        if (!el.querySelector('*')) el.textContent = val;
      });
    }

    // Pass 1 — known identity elements.
    setText('.hw-drawer-username, .sb-name, .nav-name, .avatar-name, .sn-name, .plus-status-name, .me .who b, [data-pp-name]', name);
    if (roleLabel) setText('.hw-drawer-role, .sb-role, [data-pp-role]', roleLabel);
    setAvatar(IDENTITY_AVATAR_SEL, initials);

    // Pass 2 — swap leftover placeholder strings, scoped to navigation/account containers only.
    var scopes = document.querySelectorAll(
      '#hw-drawer, .hw-drawer, .drawer, aside, .sidebar, .side-nav, .nav-footer, .drawer-footer, .hw-drawer-footer, .me, .account-card');
    scopes.forEach(function (scope) {
      var walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, null);
      var node, hits = [];
      while ((node = walker.nextNode())) hits.push(node);
      hits.forEach(function (n) {
        var t = (n.textContent || '').trim();
        if (PLACEHOLDER_NAMES.indexOf(t) !== -1) n.textContent = name;
        else if (roleLabel && PLACEHOLDER_ROLES.indexOf(t) !== -1) n.textContent = roleLabel;
      });
    });
  }

  // Delegate logout: any element marked data-logout, or whose text is Log out / Sign out.
  function wireLogout() {
    document.addEventListener('click', function (e) {
      var t = e.target.closest && e.target.closest('[data-logout], a, button');
      if (!t) return;
      var txt = (t.getAttribute('data-logout') !== null) ? 'logout' : (t.textContent || '').trim().toLowerCase();
      if (txt === 'logout' || txt === 'log out' || txt === 'sign out') {
        e.preventDefault();
        PP.auth.logout();
      }
    });
  }

  // Uniform sidebar chrome across all role tab pages: hide the hamburger on
  // desktop (mobile-only), and pin a Log out button to the bottom of the
  // sidebar. Skipped on messaging pages (full-height chat layout) and never
  // duplicates a logout the page already provides.
  function enhanceChrome() {
    if (!document.getElementById('pp-chrome-css')) {
      var s = document.createElement('style');
      s.id = 'pp-chrome-css';
      s.textContent =
        '.hw-hamburger,#hw-hamburger,.hamburger,[data-hamburger]{display:none!important}' +
        '@media(max-width:900px){.hw-hamburger,#hw-hamburger,.hamburger,[data-hamburger]{display:flex!important}}' +
        '@media(min-width:901px){aside.pp-logout-aside{display:flex!important;flex-direction:column!important}}';
      (document.head || document.documentElement).appendChild(s);
    }

    var aside = document.querySelector('aside.sidebar') || document.querySelector('aside');
    if (!aside) return;
    var already = aside.querySelector('[data-logout]') ||
      Array.prototype.some.call(aside.querySelectorAll('a,button'), function (el) {
        var t = (el.textContent || '').trim().toLowerCase();
        return t === 'log out' || t === 'logout' || t === 'sign out';
      });
    if (already) return;

    aside.classList.add('pp-logout-aside');
    var wrap = document.createElement('div');
    wrap.style.cssText = 'margin-top:auto;padding-top:12px;border-top:1px solid rgba(255,255,255,.12)';
    var a = document.createElement('a');
    a.href = 'login.html';
    a.setAttribute('data-logout', '');
    a.style.cssText = 'display:flex;align-items:center;gap:10px;padding:10px;border-radius:9px;font-size:13px;font-weight:800;color:#f87171;text-decoration:none;cursor:pointer';
    a.innerHTML = '<i data-lucide="log-out" style="width:16px;height:16px"></i> Log out';
    a.addEventListener('mouseover', function () { a.style.background = 'rgba(220,38,38,.14)'; });
    a.addEventListener('mouseout', function () { a.style.background = 'transparent'; });
    wrap.appendChild(a);
    aside.appendChild(wrap);
    if (window.lucide) { try { lucide.createIcons(); } catch (e) {} }
  }

  window.PP = window.PP || {};
  window.PP.applyAvatar = applyAvatarKey;

  function boot() { start(); enhanceChrome(); }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
