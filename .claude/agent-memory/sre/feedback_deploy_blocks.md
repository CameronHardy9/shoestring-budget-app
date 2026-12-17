---
name: deploy-block-pitfalls
description: Paste-ready prod deploy blocks (owner runs one at a time) — bash 3.2 and set -e pitfalls found 2026-12-09, state-file layout, how to test them with fakes
metadata:
  type: feedback
---

Owner deploys by running one block file at a time (`! bash block-N.sh`), tech lead reviews each output. Blocks: 0 env → 1 baseline (block B + backups) → 2 attest+copy → 3 rollback target → 4 migrate + no-traffic candidate → 5 gate → 6 go live → 7 jobs+tags+block B → 8 Sentry page → 9a/9b/10 canary → ROLLBACK.

**Why / pitfalls (found 2026-12-09 testing the 8d4038e blocks):**
- The owner's `bash` is macOS **/bin/bash 3.2**. A failed `: "${X:?msg}"` there exits with **status 0** and the EXIT trap sees `$?=0`, so no STOP line prints (the 2026-11-25 blocks had this). Use `[ -n "${X:-}" ] || { echo ...; exit 1; }`.
- `set -e` ignores a failure in an `a && b && c` list unless it's the last command: a final gate `[ x ] && [ y ]` can silently pass. Always end with `|| { echo ...; exit 1; }`.
- `~/shoestring-deploy.env` is appended to by each block; `PREV_IMAGE` is on the same line as `PREV_REVISION` (a naive name scan misses it). Block 0 can rebuild it from the previous file (PROJECT/REGION/DOMAIN/GH_REPO) instead of hardcoding.
- Block 2 must check CI `publish` (`gh run list --commit` + `gh run view --json jobs`) and retry `crane copy` 3x (`tls: bad record MAC`).

- Runbook commands (pasted into the owner's zsh/bash) must NOT `exit` (closes the terminal): they print `OK`/`STOP` and the owner reads each line. `exit 1` belongs only in block files run with `bash`. Documented in deploy.md "How a deploy is run" (2026-12-17).
- Block 8's "js files" count is the index.html entry chunks only (2 on 8d4038e), not ~10; the 8d4038e block-8 header still says "about 10" — fix when copying it for the next release.
- The deploy log lives at the end of deploy.md (not bootstrap's Record table); add a row after every deploy.

- F-72 (security-reviewer, 2026-12-17): an equality check must first prove the expected value is well-formed (`grep -Eqx '[0-9a-f]{40}'`), or empty = empty passes. In pasted steps, never put a production change after a print-only STOP in the same step (deploy step 6 split into 6a probes / 6b jobs). Values appended to the sourced state file are format-checked and quoted.

**How to apply:** test every block under /bin/bash with fake gcloud/crane/gh/curl on a PATH that excludes /opt/homebrew/bin and /usr/local/bin, with HOME pointed at a throwaway dir. Use PROJECT=shoestring-prod-ssba in the dummy env, because billing-protection block B hardcodes it. Shellcheck works offline via the local `koalaman/shellcheck:stable` image (`docker run --network none`).
Related: [[project-hosting-proposal]], [[reference-local-env]]
