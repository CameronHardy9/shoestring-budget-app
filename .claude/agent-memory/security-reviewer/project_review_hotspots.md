---
name: project-review-hotspots
description: Recurring weakness patterns found in Shoestring's design; check these first in every implementation diff so reviews go deeper, not wider
metadata:
  type: project
---
Patterns found in the 2026-11-12 and 2026-11-13 contract reviews that tend to come back in code:

1. **Token lifecycle on revocation.**
   - Revocation events must kill open `user_tokens`.
   - Email-change confirm needs the user's own session.
   - Re-review: **cancel tokens form a chain**. Using a later cancel token must never delete an earlier one (F-33, High). Check every "delete other tokens" statement for this ordering.
2. **De-noising rules that the attacker controls.**
   - Anything keyed on User-Agent-derived values (browser/OS vocabulary) can be spoofed. The new-sign-in "skip same device" rule silenced the main R-1 control (F-34).
   - I had suggested that de-noising myself, so don't propose noise filters on detective controls again.
3. **Public repo means public logs.**
   - Admin commands now run only as Cloud Run jobs.
   - The nightly backup still runs in GitHub Actions with a read-all DB credential (F-17 residual). Watch that workflow for third-party actions or npm.
4. **Error paths bypass redaction.** Postgres `detail` carries row values; Sentry breadcrumbs, URL fragments and IPs leak too. Look at error serializers and Sentry init (F-06, F-07).
5. **Proxy trust.** `trustProxy` is the hop count (1 for Cloud Run domain mapping, pending V26), never `true`. The Cloudflare fallback needs my sign-off (F-08).
6. **Test hooks.**
   - Dev entry only (ADR-0009).
   - The dist grep must match `_test` or a sentinel, not just `/_test/` (F-10).
7. **Routes outside BudgetScope.** Deleted-budget routes use `{deletedBudgetId}` and `x-budget-role: none`; they need their own branded scope (F-36). Any new route that escapes the `{budgetId}` startup check deserves the same scrutiny.
8. **Free-tier quotas and Cloud Run CPU throttling.**
   - Email budget of 60 per day, argon2 memory, denial of wallet.
   - Work after the response is unreliable on Cloud Run, so inline sends with timeouts are the accepted pattern (F-22 deviation).

9. **Ops/IAM isolation claims (ops review 2026-11-13).**
   - "No actAs" does not isolate a Cloud Run job: project-level `run.developer` can still get, delete and execute-with-overrides it (F-39). Check resource-scoped bindings.
   - Restores need a provenance check on the chosen object.
   - Operator steps that pipe keys through `pbcopy` leak via Universal Clipboard (F-40).
   - F-03-style operator-MFA checklists must include the passkey-sync account (Apple ID / iCloud Keychain).

10. **Code-level boundary bypasses (first code review, data layer 2026-11-13).**
    - Brands plus a runtime registry are only as strong as their constructors. Grep for any *exported* function that mints a scope (F-41: `issueBudgetScope`). A registered scope passes both the type checker and the WeakSet.
    - The package `exports` map does not stop relative imports (`../../db/src/...`). Semgrep must ban specifiers into `db/(src|dist)/` and all `kysely` imports outside db/, not just `{ sql }`.
    - "Local host only" URL guards that check `new URL().hostname` can be bypassed with `?host=` (pg-connection-string and lib/pq both honor it; verified). Require the driver's own parser (F-42).
    - Dev-only CLIs (seed, testing) ship in the prod image when `package.json` `files` includes `src`/`dist` and the backend uses `pnpm deploy`. Every such CLI needs its own environment guard (F-43).
    - Postgres PUBLIC keeps database `TEMPORARY`/`CONNECT` unless revoked. "No DDL" checks must test `create temp table` (F-44).
    - Deferred FKs move failures to COMMIT. Check that the backend error serializer handles commit-time SQLSTATEs (F-07).

11. **Backend code review (2026-11-14, `feat/backend-api`).**
    - **Check-then-record limits race.** `assertUnder`/`rollingCount` before the work and `hit` after it lets a parallel burst through, and the DB pool's FIFO queue makes that reliable. It mattered for MFA (F-45). Race-free only: atomic `hitOrThrow` upserts, or `UPDATE … WHERE n < limit RETURNING`. Grep every new limit for this order.
    - In-memory maps keyed by client data (IP /64s) need eviction by window end and a hard cap (F-46).
    - `pnpm deploy` copies the whole package unless `files` is set or the Dockerfile allowlists `/out`. "Physically absent" claims must be checked on the image, not on `dist` (F-47).
    - Plain-text defanging must cover Unicode dot equivalents (U+3002, U+FF0E) and bidi controls (F-48).
    - Lock-order questions: read the *other* path's first lock. `acceptInvitation` is safe because the owner's deletion request locks every owned budget row first.

    - **READ COMMITTED plus `FOR UPDATE OF b`:** after a lock wait, Postgres re-checks only the locked row. Joined columns (for example `u.status`) keep the statement's old snapshot. Any status rule must be re-read in a statement issued *after* the lock (F-49).
    - The local `image-smoke` reuses `<sha>-dirty` image tags, so check the image's build time before trusting a local smoke run.
12. **Frontend code review (2026-11-14, `feat/frontend`).**
    - **"Imported first" is not "runs first" in a bundle.** Rolldown has no strict execution order: shared chunks imported by the entry evaluate before the entry's own top-level code. Verify ordering claims in the built `assets/index-*.js`, not in the source (F-50). Re-check this when Sentry lands.
    - Swallowed `catch {}` around security-relevant requests (logout) turns a failure into a false "done" (F-51). Grep `catch {` in auth flows.
    - `no-restricted-globals` doesn't see `window.x`. Storage bans need `no-restricted-properties` too (F-52).
    - Smoke and header tests that probe only `/api/healthz` miss the HTML document, where the CSP matters (F-53). Probe the image by hand: run it with a bogus `DATABASE_URL`; the server starts and serves static files.
    - In-memory state that survives re-login (draft stash, return path) must be bound to the user ID (F-54).

13. **Test-suite review (2026-11-16, `feat/test-suite`). Judging whether a test proves its claim.**
    - **Per-document collectors.** `addInitScript` arrays (`window.__x`) reset on every navigation. A teardown check reads only the last document, so any `page.goto` mid-test drops earlier events (F-55). Collect them Node-side (`exposeBinding`).
    - **Behaviour vs mechanism.** A "Back after sign-out" test can pass on a plain reload. To prove bfcache, assert `pageshow.persisted` (F-32 stays unverified until then). The Vite dev server's HMR socket can make a page ineligible for bfcache.
    - **Gates against the dev server are vacuous.** Vite sends no CSP, so only the csp-prod and visual projects (`tests/scripts/prod-server.mjs`) test the policy. prod-server copies headers from `/api/healthz`, so it proves nothing about what the image serves on `index.html` (F-53).
    - **Single-IP stacks can't test IP-keyed rules** (F-21's (email, IP) key, F-08 XFF). Check before accepting such a claim.
    - **Test env precedence.** In tests/support/env.ts the process env beats `.env.stack`, with no local-only guard on DB URLs (F-56). HTTP paths fail closed through the `_test/reset` = 204 probe; direct DB connections don't.
    - Read test names against their bodies: "single-use challenge" tested cross-session binding instead.

14. **Hardening review (2026-11-16).**
    - **One-shot notices keyed on `=== N` over a non-atomic sum** (`rollingHit` is upsert then sum) are skipped when two hits interleave, and the attacker controls that concurrency (F-58). The right pattern is a dedicated `reserve(noticeKey)` with `count === 1`, as for `mfa:locked_notice`. Grep for `=== LIMIT` near rolling counters.
    - Every new limit: grep for `count`/`rollingCount`/`assertUnder` followed later by `hit`. Read-only pre-checks are fine only when a reservation enforces the limit afterwards (F-57).
    - Test proxies that honour a spoof header (`X-E2E-Client-IP`) are fine only if they are confined to test compose and dockerignored paths. Verify against .dockerignore and the Dockerfile COPY lines each time.

15. **Sentry review (2026-11-17, `feat/sentry`).**
    - **"Rebuilt in beforeSend" isn't the whole wire.** The SDK adds things *after* `beforeSend`: `_enhanceEventWithSdkInfo` merges `sdk.settings` (`infer_ip`), integrations and packages, plus envelope headers. Check the SDK source in node_modules/.pnpm and the e2e envelope test, not just the scrub function.
    - **Stack frames are parsed from `error.stack`, which starts with the message.** Multi-line messages can produce fake frames on both sides (F-59). Any allowlist that keeps frames needs bounded `filename`/`function` charsets.
    - **Alert thresholds vs cutoffs.** If a detective alert sits above a cutoff that the attacker's traffic can't cross (non-priority mail stops at 60%, alert at 80%), the alert never fires for that attack (F-60). Compare every alert threshold with the limit it is meant to watch.
    - **devDependencies bundled into dist are runtime code** (@sentry/node). Never dismiss their advisories as dev-only (F-61). Check the dist chunk's source map to see what actually ships.

16. **Sentry follow-ups (2026-11-17).**
    - **"Is this text from the message?" checks must see what the parser saw.** @sentry/core `createStackParser` rewrites `(error: X)` to `X` in each line before parsing, so verbatim-substring checks against the raw message miss crafted lines (F-62). To test any frame filter, run the real `defaultStackParser` from node_modules under Node 24 (scrub.ts imports fine with type stripping), not a hand-written stack.
    - **V8 fixes the `stack` header at the first `.stack` read.** If the message is mutated after that, any header-length logic built from the current `message` is wrong. A shorter message exposes old lines as frames. Fail closed with an exact-prefix check.
    - CodeQL's `js/insufficient-password-hash` fires on HIBP SHA-1 and on keyed HMACs (recovery codes, throttle keys) by name heuristics. These are false positives under the F-04 design.

17. **Offline/F-62 review (2026-11-17).**
    - **The SDK parses more lines than "the message tail".** It skips only lines containing `Error: `, so with a name that doesn't end in `Error` (`ReauthCancelled`) the header's first line is parsed, and so is every line of a multi-line `name` (F-63). A haystack must hold every line the parser doesn't skip.
    - **Bounded walks must fail closed at the cap.** `reachableErrors` counted non-Error objects toward 32 and stopped quietly, so an SDK-reported child could go unchecked (F-63). Check what counts toward a cap and what happens when it is hit.
    - Mutation `networkMode: "always"` removes queued writes; that's safer. Idempotency is `(user_id, key)` + request_hash with path params, so key reuse can't cross users or budgets.

18. **Pre-deploy / runbook review (2026-11-17).**
    - **`git show "$X:path"` with an empty `$X` reads the index copy**, and `git cat-file -e` passes too (verified). Any runbook that builds a revspec from a command's output needs a format check plus `merge-base --is-ancestor … origin/main`, especially when it runs as a privileged DB role (F-64).
    - **`gcloud run services describe … .spec.template` is the latest revision, not the one taking traffic.** After a rollback they differ, so don't trust "serving SHA" claims built on it.
    - **Hop counts apply to every public path.** `run.app` and the domain mapping both reach the service, so V26 must measure both and they must match (F-65).
    - Inspect images, not scripts: `docker image inspect` (Env, Labels), `docker history --no-trunc`, and a node file walk with `--network none`. Check that the image's build time is after the last Dockerfile edit.

19. **Publish / OIDC review (2026-11-17).**
    - **Check the actual OIDC `sub` format** with `gh api repos/<r>/actions/oidc/customization/sub` before trusting any WIF subject. Immutable subjects change the string. When a binding fails closed, operators tend to widen it to a `principalSet`, so the runbook must forbid that (F-66).
    - **The first job with `id-token: write` on main** makes every WIF attribute condition that lacks an `environment` check reachable. Re-check this whenever a new job gets id-token.
    - **"Digest then copy tag" is a TOCTOU.** Copy `@digest` and verify the attestation on that same digest (F-67).
    - **`--signer-workflow` + `--source-ref` prove "built on main", not "built from this commit".** An older green digest passes them, which allows a downgrade or an app/migrate commit mismatch. Add `--source-digest "$SHA"`; `gh` 2.97 has it.
    - **Artifact handoffs between jobs:** trust job outputs (the image ID), never the artifact. Other jobs in the same run can reach the artifact API through `ACTIONS_RUNTIME_TOKEN` taken from runner memory.

**Why:** these were the non-obvious gaps that passed the architect's own review, including regressions introduced by fixes. **How to apply:** grep each diff for these spots before running the general checklist. Mark the F-number verified in FINDINGS.md when its regression test exists. When a fix adds a new token type or exemption, look for a chaining or ordering attack.

Related: [[project-security-rulings]]

11. **CI caches (2026-11-17, F-69).** apt trusts a .deb already in `Dir::Cache::Archives` by size alone, with no hash check (apt 2.7.14 `acquire-item.cc`). Treat any cached binary (debs, browsers) as unverified unless a step re-hashes it. Main can only be poisoned from a main-branch job, not from PR or Dependabot scopes. `restore-keys` carries a poisoned entry across key rotations. `publish` re-checks image IDs from `image`, which is the guard that keeps e2e and caches out of the images.

- Runbook guards (2026-11-23): `echo STOP` / `${VAR:?}` lines do not halt a pasted block; the owner's empty age recipient shipped that way. Ask for guards to be run alone first, or chained with `&&` into the command they protect. Also check guards read the same secret version the job pins (`:1` vs `latest`) and that helper functions don't report success after a failed psql.

- GCP audit-log assumptions: Cloud Run `Jobs.RunJob` is Data Access (off here), so Admin Activity has no job runs. Provenance comes from System Event entries (`_Required`, 400 d, locked; creator annotation + succeededCount). Admin Activity still logs job create/replace/delete, which is what catches a tampered job spec run later by the scheduler (F-39). Measured 2026-11-23.

- Registry cleanup and recovery (2026-11-23): `sha-<sha>` GHCR tags are not immutable, because a CI re-run republishes them. Recovery must start from the pinned digest and verify the attestation on that digest (F-70; billing-protection §5b block G). `set-cleanup-policies --dry-run` switches cleanup off; it is not a preview. Cleanup is safe as long as every consumer that pins a digest has a `prod-` tag (§5b block B). Re-check this whenever the order of deploy, rollback or backup-roll steps changes.

- Runbook pipelines (2026-11-24, F-71): `crane export … - | tar` gates that check only the extracted files can pass on a partial export; crane reports a blob digest mismatch only at the end of that blob. Gates must check the producer's exit status (export to a file first). Operator reads of image contents come from public GHCR `@digest`, never AR (AR internet egress is billed, billing-protection §5c); flag any new `crane export/pull` or `docker pull` against `*.pkg.dev`.

- Page loader session (2026-11-24, `fix/loader-full-cycles`, no findings): one app-level `<PageLoader>` draws an opaque cover (z-20) and sets `inert` on every `<main>` via `usePageCovered()`; the tab bar/rail (z-30), sheets and dialogs stay above it and live on purpose. Its `role="status"` text is the first registered `LoadingState` label. Re-check on later diffs: (a) labels stay static strings (a budget or user name there would be announced outside `<main>`'s inert boundary); (b) any new `<main>` (new layout or screen) gets `inert={usePageCovered()}`; (c) focus restore only targets connected, non-inert elements; (d) tab chunk preloads go through `lazyScreen().preload()` with `.catch(() => undefined)`, which is same-origin `import()` and never logged.
17. **SDK bump method (2026-11-25).** `npm pack --ignore-scripts` old and new, diff `build/esm` without maps and cjs, then trace callers of changed code. Then run the real `initErrorTracker` against a 127.0.0.1 sink, recording every socket destination and envelope item type. `Sentry.logger` / `Sentry.metrics` / `startSession` bypass beforeSend and are sent if anyone calls them (seen on 11.12): grep app code for them in every Sentry-touching review.
    - From 11.20 the SDK builds are rolldown output, so old-vs-new diffs are mostly formatting noise even after prettier. Go straight to the wire probes: backend `initErrorTracker` with a real HTTP sink, and browser `sentryOptions()` under jsdom from frontend/node_modules with real `fetch` (import `@sentry/browser` build/npm/esm/prod). Diff only `resolveDataCollectionOptions` and grep for new `process.env` reads.
    - Dependabot group bumps can leave an older duplicate in the lockfile (glob 14.0.4 next to 14.0.7). Check `pnpm why -r <pkg>`; the fix is a `pnpm update -r <pkg>` lockfile refresh.

- Page loader opening + ungated month switch (2026-11-25, `fix/loader-nav-month`, no findings): all `<main>`s now go through `<PageMain>`. `beginOpening()` is called only by auth.tsx `enter()`. The ungated reveal only changes when the cover lifts and is safe because (a) no query uses placeholderData/keepPreviousData, (b) query keys carry budgetId + month, (c) `<BudgetLayout key={id}>` remounts per budget. Re-check all three if any changes. Known and accepted: no Sign out during a stuck opening (usability only, nothing is on screen). Pre-existing Info: `enter()` doesn't clear the query cache on a direct signedIn(A) to signedIn(B) (cookie swapped in another tab).

- User-text layout (2026-11-25, `fix/long-category-names`, no findings): names wrap, never truncate; only a memo used as a row title is clamped (full text in the sheet). On later diffs re-check: (a) money stays its own flex item or cell beside a name (RTL letters are allowed by F-48, so inline `{name} {money}` could reorder); (b) names stay whole in remove/transfer/delete/restore rows and ConfirmDialog; (c) `button` resets `overflow-wrap: normal`, so user text inside a button needs `wrap-anywhere`. ChipGroup `sawMouseDown` only decides focus, never selection or saving; double-save safety is the mutation guard plus the stable Idempotency-Key, tested by the late-click block in TransactionSheet.test.tsx.

20. **Trigger exceptions (checkbook, 2026-12-08).** A safe "skip the version bump for column X only" is `WHEN (OLD.x IS NOT DISTINCT FROM NEW.x OR (to_jsonb(OLD)-'x') IS DISTINCT FROM (to_jsonb(NEW)-'x'))`. It covers future columns and forged `version`. Reject any variant that lists the columns explicitly. CSP check shortcut: count `createElement(\`style\`)` in dist/assets (baseline 3: usePress in PageMain chunk, usePreventScroll and React precedence in index) and compare dist mtime with source edits.

21. **Pasted runbook gates (2026-12-17, F-72).** For every print-only STOP, look at what runs *after it in the same numbered step*; a prod-changing line there needs its own step. String-equality checks (`[ "$V" = "$EXPECTED" ]`) pass on empty vs empty when both the lookup and the probe fail: require a format check on the expected value. `curl -I` is HEAD, and the SPA fallback (`wantsSpaFallback`) is GET-only, so HEAD `/` is the 404, not the document (headers are global, so CSP checks still hold). The `.map` probe must stay without `Accept: text/html`.

22. **Dependabot PR method (2026-12-18).** Make a throwaway `git worktree add --detach <scratch>/prNN pr/NN` plus `corepack pnpm install --frozen-lockfile` (pnpm isn't on PATH, only corepack), then remove it with `git worktree remove --force`. For the old version, use an existing prod-based worktree's node_modules read-only. Probes: symlink `node_modules` from the probe dir to the worktree's package node_modules so bare imports share the SDK instance, and pass absolute paths to `require` (relative paths resolve against the script's own dir). `make audit` in a worktree: gitleaks history can't reach the main `.git` from its container, so its PASS there means nothing; rely on CI's audit job. Static-server probe: the real `registerStatic` + a root `onRequest` hook under `app.inject` covers traversal, dotfiles, the fallback and headers in about 30 requests. Verify lockfile integrity with `npm view <pkg>@<ver> dist.integrity` for every added name.
