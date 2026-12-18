# WorkinPros backend (source of truth)

The live backend + app source for workinpros.com, set up Dec 17, 2026 so
backend fixes can be worked on in branches and reviewed before deploy.

- **main** = the code live on production right now: Cloudflare version
  3a8a530d (the "site-choices" release), seeded from the Mac deploy copy
  ~/deploy-site-choices-dec17. The Dec 17 audit-fixes deploy (version
  98a4c581) was rolled back after its smoke test failed, so NONE of the
  audit fixes are in main. They exist on Gabriel's Mac in
  ~/deploy-audit-fixes-dec17 with 3 known regression clusters to fix
  first (transaction no-client contract, account deletion flow,
  Buy & Sell template deal create). Database migrations 0109 + 0110
  from that package DID stay applied to production (additive; the live
  code ignores the new columns).
- **hold/p135-client-required** = the held change that would require a
  client on every new Buy & Sell transaction. NOT live. Do not merge
  without Gabriel's approval.
- The website front-end lives in the workinpros/WorkinPros repo. The
  worker/ copy inside that repo is a frozen stale snapshot — never edit
  or deploy from it (Dec 2 lockdown).
- **No automatic deploys.** No GitHub workflows in this repo. Production
  deploys are manual, from a Mac deploy copy of this repo plus a dist
  built from the website repo's main, with the post-deploy smoke test.
- Secrets never enter this repo: .gitignore covers .dev.vars, env files
  and keys, and the seed was scanned before the first commit.
