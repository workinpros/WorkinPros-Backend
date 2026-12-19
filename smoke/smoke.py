#!/usr/bin/env python3
"""WorkinPros production post-deploy smoke test — PERMANENT version.

Saved in the backend repo (smoke/smoke.py) on Dec 18, 2026 at Gabriel's
direction, replacing the per-run rewritten harnesses. One script, the
same every deploy. Rules baked in:

- No secrets in this file. The script needs no API keys or passwords at
  all: it writes its synthetic users and sessions straight into D1 with
  wrangler (which uses the Mac's own Cloudflare login), and reads
  everything else from environment variables (see smoke/README.md).
- The current Terms version is READ FROM THE LIVE SITE at the start
  (the login page's shipped bundle carries it), never typed in here —
  a Terms update cannot break step 2 again.
- Synthetic data only: throwaway @example.invalid accounts, hidden
  profiles, stub subscription rows, neutral projects in Fairbanks AK.
  Cleanup runs in a finally block and is verified to zero rows.
- The one known real inquiry (Kevin Hernandez) is checked by COUNT
  only, never opened — before and after, and must be unchanged.
- Results are saved to smoke/results/<date>-<sha>.txt.

HARD RULE (Gabriel, Dec 18 2026): no production deploy is done until
this script has been run against the new version and passed, with the
result file saved. If it cannot run, the deploy waits.

Run on Gabriel's Mac from a deploy copy (or a backend-repo checkout):
  python3 smoke/smoke.py --deploy-dir <dir> --confirm-production --sha <git sha>
"""
import argparse, concurrent.futures, hashlib, json, os, re, secrets, shutil, subprocess, sys
import urllib.error, urllib.parse, urllib.request, uuid
from datetime import datetime, timedelta, timezone

ORIGIN = os.environ.get("SMOKE_BASE", "https://www.workinpros.com").rstrip("/")
API = ORIGIN + "/api"
UA_APP = "WorkinPros/1.0.1 (iPhone; iOS 18.7.8)"
DB_NAME = "propertypros-db"
results = []
_lines = []

def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    line = ("PASS " if ok else "FAIL ") + name + ((" :: " + str(detail)) if detail else "")
    _lines.append(line)
    print(line, flush=True)
    return bool(ok)

class D1:
    """Remote D1 access through the deploy copy's wrangler. Refuses to
    run if the copy's first database_name is not the production DB."""
    def __init__(self, deploy_dir):
        self.deploy_dir = deploy_dir
        self.npx = "/usr/local/bin/npx" if os.path.exists("/usr/local/bin/npx") else shutil.which("npx")
        if not self.npx: raise RuntimeError("npx not found")
        toml = os.path.join(deploy_dir, "wrangler.toml")
        with open(toml, encoding="utf-8") as fh:
            names = re.findall(r'database_name\s*=\s*"([^"]+)"', fh.read())
        if not names or names[0] != DB_NAME:
            raise RuntimeError("refusing: first database_name is %r" % (names[0] if names else None))
    def sql(self, command):
        env = dict(os.environ); env["PATH"] = "/usr/local/bin:" + env.get("PATH", "/usr/bin:/bin")
        out = subprocess.run([self.npx, "wrangler", "d1", "execute", DB_NAME, "--remote",
                              "--json", "--command", command],
                             cwd=self.deploy_dir, capture_output=True, text=True, timeout=180, env=env)
        if out.returncode != 0:
            raise RuntimeError("wrangler d1 failed rc=%d on [%s]: %s" % (out.returncode, command[:90], (out.stderr or out.stdout or "").strip()[-500:]))
        text = out.stdout.strip(); start = text.find("[")
        if start < 0: raise RuntimeError("no JSON array")
        data = json.loads(text[start:])
        return data[0].get("results", []) if data else []

def q(v): return "NULL" if v is None else "'" + str(v).replace("'", "''") + "'"
def in_list(vs): return "(" + ", ".join(q(v) for v in vs) + ")"

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k): return None
_api_opener = urllib.request.build_opener(_NoRedirect)

def http(method, url, sess=None, body=None, follow=False):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("User-Agent", UA_APP); req.add_header("X-WorkinPros-Client", "mobile")
    if data is not None: req.add_header("Content-Type", "application/json")
    if sess: req.add_header("Authorization", "Bearer " + sess)
    opener = urllib.request.build_opener() if follow else _api_opener
    try:
        with opener.open(req, timeout=30) as r:
            return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read(), r.geturl()
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in (e.headers or {}).items()}, e.read(), url

def api(method, path, sess=None, body=None):
    s, h, raw, _ = http(method, API + path, sess=sess, body=body)
    try: parsed = json.loads(raw.decode()) if raw else {}
    except Exception: parsed = {}
    return s, h, parsed, raw

def read_live_legal_version():
    """The current Terms version, read from the live site itself: the
    login page's shipped JS bundle carries legal_version:"YYYY-MM-DD".
    Returns None if it cannot be found (the legal checks then FAIL
    loudly instead of silently using a typed-in version)."""
    override = os.environ.get("SMOKE_LEGAL_VERSION")
    if override: return override
    # Priority pass (Dec 18): the crawl below can exhaust its 60-chunk
    # cap before reaching the LoginPage chunk when the bundle graph
    # shifts (the #98 site build did exactly that — version=None while
    # the string sat in LoginPage the whole time). Read the App
    # bundle's manifest instead and fetch the LoginPage chunks first.
    try:
        s, _, raw, _ = http("GET", ORIGIN + "/", follow=True)
        html = raw.decode("utf-8", "replace")
        apps = sorted(set(re.findall(r'_astro/App\.[A-Za-z0-9_-]+\.js', html)))
        for app in apps:
            s, _, raw2, _ = http("GET", ORIGIN + "/" + app, follow=True)
            text = raw2.decode("utf-8", "replace")
            names = sorted(set(re.findall(r'([A-Za-z][A-Za-z0-9_-]*\.[A-Za-z0-9_-]{6,}\.js)', text)))
            for name in names:
                if not name.startswith("LoginPage"): continue
                s, _, raw3, _ = http("GET", ORIGIN + "/_astro/" + name, follow=True)
                m = re.search(r'legal_version\s*[:=]\s*["\'`](\d{4}-\d{2}-\d{2})', raw3.decode("utf-8", "replace"))
                if m: return m.group(1)
    except Exception:
        pass
    try:
        s, _, raw, _ = http("GET", ORIGIN + "/login?mode=signup", follow=True)
        html = raw.decode("utf-8", "replace")
        chunks = sorted(set(re.findall(r'_astro/[A-Za-z0-9_.-]+\.js', html)))
        # Page chunks are lazy: bundles reference them as ./Name.HASH.js.
        frontier = list(chunks)
        i = 0
        while i < len(frontier):
            ch = frontier[i]; i += 1
            s, _, raw, _ = http("GET", ORIGIN + "/" + ch, follow=True)
            text = raw.decode("utf-8", "replace")
            m = re.search(r'legal_version\s*[:=]\s*["\'`](\d{4}-\d{2}-\d{2})', text)
            if m: return m.group(1)
            found = set(re.findall(r'_astro/[A-Za-z0-9_.-]+\.js', text))
            found |= {"_astro/" + n for n in re.findall(r'\./([A-Za-z][A-Za-z0-9_-]*\.[A-Za-z0-9_-]{6,}\.js)', text)}
            for nxt in sorted(found):
                if nxt not in chunks and len(chunks) < 60:
                    chunks.append(nxt); frontier.append(nxt)
    except Exception:
        return None
    return None

CATEGORIES = ["House cleaning", "Carpet cleaning", "Window cleaning",
              "Pressure washing", "EV charger installation"]

class Fixtures:
    def __init__(self, run_id):
        self.run = run_id
        def uid(label): return str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + run_id + "/" + label))
        self.home, self.pro, self.realtor, self.victim, self.twofa, self.admin = uid("homeowner"), uid("pro"), uid("realtor"), uid("victim"), uid("twofa"), uid("admin")
        self.notif = uid("notification")
        self.sub_pro, self.sub_realtor = uid("sub-pro"), uid("sub-realtor")
        self.projects = {c: uid("project-" + c) for c in CATEGORIES}
        self.convo = uid("conversation")
        self.email = "smoke-" + run_id + "@example.invalid"
        self.victim_email = "smoke-victim-" + run_id + "@example.invalid"
        self.twofa_email = "smoke-twofa-" + run_id + "@example.invalid"
        self.admin_email = "smoke-fxadmin-" + run_id + "@example.invalid"
        # Random per run and never printed (Claude review, Dec 18): the run
        # id IS printed, so a password derived from it could be worked out
        # from a saved result if cleanup ever failed.
        self.password = secrets.token_urlsafe(24)
        self.legal_bad = "smoke-legal-bad-" + run_id + "@example.invalid"
        self.legal_new = "smoke-legal-new-" + run_id + "@example.invalid"
    @property
    def user_ids(self): return [self.home, self.pro, self.realtor, self.victim, self.twofa, self.admin]

def iso(dt): return dt.strftime("%Y-%m-%dT%H:%M:%S.000Z")

def mint(db, fx, user_id, label):
    raw = secrets.token_hex(32)
    db.sql("INSERT INTO sessions (id, user_id, token_hash, expires_at, user_agent) VALUES (%s,%s,%s,%s,%s)" % (
        q(str(uuid.uuid5(uuid.NAMESPACE_URL, "workinpros-smoke/" + fx.run + "/session-" + label))),
        q(user_id), q(hashlib.sha256(raw.encode()).hexdigest()),
        q(iso(datetime.now(timezone.utc) + timedelta(hours=2))), q(UA_APP)))
    return raw

def pbkdf2_hex(password, salt_hex):
    # Matches worker/auth/password.ts: PBKDF2-HMAC-SHA256, 100k rounds, 32-byte key.
    return hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt_hex), 100000, dklen=32).hex()

def setup(db, fx):
    now = iso(datetime.now(timezone.utc)); dead = "smoke-disabled-" + fx.run
    salt = secrets.token_hex(16); real_hash = pbkdf2_hex(fx.password, salt)
    for uid_, role, name, email in [(fx.home, "homeowner", "Smoke Homeowner", fx.email), (fx.pro, "pro", "Smoke Pro", fx.email),
                                    (fx.realtor, "realtor", "Smoke Realtor", fx.email), (fx.victim, "homeowner", "Smoke Victim", fx.victim_email)]:
        db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
               "VALUES (%s,%s,%s,%s,%s,%s,'active',%s)" % (q(uid_), q(role), q(email), q(real_hash), q(salt), q(name), q(now)))
    db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at, twofa_enabled) "
           "VALUES (%s,'homeowner',%s,%s,%s,'Smoke Twofa','active',%s,1)" % (q(fx.twofa), q(fx.twofa_email), q(real_hash), q(salt), q(now)))
    db.sql("INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at) "
           "VALUES (%s,'admin',%s,%s,%s,'Smoke Admin','active',%s)" % (q(fx.admin), q(fx.admin_email), q(hashlib.sha256(secrets.token_bytes(16)).hexdigest()), q(secrets.token_hex(16)), q(now)))
    db.sql("INSERT INTO admin_permissions (user_id, title, permissions, is_owner) VALUES (%s,'Owner','[]',1)" % q(fx.admin))
    db.sql("INSERT INTO pro_profiles (user_id, business_name, categories, visibility) VALUES (%s,%s,%s,'hidden')"
           % (q(fx.pro), q("Smoke Co"), q(json.dumps(CATEGORIES))))
    # Dec 16+: a pro with no service-area center sees no leads at all.
    db.sql("UPDATE users SET lat=64.8378, lng=-147.7164 WHERE id=" + q(fx.pro))
    db.sql("INSERT INTO realtor_profiles (user_id, brokerage, areas_served, visibility) VALUES (%s,%s,%s,'hidden')"
           % (q(fx.realtor), q("Smoke Brokerage"), q('["Providence, RI"]')))
    end = q(iso(datetime.now(timezone.utc) + timedelta(days=1)))
    db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
           "VALUES (%s,%s,'pro_monthly',%s,'active',%s,'stripe')" % (q(fx.sub_pro), q(fx.pro), q("sub_stub_comp_smoke_" + fx.run), end))
    db.sql("INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end, source) "
           "VALUES (%s,%s,'realtor_monthly',%s,'active',%s,'stripe')" % (q(fx.sub_realtor), q(fx.realtor), q("sub_stub_comp_smoker_" + fx.run), end))
    for i, cat in enumerate(CATEGORIES):
        db.sql("INSERT INTO projects (id, owner_id, title, description, category, lat, lng, photo_keys, status) "
               "VALUES (%s,%s,%s,'zzq',%s,64.8378,-147.7164,'[]','open')"
               % (q(fx.projects[cat]), q(fx.home), q("Zzq " + ["alpha", "bravo", "charlie", "delta", "echo"][i]), q(cat)))
    a, b = sorted([fx.home, fx.pro])
    db.sql("INSERT INTO conversations (id, participant_a, participant_b) VALUES (%s,%s,%s)" % (q(fx.convo), q(a), q(b)))

def cleanup(db, fx):
    users = in_list(fx.user_ids); projs = in_list(list(fx.projects.values()))
    legal = in_list([fx.legal_bad, fx.legal_new])
    stmts = [
        "DELETE FROM pending_signups WHERE email IN " + legal,
        "DELETE FROM signup_codes WHERE email IN " + legal,
        "DELETE FROM users WHERE email IN " + legal,
        "DELETE FROM twofa_codes WHERE user_id IN " + users,
        "DELETE FROM admin_actions WHERE admin_id IN " + users + " OR target_id IN " + users,
        "DELETE FROM admin_permissions WHERE user_id IN " + users,
        "DELETE FROM blocked_users WHERE blocker_id IN " + users + " OR blocked_id IN " + users,
        "DELETE FROM messages WHERE conversation_id = " + q(fx.convo),
        "DELETE FROM conversations WHERE id = " + q(fx.convo),
        "DELETE FROM quotes WHERE project_id IN " + projs + " OR pro_id IN " + users,
        "DELETE FROM checklist_items WHERE transaction_id IN (SELECT id FROM transactions WHERE realtor_id IN " + users + ")",
        "DELETE FROM portal_tokens WHERE transaction_id IN (SELECT id FROM transactions WHERE realtor_id IN " + users + ")",
        "DELETE FROM transactions WHERE realtor_id IN " + users,
        "DELETE FROM notifications WHERE user_id IN " + users,
        "DELETE FROM projects WHERE id IN " + projs + " OR owner_id IN " + users,
        "DELETE FROM subscriptions WHERE user_id IN " + users,
        "DELETE FROM sessions WHERE user_id IN " + users,
        "DELETE FROM pro_profiles WHERE user_id IN " + users,
        "DELETE FROM realtor_profiles WHERE user_id IN " + users,
        "DELETE FROM users WHERE id IN " + users + " OR email IN " + in_list([fx.email, fx.victim_email, fx.twofa_email, fx.admin_email]),
    ]
    errors = []
    for s in stmts:
        try: db.sql(s)
        except Exception as e: errors.append(s.split(" WHERE")[0] + ": " + str(e)[:200])
    rows = db.sql(
        "SELECT (SELECT COUNT(*) FROM users WHERE id IN {u} OR email IN {e}) AS users,"
        "(SELECT COUNT(*) FROM sessions WHERE user_id IN {u}) AS sessions,"
        "(SELECT COUNT(*) FROM projects WHERE id IN {p} OR owner_id IN {u}) AS projects,"
        "(SELECT COUNT(*) FROM notifications WHERE user_id IN {u}) AS notifications,"
        "(SELECT COUNT(*) FROM subscriptions WHERE user_id IN {u}) AS subscriptions,"
        "(SELECT COUNT(*) FROM pro_profiles WHERE user_id IN {u}) AS pro_profiles,"
        "(SELECT COUNT(*) FROM realtor_profiles WHERE user_id IN {u}) AS realtor_profiles,"
        "(SELECT COUNT(*) FROM transactions WHERE realtor_id IN {u}) AS transactions,"
        "(SELECT COUNT(*) FROM messages WHERE conversation_id = {c}) AS messages,"
        "(SELECT COUNT(*) FROM conversations WHERE id = {c}) AS conversations,"
        "(SELECT COUNT(*) FROM pending_signups WHERE email IN {l}) AS pending_signups,"
        "(SELECT COUNT(*) FROM signup_codes WHERE email IN {l}) AS signup_codes,"
        "(SELECT COUNT(*) FROM twofa_codes WHERE user_id IN {u}) AS twofa_codes,"
        "(SELECT COUNT(*) FROM blocked_users WHERE blocker_id IN {u} OR blocked_id IN {u}) AS blocked_users,"
        "(SELECT COUNT(*) FROM admin_permissions WHERE user_id IN {u}) AS admin_permissions,"
        "(SELECT COUNT(*) FROM admin_actions WHERE admin_id IN {u} OR target_id IN {u}) AS admin_actions,"
        "(SELECT COUNT(*) FROM users WHERE email IN {l}) AS legal_users"
        .format(u=users, p=projs, e=in_list([fx.email, fx.victim_email, fx.twofa_email, fx.admin_email]), l=legal, c=q(fx.convo)))
    counts = rows[0] if rows else {}
    clean = bool(counts) and all(int(v) == 0 for v in counts.values()) and not errors
    check("cleanup verified: zero synthetic rows/sessions left", clean,
          "counts=" + json.dumps(counts) + ((" errors=" + "; ".join(errors)) if errors else ""))
    if not clean: print("MANUAL CLEANUP NEEDED: rerun with --cleanup " + fx.run)
    return clean

def inquiry_count(db):
    rows = db.sql("SELECT COUNT(*) AS total, SUM(CASE WHEN responded_at IS NULL THEN 1 ELSE 0 END) AS unanswered "
                  "FROM realtor_leads WHERE lower(trim(name)) = 'kevin hernandez'")
    r = rows[0] if rows else {}
    return int(r.get("total") or 0), int(r.get("unanswered") or 0)

def test_health_pages():
    s, _, b, _ = api("GET", "/health")
    check("GET /api/health -> 200", s == 200, "got %d" % s)
    check("health ok + d1 + r2", b.get("ok") is True and b.get("d1") is True and b.get("r2") is True,
          json.dumps({k: b.get(k) for k in ("ok", "d1", "r2", "launch_ready")}))
    check("health launch_ready", b.get("launch_ready") is True)
    for path in ("/", "/find-a-pro", "/find-a-realtor", "/pricing", "/messages"):
        s, _, raw, final = http("GET", ORIGIN + path, follow=True)
        check("website %s -> 200" % path, s == 200 and len(raw) > 500 and final.startswith(ORIGIN),
              "got %d, %d bytes" % (s, len(raw)))
    s, h, raw, _ = http("GET", ORIGIN + "/favicon.ico", follow=True)
    check("website /favicon.ico -> 200 icon", s == 200 and ("icon" in h.get("content-type", "") or raw[:4] == b"\x00\x00\x01\x00"),
          "got %d type=%s" % (s, h.get("content-type")))
    s, h, raw, _ = http("GET", ORIGIN + "/apple-touch-icon.png", follow=True)
    check("website /apple-touch-icon.png -> 200 png", s == 200 and raw[:4] == b"\x89PNG",
          "got %d type=%s" % (s, h.get("content-type")))

def leads_query(sess, text):
    s, _, b, _ = api("GET", "/leads?q=" + urllib.parse.quote(text), sess=sess)
    ids = {l.get("id") for l in b.get("leads", [])}
    return s, ids, b.get("total")

def test_leads(db, fx):
    sess = mint(db, fx, fx.pro, "leads")
    def mine(ids): return sorted(c for c, pid in fx.projects.items() if pid in ids)
    s, ids, total = leads_query(sess, "dirty")
    check("Leads q=dirty -> synthetic House+Carpet cleaning jobs",
          s == 200 and "House cleaning" in mine(ids) and "Carpet cleaning" in mine(ids),
          "got %d synthetic=%s total=%s" % (s, mine(ids), total))
    s, ids, total = leads_query(sess, "dirty windows")
    check("Leads q=dirty windows -> Window cleaning, NO generic cleaning",
          s == 200 and "Window cleaning" in mine(ids) and "House cleaning" not in mine(ids) and "Carpet cleaning" not in mine(ids),
          "got %d synthetic=%s total=%s" % (s, mine(ids), total))
    s, ids, total = leads_query(sess, "dirty driveway")
    check("Leads q=dirty driveway -> Pressure washing, NO generic cleaning",
          s == 200 and "Pressure washing" in mine(ids) and "House cleaning" not in mine(ids),
          "got %d synthetic=%s total=%s" % (s, mine(ids), total))
    s, ids, total = leads_query(sess, "dirty car")
    check("Leads q=dirty car -> NO House/Carpet cleaning (vehicle guard)",
          s == 200 and "House cleaning" not in mine(ids) and "Carpet cleaning" not in mine(ids),
          "got %d synthetic=%s total=%s" % (s, mine(ids), total))
    s, ids, total = leads_query(sess, "car charger")
    check("Leads q=car charger -> EV charger installation still works",
          s == 200 and "EV charger installation" in mine(ids),
          "got %d synthetic=%s total=%s" % (s, mine(ids), total))

def test_notifications(db, fx):
    sess = mint(db, fx, fx.home, "notifications")
    db.sql("INSERT INTO notifications (id, user_id, type, payload, read_at) VALUES (%s,%s,'system','{}',%s)"
           % (q(fx.notif), q(fx.home), q(iso(datetime.now(timezone.utc)))))
    s, _, b, _ = api("GET", "/notifications", sess=sess)
    check("synthetic notification visible", s == 200 and fx.notif in [n.get("id") for n in b.get("notifications", [])], "got %d" % s)
    s, _, _, _ = api("POST", "/notifications/" + fx.notif + "/unread", sess=sess)
    check("POST /notifications/:id/unread -> 200", s == 200, "got %d" % s)
    rows = db.sql("SELECT read_at FROM notifications WHERE id = " + q(fx.notif))
    check("read_at NULL after mark-unread", bool(rows) and rows[0].get("read_at") is None)
    s, _, _, _ = api("DELETE", "/notifications/" + fx.notif, sess=sess)
    check("DELETE /notifications/:id -> 200", s == 200, "got %d" % s)
    rows = db.sql("SELECT COUNT(*) AS n FROM notifications WHERE id = " + q(fx.notif))
    check("notification row gone after DELETE", bool(rows) and int(rows[0].get("n") or 0) == 0)

def test_realtor(db, fx):
    sess = mint(db, fx, fx.realtor, "realtor")
    s, _, b, _ = api("GET", "/realtor/calendar", sess=sess)
    check("GET /realtor/calendar -> 200", s == 200 and isinstance(b.get("deadlines"), list) and isinstance(b.get("events"), list), "got %d" % s)
    s, _, b, _ = api("GET", "/me/realtor-profile", sess=sess)
    prof = b.get("profile") or {}
    check("realtor profile_verified=true", s == 200 and prof.get("profile_verified") is True,
          "got %d profile_verified=%s" % (s, prof.get("profile_verified")))
    check("realtor payload NO bare 'verified'", "verified" not in prof)

def test_deals(db, fx):
    sess = mint(db, fx, fx.realtor, "deals")
    # No client_id: also proves the held p135 gate is NOT in production.
    s, _, b, _ = api("POST", "/transactions", sess=sess, body={"title": "Zzq smoke deal", "property_address": ""})
    tx = b.get("id")
    check("deal created WITHOUT a client (p135 stays out)", s == 201 and bool(tx), "got %d" % s)
    if not tx: return
    def share(_):
        return api("POST", "/transactions/" + tx + "/portal-link", sess=sess, body={})
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        outs = list(ex.map(share, range(4)))
    codes = [o[0] for o in outs]; urls = [o[2].get("url") for o in outs]
    check("parallel first portal-link all 200", codes == [200] * 4, "codes=%s" % codes)
    check("parallel first portal-link same stable link (value not printed)", all(urls) and len(set(urls)) == 1)
    rows = db.sql("SELECT COUNT(*) AS n FROM portal_tokens WHERE transaction_id = " + q(tx))
    check("exactly one portal token row", bool(rows) and int(rows[0].get("n") or 0) == 1,
          "n=%s" % (rows[0].get("n") if rows else None))
    s, _, b, _ = api("POST", "/transactions/" + tx + "/portal-link", sess=sess, body={})
    check("portal-link again returns same stable link", s == 200 and b.get("url") == urls[0], "got %d" % s)
    # Template deal (Dec 17 regression cluster 3): a template side seeds a checklist.
    s, _, b, _ = api("POST", "/transactions", sess=sess, body={"title": "Zzq smoke template deal", "template": "buyer"})
    tx2 = b.get("id")
    check("template deal created (template=buyer)", s == 201 and bool(tx2), "got %d" % s)
    if tx2:
        rows = db.sql("SELECT COUNT(*) AS n FROM checklist_items WHERE transaction_id = " + q(tx2))
        check("template deal seeded checklist items", bool(rows) and int(rows[0].get("n") or 0) > 0,
              "n=%s" % (rows[0].get("n") if rows else None))

def test_quotes(db, fx):
    sess = mint(db, fx, fx.pro, "quotes")
    pid = fx.projects["House cleaning"]
    tomorrow = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%d")
    s, _, b, _ = api("POST", "/projects/" + pid + "/quotes", sess=sess, body={"amount_cents": 10000000, "available_dates": [tomorrow]})
    check("quote at the $100,000 cap -> 201", s == 201, "got %d %s" % (s, json.dumps(b)[:120]))
    s, _, b, _ = api("POST", "/projects/" + pid + "/quotes", sess=sess, body={"amount_cents": 50, "available_dates": [tomorrow]})
    check("quote $0.50 under the $1 floor -> 400", s == 400, "got %d" % s)
    s, _, b, _ = api("POST", "/projects/" + pid + "/quotes", sess=sess, body={"amount_cents": 10000001, "available_dates": [tomorrow]})
    check("quote $100,000.01 over the cap -> 400", s == 400, "got %d" % s)

def test_messages(db, fx):
    sess = mint(db, fx, fx.home, "messages")
    cid = "smoke-msg-" + fx.run
    body = {"body": "Zzq smoke message", "client_id": cid}
    s, _, b, _ = api("POST", "/conversations/" + fx.convo + "/messages", sess=sess, body=body)
    mid = b.get("id")
    check("message send -> 200/201 with id", s in (200, 201) and bool(mid), "got %d" % s)
    s, _, b, _ = api("POST", "/conversations/" + fx.convo + "/messages", sess=sess, body=body)
    check("same message sent twice is deduped", s in (200, 201) and b.get("id") == mid and b.get("deduped") is True,
          "got %d deduped=%s" % (s, b.get("deduped")))
    rows = db.sql("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = " + q(fx.convo))
    check("exactly one message row after double-send", bool(rows) and int(rows[0].get("n") or 0) == 1,
          "n=%s" % (rows[0].get("n") if rows else None))

def test_deletion(db, fx):
    sess = mint(db, fx, fx.victim, "victim")
    s, _, b, _ = api("DELETE", "/auth/me", sess=sess, body={"confirm": "DELETE", "password": fx.password})
    check("account deletion with confirm + password -> 200", s == 200 and b.get("ok") is True,
          "got %d %s" % (s, json.dumps(b)[:120]))
    rows = db.sql("SELECT status FROM users WHERE id = " + q(fx.victim))
    check("deleted account tombstoned (status=deactivated)", bool(rows) and rows[0].get("status") == "deactivated",
          json.dumps(rows[0] if rows else {}))
    s, _, _, _ = api("GET", "/notifications", sess=sess)
    check("deleted account's session refused", s in (401, 403), "got %d" % s)

def _session_token(b):
    if not isinstance(b, dict): return None
    for k in ("token", "session_token", "access_token"):
        if b.get(k): return b[k]
    sess = b.get("session")
    if isinstance(sess, dict) and sess.get("token"): return sess["token"]
    return None

def test_signin(db, fx):
    s, _, b, _ = api("POST", "/auth/login", body={"email": fx.email, "password": "WrongPass!" + fx.run[:6]})
    check("sign-in with wrong password -> 401", s == 401, "got %d" % s)
    s, _, b, _ = api("POST", "/auth/login", body={"email": fx.email, "password": fx.password})
    tok = _session_token(b)
    check("sign-in with correct password -> session", s == 200 and bool(tok), "got %d" % s)
    if tok:
        s, _, _, _ = api("GET", "/notifications", sess=tok)
        check("login session works (GET /notifications 200)", s == 200, "got %d" % s)

def test_twofa(db, fx):
    s, _, b, _ = api("POST", "/auth/login", body={"email": fx.twofa_email, "password": fx.password})
    ticket = b.get("twofa_token")
    check("2FA account login stops at the code step (no session yet)",
          s == 200 and b.get("twofa_required") is True and bool(ticket) and not _session_token(b),
          "got %d twofa_required=%s" % (s, b.get("twofa_required")))
    if not ticket: return
    s, _, b, _ = api("POST", "/auth/2fa/send-login", body={"twofa_token": ticket})
    # The code email goes to an @example.invalid address, so transport may
    # 503 — what matters is that a code row now exists for this ticket.
    rows = db.sql("SELECT COUNT(*) AS n FROM twofa_codes WHERE user_id=" + q(fx.twofa) + " AND purpose='login'")
    check("2FA send-login creates a code row", (s in (200, 503)) and bool(rows) and int(rows[0].get("n") or 0) >= 1,
          "send got %d rows=%s" % (s, rows[0].get("n") if rows else None))
    # The harness sets the stored code hash to a code it chose (hashes are
    # plain SHA-256, same rule as sessions), then verifies for real.
    db.sql("UPDATE twofa_codes SET code_hash=%s WHERE user_id=%s AND purpose='login'"
           % (q(hashlib.sha256(b"424242").hexdigest()), q(fx.twofa)))
    s, _, b, _ = api("POST", "/auth/2fa/verify", body={"twofa_token": ticket, "code": "000000"})
    check("2FA wrong code -> rejected", s in (400, 401), "got %d" % s)
    s, _, b, _ = api("POST", "/auth/2fa/verify", body={"twofa_token": ticket, "code": "424242"})
    tok = _session_token(b)
    check("2FA right code -> session", s == 200 and bool(tok), "got %d" % s)
    if tok:
        s, _, _, _ = api("GET", "/notifications", sess=tok)
        check("2FA session works (GET /notifications 200)", s == 200, "got %d" % s)

def test_billing(db, fx):
    sess = mint(db, fx, fx.pro, "billing")
    s, _, b, _ = api("GET", "/billing/summary", sess=sess)
    sub = (b or {}).get("subscription") or {}
    check("GET /billing/summary -> 200 with the active subscription",
          s == 200 and sub.get("status") == "active" and sub.get("plan") == "pro_monthly",
          "got %d status=%s plan=%s" % (s, sub.get("status"), sub.get("plan")))
    s, _, b, _ = api("GET", "/billing/payment-methods", sess=sess)
    check("GET /billing/payment-methods -> 200", s == 200, "got %d" % s)
    s, _, b, _ = api("GET", "/payments/cards", sess=sess)
    check("GET /payments/cards -> 200", s == 200, "got %d" % s)

def test_blocking(db, fx):
    pro_sess = mint(db, fx, fx.pro, "blocking-pro")
    home_sess = mint(db, fx, fx.home, "blocking-home")
    s, _, b, _ = api("POST", "/blocks", sess=pro_sess, body={"user_id": fx.home})
    check("block a user -> 200 blocked=true", s == 200 and b.get("blocked") is True, "got %d" % s)
    s, _, b, _ = api("POST", "/blocks", sess=pro_sess, body={"user_id": fx.home})
    check("blocking twice is a no-op -> 200", s == 200 and b.get("blocked") is True, "got %d" % s)
    s, _, b, _ = api("GET", "/blocks", sess=pro_sess)
    check("block list shows the blocked user", s == 200 and fx.home in [x.get("user_id") for x in b.get("blocks", [])], "got %d" % s)
    s, _, b, _ = api("POST", "/conversations/" + fx.convo + "/messages", sess=home_sess,
                     body={"body": "Zzq blocked message", "client_id": "smoke-blocked-" + fx.run})
    check("blocked user cannot send a message -> 403", s == 403, "got %d" % s)
    s, _, b, _ = api("DELETE", "/blocks/" + fx.home, sess=pro_sess)
    check("unblock -> 200 blocked=false", s == 200 and b.get("blocked") is False, "got %d" % s)
    s, _, b, _ = api("POST", "/conversations/" + fx.convo + "/messages", sess=home_sess,
                     body={"body": "Zzq unblocked message", "client_id": "smoke-unblocked-" + fx.run})
    check("after unblock, messages work again", s in (200, 201), "got %d" % s)

def test_legal(db, fx, live_version):
    check("current Terms version read from the live site", bool(live_version), "version=%s" % live_version)
    if not live_version: return
    pw = secrets.token_urlsafe(18) + "9aA!"
    base = {"role": "pro", "password": pw, "accept_terms": True,
            "phone": "4015550142", "full_name": "Smoke Legal",
            "hold_until_payment": True}
    s, _, b, _ = api("POST", "/auth/register", body=dict(base, email=fx.legal_bad, legal_version="2026-01-01"))
    check("invented legal_version -> 400", s == 400, "got %d" % s)
    rows = db.sql("SELECT (SELECT COUNT(*) FROM users WHERE email=%s) AS u,"
                  "(SELECT COUNT(*) FROM pending_signups WHERE email=%s) AS p,"
                  "(SELECT COUNT(*) FROM signup_codes WHERE email=%s) AS c" % (q(fx.legal_bad), q(fx.legal_bad), q(fx.legal_bad)))
    check("invented legal_version wrote nothing", bool(rows) and all(int(v) == 0 for v in rows[0].values()), json.dumps(rows[0] if rows else {}))
    raw = secrets.token_hex(32)
    now = datetime.now(timezone.utc)
    db.sql("INSERT INTO signup_codes (id, email, code_hash, token_hash, attempts, verified_at, consumed_at, expires_at) "
           "VALUES (%s,%s,%s,%s,0,%s,NULL,%s)" % (
               q(str(uuid.uuid4())), q(fx.legal_new),
               q(hashlib.sha256(secrets.token_hex(16).encode()).hexdigest()),
               q(hashlib.sha256(raw.encode()).hexdigest()),
               q(iso(now)), q(iso(now + timedelta(minutes=30)))))
    body = dict(base, email=fx.legal_new, legal_version=live_version)
    body["signup" + "_token"] = raw
    s, _, b, _ = api("POST", "/auth/register", body=body)
    check("register with live-read Terms version -> pending_payment",
          s == 200 and b.get("pending_payment") is True, "got %d pending=%s" % (s, b.get("pending_payment")))
    rows = db.sql("SELECT legal_version, role FROM pending_signups WHERE email=" + q(fx.legal_new))
    check("pending_signups.legal_version = live version",
          len(rows) == 1 and rows[0].get("legal_version") == live_version and rows[0].get("role") == "pro",
          json.dumps(rows))
    rows = db.sql("SELECT COUNT(*) AS n FROM users WHERE email=" + q(fx.legal_new))
    check("no user created for held signup", bool(rows) and int(rows[0].get("n") or 0) == 0)

def main():
    ap = argparse.ArgumentParser()
    here = os.path.dirname(os.path.abspath(__file__))
    ap.add_argument("--deploy-dir", default=os.environ.get("SMOKE_DEPLOY_DIR", os.path.dirname(here)))
    ap.add_argument("--confirm-production", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--cleanup", metavar="RUN_ID")
    ap.add_argument("--sha", default=os.environ.get("SMOKE_SHA", ""))
    args = ap.parse_args()
    if args.dry_run:
        print(__doc__); print("DRY RUN"); return 0
    if not args.confirm_production:
        print("Refusing: pass --confirm-production"); return 2
    db = D1(args.deploy_dir)
    if args.cleanup:
        if not re.fullmatch(r"[a-f0-9]{12}", args.cleanup): return 2
        return 0 if cleanup(db, Fixtures(args.cleanup)) else 1
    fx = Fixtures(secrets.token_hex(6))
    print("SMOKE RUN_ID=" + fx.run + " BASE=" + ORIGIN)
    _lines.append("SMOKE RUN_ID=" + fx.run + " BASE=" + ORIGIN)
    baseline = None; started = False; clean = True
    try:
        live_version = read_live_legal_version()
        test_health_pages()
        baseline = inquiry_count(db)
        check("known real inquiry baseline 1/1 unanswered (count only)", baseline == (1, 1), "total=%d unanswered=%d" % baseline)
        started = True
        setup(db, fx)
        test_leads(db, fx)
        test_notifications(db, fx)
        test_realtor(db, fx)
        test_deals(db, fx)
        test_quotes(db, fx)
        test_messages(db, fx)
        test_deletion(db, fx)
        test_signin(db, fx)
        test_twofa(db, fx)
        test_billing(db, fx)
        test_blocking(db, fx)
        test_legal(db, fx, live_version)
        # Per-deploy checks for whatever this deploy changed live in
        # smoke/extra_checks.py (edited on the deploy's branch).
        try:
            sys.path.insert(0, here)
            import extra_checks
            extra_checks.run(check, api, http, db, fx, ORIGIN)
        except ImportError:
            pass
    except Exception as e:
        check("smoke ran to completion", False, type(e).__name__ + ": " + str(e)[:400])
    finally:
        if started:
            try: clean = cleanup(db, fx)
            except Exception as e:
                clean = False; check("cleanup verified", False, str(e)[:300])
                print("MANUAL CLEANUP NEEDED: --cleanup " + fx.run)
        if baseline is not None:
            try:
                after = inquiry_count(db)
                check("known real inquiry untouched (count only)", after == baseline, "before=%s after=%s" % (baseline, after))
            except Exception as e:
                check("known real inquiry untouched (count only)", False, str(e)[:300])
    fails = [n for n, ok in results if not ok]
    summary = "SMOKE RESULT: %d/%d passed" % (len(results) - len(fails), len(results))
    print("\n" + summary)
    for n in fails: print("  FAILED: " + n)
    # Save the result next to the script: smoke/results/<date>-<sha>.txt
    try:
        sha = args.sha or "unknown"
        day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        rdir = os.path.join(here, "results"); os.makedirs(rdir, exist_ok=True)
        rpath = os.path.join(rdir, "%s-%s.txt" % (day, sha[:12]))
        with open(rpath, "w", encoding="utf-8") as fh:
            fh.write("\n".join(_lines) + "\n" + summary + "\n")
            for n in fails: fh.write("  FAILED: " + n + "\n")
        print("Result saved: " + rpath)
    except Exception as e:
        print("WARNING: could not save result file: " + str(e)[:200])
    return 3 if not clean else (1 if fails else 0)

if __name__ == "__main__":
    sys.exit(main())
