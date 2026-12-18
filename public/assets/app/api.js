// The ONLY frontend file that calls fetch. Pages use window.PP.api.*, never fetch directly.
// Exposes a tiny request helper + namespaced methods that grow per module.

(function () {
  async function request(method, path, body, opts) {
    opts = opts || {};
    const headers = {};
    let payload = body;

    const isForm = body instanceof FormData;
    if (body !== undefined && body !== null && !isForm) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const res = await fetch('/api' + path, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : payload,
      credentials: 'same-origin',
    });

    let data = null;
    const text = await res.text();
    if (text) { try { data = JSON.parse(text); } catch (_) { data = { raw: text }; } }

    if (!res.ok) {
      const friendly = {
        401: 'Please sign in to continue.',
        402: 'Your subscription needs attention — visit Billing to update payment.',
        403: 'This action is not available on your account yet.',
        404: 'We could not find that — it may have been removed.',
        409: 'That action was already completed.',
        429: 'Too many requests — please wait a moment and try again.',
        503: 'This feature is temporarily unavailable.',
      };
      let msg = (data && data.error) || friendly[res.status] || 'Something went wrong. Please try again.';
      if (/^Request failed \(\d+\)$/.test(msg)) msg = friendly[res.status] || 'Something went wrong. Please try again.';
      const err = new Error(msg);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  const get = (p, opts) => request('GET', p, undefined, opts);
  const post = (p, b, opts) => request('POST', p, b, opts);
  const patch = (p, b, opts) => request('PATCH', p, b, opts);
  const put = (p, b, opts) => request('PUT', p, b, opts);
  const del = (p, b, opts) => request('DELETE', p, b, opts);

  function qs(params) {
    if (!params) return '';
    const s = new URLSearchParams();
    Object.keys(params).forEach((k) => {
      const v = params[k];
      if (v !== undefined && v !== null && v !== '') s.append(k, v);
    });
    const str = s.toString();
    return str ? '?' + str : '';
  }

  // Resize phone photos before upload — keeps Quick Jobs and project posts fast to load.
  async function compressImage(file, opts) {
    opts = opts || {};
    const maxW = opts.maxWidth || 1200;
    const maxH = opts.maxHeight || 1200;
    const quality = opts.quality ?? 0.82;
    if (!file || !/^image\//.test(file.type) || file.type === 'image/svg+xml' || file.type === 'image/gif') {
      return file;
    }
    if (file.size < 250 * 1024 && file.type === 'image/jpeg') return file;

    return new Promise(function (resolve) {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = function () {
        URL.revokeObjectURL(url);
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        const scale = Math.min(1, maxW / w, maxH / h);
        if (scale >= 1 && file.size < 400 * 1024) { resolve(file); return; }
        const cw = Math.round(w * scale);
        const ch = Math.round(h * scale);
        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        canvas.getContext('2d').drawImage(img, 0, 0, cw, ch);
        canvas.toBlob(function (blob) {
          if (!blob) { resolve(file); return; }
          const base = (file.name || 'photo').replace(/\.[^.]+$/, '');
          resolve(new File([blob], base + '.jpg', { type: 'image/jpeg', lastModified: Date.now() }));
        }, 'image/jpeg', quality);
      };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    });
  }

  const api = {
    _request: request,
    qs: qs,
    compressImage: compressImage,

    auth: {
      register: (data) => post('/auth/register', data),
      verifyEmail: (token) => post('/auth/verify-email', { token }),
      // role is only needed when the email holds multiple portal accounts and the
      // server answered { choose_role: true } — re-submit with the picked role.
      login: (email, password, role) => post('/auth/login', { email, password, role }),
      logout: () => post('/auth/logout'),
      // role 'admin' targets the admin account when an email holds multiple portals.
      forgotPassword: (email, role) => post('/auth/forgot-password', { email: email, role: role }),
      resetPassword: (token, password) => post('/auth/reset-password', { token, password }),
      changePassword: (current_password, new_password) => post('/auth/change-password', { current_password, new_password }),
      sessions: () => get('/auth/sessions'),
      revokeOtherSessions: () => post('/auth/sessions/revoke-others'),
      me: () => get('/auth/me'),
      updateMe: (data) => patch('/auth/me', data),
      checkEmail: (email) => post('/auth/check-email', { email: email }),
      // Pre-registration email verification (6-digit code, before the account exists)
      sendSignupCode: (email) => post('/auth/send-signup-code', { email: email }),
      verifySignupCode: (email, code) => post('/auth/verify-signup-code', { email: email, code: code }),
      deleteAccount: (confirm) => del('/auth/me', { confirm: confirm }),
      resendVerification: () => post('/auth/resend-verification'),
      // Linked portal accounts (same email, one account per role)
      accounts: () => get('/auth/accounts'),
      switchRole: (role) => post('/auth/switch', { role: role }),
      addRole: (data) => post('/auth/add-role', data),
      // Two-factor auth (email codes)
      twofaVerify: (twofa_token, code) => post('/auth/2fa/verify', { twofa_token: twofa_token, code: code }),
      twofaSendLogin: (twofa_token) => post('/auth/2fa/send-login', { twofa_token: twofa_token }),
      twofaEnable: () => post('/auth/2fa/enable'),
      twofaSendEnable: () => post('/auth/2fa/send-enable'),
      twofaConfirm: (code) => post('/auth/2fa/confirm', { code: code }),
      twofaDisable: (password) => post('/auth/2fa/disable', { password: password }),
    },

    // Generic file upload → { key, mime, size }. Photos are resized client-side for quick jobs & projects.
    upload: async (file, purpose) => {
      const p = purpose || 'project';
      if (p === 'quick_job' || p === 'project') {
        file = await compressImage(file, { maxWidth: 1200, maxHeight: 1200, quality: 0.82 });
      }
      const fd = new FormData();
      fd.append('file', file);
      fd.append('purpose', p);
      return post('/files', fd);
    },
    fileUrl: (key) => '/api/files/' + key,

    // Module 2 — Projects
    projects: {
      create: (data) => post('/projects', data),
      list: (status) => get('/projects' + qs({ status: status })),
      get: (id) => get('/projects/' + id),
      update: (id, data) => patch('/projects/' + id, data),
      cancel: (id) => post('/projects/' + id + '/cancel'),
      remove: (id) => del('/projects/' + id),
      quotes: (id) => get('/projects/' + id + '/quotes'),
    },

    // Module 3 — Leads (pro)
    leads: {
      list: (params) => get('/leads' + qs(params)),
      get: (id) => get('/leads/' + id),
      getPreferences: () => get('/leads/preferences'),
      savePreferences: (data) => put('/leads/preferences', data),
      saved: () => get('/leads/saved'),
      save: (projectId) => post('/leads/saved/' + projectId, {}),
      unsave: (projectId) => del('/leads/saved/' + projectId),
      saveNote: (projectId, note) => patch('/leads/saved/' + projectId, { note: note }),
    },

    // Module 4 — Quotes
    quotes: {
      submit: (projectId, data) => post('/projects/' + projectId + '/quotes', data),
      mine: () => get('/quotes'),
      accept: (id) => post('/quotes/' + id + '/accept'),
      confirmAccept: (id, paymentIntentId) => post('/quotes/' + id + '/accept/confirm', { payment_intent_id: paymentIntentId }),
      decline: (id) => post('/quotes/' + id + '/decline'),
      withdraw: (id) => post('/quotes/' + id + '/withdraw'),
    },

    // Module 5 — Quick Jobs
    quickJobs: {
      create: (data) => post('/quick-jobs', data),
      feed: (params) => get('/quick-jobs' + qs(params)),
      mine: () => get('/quick-jobs/mine'),
      update: (id, data) => patch('/quick-jobs/' + id, data),
      remove: (id) => del('/quick-jobs/' + id),
      bids: (id) => get('/quick-jobs/' + id + '/bids'),
      bid: (id, data) => post('/quick-jobs/' + id + '/bids', data),
      myBids: () => get('/quick-jobs/bids/mine'),
      award: (bidId) => post('/quick-job-bids/' + bidId + '/accept'),
      confirmAward: (bidId, paymentIntentId) => post('/quick-job-bids/' + bidId + '/accept/confirm', { payment_intent_id: paymentIntentId }),
    },

    // Module 7 — Reviews
    reviews: {
      pending: () => get('/reviews/pending'),
      submit: (bookingId, data) => post('/bookings/' + bookingId + '/review', data),
      forPro: (proId) => get('/pros/' + proId + '/reviews'),
      forHomeowner: (id) => get('/homeowners/' + id + '/reviews'),
      trustScore: () => get('/me/trust-score'),
    },

    // Module 11 — Pro profiles + directory
    pros: {
      directory: (params) => get('/directory/pros' + qs(params)),
      geoZip: (zip) => get('/geo/zip' + qs({ zip: zip })),
      savedIds: () => get('/saved-pros/ids'),
      saved: () => get('/saved-pros'),
      save: (id) => post('/saved-pros', { pro_id: id }),
      unsave: (id) => del('/saved-pros/' + id),
      verification: () => get('/me/verification'),
      submitVerification: (data) => post('/me/verification', data),
      submitCustomService: (name) => post('/me/services', { name: name }),
      get: (id) => get('/pros/' + id),
      myProfile: () => get('/me/pro-profile'),
      updateProfile: (data) => patch('/me/pro-profile', data),
      setVisibility: (visibility) => put('/me/pro-profile/visibility', { visibility: visibility }),
      addPhoto: (key, caption) => post('/me/pro-profile/photos', { key: key, caption: caption }),
      deletePhoto: (id) => del('/me/pro-profile/photos/' + encodeURIComponent(id)),
    },

    // Module 12 — Realtor profiles + lead capture + directory
    realtors: {
      directory: () => get('/directory/realtors'),
      get: (id) => get('/realtors/' + id),
      myProfile: () => get('/me/realtor-profile'),
      updateProfile: (data) => patch('/me/realtor-profile', data),
      setVisibility: (visibility) => put('/me/realtor-profile/visibility', { visibility: visibility }),
      captureLead: (realtorId, data) => post('/realtors/' + realtorId + '/leads', data),
      myLeads: () => get('/me/realtor-leads'),
      verification: () => get('/me/realtor-verification'),
      submitVerification: (data) => post('/me/realtor-verification', data),
      preferred: () => get('/preferred-contractors'),
      addPreferred: (proId, note) => post('/preferred-contractors/' + proId, { note: note }),
      removePreferred: (proId) => del('/preferred-contractors/' + proId),
    },

    referrals: {
      dashboard: () => get('/referrals/dashboard'),
      codes: () => get('/referrals/codes'),
      createCode: (data) => post('/referrals/codes', data),
      link: () => get('/referrals/link'),
      applyCredits: () => post('/referrals/apply-credits', {}),
    },

    // Service registry (public read)
    services: {
      list: () => get('/services'),
    },

    // Module 15 — Admin
    admin: {
      overview: () => get('/admin/overview'),
      services: () => get('/admin/services'),
      setServiceVerification: (id, requires) => post('/admin/services/' + id + '/verification', { requires: requires }),
      approveService: (id) => post('/admin/services/' + id + '/approve'),
      rejectService: (id) => post('/admin/services/' + id + '/reject'),
      users: (params) => get('/admin/users' + qs(params)),
      userActivity: (id) => get('/admin/users/' + id + '/activity'),
      verifications: () => get('/admin/verifications'),
      approveVerification: (id, notes) => post('/admin/verifications/' + id + '/approve', { notes: notes }),
      denyVerification: (id, notes) => post('/admin/verifications/' + id + '/deny', { notes: notes }),
      projects: () => get('/admin/projects'),
      quickJobs: () => get('/admin/quick-jobs'),
      cancelProject: (id, reason) => post('/admin/projects/' + id + '/cancel', { reason: reason }),
      cancelQuickJob: (id, reason) => post('/admin/quick-jobs/' + id + '/cancel', { reason: reason }),
      suspendUser: (id, reason) => post('/admin/users/' + id + '/suspend', { reason: reason }),
      banUser: (id, reason) => post('/admin/users/' + id + '/ban', { reason: reason }),
      reinstateUser: (id, reason) => post('/admin/users/' + id + '/reinstate', { reason: reason }),
      reports: (status) => get('/admin/reports' + qs({ status: status })),
      resolveReport: (id, resolution, reason) => post('/admin/reports/' + id + '/resolve', { resolution: resolution, reason: reason }),
      subscriptions: () => get('/admin/subscriptions'),
      charities: (status) => get('/admin/charities' + qs({ status: status })),
      createCharity: (data) => post('/admin/charities', data),
      approveCharity: (id) => post('/admin/charities/' + id + '/approve'),
      rejectCharity: (id) => post('/admin/charities/' + id + '/reject'),
      apiKeys: () => get('/admin/api-keys'),
      saveApiKey: (name, value) => post('/admin/api-keys', { name: name, value: value }),
      clearApiKey: (name) => del('/admin/api-keys/' + encodeURIComponent(name)),
      planPrices: () => get('/admin/plan-prices'),
      setPlanPrice: (plan, price_cents) => post('/admin/plan-prices', { plan: plan, price_cents: price_cents }),
      notifyEmails: () => get('/admin/notify-emails'),
      saveNotifyEmails: (emails) => post('/admin/notify-emails', { emails: emails }),
      search: (q) => get('/admin/search' + qs({ q: q })),
    },

    // Module 13 — Realtor clients
    clients: {
      list: () => get('/clients'),
      create: (data) => post('/clients', data),
      update: (id, data) => patch('/clients/' + id, data),
      remove: (id) => del('/clients/' + id),
      dashboard: () => get('/realtor/dashboard'),
    },

    // Module 14 — Realtor transactions
    transactions: {
      list: () => get('/transactions'),
      create: (data) => post('/transactions', data),
      get: (id) => get('/transactions/' + id),
      update: (id, data) => patch('/transactions/' + id, data),
      portalPreview: (id) => get('/transactions/' + id + '/portal-preview'),
      addChecklistItem: (id, label, assignee) => post('/transactions/' + id + '/checklist', { label: label, assignee: assignee }),
      toggleChecklistItem: (id, itemId, done) => post('/transactions/' + id + '/checklist', { toggle_id: itemId, done: done }),
      addDeadline: (id, kind, due_at, label) => post('/transactions/' + id + '/deadlines', { kind: kind, due_at: due_at, label: label }),
      addInspectionItem: (id, data) => post('/transactions/' + id + '/inspection-items', data),
      portalLink: (id) => post('/transactions/' + id + '/portal-link'),
      revokePortalLink: (id) => del('/transactions/' + id + '/portal-link'),
      portal: (token) => get('/portal/' + token),
    },

    // Module 10 — Billing
    billing: {
      // Public current plan pricing (admin overrides applied) — safe to call before login.
      plans: () => get('/plans'),
      subscribe: (plan) => post('/billing/subscribe', { plan: plan }),
      stubActivate: () => post('/billing/stub-activate'),
      config: () => get('/billing/config'),
      createSubscription: (plan) => post('/billing/create-subscription', { plan: plan }),
      confirm: (subscriptionId) => post('/billing/confirm', { subscription_id: subscriptionId }),
      setupIntent: () => post('/billing/setup-intent'),
      defaultCard: (paymentMethod) => post('/billing/default-card', { payment_method: paymentMethod }),
      paymentMethods: () => get('/billing/payment-methods'),
      removeCard: (paymentMethod) => post('/billing/remove-card', { payment_method: paymentMethod }),
      summary: () => get('/billing/summary'),
      cancel: () => post('/billing/cancel'),
      restart: () => post('/billing/restart'),
      portal: () => post('/billing/portal'),
      connectOnboard: () => post('/connect/onboard'),
      embeddedConnectSession: () => post('/connect/embedded-session'),
      myPayments: () => get('/me/payments'),
    },

    // Linked payment handles (Apple Pay / Zelle / Venmo) + chat money sends.
    // Debit card / Connect job payouts retired — peer handles only.
    paymentLinks: {
      mine: () => get('/me/payment-links'),
      set: (method, handle) => put('/me/payment-links/' + method, { handle: handle }),
      remove: (method) => del('/me/payment-links/' + method),
      forUser: (id) => get('/users/' + encodeURIComponent(id) + '/payment-links'),
    },
    payments: {
      send: (data) => post('/payments/send', data),
      confirmSend: (id) => post('/payments/send/' + encodeURIComponent(id) + '/confirm'),
      request: (data) => post('/payments/request', data),
      // Saved credit/debit cards (works without a subscription — owners use these for sends)
      cards: () => get('/payments/cards'),
      setupCard: () => post('/payments/setup-card'),
      defaultCard: (paymentMethod) => post('/payments/cards/default', { payment_method: paymentMethod }),
      removeCard: (paymentMethod) => del('/payments/cards/' + encodeURIComponent(paymentMethod)),
    },

    // Module 8 — Messaging
    messages: {
      conversations: () => get('/conversations'),
      start: (data) => post('/conversations', data),
      peer: (id) => get('/conversations/' + id + '/peer'),
      history: (id) => get('/conversations/' + id + '/messages'),
      send: (id, body) => post('/conversations/' + id + '/messages', { body: body }),
      sendForm: (id, formData) => post('/conversations/' + id + '/messages', formData),
      markRead: (id) => post('/conversations/' + id + '/read'),
    },

    // Module 9 — Notifications
    notifications: {
      list: () => get('/notifications'),
      unreadCount: () => get('/notifications/unread-count'),
      markRead: (id) => post('/notifications/' + id + '/read'),
      markAllRead: () => post('/notifications/read-all'),
      getPreferences: () => get('/notification-preferences'),
      savePreferences: (preferences) => put('/notification-preferences', { preferences: preferences }),
    },

    // Module 6 — Bookings
    bookings: {
      list: () => get('/bookings'),
      get: (id) => get('/bookings/' + id),
      reschedule: (id, scheduled_at) => patch('/bookings/' + id + '/reschedule', { scheduled_at: scheduled_at }),
      start: (id) => post('/bookings/' + id + '/start'),
      finish: (id) => post('/bookings/' + id + '/finish'),
      complete: (id) => post('/bookings/' + id + '/complete'),
      cancel: (id, reason) => post('/bookings/' + id + '/cancel', { reason: reason }),
      payment: (id) => get('/bookings/' + id + '/payment'),
      pay: (id) => post('/bookings/' + id + '/pay'),
      payConfirm: (id, paymentIntentId) => post('/bookings/' + id + '/pay/confirm', { payment_intent_id: paymentIntentId }),
      payOffline: (id) => post('/bookings/' + id + '/pay-offline'),
      claim: (id) => get('/bookings/' + id + '/claim'),
      submitClaim: (id, data) => post('/bookings/' + id + '/claim', data),
      getAvailability: () => get('/pro/availability'),
      setAvailability: (slots) => put('/pro/availability', { slots: slots }),
    },

    weather: {
      week: (zip) => get('/weather/week' + qs({ zip: zip })),
    },

    public: {
      waitlist: (data) => post('/waitlist', data),
      contact: (data) => post('/contact', data),
      report: (data) => post('/reports', data),
    },
  };

  window.PP = window.PP || {};
  window.PP.api = api;
})();
