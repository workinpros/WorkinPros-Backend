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
import re
import urllib.parse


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
