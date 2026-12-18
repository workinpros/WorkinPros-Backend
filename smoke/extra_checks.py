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
    # Audit #85 (Dec 17): two-word business-name search. Searching the
    # pro directory for the full two-word name "Hernandez Roofing"
    # must return that business — a one-word search worked, the
    # two-word full name did not.
    s, _, b, _ = api("GET", "/directory/pros?q=" + urllib.parse.quote("Hernandez Roofing") + "&limit=100")
    names = [str(r.get("business_name") or "") for r in (b.get("pros") or b.get("results") or [])]
    hit = any("hernandez" in n.lower() and "roofing" in n.lower() for n in names)
    check("#85 two-word business-name search finds Hernandez Roofing",
          s == 200 and hit, "got %d, %d results" % (s, len(names)))
