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
import json
import re
import secrets
import urllib.parse
import uuid
from datetime import datetime, timedelta, timezone


def _mint(db, fx, user_id, label):
    """A session for a fixture user (same rule as smoke.py's mint)."""
    raw = secrets.token_hex(32)
    sid = str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/session-" + label))
    exp = (datetime.now(timezone.utc) + timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    db.sql("INSERT INTO sessions (id, user_id, token_hash, expires_at, user_agent) VALUES ('%s','%s','%s','%s','WorkinPros/1.0.1')"
           % (sid, user_id, hashlib.sha256(raw.encode()).hexdigest(), exp))
    return raw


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
        return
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
