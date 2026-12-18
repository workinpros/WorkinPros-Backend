# WorkinPros — Independent Review: Inbox First, Then the Whole App

**Reviewer:** Claude (second senior engineer, per Muse's handoff of Nov 11, 2026)
**Scope:** Read-only review of `~/Desktop/WorkinPros-Source-Code` (mobile + worker). I did not edit, deploy, or touch production. To read the local D1 database, I opened a *copy* of the miniflare SQLite file. I could not run the test suites: the VM I had access to is Linux, and the repo's `node_modules` (esbuild/tsx) are macOS binaries. Test baselines below are quoted from the handoff, not re-measured.
**Evidence convention:** `file:line` refers to the current source files (the ones without a `.before-*` suffix) as of Nov 11. "Confirmed" means I read the code path end to end. "Suspected" means the code allows it but I didn't reproduce it.

---

## Part 1 — For Gabriel (plain-language summary, one page)

**Short version: the inbox's foundation is good. Keep it.** The keyboard work from builds 59–63 is about as good as this keyboard library allows on iOS. Optimistic sending, delta polling, and the WP-001 history fix are the right designs. There's no need to rewrite the inbox or switch to websockets yet.

**What stands between "almost there" and "there" is a handful of specific bugs, most of them small.** Four of them matter a lot:

1. **Simulator testing hasn't been testing what we thought.** In every dev build, *every* chat opens the same test conversation ("roof"), whichever chat you tap (`messageScreens.tsx:503-505`). Test accounts also get redirected from the inbox (`:186-192`). So the finished-job gate, the photo viewer and the "context bleed" checks couldn't actually be verified in the simulator. On top of that, the photo test conversation (`test-chatviewer-20261110`) doesn't exist as a conversation in the local database. Only its messages do. **Fix this first.** It takes ten minutes, and every later check depends on it.

2. **Every small action in chat throws away all of the app's in-flight data loading.** Marking a chat read, or sending a message, clears the app's entire cache. It also cancels every request that's still loading, on every screen. That's the real cause of the "pop-in" race that build 51 patched with retries, and it's still happening. You can see it when appointment cards show up a few seconds after the messages. The fix is a few lines.

3. **Push notifications are sent in a way Cloudflare is allowed to cut off.** The server starts the push and then answers the phone right away, without telling Cloudflare to wait for the push to finish (`notify.ts:783`). Cloudflare can stop leftover work once the response has gone out. This is the most likely cause of "message arrived but no push." The fix is small, but it needs a deploy later, with your approval.

4. **A message can go to the wrong person.** Say you're in chat A and tap a push notification for chat B. The app reuses the same chat screen with B's ID, but it keeps A's messages and A's unsent draft on screen until B loads. If you hit send in that moment, A's draft goes to B. This is the "context bleed" Muse suspected (WP-017). It's real, and you never saw it because of item 1.

**Other things worth fixing soon:**
- Retried sends can still double-post.
- Photos are downloaded at full size: about 2 MB each to show a small thumbnail.
- There's no "new messages ↓" button when you're scrolled up.
- Appointment proposals never send a notification at all.
- For a repeat customer, a new Quick Job can wrongly show "This job is finished" in chat.
- Logins expire after 7 days with no renewal.

**Recommended plan:** about a dozen small steps. Each one is a single change you can check on camera in the simulator, starting with the zero-risk ones. Server changes are grouped so they can go in one deploy you approve. "Load older messages" (the biggest missing feature) comes later, after the list engine gets one careful, flagged experiment.

**Some of our own audit notes turned out to be wrong:** the "connectivity flag has no producer" (it does, `App.tsx:58`), "no global error handler" (there is one, `App.tsx:17`), and "proposal poll is ~16 s" (it's every 4 s, `messageScreens.tsx:944-948`). Details are in §6.

---

## Part 2 — Technical report (for Muse)

### 1. Architecture verdict: **KEEP, with targeted adjustments**

| Layer | Verdict | Why |
|---|---|---|
| Keyboard (kbc 1.23 native path, sticky composer, gesture area) | **Keep** | On iOS it's correct and close to what the library can do (§Q5). There are a few leftover inefficiencies, but the motion itself is native. |
| Optimistic send | **Keep, harden** | The design is right. Matching sends to server rows by body text, plus the lack of idempotency, are the weak spots (§Q4). |
| Delta polling over HTTP | **Keep for now, add a push "poke"** | It works and costs little. Its floor is ~2 s average latency. The next step is a push-triggered immediate delta, *not* websockets (§Q1). |
| Non-inverted FlatList + merged timeline | **Adjust** | It's fine at today's 100-message window. It's the wrong base for load-older and long threads. Spike FlashList v2 (non-inverted, `startRenderingFromBottom` + built-in maintain-position) behind a flag (§Q2/Q3). |
| App-wide cache epoch (`cache.ts`) | **Adjust now** | It's the real source of the open-thread race class (§Q7, CC-02). |
| Server: send → notify → push | **Adjust now** | Pushes aren't covered by `waitUntil`, and the notify step is awaited inside the send request (§Q8, CC-03/05). |
| Data model: one conversation per user pair | **Keep, fix context update** | `COALESCE` leaves mixed project/booking context for repeat customers (CC-07). |

### 2. Findings table

Severity reflects user impact. Effort: XS < 1 h, S = half a day, M = 1–2 days, L = 3+ days.

| ID | Sev | Conf. | Evidence | User-visible effect | Recommended fix | Fix risk | Effort |
|---|---|---|---|---|---|---|---|
| **CC-01** | **Critical (process)** | Confirmed | `messageScreens.tsx:503-505` (`id = __DEV__ ? 'test-roof-conversation-20261107' : routeId`); `:186-192` (inbox redirect for test users); present in every backup back to `before-invert56` | In dev builds every thread is the roof thread, so verification of PA-29/30/33, WP-017 and anything thread-specific was impossible | Delete both overrides, or gate them behind an explicit `EXPO_PUBLIC_FORCE_THREAD` env var that defaults off | Very low (dev-only code) | XS |
| **CC-02** | **High** | Confirmed | `api.ts:161` (`if (mutationClearsCache(path, method)) await cacheClear()`); `cache.ts:86-95` (every mutation clears except auth/devices/analytics); `cache.ts:192` (epoch++ and AsyncStorage multiRemove); `cache.ts` `commitCachedGet` throws `StaleCacheRead` for **any** GET started before the bump, cacheable or not | Each mark-read (fired on focus `:923`, after load `:848`, after a delta with unread `:908`) and each send retires every in-flight GET app-wide. On thread open, proposals/peer/history can be discarded, so there's pop-in and retries. Proposals have no retry and stay empty until the next 4 s tick. Chatting also wipes the offline cache for every other screen. | Return `false` from `mutationClearsCache` for `POST /conversations/:id/read` and `POST /conversations/:id/messages` (nothing they change is cached: `/conversations/` is in `SKIP`, `cache.ts:5,63`). Later, replace the global epoch with per-path invalidation. | Low. Check `cache.test.ts` pins. | XS |
| **CC-03** | **High** | Confirmed (code); Suspected (as Item #9's cause) | `worker/services/notify.ts:783` `void sendExpoPush(...)`; only one `waitUntil` exists in the worker (`index.ts:335`, the cron) | Push fetch to Expo can be cancelled once the HTTP response goes out, so "message arrived, no push," intermittently. Affects **every** push type, not just messages. | In `messages.ts:329`, `c.executionCtx.waitUntil(createNotification(...))` instead of `await`. Inside `createNotification`, `await sendExpoPush`. | Low | XS–S |
| **CC-04** | **High** | Confirmed (code path); not reproduced | `dest.ts:96` maps a push to `{name:'Thread', params:{id}}`; `dest.ts:378` `navigation.navigate(...)`; `navigation.tsx:225` no `getId`. React Navigation 7: navigating to the focused screen's name **updates params, doesn't push**. State in `ThreadScreen` isn't keyed by `id` (`msgs`, `pending`, `peer`, `appointmentProposals`); `pollDelta` (`:885-918`) has no read-gate check; `ThreadComposer` keeps old text when `conversationId` changes (`:1646-1655`) | Tapping a push for B while in A shows A's messages, header, proposals and **A's draft in B's composer**. Sending in that window delivers A's text to B. A late A delta can paint into B. | Wrap the screen: `export function ThreadScreen(p){ return <ThreadScreenInner key={p.route.params.id} {...p}/> }`. Add `getId={({params}) => params?.id}` on the Stack.Screen so back-navigation is sane. | Low | XS |
| **CC-05** | High | Confirmed | `messages.ts:324-330`: `insertMessage` then **awaited** `createNotification`; any throw (prefs lookup, D1 hiccup, email send when email is on) gives a 500 *after* the row exists. Client `:1040-1043` removes the bubble and restores the text. | "Message not sent" when it **was** sent, and the user re-sends, so a duplicate. Also, send latency includes the notification pipeline (and email, when enabled). | Same change as CC-03 (move notify off the request path), plus idempotency (Q4) | Low | XS |
| **CC-06** | High | Confirmed | `api.ts:185-187` coalesces identical concurrent mutations (`http.ts` `mutationKey` = method+path+JSON body); `:774-778` reconciles pending by sender+body+±2 min; `api.ts:91` timeout only for GET/HEAD; server has no dedupe key | (a) Two quick identical texts ("ok", "ok") become **one** POST, and both bubbles collapse into one. (b) If the device clock is off by more than 2 min, a pending bubble never matches and stays duplicated until you leave the thread. (c) A hung POST leaves a "pending" bubble forever with no error. (d) A retry after a timeout double-posts. | Q4 design (client_id + server unique index + return full row) and a mutation timeout | Medium (migration) | M |
| **CC-07** | Med-High | Confirmed (code) | `queries.ts:2548-2555` `project_id = COALESCE(?, project_id), booking_id = COALESCE(?, booking_id)`; Quick Job award passes `projectId=null` (`quickjobs.ts:246`); client gate `messageScreens.tsx:527-529` treats a completed **project** as finished | A repeat customer gets a new Quick Job after a finished project: the thread shows the **old** project strip and "This job is finished — times can't be scheduled" on the new, active booking. `listConversations` (`queries.ts:2589-2603`) resolves booking differently from the peer card (`:2678-2687`), so inbox and thread can disagree. | When a booking is attached, set `project_id` to that booking's project (or NULL for a quick job), not `COALESCE`. Gate on the **booking** status when a booking exists. | Low–Med | S |
| **CC-08** | Medium | Confirmed | Proposals: `messages.ts:33-88` creates without `createNotification`; accept/counter likewise. `:98-102` `ORDER BY created_at ASC LIMIT 100` (oldest page, WP-001 class). Pre-booking proposals are allowed (`bookingId` null) but accept requires a booking (`:131-133`). Client maps that error to "job is finished" (`messageScreens.tsx:605`). `submitAppointment` guarded by state, not a ref (`:1511-1512`). | No push or bell for "new time proposed" or "accepted." On a lead (not yet booked), the other person sees **Accept** and gets the misleading "job is finished." Fast double-tap can create two proposals. | Notify on create/accept/counter. Hide the schedule button (or show a "book first" explanation) when there's no active booking. Newest-first page. busyRef. One pending proposal per sender per booking (supersede older ones in a batch). | Low | S |
| **CC-09** | Medium | Confirmed | `:515-519` 700 ms `listReady` timer; `:1390` `opacity: listReady?1:0`; `:1398-1406` first `onContentSizeChange` does `scrollToEnd(false)` and reveals immediately, then later size changes `followToEnd(true)` animate; FlatList renders from index 0 (oldest), no `getItemLayout` | Opening a longer thread: the list is revealed before the tail is measured, then visibly glides or settles. Blank flashes are possible. Gets worse as the window grows. | Short term: reveal after the second stable layout. Real fix: a list engine that starts at the bottom (Q2). | Low / Med | S / M |
| **CC-10** | Medium | Confirmed | `:1194-1266` one `useMemo` builds **all** rows (no per-row `React.memo` component), recomputed on any change of `displayMsgs/peer/lastOwnId/...`; `:1354-1355` `msgElById`/`proposalElById` rebuilt **every render**; `:1410` inline `renderItem` (new identity every render, so all mounted cells re-render); `:1162` reverse-copy every render; `:1422-1428` JS `onScroll` at 16 ms writes three shared values; `:998-1016` `useKeyboardHandler` schedules `runOnJS` **every keyboard frame** even though `kbFollow` returns immediately in native mode | JS-thread work spikes on each delta, send, reconcile, sheet toggle or viewer open. These can coincide with keyboard and scroll animations ("almost there" jank). | Extract `MessageRow = memo(...)` keyed by id with stable callbacks. Stable `renderItem`. Drop the JS keyboard handler when `THREAD_NATIVE_KB`. Replace `onScroll` bookkeeping with kbc `onEndVisible`. | Low–Med | S–M |
| **CC-11** | Medium | Confirmed | `media.ts:6-11,126-138` (quality 0.72, **no resize**; HEIC converted at full resolution); `messageScreens.tsx:56-78` `useAuthedSource` initial state is `{uri}` **without** auth, then switches to `{uri, headers}`; `:339` no `onError`; `files.ts:126-133` private files return 401 without auth | Local data: 15 picker JPEGs, median **1.91 MB**, max **3.6 MB**. The seeded 3-photo thread is **5.9 MB** to fill three 220×160 boxes (~440×320 px @2x). Each chat photo also makes a wasted unauthenticated request (401) before the real one. On a 403/404, the spinner never stops. | Q6 | Low | S |
| **CC-12** | Medium | Confirmed | `:938-941` full `load()` every 15th tick; `:838-841` `setMsgs(rows)` **replaces** the array with the newest page | Fine today. Once load-older exists, every 60 s it would discard older pages and jump the view. | Make full load **merge** (upsert by id, refresh `read_at`) | Low | XS |
| **CC-13** | Medium | Confirmed | No indicator code. `whenAtEnd` (`:469`) only governs the keyboard lift. `:979-982` simply skips the follow when not near the bottom. | PA-06 is real: scrolled up, a new message arrives silently. | kbc `onEndVisible` → "New messages ↓" pill | Low | S |
| **CC-14** | Medium | Confirmed | `notify.ts:775-784` push only when `channels.in_app`; `push.ts:31-44` doesn't check `res.ok`, logs only on throw, ignores ticket errors other than `DeviceNotRegistered`, never fetches receipts; payload has no Android `channelId` (the app creates a high-importance `messages` channel, `mobile/src/push.ts:28-31`) and no `badge` | Turning off "in-app" for messages also silently kills pushes. Expo 4xx/5xx and APNs failures are invisible. On Android, message pushes would go to the default channel. | Q8 | Low | S–M |
| **CC-15** | Low-Med | Confirmed | Home bell `dashVisual.tsx:107-121` and hero bell `:575-590` render **no count**; the only in-app unread count is the You screen (`youScreens.tsx:471-492`); no `tabBarBadge` | "The bell didn't fire" may partly mean there *is* no bell badge to fire | Shared unread store + bell badge + Inbox tab badge | Low | S |
| **CC-16** | Medium | Confirmed (no renewal path found) | `session.ts:7` `SESSION_TTL_DAYS = 7`; sessions are created with `expiryIso()` (`auth.ts:294,378,656,715`); `sessionGuard.ts` rejects expired sessions and nothing extends `expires_at` | App users are signed out 7 days after login. After expiry, `releasePushToken` can't unregister (401), so the device may keep receiving that account's pushes. | Sliding renewal for bearer sessions (extend when < 3 days remain), or long-lived mobile sessions | Low–Med (auth) | S |
| **CC-17** | Low | Confirmed | Local D1 (copy): messages for `test-chatviewer-20261110` exist, the **conversation row does not**. Its photos use `portfolio/` keys (a public purpose). | The photo test thread 404s. The private chat-photo auth path is never exercised locally. | Re-seed (local only): conversation row plus `chat`-purpose media rows | None | XS |
| **CC-18** | Low | Confirmed | `:406-409` module-level `threadCache` (unbounded, never cleared); drafts `wp.threadDrafts.v1` not cleared on sign-out (`:1599-1626`) | On a shared device, a second account can briefly see cached thread data or drafts for a shared conversation. Memory grows with every opened thread. | Clear both in the sign-out path; cap `threadCache` | Low | XS |
| **CC-19** | Low | Confirmed | `:1425` app "near bottom" = 80 px; kbc `AT_END_THRESHOLD = 20` (`helpers.js`) | Between 20 and 80 px from the bottom, the app follows new messages but the keyboard won't lift the content | Use `onEndVisible` as the single source of truth | Low | XS |
| **CC-20** | Low | Confirmed | Two mark-read POSTs per open (`:923` unconditional, `:848` conditional) | An extra request, and an extra cacheClear (until CC-02 lands) | Mark read once, after history lands, only if there's unread | Low | XS |

### 3. Answers to Q1–Q10

#### Q1 — Transport: keep polling, add a push "poke"; Durable Objects later
**Measured cost today, per open thread** (pro role): each 4 s tick = delta GET + proposals GET. Each runs `sessionGuard` (session + user), `requireProSignupPayment` (user again), `getConversation`, then its own query or queries. That's **about 11 D1 queries every 4 s**, or ~10k/hour per open thread. Workers request cost is negligible at your scale. The binding constraint is **latency** (2 s average, 4 s worst) and **radio/battery**: a 4 s cadence keeps the cellular radio out of idle for as long as a thread is open.

**Recommendation, staged and backward-compatible:**
1. **Now:** fold proposals into the delta tick. Either one combined endpoint `GET /conversations/:id/updates?after=<msgId>&proposals_since=<ts>`, or keep both endpoints and poll proposals only every 3rd tick plus on any push. That cuts requests ~45%. Old builds keep using the old endpoints unchanged.
2. **Next (biggest perceived win, no new infra):** "push-poke." When a `message_received` push arrives while the app is foreground for that `conversation_id`, call `pollDelta()` immediately (`Notifications.addNotificationReceivedListener`). Delivery then feels near-instant whenever push works. Polling stays as the safety net. This also makes CC-03 directly visible: if pokes don't arrive, push is broken.
3. **Later, if volume grows:** a Durable Object per conversation using the **WebSocket Hibernation API**. The client opens a socket only while a thread is focused. On `insertMessage` the Worker calls the DO, which broadcasts `{type:'new', id}` (ids only). Clients still fetch rows via the existing delta endpoint, so auth and data paths stay single. Installed builds without socket support keep polling, and the web client can adopt it independently. SSE isn't better here: it's equally long-lived, with no client-to-server channel, and the DO is needed for fan-out anyway.
**Offline:** polling already pauses on `!isOnline()` (`:933`). Sockets would add reconnect/backoff logic, one more reason to defer them.

#### Q2 — List architecture at 500+ messages
Where it breaks first, in order:
1. **Open-to-bottom choreography (CC-09).** FlatList renders index 0 first. `scrollToEnd` lands on *estimated* offsets, then corrects. Today the server window (100) masks this. With load-older it becomes the dominant glitch.
2. **O(N) rebuild per change (CC-10).** Every new message rebuilds every row's JSX, including `parsePayShare`, `formatChatTime` and two `dayHeading` calls per row. Plus a per-render map rebuild and `renderItem` churn that re-renders all mounted cells. At 500 rows that's measurable JS on every delta (a few ms in release, much more in dev).
3. **Signature guard.** Correct but O(N) string building per full load and per delta (`:837`, `:904`). Not the first thing to break.
4. **Merged proposal timeline.** Sorting is fine: ISO timestamps from both tables (`0004`, `0066` use `strftime('%Y-%m-%dT%H:%M:%fZ')`). It breaks with paging: proposals older than the loaded window would render above the oldest loaded message, and the proposals GET returns the *oldest* 100 (CC-08).
5. **Memory.** Bounded today by the 100 window. Full-size images are the bigger memory/bandwidth risk (Q6).

**Build 56:** the inverted attempt can't be audited. `messageScreens.tsx.before-invert56` and `before-cover57` are **byte-identical**, so the inverted code wasn't preserved. What *is* visible is the pre-56 file, and it still contained `initialScrollIndex={timeline.length-1}` (`before-invert56:1011`), `scrollToEnd` on content-size change (`:986`), and a `setTimeout(scrollToEnd, 60)` (`:1013`). Flipping `inverted` on top of those would send "end" to the *oldest* message and fight the JS keyboard-follow, which used non-inverted offset math. My judgment: **a fixable implementation error, not a dead end.** kbc 1.23's `KeyboardChatScrollView` now supports `inverted` natively (`types.d.ts`). That said, I **don't** recommend going inverted. FlashList v2 gives non-inverted chat with `maintainVisibleContentPosition.startRenderingFromBottom` and `onStartReached` for loading older pages, which keeps your build-56 lesson intact. Treat it as a flagged spike (like `THREAD_NATIVE_KB`) and verify kbc integration via `renderScrollComponent` on camera. Known v2 caveat: jumps when the initial data doesn't fill the screen (FlashList issue #2050). Test the 1–3 message threads.

#### Q3 — Load-older design
- **Server is already done.** `listMessages` supports `before` with `hasMore` (`queries.ts:2699-2738`), and the route exposes `has_more` (`messages.ts:289`). Use `limit=50`.
- **Client state:** `msgs` is an ordered window. `hasOlder` comes from the first page's `has_more`. `loadingOlder` is a ref guard.
- **Trigger:** FlashList `onStartReached` (threshold ~0.2), or `onScroll` with `y < 600` on the current list.
- **Fetch:** `history(id, {before: msgs[0].id, limit: 50})`, then dedupe by id and prepend.
- **Scroll preservation:** FlashList v2's built-in maintain-position. On the current FlatList, `maintainVisibleContentPosition={{minIndexForVisible: 1}}`, which must pass through `KeyboardChatScrollView`'s `...rest` to the ScrollView. Spike it, especially a prepend *during* a keyboard transition, because kbc sets `contentOffsetY` in `onStart`.
- **Delta cursor:** unaffected, since it always uses the newest server id. **Required:** CC-12, so the 60 s full load merges instead of replacing.
- **Proposals:** filter the timeline to proposals with `created_at >= msgs[0].created_at` while `hasOlder`. Change the GET to the newest page.
- **Cache:** cap `threadCache` to the newest 200 rows.

#### Q4 — Idempotency (messages + proposals)
1. **Migration (additive, safe for old clients):**
   `ALTER TABLE messages ADD COLUMN client_id TEXT;`
   `CREATE UNIQUE INDEX uq_msg_client ON messages(conversation_id, sender_id, client_id) WHERE client_id IS NOT NULL;`
   Same column and partial index on `appointment_proposals (conversation_id, proposed_by, client_id)`.
2. **Server send:** read `client_id` (JSON or multipart field). **Before** `storeFile`, look up an existing row by `(conv, sender, client_id)`. If found, return `200 {message: row}` with no upload, no insert and no notify. Otherwise use `INSERT ... ON CONFLICT DO NOTHING`, re-select, and return `201 {message: row}`. Notify (via `waitUntil`) only when a row was actually inserted.
3. **Client:** generate `client_id` at tap time; the temp id is `local-<client_id>`. Send it in the body. This also defeats `mutationKey` coalescing, since bodies differ. On success, **replace the pending row with the returned row right away** instead of waiting for a poll. Reconcile polls by `client_id`, not body/time (removes the clock-skew duplicate).
4. **Failure UX:** don't remove the bubble on network errors (status 0, or a timeout). Mark it "Not sent · Tap to retry" and retry with the **same** `client_id`. Only true 4xx errors remove the bubble and restore the text. Add a mutation timeout (30 s text, 120 s photo).
5. **Offline outbox:** persist pending sends in AsyncStorage (`wp.outbox.v1`) and flush on NetInfo-online or app foreground. Server dedupe makes the flush safe.
6. **Proposals (WP-005):** `client_id` as above, plus a server rule that a new proposal supersedes the sender's earlier *pending* proposals for the same booking (one batch). **WP-006** (cross-booking overlap) is a product decision, warn vs. block. Implement it in the accept handler by checking the pro's other accepted appointments. Accept is already naturally idempotent (conditional `pending→accepted`, `messages.ts:146-159`), and the client already refreshes on 409 (`:597-606`). Keep that.

**Is this family the top correctness debt?** It's the top *data-integrity* debt. But CC-04 (wrong-recipient send) and CC-02 (global read cancellation) are higher *user-facing* risks and much cheaper, so they go first.

#### Q5 — Keyboard audit
Provider placement is correct: `GestureHandlerRootView > KeyboardProvider > SafeAreaProvider` (`App.tsx`). Sticky offset math matches the library source (`KeyboardStickyView/index.js`: `translateY = height + interpolate(progress,[0,1],[closed,opened])`). The scroll offset is used through `getEffectiveHeight` (`helpers.js`). Build 63's signs are right.
Closer to iMessage:
1. **Remove the per-frame JS hop** (`:998-1016`): don't register `useKeyboardHandler` when native.
2. **Use `freeze`** on `KeyboardChatScrollView` while a sheet is open: `freeze={!!sheet}`. The library documents this exact case ("dismissing the keyboard to open a bottom sheet"). It stops the list from moving when PA-31 dismisses the keyboard.
3. **`onEndVisible`** for pinned state and the new-message pill (CC-13, CC-19).
4. **Product test:** `keyboardLiftBehavior="always"`. iMessage and Telegram lift even when you're scrolled up; `whenAtEnd` is ChatGPT's behavior. It's a one-line A/B on camera.
5. **RN 0.81 inset hit-test bug:** with the keyboard up, try dragging inside the padded inset area. If it's dead, `applyWorkaroundForContentInsetHitTestBug` exists. It uses swizzling, so enable it only if you can reproduce the problem.
6. **Ceiling:** on iOS you're close to the library's ceiling. The remaining "almost" is more likely JS work landing during animations (CC-02, CC-10) than keyboard configuration.
7. **Android (later):** kbc's chat scroll view uses a different, per-frame strategy on Android (`useChatKeyboard/index.js` vs `index.ios.js`). Needs its own camera pass. Also: no Android back-button handling for sheets, and pushes lack the `messages` channelId (CC-14).

#### Q6 — Images: cost and the smallest pipeline
**Cost (measured locally):** median picker JPEG 1.91 MB (n=15, mean 1.85 MB, max 3.61 MB). A 220×160 bubble at @2x needs about 440×320 px, roughly 30–50 KB, so each thumbnail downloads **~40× more than needed**. A 20-photo thread is ~37 MB on first open. Every photo also costs an extra 401 round-trip (CC-11).
**Smallest pipeline, in order:**
1. **Client resize at pick time** (no server change): in `media.ts`, `manipulate(uri).resize({width: 2048})`, then `saveAsync({compress: 0.7})` for **all** picks, not just HEIC. Expect about 300–600 KB, cutting upload time and every download 3–6×. It can be scoped to chat first with a parameter.
2. **Thumbnail at upload:** the client also makes a ~480 px thumbnail (~40 KB) and sends it as an optional multipart field `thumb`. The server stores both and saves `attachment_thumb_key` (additive migration). The bubble uses the thumb; the viewer uses the full image. Old clients just don't send a thumb, and the app falls back to full. No new Cloudflare product needed. (Alternative: Cloudflare Images transformations in the `/api/files` proxy. That's cleaner but adds a paid product and needs a pricing check.)
3. **Fix `useAuthedSource`:** start as `null` until the token resolves, or keep the token in a module variable so it's available synchronously. Add `onError` to `ChatPhoto` to show a retry state.

#### Q7 — Open-thread request map
**On focus (T0, all concurrent):**
- `POST /read` (unconditional, `:923`)
- `GET /peer` (+1 retry, `:794-795`)
- `GET /messages` (`:825`)
- `GET /appointment-proposals` ×2, coalesced to one (`:567` and `:930`)
- `GET /me/payment-links` (`:931`)
- AsyncStorage draft read

**Then:**
- When `/read` resolves: `cacheClear()`. Every GET above still in flight throws `ObsoleteRead`. History reloads once (`:854-861`), peer retries once, proposals **silently return `[]` and keep the old state**, mine-links returns null.
- History lands with unread: a **second** `POST /read`, so a second `cacheClear`, which can retire the history retry's peer leg.
- Peer lands: `GET /payment-links/:peerId`.

**Every 4 s:** delta GET + proposals GET. Proposals changed → full load. Delta found unread → `POST /read` → `cacheClear`, retiring that tick's proposals GET. Every 15th tick: full load + proposals.

**On send:** `POST /messages`. On success, `cacheClear` retires that tick's delta/proposals.

**Hazards:** (1) the epoch design (CC-02) is the whole build-51 race class; build 51 added retries, not a fix. (2) `pollDelta` isn't gated, so it can paint stale or foreign data (CC-04). (3) `load` and `pollDelta` can interleave, and `pollDelta` merges into a `cur` captured before its await (`:886`, `:902`). That's harmless for message loss but can overwrite fresher `read_at`. (4) Duplicate mark-read (CC-20).

**Target choreography:** history + peer + proposals in parallel (GETs only), then mark-read once if needed, with mark-read *not* clearing the cache. Optional later: a single `GET /conversations/:id/bootstrap` that returns all three in one round-trip and one session check.

#### Q8 — Push and the bell: every silent failure point
Path: `insertMessage` → `await createNotification` (`messages.ts:329`) → prefs → `channelsFor`.
1. **`in_app` off → no row *and* no push** (`notify.ts:775`).
2. Prefs/sender lookup throws → 500 after insert (CC-05), and no push.
3. Notification INSERT.
4. `void sendExpoPush` → **not in `waitUntil`, can be cancelled** (CC-03).
5. `listPushTokensForUser` fails → silent `return` (`push.ts:15-19`).
6. No tokens (permission denied, `registerPush` swallowed an error in `mobile/src/push.ts:63-84`, a session expired before registration, or the token was deleted after a `DeviceNotRegistered` ticket) → silent.
7. Expo returns non-2xx → `json.data` missing → nothing logged.
8. A ticket error other than `DeviceNotRegistered` → ignored.
9. APNs rejection after Expo accepts → only visible in **receipts**, which are never fetched (WP-019).
10. On device, the foreground handler shows banners (`mobile/src/push.ts:11-19`). Killed or backgrounded delivery depends on APNs (no app code).
11. **Bell:** there's no badge on the Home bell (CC-15). The count lives on the You screen, and the icon badge only syncs when the app is running (`listenUnreadBadge`). The push payload carries no `badge`.

**Making delivery observable (no production telemetry needed to start):**
- A `push_log` table: `(id, notification_id, user_id, token_suffix, ticket_id, ticket_status, error, receipt_status, created_at)`, written inside the `waitUntil`.
- A receipts check in the existing cron (`index.ts:335`) for tickets older than 15 min.
- Structured `log.info('push.send', {message_id, tokens, status})` lines (Workers Logs observability is already on in `wrangler.toml`).
- An admin "Delivery" row per message.
- A dev-only "Push debug" panel in the app: registered token suffix, permission state, last push received.
- To separate backgrounded from killed: log `AppState` at receipt plus the `getLastNotificationResponseAsync` path.

#### Q9 — Context bleed (WP-017): **proven by code, and explains why it never reproduced**
Mechanism in CC-04. It "hasn't reproduced since 51–57" because, in dev builds, **every thread id is forced to the same conversation** (CC-01). Two different conversations can't bleed when every navigation resolves to one id. In TestFlight (prod), the window is real: a push tap or a `workinpros://message/<id>` deep link while another thread is focused.
**Repro once CC-01 is removed:** open thread A, then `xcrun simctl openurl booted workinpros://message/<B-id>` (`links.ts:181`). Watch the header, messages and composer.

#### Q10 — The 1,735-line file
**Split it, but as part of the fixes, not as a standalone refactor.** The size isn't the risk. The coupling is: one closure scope owns data loading, polling, keyboard, sheets and rendering, which is how CC-04 and CC-10 happened.
Boundaries:
- `inbox/InboxScreen.tsx`
- `thread/useThreadData.ts` (load, delta, poll, mark-read, cache; **keyed by id**)
- `thread/MessageRow.tsx` (**`memo`**, the perf win)
- `thread/ProposalCard.tsx`
- `thread/ThreadComposer.tsx` + `thread/drafts.ts`
- `thread/ChatPhoto.tsx` + `thread/ChatPhotoViewer.tsx`
- `thread/keyboard.tsx` (ThreadChatScrollView, KbRoot, Sticky, GestureArea)
- `thread/ThreadScreen.tsx` (composition)

**Regression risk:** `inbox.test.ts` pins source text of `messageScreens.tsx` (e.g., `/navigation\.navigate\('Thread'/`). Splitting breaks pins, like the 12 known-stale PA-27 pins. Update pins in the same step, one extraction per build, and verify each on camera.

### 4. What you got right (don't undo)
- **kbc native path (build 60) and the build-63 sign fix.** The math matches the library source.
- **Composer isolation and per-conversation drafts:** keystrokes don't re-render the thread.
- **Optimistic sends with no full reload on send** (`:1024-1028`).
- **WP-001 server fix**, `after`/`before` cursors with a rowid tiebreak (`queries.ts:2699-2738`). It's correct, and it already provides load-older's server side.
- **Delta cursor derived from confirmed rows only** (`:886-891`; `local-` ids force a full load).
- **The fail-closed loopback guard** (`api.ts:25-26`). Correct, and I recommend no change.
- **Accept flow:** the DB trigger supersedes and enforces one accepted proposal per booking (`0066`), the update is conditional, and the client refreshes on 409.
- **Read gates for `load()`** (`http.ts` `ReadGate`). The pattern is good; it just needs to cover `pollDelta` as well.
- **One-conversation-per-pair uniqueness** (`0011`).
- **Pollers are focus-gated** (Inbox, You, JunkIt, Thread), so PA-15's "sprawl" is mostly not running concurrently.
- **Private chat media proxied with party checks** (`files.ts:46-52, 132-140`).

### 5. Priority 2 — whole-app findings
| ID | Sev | Evidence | Finding | Fix |
|---|---|---|---|---|
| P2-01 | High | `api.ts:161`, `cache.ts:86-95,192` | Same as CC-02, app-wide: every mutation anywhere (save profile, toggle a setting) retires all in-flight reads on all mounted tabs and empties the offline cache. The offline fallback (`api.ts:104-108,145-149`) is almost always empty. | Targeted invalidation by path prefix |
| P2-02 | Medium | `pagerTabs.tsx:57,65-72` | The mounted set only grows. Every visited tab stays mounted under the stack forever. `ensureMounted` during a drag (`:123`, a `runOnJS` per frame) mounts a whole tab tree **mid-gesture**, so the JS thread stalls and the incoming page is blank. | Pre-mount neighbors on settle (or idle), not during the drag. Do the rounding in `useAnimatedReaction`. |
| P2-03 | Medium | `pagerTabs.tsx:109-110` | The pan has no coordination with inner horizontal scrollers (`activeOffsetX ±14`, `failOffsetY ±18`), hence the portfolio-strip conflicts | Inner strips via RNGH `ScrollView` / `Gesture.Native()` with `blocksExternalGesture`, or `requireExternalGestureToFail` |
| P2-04 | Low-Med | `dashVisual.tsx:150-175` | The hero crossfade `setInterval(7 s)` keeps running when the tab is blurred **and while a thread is open on top**: a periodic JS re-render plus three animations during chat | Pause on blur (`useIsFocused`). Consider `freezeOnBlur` on stack and tab screens. |
| P2-05 | Low | `geo.ts:1`, `api.ts:17`, `usZipsData.ts` (a single 804 KB string literal) | PA-14 is **overrated** on CPU: it's one string, so module eval is cheap. It's still on the cold path (App → api → geo) and costs ~0.8–1.6 MB of memory and bundle/OTA size. | Move `reverseGeoPath` out of `geo.ts`; lazy-`require` the ZIP data |
| P2-06 | Low | `leadsTab.tsx:3-4`, `scheduleTab.tsx:2-3`, `openingMark.tsx:2` | PA-12 is **overrated**: remote images already use `expo-image`. RN `Image` is used for bundled assets only. | None needed |
| P2-07 | Medium | `App.tsx:19-48` | A single app-wide ErrorBoundary: one screen crash replaces the whole app UI | Per-route boundary for Thread and the big tabs |
| P2-08 | Medium | `api.ts:91` | Mutations have no timeout (the real part of PA-10) | 30 s default, 120 s for multipart |
| P2-09 | Low | grep of non-backup source | **255** hex literals / **49** distinct colors (vs. the handoff's 195/42; the drift is growing) | Tokenize the top 10 colors first (`#E10600`, `#FFFFFF`, …) |
| P2-10 | Process | — | **Dev builds overstate jank.** `__DEV__` JS is several times slower, and release builds can't hit local (by design). Judge relative improvements in dev, and judge the final feel on TestFlight with read-only flows. | — |

**Top 5 likely frame-drop sources today:**
1. Thread open settle (CC-09)
2. cacheClear-triggered reload cascades (CC-02/P2-01)
3. Row rebuild and `renderItem` churn during keyboard and scroll (CC-10)
4. Mid-swipe tab mounting (P2-02)
5. Full-resolution image download and decode in photo threads and portfolio strips (CC-11)

**Instrument first, all local:**
- A dev-only `<Profiler id="Thread" onRender>` that logs commits over 8 ms
- The RN Perf Monitor (UI/JS FPS) overlay while recording
- Xcode Instruments (Time Profiler + Hitches) on a device dev build
- A local message-volume seed: 500 messages and 20 photos in one thread, via SQL against local D1, or `devMarketplaceSim`

**PA re-rating:**
- **Under-rated:** PA-25 (now CC-02, should be High) and PA-10 (mutations)
- **Over-rated:** PA-12, PA-14 (CPU), PA-15
- **Wrong:** PA-11, PA-23

**What the audit missed:** CC-01, 02, 03, 04, 05, 07, 08, 11 (the auth-less first request), 12, 15, 16, and 17.

### 6. Where this handoff disagrees with the code
| Handoff claim | Code says |
|---|---|
| §2.4 `test-chatviewer-20261110` is a thread with 1 text + 3 photos | Local D1 has its 4 messages but **no conversation row**. The photos use `portfolio/` (public) keys. |
| §4.1 "Message rows are memoized" | The row **array** is one `useMemo` (`:1194`). No row is a memo component, and `renderItem` changes identity every render (`:1410`). |
| §4.1 Mark-read race "fixed build 51 by ordering/awaiting correctly" | Mark-read on focus is still fire-and-forget and concurrent with the GETs (`:923-929`). The "fix" is a retry. The cause is the epoch design (CC-02). |
| §4.1 / §6 proposal poll "~16 s class" | Proposals refresh on **every** 4 s tick (`:944-948`), plus a full load on change. |
| §4.1 `api.messages.sendPhoto` at `api.ts ~L367` | It's `sendAttachment`, at `api.ts:363`. |
| PA-10 "no request timeout" | GETs have a 20 s timeout plus 2 retries (`http.ts` `GET_TIMEOUT_MS`, `api.ts:91`). **Mutations** have none. |
| PA-11 "online flag has no producer" | `App.tsx:55-60` NetInfo calls `setOnline`. |
| PA-23 "no global ErrorUtils handler" | `reportError.ts` `installClientErrorReporting` calls `ErrorUtils.setGlobalHandler`, invoked at `App.tsx:17`. |
| §6 PA-06 "confirm whether whenAtEnd covers it" | It doesn't. `whenAtEnd` only controls the keyboard lift (CC-13). |
| WP-021 "suspected" | Code shows a 7-day TTL and no renewal path (CC-16). |
| §4.4 build 56 | Can't be audited: the inverted code wasn't saved (`before-invert56` = `before-cover57`, byte-identical). |
| Local seeds used for the PA-29–33 tests | Unusable in dev builds because of CC-01. Treat PA-29–33 as **unverified**. |

### 7. Proposed implementation order
Each step is one change, testable in the simulator, smallest risk first. Steps marked **[deploy]** touch the worker. Group them into one approved deploy after local verification.

| # | Change | Verify on camera / locally |
|---|---|---|
| 0 | **CC-01**: remove both dev overrides. **CC-17**: re-seed local chat-photo thread (local D1 only). | Tap each of the 3 test threads and confirm the header and messages match. Then re-run the PA-29–33 checks for real. |
| 1 | **CC-02**: exempt `/conversations/:id/read` and `/messages` from `cacheClear` | Open a thread with unread messages: proposals appear on first paint. Wrangler log shows no duplicate GETs. |
| 2 | **CC-04**: key `ThreadScreen` by id, plus `getId` | Thread A open, `simctl openurl workinpros://message/<B>`: clean B, empty composer, A's draft still in A |
| 3 | **CC-20 + CC-10 (part)**: single mark-read; drop native-mode `useKeyboardHandler`; stable `renderItem` | Keyboard open/close and interactive dismiss unchanged on camera. Profiler commits shrink. |
| 4 | **CC-13/19**: `onEndVisible` → "New messages ↓" pill; `freeze={!!sheet}` | Scroll up, send from the second sim: pill appears, no yank. Open a sheet with the keyboard up: the list doesn't jump. |
| 5 | **CC-11 (client)**: auth-ready image source + `onError`; resize on pick | No 401s in wrangler log. Upload size about 400 KB in the `media` table. |
| 6 | **CC-03/05 [deploy]**: `waitUntil(createNotification)` plus push logging | Local: wrangler log shows the push attempt complete after the response. Send latency drops. |
| 7 | **CC-08 [deploy]**: proposal notifications, hide scheduling pre-booking, newest-page GET, busyRef | A proposal on a lead shows guidance, not "job finished." A push arrives for a proposal. |
| 8 | **CC-07 [deploy]**: fix the conversation context update and gate on booking status | Seed: completed project, then a new quick job with the same pair. Scheduling is allowed. |
| 9 | **Q4 [deploy + migration]**: client_id, dedupe, return full row, retry UX, mutation timeout | Airplane mode mid-send, then retry: one message. Quick "ok, ok": two messages. |
| 10 | **CC-12**, then a **FlashList v2 spike behind a flag**, then **load-older (Q3)** | 500-message seed: open lands at the bottom with no settle; scroll up loads 50 without a jump. |
| 11 | **Q10 extraction** (MessageRow, useThreadData…), one per build, with test pins updated | Full messaging smoke test per build |
| 12 | **Q8 observability [deploy]**: push_log + receipts in the cron; bell and Inbox tab badges (CC-15); session renewal (CC-16) | Admin view shows ticket and receipt per message |
| 13 | **Q1 push-poke**; revisit Durable Objects only if volume demands it | Foreground push triggers an immediate delta (<1 s) |

*No secrets, tokens or customer data appear in this report. All database observations come from a copy of the local development database.*
