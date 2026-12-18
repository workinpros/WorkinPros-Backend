// Session bootstrap + role guard. Pages opt in:
//   PP.auth.require('homeowner')  → redirect to login if no session / wrong role
//   PP.auth.current()             → cached user (after require/load)
//   PP.auth.logout()              → clear session + go to login

(function () {
  let _user = null;

  const DASHBOARD = {
    homeowner: 'property-owner-dashboard.html',
    pro: 'dashboard.html',
    realtor: 'realtor-dashboard.html',
    admin: 'admin-dashboard.html',
  };

  async function load() {
    try {
      const res = await window.PP.api.auth.me();
      _user = res.user;
      try {
        if (_user) sessionStorage.setItem('pp_user', JSON.stringify(_user));
        else sessionStorage.removeItem('pp_user');
      } catch (_) {}
      return _user;
    } catch (_) {
      _user = null;
      try { sessionStorage.removeItem('pp_user'); } catch (_) {}
      return null;
    }
  }

  function cachedUser() {
    if (_user) return _user;
    try {
      var raw = sessionStorage.getItem('pp_user');
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return null;
  }

  // Guard a page. roles: string | string[] | undefined (any authed user).
  async function require(roles) {
    const user = await load();
    if (!user) {
      const next = encodeURIComponent(location.pathname + location.search);
      location.href = 'login.html?next=' + next;
      return null;
    }
    if (roles) {
      const allowed = Array.isArray(roles) ? roles : [roles];
      if (allowed.indexOf(user.role) === -1) {
        location.href = DASHBOARD[user.role] || 'index.html';
        return null;
      }
    }
    return user;
  }

  function current() { return _user; }

  function cached() { return cachedUser(); }

  function dashboardFor(role) { return DASHBOARD[role] || 'index.html'; }

  async function logout() {
    try { await window.PP.api.auth.logout(); } catch (_) {}
    // Clear the readable role hint cookie too, so the home page won't bounce back to a dashboard
    // even if the logout request failed (the HttpOnly session is cleared server-side).
    try { document.cookie = 'pp_authed=; Path=/; Max-Age=0; SameSite=Lax'; } catch (_) {}
    location.href = 'login.html';
  }

  window.PP = window.PP || {};
  window.PP.auth = { load, require, current, cached, logout, dashboardFor };
})();
