---
name: backend-gotchas
description: Non-obvious environment and tooling gotchas hit while building backend/ (formatter hook, Host header in smoke tests, Semgrep false positives, supply-chain-safe deps)
metadata:
  type: project
---

- **The editor's PostToolUse formatter turns `\uXXXX` escapes in Write/Edit content into literal characters** (U+2028, U+200B, U+0301, NBSP). Literal U+2028 inside a regex broke compilation once. After writing code with escapes, scan for control/invisible chars and re-escape with a Python one-liner.
  **Why:** happened 2026-11-13 in notifications.ts and tests. **How to apply:** prefer writing escape-heavy lines via python, then grep.
- Semgrep `nosemgrep` comments must sit on the **reported line**, not the loop header. Backticked package names in comments also trip the import-regex rules.
- **Node fetch (undici) cannot set `Host`**, so manual smoke scripts must run the server with `APP_ORIGIN` equal to the real address (e.g. http://127.0.0.1:3999). The Host check is covered by `app.inject` tests instead.
- **Semgrep's regex rules flag strings**, not just imports: ESLint ban patterns naming "kysely" / db internals / `@shoestring/db/testing`, and any file containing `_test` or the hooks sentinel (scripts too). Files with `test-hooks` in the name and `*.test.*` are excluded. The tripwire script is therefore `scripts/test-hooks-tripwire.ts`.
- Backend unit tests may NOT import `@shoestring/db/testing` (Semgrep allowlist), so they use the strict fake DAL in `src/test-support/harness.ts`; real-DB checks are manual smoke or tests/.
- Supply chain (strictDepBuilds, 7-day age): esbuild has a postinstall (blocked); rolldown and `@node-rs/argon2` have none. `@node-rs/argon2`'s `Algorithm` is a const enum (unusable with isolatedModules): check the `$argon2id$` PHC prefix instead.
- Fastify 5.12: `trustProxy` typed without `number` (use a `(addr, hop) => hop < n` function); `disableRequestLogging`/`requestIdLogLabel` are deprecated in favour of `logController: new LogController({...})`.
- **Sentry v11 (`@sentry/node` 11.10.0, 2026-11-16):** `sendDefaultPii` no longer exists; `dataCollection` replaced it and its defaults are PERMISSIVE (headers, cookies, bodies, userInfo, frame vars all on), so every field is set off explicitly. `beforeSendTransaction` is ignored (spans stream) and warns. There is no `@sentry/node-core` in v11. `@sentry/node` depends on `@sentry/bundler-plugins` (15 MB `sentry` CLI, oxc-parser, glob@13 with moderate CVEs), so it is a **devDependency bundled by rolldown into a lazy chunk** (build-options externalizes only `dependencies`); scripts/build.test.ts runs the bundled SDK under `node --enable-source-maps`.
- Sentry tests: assert on the wire via `Sentry.createTransport(options, req => record(req.body))`; envelope `sent_at` contains today's date, so never use the current month as a "must not leak" fixture.
- **`make check` needs `pnpm` on PATH** (it refuses otherwise). Without `corepack enable`, put a shim `exec corepack pnpm "$@"` in the scratchpad and prepend it to PATH.
- **Formatter hook reformats the WHOLE file on Edit** (wraps long lines). For small fixes in an existing file, apply the change via python/sed in Bash to keep the diff minimal.
- **Bundled-chunk text checks false-positive on preserved JSDoc** (Sentry 11.20 server-utils has `import * as Sentry from "@sentry/node"` in a comment). Assert externals via rolldown `chunk.imports`/`dynamicImports`, not `chunk.code` regexes. rolldown 1.3.4 types sourcemap `sources` as `(string|null)[]`.
- **Static probing without a DB:** dist/server.js boots in NODE_ENV=production with a dummy `sslmode=verify-full` DATABASE_URL (pool is lazy), EMAIL_TRANSPORT=provider + dummy key/from/quota, TRUST_PROXY_HOPS=1; curl may set `Host` freely. Background it as `(cd dir && exec env -i ... node dist/server.js) &` so `$!` is node. Since `wildcard: false`, dotfiles and `.map`s never get routes (404 unless `Accept: text/html`, then SPA index), so `dotfiles: "deny"` is belt-and-braces; maps are kept out by the Dockerfile, not static.ts.
  **Why:** used to clear the @fastify/static 11 major (PR #53, 2026-12-18): probes identical to 10.1.11.

Related: [[phase-a-status]]
