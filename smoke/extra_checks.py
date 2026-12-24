"""Past-fix guards + per-deploy smoke checks.

smoke.py imports this file and calls run() after the standing checks.

PAST-FIX GUARDS (permanent — Gabriel, Dec 18 2026): every deploy's own
check stays here forever, so each run re-confirms that past fixes are
still live. A guard failing usually means a later deploy overwrote the
fix (exactly what happened to #266 during the first #85 deploy).

PER-DEPLOY CHECKS: whatever the current deploy changes gets a check
added below the guards, on the same branch as the change.

run(check, api, http, db, fx, ORIGIN)
  check(name, ok, detail)  - record a result
  api(method, path, sess=None, body=None) -> (status, headers, json, raw)
  http(method, url, ...)   - raw HTTP against any URL
  db.sql(query)            - remote D1 (production — synthetic rows only)
  fx                       - the run's fixtures (ids, emails)
  ORIGIN                   - e.g. https://www.workinpros.com
"""
import hashlib
import time
import json
import re
import secrets
import urllib.parse
import uuid
from datetime import datetime, timedelta, timezone


def _scan_bundles(http, ORIGIN, markers, priority_names):
    """Deterministic bundle scan: read the App bundle's chunk manifest,
    fetch priority page chunks first, then every other named chunk,
    until all markers are found. Returns {marker_bytes: bool}."""
    want = {m: False for m in markers}
    def fetch(url):
        # One retry: a truncated or stalled fetch must not silently
        # skip a chunk (that made two marker guards flaky on Dec 18).
        last = None
        for _ in range(2):
            try:
                return http("GET", url, follow=True)[2]
            except Exception as e:
                last = e
        raise last
    try:
        html = fetch(ORIGIN + "/").decode("utf-8", "replace")
        apps = sorted(set(re.findall(r'_astro/App\.[A-Za-z0-9_-]+\.js', html)))
        names = []
        for app in apps:
            raw2 = fetch(ORIGIN + "/" + app)
            text = raw2.decode("utf-8", "replace")
            for marker in want:
                if marker in raw2: want[marker] = True
            names += re.findall(r'([A-Za-z][A-Za-z0-9_-]*\.[A-Za-z0-9_-]{6,}\.(?:js|css))', text)
        names = sorted(set(names))
        prio = [n for n in names if any(n.startswith(p) for p in priority_names)]
        rest = [n for n in names if n not in prio]
        for name in prio + rest:
            if all(want.values()): break
            try:
                st, _, raw3, _ = http("GET", ORIGIN + "/_astro/" + name, follow=True)
            except Exception:
                continue
            if any(name.startswith(p) for p in priority_names):
                _scan_bundles.last_prio.append("%s -> %d, %d bytes" % (name, st, len(raw3)))
            for marker in want:
                if marker in raw3: want[marker] = True
    except Exception:
        pass
    return want


_scan_bundles.last_prio = []


def _mint(db, fx, user_id, label):
    """A session for a fixture user (same rule as smoke.py's mint)."""
    raw = secrets.token_hex(32)
    sid = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/session-" + label))
    exp = (datetime.now(timezone.utc) + timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    db.sql("INSERT INTO sessions (id, user_id, token_hash, expires_at, user_agent) VALUES ('%s','%s','%s','%s','WorkinPros/1.0.1')"
           % (sid, user_id, hashlib.sha256(raw.encode()).hexdigest(), exp))
    return raw


def _live_legal_version(http, ORIGIN):
    """Current Terms version read from the live site's LoginPage
    bundle — the same source smoke.py reads at run start (its helper
    is not visible from this module)."""
    import re as _re
    try:
        s, _, raw, _ = http("GET", ORIGIN + "/", follow=True)
        html = raw.decode("utf-8", "replace")
        apps = sorted(set(_re.findall(r'_astro/App\.[A-Za-z0-9_-]+\.js', html)))
        for app in apps:
            s, _, raw2, _ = http("GET", ORIGIN + "/" + app, follow=True)
            text = raw2.decode("utf-8", "replace")
            names = sorted(set(_re.findall(r'([A-Za-z][A-Za-z0-9_-]*\.[A-Za-z0-9_-]{6,}\.js)', text)))
            for name in names:
                if not name.startswith("LoginPage"):
                    continue
                s, _, raw3, _ = http("GET", ORIGIN + "/_astro/" + name, follow=True)
                m = _re.search(r'legal_version\s*[:=]\s*["\'`](\d{4}-\d{2}-\d{2})', raw3.decode("utf-8", "replace"))
                if m:
                    return m.group(1)
    except Exception:
        pass
    return None


def run(check, api, http, db, fx, ORIGIN):
    # ── Guard: audit #266 (chat header, shipped Dec 18 2026) ──────────
    # On phone-width chat a long name must shorten with "…" instead of
    # running under Back / Report / Block. The fix lives in the shipped
    # Messages bundle as the msg-peer-name-text span.
    try:
        s, _, raw, _ = http("GET", ORIGIN + "/messages", follow=True)
        html = raw.decode("utf-8", "replace")
        # The Messages chunk is lazy: the app bundle's manifest names it.
        names = set(re.findall(r'MessagesPage\.[A-Za-z0-9_-]+\.js', html))
        for app in sorted(set(re.findall(r'_astro/App\.[A-Za-z0-9_-]+\.js', html))):
            s2, _, raw2, _ = http("GET", ORIGIN + "/" + app, follow=True)
            names |= set(re.findall(r'MessagesPage\.[A-Za-z0-9_-]+\.js', raw2.decode("utf-8", "replace")))
        found = False
        for name in sorted(names):
            s2, _, raw2, _ = http("GET", ORIGIN + "/_astro/" + name, follow=True)
            if b"msg-peer-name-text" in raw2:
                found = True
        check("#266 guard: live Messages bundle keeps the long-name fix",
              s == 200 and found, "page %d, chunks=%s" % (s, sorted(names)))
    except Exception as e:
        check("#266 guard: live Messages bundle keeps the long-name fix", False, str(e)[:200])

    # ── Guard: audit #85 (business-name search, shipped Dec 18 2026) ──
    # The site looks up the full typed text as a name beside a trade
    # search. Read-only: search a real listed Pro's full business name.
    s, _, b, _ = api("GET", "/directory/pros?limit=100")
    pros = (b or {}).get("pros") or []
    named = [p for p in pros if len(str(p.get("business_name") or "").split()) >= 2]
    if s != 200 or not named:
        check("#85 full business-name lookup", False, "no listed Pro with a two-word name to test (got %d)" % s)
    else:
        name = str(named[0]["business_name"]).strip()
        s2, _, b2, _ = api("GET", "/directory/pros?q=" + urllib.parse.quote(name) + "&limit=20")
        ids = [p.get("id") for p in (b2 or {}).get("pros") or []]
        check("#85 full business-name lookup finds %r" % name,
              s2 == 200 and named[0]["id"] in ids, "got %d, %d results" % (s2, len(ids)))

    # ── Guard: audit #8 (realtor consult accept, shipped Dec 18 2026) ──
    # Accepting a Request opens a conversation; the homeowner's
    # realtor_consult_accepted notification must carry that conversation's
    # id, or the app can only open the chats list instead of the exact
    # thread. Synthetic pair: the fixture homeowner asks the fixture
    # realtor (profile flipped live just for this, flipped straight back),
    # the realtor accepts, and the stored notification payload is read
    # back from D1. Own rows are deleted and verified below; the
    # notification row itself is removed by smoke.py's cleanup.
    try:
        db.sql("UPDATE realtor_profiles SET visibility='live' WHERE user_id='%s'" % fx.realtor)
        home_sess = _mint(db, fx, fx.home, "item8-home")
        real_sess = _mint(db, fx, fx.realtor, "item8-realtor")
        s, _, b, _ = api("POST", "/realtors/" + fx.realtor + "/consult-requests",
                         sess=home_sess, body={"interest": "buy"})
        consult_id = (b or {}).get("id")
        if s != 201 or not consult_id:
            check("#8 guard: consult request created", False, "got %d %s" % (s, str(b)[:120]))
        else:
            s2, _, b2, _ = api("PATCH", "/me/realtor-consult-requests/" + consult_id,
                               sess=real_sess, body={"status": "accepted"})
            conv = (b2 or {}).get("conversation_id")
            rows = db.sql("SELECT payload FROM notifications WHERE user_id='%s' "
                          "AND type='realtor_consult_accepted'" % fx.home)
            payload = {}
            if rows:
                try:
                    payload = json.loads(rows[0].get("payload") or "{}")
                except Exception:
                    payload = {}
            check("#8 guard: accept notification carries conversation_id",
                  s2 == 200 and bool(conv) and payload.get("conversation_id") == conv,
                  "accept %d, conv=%s, payload_conv=%s" % (s2, conv, payload.get("conversation_id")))
            # Self-cleanup: the consult request + the conversation it
            # opened are this check's own rows (smoke.py's cleanup does
            # not cover them); the notification goes with the fixtures.
            if conv:
                db.sql("DELETE FROM conversations WHERE id='%s'" % conv)
            db.sql("DELETE FROM realtor_consult_requests WHERE id='%s'" % consult_id)
            left = db.sql("SELECT (SELECT COUNT(*) FROM realtor_consult_requests WHERE id='%s') AS reqs,"
                          "(SELECT COUNT(*) FROM conversations WHERE participant_a IN ('%s','%s') "
                          "AND participant_b IN ('%s','%s')) AS convs"
                          % (consult_id, fx.home, fx.realtor, fx.home, fx.realtor))
            n = left[0] if left else {}
            check("#8 guard: cleanup verified (request + conversation gone)",
                  int(n.get("reqs") or 0) == 0 and int(n.get("convs") or 0) == 0,
                  "left=%s" % n)
    except Exception as e:
        check("#8 guard: accept notification carries conversation_id", False, str(e)[:200])
    finally:
        try:
            db.sql("UPDATE realtor_profiles SET visibility='hidden' WHERE user_id='%s'" % fx.realtor)
        except Exception:
            pass

    # ── Guard: audit #48 (admin search ids, shipped Dec 18 2026) ────
    # Admin search project results must carry owner_id and client
    # results realtor_id, or the site's rows cannot open the owner /
    # Realtor (site batch 3 renders the open button only when the id
    # is present). Synthetic rows only: a throwaway owner-admin
    # (is_owner bypasses the permission keys), one project owned by
    # the fixture homeowner and one client owned by the fixture
    # realtor, all named with the run id so the search term matches
    # nothing real. Own rows are deleted and verified below —
    # smoke.py's cleanup does not cover clients or this admin.
    try:
        admin_id = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/item48-admin"))
        proj_id = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/item48-project"))
        client_id = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/item48-client"))
        marker = "Zzq48" + fx.run
        salt = secrets.token_hex(16)
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status) "
               "VALUES ('%s','admin','smoke-admin-%s@example.invalid','%s','%s','Smoke Admin','active')"
               % (admin_id, fx.run, hashlib.sha256(secrets.token_bytes(16)).hexdigest(), salt))
        db.sql("INSERT INTO admin_permissions (user_id, title, permissions, is_owner) "
               "VALUES ('%s','Owner','[]',1)" % admin_id)
        db.sql("INSERT INTO projects (id, owner_id, title, description, category, lat, lng, photo_keys, status) "
               "VALUES ('%s','%s','%s roof','zzq','Roofing',64.8378,-147.7164,'[]','open')"
               % (proj_id, fx.home, marker))
        db.sql("INSERT INTO clients (id, realtor_id, name, email) "
               "VALUES ('%s','%s','%s Client','smoke-client-%s@example.invalid')"
               % (client_id, fx.realtor, marker, fx.run))
        admin_sess = _mint(db, fx, admin_id, "item48-admin")
        s, _, b, _ = api("GET", "/admin/search?q=" + urllib.parse.quote(marker), sess=admin_sess)
        proj = next((p for p in (b or {}).get("projects") or [] if p.get("id") == proj_id), {})
        client = next((c for c in (b or {}).get("clients") or [] if c.get("id") == client_id), {})
        check("#48 guard: admin search project carries owner_id",
              s == 200 and proj.get("owner_id") == fx.home,
              "got %d owner_id=%s" % (s, proj.get("owner_id")))
        check("#48 guard: admin search client carries realtor_id",
              s == 200 and client.get("realtor_id") == fx.realtor,
              "got %d realtor_id=%s" % (s, client.get("realtor_id")))
        db.sql("DELETE FROM clients WHERE id='%s'" % client_id)
        db.sql("DELETE FROM projects WHERE id='%s'" % proj_id)
        db.sql("DELETE FROM sessions WHERE user_id='%s'" % admin_id)
        db.sql("DELETE FROM admin_permissions WHERE user_id='%s'" % admin_id)
        db.sql("DELETE FROM users WHERE id='%s'" % admin_id)
        left = db.sql("SELECT (SELECT COUNT(*) FROM clients WHERE id='%s') AS clients,"
                      "(SELECT COUNT(*) FROM projects WHERE id='%s') AS projects,"
                      "(SELECT COUNT(*) FROM users WHERE id='%s') AS users,"
                      "(SELECT COUNT(*) FROM sessions WHERE user_id='%s') AS sessions"
                      % (client_id, proj_id, admin_id, admin_id))
        n = left[0] if left else {}
        check("#48 guard: cleanup verified (client + project + admin gone)",
              bool(n) and all(int(n.get(k) or 0) == 0 for k in ("clients", "projects", "users", "sessions")),
              "left=%s" % n)
    except Exception as e:
        check("#48 guard: admin search carries owner_id / realtor_id", False, str(e)[:200])

    # ── Guard: site batch 1 (Dec 18 2026) — robots + sitemap (#52) ────
    s, _, raw, _ = http("GET", ORIGIN + "/robots.txt", follow=True)
    check("batch-1 guard: robots.txt disallows /signup/complete",
          s == 200 and b"Disallow: /signup/complete" in raw, "got %d" % s)
    s, _, raw, _ = http("GET", ORIGIN + "/sitemap.xml", follow=True)
    check("batch-1 guard: sitemap has /affiliate and no /post-project",
          s == 200 and b"/affiliate" in raw and b"/post-project" not in raw, "got %d" % s)

    # ── Guard: site batch 2 (Dec 18 2026) ─────────────────────────────
    # #41: Find a Realtor loads, and the directory answers page 2.
    s, _, raw, _ = http("GET", ORIGIN + "/find-a-realtor", follow=True)
    page_ok = s == 200 and len(raw) > 500
    s2, _, b2, _ = api("GET", "/directory/realtors?limit=100&offset=100")
    check("batch-2 guard: /find-a-realtor loads and directory page 2 (offset=100) answers",
          page_ok and s2 == 200 and isinstance((b2 or {}).get("realtors"), list),
          "page %d, offset=100 got %d" % (s, s2))
    # #43: Junk It preferences refuse a non-Pro account (the screen now
    # shows that refusal instead of pretending the change saved).
    home_sess = _mint(db, fx, fx.home, "batch2-junkit")
    s, _, b, _ = api("PUT", "/junk-it/preferences", sess=home_sess, body={"radius_mi": 25})
    check("batch-2 guard: PUT /junk-it/preferences from a non-Pro is refused",
          s == 403, "got %d" % s)
    # Batch-2 markers in the built bundle (partial-load note + the
    # searching-all wording): crawl the site's chunks until both found.
    want = {b"dash-partial-note": False, b"findRealtor.searchingAll": False}
    try:
        seen = set()
        frontier = []
        for path in ("/", "/find-a-realtor", "/login"):
            s, _, raw, _ = http("GET", ORIGIN + path, follow=True)
            frontier += re.findall(r'_astro/[A-Za-z0-9_.-]+\.(?:js|css)', raw.decode("utf-8", "replace"))
        i = 0
        while i < len(frontier) and not all(want.values()) and len(seen) < 60:
            ch = frontier[i]; i += 1
            if ch in seen: continue
            seen.add(ch)
            s, _, raw, _ = http("GET", ORIGIN + "/" + ch, follow=True)
            for marker in want:
                if marker in raw: want[marker] = True
            if ch.endswith(".js"):
                text = raw.decode("utf-8", "replace")
                for nxt in re.findall(r'_astro/[A-Za-z0-9_.-]+\.(?:js|css)', text):
                    if nxt not in seen: frontier.append(nxt)
                for nxt in re.findall(r'\./([A-Za-z][A-Za-z0-9_-]*\.[A-Za-z0-9_-]{6,}\.(?:js|css))', text):
                    nxt = "_astro/" + nxt
                    if nxt not in seen: frontier.append(nxt)
    except Exception as e:
        check("batch-2 guard: bundle markers present", False, str(e)[:200])
    else:
        check("batch-2 guard: bundle markers present (dash-partial-note, findRealtor.searchingAll)",
              all(want.values()), str({k.decode(): v for k, v in want.items()}))

    # ── Guard: site batch 3 (Dec 18 2026) ─────────────────────────────
    # #32: the notifications list carries unread_count; clear-read works.
    pro_sess = _mint(db, fx, fx.pro, "batch3-notifs")
    s, _, b, _ = api("GET", "/notifications?limit=50", sess=pro_sess)
    has_count = isinstance((b or {}).get("unread_count"), int)
    s2, _, b2, _ = api("POST", "/notifications/clear-read", sess=pro_sess, body={})
    check("batch-3 guard: notifications carry unread_count and clear-read answers ok",
          s == 200 and has_count and s2 == 200 and (b2 or {}).get("ok") is not False,
          "list %d unread_count=%s, clear-read %d" % (s, has_count, s2))
    # #46: the admin plan changer accepts pro_annual for a Pro and
    # refuses it for a Realtor.
    admin_sess = _mint(db, fx, fx.admin, "batch3-admin")
    s, _, b, _ = api("POST", "/admin/subscriptions/%s/change-plan" % fx.pro,
                     sess=admin_sess, body={"plan": "pro_annual"})
    pro_ok = s == 200 and ((b or {}).get("subscription") or {}).get("plan") == "pro_annual"
    s2, _, b2, _ = api("POST", "/admin/subscriptions/%s/change-plan" % fx.realtor,
                       sess=admin_sess, body={"plan": "pro_annual"})
    check("batch-3 guard: admin change-plan takes pro_annual for a Pro, refuses a Realtor",
          pro_ok and s2 == 400, "pro %d ok=%s, realtor %d" % (s, pro_ok, s2))
    # #49 + #48 markers in the built bundle (Spanish sign-in error +
    # admin search open behavior).
    _scan_bundles.last_prio = []
    want = _scan_bundles(http, ORIGIN,
                         ["Correo o contraseña incorrectos.".encode("utf-8"), b"admin-search-open"],
                         ["AdminDashboardPage", "LoginPage"])
    check("batch-3 guard: bundle markers present (Spanish sign-in error, admin-search-open)",
          all(want.values()), str({k.decode("utf-8", "replace"): v for k, v in want.items()})
          + " prio=" + "; ".join(_scan_bundles.last_prio))

    # ── Guard: site batch 4 (Dec 18 2026) ─────────────────────────────
    # #211: a deal starts from its title; the address is optional.
    realtor_sess = _mint(db, fx, fx.realtor, "batch4-deal")
    title = "Smoke Batch4 Deal " + fx.run
    s, _, b, _ = api("POST", "/transactions", sess=realtor_sess,
                     body={"title": title, "property_address": ""})
    deal = (b or {}).get("transaction") or b or {}
    deal_id = deal.get("id")
    s2, _, b2, _ = api("GET", "/transactions", sess=realtor_sess)
    readback = [t for t in ((b2 or {}).get("transactions") or []) if t.get("id") == deal_id]
    check("batch-4 guard: titled deal with empty address creates and reads back (#211)",
          s == 201 and bool(readback) and readback[0].get("title") == title,
          "create %d, readback %s" % (s, bool(readback)))
    if deal_id:
        db.sql("DELETE FROM checklist_items WHERE transaction_id='%s'" % deal_id)
        db.sql("DELETE FROM portal_tokens WHERE transaction_id='%s'" % deal_id)
        db.sql("DELETE FROM transactions WHERE id='%s'" % deal_id)
    # #278: lead cities come from the ZIP lookup now.
    s, _, b, _ = api("GET", "/geo/zip?zip=02908")
    check("batch-4 guard: /geo/zip answers city + two-letter region (#278)",
          s == 200 and bool((b or {}).get("city")) and len(str((b or {}).get("region") or "")) == 2,
          "got %d %s" % (s, b))
    # Markers (deterministic manifest scan) + the ZIP table is lazy:
    # present in its own chunk, absent from the Leads page chunk.
    # NOTE: the focus manager's function name (installDialogFocusManager)
    # is minified away in the shipped bundle; its focusable-elements
    # selector string survives verbatim and is the stable marker.
    want = _scan_bundles(http, ORIGIN,
                         ['[contenteditable]:not([contenteditable="false"])'.encode(), b"messages.filesReady"],
                         ["MessagesPage", "App"])
    table = "00501|Holtsville|NY".encode()
    leads_clean = None
    table_lazy = False
    try:
        seen = set()
        frontier = []
        for path in ("/", "/find-a-realtor", "/login", "/admin"):
            s, _, raw, _ = http("GET", ORIGIN + path, follow=True)
            frontier += re.findall(r'_astro/[A-Za-z0-9_.-]+\.(?:js|css)', raw.decode("utf-8", "replace"))
        i = 0
        while i < len(frontier) and len(seen) < 400:
            ch = frontier[i]; i += 1
            if ch in seen: continue
            seen.add(ch)
            s, _, raw, _ = http("GET", ORIGIN + "/" + ch, follow=True)
            base = ch.split("/")[-1]
            if base.startswith("LeadsPage.") and base.endswith(".js"):
                leads_clean = table not in raw
            if base.startswith("usZipsData.") and table in raw:
                table_lazy = True
            if leads_clean is not None and table_lazy:
                break
            if ch.endswith(".js"):
                text = raw.decode("utf-8", "replace")
                for adm in re.findall(r'(?:LeadsPage|usZipsData)\.[A-Za-z0-9_-]+\.(?:js|css)', text):
                    frontier.insert(i, "_astro/" + adm)
                for nxt in re.findall(r'_astro/[A-Za-z0-9_.-]+\.(?:js|css)', text):
                    if nxt not in seen: frontier.append(nxt)
                for nxt in re.findall(r'\./([A-Za-z][A-Za-z0-9_-]*\.[A-Za-z0-9_-]{6,}\.(?:js|css))', text):
                    nxt = "_astro/" + nxt
                    if nxt not in seen: frontier.append(nxt)
    except Exception as e:
        check("batch-4 guard: bundle markers + lazy ZIP table", False, str(e)[:200])
    else:
        check("batch-4 guard: bundle markers present (dialog focus selector, messages.filesReady)",
              all(want.values()), str({k.decode(): v for k, v in want.items()}))
        check("batch-4 guard: ZIP table is lazy (own chunk, not in the Leads chunk)",
              table_lazy and leads_clean is True,
              "own chunk=%s, leads clean=%s" % (table_lazy, leads_clean))

    # ── #98 (+ #88 headline drop): saved lists carry `listed`, computed
    # with the same gate as the public profile. The fixture Pro and
    # Realtor are both 'hidden', so they must come back listed=false and
    # trimmed (no bio/logo/rating for the Pro; no brokerage/photo/areas
    # for the Realtor). A guard-made listed Pro and the fixture Realtor
    # flipped live prove the other direction — and that the retired
    # headline is gone from /saved-realtors. Everything is removed
    # again in the finally block.
    gid98 = "smoke98pro-" + fx.run
    try:
        home_sess = _mint(db, fx, fx.home, "item98-home")
        db.sql("INSERT INTO saved_pros (homeowner_id, pro_id) VALUES ('%s','%s')" % (fx.home, fx.pro))
        db.sql("INSERT INTO saved_realtors (homeowner_id, realtor_id) VALUES ('%s','%s')" % (fx.home, fx.realtor))
        s, _, b, _ = api("GET", "/saved-pros", sess=home_sess)
        rows = {p["id"]: p for p in b.get("pros", [])} if s == 200 else {}
        row = rows.get(fx.pro, {})
        check("#98 guard: hidden saved Pro is listed=false, trimmed",
              s == 200 and row.get("listed") is False and "bio" not in row and "logo_key" not in row
              and "avg_rating" not in row and bool(row.get("business_name")), str(row)[:160])
        s, _, b, _ = api("GET", "/saved-realtors", sess=home_sess)
        rows = {r["id"]: r for r in b.get("realtors", [])} if s == 200 else {}
        row = rows.get(fx.realtor, {})
        check("#98 guard: hidden saved Realtor is listed=false, trimmed",
              s == 200 and row.get("listed") is False and "brokerage" not in row and "photo_key" not in row
              and "areas_served" not in row and "headline" not in row and bool(row.get("name")), str(row)[:160])
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES ('%s','pro','%s','x','y','Harbor Roofing','active','2026-01-01T00:00:00.000Z')"
               % (gid98, "smoke98-" + fx.run + "@guard.checks.dev"))
        db.sql("INSERT INTO pro_profiles (user_id, business_name, categories, service_area_zip, bio, logo_key, visibility) "
               "VALUES ('%s','Harbor Roofing','[\"Roofing\"]','02908','Real bio','lg98.png','live')" % gid98)
        db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
               "VALUES ('smoke98sub-%s','%s','pro_monthly','sub_guard_98_%s','active','2099-01-01T00:00:00.000Z','stripe')"
               % (fx.run, gid98, fx.run))
        db.sql("INSERT INTO saved_pros (homeowner_id, pro_id) VALUES ('%s','%s')" % (fx.home, gid98))
        s, _, b, _ = api("GET", "/saved-pros", sess=home_sess)
        rows = {p["id"]: p for p in b.get("pros", [])} if s == 200 else {}
        row = rows.get(gid98, {})
        check("#98 guard: listed saved Pro is listed=true with full card",
              s == 200 and row.get("listed") is True and row.get("bio") == "Real bio"
              and row.get("logo_key") == "lg98.png", str(row)[:160])
        db.sql("UPDATE realtor_profiles SET visibility='live' WHERE user_id='%s'" % fx.realtor)
        s, _, b, _ = api("GET", "/saved-realtors", sess=home_sess)
        rows = {r["id"]: r for r in b.get("realtors", [])} if s == 200 else {}
        row = rows.get(fx.realtor, {})
        check("#98 guard: live saved Realtor is listed=true, headline gone (#88)",
              s == 200 and row.get("listed") is True and row.get("brokerage") == "Smoke Brokerage"
              and "headline" not in row, str(row)[:160])
    except Exception as e:
        check("#98 guard: saved-list listed flag", False, str(e)[:200])
    finally:
        try:
            db.sql("UPDATE realtor_profiles SET visibility='hidden' WHERE user_id='%s'" % fx.realtor)
            db.sql("DELETE FROM saved_pros WHERE homeowner_id='%s'" % fx.home)
            db.sql("DELETE FROM saved_realtors WHERE homeowner_id='%s'" % fx.home)
            db.sql("DELETE FROM subscriptions WHERE user_id='%s'" % gid98)
            db.sql("DELETE FROM pro_profiles WHERE user_id='%s'" % gid98)
            db.sql("DELETE FROM users WHERE id='%s'" % gid98)
        except Exception:
            pass

    # ── #101: the realtor profile save response carries the visible
    # signal for a failed service-area lookup: areas_geo_missing must
    # be present (a list) on every save, naming any served area that
    # has no geocoded point yet. The hourly backfill's healing is
    # covered by worker tests; here we pin the signal + that the
    # fixture realtor's own area resolves (missing list empty when
    # the lookup works).
    try:
        rt_sess = _mint(db, fx, fx.realtor, "item101-realtor")
        s, _, b, _ = api("PATCH", "/me/realtor-profile", sess=rt_sess,
                         body={"areas_served": ["Providence, RI"]})
        prof101 = b.get("profile", {}) if s == 200 else {}
        check("#101 guard: save response carries areas_geo_missing signal",
              s == 200 and isinstance(prof101.get("areas_geo_missing"), list),
              "got %d keys=%s" % (s, sorted(prof101.keys())[:8]))
        check("#101 guard: resolvable area is not reported missing",
              s == 200 and prof101.get("areas_geo_missing") == [],
              "missing=%s" % (prof101.get("areas_geo_missing"),))
    except Exception as e:
        check("#101 guard: areas_geo_missing signal", False, str(e)[:200])

    # ── #258: the Junk It detect route — whose unit tests the old
    # hand-listed runner silently skipped for its whole life — stays
    # mounted and validated: anonymous -> 401, a signed-in call with
    # no photo_key -> 400. (The durable in-repo half of #258 is the
    # glob-based runner + worker/testRunnerCoverage.test.ts.)
    s, _, b, _ = api("POST", "/junk-it/detect", body={})
    check("#258 guard: junk-it detect rejects anonymous calls",
          s == 401, "got %d" % s)
    sess258 = _mint(db, fx, fx.home, "item258-home")
    s, _, b, _ = api("POST", "/junk-it/detect", sess=sess258, body={})
    check("#258 guard: junk-it detect requires photo_key",
          s == 400 and "photo_key" in str(b.get("error", "")),
          "got %d %s" % (s, str(b)[:120]))

    # ── #100: the Pro "Profile verified" badge is computed live.
    # A guard-made listed Pro with an approved grant and all basics
    # shows verified_status 'approved'; blanking the phone (one of
    # the basics that earned it) must drop the badge to 'none' on the
    # very next read, with the stored grant untouched.
    gid100 = "smoke100pro-" + fx.run
    try:
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, phone, status, email_verified_at) "
               "VALUES ('%s','pro','%s','x','y','Badge Guard Pro','401-555-0199','active','2026-01-01T00:00:00.000Z')"
               % (gid100, "smoke100-" + fx.run + "@guard.checks.dev"))
        db.sql("INSERT INTO pro_profiles (user_id, business_name, categories, service_area_zip, visibility, verified_status, verified_tier) "
               "VALUES ('%s','Badge Guard Co','[\"Roofing\"]','02908','live','approved',1)" % gid100)
        db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
               "VALUES ('smoke100sub-%s','%s','pro_monthly','sub_stub_100_%s','active','2099-01-01T00:00:00.000Z','stripe')"
               % (fx.run, gid100, fx.run))
        s, _, b, _ = api("GET", "/pros/" + gid100)
        check("#100 guard: approved Pro with basics shows the badge",
              s == 200 and b.get("pro", {}).get("verified_status") == "approved",
              "got %d %s" % (s, str(b.get("pro", {}).get("verified_status"))))
        db.sql("UPDATE users SET phone = NULL WHERE id = '%s'" % gid100)
        s, _, b, _ = api("GET", "/pros/" + gid100)
        check("#100 guard: phone removed -> badge drops live",
              s == 200 and b.get("pro", {}).get("verified_status") == "none",
              "got %d %s" % (s, str(b.get("pro", {}).get("verified_status"))))
    except Exception as e:
        check("#100 guard: pro badge computed live", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM subscriptions WHERE user_id = '%s'" % gid100)
            db.sql("DELETE FROM pro_profiles WHERE user_id = '%s'" % gid100)
            db.sql("DELETE FROM profile_view_days WHERE profile_user_id = '%s'" % gid100)
            db.sql("DELETE FROM users WHERE id = '%s'" % gid100)
        except Exception:
            pass

    # ── Guard: audit #1 (Apple WEB role chooser, shipped Dec 18 2026) ──
    # A multi-account Apple web sign-in issues the shared role ticket
    # (provider='apple'); POST /auth/apple/choose-role spends it once and
    # signs in as the picked account. Apple OAuth itself cannot be run
    # synthetically, so this guard inserts the exact ticket row the
    # Apple callback would issue for two synthetic same-email accounts
    # and spends it over HTTP. Own rows are deleted in the finally.
    g_home1 = "smoke1home-" + fx.run
    g_pro1 = "smoke1pro-" + fx.run
    g_email1 = "smoke1-" + fx.run + "@example.invalid"
    g_sub1 = "smoke1-sub-" + fx.run
    try:
        raw_ticket = secrets.token_hex(32)
        exp1 = (datetime.now(timezone.utc) + timedelta(minutes=10)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        for uid1, role1 in ((g_home1, "homeowner"), (g_pro1, "pro")):
            db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
                   "VALUES ('%s','%s','%s','x','y','Smoke One','active','2026-01-01T00:00:00.000Z')"
                   % (uid1, role1, g_email1))
        accounts1 = json.dumps({"homeowner": g_home1, "pro": g_pro1})
        db.sql("INSERT INTO oauth_role_tickets (id, token_hash, provider, google_sub, apple_sub, email_hash, accounts_json, next_path, expires_at) "
               "VALUES ('smoke1t-%s','%s','apple',NULL,'%s','%s','%s',NULL,'%s')"
               % (fx.run, hashlib.sha256(raw_ticket.encode()).hexdigest(), g_sub1,
                  hashlib.sha256(g_email1.encode()).hexdigest(),
                  accounts1.replace("'", "''"), exp1))
        s, _, b, _ = api("POST", "/auth/apple/choose-role",
                         body={"role": "pro", "ticket": raw_ticket})
        check("#1 guard: Apple role pick signs in as the picked account",
              s == 200 and (b or {}).get("user", {}).get("id") == g_pro1
              and (b or {}).get("user", {}).get("role") == "pro",
              "got %d %s" % (s, str(b)[:160]))
        rows = db.sql("SELECT apple_sub FROM users WHERE id='%s'" % g_pro1)
        check("#1 guard: the pick links the verified Apple sub",
              bool(rows) and rows[0].get("apple_sub") == g_sub1, str(rows)[:120])
        s, _, b, _ = api("POST", "/auth/apple/choose-role",
                         body={"role": "pro", "ticket": raw_ticket})
        check("#1 guard: an Apple role ticket spends only once",
              s == 401, "got %d" % s)
        s, _, b, _ = api("POST", "/auth/apple/choose-role", body={"role": "pro"})
        check("#1 guard: Apple choose-role without a ticket fails closed",
              s == 401, "got %d" % s)
        s, _, b, _ = api("POST", "/auth/google/choose-role",
                         body={"role": "pro", "ticket": raw_ticket})
        check("#1 guard: the spent Apple ticket never works at the Google endpoint",
              s == 401, "got %d" % s)
        found1 = _scan_bundles(http, ORIGIN, [b"/auth/apple/choose-role"], ["LoginPage"])
        check("#1 guard: live Login bundle carries the Apple chooser",
              found1.get(b"/auth/apple/choose-role") is True,
              "priority chunks: %s" % (_scan_bundles.last_prio,))
    except Exception as e:
        check("#1 guard: Apple web role chooser", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM sessions WHERE user_id IN ('%s','%s')" % (g_home1, g_pro1))
            db.sql("DELETE FROM oauth_role_tickets WHERE id='smoke1t-%s'" % fx.run)
            db.sql("DELETE FROM users WHERE id IN ('%s','%s')" % (g_home1, g_pro1))
        except Exception:
            pass

    # ── #195 + #196: stored photos are reference-counted (Dec 18 2026) ──
    # A photo used in two places survives deleting one use (#196: a
    # portfolio photo that is also a listing cover; a photo on two
    # listings), and deleting a listing releases its own photos (#195).
    # Synthetic media rows only, under a run-specific prefix that names
    # no real file: the live delete routes run, and the media rows show
    # which keys were released (an R2 delete of a key that holds no
    # object is a no-op). Every row is removed again in the finally.
    p195 = "smoke195-" + fx.run + "/"
    k_port, k_cover, k_only, k_shared = (p195 + n for n in ("port.jpg", "cover.jpg", "only.jpg", "shared.jpg"))
    l1, l2, rp195 = "smoke195l1-" + fx.run, "smoke195l2-" + fx.run, "smoke195rp-" + fx.run

    def _media195(key):
        return bool(db.sql("SELECT key FROM media WHERE key='%s'" % key))
    try:
        sess195 = _mint(db, fx, fx.realtor, "item195-realtor")
        for i, k in enumerate((k_port, k_cover, k_only, k_shared)):
            db.sql("INSERT INTO media (id, key, owner_id, mime, size, purpose) VALUES ('smoke195m%d-%s','%s','%s','image/jpeg',1,'portfolio')"
                   % (i, fx.run, k, fx.realtor))
        db.sql("INSERT INTO realtor_photos (id, realtor_id, key) VALUES ('%s','%s','%s')" % (rp195, fx.realtor, k_port))
        db.sql("INSERT INTO realtor_listings (id, realtor_id, title, status, cover_key) VALUES "
               "('%s','%s','Smoke A','hidden','%s'), ('%s','%s','Smoke B','hidden','%s')"
               % (l1, fx.realtor, k_cover, l2, fx.realtor, k_port))
        db.sql("INSERT INTO realtor_listing_photos (id, listing_id, key, sort) VALUES "
               "('smoke195a1-%s','%s','%s',0), ('smoke195a2-%s','%s','%s',1), ('smoke195a3-%s','%s','%s',2), "
               "('smoke195b1-%s','%s','%s',0)"
               % (fx.run, l1, k_cover, fx.run, l1, k_only, fx.run, l1, k_shared, fx.run, l2, k_shared))
        s, _, b, _ = api("DELETE", "/me/realtor-profile/photos/" + rp195, sess=sess195)
        check("#196 guard: deleting a portfolio photo that is also a listing cover keeps it",
              s == 200 and _media195(k_port), "got %d %s" % (s, str(b)[:120]))
        s, _, b, _ = api("DELETE", "/me/realtor-listings/" + l1, sess=sess195)
        check("#195 guard: deleting a listing releases its own photos",
              s == 200 and not _media195(k_cover) and not _media195(k_only),
              "got %d cover=%s only=%s" % (s, _media195(k_cover), _media195(k_only)))
        check("#196 guard: a photo still on another listing survives the listing delete",
              s == 200 and _media195(k_shared), "shared=%s" % _media195(k_shared))
    except Exception as e:
        check("#195/#196 guard: photo reference counting", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM realtor_listing_photos WHERE listing_id IN ('%s','%s')" % (l1, l2))
            db.sql("DELETE FROM realtor_listings WHERE id IN ('%s','%s')" % (l1, l2))
            db.sql("DELETE FROM realtor_photos WHERE id='%s'" % rp195)
            db.sql("DELETE FROM media WHERE key LIKE '%s%%'" % p195)
        except Exception:
            pass

    # ── #256: hourly jobs claim before they send (Dec 18 2026) ─────────
    # Read-only, against live notifications: no reminder covered by #256
    # may reach the same person twice within 10 minutes (the signature of
    # two overlapping cron runs — legitimate repeats such as a re-armed
    # deadline reminder are hours or days apart). Only notifications
    # created after SINCE_256 count, so duplicates sent by the old code
    # before the fix shipped never fail this guard.
    # SINCE_256: set to the #256 production deploy time when deploying.
    SINCE_256 = "2026-12-18T22:45:00.000Z"
    keys256 = {
        "deadline_reminder": "json_extract(payload,'$.transaction_id') || '|' || json_extract(payload,'$.label') || '|' || json_extract(payload,'$.reminder_label')",
        "no_quotes_reminder": "json_extract(payload,'$.project_id')",
        "job_reminder": "json_extract(payload,'$.booking_id') || '|' || json_extract(payload,'$.reason')",
        "review_received": "json_extract(payload,'$.booking_id')",
        "junk_it_expired": "json_extract(payload,'$.junk_it_id')",
    }
    try:
        dups256 = {}
        for ntype, kexpr in keys256.items():
            rows = db.sql(
                "SELECT COUNT(*) AS n FROM notifications a JOIN notifications b "
                "ON b.user_id = a.user_id AND b.type = a.type AND b.id > a.id "
                "AND (%s) = (%s) "
                "AND abs(julianday(b.created_at) - julianday(a.created_at)) < (10.0 / 1440) "
                "WHERE a.type = '%s' AND a.created_at >= '%s' AND b.created_at >= '%s'"
                % (kexpr.replace("payload", "a.payload"), kexpr.replace("payload", "b.payload"),
                   ntype, SINCE_256, SINCE_256))
            dups256[ntype] = int((rows or [{}])[0].get("n") or 0)
        check("#256 guard: no hourly reminder sent twice within 10 minutes (since the fix)",
              sum(dups256.values()) == 0, str(dups256))
    except Exception as e:
        check("#256 guard: hourly reminder duplicates", False, str(e)[:200])

    # ── #102: test accounts are detected by email domain, not by
    # words in the business name. A guard-made listed Pro named
    # "Verify Home Services" on a normal email must open; a Pro on a
    # test-domain email must not, whatever it is called.
    gid102a = "smoke102pro-" + fx.run
    gid102b = "smoke102test-" + fx.run
    try:
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, phone, status, email_verified_at) "
               "VALUES ('%s','pro','%s','x','y','Verify Owner','401-555-0111','active','2026-01-01T00:00:00.000Z')"
               % (gid102a, "smoke102-" + fx.run + "@guard.checks.dev"))
        db.sql("INSERT INTO pro_profiles (user_id, business_name, categories, service_area_zip, visibility) "
               "VALUES ('%s','Verify Home Services','[\"Roofing\"]','02908','live')" % gid102a)
        db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
               "VALUES ('smoke102sub-%s','%s','pro_monthly','sub_stub_102_%s','active','2099-01-01T00:00:00.000Z','stripe')"
               % (fx.run, gid102a, fx.run))
        s, _, b, _ = api("GET", "/pros/" + gid102a)
        check("#102 guard: real business named Verify Home Services stays listed",
              s == 200, "got %d" % s)
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, phone, status, email_verified_at) "
               "VALUES ('%s','pro','%s','x','y','Regular Owner','401-555-0112','active','2026-01-01T00:00:00.000Z')"
               % (gid102b, "smoke102t-" + fx.run + "@example.invalid"))
        db.sql("INSERT INTO pro_profiles (user_id, business_name, categories, service_area_zip, visibility) "
               "VALUES ('%s','Regular Plumbing Co','[\"Plumbing\"]','02908','live')" % gid102b)
        db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
               "VALUES ('smoke102tsub-%s','%s','pro_monthly','sub_stub_102t_%s','active','2099-01-01T00:00:00.000Z','stripe')"
               % (fx.run, gid102b, fx.run))
        s, _, b, _ = api("GET", "/pros/" + gid102b)
        check("#102 guard: test-domain account stays hidden despite a normal name",
              s == 404, "got %d" % s)
    except Exception as e:
        check("#102 guard: test-account detection by email", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM subscriptions WHERE user_id IN ('%s','%s')" % (gid102a, gid102b))
            db.sql("DELETE FROM pro_profiles WHERE user_id IN ('%s','%s')" % (gid102a, gid102b))
            db.sql("DELETE FROM profile_view_days WHERE profile_user_id IN ('%s','%s')" % (gid102a, gid102b))
            db.sql("DELETE FROM users WHERE id IN ('%s','%s')" % (gid102a, gid102b))
        except Exception:
            pass

    # ── #181: the calendar reminder job honors the Settings master
    # "Email notifications" toggle, read from the same prefs matrix
    # these endpoints save. Pin the round-trip on the fixture
    # realtor: the toggle saves and reads back off, and the original
    # matrix is restored after. (Send/no-send behavior is
    # worker-tested in calendarEmailReminders.test.ts — the job
    # itself is cron-only, with no HTTP trigger.)
    sess181 = None
    orig181 = None
    had181 = "__unset__"
    try:
        rows181 = db.sql("SELECT matrix FROM notification_preferences WHERE user_id = '%s'" % fx.realtor)
        had181 = rows181[0].get("matrix") if rows181 else None
        sess181 = _mint(db, fx, fx.realtor, "item181-realtor")
        s, _, b, _ = api("GET", "/notification-preferences", sess=sess181)
        orig181 = (b or {}).get("preferences") or {}
        mod181 = json.loads(json.dumps(orig181))
        mod181.setdefault("_settings", {}).setdefault("toggles", {})["t_email_notifications"] = False
        s2, _, b2, _ = api("PUT", "/notification-preferences", sess=sess181, body={"preferences": mod181})
        s3, _, b3, _ = api("GET", "/notification-preferences", sess=sess181)
        got181 = (((b3 or {}).get("preferences") or {}).get("_settings") or {}).get("toggles") or {}
        check("#181 guard: master email toggle saves and reads back off",
              s == 200 and s2 == 200 and s3 == 200 and got181.get("t_email_notifications") is False,
              "got %d/%d/%d toggle=%s" % (s, s2, s3, got181.get("t_email_notifications")))
    except Exception as e:
        check("#181 guard: master email toggle round-trip", False, str(e)[:200])
    finally:
        # Restore the row exactly in D1: a PUT restore would leave a
        # row behind when none existed before, and that row FK-blocks
        # the harness's own fixture-user cleanup.
        try:
            if had181 is None:
                db.sql("DELETE FROM notification_preferences WHERE user_id = '%s'" % fx.realtor)
            elif had181 != "__unset__":
                db.sql("UPDATE notification_preferences SET matrix = '%s' WHERE user_id = '%s'"
                       % (str(had181).replace("'", "''"), fx.realtor))
        except Exception:
            pass

    # ── #205: checklist/deadline updates pin the deal in the
    # address. Two guard deals for the fixture realtor: an item on
    # deal B must refuse edits through deal A's URL (404) and accept
    # them through deal B's own URL (200). Rows are inserted and
    # removed directly in D1.
    txa205 = "smoke205txa-" + fx.run
    txb205 = "smoke205txb-" + fx.run
    item205 = "smoke205item-" + fx.run
    dl205 = "smoke205dl-" + fx.run
    try:
        for tx205, addr205 in ((txa205, "1 Guard Way"), (txb205, "2 Guard Way")):
            db.sql("INSERT INTO transactions (id, realtor_id, property_address, side, status) "
                   "VALUES ('%s','%s','%s','buyer','active')" % (tx205, fx.realtor, addr205))
        db.sql("INSERT INTO checklist_items (id, transaction_id, label) VALUES ('%s','%s','Guard item')"
               % (item205, txb205))
        db.sql("INSERT INTO deadlines (id, transaction_id, kind, label, due_at) "
               "VALUES ('%s','%s','closing','Guard deadline','2099-01-01T00:00:00.000Z')" % (dl205, txb205))
        sess205 = _mint(db, fx, fx.realtor, "item205-realtor")
        s1, _, _, _ = api("PATCH", "/transactions/" + txa205 + "/checklist/" + item205,
                          sess=sess205, body={"label": "Cross-deal edit"})
        check("#205 guard: checklist item refuses a cross-deal edit",
              s1 == 404, "got %d" % s1)
        s2, _, _, _ = api("PATCH", "/transactions/" + txb205 + "/checklist/" + item205,
                          sess=sess205, body={"label": "Own-deal edit"})
        check("#205 guard: checklist item accepts its own deal's edit",
              s2 == 200, "got %d" % s2)
        s3, _, _, _ = api("DELETE", "/transactions/" + txa205 + "/deadlines/" + dl205, sess=sess205)
        check("#205 guard: deadline refuses a cross-deal delete",
              s3 == 404, "got %d" % s3)
        s4, _, _, _ = api("DELETE", "/transactions/" + txb205 + "/deadlines/" + dl205, sess=sess205)
        check("#205 guard: deadline accepts its own deal's delete",
              s4 == 200, "got %d" % s4)
    except Exception as e:
        check("#205 guard: cross-deal pins", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM checklist_items WHERE id = '%s'" % item205)
            db.sql("DELETE FROM deadlines WHERE id = '%s'" % dl205)
            db.sql("DELETE FROM transactions WHERE id IN ('%s','%s')" % (txa205, txb205))
        except Exception:
            pass

    # ── #182: preference saves are patches — a partial PUT merges
    # into the stored matrix instead of replacing it, so an old
    # screen cannot erase choices saved on another screen. Two
    # partial PUTs on the fixture realtor must accumulate. The
    # original row is restored directly in D1 afterwards (a merge
    # save cannot remove keys by omission — that is the point).
    sess182 = None
    had182 = "__unset__"
    try:
        sess182 = _mint(db, fx, fx.realtor, "item182-realtor")
        rows182 = db.sql("SELECT matrix FROM notification_preferences WHERE user_id = '%s'" % fx.realtor)
        had182 = rows182[0].get("matrix") if rows182 else None
        s1, _, _, _ = api("PUT", "/notification-preferences", sess=sess182, body={"preferences": {"deadlines": {"email": False}}})
        s2, _, _, _ = api("PUT", "/notification-preferences", sess=sess182, body={"preferences": {"requests": {"email": False}}})
        s3, _, b3, _ = api("GET", "/notification-preferences", sess=sess182)
        prefs182 = (b3 or {}).get("preferences") or {}
        check("#182 guard: partial preference saves merge, not replace",
              s1 == 200 and s2 == 200 and s3 == 200
              and (prefs182.get("deadlines") or {}).get("email") is False
              and (prefs182.get("requests") or {}).get("email") is False,
              "got %d/%d/%d deadlines=%s requests=%s" % (
                  s1, s2, s3, (prefs182.get("deadlines") or {}).get("email"),
                  (prefs182.get("requests") or {}).get("email")))
    except Exception as e:
        check("#182 guard: partial preference saves merge", False, str(e)[:200])
    finally:
        try:
            if had182 is None:
                db.sql("DELETE FROM notification_preferences WHERE user_id = '%s'" % fx.realtor)
            elif had182 != "__unset__":
                db.sql("UPDATE notification_preferences SET matrix = '%s' WHERE user_id = '%s'"
                       % (str(had182).replace("'", "''"), fx.realtor))
        except Exception:
            pass

    # ── #203: Realtor form writes validate on the backend. Junk
    # (negative beds, made-up status/kind, bad dates, bad deal side)
    # is a clean 400 — never stored, never a 500 — and the same
    # writes with good values succeed. Guard rows are removed in
    # the finally, children first.
    sess203 = None
    lid203 = None
    tx203 = None
    try:
        sess203 = _mint(db, fx, fx.realtor, "item203-realtor")
        s1, _, b1, _ = api("POST", "/me/realtor-listings", sess=sess203,
                           body={"title": "Guard Listing", "beds": -2})
        check("#203 guard: negative beds is a clean 400", s1 == 400, "got %d" % s1)
        s2, _, b2, _ = api("POST", "/me/realtor-listings", sess=sess203,
                           body={"title": "Guard Listing", "status": "bogus"})
        check("#203 guard: made-up listing status is a 400, not a 500", s2 == 400, "got %d" % s2)
        s3, _, b3, _ = api("POST", "/me/realtor-listings", sess=sess203,
                           body={"title": "Guard Listing", "beds": 3, "baths": 2, "sqft": 1500})
        lid203 = (b3 or {}).get("listing", {}).get("id")
        check("#203 guard: a good listing is created", s3 == 201 and bool(lid203), "got %d" % s3)
        s4, _, b4, _ = api("PATCH", "/me/realtor-listings/" + str(lid203), sess=sess203,
                           body={"title": "   "})
        check("#203 guard: a listing title cannot be blanked", s4 == 400, "got %d" % s4)
        s5, _, b5, _ = api("POST", "/transactions", sess=sess203, body={"side": "bogus"})
        check("#203 guard: a bad deal side is a 400, not a 500", s5 == 400, "got %d" % s5)
        s6, _, b6, _ = api("POST", "/transactions", sess=sess203,
                           body={"side": "buyer", "property_address": "9 Guard Way"})
        tx203 = (b6 or {}).get("id")
        check("#203 guard: a good deal is created", s6 == 201 and bool(tx203), "got %d" % s6)
        s7, _, b7, _ = api("POST", "/transactions/" + str(tx203) + "/deadlines", sess=sess203,
                           body={"kind": "bogus", "due_at": "2099-01-01"})
        check("#203 guard: a made-up deadline kind is a 400", s7 == 400, "got %d" % s7)
        s8, _, b8, _ = api("POST", "/transactions/" + str(tx203) + "/deadlines", sess=sess203,
                           body={"kind": "closing", "due_at": "not-a-date"})
        check("#203 guard: an unparseable deadline date is a 400", s8 == 400, "got %d" % s8)
        s9, _, b9, _ = api("POST", "/transactions/" + str(tx203) + "/deadlines", sess=sess203,
                           body={"kind": "closing", "due_at": "2099-01-01"})
        check("#203 guard: a good deadline is created", s9 == 201, "got %d" % s9)
    except Exception as e:
        check("#203 guard: realtor form validation", False, str(e)[:200])
    finally:
        try:
            if tx203:
                db.sql("DELETE FROM deadlines WHERE transaction_id = '%s'" % tx203)
                db.sql("DELETE FROM checklist_items WHERE transaction_id = '%s'" % tx203)
                db.sql("DELETE FROM transactions WHERE id = '%s'" % tx203)
            if lid203:
                db.sql("DELETE FROM realtor_listing_photos WHERE listing_id = '%s'" % lid203)
                db.sql("DELETE FROM realtor_listings WHERE id = '%s'" % lid203)
        except Exception:
            pass

    # ── #172: the language plumbing. A person's language rides in
    # their notification preferences; saving it persists, and a
    # later partial save (the #182 merge) does not wipe it. The
    # original prefs row is restored exactly in the finally.
    sess172 = None
    orig172 = "no-row"
    try:
        sess172 = _mint(db, fx, fx.realtor, "item172-realtor")
        row172 = db.sql("SELECT matrix FROM notification_preferences WHERE user_id = '%s'" % fx.realtor)
        orig172 = row172[0]["matrix"] if row172 else "no-row"
        s1, _, b1, _ = api("PUT", "/notification-preferences", sess=sess172, body={"language": "es"})
        g1 = db.sql("SELECT matrix FROM notification_preferences WHERE user_id = '%s'" % fx.realtor)
        m1 = json.loads(g1[0]["matrix"]) if g1 else {}
        check("#172 guard: a saved language persists in the preferences",
              s1 == 200 and m1.get("language") == "es", "status=%d lang=%r" % (s1, m1.get("language")))
        s2, _, b2, _ = api("PUT", "/notification-preferences", sess=sess172,
                           body={"toggles": {"t_messages": True}})
        g2 = db.sql("SELECT matrix FROM notification_preferences WHERE user_id = '%s'" % fx.realtor)
        m2 = json.loads(g2[0]["matrix"]) if g2 else {}
        check("#172 guard: a partial save does not wipe the language",
              s2 == 200 and m2.get("language") == "es", "status=%d lang=%r" % (s2, m2.get("language")))
    except Exception as e:
        check("#172 guard: language preference plumbing", False, str(e)[:200])
    finally:
        try:
            if orig172 == "no-row":
                db.sql("DELETE FROM notification_preferences WHERE user_id = '%s'" % fx.realtor)
            else:
                db.sql("UPDATE notification_preferences SET matrix = '%s' WHERE user_id = '%s'"
                       % (orig172.replace("'", "''"), fx.realtor))
        except Exception:
            pass

    # ── #159: the conversation list carries the last message's
    # attachment fields, so a media-only last message shows its word
    # (Photo / Video / PDF) in the app list instead of "No messages
    # yet". A media-only message is direct-inserted into the fixture
    # thread, the list is read back as the homeowner, and the row is
    # removed again in the finally.
    msg159 = "smoke-msg-159-" + fx.run
    try:
        sess159 = _mint(db, fx, fx.home, "item159-home")
        now159 = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        db.sql("INSERT INTO messages (id, conversation_id, sender_id, body, attachment_key, attachment_mime, attachment_name, created_at) "
               "VALUES ('%s', '%s', '%s', '', 'chat/smoke-159.jpg', 'image/jpeg', 'smoke-159.jpg', '%s')"
               % (msg159, fx.convo, fx.pro, now159))
        s1, _, b1, _ = api("GET", "/conversations", sess=sess159)
        rows159 = (b1 or {}).get("conversations") or []
        row159 = next((r for r in rows159 if r.get("id") == fx.convo), None)
        got159 = {k: (row159 or {}).get(k) for k in ("last_attachment_key", "last_attachment_mime", "last_attachment_name")}
        check("#159 guard: conversation list carries the last attachment fields",
              s1 == 200 and got159 == {"last_attachment_key": "chat/smoke-159.jpg",
                                       "last_attachment_mime": "image/jpeg",
                                       "last_attachment_name": "smoke-159.jpg"},
              "status=%d got=%r" % (s1, got159))
    except Exception as e:
        check("#159 guard: conversation list attachment fields", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM messages WHERE id = '%s'" % msg159)
        except Exception:
            pass

    # ── #5: the association file claims the email-linked pages the
    # app already routes, so those links open the app instead of the
    # website. /pricing and /signup/complete stay website-only.
    try:
        st5, _, raw5, _ = http("GET", ORIGIN + "/.well-known/apple-app-site-association", follow=True)
        doc5 = json.loads(raw5.decode("utf-8", "replace"))
        details5 = ((doc5.get("applinks") or {}).get("details") or [])
        paths5 = details5[0].get("paths") if details5 else []
        want5 = ["/realtor-clients", "/realtor-transactions", "/property-owner-dashboard",
                 "/dashboard", "/realtor-dashboard", "/notification-preferences"]
        check("#5 guard: association file claims the email-linked app pages",
              st5 == 200 and all(p in paths5 for p in want5),
              "status=%d missing=%r" % (st5, [p for p in want5 if p not in paths5]))
        check("#5 guard: pricing and signup-complete stay website-only",
              "/pricing" not in paths5 and "/signup/complete" not in paths5,
              "claimed=%r" % ([p for p in ("/pricing", "/signup/complete") if p in paths5],))
    except Exception as e:
        check("#5 guard: app association paths", False, str(e)[:200])

    # ── #6: a server push is addressed to its recipient — the push
    # data stamps the recipient's own user_id, and the app ties the
    # tap to the signed-in account with it. Observable end to end: a
    # token is registered for the fixture pro, a chat message is sent
    # to them in the fixture thread, and the push log must gain a row
    # addressed to the pro and tied to that message's notification.
    # Recipient/thread notes: the victim is unusable here (the
    # standing deletion test deactivates its account, so its sessions
    # refuse), and a second home<->pro thread cannot exist (unique
    # pair index), so the fixture thread is used — after marking the
    # pro's unread message notifications on it as read, since the
    # burst throttle would otherwise swallow this push. The finally
    # removes only the rows this guard made; the harness cleanup
    # owns the thread itself.
    tok6 = "ExponentPushToken[smoke-" + fx.run + "]"
    notif6 = None
    try:
        sess6h = _mint(db, fx, fx.home, "item6-home")
        s0, b0 = 0, None
        for attempt6 in range(3):
            sess6p = _mint(db, fx, fx.pro, "item6-pro-%d" % attempt6)
            s0, _, b0, _ = api("POST", "/devices", sess=sess6p, body={"token": tok6, "platform": "ios"})
            if s0 == 200:
                break
            time.sleep(3)
        db.sql("UPDATE notifications SET read_at = strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ','now') "
               "WHERE user_id = '%s' AND type = 'message_received' AND read_at IS NULL "
               "AND json_extract(payload, '$.conversation_id') = '%s'" % (fx.pro, fx.convo))
        s2, _, b2, _ = api("POST", "/conversations/%s/messages" % fx.convo, sess=sess6h,
                           body={"body": "smoke ping for the push stamp check"})
        log6 = []
        for poll6 in range(15):
            log6 = db.sql("SELECT user_id, notification_id FROM push_log WHERE user_id = '%s' AND notification_id IS NOT NULL ORDER BY created_at DESC LIMIT 1" % fx.pro)
            nrow6 = db.sql("SELECT id FROM notifications WHERE user_id = '%s' AND type = 'message_received' "
                           "AND json_extract(payload, '$.conversation_id') = '%s' ORDER BY created_at DESC LIMIT 1" % (fx.pro, fx.convo))
            notif6 = nrow6[0]["id"] if nrow6 else None
            if log6:
                break
            if poll6 == 7 and notif6 is None:
                api("POST", "/conversations/%s/messages" % fx.convo, sess=sess6h,
                    body={"body": "smoke ping retry for the push stamp check"})
            time.sleep(2)
        check("#6 guard: a message push is logged for its recipient",
              s0 == 200 and s2 in (200, 201) and bool(log6)
              and log6[0].get("user_id") == fx.pro
              and notif6 is not None and log6[0].get("notification_id") == notif6,
              "devices=%d body=%r msg=%d log=%r notif=%r" % (s0, b0, s2, log6[:1], notif6))
    except Exception as e:
        check("#6 guard: push addressed to its recipient", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM push_log WHERE user_id = '%s'" % fx.pro)
            db.sql("DELETE FROM push_devices WHERE token = '%s'" % tok6)
            if notif6:
                db.sql("DELETE FROM notifications WHERE id = '%s'" % notif6)
        except Exception:
            pass

    # ── Section E (#93/#94/#202): chunked directory scanning. ──────
    # Plain pages and center (distance) pages are walked anonymously
    # at limit=2: the walk must terminate, never repeat a person, and
    # agree with a one-shot fetch — the exact next_offset bookkeeping
    # the chunked scan promises. Read-only; nothing to clean up.
    def _walk_e(path, key):
        seen = []
        offset = None
        for _ in range(200):
            q = path + ("&" if "?" in path else "?") + "limit=2"
            if offset is not None:
                q += "&offset=%d" % offset
            s, _, b, _ = api("GET", q)
            if s != 200:
                return None, "status=%d" % s
            seen += [r.get("id") for r in ((b or {}).get(key) or [])]
            offset = (b or {}).get("next_offset")
            if offset is None:
                return seen, None
        return None, "walk did not terminate"

    def _oneshot_e(path, key):
        s, _, b, _ = api("GET", path + ("&" if "?" in path else "?") + "limit=100")
        if s != 200:
            return None
        return [r.get("id") for r in ((b or {}).get(key) or [])]

    try:
        walked_p, err_p = _walk_e("/directory/pros", "pros")
        one_p = _oneshot_e("/directory/pros", "pros")
        ok_p = (err_p is None and walked_p is not None and one_p is not None
                and len(walked_p) == len(set(walked_p))
                and (len(one_p) >= 100 or set(walked_p) == set(one_p)))
        check("#93 guard: pro directory pages walk exactly (no repeats, no drops)",
              ok_p, "err=%r walked=%r oneshot=%r" % (err_p, None if walked_p is None else len(walked_p),
                                                    None if one_p is None else len(one_p)))
    except Exception as e:
        check("#93 guard: pro directory paging", False, str(e)[:200])

    try:
        walked_r, err_r = _walk_e("/directory/realtors", "realtors")
        one_r = _oneshot_e("/directory/realtors", "realtors")
        ok_r = (err_r is None and walked_r is not None and one_r is not None
                and len(walked_r) == len(set(walked_r))
                and (len(one_r) >= 100 or set(walked_r) == set(one_r)))
        check("#202 guard: realtor directory pages walk exactly (no repeats, no drops)",
              ok_r, "err=%r walked=%r oneshot=%r" % (err_r, None if walked_r is None else len(walked_r),
                                                     None if one_r is None else len(one_r)))
    except Exception as e:
        check("#202 guard: realtor directory paging", False, str(e)[:200])

    try:
        walked_c, err_c = _walk_e("/directory/pros?lat=41.824&lng=-71.413", "pros")
        one_c = _oneshot_e("/directory/pros?lat=41.824&lng=-71.413", "pros")
        ok_c = (err_c is None and walked_c is not None and one_c is not None
                and len(walked_c) == len(set(walked_c))
                and (len(one_c) >= 100 or set(walked_c) == set(one_c)))
        check("#94 guard: pro center search pages walk exactly (pool past the old cut)",
              ok_c, "err=%r walked=%r oneshot=%r" % (err_c, None if walked_c is None else len(walked_c),
                                                     None if one_c is None else len(one_c)))
    except Exception as e:
        check("#94 guard: pro center search paging", False, str(e)[:200])

    # ── #259: the ID-column indexes exist in the live schema, ───────
    # including the two the audit named (bookings→project, chat→booking).
    try:
        named259 = ("idx_bookings_project_id", "idx_conversations_booking_id",
                    "idx_messages_sender_id", "idx_transactions_client_id",
                    "idx_saved_pros_pro_id")
        rows259 = db.sql("SELECT name FROM sqlite_master WHERE type = 'index' "
                         "AND name IN (%s)" % ",".join("'%s'" % n for n in named259))
        have259 = {r["name"] for r in rows259}
        cnt259 = db.sql("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' "
                        "AND substr(name, 1, 4) = 'idx_'")
        n259 = cnt259[0]["n"] if cnt259 else 0
        check("#259 guard: ID-column indexes are in the live schema",
              have259 == set(named259) and n259 >= 71,
              "named=%r idx_count=%r" % (sorted(have259), n259))
    except Exception as e:
        check("#259 guard: ID-column indexes", False, str(e)[:200])


    # ── #260: request tracing — an inbound x-request-id is echoed on
    # the API response, so one request can be followed end to end.
    try:
        import urllib.request as _ur260
        marker260 = "smoke-260-" + fx.run
        req260 = _ur260.Request(ORIGIN + "/api/health",
                                headers={"x-request-id": marker260,
                                         "User-Agent": "Mozilla/5.0 WorkinProsSmoke",
                                         "X-WorkinPros-Client": "mobile"})
        with _ur260.urlopen(req260, timeout=20) as resp260:
            echoed260 = resp260.headers.get("x-request-id")
            status260 = resp260.status
        check("#260 guard: API echoes the request trace id",
              status260 == 200 and echoed260 == marker260,
              "status=%r echoed=%r" % (status260, echoed260))
    except Exception as e:
        check("#260 guard: API echoes the request trace id", False, str(e)[:200])

    # ── #261: admin-managed key overrides still round-trip after the
    # in-isolate cache landed. APPLE_BUNDLE_ID is set to its canonical
    # value, so the brief override is behavior-neutral; the exact prior
    # app_config row (or its absence) is restored in finally.
    prior261 = None
    try:
        rows261 = db.sql("SELECT value FROM app_config WHERE key = 'apikey:APPLE_BUNDLE_ID'")
        prior261 = rows261[0].get("value") if rows261 else None
        sess261 = _mint(db, fx, fx.admin, "item261-admin")
        s1, _, b1, _ = api("POST", "/admin/api-keys", sess=sess261,
                           body={"name": "APPLE_BUNDLE_ID", "value": "com.workinpros.app"})
        s2, _, b2, _ = api("GET", "/admin/api-keys", sess=sess261)
        key261 = next((k for k in (b2 or {}).get("keys") or []
                       if k.get("name") == "APPLE_BUNDLE_ID"), {})
        check("#261 guard: admin key override round-trips through the cached overlay path",
              s1 == 200 and s2 == 200 and key261.get("source") == "override",
              "post=%d get=%d source=%r body=%r" % (s1, s2, key261.get("source"), b1))
    except Exception as e:
        check("#261 guard: admin key override round-trip", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM app_config WHERE key = 'apikey:APPLE_BUNDLE_ID'")
            if prior261 is not None:
                db.sql("INSERT INTO app_config (key, value) VALUES ('apikey:APPLE_BUNDLE_ID', '%s')"
                       % prior261.replace("'", "''"))
            rows261 = db.sql("SELECT value FROM app_config WHERE key = 'apikey:APPLE_BUNDLE_ID'")
            now261 = rows261[0].get("value") if rows261 else None
            assert now261 == prior261
        except Exception:
            pass

    # ── #262: the public phone-preview page is gone. Whatever the
    # shell fallback answers, the preview page's own title must not be
    # in it.
    try:
        s262, _, raw262, _ = http("GET", ORIGIN + "/app-preview", follow=True)
        body262 = raw262.decode("utf-8", "replace") if raw262 else ""
        check("#262 guard: public preview page no longer served",
              "phone preview</title>" not in body262,
              "status=%r marker=%r" % (s262, "phone preview</title>" in body262))
    except Exception as e:
        check("#262 guard: public preview page no longer served", False, str(e)[:200])

    # ── #62: pre-engagement lead distance is a range band, never the
    # exact number. The guard plants a project ~3.45 mi due north of
    # the fixture pro's center (64.8378,-147.7164) and reads the lead
    # feed as that pro: the card must show the band ceiling (5) and
    # the 'within 5 mi' label — not 3.4 or 3.5.
    proj62 = "smoke62-proj-" + fx.run
    try:
        db.sql("INSERT INTO projects (id, owner_id, title, description, category, lat, lng, photo_keys, status) "
               "VALUES ('%s','%s','Zzq band62','zzq','House cleaning',64.8878,-147.7164,'[]','open')"
               % (proj62, fx.home))
        pro_sess62 = _mint(db, fx, fx.pro, "item62-pro")
        s, _, b, _ = api("GET", "/leads", sess=pro_sess62)
        lead62 = next((l for l in b.get("leads", []) if l.get("id") == proj62), None)
        check("#62 guard: lead distance is a range band before engagement",
              s == 200 and lead62 is not None and lead62.get("distance_mi") == 5
              and lead62.get("distance_band") == "within 5 mi",
              "got %d lead=%s" % (s, str(lead62)[:160]))
    except Exception as e:
        check("#62 guard: lead distance is a range band before engagement", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM projects WHERE id='%s'" % proj62)
        except Exception:
            pass

    # ── #63: account deletion asks for the password first. Two
    # throwaway users (created and cleaned up by this guard) prove the
    # refusals; the password happy path is the standing test_deletion
    # check in smoke.py, and the code happy path is pinned by worker
    # tests (a live code delete would need a real emailed code).
    # DELETE /auth/me is rate-limited to 3/min per IP, so this guard
    # makes exactly 2 calls.
    u63pw = "smoke63-pw-" + fx.run
    u63soc = "smoke63-soc-" + fx.run
    try:
        salt63 = secrets.token_hex(16)
        hash63 = hashlib.pbkdf2_hmac("sha256", b"smoke63-pass", bytes.fromhex(salt63), 100000, dklen=32).hex()
        now63 = datetime.now(timezone.utc).isoformat()
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES ('%s','homeowner','%s','%s','%s','Smoke 63 Pw','active','%s')"
               % (u63pw, "smoke63pw-" + fx.run + "@example.invalid", hash63, salt63, now63))
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at, auth_provider) "
               "VALUES ('%s','homeowner','%s','%s','%s','Smoke 63 Soc','active','%s','google')"
               % (u63soc, "smoke63soc-" + fx.run + "@example.invalid", hash63, salt63, now63))
        sess63pw = _mint(db, fx, u63pw, "item63-pw")
        s, _, b, _ = api("DELETE", "/auth/me", sess=sess63pw, body={"confirm": "DELETE"})
        check("#63 guard: confirm-only deletion refused (password_required)",
              s == 403 and b.get("code") == "password_required",
              "got %d %s" % (s, str(b)[:120]))
        sess63soc = _mint(db, fx, u63soc, "item63-soc")
        s, _, b, _ = api("DELETE", "/auth/me", sess=sess63soc, body={"confirm": "DELETE"})
        check("#63 guard: social-only deletion refused (code_required)",
              s == 403 and b.get("code") == "code_required",
              "got %d %s" % (s, str(b)[:120]))
        rows = db.sql("SELECT COUNT(*) AS n FROM users WHERE id IN ('%s','%s') AND status='active'" % (u63pw, u63soc))
        check("#63 guard: both refused accounts still active (nothing deleted)",
              bool(rows) and int(rows[0].get("n") or 0) == 2,
              "n=%s" % (rows[0].get("n") if rows else None))
    except Exception as e:
        check("#63 guard: deletion gate refusals", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM sessions WHERE user_id IN ('%s','%s')" % (u63pw, u63soc))
            db.sql("DELETE FROM users WHERE id IN ('%s','%s')" % (u63pw, u63soc))
        except Exception:
            pass

    # ── #70: Google web sign-in state is HMAC-sealed. A forged state
    # (valid shape, wrong signature) whose nonce MATCHES the CSRF
    # cookie must still be refused with the verification error — under
    # the old unsigned format it would have passed the cookie check
    # and ridden its tampered role/mode into the callback.
    try:
        import urllib.request as _ur70
        import urllib.error as _ue70
        import base64 as _b64_70

        class _NoRedirect70(_ur70.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None

        payload70 = json.dumps({"n": "smoke70nonce", "r": "realtor", "m": "signup",
                                "t": int(time.time() * 1000)}).encode()
        data70 = _b64_70.urlsafe_b64encode(payload70).decode().rstrip("=")
        forged70 = data70 + "." + ("a" * 64)
        opener70 = _ur70.build_opener(_NoRedirect70)

        def _callback70(state):
            req = _ur70.Request(
                ORIGIN + "/api/auth/google/callback?code=fake&state=" + urllib.parse.quote(state, safe=""),
                headers={"User-Agent": "Mozilla/5.0 WorkinProsSmoke",
                         "Cookie": "pp_oauth_state=smoke70nonce"})
            try:
                with opener70.open(req, timeout=20) as resp:
                    return resp.status, resp.headers.get("Location") or ""
            except _ue70.HTTPError as e:
                return e.code, e.headers.get("Location") or ""

        st70, loc70 = _callback70(forged70)
        check("#70 guard: forged sealed state refused at verification",
              st70 in (301, 302, 303, 307, 308)
              and "Sign-in%20could%20not%20be%20verified" in loc70.replace("+", "%20"),
              "status=%r loc=%r" % (st70, loc70[:160]))
        st70b, loc70b = _callback70("smoke70nonce.realtor.signup")
        check("#70 guard: old unsigned state format refused",
              st70b in (301, 302, 303, 307, 308)
              and "Sign-in%20could%20not%20be%20verified" in loc70b.replace("+", "%20"),
              "status=%r loc=%r" % (st70b, loc70b[:160]))
    except Exception as e:
        check("#70 guard: sealed Google state", False, str(e)[:200])

    # ── #71: the 18+ promise is required explicitly at signup. A
    # register body with accept_terms but age_18:false is refused with
    # the 18+ error, and one with neither field is refused outright;
    # neither creates an account. (/auth/register is rate-limited
    # 5/min per IP — this guard makes exactly 2 calls.)
    em71a = "smoke71-false-" + fx.run + "@example.invalid"
    em71b = "smoke71-none-" + fx.run + "@example.invalid"
    try:
        legal71 = _live_legal_version(http, ORIGIN) or "2026-12-14"
        s71, _, b71, _ = api("POST", "/auth/register", body={
            "role": "homeowner", "full_name": "Smoke 71", "email": em71a,
            "password": "Str0ng!Passw0rd", "phone": "4015551234",
            "legal_version": legal71, "accept_terms": True, "age_18": False})
        check("#71 guard: explicit age_18 false refused at signup",
              s71 == 400 and "18 or older" in str((b71 or {}).get("error") or ""),
              "got %d %s" % (s71, str(b71)[:140]))
        s71, _, b71, _ = api("POST", "/auth/register", body={
            "role": "homeowner", "full_name": "Smoke 71", "email": em71b,
            "password": "Str0ng!Passw0rd", "phone": "4015551234",
            "legal_version": legal71})
        check("#71 guard: missing 18+ promise refused at signup",
              s71 == 400,
              "got %d %s" % (s71, str(b71)[:140]))
        rows71 = db.sql("SELECT COUNT(*) AS n FROM users WHERE email IN ('%s','%s')" % (em71a, em71b))
        check("#71 guard: refused signups created no accounts",
              bool(rows71) and int(rows71[0].get("n") or 0) == 0,
              "n=%s" % (rows71[0].get("n") if rows71 else None))
    except Exception as e:
        check("#71 guard: 18+ promise required", False, str(e)[:200])

    # ── #75: homeowner reviews by ID — the random-ID door is closed.
    # A stranger Pro gets a 404; the homeowner and the Pro who did the
    # work (booking + authored review) get the reviews.
    h75 = "smoke75-hw-" + fx.run
    a75 = "smoke75-pro-" + fx.run
    u75 = "smoke75-stranger-" + fx.run
    try:
        salt75 = secrets.token_hex(16)
        hash75 = hashlib.pbkdf2_hmac("sha256", b"smoke75-pass", bytes.fromhex(salt75), 100000, dklen=32).hex()
        now75 = datetime.now(timezone.utc).isoformat()
        for uid75, role75, nm75 in ((h75, "homeowner", "Smoke 75 Hw"), (a75, "pro", "Smoke 75 Pro"), (u75, "pro", "Smoke 75 Stranger")):
            db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
                   "VALUES ('%s','%s','%s','%s','%s','%s','active','%s')"
                   % (uid75, role75, uid75 + "@example.invalid", hash75, salt75, nm75, now75))
        db.sql("INSERT INTO bookings (id, source_type, source_id, homeowner_id, pro_id, status) "
               "VALUES ('smoke75-bk-%s','quote','smoke75-src','%s','%s','completed')" % (fx.run, h75, a75))
        db.sql("INSERT INTO reviews (id, booking_id, author_id, target_id, direction, rating, comment, is_published, published_at) "
               "VALUES ('smoke75-rv-%s','smoke75-bk-%s','%s','%s','pro_to_hw',5,'Great customer',1,'%s')"
               % (fx.run, fx.run, a75, h75, now75))
        sess75u = _mint(db, fx, u75, "item75-stranger")
        s, _, b, _ = api("GET", "/homeowners/" + h75 + "/reviews", sess=sess75u)
        check("#75 guard: stranger Pro gets 404 on homeowner reviews",
              s == 404, "got %d %s" % (s, str(b)[:120]))
        sess75a = _mint(db, fx, a75, "item75-author")
        s, _, b, _ = api("GET", "/homeowners/" + h75 + "/reviews", sess=sess75a)
        check("#75 guard: involved Pro can read homeowner reviews",
              s == 200 and len((b or {}).get("reviews") or []) == 1,
              "got %d %s" % (s, str(b)[:140]))
        sess75h = _mint(db, fx, h75, "item75-self")
        s, _, b, _ = api("GET", "/homeowners/" + h75 + "/reviews", sess=sess75h)
        check("#75 guard: homeowner can read their own reviews",
              s == 200 and (b or {}).get("review_count") == 1,
              "got %d %s" % (s, str(b)[:140]))
    except Exception as e:
        check("#75 guard: homeowner review door", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM reviews WHERE id='smoke75-rv-%s'" % fx.run)
            db.sql("DELETE FROM bookings WHERE id='smoke75-bk-%s'" % fx.run)
            db.sql("DELETE FROM sessions WHERE user_id IN ('%s','%s','%s')" % (h75, a75, u75))
            db.sql("DELETE FROM users WHERE id IN ('%s','%s','%s')" % (h75, a75, u75))
        except Exception:
            pass

    # ── #81: deletion scrub — the person's chat words come out of
    # the other party's inbox, reviews ABOUT them go, reports they
    # filed go, and a review they left FOR a Pro STAYS (Gabriel's
    # protection rule: a Pro never loses a review over a deletion).
    d81 = "smoke81-del-" + fx.run
    p81 = "smoke81-pro-" + fx.run
    try:
        salt81 = secrets.token_hex(16)
        hash81 = hashlib.pbkdf2_hmac("sha256", b"smoke81-pass", bytes.fromhex(salt81), 100000, dklen=32).hex()
        now81 = datetime.now(timezone.utc).isoformat()
        for uid81, role81, nm81 in ((d81, "homeowner", "Smoke 81 Del"), (p81, "pro", "Smoke 81 Pro")):
            db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
                   "VALUES ('%s','%s','%s','%s','%s','%s','active','%s')"
                   % (uid81, role81, uid81 + "@example.invalid", hash81, salt81, nm81, now81))
        db.sql("INSERT INTO bookings (id, source_type, source_id, homeowner_id, pro_id, status) "
               "VALUES ('smoke81-bk1-%s','quote','smoke81-src','%s','%s','completed'),"
               "('smoke81-bk2-%s','quote','smoke81-src','%s','%s','completed')"
               % (fx.run, d81, p81, fx.run, d81, p81))
        db.sql("INSERT INTO reviews (id, booking_id, author_id, target_id, direction, rating, comment, is_published, published_at) "
               "VALUES ('smoke81-rvfor-%s','smoke81-bk1-%s','%s','%s','hw_to_pro',5,'Wonderful work',1,'%s'),"
               "('smoke81-rvabout-%s','smoke81-bk2-%s','%s','%s','pro_to_hw',4,'Paid on time',1,'%s')"
               % (fx.run, fx.run, d81, p81, now81, fx.run, fx.run, p81, d81, now81))
        db.sql("INSERT INTO conversations (id, participant_a, participant_b) VALUES ('smoke81-cv-%s','%s','%s')"
               % (fx.run, d81, p81))
        db.sql("INSERT INTO messages (id, conversation_id, sender_id, body) "
               "VALUES ('smoke81-ms1-%s','smoke81-cv-%s','%s','my words here'),"
               "('smoke81-ms2-%s','smoke81-cv-%s','%s','pro words stay')"
               % (fx.run, fx.run, d81, fx.run, fx.run, p81))
        db.sql("INSERT INTO reports (id, reporter_id, target_type, target_id, reason) "
               "VALUES ('smoke81-rep-%s','%s','user','%s','spam in chat')" % (fx.run, d81, p81))
        sess81 = _mint(db, fx, d81, "item81")
        s, _, b, _ = api("DELETE", "/auth/me", sess=sess81,
                         body={"confirm": "DELETE", "password": "smoke81-pass"})
        check("#81 guard: deletion call succeeds", s == 200 and (b or {}).get("ok") is True,
              "got %d %s" % (s, str(b)[:140]))
        rows = db.sql("SELECT "
                      "(SELECT COUNT(*) FROM reviews WHERE id='smoke81-rvfor-%s') AS kept_for_pro, "
                      "(SELECT COUNT(*) FROM reviews WHERE id='smoke81-rvabout-%s') AS about_gone, "
                      "(SELECT COUNT(*) FROM messages WHERE id='smoke81-ms1-%s') AS words_gone, "
                      "(SELECT COUNT(*) FROM messages WHERE id='smoke81-ms2-%s') AS pro_words, "
                      "(SELECT COUNT(*) FROM reports WHERE id='smoke81-rep-%s') AS report_gone"
                      % (fx.run, fx.run, fx.run, fx.run, fx.run))
        r81 = rows[0] if rows else {}
        check("#81 guard: Pro keeps the review, words + about-reviews + reports scrubbed",
              int(r81.get("kept_for_pro") or 0) == 1 and int(r81.get("about_gone") or 0) == 0
              and int(r81.get("words_gone") or 0) == 0 and int(r81.get("pro_words") or 0) == 1
              and int(r81.get("report_gone") or 0) == 0,
              str(r81)[:160])
    except Exception as e:
        check("#81 guard: deletion scrub", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM reviews WHERE id IN ('smoke81-rvfor-%s','smoke81-rvabout-%s')" % (fx.run, fx.run))
            db.sql("DELETE FROM messages WHERE conversation_id='smoke81-cv-%s'" % fx.run)
            db.sql("DELETE FROM conversations WHERE id='smoke81-cv-%s'" % fx.run)
            db.sql("DELETE FROM bookings WHERE id IN ('smoke81-bk1-%s','smoke81-bk2-%s')" % (fx.run, fx.run))
            db.sql("DELETE FROM reports WHERE id='smoke81-rep-%s'" % fx.run)
            db.sql("DELETE FROM sessions WHERE user_id IN ('%s','%s')" % (d81, p81))
            db.sql("DELETE FROM profile_view_days WHERE profile_user_id IN ('%s','%s')" % (d81, p81))
            db.sql("DELETE FROM users WHERE id IN ('%s','%s')" % (d81, p81))
        except Exception:
            pass

    # ── #108: the Pro trust band labels the self-typed license
    # number "Self-reported" — the built bundle carries the new
    # prof.selfReported i18n key (the site certifications note
    # already carried the full self-reported wording).
    try:
        _scan_bundles.last_prio = []
        want108 = _scan_bundles(http, ORIGIN, [b"prof.selfReported"], ["ProProfilePage"])
        check("#108 guard: bundle carries the Self-reported license label",
              all(want108.values()), str({k.decode("utf-8", "replace"): v for k, v in want108.items()}))
    except Exception as e:
        check("#108 guard: Self-reported license label", False, str(e)[:200])

    # ── #170: per-kind notification switches — with the homeowner's
    # job_updates switch off, the Pro's "mark finished" raises NO
    # notice; back on, it does.
    h170 = "smoke170-hw-" + fx.run
    p170 = "smoke170-pro-" + fx.run
    try:
        salt170 = secrets.token_hex(16)
        hash170 = hashlib.pbkdf2_hmac("sha256", b"smoke170-pass", bytes.fromhex(salt170), 100000, dklen=32).hex()
        now170 = datetime.now(timezone.utc).isoformat()
        for uid170, role170, nm170 in ((h170, "homeowner", "Smoke 170 Hw"), (p170, "pro", "Smoke 170 Pro")):
            db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
                   "VALUES ('%s','%s','%s','%s','%s','%s','active','%s')"
                   % (uid170, role170, uid170 + "@example.invalid", hash170, salt170, nm170, now170))
        for bk170 in ("smoke170-bk1-", "smoke170-bk2-"):
            db.sql("INSERT INTO bookings (id, source_type, source_id, homeowner_id, pro_id, status) "
                   "VALUES ('%s','quote','smoke170-src','%s','%s','confirmed')" % (bk170 + fx.run, h170, p170))
        sess170h = _mint(db, fx, h170, "item170-hw")
        sess170p = _mint(db, fx, p170, "item170-pro")
        s, _, b, _ = api("PUT", "/notification-preferences", sess=sess170h,
                         body={"preferences": {"job_updates": {"email": False, "in_app": False}}})
        check("#170 guard: preferences save accepts the job_updates group",
              s == 200, "got %d %s" % (s, str(b)[:120]))
        s, _, b, _ = api("POST", "/bookings/smoke170-bk1-%s/finish" % fx.run, sess=sess170p, body={})
        rows = db.sql("SELECT COUNT(*) AS n FROM notifications WHERE user_id='%s' AND type='job_marked_finished'" % h170)
        check("#170 guard: switch off — no job-finished notice",
              s == 200 and int(rows[0].get("n") or 0) == 0,
              "finish %d, notices %s" % (s, rows[0].get("n") if rows else None))
        s, _, b, _ = api("PUT", "/notification-preferences", sess=sess170h,
                         body={"preferences": {"job_updates": {"email": True, "in_app": True}}})
        s, _, b, _ = api("POST", "/bookings/smoke170-bk2-%s/finish" % fx.run, sess=sess170p, body={})
        rows = db.sql("SELECT COUNT(*) AS n FROM notifications WHERE user_id='%s' AND type='job_marked_finished'" % h170)
        check("#170 guard: switch back on — job-finished notice arrives",
              s == 200 and int(rows[0].get("n") or 0) == 1,
              "finish %d, notices %s" % (s, rows[0].get("n") if rows else None))
    except Exception as e:
        check("#170 guard: per-kind notification switches", False, str(e)[:200])

    # ── #228: free trials are gone — /plans carries no trial
    # fields, the public site-settings payload has no trials block,
    # and an admin settings save with trial fields stores nothing.
    try:
        s, _, b, _ = api("GET", "/plans")
        plans228 = (b or {}).get("plans") or {}
        bad228 = [k for k, v in plans228.items()
                  if isinstance(v, dict) and any(tk in v for tk in ("trial_days", "trial_until", "trial_mode"))]
        check("#228 guard: /plans carries no trial fields",
              s == 200 and not bad228, "bad=%s" % bad228)
        s, _, b, _ = api("GET", "/site-settings")
        check("#228 guard: public site-settings has no trials block",
              s == 200 and "trials" not in (b or {}), "keys=%s" % (list((b or {}).keys()) if isinstance(b, dict) else b))
        admin228 = _mint(db, fx, fx.admin, "item228-admin")
        s, _, b, _ = api("PUT", "/admin/site-settings", sess=admin228,
                         body={"trial_days_pro_monthly": 30, "trial_until_pro_monthly": "2027-01-01"})
        st228 = ((b or {}).get("settings") or {})
        check("#228 guard: admin settings save drops trial fields",
              s == 200 and "trial_days_pro_monthly" not in st228 and "trial_until_pro_monthly" not in st228,
              "got %d keys=%s" % (s, [k for k in st228 if "trial" in k]))
        rows = db.sql("SELECT COUNT(*) AS n FROM app_config WHERE key LIKE 'trial_%'")
        check("#228 guard: no trial config rows remain",
              int(rows[0].get("n") or 0) == 0, "n=%s" % (rows[0].get("n") if rows else None))
    except Exception as e:
        check("#228 guard: free trials removed", False, str(e)[:200])

    # ── #77: safety headers — script-src has no 'unsafe-inline',
    # img-src allows no bare https:, and every inline script on the
    # key pages is pinned by a sha256 in the served CSP (so a future
    # site change to an inline block fails THIS test, loudly).
    try:
        import hashlib as _hl77, base64 as _b6477
        problems77 = []
        csp77 = ""
        for path77 in ("/", "/pricing", "/login", "/find-a-pro", "/about"):
            s77, h77, raw77, _ = http("GET", ORIGIN + path77, follow=True)
            if s77 != 200:
                problems77.append("%s status %d" % (path77, s77))
                continue
            csp77 = h77.get("content-security-policy") or csp77
            html77 = raw77.decode("utf-8", "replace")
            for m77 in re.finditer(r"<script(?![^>]*\bsrc=)([^>]*)>(.*?)</script>", html77, re.S):
                attrs77, body77 = m77.group(1), m77.group(2)
                if "application/ld+json" in attrs77 or not body77.strip():
                    continue
                digest77 = "sha256-" + _b6477.b64encode(_hl77.sha256(body77.encode()).digest()).decode()
                if digest77 not in csp77:
                    problems77.append("%s uncovered inline script %s" % (path77, digest77[:24]))
        script_part77 = csp77.split("script-src", 1)[1].split(";", 1)[0] if "script-src" in csp77 else ""
        img_part77 = csp77.split("img-src", 1)[1].split(";", 1)[0] if "img-src" in csp77 else ""
        img_tokens77 = img_part77.replace("'", "").split()
        check("#77 guard: script-src has no unsafe-inline, img-src no bare https:",
              "'unsafe-inline'" not in script_part77 and "https:" not in img_tokens77 and "*" not in img_tokens77,
              "script-src=%s img-src=%s" % (script_part77[:110], img_part77[:60]))
        check("#77 guard: every inline script on key pages is hash-pinned",
              not problems77, "; ".join(problems77)[:200])
    except Exception as e:
        check("#77 guard: safety headers", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM notifications WHERE user_id='%s'" % h170)
            db.sql("DELETE FROM bookings WHERE id IN ('smoke170-bk1-%s','smoke170-bk2-%s')" % (fx.run, fx.run))
            db.sql("DELETE FROM notification_preferences WHERE user_id='%s'" % h170)
            db.sql("DELETE FROM sessions WHERE user_id IN ('%s','%s')" % (h170, p170))
            db.sql("DELETE FROM profile_view_days WHERE profile_user_id IN ('%s','%s')" % (h170, p170))
            db.sql("DELETE FROM users WHERE id IN ('%s','%s')" % (h170, p170))
        except Exception:
            pass

    # ── Benny prefill (Dec 19 2026): the Post a Project page serves
    # with a ?service= hint and its page chunk loads — the route the
    # Benny job-type links point at must stay up. (The pre-pick itself
    # is client-side and is proven live in the browser, not here.)
    try:
        sp, _, rawp, _ = http("GET", ORIGIN + "/post-project?service=Plumbing", follow=True)
        htmlp = rawp.decode("utf-8", "replace")
        namesp = set(re.findall(r'PostProjectPage\.[A-Za-z0-9_-]+\.js', htmlp))
        for app in sorted(set(re.findall(r'_astro/App\.[A-Za-z0-9_-]+\.js', htmlp))):
            s2, _, raw2, _ = http("GET", ORIGIN + "/" + app, follow=True)
            namesp |= set(re.findall(r'PostProjectPage\.[A-Za-z0-9_-]+\.js', raw2.decode("utf-8", "replace")))
        okp = sp == 200 and len(namesp) > 0
        detailp = "page %d, chunks=%s" % (sp, sorted(namesp))
        for name in sorted(namesp):
            s2, _, raw2, _ = http("GET", ORIGIN + "/_astro/" + name, follow=True)
            if s2 != 200:
                okp = False
                detailp += " chunk %s -> %d" % (name, s2)
        check("Benny prefill guard: /post-project?service=Plumbing serves and its chunk loads",
              okp, detailp[:200])
    except Exception as e:
        check("Benny prefill guard: /post-project?service=Plumbing serves and its chunk loads", False, str(e)[:200])

    # ── #15: the unpaged bookings list must not stop at 200 — a
    # finished job past the cut used to fall off Records, project
    # pages, and won-Lead recovery. Plant 205 bookings for the
    # fixture Pro (the newest five unscheduled — the exact rows the
    # old schedule-order cut dropped) and read the plain list back.
    try:
        import datetime as _dt15
        pro15 = _mint(db, fx, fx.pro, "item15-pro")
        base15 = _dt15.datetime(2026, 1, 1)
        vals15 = []
        ids15 = []
        for i15 in range(205):
            bid15 = "smoke15-bk%03d-%s" % (i15, fx.run)
            ids15.append(bid15)
            created15 = (base15 + _dt15.timedelta(minutes=i15)).strftime("%Y-%m-%dT%H:%M:%SZ")
            sched15 = "NULL" if i15 >= 200 else "'2026-02-%02d'" % (i15 % 28 + 1)
            vals15.append("('%s','quote','smoke15-src','%s','%s','completed',%s,'%s','%s')"
                          % (bid15, fx.home, fx.pro, sched15, created15, created15))
        db.sql("INSERT INTO bookings (id, source_type, source_id, homeowner_id, pro_id, status, scheduled_at, created_at, updated_at) VALUES "
               + ",".join(vals15))
        s, _, b, _ = api("GET", "/bookings", sess=pro15)
        got15 = (b or {}).get("bookings") or []
        got_ids15 = set(r.get("id") for r in got15)
        check("#15 guard: unpaged bookings list returns all 205 planted bookings",
              s == 200 and all(x in got_ids15 for x in ids15),
              "got %d, total %d" % (s, len(got15)))
    except Exception as e:
        check("#15 guard: unpaged bookings list complete", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM bookings WHERE id LIKE 'smoke15-bk%%-%s'" % fx.run)
        except Exception:
            pass

    # ── #73: side doors use the full-strength optional session
    # check — a banned account's session must count as a GUEST on
    # the public doors, not as a signed-in viewer. Proven on the
    # realtor lead-capture door: an active visitor's lead carries
    # their user id; a banned visitor's lead is captured
    # anonymously (user_id NULL) while the lead itself still lands.
    try:
        import hashlib as _hl73, secrets as _sec73
        salt73 = _sec73.token_hex(8)
        hash73 = _hl73.sha256(_sec73.token_bytes(16)).hexdigest()
        vis73 = "smoke73-vis-" + fx.run
        ban73 = "smoke73-ban-" + fx.run
        for uid73, st73 in ((vis73, "active"), (ban73, "banned")):
            db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status) "
                   "VALUES ('%s','homeowner','%s@example.invalid','%s','%s','Smoke73','%s')"
                   % (uid73, uid73, hash73, salt73, st73))
        db.sql("UPDATE realtor_profiles SET visibility='live' WHERE user_id='%s'" % fx.realtor)
        vis_sess73 = _mint(db, fx, vis73, "item73-vis")
        ban_sess73 = _mint(db, fx, ban73, "item73-ban")
        s1, _, b1, _ = api("POST", "/realtors/" + fx.realtor + "/leads", sess=vis_sess73,
                           body={"name": "Smoke73 Vis", "contact": "smoke73vis-" + fx.run, "intent": "buying"})
        rows1 = db.sql("SELECT user_id FROM realtor_leads WHERE contact='smoke73vis-%s'" % fx.run)
        check("#73 guard: active visitor's lead carries their user id",
              s1 == 201 and bool(rows1) and rows1[0].get("user_id") == vis73,
              "post %d, row=%s" % (s1, rows1))
        s2, _, b2, _ = api("POST", "/realtors/" + fx.realtor + "/leads", sess=ban_sess73,
                           body={"name": "Smoke73 Ban", "contact": "smoke73ban-" + fx.run, "intent": "buying"})
        rows2 = db.sql("SELECT user_id FROM realtor_leads WHERE contact='smoke73ban-%s'" % fx.run)
        check("#73 guard: banned visitor's lead is captured anonymously",
              s2 == 201 and bool(rows2) and rows2[0].get("user_id") is None,
              "post %d, row=%s" % (s2, rows2))
    except Exception as e:
        check("#73 guard: side doors use the full session check", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM notifications WHERE user_id='%s' AND type='realtor_lead'" % fx.realtor)
            db.sql("DELETE FROM realtor_leads WHERE contact LIKE 'smoke73%%-%s'" % fx.run)
            db.sql("DELETE FROM sessions WHERE user_id IN ('smoke73-vis-%s','smoke73-ban-%s')" % (fx.run, fx.run))
            db.sql("DELETE FROM users WHERE id IN ('smoke73-vis-%s','smoke73-ban-%s')" % (fx.run, fx.run))
            db.sql("UPDATE realtor_profiles SET visibility='hidden' WHERE user_id='%s'" % fx.realtor)
        except Exception:
            pass

    # ── #74: a public-purpose photo is public only while its owner
    # is LISTED — a membership lapse alone now hides it (the files
    # door uses the full listing gates, not just the visibility
    # toggle). A dedicated listed Pro uploads a real photo: it
    # serves anonymously while the membership is current, 404s
    # once the period end passes, and the owner keeps access.
    key74 = None
    uid74 = "smoke74pro-" + fx.run
    try:
        import base64 as _b64_74, urllib.request as _ur74, urllib.error as _ue74
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES ('%s','pro','%s','x','y','Smoke74 Co','active','2026-01-01T00:00:00.000Z')"
               % (uid74, "smoke74-" + fx.run + "@guard.checks.dev"))
        db.sql("INSERT INTO pro_profiles (user_id, business_name, categories, service_area_zip, bio, visibility) "
               "VALUES ('%s','Smoke74 Co','[\"Plumbing\"]','02903','Real bio','live')" % uid74)
        db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
               "VALUES ('smoke74sub-%s','%s','pro_monthly','sub_guard_74_%s','active','2099-01-01T00:00:00.000Z','stripe')"
               % (fx.run, uid74, fx.run))
        sess74 = _mint(db, fx, uid74, "item74-pro")
        png74 = _b64_74.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
        boundary74 = "----smoke74" + fx.run.replace("-", "")
        body74 = ("--" + boundary74 + "\r\nContent-Disposition: form-data; name=\"purpose\"\r\n\r\nprofile\r\n"
                  "--" + boundary74 + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"smoke74.png\"\r\n"
                  "Content-Type: image/png\r\n\r\n").encode() + png74 + ("\r\n--" + boundary74 + "--\r\n").encode()
        req74 = _ur74.Request(ORIGIN + "/api/files", data=body74, method="POST")
        req74.add_header("User-Agent", "WorkinPros/1.0.1 (iPhone; iOS 18.7.8)")
        req74.add_header("X-WorkinPros-Client", "mobile")
        req74.add_header("Authorization", "Bearer " + sess74)
        req74.add_header("Content-Type", "multipart/form-data; boundary=" + boundary74)
        try:
            with _ur74.urlopen(req74, timeout=30) as r74:
                up74 = json.loads(r74.read().decode())
                code74 = r74.status
        except _ue74.HTTPError as e74:
            code74 = e74.code
            up74 = {}
        key74 = up74.get("key")
        check("#74 guard: listed Pro uploads a profile photo", code74 == 201 and bool(key74),
              "upload %d key=%s" % (code74, key74))
        s, _, raw, _ = http("GET", ORIGIN + "/api/files/" + key74)
        check("#74 guard: photo serves while membership is current", s == 200, "got %d" % s)
        db.sql("UPDATE subscriptions SET current_period_end='2020-01-01T00:00:00.000Z' WHERE user_id='%s'" % uid74)
        s, _, raw, _ = http("GET", ORIGIN + "/api/files/" + key74)
        check("#74 guard: photo 404s after the membership lapses", s == 404, "got %d" % s)
        s, _, raw, _ = http("GET", ORIGIN + "/api/files/" + key74, sess=sess74)
        check("#74 guard: the owner still reads their own photo", s == 200, "got %d" % s)
    except Exception as e:
        check("#74 guard: lapse hides profile photos", False, str(e)[:200])
    finally:
        try:
            if key74:
                db.sql("DELETE FROM media WHERE key='%s'" % key74)
            db.sql("DELETE FROM subscriptions WHERE user_id='%s'" % uid74)
            db.sql("DELETE FROM pro_profiles WHERE user_id='%s'" % uid74)
            db.sql("DELETE FROM profile_view_days WHERE profile_user_id='%s'" % uid74)
            db.sql("DELETE FROM sessions WHERE user_id='%s'" % uid74)
            db.sql("DELETE FROM users WHERE id='%s'" % uid74)
        except Exception:
            pass

    # ── #78: the two whole-JSON stores (notification preferences,
    # realtor availability) and profile text are bounded now. A
    # normal matrix/slots save works; an oversized blob is a clean
    # 400 and nothing is stored.
    try:
        home_sess78 = _mint(db, fx, fx.home, "item78-home")
        real_sess78 = _mint(db, fx, fx.realtor, "item78-realtor")
        s, _, b, _ = api("PUT", "/notification-preferences", sess=home_sess78,
                         body={"preferences": {"jobs": {"email": True, "in_app": False}}})
        check("#78 guard: a normal preference matrix saves", s == 200, "got %d" % s)
        s, _, b, _ = api("PUT", "/notification-preferences", sess=home_sess78,
                         body={"preferences": {"blob": "x" * 500}})
        check("#78 guard: an oversized preference blob is refused", s == 400, "got %d" % s)
        rows78 = db.sql("SELECT matrix FROM notification_preferences WHERE user_id='%s'" % fx.home)
        check("#78 guard: the refused blob was not stored",
              bool(rows78) and "blob" not in (rows78[0].get("matrix") or ""), str(rows78)[:120])
        s, _, b, _ = api("PUT", "/realtor/availability", sess=real_sess78,
                         body={"slots": {"mon": [{"start": "09:00", "end": "12:00"}]}})
        check("#78 guard: a normal availability save works", s == 200, "got %d" % s)
        s, _, b, _ = api("PUT", "/realtor/availability", sess=real_sess78,
                         body={"slots": {"blob": "x" * 500}})
        check("#78 guard: an oversized availability blob is refused", s == 400, "got %d" % s)
    except Exception as e:
        check("#78 guard: JSON stores are bounded", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM notification_preferences WHERE user_id='%s'" % fx.home)
            db.sql("DELETE FROM realtor_availability WHERE realtor_id='%s'" % fx.realtor)
        except Exception:
            pass

    # ── #88: the retired Realtor fields are out of the public
    # payloads — no headline in the directory cards or the public
    # profile, and no photos gallery / availability / booked_times
    # on the profile at all. (Saved cards were cleaned by #98.) A
    # dedicated listed Realtor is used: the shared fixtures are
    # QA-marked and the directory hides those by design.
    uid88 = "smoke88realtor-" + fx.run
    try:
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES ('%s','realtor','%s','x','y','Smoke88 Realty','active','2026-01-01T00:00:00.000Z')"
               % (uid88, "smoke88-" + fx.run + "@guard.checks.dev"))
        db.sql("INSERT INTO realtor_profiles (user_id, brokerage, areas_served, headline, visibility) "
               "VALUES ('%s','Smoke88 Brokerage','[\"Providence, RI\"]','Retired headline','live')" % uid88)
        db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
               "VALUES ('smoke88sub-%s','%s','realtor_monthly','sub_guard_88_%s','active','2099-01-01T00:00:00.000Z','stripe')"
               % (fx.run, uid88, fx.run))
        s, _, b, _ = api("GET", "/directory/realtors?limit=100")
        cards = {r.get("id"): r for r in b.get("realtors", [])} if s == 200 else {}
        card = cards.get(uid88, {})
        check("#88 guard: directory card carries no headline",
              s == 200 and bool(card) and "headline" not in card, str(card)[:140])
        s, _, b, _ = api("GET", "/realtors/" + uid88)
        prof = b.get("realtor", {}) if s == 200 else {}
        check("#88 guard: public profile drops the retired fields",
              s == 200 and "headline" not in prof and "photos" not in b
              and "availability" not in b and "booked_times" not in b,
              "keys=%s" % (sorted(b.keys()) if isinstance(b, dict) else b))
    except Exception as e:
        check("#88 guard: retired fields out of public payloads", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM profile_view_days WHERE profile_user_id='%s'" % uid88)
            db.sql("DELETE FROM subscriptions WHERE user_id='%s'" % uid88)
            db.sql("DELETE FROM realtor_profiles WHERE user_id='%s'" % uid88)
            db.sql("DELETE FROM sessions WHERE user_id='%s'" % uid88)
            db.sql("DELETE FROM users WHERE id='%s'" % uid88)
        except Exception:
            pass

    # ── #115: banning a Pro releases their accepted Junk It job —
    # the request itself cancels (with its booking), not just the
    # booking row, and the homeowner is told. Before this hook the
    # request stayed 'accepted' forever with the address revealed.
    uid115 = "smoke115pro-" + fx.run
    jid115 = "smoke115job-" + fx.run
    try:
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES ('%s','pro','%s','x','y','Smoke115 Pro','active','2026-01-01T00:00:00.000Z')"
               % (uid115, "smoke115-" + fx.run + "@guard.checks.dev"))
        db.sql("INSERT INTO junk_it_requests (id, owner_id, pro_id, status, description, expires_at, accepted_at) "
               "VALUES ('%s','%s','%s','accepted','Old couch','2099-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')"
               % (jid115, fx.home, uid115))
        db.sql("INSERT INTO bookings (id, source_type, source_id, junk_it_id, homeowner_id, pro_id, status) "
               "VALUES ('smoke115bk-%s','junk_it','%s','%s','%s','%s','confirmed')"
               % (fx.run, jid115, jid115, fx.home, uid115))
        admin_sess115 = _mint(db, fx, fx.admin, "item115-admin")
        s, _, b, _ = api("POST", "/admin/users/" + uid115 + "/ban", sess=admin_sess115,
                         body={"reason": "smoke115"})
        check("#115 guard: ban applies", s == 200, "got %d %s" % (s, str(b)[:120]))
        rows115 = db.sql("SELECT status FROM junk_it_requests WHERE id='%s'" % jid115)
        check("#115 guard: accepted Junk It job is released by the ban",
              bool(rows115) and rows115[0].get("status") == "cancelled", str(rows115))
        rows115 = db.sql("SELECT status FROM bookings WHERE id='smoke115bk-%s'" % fx.run)
        check("#115 guard: its booking is cancelled too",
              bool(rows115) and rows115[0].get("status") == "cancelled", str(rows115))
        rows115 = db.sql("SELECT COUNT(*) AS n FROM notifications WHERE user_id='%s' AND type='junk_it_cancelled'" % fx.home)
        check("#115 guard: the homeowner is told the job is cancelled",
              bool(rows115) and int(rows115[0].get("n") or 0) >= 1, str(rows115))
    except Exception as e:
        check("#115 guard: ban releases accepted Junk It jobs", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM notifications WHERE user_id='%s' AND type='junk_it_cancelled'" % fx.home)
            db.sql("DELETE FROM bookings WHERE id='smoke115bk-%s'" % fx.run)
            db.sql("DELETE FROM junk_it_requests WHERE id='%s'" % jid115)
            db.sql("DELETE FROM admin_actions WHERE target_id='%s'" % uid115)
            db.sql("DELETE FROM sessions WHERE user_id='%s'" % uid115)
            db.sql("DELETE FROM users WHERE id='%s'" % uid115)
        except Exception:
            pass

    # ── #122: the Leads feed walks the WHOLE candidate pool —
    # 1,005 planted jobs at the fixture point (past the old 1,000
    # chunk and the feed's former caps) must all count in `total`,
    # and the oldest one must be reachable on the last page.
    try:
        from datetime import datetime as _dt122, timedelta as _td122, timezone as _tz122
        # #135: the feed only carries projects inside their 30 days,
        # so the walk fixtures are planted relative to now (the
        # newest ~3 minutes old) — count/page assertions unchanged.
        base122 = _dt122.now(_tz122.utc) - _td122(seconds=1205)
        ids122 = []
        for chunk122 in range(0, 1005, 100):
            vals122 = []
            for i122 in range(chunk122, min(chunk122 + 100, 1005)):
                pid122 = "smoke122-p%04d-%s" % (i122, fx.run)
                ids122.append(pid122)
                ts122 = (base122 + _td122(seconds=i122)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
                vals122.append("('%s','%s','Smoke122 job %d','x','Plumbing',64.8378,-147.7164,'[]','open','%s')"
                               % (pid122, fx.home, i122, ts122))
            db.sql("INSERT INTO projects (id, owner_id, title, description, category, lat, lng, photo_keys, status, created_at) VALUES "
                   + ",".join(vals122))
        pro_sess122 = _mint(db, fx, fx.pro, "item122-pro")
        s, _, b, _ = api("GET", "/leads?limit=1", sess=pro_sess122)
        total122 = b.get("total", 0) if s == 200 else 0
        check("#122 guard: feed total counts past the old caps",
              s == 200 and total122 >= 1005, "total=%s" % total122)
        s, _, b, _ = api("GET", "/leads?limit=200&offset=%d" % max(0, total122 - 200), sess=pro_sess122)
        page_ids122 = [r.get("id") for r in b.get("leads", [])] if s == 200 else []
        check("#122 guard: the oldest planted job is reachable on the last page",
              ids122[0] in page_ids122, "page tail=%s" % (page_ids122[-3:],))
    except Exception as e:
        check("#122 guard: leads pool walk", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM projects WHERE id LIKE 'smoke122-%%-%s'" % fx.run)
        except Exception:
            pass

    # ── #176/#68: signed-in doors limit per ACCOUNT now. The live
    # guard proves ordinary writes flow for two fresh accounts (the
    # new preference-write limiter included); the exact trip point
    # is NOT asserted live — the limiter is a documented soft cap
    # over eventually-consistent KV (see rateLimit.ts), so trip
    # behavior is pinned exactly by worker/rateLimitAccount176.test.ts
    # (per-account buckets follow the account across IPs; a second
    # account on one IP is unaffected; anonymous stays per-IP).
    uid176a = "smoke176a-" + fx.run
    uid176b = "smoke176b-" + fx.run
    try:
        for uid176 in (uid176a, uid176b):
            db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
                   "VALUES ('%s','homeowner','%s','x','y','Smoke176','active','2026-01-01T00:00:00.000Z')"
                   % (uid176, uid176 + "@guard.checks.dev"))
        sess176a = _mint(db, fx, uid176a, "item176-a")
        sess176b = _mint(db, fx, uid176b, "item176-b")
        codes176 = []
        for i176 in range(3):
            s, _, b, _ = api("PUT", "/notification-preferences", sess=sess176a,
                             body={"preferences": {"jobs": {"email": True}}})
            codes176.append(s)
        s, _, b, _ = api("PUT", "/notification-preferences", sess=sess176b,
                         body={"preferences": {"jobs": {"email": True}}})
        codes176.append(s)
        check("#176 guard: preference writes flow under the per-account limiter",
              codes176 == [200] * 4, "codes=%s" % (codes176,))
        rows176 = db.sql("SELECT COUNT(*) AS n FROM notification_preferences WHERE user_id IN ('%s','%s')" % (uid176a, uid176b))
        check("#176 guard: both accounts stored their preferences",
              bool(rows176) and int(rows176[0].get("n") or 0) == 2, str(rows176))
    except Exception as e:
        check("#176 guard: per-account limits", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM notification_preferences WHERE user_id IN ('%s','%s')" % (uid176a, uid176b))
            db.sql("DELETE FROM sessions WHERE user_id IN ('%s','%s')" % (uid176a, uid176b))
            db.sql("DELETE FROM users WHERE id IN ('%s','%s')" % (uid176a, uid176b))
        except Exception:
            pass

    # ── #188: the Realtor calendar feed carries deadlines from
    # ACTIVE deals only — a closed deal's past deadline used to sit
    # there labelled Overdue forever.
    txa188 = "smoke188-txa-" + fx.run
    txc188 = "smoke188-txc-" + fx.run
    try:
        db.sql("INSERT INTO transactions (id, realtor_id, property_address, side, status) "
               "VALUES ('%s','%s','1 Smoke188 Way','buyer','active')" % (txa188, fx.realtor))
        db.sql("INSERT INTO transactions (id, realtor_id, property_address, side, status) "
               "VALUES ('%s','%s','2 Smoke188 Way','buyer','closed')" % (txc188, fx.realtor))
        db.sql("INSERT INTO deadlines (id, transaction_id, kind, label, due_at) "
               "VALUES ('smoke188-da-%s','%s','closing','ActiveDealClosing','2020-01-01T00:00:00.000Z')" % (fx.run, txa188))
        db.sql("INSERT INTO deadlines (id, transaction_id, kind, label, due_at) "
               "VALUES ('smoke188-dc-%s','%s','closing','ClosedDealClosing','2020-01-01T00:00:00.000Z')" % (fx.run, txc188))
        real_sess188 = _mint(db, fx, fx.realtor, "item188-realtor")
        s, _, b, _ = api("GET", "/realtor/calendar", sess=real_sess188)
        labels188 = [d.get("label") for d in b.get("deadlines", [])] if s == 200 else []
        check("#188 guard: active deal deadline is on the calendar",
              "ActiveDealClosing" in labels188, "labels=%s" % (labels188[:6],))
        check("#188 guard: closed deal deadline is NOT on the calendar",
              "ClosedDealClosing" not in labels188, "labels=%s" % (labels188[:6],))
    except Exception as e:
        check("#188 guard: calendar shows active deals only", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM deadlines WHERE id LIKE 'smoke188-%%-%s'" % fx.run)
            db.sql("DELETE FROM transactions WHERE id IN ('%s','%s')" % (txa188, txc188))
        except Exception:
            pass

    # ── #232: the billing summary resyncs the plan from Stripe on
    # read (unit-tested against stubbed Stripe responses — a live
    # guard cannot fake Stripe). Live half: the summary still
    # answers cleanly for a current member after the change.
    try:
        pro_sess232 = _mint(db, fx, fx.pro, "item232-pro")
        s, _, b, _ = api("GET", "/billing/summary", sess=pro_sess232)
        sub232 = b.get("subscription") or {}
        check("#232 guard: billing summary answers with the member plan",
              s == 200 and sub232.get("plan") in ("pro_monthly", "pro_annual") and sub232.get("status") == "active",
              "got %d plan=%s status=%s" % (s, sub232.get("plan"), sub232.get("status")))
    except Exception as e:
        check("#232 guard: billing summary healthy", False, str(e)[:200])

    # ── #235: billing history rows carry the plan from when the
    # money moved (stamped at recording time), not today's plan.
    uid235 = "smoke235-" + fx.run
    try:
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES ('%s','pro','%s','x','y','Smoke235 Pro','active','2026-01-01T00:00:00.000Z')"
               % (uid235, uid235 + "@guard.checks.dev"))
        db.sql("INSERT INTO billing_events (id, user_id, stripe_event_id, type, amount_cents, payload, created_at) "
               "VALUES ('smoke235-ev1-%s','%s','history:stripe:in_smoke235a','invoice.paid',9999,'{\"plan\":\"pro_annual\"}','2026-01-01T00:00:00.000Z')"
               % (fx.run, uid235))
        db.sql("INSERT INTO billing_events (id, user_id, stripe_event_id, type, amount_cents, payload, created_at) "
               "VALUES ('smoke235-ev2-%s','%s','history:apple:smoke235b','subscription.active',999,NULL,'2025-12-01T00:00:00.000Z')"
               % (fx.run, uid235))
        sess235 = _mint(db, fx, uid235, "item235-pro")
        s, _, b, _ = api("GET", "/billing/history?limit=20", sess=sess235)
        hist235 = b.get("history", []) if s == 200 else []
        by_amt235 = {h.get("amount_cents"): h for h in hist235}
        check("#235 guard: history rows carry the plan from payment time",
              s == 200 and by_amt235.get(9999, {}).get("plan") == "pro_annual"
              and by_amt235.get(999, {}).get("plan") is None,
              "rows=%s" % (hist235,))
    except Exception as e:
        check("#235 guard: history plan-at-time", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM billing_events WHERE user_id='%s'" % uid235)
            db.sql("DELETE FROM sessions WHERE user_id='%s'" % uid235)
            db.sql("DELETE FROM users WHERE id='%s'" % uid235)
        except Exception:
            pass

    # ── #242: affiliate "earned" counts only slices whose billing
    # period has begun — a yearly plan's future monthly slices are
    # rows on day one but are not earnings yet. One paid commission
    # whose period began (10000) and one whose period starts in
    # 2099 (30000): lifetime earned must read 10000, not 40000.
    uid242 = "smoke242-" + fx.run
    try:
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES ('%s','representative','%s','x','y','Smoke242 Rep','active','2026-01-01T00:00:00.000Z')"
               % (uid242, uid242 + "@guard.checks.dev"))
        db.sql("INSERT INTO representatives (user_id, referral_code, status) "
               "VALUES ('%s','SMK242%s','active')" % (uid242, fx.run))
        db.sql("INSERT INTO representative_commissions (id, representative_id, service_provider_id, stripe_invoice_id, amount_cents, platform_amount_cents, status, billing_period_start, billing_period_end, paid_at) "
               "VALUES ('smoke242-c1-%s','%s','%s','in_smoke242a%s',10000,0,'paid','2020-01-01T00:00:00.000Z','2020-02-01T00:00:00.000Z','2020-01-02T00:00:00.000Z')"
               % (fx.run, uid242, fx.pro, fx.run))
        db.sql("INSERT INTO representative_commissions (id, representative_id, service_provider_id, stripe_invoice_id, amount_cents, platform_amount_cents, status, billing_period_start, billing_period_end, paid_at) "
               "VALUES ('smoke242-c2-%s','%s','%s','in_smoke242b%s',30000,0,'paid','2099-01-01T00:00:00.000Z','2099-02-01T00:00:00.000Z','2020-01-02T00:00:00.000Z')"
               % (fx.run, uid242, fx.pro, fx.run))
        sess242 = _mint(db, fx, uid242, "item242-rep")
        s, _, b, _ = api("GET", "/representative/me", sess=sess242)
        ov242 = b.get("overview", {}) if s == 200 else {}
        check("#242 guard: earned counts only begun billing periods",
              s == 200 and ov242.get("lifetime_earned_cents") == 10000,
              "got %d earned=%s" % (s, ov242.get("lifetime_earned_cents")))
    except Exception as e:
        check("#242 guard: affiliate earned by period", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM representative_commissions WHERE representative_id='%s'" % uid242)
            db.sql("DELETE FROM representatives WHERE user_id='%s'" % uid242)
            db.sql("DELETE FROM sessions WHERE user_id='%s'" % uid242)
            db.sql("DELETE FROM users WHERE id='%s'" % uid242)
        except Exception:
            pass

    # ── #246: scheduling a cancellation tells the member — when the
    # fixture Pro cancels at period end through /billing/cancel, a
    # subscription_cancelling notice lands for them (once per period).
    try:
        db.sql("UPDATE subscriptions SET current_period_end='2099-01-01T00:00:00.000Z', cancel_at_period_end=0 WHERE user_id='%s'" % fx.pro)
        sess246 = _mint(db, fx, fx.pro, "item246-pro")
        s, _, b, _ = api("POST", "/billing/cancel", sess=sess246)
        rows246 = db.sql("SELECT COUNT(*) AS n FROM notifications WHERE user_id='%s' AND type='subscription_cancelling'" % fx.pro)
        n246 = rows246[0]["n"] if rows246 else 0
        check("#246 guard: cancel schedules a subscription_cancelling notice",
              s == 200 and n246 >= 1,
              "got %d notices=%s" % (s, n246))
    except Exception as e:
        check("#246 guard: cancel schedules a subscription_cancelling notice", False, str(e)[:200])
    finally:
        try:
            db.sql("UPDATE subscriptions SET cancel_at_period_end=0 WHERE user_id='%s'" % fx.pro)
            db.sql("DELETE FROM notifications WHERE user_id='%s' AND type='subscription_cancelling'" % fx.pro)
        except Exception:
            pass

    # ── #247: a stub membership never lists in the public directory
    # in production, while a complimentary grant (sub_stub_comp_*)
    # still does — the billing summary's rail rule, on the gates.
    stub247 = "g247stub-" + fx.run
    comp247 = "g247comp-" + fx.run
    try:
        for uid, biz, subid in (
            (stub247, "Harbor Point Plumbing", "sub_stub_g247" + fx.run),
            (comp247, "Harbor Point Heating", "sub_stub_comp_g247" + fx.run),
        ):
            db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
                   "VALUES ('%s','pro','%s','x','y','%s','active','2026-01-01T00:00:00.000Z')"
                   % (uid, uid + "@guard.checks.dev", biz))
            db.sql("INSERT INTO pro_profiles (user_id, visibility, business_name, categories, service_area_zip, bio) "
                   "VALUES ('%s','live','%s','[\"Plumbing\"]','02908','Full-service crew.')" % (uid, biz))
            db.sql("INSERT INTO subscriptions (user_id, plan, status, source, stripe_subscription_id, external_id, current_period_end) "
                   "VALUES ('%s','pro_monthly','active','stripe','%s','%s','2099-01-01T00:00:00.000Z')" % (uid, subid, subid))
        s, _, b, _ = api("GET", "/directory/pros?limit=100")
        blob247 = str(b)
        check("#247 guard: stub membership stays out of the directory, comp grant lists",
              s == 200 and stub247 not in blob247 and comp247 in blob247,
              "got %d stub_present=%s comp_present=%s" % (s, stub247 in blob247, comp247 in blob247))
    except Exception as e:
        check("#247 guard: stub membership stays out of the directory, comp grant lists", False, str(e)[:200])
    finally:
        try:
            for uid in (stub247, comp247):
                db.sql("DELETE FROM subscriptions WHERE user_id='%s'" % uid)
                db.sql("DELETE FROM pro_profiles WHERE user_id='%s'" % uid)
                db.sql("DELETE FROM users WHERE id='%s'" % uid)
        except Exception:
            pass

    # ── #249: restart never reports ok for an unfinished membership —
    # with the fixture Pro's membership lapsed, /billing/restart must
    # refuse honestly (402, needs_subscribe), never ok:true.
    try:
        db.sql("UPDATE subscriptions SET status='canceled' WHERE user_id='%s'" % fx.pro)
        sess249 = _mint(db, fx, fx.pro, "item249-pro")
        s, _, b, _ = api("POST", "/billing/restart", sess=sess249)
        check("#249 guard: restart refuses an unfinished membership instead of ok",
              s == 402 and b.get("ok") is not True and b.get("needs_subscribe") is True,
              "got %d body=%s" % (s, str(b)[:140]))
    except Exception as e:
        check("#249 guard: restart refuses an unfinished membership instead of ok", False, str(e)[:200])
    finally:
        try:
            db.sql("UPDATE subscriptions SET status='active' WHERE user_id='%s'" % fx.pro)
        except Exception:
            pass

    # ── #87: a hidden Realtor's reviews are not public — the reviews
    # door follows the same listed gate as the public profile. A
    # listed Realtor's reviews still show.
    uid87l = "smoke87listed-" + fx.run
    uid87h = "smoke87hidden-" + fx.run
    try:
        for uid87, vis87, sub87 in ((uid87l, "live", "sub_guard_87_" + fx.run), (uid87h, "hidden", "sub_guard_87h_" + fx.run)):
            db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
                   "VALUES ('%s','realtor','%s','x','y','Smoke87 Realty','active','2026-01-01T00:00:00.000Z')"
                   % (uid87, uid87 + "@guard.checks.dev"))
            db.sql("INSERT INTO realtor_profiles (user_id, brokerage, areas_served, visibility) "
                   "VALUES ('%s','Smoke87 Brokerage','[\"Providence, RI\"]','%s')" % (uid87, vis87))
            db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
                   "VALUES ('smoke87sub-%s','%s','realtor_monthly','%s','active','2099-01-01T00:00:00.000Z','stripe')"
                   % (uid87, uid87, sub87))
            db.sql("INSERT INTO realtor_consult_requests (id, realtor_id, homeowner_id, requested_at, status) "
                   "VALUES ('smoke87cr-%s','%s','%s','2026-01-01T00:00:00.000Z','accepted')" % (uid87, uid87, fx.home))
            db.sql("INSERT INTO realtor_reviews (id, request_id, realtor_id, homeowner_id, rating, comment, created_at) "
                   "VALUES ('smoke87rv-%s','smoke87cr-%s','%s','%s',5,'Great','2026-01-02T00:00:00.000Z')"
                   % (uid87, uid87, uid87, fx.home))
        s, _, b, _ = api("GET", "/realtors/" + uid87l + "/reviews")
        check("#87 guard: listed Realtor's reviews are public",
              s == 200 and int(b.get("count") or 0) >= 1, "got %d %s" % (s, str(b)[:120]))
        s, _, b, _ = api("GET", "/realtors/" + uid87h + "/reviews")
        check("#87 guard: hidden Realtor's reviews are not public",
              s == 404, "got %d %s" % (s, str(b)[:120]))
    except Exception as e:
        check("#87 guard: Realtor reviews follow the listed gate", False, str(e)[:200])
    finally:
        try:
            for uid87 in (uid87l, uid87h):
                db.sql("DELETE FROM realtor_reviews WHERE realtor_id='%s'" % uid87)
                db.sql("DELETE FROM realtor_consult_requests WHERE realtor_id='%s'" % uid87)
                db.sql("DELETE FROM profile_view_days WHERE profile_user_id='%s'" % uid87)
                db.sql("DELETE FROM subscriptions WHERE user_id='%s'" % uid87)
                db.sql("DELETE FROM realtor_profiles WHERE user_id='%s'" % uid87)
                db.sql("DELETE FROM sessions WHERE user_id='%s'" % uid87)
                db.sql("DELETE FROM users WHERE id='%s'" % uid87)
        except Exception:
            pass

    # ── Search cluster: a listed Pro stored with '&' + an accented
    # name proves #90 (either spelling finds him), #91 (unaccented
    # typing finds him), #99 (true review total + paging) and #104
    # (a junk center gets the plain page).
    uidSC = "smokesearch-" + fx.run
    try:
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES ('%s','pro','%s','x','y','José Núñez','active','2026-01-01T00:00:00.000Z')"
               % (uidSC, uidSC + "@example.com"))
        db.sql("INSERT INTO pro_profiles (user_id, business_name, categories, service_area_zip, bio, visibility) "
               "VALUES ('%s','José Núñez Builders','[\"Packing & Unpacking\"]','02908','Smoke search fixture','live')" % uidSC)
        db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
               "VALUES ('smokesearch-sub-%s','%s','pro_monthly','sub_1SearchCluster','active','2099-01-01T00:00:00.000Z','stripe')"
               % (fx.run, uidSC))
        s, _, b, _ = api("GET", "/directory/pros?category=Packing+and+Unpacking")
        check("#90 guard: 'and' spelling finds the '&' Pro",
              s == 200 and any(pp.get("id") == uidSC for pp in b.get("pros", [])), "got %d" % s)
        s, _, b, _ = api("GET", "/directory/pros?category=Packing+%26+Unpacking")
        check("#90 guard: '&' spelling finds the same Pro",
              s == 200 and any(pp.get("id") == uidSC for pp in b.get("pros", [])), "got %d" % s)
        s, _, b, _ = api("GET", "/directory/pros?q=jose+nunez")
        check("#91 guard: unaccented search finds José Núñez",
              s == 200 and any(pp.get("id") == uidSC for pp in b.get("pros", [])), "got %d" % s)
        for i in (1, 2, 3):
            db.sql("INSERT INTO bookings (id, source_type, source_id, homeowner_id, pro_id, status) "
                   "VALUES ('smokesearch-bk%d-%s','quote','smokesearch-src','%s','%s','completed')" % (i, fx.run, fx.home, uidSC))
            db.sql("INSERT INTO reviews (id, booking_id, author_id, target_id, direction, rating, comment, is_published, published_at) "
                   "VALUES ('smokesearch-rv%d-%s','smokesearch-bk%d-%s','%s','%s','hw_to_pro',5,'Great',1,'2026-12-0%dT00:00:00.000Z')"
                   % (i, fx.run, i, fx.run, fx.home, uidSC, i))
        s, _, b, _ = api("GET", "/pros/" + uidSC)
        check("#99 guard: profile carries the true reviews_total",
              s == 200 and b.get("reviews_total") == 3 and len(b.get("reviews", [])) == 3,
              "got %d %s" % (s, str(b)[:140]))
        s, _, b, _ = api("GET", "/pros/" + uidSC + "?reviews_limit=2")
        check("#99 guard: reviews_limit pages the list, total stands",
              s == 200 and len(b.get("reviews", [])) == 2 and b.get("reviews_total") == 3, "got %d" % s)
        s, _, b, _ = api("GET", "/pros/" + uidSC + "/reviews?reviews_limit=2&reviews_offset=2")
        check("#99 guard: the reviews door pages to the last review",
              s == 200 and len(b.get("reviews", [])) == 1, "got %d" % s)
        s, _, b, _ = api("GET", "/directory/realtors?lat=999999&lng=0")
        check("#104 guard: a junk center gets the plain page, not a distance page",
              s == 200 and b.get("total") is None, "got %d %s" % (s, str(b)[:120]))
    except Exception as e:
        check("search cluster guards", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM reviews WHERE target_id='%s'" % uidSC)
            db.sql("DELETE FROM bookings WHERE pro_id='%s'" % uidSC)
            db.sql("DELETE FROM profile_view_days WHERE profile_user_id='%s'" % uidSC)
            db.sql("DELETE FROM subscriptions WHERE user_id='%s'" % uidSC)
            db.sql("DELETE FROM pro_profiles WHERE user_id='%s'" % uidSC)
            db.sql("DELETE FROM sessions WHERE user_id='%s'" % uidSC)
            db.sql("DELETE FROM users WHERE id='%s'" % uidSC)
        except Exception:
            pass

    # ── #141: a realtor owns Junk It jobs like a homeowner does — the
    # create gate answers the photo rule (400), not a role refusal.
    uid141 = "smokejunk141-" + fx.run
    try:
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES ('%s','realtor','%s','x','y','Smoke 141 Realtor','active','2026-01-01T00:00:00.000Z')"
               % (uid141, uid141 + "@example.com"))
        db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
               "VALUES ('smoke141-sub-%s','%s','realtor_monthly','sub_1JunkIt141','active','2099-01-01T00:00:00.000Z','stripe')"
               % (fx.run, uid141))
        sess141 = _mint(db, fx, uid141, "item141")
        s, _, b, _ = api("POST", "/junk-it", sess=sess141, body={})
        check("#141 guard: realtor passes the Junk It create gate",
              s == 400, "got %d %s" % (s, str(b)[:120]))
        s, _, b, _ = api("GET", "/junk-it", sess=sess141)
        check("#141 guard: realtor reads their own Junk It list",
              s == 200 and isinstance(b.get("junk_it"), list), "got %d" % s)
    except Exception as e:
        check("#141 guards", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM sessions WHERE user_id='%s'" % uid141)
            db.sql("DELETE FROM subscriptions WHERE user_id='%s'" % uid141)
            db.sql("DELETE FROM users WHERE id='%s'" % uid141)
        except Exception:
            pass

    # ── #134: once a live quote exists, a project's category cannot
    # change under it (409) — but a title typo fix still saves (200).
    pid134 = "smoke134-proj-" + fx.run
    try:
        db.sql("INSERT INTO projects (id, owner_id, title, description, category, lat, lng, photo_keys, status, budget_min_cents, budget_max_cents) "
               "VALUES ('%s','%s','Smoke 134 job','desc','Plumbing',41.8,-71.4,'[]','quoted',10000,30000)" % (pid134, fx.home))
        db.sql("INSERT INTO quotes (id, project_id, pro_id, amount_cents, status) "
               "VALUES ('smoke134-quote-%s','%s','%s',20000,'sent')" % (fx.run, pid134, fx.pro))
        sess134 = _mint(db, fx, fx.home, "item134")
        s, _, b, _ = api("PATCH", "/projects/" + pid134, sess=sess134, body={"category": "Roofing"})
        check("#134 guard: category change under a live quote is refused",
              s == 409, "got %d %s" % (s, str(b)[:120]))
        s, _, b, _ = api("PATCH", "/projects/" + pid134, sess=sess134, body={"title": "Smoke 134 job (typo fixed)"})
        check("#134 guard: title edit still works on a quoted project",
              s == 200, "got %d %s" % (s, str(b)[:120]))
    except Exception as e:
        check("#134 guards", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM quotes WHERE project_id='%s'" % pid134)
            db.sql("DELETE FROM projects WHERE id='%s'" % pid134)
        except Exception:
            pass

    # ── Chat cluster: #158 inbox paging, #180 peer-card mark,
    # #165 counter-proposal honesty.
    uidCC = "smokechat-" + fx.run
    convCC1 = "smokechat-c1-" + fx.run
    convCC2 = "smokechat-c2-" + fx.run
    propCC = "smokechat-prop-" + fx.run
    try:
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES ('%s','realtor','%s','x','y','Smoke Chat Realtor','active','2026-01-01T00:00:00.000Z')"
               % (uidCC, uidCC + "@example.com"))
        # Stored status says approved; setup is incomplete (no
        # brokerage) — the chat mark must say NOT verified (#180).
        db.sql("INSERT INTO realtor_profiles (user_id, brokerage, areas_served, verified_status) "
               "VALUES ('%s','', '[\"Providence, RI\"]', 'approved')" % uidCC)
        db.sql("INSERT INTO conversations (id, participant_a, participant_b, last_message_at) "
               "VALUES ('%s','%s','%s','2026-12-01T00:00:00.000Z')" % (convCC1, fx.home, uidCC))
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES ('%s-pro','pro','%s','x','y','Smoke Chat Pro','active','2026-01-01T00:00:00.000Z')"
               % (uidCC, uidCC + "-pro@example.com"))
        db.sql("INSERT INTO conversations (id, participant_a, participant_b, last_message_at) "
               "VALUES ('%s','%s','%s','2026-12-10T00:00:00.000Z')" % (convCC2, fx.home, uidCC + "-pro"))
        home_sess = _mint(db, fx, fx.home, "item158")
        seen = []
        for off in range(8):
            s, _, b, _ = api("GET", "/conversations?limit=1&offset=%d" % off, sess=home_sess)
            if s != 200 or not b.get("conversations"):
                break
            seen.append(b["conversations"][0].get("id"))
        check("#158 guard: inbox pages reach past the first page",
              convCC1 in seen and convCC2 in seen and seen.index(convCC2) < seen.index(convCC1)
              and len(seen) == len(set(seen)),
              "seen=%s" % (seen,))
        s, _, b, _ = api("GET", "/conversations/" + convCC1 + "/peer", sess=home_sess)
        check("#180 guard: chat mark follows profile completeness, not the stored status",
              s == 200 and (b.get("user") or {}).get("is_verified") is False, "got %d %s" % (s, str(b)[:140]))
        import datetime as _dt
        start = (_dt.datetime.now(_dt.timezone.utc) + _dt.timedelta(days=7)).strftime("%Y-%m-%dT15:00:00.000Z")
        end = (_dt.datetime.now(_dt.timezone.utc) + _dt.timedelta(days=7)).strftime("%Y-%m-%dT16:00:00.000Z")
        db.sql("INSERT INTO appointment_proposals (id, conversation_id, proposed_by, proposed_to, starts_at, ends_at, status) "
               "VALUES ('%s','%s','%s','%s','%s','%s','pending')" % (propCC, convCC2, uidCC + "-pro", fx.home, start, end))
        body165 = {"starts_at": start, "ends_at": end}
        s, _, b, _ = api("POST", "/conversations/" + convCC2 + "/appointment-proposals/" + propCC + "/counter", sess=home_sess, body=body165)
        check("#165 guard: the first counter lands", s == 201, "got %d %s" % (s, str(b)[:120]))
        s, _, b, _ = api("POST", "/conversations/" + convCC2 + "/appointment-proposals/" + propCC + "/counter", sess=home_sess, body=body165)
        rows = db.sql("SELECT COUNT(*) AS n FROM appointment_proposals WHERE conversation_id='%s' AND status='pending'" % convCC2)
        n_pending = rows[0]["n"] if rows else -1
        check("#165 guard: a refused counter adds no row",
              s == 409 and n_pending == 1, "got %d pending=%s" % (s, n_pending))
    except Exception as e:
        check("chat cluster guards", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM appointment_proposals WHERE conversation_id IN ('%s','%s')" % (convCC1, convCC2))
            db.sql("DELETE FROM conversations WHERE id IN ('%s','%s')" % (convCC1, convCC2))
            db.sql("DELETE FROM realtor_profiles WHERE user_id='%s'" % uidCC)
            db.sql("DELETE FROM users WHERE id IN ('%s','%s')" % (uidCC, uidCC + "-pro"))
        except Exception:
            pass

    # ── Deals cluster: portal window (#187), sticky visibility
    # (#189), validate-before-write (#204), two-way deadline link
    # (#206), double review (#207), inspection doors (#210).
    txD = "smokedeals-tx-" + fx.run
    txOld = "smokedeals-old-" + fx.run
    uidD = "smokedeals-" + fx.run
    reqD = "smokedeals-req-" + fx.run
    try:
        import datetime as _dt
        old = (_dt.datetime.now(_dt.timezone.utc) - _dt.timedelta(days=40)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        rsess = _mint(db, fx, fx.realtor, "deals-realtor")
        db.sql("INSERT INTO transactions (id, realtor_id, property_address, status, status_changed_at) "
               "VALUES ('%s','%s','1 Deals Way','closed','%s')" % (txOld, fx.realtor, old))
        db.sql("INSERT INTO portal_tokens (id, transaction_id, token_hash, expires_at) "
               "VALUES ('smokedeals-pt-%s','%s','smokedeals-hash','2099-01-01T00:00:00.000Z')" % (fx.run, txOld))
        s, _, b, _ = api("POST", "/transactions/" + txOld + "/portal-link", sess=rsess, body={})
        check("#187 guard: no new link for a deal ended over 30 days ago", s == 409, "got %d %s" % (s, str(b)[:120]))
        s, _, b, _ = api("GET", "/transactions/" + txOld + "/portal-preview", sess=rsess)
        check("#187 guard: preview stops claiming an active link for it",
              s == 200 and b.get("has_active_link") is False, "got %d %s" % (s, str(b)[:120]))
        db.sql("INSERT INTO transactions (id, realtor_id, property_address, status) "
               "VALUES ('%s','%s','2 Deals Way','active')" % (txD, fx.realtor))
        s, _, b, _ = api("PATCH", "/transactions/" + txD, sess=rsess, body={"property_address": "99 Changed St", "status": "bogus"})
        rows = db.sql("SELECT property_address FROM transactions WHERE id='%s'" % txD)
        check("#204 guard: a bad status refuses the whole deal save",
              s == 400 and rows and rows[0]["property_address"] == "2 Deals Way", "got %d %s" % (s, rows))
        db.sql("INSERT INTO deadlines (id, transaction_id, kind, due_at) VALUES ('smokedeals-dl-%s','%s','inspection','2027-02-01')" % (fx.run, txD))
        db.sql("INSERT INTO checklist_items (id, transaction_id, label, kind) VALUES ('smokedeals-ci-%s','%s','Book inspection','inspection')" % (fx.run, txD))
        s, _, b, _ = api("POST", "/transactions/" + txD + "/deadlines", sess=rsess, body={"toggle_id": "smokedeals-dl-" + fx.run, "done": True})
        rows = db.sql("SELECT is_complete FROM checklist_items WHERE id='smokedeals-ci-%s'" % fx.run)
        done_val = rows[0]["is_complete"] if rows else -1
        s2, _, b2, _ = api("POST", "/transactions/" + txD + "/deadlines", sess=rsess, body={"toggle_id": "smokedeals-dl-" + fx.run, "done": False})
        rows = db.sql("SELECT is_complete FROM checklist_items WHERE id='smokedeals-ci-%s'" % fx.run)
        open_val = rows[0]["is_complete"] if rows else -1
        check("#206 guard: deadline toggle completes AND reopens its checklist steps",
              s == 200 and done_val == 1 and s2 == 200 and open_val == 0,
              "done->%s reopen->%s" % (done_val, open_val))
        s, _, b, _ = api("POST", "/transactions/" + txD + "/inspection-items", sess=rsess, body={"finding": "Smoke crack", "severity": "minor"})
        item_id = b.get("id") if s == 201 else None
        s2, _, b2, _ = api("PATCH", "/transactions/" + txD + "/inspection-items/" + str(item_id), sess=rsess, body={"status": "resolved"}) if item_id else (0, None, {}, None)
        s3, _, b3, _ = api("DELETE", "/transactions/" + txD + "/inspection-items/" + str(item_id), sess=rsess) if item_id else (0, None, {}, None)
        check("#210 guard: inspection finding can be marked fixed and deleted",
              bool(item_id) and s2 == 200 and s3 == 200, "create=%d patch=%d delete=%d" % (s, s2, s3))
        hsess = _mint(db, fx, fx.home, "deals-home")
        db.sql("INSERT INTO realtor_consult_requests (id, realtor_id, homeowner_id, status, requested_at, homeowner_confirmed_at, realtor_confirmed_at) "
               "VALUES ('%s','%s','%s','accepted','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')" % (reqD, fx.realtor, fx.home))
        s, _, b, _ = api("POST", "/realtor-requests/" + reqD + "/review", sess=hsess, body={"rating": 5, "comment": "Smoke great"})
        s2, _, b2, _ = api("POST", "/realtor-requests/" + reqD + "/review", sess=hsess, body={"rating": 5, "comment": "Smoke again"})
        check("#207 guard: a second review is the friendly refusal, not a 500",
              s == 201 and s2 == 409, "got %d then %d" % (s, s2))
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES ('%s','realtor','%s','x','y','Smoke Deals Realtor','active','2026-01-01T00:00:00.000Z')"
               % (uidD, uidD + "@example.com"))
        db.sql("INSERT INTO realtor_profiles (user_id, brokerage, areas_served, visibility) VALUES ('%s','','[]','hidden')" % uidD)
        db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
               "VALUES ('smokedeals-sub-%s','%s','realtor_monthly','sub_1Deals189','active','2099-01-01T00:00:00.000Z','stripe')"
               % (fx.run, uidD))
        dsess = _mint(db, fx, uidD, "deals-189")
        s, _, b, _ = api("PUT", "/me/realtor-profile/visibility", sess=dsess, body={"visibility": "hidden"})
        s2, _, b2, _ = api("PATCH", "/me/realtor-profile", sess=dsess, body={"brokerage": "Smoke Realty", "areas_served": ["Providence, RI"]})
        rows = db.sql("SELECT visibility FROM realtor_profiles WHERE user_id='%s'" % uidD)
        check("#189 guard: an explicit Hidden choice survives the completing save",
              s == 200 and s2 == 200 and rows and rows[0]["visibility"] == "hidden",
              "put=%d patch=%d vis=%s" % (s, s2, rows))
    except Exception as e:
        check("deals cluster guards", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM realtor_reviews WHERE request_id='%s'" % reqD)
            db.sql("DELETE FROM realtor_consult_requests WHERE id='%s'" % reqD)
            db.sql("DELETE FROM inspection_items WHERE transaction_id IN ('%s','%s')" % (txD, txOld))
            db.sql("DELETE FROM checklist_items WHERE transaction_id IN ('%s','%s')" % (txD, txOld))
            db.sql("DELETE FROM deadlines WHERE transaction_id IN ('%s','%s')" % (txD, txOld))
            db.sql("DELETE FROM portal_tokens WHERE transaction_id IN ('%s','%s')" % (txD, txOld))
            db.sql("DELETE FROM transactions WHERE id IN ('%s','%s')" % (txD, txOld))
            db.sql("DELETE FROM subscriptions WHERE user_id='%s'" % uidD)
            db.sql("DELETE FROM realtor_profiles WHERE user_id='%s'" % uidD)
            db.sql("DELETE FROM sessions WHERE user_id='%s'" % uidD)
            db.sql("DELETE FROM users WHERE id='%s'" % uidD)
        except Exception:
            pass

    # ── #105: anonymous directory answers are cached for 60s in the
    # isolate (launch-prep caching); a request presenting a session
    # token never reads or fills the cache. The smoke105 query param
    # makes the cache key unique to this run.
    try:
        q105 = "/directory/realtors?limit=1&offset=0&smoke105=" + fx.run
        # The cache is per-isolate and a colo runs several isolates, so
        # consecutive reads do not always land in the same one: across
        # up to 6 anonymous repeats at least one must be a hit, every
        # body must be identical, and the first read must be a miss or
        # a hit (never an error).
        tries105 = [api("GET", q105) for _ in range(6)]
        marks105 = [t[1].get("x-directory-cache") for t in tries105]
        bodies105 = [t[2] for t in tries105]
        check("#105 guard: repeat anonymous directory read is a cache hit",
              all(t[0] == 200 for t in tries105)
              and "hit" in marks105
              and all(m in ("miss", "hit") for m in marks105)
              and all(b == bodies105[0] for b in bodies105),
              "marks=%s" % (marks105,))
        sess105 = _mint(db, fx, fx.home, "item105-home")
        s3, h3, b3, _ = api("GET", q105, sess=sess105)
        check("#105 guard: a signed-in directory read skips the cache",
              s3 == 200 and "x-directory-cache" not in h3,
              "header=%s" % h3.get("x-directory-cache"))
    except Exception as e:
        check("#105 guard: directory cache", False, str(e)[:200])

    # ── #77 stage-2 guard: style-src carries no 'unsafe-inline' (the
    # site build externalizes every inline <style> block into
    # /_astro/inline-*.css files), the style-src-attr carve-out for
    # React style attributes is present, no served page still carries
    # a <style> element, and a linked inline stylesheet really loads.
    try:
        problems77b = []
        csp77b = ""
        first_css77b = None
        for path77b in ("/", "/pricing", "/about"):
            s77b, h77b, raw77b, _ = http("GET", ORIGIN + path77b, follow=True)
            if s77b != 200:
                problems77b.append("%s status %d" % (path77b, s77b))
                continue
            csp77b = h77b.get("content-security-policy") or csp77b
            html77b = raw77b.decode("utf-8", "replace")
            if "<style" in html77b:
                problems77b.append("%s still serves a <style> element" % path77b)
            m77b = re.search(r'href="(/_astro/inline-[0-9a-f]+\.css)"', html77b)
            if m77b and first_css77b is None:
                first_css77b = m77b.group(1)
        style_part77b = csp77b.split("style-src ", 1)[1].split(";", 1)[0] if "style-src " in csp77b else ""
        check("#77 stage-2 guard: style-src has no unsafe-inline, attr carve-out present",
              "'unsafe-inline'" not in style_part77b
              and "style-src-attr 'unsafe-inline'" in csp77b,
              "style-src=%s" % style_part77b[:80])
        check("#77 stage-2 guard: no <style> elements on key pages",
              not problems77b, "; ".join(problems77b)[:200])
        if first_css77b:
            sc77b, _, rawc77b, _ = http("GET", ORIGIN + first_css77b, follow=True)
            check("#77 stage-2 guard: externalized stylesheet loads",
                  sc77b == 200 and b"{" in rawc77b, "%s -> %d" % (first_css77b, sc77b))
        else:
            check("#77 stage-2 guard: externalized stylesheet loads", False, "no inline-*.css link found")
    except Exception as e:
        check("#77 stage-2 guard: style externalization", False, str(e)[:200])

    # ── #64: sign-in lockout (Gabriel ruled Dec 19 2026) — after 10
    # wrong-password tries inside 15 minutes the account locks for 15
    # minutes and even the correct password is refused. The guard seeds
    # the failure counter in D1 (the harness style) so the run does not
    # need 10 real tries against the per-IP login limiter; the counting
    # itself is pinned by worker unit tests. Expiry is proven by reading
    # the lock row's reset_at (≈15 min out) and then moving that row
    # into the past — the door must reopen.
    try:
        uid64 = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/lock64"))
        email64 = "smoke-lock64-" + fx.run + "@example.invalid"
        pw64 = "Lock64!" + secrets.token_urlsafe(12)
        salt64 = secrets.token_hex(16)
        hash64 = hashlib.pbkdf2_hmac("sha256", pw64.encode(), bytes.fromhex(salt64), 100000, dklen=32).hex()
        now64 = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES ('%s','homeowner','%s','%s','%s','Smoke Lock64','active','%s')" % (uid64, email64, hash64, salt64, now64))
        # Two real wrong tries land in the counter.
        sw = 0
        for _ in range(2):
            sw, _, bw, _ = api("POST", "/auth/login", body={"email": email64, "password": "Wrong!" + pw64})
        rows64 = db.sql("SELECT count FROM rate_limit_buckets WHERE id='login-fail:%s'" % email64)
        check("#64 guard: wrong tries are counted per account",
              sw == 401 and rows64 and int(rows64[0]["count"]) == 2,
              "status=%s rows=%s" % (sw, rows64))
        # Seed the counter at 9 and land the 10th real miss: the lock arms.
        db.sql("UPDATE rate_limit_buckets SET count=9 WHERE id='login-fail:%s'" % email64)
        sw, _, bw, _ = api("POST", "/auth/login", body={"email": email64, "password": "Wrong!" + pw64})
        lock64 = db.sql("SELECT reset_at FROM rate_limit_buckets WHERE id='login-lock:%s'" % email64)
        remain64 = (int(lock64[0]["reset_at"]) - int(time.time() * 1000)) if lock64 else 0
        check("#64 guard: the 10th miss arms a ~15-minute lock",
              sw == 401 and bool(lock64) and 10 * 60 * 1000 < remain64 <= 15 * 60 * 1000 + 5000,
              "status=%s remain_ms=%s" % (sw, remain64))
        # The correct password is refused while locked.
        sl, _, bl, _ = api("POST", "/auth/login", body={"email": email64, "password": pw64})
        check("#64 guard: correct password refused during the lock",
              sl == 429 and (bl or {}).get("code") == "account_locked",
              "got %d %s" % (sl, str(bl)[:120]))
        # Another account is untouched by the lock.
        so, _, bo, _ = api("POST", "/auth/login", body={"email": fx.email, "password": fx.password})
        check("#64 guard: other accounts still sign in", so == 200, "got %d" % so)
        # Move the lock row into the past: the door reopens and a good
        # sign-in clears the counters.
        db.sql("UPDATE rate_limit_buckets SET reset_at=%d WHERE id='login-lock:%s'" % (int(time.time() * 1000) - 1000, email64))
        se, _, be, _ = api("POST", "/auth/login", body={"email": email64, "password": pw64})
        left64 = db.sql("SELECT COUNT(*) AS n FROM rate_limit_buckets WHERE id IN ('login-fail:%s','login-lock:%s')" % (email64, email64))
        check("#64 guard: expired lock reopens and success clears the counters",
              se == 200 and left64 and int(left64[0]["n"]) == 0,
              "status=%s left=%s" % (se, left64))
    except Exception as e:
        check("#64 guard: sign-in lockout", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM rate_limit_buckets WHERE id IN ('login-fail:%s','login-lock:%s')" % (email64, email64))
            db.sql("DELETE FROM sessions WHERE user_id='%s'" % uid64)
            db.sql("DELETE FROM users WHERE id='%s'" % uid64)
        except Exception:
            pass

    # ── #69: daily cap on DISTINCT outside email addresses for branded
    # document sends (Gabriel ruled Dec 19 2026) — 50 different addresses
    # per Pro per day; a repeat address does not count again. The guard
    # seeds 49 of today's rows in D1, then sends through the real door:
    # the 50th new address goes out, the 51st is refused, and a repeat
    # of an address already counted today still goes out.
    try:
        day69 = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        sess69 = _mint(db, fx, fx.pro, "item69-pro")
        for i in range(1, 50):
            db.sql("INSERT OR IGNORE INTO doc_send_recipients (pro_id, recipient_email, day) "
                   "VALUES ('%s','smoke69-%s-r%02d@example.invalid','%s')" % (fx.pro, fx.run, i, day69))

        def send69(addr):
            sc, _, bc, _ = api("POST", "/documents", sess=sess69, body={
                "kind": "invoice", "customer_email": addr, "title": "Smoke #69",
                "items": [{"description": "Check", "quantity": 1, "unit_price_cents": 100}]})
            did = (bc or {}).get("document", {}).get("id")
            if sc != 201 or not did:
                return sc, bc
            ss, _, bs, _ = api("POST", "/documents/" + did + "/send", sess=sess69, body={})
            return ss, bs

        s50, b50 = send69("smoke69-%s-r50@example.invalid" % fx.run)
        check("#69 guard: the 50th distinct outside address sends",
              s50 == 200, "got %s %s" % (s50, str(b50)[:120]))
        s51, b51 = send69("smoke69-%s-r51@example.invalid" % fx.run)
        check("#69 guard: the 51st distinct outside address is refused",
              s51 == 429 and (b51 or {}).get("code") == "doc_send_daily_cap",
              "got %s %s" % (s51, str(b51)[:120]))
        s1b, b1b = send69("smoke69-%s-r01@example.invalid" % fx.run)
        check("#69 guard: a repeat address already counted today still sends",
              s1b == 200, "got %s %s" % (s1b, str(b1b)[:120]))
    except Exception as e:
        check("#69 guard: daily distinct doc-send cap", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM document_items WHERE document_id IN "
                   "(SELECT id FROM documents WHERE pro_id='%s' AND title='Smoke #69')" % fx.pro)
            db.sql("DELETE FROM documents WHERE pro_id='%s' AND title='Smoke #69'" % fx.pro)
            db.sql("DELETE FROM doc_send_recipients WHERE pro_id='%s' AND day='%s'" % (fx.pro, day69))
            left69 = db.sql("SELECT (SELECT COUNT(*) FROM doc_send_recipients WHERE pro_id='%s' AND day='%s') AS recips, "
                            "(SELECT COUNT(*) FROM documents WHERE pro_id='%s' AND title='Smoke #69') AS docs" % (fx.pro, day69, fx.pro))
            n69 = left69[0] if left69 else {}
            check("#69 guard: cleanup verified (recipients + documents gone)",
                  int(n69.get("recips") or 0) == 0 and int(n69.get("docs") or 0) == 0,
                  "left=%s" % n69)
        except Exception:
            pass

    # ── #243: payout destination freeze (Gabriel ruled Dec 19 2026) —
    # a resumed affiliate payout must pay the Connect account it
    # started with. The money-moving proof lives in the worker unit
    # tests (the Stripe layer is stubbed there and the transfer
    # destination is asserted); live Stripe rails cannot be exercised
    # from smoke, so this guard pins the live half: the freeze column
    # exists, and a processing payout stamped with account A keeps
    # that exact stamp (and its processing state) after a resume
    # attempt by a rep whose current account is now B — the door must
    # refuse at the Connect check and never rewrite the stamp.
    try:
        cols243 = db.sql("SELECT name FROM pragma_table_info('representative_payouts') WHERE name='destination_account_id'")
        check("#243 guard: destination freeze column is live",
              bool(cols243), "cols=%s" % (cols243,))
        uid243 = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/freeze243"))
        email243 = "smoke-243-" + fx.run + "@example.invalid"
        po243 = "po-smoke243-" + fx.run
        now243 = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES ('%s','representative','%s','x','x','Smoke Freeze243','active','%s')" % (uid243, email243, now243))
        db.sql("INSERT INTO representatives (user_id, referral_code, status, payouts_enabled, stripe_connect_account_id, stripe_connect_onboarded_at) "
               "VALUES ('%s','SMK243%s','active',1,'acct_smoke243b','%s')" % (uid243, fx.run.replace("-", "")[:10].upper(), now243))
        db.sql("INSERT INTO representative_payouts (id, representative_id, amount_cents, commission_count, status, period_key, stripe_transfer_id, destination_account_id, submitted_at) "
               "VALUES ('%s','%s',1500,1,'processing','manual:%s','tr_smoke243','acct_smoke243a','%s')" % (po243, uid243, po243, now243))
        db.sql("INSERT INTO representative_commissions (id, representative_id, service_provider_id, stripe_invoice_id, amount_cents, platform_amount_cents, status, payout_id) "
               "VALUES ('c-smoke243-%s','%s','%s','in_smoke243-%s',1500,0,'processing','%s')" % (fx.run, uid243, fx.pro, fx.run, po243))
        sess243 = _mint(db, fx, uid243, "item243-rep")
        sw243, _, bw243, _ = api("POST", "/representative/withdraw", sess=sess243, body={})
        rows243 = db.sql("SELECT status, destination_account_id FROM representative_payouts WHERE id='%s'" % po243)
        check("#243 guard: a failed resume never rewrites the frozen destination",
              sw243 >= 400 and rows243 and rows243[0]["status"] == "processing"
              and rows243[0]["destination_account_id"] == "acct_smoke243a",
              "status=%s rows=%s" % (sw243, rows243))
    except Exception as e:
        check("#243 guard: payout destination freeze", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM representative_commissions WHERE representative_id='%s'" % uid243)
            db.sql("DELETE FROM representative_payouts WHERE representative_id='%s'" % uid243)
            db.sql("DELETE FROM representatives WHERE user_id='%s'" % uid243)
            db.sql("DELETE FROM sessions WHERE user_id='%s'" % uid243)
            db.sql("DELETE FROM users WHERE id='%s'" % uid243)
            left243 = db.sql("SELECT (SELECT COUNT(*) FROM representative_payouts WHERE representative_id='%s') AS pos, "
                             "(SELECT COUNT(*) FROM users WHERE id='%s') AS us" % (uid243, uid243))
            n243 = left243[0] if left243 else {}
            check("#243 guard: cleanup verified (payout + rep gone)",
                  int(n243.get("pos") or 0) == 0 and int(n243.get("us") or 0) == 0,
                  "left=%s" % n243)
        except Exception:
            pass
    # ── Guard: #249 (Dec 19 2026, decisions line) ────────────────────
    # The manual 'homeowner plus' admin grant is removed (Gabriel ruled
    # Dec 19): homeowners are free. Granting any plan to a homeowner is
    # refused, homeowner_plus is not a settable plan for anyone, no
    # subscription row appears, and public plan reads still work.
    try:
        sess249 = _mint(db, fx, fx.admin, "item249-admin")
        before249 = db.sql("SELECT COUNT(*) AS n FROM subscriptions WHERE user_id='%s'" % fx.home)
        n_before249 = int((before249[0] or {}).get("n") or 0) if before249 else 0
        s1, _, b1, _ = api("POST", "/admin/subscriptions/%s/grant" % fx.home,
                           sess=sess249, body={"plan": "homeowner_plus", "days": 365})
        s2, _, b2, _ = api("POST", "/admin/subscriptions/%s/grant" % fx.home,
                           sess=sess249, body={"days": 365})
        check("#249 guard: admin grant to a homeowner is refused (named plan and default)",
              s1 == 400 and s2 == 400,
              "named %d, default %d" % (s1, s2))
        s3, _, b3, _ = api("POST", "/admin/subscriptions/%s/change-plan" % fx.pro,
                           sess=sess249, body={"plan": "homeowner_plus"})
        check("#249 guard: homeowner_plus is not a settable plan for anyone",
              s3 == 400, "change-plan %d" % s3)
        s4, _, b4, _ = api("GET", "/plans")
        plans249 = (b4 or {}).get("plans") or {}
        keys249 = list(plans249.keys()) if isinstance(plans249, dict) else []
        check("#249 guard: public plan list still reads, pro plans present, homeowner_plus absent",
              s4 == 200 and "pro_monthly" in keys249 and "homeowner_plus" not in keys249,
              "status=%d keys=%s" % (s4, keys249))
        after249 = db.sql("SELECT COUNT(*) AS n FROM subscriptions WHERE user_id='%s'" % fx.home)
        n_after249 = int((after249[0] or {}).get("n") or 0) if after249 else 0
        check("#249 guard: no subscription row was created for the homeowner",
              n_after249 == n_before249, "before=%d after=%d" % (n_before249, n_after249))
    except Exception as e:
        check("#249 guard: homeowner grant removal", False, str(e)[:200])
    # ── Guard: #135 (Dec 19 2026, Gabriel's ruling) ─────────────────
    # Projects close 30 days after posting (the owner is warned at
    # day 27 by the hourly job — claim + close are unit-tested; here
    # the live read/door behavior is proven); a sent quote stays
    # acceptable for 14 days. Rows are planted with backdated
    # created_at (the #15/#122 trick) and read through the live API.
    try:
        sess135h = _mint(db, fx, fx.home, "item135-home")
        sess135p = _mint(db, fx, fx.pro, "item135-pro")
        p_fresh = "smoke135-pf-" + fx.run
        p_qold = "smoke135-pq-" + fx.run
        p_old = "smoke135-po-" + fx.run
        p_booked = "smoke135-pb-" + fx.run
        q_fresh = "smoke135-qf-" + fx.run
        q_old = "smoke135-qo-" + fx.run
        fmt135 = "%Y-%m-%dT%H:%M:%S.000Z"
        now135 = datetime.now(timezone.utc)
        ts_now = now135.strftime(fmt135)
        ts_15d = (now135 - timedelta(days=15)).strftime(fmt135)
        ts_31d = (now135 - timedelta(days=31)).strftime(fmt135)
        ts_40d = (now135 - timedelta(days=40)).strftime(fmt135)
        proj135 = ("INSERT INTO projects (id, owner_id, title, description, category, lat, lng, photo_keys, status, created_at, updated_at) "
                   "VALUES ('%s','%s','%s','zzq','Plumbing',64.8378,-147.7164,'[]','%s','%s','%s')")
        db.sql(proj135 % (p_fresh, fx.home, "Smoke 135 fresh", "open", ts_now, ts_now))
        db.sql(proj135 % (p_qold, fx.home, "Smoke 135 quote-old", "open", ts_now, ts_now))
        db.sql(proj135 % (p_old, fx.home, "Smoke 135 old", "open", ts_31d, ts_31d))
        db.sql(proj135 % (p_booked, fx.home, "Smoke 135 booked", "booked", ts_40d, ts_40d))
        db.sql("INSERT INTO quotes (id, project_id, pro_id, amount_cents, message, available_dates, status, created_at, updated_at) "
               "VALUES ('%s','%s','%s',5000,'smoke 135','[]','sent','%s','%s')" % (q_fresh, p_fresh, fx.pro, ts_now, ts_now))
        db.sql("INSERT INTO quotes (id, project_id, pro_id, amount_cents, message, available_dates, status, created_at, updated_at) "
               "VALUES ('%s','%s','%s',6000,'smoke 135 old','[]','sent','%s','%s')" % (q_old, p_qold, fx.pro, ts_15d, ts_15d))
        # Fresh project: payload carries the 30-day expiry, not expired.
        s, _, b, _ = api("GET", "/projects/" + p_fresh, sess=sess135h)
        proj = (b or {}).get("project") or {}
        exp_at = proj.get("expires_at") or ""
        try:
            exp_dt = datetime.strptime(exp_at, fmt135).replace(tzinfo=timezone.utc)
            exp_days = (exp_dt - now135).total_seconds() / 86400.0
        except Exception:
            exp_days = -1
        check("#135 guard: fresh project carries expires_at ~30d out, expired=false, days_left 29-30",
              s == 200 and 29.0 <= exp_days <= 30.1 and proj.get("expired") is False
              and proj.get("days_left") in (29, 30),
              "status=%d exp=%s days=%s dl=%s" % (s, exp_at, exp_days, proj.get("days_left")))
        # A 15-day-old sent quote reads expired, and accepting it is refused.
        s, _, b, _ = api("GET", "/projects/" + p_qold + "/quotes", sess=sess135h)
        rows135 = (b or {}).get("quotes") or []
        row_qold = next((r for r in rows135 if r.get("id") == q_old), {})
        check("#135 guard: 15-day-old sent quote reads status 'expired'",
              s == 200 and row_qold.get("status") == "expired",
              "status=%d quote_status=%s" % (s, row_qold.get("status")))
        s, _, b, _ = api("POST", "/quotes/" + q_old + "/accept", sess=sess135h, body={"undated": True})
        err_old = str((b or {}).get("error") or "")
        check("#135 guard: accepting an expired quote is refused with the plain message",
              s == 409 and "expired" in err_old.lower(),
              "status=%d err=%s" % (s, err_old))
        # A fresh quote still accepts fine (books the job).
        s, _, b, _ = api("POST", "/quotes/" + q_fresh + "/accept", sess=sess135h, body={"undated": True})
        check("#135 guard: a quote inside its 14 days accepts and books",
              s == 200 and (b or {}).get("ok") is True and bool((b or {}).get("booking_id")),
              "status=%d body=%s" % (s, str(b)[:120]))
        # A 31-day-old project reads expired and refuses new quotes.
        s, _, b, _ = api("GET", "/projects/" + p_old, sess=sess135h)
        proj_old = (b or {}).get("project") or {}
        check("#135 guard: 31-day-old project reads expired=true",
              s == 200 and proj_old.get("expired") is True,
              "status=%d expired=%s" % (s, proj_old.get("expired")))
        s, _, b, _ = api("POST", "/projects/" + p_old + "/quotes", sess=sess135p, body={"amount_cents": 5000})
        err_po = str((b or {}).get("error") or "")
        check("#135 guard: quoting an expired project is refused (409)",
              s == 409 and ("expired" in err_po.lower() or "no longer accepting" in err_po.lower()),
              "status=%d err=%s" % (s, err_po))
        # Hired work is never expiry-touched, however old it is.
        s, _, b, _ = api("GET", "/projects/" + p_booked, sess=sess135h)
        proj_bk = (b or {}).get("project") or {}
        rows_bk = db.sql("SELECT status, expired_at FROM projects WHERE id='%s'" % p_booked)
        bk = rows_bk[0] if rows_bk else {}
        check("#135 guard: a 40-day-old BOOKED project is untouched (not expired, still booked)",
              s == 200 and proj_bk.get("expired") is False and proj_bk.get("status") == "booked"
              and bk.get("status") == "booked" and not bk.get("expired_at"),
              "api=%d expired=%s row=%s" % (s, proj_bk.get("expired"), bk))
    except Exception as e:
        check("#135 guard: project/quote expiry", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM bookings WHERE source_id IN ('%s','%s')" % (q_fresh, q_old))
            db.sql("DELETE FROM conversations WHERE project_id IN ('%s','%s','%s','%s')" % (p_fresh, p_qold, p_old, p_booked))
            db.sql("DELETE FROM quotes WHERE id IN ('%s','%s')" % (q_fresh, q_old))
            db.sql("DELETE FROM projects WHERE id IN ('%s','%s','%s','%s')" % (p_fresh, p_qold, p_old, p_booked))
        except Exception:
            pass
    # ── Guard: #245 + #263 (Dec 19 2026, Gabriel-approved wording) ──
    # Terms/Privacy wording now matches the code: payment-at-signup hold
    # (no account until payment completes), no free trials ever, public
    # location is the ZIP/city center only, security/analytics records
    # pruned at 90 days, no Face ID sentence (the app lock is off), and
    # the Terms carry no hand-typed prices. FAQ trial lines end with
    # "There is no free trial." Legal text renders client-side, so it
    # is proven in the built bundles; the /faq shell points carry the
    # answers server-side as well.
    try:
        s, _, raw, _ = http("GET", ORIGIN + "/faq", follow=True)
        faq_html = raw.decode("utf-8", "replace")
        check("#245 guard: /faq shell shows 'There is no free trial.' in all three fixed answers",
              s == 200 and faq_html.count("There is no free trial.") >= 3,
              "status=%d count=%d" % (s, faq_html.count("There is no free trial.")))
        check("#245 guard: /faq shell has no stale trial promises left",
              "A free trial is included only when" not in faq_html
              and "A free trial appears only when" not in faq_html,
              "stale trial sentence still in /faq shell")
        _scan_bundles.last_prio = []
        pos245 = _scan_bundles(http, ORIGIN, [
            "nothing is created and nothing is charged.".encode("utf-8"),
            "WorkinPros does not offer free trials.".encode("utf-8"),
            "The price is the one shown to you at signup and before each renewal.".encode("utf-8"),
            "deleted automatically once they are 90 days old.".encode("utf-8"),
            "never a street address.".encode("utf-8"),
            "{proPrice} a month or {proAnnual} a year".encode("utf-8"),
            "December 19, 2026".encode("utf-8"),
        ], ["LegalPages", "legalDocuments", "BlogPage"])
        check("#245/#263 guard: new Terms/Privacy wording + live-price placeholders are in the built bundles",
              all(pos245.values()),
              str({k.decode("utf-8", "replace"): v for k, v in pos245.items()})
              + " prio=" + "; ".join(_scan_bundles.last_prio))
        _scan_bundles.last_prio = []
        neg245 = _scan_bundles(http, ORIGIN, [
            b"portal may be created",
            b"current listed Pro prices",
            b"current listed Realtor price",
            b"precise enough to indicate a street-level location",
            b"does not receive your face or biometric template",
            b"No free trial is included unless",
            b"A free trial is included only when that plan shows one",
            b"A free trial appears only when the plan shows one",
        ], ["LegalPages", "legalDocuments", "FaqPage"])
        check("#245/#263 guard: superseded wording is gone from the built bundles",
              not any(neg245.values()),
              str({k.decode("utf-8", "replace"): v for k, v in neg245.items()})
              + " prio=" + "; ".join(_scan_bundles.last_prio))
    except Exception as e:
        check("#245/#263 guard: legal + FAQ wording", False, str(e)[:200])

    # ── #140: editable repost — an expired Junk It job reposted WITH
    # field overrides lands the edited values on the fresh job, and the
    # one-repost gate still rules (a second repost is refused).
    jid140 = "smoke140-job-" + fx.run
    mid140 = "smoke140-media-" + fx.run
    new140 = None
    try:
        db.sql("INSERT INTO media (id, key, owner_id, mime, purpose) "
               "VALUES ('%s','junk_it/%s.jpg','%s','image/jpeg','junk_it')"
               % (mid140, fx.run, fx.home))
        db.sql("INSERT INTO junk_it_requests (id, owner_id, status, description, photo_keys, address, lat, lng, access, stairs, heavy, quantity, pickup_zip, urgency, expires_at) "
               "VALUES ('%s','%s','expired','Smoke 140 old couch','[\"junk_it/%s.jpg\"]','12 Main St, Providence, RI 02903',41.82,-71.41,'[\"garage\"]',1,1,'One couch','02903','flexible','2026-12-01T00:00:00.000Z')"
               % (jid140, fx.home, fx.run))
        sess140 = _mint(db, fx, fx.home, "item140")
        s, _, b, _ = api("POST", "/junk-it/" + jid140 + "/repost", sess=sess140,
                         body={"description": "Smoke 140 edited fridge", "quantity": "One fridge", "urgency": "asap"})
        new140 = (b.get("junk_it") or {}).get("id")
        check("#140 guard: edited repost is accepted", s == 201 and bool(new140),
              "got %d %s" % (s, str(b)[:120]))
        rows = db.sql("SELECT description, quantity, urgency, pickup_zip, status FROM junk_it_requests WHERE id='%s'" % new140) if new140 else []
        r0 = rows[0] if rows else {}
        check("#140 guard: the fresh job carries the edited values",
              r0.get("description") == "Smoke 140 edited fridge" and r0.get("quantity") == "One fridge"
              and r0.get("urgency") == "asap" and r0.get("pickup_zip") == "02903" and r0.get("status") == "active",
              "row=%s" % (r0,))
        s, _, b, _ = api("POST", "/junk-it/" + jid140 + "/repost", sess=sess140, body={"description": "Smoke 140 again"})
        check("#140 guard: a second repost of the same job is refused",
              s == 409, "got %d" % s)
    except Exception as e:
        check("#140 guards", False, str(e)[:200])
    finally:
        try:
            if new140:
                db.sql("DELETE FROM notifications WHERE user_id='%s' AND json_extract(payload,'$.junk_it_id')='%s'" % (fx.home, new140))
                db.sql("DELETE FROM junk_it_requests WHERE id='%s'" % new140)
            db.sql("DELETE FROM junk_it_requests WHERE id='%s'" % jid140)
            db.sql("DELETE FROM media WHERE id='%s'" % mid140)
        except Exception:
            pass

    # ── Google Android vars (Dec 19 2026): assetlinks.json must claim
    # the Android app with the Play App Signing SHA-256, so Android App
    # Links open the app. GOOGLE_ANDROID_CLIENT_ID rode the same ship;
    # its effect sits inside Google sign-in, not visible to this suite.
    try:
        s, _, raw, _ = http("GET", ORIGIN + "/.well-known/assetlinks.json", follow=True)
        links = json.loads(raw.decode("utf-8", "replace")) if raw else []
        fps = []
        for entry in (links if isinstance(links, list) else []):
            tgt = entry.get("target") or {}
            if tgt.get("package_name") == "com.workinpros.app":
                fps = tgt.get("sha256_cert_fingerprints") or []
        check("google-android guard: assetlinks.json claims com.workinpros.app with the Play signing SHA-256",
              s == 200 and "46:4B:73:0F:FD:66:79:58:42:20:93:1D:33:EA:E7:FE:AB:4B:9D:79:FB:80:BA:19:56:A3:4D:6A:42:1D:54:C7" in fps,
              "status=%d fps=%s" % (s, fps))
    except Exception as e:
        check("google-android guard: assetlinks.json", False, str(e)[:200])

    # ── Admin-cleanup guards (Dec 22 2026, Gabriel-approved pass) ────
    # The live admin showed three different totals for the same facts
    # (users 219 vs 229, active subs 62 vs 61 vs 63, affiliates 18 vs
    # an empty list). Root cause: every page counted its own way. The
    # fix made ONE definition per fact; these guards recompute the
    # truth straight from D1 and compare every admin surface to it.
    # Synthetic rows only (one owner-admin + one contact submission +
    # one message thread), all deleted and verified below.
    ac_admin = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/admincleanup-admin"))
    ac_contact = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/admincleanup-contact"))
    ac_conv = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/admincleanup-conv"))
    ac_msg = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/admincleanup-msg"))
    ac_marker = "ZzqAC" + fx.run
    try:
        salt = secrets.token_hex(16)
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status) "
               "VALUES ('%s','admin','smoke-ac-admin-%s@example.invalid','%s','%s','Smoke AC Admin','active')"
               % (ac_admin, fx.run, hashlib.sha256(secrets.token_bytes(16)).hexdigest(), salt))
        db.sql("INSERT INTO admin_permissions (user_id, title, permissions, is_owner) "
               "VALUES ('%s','Owner','[]',1)" % ac_admin)
        ac_sess = _mint(db, fx, ac_admin, "admincleanup-admin")

        cur = "status IN ('active','trialing') AND (current_period_end IS NULL OR current_period_end > strftime('%Y-%m-%dT%H:%M:%fZ','now')) AND COALESCE(stripe_subscription_id,'') NOT LIKE 'sub_stub%' AND COALESCE(external_id,'') NOT LIKE 'sub_stub%' AND EXISTS (SELECT 1 FROM users u WHERE u.id = subscriptions.user_id AND u.deleted_at IS NULL)"
        truth = db.sql("SELECT (SELECT COUNT(*) FROM subscriptions WHERE " + cur + ") AS cur_subs,"
                       "(SELECT COUNT(*) FROM representatives r JOIN users u ON u.id=r.user_id WHERE u.deleted_at IS NULL) AS live_reps,"
                       "(SELECT COUNT(*) FROM users WHERE deleted_at IS NULL) AS live_users")
        t0 = truth[0] if truth else {}

        s, _, b, _ = api("GET", "/admin/overview", sess=ac_sess)
        ov = b or {}
        users = ov.get("users") or {}
        parts = sum(int(users.get(k) or 0) for k in ("homeowners", "pros", "realtors", "representatives", "admins"))
        check("admin-cleanup guard: overview user total includes every role",
              s == 200 and int(users.get("total") or -1) == parts == int(t0.get("live_users") or -2),
              "total=%s parts=%s live=%s" % (users.get("total"), parts, t0.get("live_users")))
        check("admin-cleanup guard: overview active subs = current-subscription truth",
              s == 200 and int(ov.get("active_subscriptions") or -1) == int(t0.get("cur_subs") or -2),
              "overview=%s truth=%s" % (ov.get("active_subscriptions"), t0.get("cur_subs")))
        aff = (ov.get("ops") or {}).get("affiliates") or {}
        check("admin-cleanup guard: affiliate totals match the live-joined list source",
              int(aff.get("total") or -1) == int(t0.get("live_reps") or -2),
              "ops total=%s live reps=%s" % (aff.get("total"), t0.get("live_reps")))

        s, _, b, _ = api("GET", "/admin/plan-prices", sess=ac_sess)
        plans = (b or {}).get("plans") or []
        per_plan = db.sql("SELECT plan, COUNT(*) AS n FROM subscriptions WHERE " + cur + " GROUP BY plan")
        truth_by_plan = {r.get("plan"): int(r.get("n") or 0) for r in per_plan}
        bad = [pl.get("plan") for pl in plans
               if int(pl.get("active_subscribers") if pl.get("active_subscribers") is not None else -1) != truth_by_plan.get(pl.get("plan"), 0)]
        catalog = (b or {}).get("catalog") or {}
        check("admin-cleanup guard: owner-settings payer counts use the same definition + full catalog present",
              s == 200 and not bad and "homeowner_plus" in catalog,
              "mismatched=%s catalog=%s" % (bad, sorted(catalog.keys())))

        s, _, b, _ = api("GET", "/admin/representatives", sess=ac_sess)
        reps = (b or {}).get("representatives") or []
        check("admin-cleanup guard: affiliates list length equals the overview affiliate total",
              s == 200 and len(reps) == int(t0.get("live_reps") or -2),
              "list=%d live=%s" % (len(reps), t0.get("live_reps")))

        s, _, b, _ = api("GET", "/admin/services", sess=ac_sess)
        svcs = (b or {}).get("services") or []
        uncategorized = [x.get("name") for x in svcs if not str(x.get("category_group") or "").strip()]
        check("admin-cleanup guard: admin services carry category_group (no fake Uncategorized)",
              s == 200 and bool(svcs) and not uncategorized,
              "services=%d missing=%s" % (len(svcs), uncategorized[:5]))

        # Users search at the API (the Dec 22 UI bug was the panel
        # unmounting its own search box; this pins the API half).
        s, _, b, _ = api("GET", "/admin/users?q=" + urllib.parse.quote(fx.admin_email), sess=ac_sess)
        hits = (b or {}).get("users") or []
        check("admin-cleanup guard: admin users search finds an exact email",
              s == 200 and any(u.get("email") == fx.admin_email for u in hits),
              "got %d hits=%d" % (s, len(hits)))

        # Search must find contact-form submissions + message threads.
        db.sql("INSERT INTO contact_submissions (id, name, email, subject, message) "
               "VALUES ('%s','%s Person','ac-%s@example.invalid','Hello','%s contact body')"
               % (ac_contact, ac_marker, fx.run, ac_marker))
        # The fixture home/pro pair already has a conversation (the
        # pair+context unique index refuses a second) -- use the fresh
        # throwaway admin as the other participant instead.
        pa, pb = sorted([fx.home, ac_admin])
        db.sql("INSERT INTO conversations (id, participant_a, participant_b) VALUES ('%s','%s','%s')"
               % (ac_conv, pa, pb))
        db.sql("INSERT INTO messages (id, conversation_id, sender_id, body) VALUES ('%s','%s','%s','%s message body')"
               % (ac_msg, ac_conv, fx.home, ac_marker))
        s, _, b, _ = api("GET", "/admin/search?q=" + urllib.parse.quote(ac_marker), sess=ac_sess)
        contacts = (b or {}).get("contacts") or []
        msgs = (b or {}).get("messages") or []
        check("admin-cleanup guard: admin search finds contact-form submissions",
              s == 200 and any(c.get("id") == ac_contact for c in contacts),
              "got %d contacts=%d" % (s, len(contacts)))
        check("admin-cleanup guard: admin search finds message threads",
              s == 200 and any(m.get("conversation_id") == ac_conv for m in msgs),
              "got %d messages=%d" % (s, len(msgs)))
    except Exception as e:
        check("admin-cleanup guards", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM messages WHERE id='%s'" % ac_msg)
            db.sql("DELETE FROM conversations WHERE id='%s'" % ac_conv)
            db.sql("DELETE FROM contact_submissions WHERE id='%s'" % ac_contact)
            db.sql("DELETE FROM sessions WHERE user_id='%s'" % ac_admin)
            db.sql("DELETE FROM admin_permissions WHERE user_id='%s'" % ac_admin)
            db.sql("DELETE FROM users WHERE id='%s'" % ac_admin)
            left = db.sql("SELECT (SELECT COUNT(*) FROM messages WHERE id='%s') AS m,"
                          "(SELECT COUNT(*) FROM conversations WHERE id='%s') AS c,"
                          "(SELECT COUNT(*) FROM contact_submissions WHERE id='%s') AS cs,"
                          "(SELECT COUNT(*) FROM users WHERE id='%s') AS u"
                          % (ac_msg, ac_conv, ac_contact, ac_admin))
            n = left[0] if left else {}
            check("admin-cleanup guard: cleanup verified (synthetic rows gone)",
                  bool(n) and all(int(n.get(k) or 0) == 0 for k in ("m", "c", "cs", "u")),
                  "left=%s" % n)
        except Exception as e:
            check("admin-cleanup guard: cleanup verified", False, str(e)[:200])

    # ── Admin live-only counter guard (Dec 22 2026) ─────────────────
    # Retiring an account leaves its subscription rows behind. The
    # Overview paying count (and MRR) must count only subscriptions on
    # LIVE accounts -- a synthetic retired user with a current-looking
    # sub must not move the number. Pins the CURRENT_SUB_SQL EXISTS rule.
    lo_admin = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/liveonly-admin"))
    lo_user = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/liveonly-retired"))
    try:
        salt = secrets.token_hex(16)
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status) "
               "VALUES ('%s','admin','smoke-lo-admin-%s@example.invalid','%s','%s','Smoke LO Admin','active')"
               % (lo_admin, fx.run, hashlib.sha256(secrets.token_bytes(16)).hexdigest(), salt))
        db.sql("INSERT INTO admin_permissions (user_id, title, permissions, is_owner) "
               "VALUES ('%s','Owner','[]',1)" % lo_admin)
        lo_sess = _mint(db, fx, lo_admin, "liveonly-admin")
        s, _, b, _ = api("GET", "/admin/overview", sess=lo_sess)
        before = int(((b or {}).get("active_subscriptions")) or -1)
        # Retired (tombstoned) user + active, in-period, non-stub sub.
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, deleted_at) "
               "VALUES ('%s','pro','retired+%s@accounts.invalid','%s','%s','Smoke LO Retired','deactivated','2026-12-22T00:00:00.000Z')"
               % (lo_user, lo_user, hashlib.sha256(secrets.token_bytes(16)).hexdigest(), salt))
        db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
               "VALUES ('smoke-losub-%s','%s','pro_monthly','sub_liveonly_%s','active','2099-01-01T00:00:00.000Z','stripe')"
               % (fx.run, lo_user, fx.run))
        s, _, b, _ = api("GET", "/admin/overview", sess=lo_sess)
        after = int(((b or {}).get("active_subscriptions")) or -1)
        check("admin-liveonly guard: overview paying count ignores subs on retired accounts",
              s == 200 and before >= 0 and after == before,
              "before=%s after=%s" % (before, after))
    except Exception as e:
        check("admin-liveonly guard", False, str(e)[:200])
    finally:
        try:
            db.sql("DELETE FROM subscriptions WHERE user_id='%s'" % lo_user)
            db.sql("DELETE FROM sessions WHERE user_id='%s'" % lo_admin)
            db.sql("DELETE FROM admin_permissions WHERE user_id='%s'" % lo_admin)
            db.sql("DELETE FROM users WHERE id IN ('%s','%s')" % (lo_admin, lo_user))
            left = db.sql("SELECT (SELECT COUNT(*) FROM users WHERE id IN ('%s','%s')) AS u,"
                          "(SELECT COUNT(*) FROM subscriptions WHERE user_id='%s') AS s"
                          % (lo_admin, lo_user, lo_user))
            n = left[0] if left else {}
            check("admin-liveonly guard: cleanup verified (synthetic rows gone)",
                  bool(n) and int(n.get("u") or 0) == 0 and int(n.get("s") or 0) == 0,
                  "left=%s" % n)
        except Exception as e:
            check("admin-liveonly guard: cleanup verified", False, str(e)[:200])

    # ── Admin-readability guards (Dec 22 2026, Gabriel-approved pass) ──
    # The readability pass changed only look + words in the admin
    # bundle: plain labels and one plain subtitle under every section
    # title. Pin two markers in the served bundle so a future deploy
    # cannot silently drop them.
    _scan_bundles.last_prio = []
    want = _scan_bundles(http, ORIGIN,
                         ["Money each month (MRR)".encode("utf-8"),
                          "Everyone who has an account.".encode("utf-8")],
                         ["AdminDashboardPage"])
    check("admin-readability guard: bundle markers present (Money each month (MRR), Everyone who has an account.)",
          all(want.values()), str({k.decode("utf-8", "replace"): v for k, v in want.items()})
          + " prio=" + "; ".join(_scan_bundles.last_prio))

    # ── Admin-3fixes guards (Dec 22 2026, Gabriel-approved) ─────────
    # Three figures were true but read wrong, so Gabriel ordered them
    # fixed: (1) the affiliate "$3.00" was the pay RATE, not earnings --
    # the Affiliates display now shows earned_cents from real commission
    # rows plus a plain "Pay rate" line; (2) all-time revenue summed
    # EVERY billing_events row, counting one invoice 2-3 times -- it
    # now sums invoice.paid only, deduped by invoice id; (3) the
    # Subscriptions LIST still showed lapsed/stub rows the top counts
    # already excluded -- the list now uses the same current-only
    # definition (plus genuinely current past-due rows).
    a3_admin = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/admin3-admin"))
    a3_cur = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/admin3-current"))
    a3_stale = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/admin3-stale"))
    a3_stub = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/admin3-stub"))
    a3_pd = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/admin3-pastdue"))
    try:
        salt = secrets.token_hex(16)
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status) "
               "VALUES ('%s','admin','smoke-a3-admin-%s@example.invalid','%s','%s','Smoke A3 Admin','active')"
               % (a3_admin, fx.run, hashlib.sha256(secrets.token_bytes(16)).hexdigest(), salt))
        db.sql("INSERT INTO admin_permissions (user_id, title, permissions, is_owner) "
               "VALUES ('%s','Owner','[]',1)" % a3_admin)
        a3_sess = _mint(db, fx, a3_admin, "admin3-admin")

        # (2) all-time revenue: API figure == D1 single-count truth.
        key = ("COALESCE(json_extract(payload, '$.data.object.id'), json_extract(payload, '$.id'), "
               "CASE WHEN stripe_event_id LIKE 'history:stripe:%' THEN substr(stripe_event_id, 16) END, stripe_event_id)")
        truth = db.sql("SELECT COALESCE(SUM(amt),0) AS rev FROM (SELECT MAX(amount_cents) amt "
                       "FROM billing_events WHERE type='invoice.paid' GROUP BY " + key + ")")
        rev_truth = int((truth[0] if truth else {}).get("rev") or 0)
        s, _, b, _ = api("GET", "/admin/overview", sess=a3_sess)
        ov = b or {}
        check("admin-3fixes guard: overview all-time revenue counts each payment once",
              s == 200 and ov.get("revenue_cents") is not None and int(ov.get("revenue_cents")) == rev_truth,
              "api=%s truth=%s" % (ov.get("revenue_cents"), rev_truth))

        # (1) affiliates: earned figure == real commission rows (never
        # the $3 rate setting standing in for earnings).
        etruth = db.sql("SELECT COALESCE(SUM(amount_cents),0) AS e FROM representative_commissions "
                        "WHERE status NOT IN ('reversed','canceled') "
                        "AND (billing_period_start IS NULL OR billing_period_start <= strftime('%Y-%m-%dT%H:%M:%fZ','now'))")
        earned_truth = int((etruth[0] if etruth else {}).get("e") or 0)
        aff = (ov.get("ops") or {}).get("affiliates") or {}
        earned_api = aff.get("earned_cents")
        check("admin-3fixes guard: affiliate earned comes from real commission rows",
              earned_api is not None and int(earned_api) == earned_truth,
              "api=%s truth=%s" % (earned_api, earned_truth))

        # (3) subscriptions list: synthetic current / lapsed / stub /
        # current-past-due rows -- list shows current + past-due only.
        for uid, label in ((a3_cur, "Current"), (a3_stale, "Stale"), (a3_stub, "Stub"), (a3_pd, "Pastdue")):
            db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
                   "VALUES ('%s','pro','smoke-a3-%s-%s@example.invalid','x','y','Smoke A3 %s','active','2026-01-01T00:00:00.000Z')"
                   % (uid, label.lower(), fx.run, label))
        db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
               "VALUES ('smoke-a3-sub-cur-%s','%s','pro_monthly','sub_a3cur_%s','active','2099-01-01T00:00:00.000Z','stripe')"
               % (fx.run, a3_cur, fx.run))
        db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
               "VALUES ('smoke-a3-sub-stale-%s','%s','pro_monthly','sub_a3stale_%s','active','2020-01-01T00:00:00.000Z','stripe')"
               % (fx.run, a3_stale, fx.run))
        db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
               "VALUES ('smoke-a3-sub-stub-%s','%s','pro_monthly','sub_stub_a3_%s','active','2099-01-01T00:00:00.000Z','stripe')"
               % (fx.run, a3_stub, fx.run))
        db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
               "VALUES ('smoke-a3-sub-pd-%s','%s','pro_monthly','sub_a3pd_%s','past_due','2099-01-01T00:00:00.000Z','stripe')"
               % (fx.run, a3_pd, fx.run))
        s, _, b, _ = api("GET", "/admin/subscriptions", sess=a3_sess)
        listed = {r.get("user_id") for r in ((b or {}).get("subscriptions") or [])}
        check("admin-3fixes guard: subscriptions list shows current + current past-due, hides lapsed + stub",
              s == 200 and a3_cur in listed and a3_pd in listed and a3_stale not in listed and a3_stub not in listed,
              "cur=%s pd=%s stale=%s stub=%s" % (a3_cur in listed, a3_pd in listed, a3_stale in listed, a3_stub in listed))
        s, _, b, _ = api("GET", "/admin/subscriptions?status=active", sess=a3_sess)
        listed_active = {r.get("user_id") for r in ((b or {}).get("subscriptions") or [])}
        check("admin-3fixes guard: subscriptions ?status=active is current-only",
              s == 200 and a3_cur in listed_active and a3_stale not in listed_active and a3_stub not in listed_active,
              "cur=%s stale=%s stub=%s" % (a3_cur in listed_active, a3_stale in listed_active, a3_stub in listed_active))
    except Exception as e:
        check("admin-3fixes guards", False, str(e)[:200])
    finally:
        try:
            for uid in (a3_cur, a3_stale, a3_stub, a3_pd):
                db.sql("DELETE FROM subscriptions WHERE user_id='%s'" % uid)
                db.sql("DELETE FROM users WHERE id='%s'" % uid)
            db.sql("DELETE FROM sessions WHERE user_id='%s'" % a3_admin)
            db.sql("DELETE FROM admin_permissions WHERE user_id='%s'" % a3_admin)
            db.sql("DELETE FROM users WHERE id='%s'" % a3_admin)
            left = db.sql("SELECT (SELECT COUNT(*) FROM users WHERE id IN ('%s','%s','%s','%s','%s')) AS u,"
                          "(SELECT COUNT(*) FROM subscriptions WHERE user_id IN ('%s','%s','%s','%s')) AS s"
                          % (a3_admin, a3_cur, a3_stale, a3_stub, a3_pd, a3_cur, a3_stale, a3_stub, a3_pd))
            n = left[0] if left else {}
            check("admin-3fixes guard: cleanup verified (synthetic rows gone)",
                  bool(n) and int(n.get("u") or 0) == 0 and int(n.get("s") or 0) == 0,
                  "left=%s" % n)
        except Exception as e:
            check("admin-3fixes guard: cleanup verified", False, str(e)[:200])

    # (1) display half: the plain pay-rate line must be in the served
    # bundle so the $3 can never again sit there unlabelled.
    _scan_bundles.last_prio = []
    want3 = _scan_bundles(http, ORIGIN,
                          ["for each paying Pro, each month".encode("utf-8"),
                           "Earned (all time)".encode("utf-8")],
                          ["AdminDashboardPage"])
    check("admin-3fixes guard: bundle markers present (Pay rate line, Earned (all time))",
          all(want3.values()), str({k.decode("utf-8", "replace"): v for k, v in want3.items()})
          + " prio=" + "; ".join(_scan_bundles.last_prio))
