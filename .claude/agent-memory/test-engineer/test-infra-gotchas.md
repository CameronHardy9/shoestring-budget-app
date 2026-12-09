---
name: test-infra-gotchas
description: Non-obvious traps in the Shoestring e2e stack and tooling that broke or nearly broke tests/ (Vite proxy, vitest BASE_URL, formatter unescaping, pool size)
metadata:
  type: project
---

Learned building Phase A (2026-11-14/16):

- **API suites must hit the backend directly, not the Vite proxy.** Vite answers OPTIONS itself (204 + CORS headers), which breaks the contract's "unknown method = 404, no CORS" rules. make e2e / e2e-up export API_URL (since 2026-11-16, also into the visual container).
- **Since 2026-11-16 an edge proxy sits in front of backend and Vite (TRUST_PROXY_HOPS=1).** Per-client IPs only via X-E2E-Client-IP (ApiClient `clientIp`); the default peer IP is the Docker gateway and differs on Linux CI. tests/scripts/stack.sh is gone: use make e2e-up/e2e-down.
- **Vitest sets process.env.BASE_URL = "/"** (Vite base), so never use BASE_URL presence to detect the stack. env.ts keys off APP_ORIGIN.
- **A format-on-write hook rewrites `"‮"` escapes into literal characters.** Literal bidi/zero-width chars then trip Semgrep's Trojan Source rule. Build such strings with String.fromCodePoint, and grep for invisible chars after editing.
- **Backend DAL pool is 5.** Holding a DB lock that blocks 5 requests starves the pool, so later requests hang instead of answering. For F-45 "in flight", block exactly one request (4 sequential failures + 1 blocked by an EXCLUSIVE lock on auth_throttles).
- **The outbox is not cleared by /api/_test/reset.** resetStack also calls DELETE /api/_test/emails.
- Frozen clock + test login: sessions expire after 30 days of the frozen clock, so sign in again after advancing more than 30 days.
- frontend/src/App.test.tsx "auth guard" tests flaked once under the parallel `make test` load (stuck on Loading). Reported to frontend-engineer 2026-11-16.

- **Vite dev sends no CSP** (and injects inline styles in dev), so the CSP gate runs on the production build: tests/scripts/prod-server.mjs serves tests/.prod-build with the backend's headers copied from /api/healthz. Coordinator ruling 2026-11-16: SPA/static header checks belong to image-smoke, not e2e.
- **axe flags React Aria's LiveAnnouncer** (transient `div role=img` with a dangling aria-labelledby in `[data-live-announcer]`); exclude that node only, as frontend/src/test/axe.ts does.
- React Aria injects usePreventScroll's <style> only on iOS; Playwright's iPhone emulation needs navigator.platform overridden to "iPhone".
- page.request shares the browser context's cookie jar, so POST /api/_test/login there signs the browser in.
- The Bash auto-mode classifier sometimes fails repeatedly; after 10 misses in a row the turn stops. Switch to Read/Write work and retry later.

**Why:** each of these cost a debugging round or would mislead the next person.
- **Recurring backend pattern: count-then-hit limits** are not race-safe. The reset-request per-address rows had it; fixed 2026-11-16 as F-57 (reserve first: add, compare, refund). Look for the pattern in new limits. A deterministic race test is hard because the per-IP upsert runs before the count; the owner has not asked for an API burst test.
- Timing (F-22) tests: run known/unknown samples concurrently and compare medians; observed gap ~1 ms on OrbStack, all ~1020-1060 ms.
- **Taps right after navigation (2026-11-16):** two lost taps on iphone-webkit (/more layout shift; quick-add + inert while the budget loaded) were fixed in the product on fix/loading-tap-targets, not by test waits; j2 now holds GET /api/budgets/{id} with page.route to prove + works while loading. Diagnose such flakes from the trace timeline (click time vs API responses).
- **Flaky area: /api/_test/reset deadlock (40P01), once in ~8 runs (2026-11-16).** The reset's one-statement TRUNCATE of all tables can deadlock with the backend healthcheck's /api/readyz reads (docker-compose.yml polls readyz). Shows as "test hook POST /api/_test/reset answered 500" in whatever test is next. Reported to data-engineer/backend-engineer; not a test bug.

**How to apply:** check this list before changing tests/support or adding concurrency tests. Related: [[test-data-strategy]].
- **bfcache under Playwright (verified 2026-11-16, PW 1.65):** Chromium gets `--disable-back-forward-cache` by default, and the headless shell never caches anyway (CDP reason BackForwardCacheDisabledForDelegate). It works with `channel: "chromium"` plus `ignoreDefaultArgs: ["--disable-back-forward-cache"]`, but then `page.goBack()` must use `waitUntil: "commit"` (a restore fires no load event, so the default hangs). Playwright's WebKit never restores from bfcache, headed or headless.
- **WebKit screenshots inject `<style>body {}</style>`** (inPagePrepareForScreenshots, sync animations). The violation has an empty `sample` (no 'report-sample' in the CSP) and the event target is the document, so it can only be identified by line/column in the evaluated helper (5:30 in 1.65). Chromium injects nothing. Caret hiding uses inline style via CSSOM, which CSP allows.
- `exposeBinding` survives navigations; use it for anything collected from the page across documents.
- **Building RegExps from strings (2026-11-16):** CodeQL `js/incomplete-sanitization` fails PRs on partial escaping, and Semgrep's `detect-non-literal-regexp` taints every function parameter that reaches `new RegExp`, ignoring escaping. Use `support/regex.ts` (`escapeRegExp`, `openApiPathRegex`, `templateRegex`, `endsWithRegex`); its private `compile()` holds the one justified nosemgrep. `RegExp.escape` exists in Node 24 but the tests tsconfig lib is ES2024, so it isn't typed.

Learned on the Sentry PR (2026-11-17):
- **parseStackFile only read `[A-Z_]+` keys**, so `E2E_SENTRY_DSN` (digits) in tests/.env.stack was silently ignored; fixed to `[A-Z][A-Z0-9_]*`. Any new stack variable with a digit was invisible before.
- **WebKit mutes errors thrown from Playwright init scripts** (ErrorEvent.error null → report.ts sends "Script error"); promise rejections are not muted. Use a rejection when the test needs the real message on WebKit.
- **At addInitScript time `document.documentElement` can be null**: `MutationObserver.observe(document.documentElement)` throws and silently kills the rest of the init script. Observe `document` with subtree.
- Sentry envelopes: the SDK adds `sdk.integrations/packages/settings{infer_ip:"never"}` AFTER beforeSend; Sentry's fetch transport sends Referer origin-only (strict-origin). Probe real envelopes with a throwaway spec before writing allowlists.
- Service workers DO run under Playwright on both csp-prod engines (localhost is a secure context; prod-server serves /sw.js). Only sw-first-visit.spec.ts allows them.

Learned on the offline PR (2026-11-17, PW 1.65):
- **`context.setOffline` works on all three journey projects:** navigator.onLine flips and `offline`/`online` fire (what TanStack's onlineManager needs; a `page.route` abort does not pause reads). It did NOT close Vite's open HMR socket in a probe, but offline.spec.ts mocks it with `page.routeWebSocket` anyway and asserts no reload (a closed socket = Vite polls then `location.reload()`).
- **Every screen is lazy:** offline, a never-fetched screen module fails to import on the dev server. Preload online with `import("/src/app/lazy-screen.tsx").preloadAllScreens()` in page.evaluate (same module instance), which caches no data.
- An offline (refused) fetch still emits Playwright `request` events with its headers (Idempotency-Key observable). `page.request` ignores setOffline.
- **Recurring false-alarm class: digit patterns vs clock-derived IDs (2026-11-17).** The Sentry gate's `8765` amount regex matched "-8765-" inside a UUIDv7 (leading groups = clock), only at certain times. Mask UUIDs, 32-hex IDs and lineno/colno/timestamp/status_code values first (support/pii-scan.ts, unit-tested). Apply the same masking to any new "value must not appear" scan.

Learned on the quick-add chips (2026-11-25, PW 1.65):
- **A held touch can't be faked natively.** In Chromium's emulation a 1.2 s CDP touch still ends in mousedown/click (no long press); WebKit has no CDP. A slow press must be scripted pointer events (`slowPress` in j2), labelled as such, plus a RELEASE-CHECKLIST line.
- **`toHaveValue` is not "React has rendered it".** The display amount's width (value.length ch) lagged a keystroke behind the DOM value in ~6 % of runs. Before comparing rects, type text that doesn't change the layout (4 characters) instead of waiting.
- **A page that is too wide on Chromium mobile grows innerWidth and shifts fixed elements, so "+" taps hang until timeout** (screenshot panned). Overview had this; fixed on fix/long-category-names, guarded by `e2e/no-sideways-scroll.spec.ts` (add new screens there; add new contract limits to its data).
- Visual-only run without `make e2e`: e2e-up stack + e2e.sh's docker run; `CI=1` inside the container never writes a baseline (compare), empty CI writes missing ones.
- Long negative checks: run them in the background, and never edit the spec while they run.
- **A scripted `blur()` inside the sheet doesn't last:** React Aria's focus trap refocuses the field in a frame, so "Done closes the keyboard" can't be simulated; leave it to RELEASE-CHECKLIST.

Learned regenerating visual baselines (2026-11-24, PW 1.65):
- **Regenerate = delete the PNGs, then `make e2e`** (no update-snapshots knob in .github/scripts/e2e.sh; local config is `updateSnapshots: "missing"`). A "writing actual" test PASSES in 1.65, so the regenerate run proves nothing: always run `make e2e` a second time to compare. A full run takes about 7.5 min.
- `snap()` now asserts no `data-testid="loading"` before every shot: the page-level loader is `position: fixed` (data-placement="viewport") and can sit over finished content, and an inline one can hide behind a sheet's scrim.

Learned on the page loader full-cycle test (2026-11-24, PW 1.65):
- **All Playwright configs force `reducedMotion: "reduce"`**, so only `e2e/page-loader.spec.ts` sees the lace's cycle hold. A new motion-dependent check must `test.use({ reducedMotion: "no-preference" })` and expect ~6.4 s per run.
- Timing the loader: a MutationObserver installed with addInitScript, sampling the DOM on `performance.now()` per batch, matched the 3200 ms boundaries within ~5 ms on both phone engines (local OrbStack). Hold a request until 1.5 cycles in, so an "as soon as loaded" bug misses by ~1600 ms (verified: it fails by 1559 ms under reduce).
- **React Suspense hides, it doesn't re-render (CI run 45469953508, 2026-11-24):** when a tree already on screen suspends, React sets `display: none !important` on its top host node and leaves its props stale. AppShell's `<main>` kept `inert` false under the page-loader cover; WebKit hit it by timing, Chromium didn't. For "every X must be Y" DOM checks, skip elements where `!el.checkVisibility()`, and observe `style`/`hidden` too so the unhide is sampled. Hold the lazy screen's module with page.route to make the path deterministic.
- Resource timing on the dev server: use a PerformanceObserver (`buffered: true`); hundreds of Vite modules overflow the getEntries buffer. Both WebKit and Chromium report dynamic-import module fetches.

Learned on the keyboard-focus journey (2026-11-24, PW 1.65):
- **Focus tests on touch:** `locator.tap()` works on iphone-webkit and pixel-chromium; desktop-chrome has no touch (skip with a reason). Playwright WebKit's Tab DOES reach buttons and radios. **WebKit fires no focusout when the focused element is removed**, so a lost handoff shows up only as `activeElement === body`. Put activeElement in failure messages, not just a focus trail.
- **Keyboard simulation works:** `Object.defineProperty(visualViewport, "height", {get})` plus `visualViewport.dispatchEvent(new Event("resize"))` drives the app's useKeyboardInset on both engines. Prove it took effect (sheet bottom ≤ innerHeight − lift) before asserting the cap.
- **Negative checks while other agents edit in parallel:** back up the exact files right before mutating, restore with a `trap` and compare byte-for-byte. A `git diff` snapshot taken earlier can go stale when another agent edits the frontend at the same time (it happened). Keep the mutation window short, and say in the report that a parallel edit to a mutated file inside that window would be overwritten.
- tests/ tsconfig has `erasableSyntaxOnly` (no constructor parameter properties). DOM lib types `Element.textContent` as string, so `?.`/`??` on it fails no-unnecessary-condition.

Learned on the opening / month-switch e2e (2026-11-25, PW 1.65.1):
- **Skip the 3.2 s opening in a full-motion test:** `page.emulateMedia({reducedMotion:"reduce"})`, goto, then switch back to `no-preference`; page-loader.ts reads matchMedia live. Saves ~3-6 s per project.
- **Negative checks on the dev server:** Vite strips comments (esbuild), so grepping the served module for a marker comment proves nothing; a mutation that makes the app crash also "fails" the test. Read the failure message: it must be the assertion you meant. Put the check that names the cause before the vacuity guard, and give `click({trial:true})` a short timeout (default = the 60 s test timeout).
- Locally, after a Playwright bump, `pnpm exec playwright install chromium` is needed (webkit and chromium can be out of step); "Executable doesn't exist" is not a test failure.
- Never `grep` tests/.env.stack broadly: the DB URLs hold (throwaway) passwords; match `^BASE_URL=`.
- **WebKit re-fetches a module (same URL) when a second dynamic import starts while the first fetch is pending** (held with page.route); Chromium doesn't. Never assert an exact request count for a held module; count API requests instead.

Learned on the sideways-scroll spec (2026-11-25, PW 1.65.1):
- **Leaving a page by `page.goto` while a lazy screen is loading** (e.g. right after an in-app redirect) makes WebKit reject the aborted import: React reports "Importing a module script failed." as an uncaught page error, ~50 % of runs. Wait for the destination's content first. Idle preloads don't do this (their rejection is caught). The frontend has no error boundary (reported 2026-11-25).
- Soft assertions with the screen, width and furthest element in the message make one run list every bad screen; undoing only Overview's `grid-cols-1` fails the Table view only (names wrap now), so the chart needs the pre-fix files to go red.
- **maxDiffPixelRatio 0.002 hides small changes** (364 px at 320x568): 4 of 6 stale quick-add shots still passed the compare. Byte/pixel-diff old vs new yourself after regenerating. No Python PIL here: diff with a Playwright page and canvas.
- `rm "$VAR/…"` in a loop is blocked by the permission check; delete baselines by literal absolute paths.
- API calls from one test share the 300/min global IP limit and the clock is frozen: count navigations before writing screen × width loops (resize instead of reloading).
- **Flaky: sessions.spec.ts "after sign-out, Back" on iphone-webkit (2 of 25 on this branch, 1 of 40 with main's frontend).** Page error "/…/api/budgets due to access control checks" = a GET /api/budgets cut off by the document replacement. Likely cause: signOut runs queryClient.clear() while More is still mounted, so it refetches before location.replace. Reported to frontend-engineer 2026-11-25; not hidden in the test. WebKit words an aborted fetch this way; it is not CORS.
- A failing Playwright run stops `make e2e` before the visual step, so a red e2e proves nothing about baselines.

Learned on checkbook mode (2026-12-08, PW 1.65.1):
- **Same-date list order is creation order:** db/src/ids.ts UUIDv7s are monotonic within one process, so rows created later on the same date sort newer. Visual data may rely on it; a tie across a date boundary or an income-only row would otherwise reorder balances.
- **Regenerating only some baselines:** delete those PNGs, then run e2e.sh's container `docker run` by hand against the e2e-up stack (`set -a; . tests/.env.stack`, plus HOST_UID/HOST_GID, `CI=` empty) with `pnpm --filter ./tests run visual -g "<name>"` (~1 min instead of 8). Then a full `make e2e` to compare everything. The image runs Node 26 (engine WARN only).
- A visual baseline is only as good as its first screen: iPhone SE is 320x568, so put the states under test (e.g. settled vs unsettled) in the top ~3 rows.

Learned fixing the checkbook colour race (2026-12-09, CI on PR #46):
- **Computed colours lag in WebKit under reduced motion:** index.css sets `transition-duration: 0.01ms !important` (property `all`), so a class change is a pending transition; headless WebKit shows the start value until its next rendering update (up to ~820 ms). Use `toHaveCSS`/`expect.poll`, never a one-shot getComputedStyle after a state change (rule now in tests/CLAUDE.md).
- Running any Playwright spec in the pinned container: the e2e.sh `docker run` with `pnpm --filter ./tests run ui <spec> --project=... --repeat-each=N` instead of `visual` (no prod build needed for non-csp-prod specs). 18 checkbook tests ~36 s; 120 on iphone-webkit ~3.6 min.
