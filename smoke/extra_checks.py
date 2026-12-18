"""Per-deploy smoke checks — the "what did THIS deploy change" tests.

smoke.py imports this file if it exists and calls run() after the
standing checks. Edit this file on the same branch as the change being
shipped, so the deploy carries a test for its own change. Keep entries
small and read-only against real data, or synthetic-only via the
fixtures (fx) like the standing checks.

run(check, api, http, db, fx, ORIGIN)
  check(name, ok, detail)  - record a result
  api(method, path, sess=None, body=None) -> (status, headers, json, raw)
  http(method, url, ...)   - raw HTTP against any URL
  db.sql(query)            - remote D1 (production — synthetic rows only)
  fx                       - the run's fixtures (ids, emails)
  ORIGIN                   - e.g. https://www.workinpros.com
"""
import urllib.parse


def run(check, api, http, db, fx, ORIGIN):
    # Audit #85: the site looks up the full typed text as a name beside a
    # trade search. Read-only: search a real listed Pro's full business name.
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
