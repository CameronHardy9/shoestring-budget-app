# Deploy a release
- Owner: sre · Runs: **owner** (approves the GitHub `production` environment, or runs the manual commands) · Status: **proven**: three production deploys with this runbook's steps (2026-11-24, 2026-11-25, 2026-12-09; see the Deploy log at the end).
- Platform: Cloud Run `shoestring` in us-east1 (infra/CLAUDE.md). The first-ever deploy is in bootstrap-production.md, because `--no-traffic` needs an existing service.

## When to use
To release a commit on `main` whose CI run is green. One release at a time. **Not between 08:00 and 09:30 UTC**: purge (08:00) and backup (09:15) run then. Step 0 checks this.

## How a deploy is run (proven 2026-11-25 and 2026-12-09)
- sre turns the manual path below into numbered **block files** for that release, outside the repo: `~/shoestring-deploy-blocks/<short sha>/block-0.sh` … `block-8.sh`, plus `rollback.sh`. Each block starts with `set -euo pipefail`, prints what to expect, and ends with `BLOCK n OK` or a `STOP` line.
- The owner runs **one block at a time** (`bash ~/shoestring-deploy-blocks/<short sha>/block-N.sh`) and pastes the output. The tech lead reviews it before the next block.
- Blocks share state through `~/shoestring-deploy.env` (block 0 rebuilds it from the previous deploy's copy; later blocks append to it). It holds names and digests only, no secrets.
- sre tests every block before the deploy under macOS `/bin/bash` (3.2), with fake `gcloud`, `crane`, `gh` and `curl` on a PATH that excludes Homebrew, and `HOME` pointed at a scratch directory.
- **Shell rules for block files.** Under `/bin/bash` 3.2 a failed `: "${X:?msg}"` exits with status 0, so the EXIT trap prints no STOP. And `set -e` ignores a failure inside `a && b` unless it is the last command, and even then a final gate like `[ x ] && [ y ]` can pass silently. So:
  - check a variable with `[ -n "${X:-}" ] || { echo "STOP: X not set"; exit 1; }`;
  - end every gate with `|| { echo "STOP: …"; exit 1; }`.
- **State file values.** `~/shoestring-deploy.env` is `source`d by every later block, so a block format-checks each value before appending it and writes it quoted: SHA `^[0-9a-f]{40}$`, digest `^sha256:[0-9a-f]{64}$`, revision `^shoestring-[0-9]{5}-[a-z]{3}$`. Anything else: STOP.
- The commands in this runbook are written for pasting into a terminal, where `exit` would close the window. Their checks print `OK` or `STOP` instead. Read each result before you paste the next line.

## Preconditions
- CI's `ci.yml` run for the commit (push to `main`) has a **`publish` job that finished `completed/success`**. Step 0 checks it. Until it has, the images below may not exist or may not be attested yet: wait (`gh run watch <run id> --repo "$GH_REPO"`), then start again.
- **Both** images for that exact SHA exist in GHCR (linux/amd64, built by CI; never a build from a Mac):
  - app `ghcr.io/<owner>/<repo>:sha-<full sha>` (the service and the purge, admin and rewrap-mfa jobs)
  - migrate `ghcr.io/<owner>/<repo>-migrate:sha-<full sha>` (the `shoestring-migrate` job only)
  - GHCR paths are **lowercase**; the repo slug has capitals, so use `GH_REPO_LC` below.
  - Both packages are **public** (owner ruling 2026-11-17), so `crane` reads them with no GitHub credential (no `read:packages` token, no `crane auth login ghcr.io`). `UNAUTHORIZED` from GHCR means a package went private: stop and tell the tech lead.
  - Always the **same SHA** for both: the app's `/api/readyz` requires the newest migration its build ships with.
- Any migration in the release is **expand-only**: the currently serving version must keep working against the new schema (data-engineer's checklist). Otherwise stop; rollback would not be safe.
- **If the release changes `db/roles.sql`** (`git diff --stat <serving sha> <new sha> -- db/roles.sql` prints anything): run it as the database **owner** before step 3, from a clean checkout at the new SHA (`git switch --detach <new sha>`; then `git status --porcelain db/roles.sql` must print nothing, F-64), exactly as in bootstrap-production.md step 8 item 5 (`psql "$OWNER_URL" -v ON_ERROR_STOP=1 -f db/roles.sql`; `unset OWNER_URL` afterwards). The migrate job re-runs it as `migrator` and fails closed if the owner's part (database grants, the F-44 revokes) is missing.
- `gcloud`, `gh` (logged in; for `gh attestation verify` and `gh run`), `jq` and `crane` are installed; `gcloud auth login` done; `gcloud auth configure-docker us-east1-docker.pkg.dev` done once.
- **Where the settings come from** (neither file holds a secret):
  - `~/shoestring-deploy.env`, the deploy state file: `PROJECT`, `REGION`, `DOMAIN`, `GH_REPO`, `GH_REPO_LC`, `AR_REPO`, `MIGRATE_AR_REPO`, plus the last release's `SHA`, digests and `PREV_*`.
  - `~/shoestring-prod.env`: only the two Sentry DSNs (`SENTRY_DSN_API`, `SENTRY_DSN_WEB`; not secret). It has **no** `DOMAIN`.

## Steps: normal path (GitHub Actions) [not available yet]
`.github/workflows/deploy.yml` doesn't exist yet: **use the manual path below for now.** Once it exists:
```sh
gh workflow run deploy.yml -f sha="<full git sha>"
gh run watch          # then approve the "production" environment when asked
```
The workflow (ci-engineer writes `.github/workflows/deploy.yml` to this spec) runs exactly the manual steps below, using the `shoestring-deployer` identity through OIDC. Workflow constraints (F-16): `permissions: {}` except `id-token: write` and `contents: read` on the deploy job; environment `production`; **no `pnpm install` or checkout of app code** in the deploy job; actions pinned by SHA. The workflow never runs admin commands (OD-3). It must verify attestations exactly as the manual step 1 does (F-67). On its first run, successful auth confirms the token's subject matches the immutable-form binding (bootstrap step 6). If auth fails, **never widen the WIF binding to a `principalSet`** (F-66): stop and tell the tech lead.

## Steps: manual path (same commands, if the workflow is unavailable)
Paste one numbered step at a time, in one terminal (zsh or bash), and read its output before the next.
```sh
# 0. Settings, deploy window and CI publish (read-only)
source ~/shoestring-deploy.env       # PROJECT REGION DOMAIN GH_REPO GH_REPO_LC AR_REPO MIGRATE_AR_REPO, plus the last release's values
unset DIGEST IMAGE MIGRATE_DIGEST MIGRATE_IMAGE PREV_REVISION PREV_IMAGE PREV_RELEASE CAND GATE_OK   # drop the last release's values
export SHA="<full git sha>"
printf '%s\n' "project $PROJECT" "region $REGION" "domain $DOMAIN" "repo $GH_REPO ($GH_REPO_LC)" "ar $AR_REPO" "ar $MIGRATE_AR_REPO" "release $SHA"
printf '%s' "$SHA" | grep -Eqx '[0-9a-f]{40}' && echo "SHA OK" || echo "STOP: SHA must be the full 40-hex commit"
#   Every value must be filled in. No state file? Set them by hand instead:
#   export PROJECT="shoestring-prod-<suffix>" REGION="us-east1" DOMAIN="<your domain>" GH_REPO="<owner>/<repo>"
#   GH_REPO_LC=$(printf '%s' "$GH_REPO" | tr '[:upper:]' '[:lower:]')     # GHCR paths are lowercase (bash 3.2: no ${,,})
#   export AR_REPO="$REGION-docker.pkg.dev/$PROJECT/shoestring/app" MIGRATE_AR_REPO="$REGION-docker.pkg.dev/$PROJECT/shoestring/migrate"
H=$(date -u +%H%M); case "$H" in 08[0-9][0-9]|09[0-2][0-9]) echo "STOP: $H UTC is inside 08:00-09:30 (purge and backup run): wait until 09:30" ;; *) echo "window OK ($H UTC)" ;; esac
RUN_ID=$(gh run list --repo "$GH_REPO" --workflow ci.yml --branch main --event push --commit "$SHA" --limit 1 --json databaseId --jq '.[0].databaseId // empty')
echo "CI run: ${RUN_ID:-none}"       # none: CI hasn't run for this SHA on main yet. STOP
gh run view "$RUN_ID" --repo "$GH_REPO" --json jobs --jq '[.jobs[] | select(.name=="publish")] | first | "\(.status)/\(.conclusion)"'   # must print completed/success

# 1. Copy both CI-built images (same SHA) to Artifact Registry. Same digests; never rebuild.
#    MANDATORY (F-67): verify the attestation of each digest, then copy by @digest, never by tag.
#    If `gh attestation verify` fails, the && skips the copy: STOP and tell the tech lead.
#    `copy` retries: `tls: bad record MAC` hit crane 3 times in 2 deploys, and a re-run resumes. If it fails 3 times,
#    switch network (phone hotspot) and re-run step 1. Never use --insecure.
copy() { for n in 1 2 3; do crane copy "$1" "$2" && return 0; echo "copy try $n of 3 failed"; sleep 5; done; echo "STOP: copy failed 3 times"; return 1; }
ATTEST_FLAGS=(--repo "$GH_REPO" --signer-workflow "$GH_REPO/.github/workflows/ci.yml" --source-ref refs/heads/main --source-digest "$SHA" --deny-self-hosted-runners)   # --source-digest: built from exactly $SHA (F-67 re-check)
DIGEST=$(crane digest "ghcr.io/${GH_REPO_LC}:sha-$SHA"); echo "GHCR app $DIGEST"   # MANIFEST_UNKNOWN: not published. UNAUTHORIZED: package went private. STOP
gh attestation verify "oci://ghcr.io/$GH_REPO_LC@$DIGEST" "${ATTEST_FLAGS[@]}" \
  && copy "ghcr.io/$GH_REPO_LC@$DIGEST" "${AR_REPO}:sha-$SHA"
IMAGE="$AR_REPO@$DIGEST"
MIGRATE_DIGEST=$(crane digest "ghcr.io/$GH_REPO_LC-migrate:sha-$SHA"); echo "GHCR migrate $MIGRATE_DIGEST"
gh attestation verify "oci://ghcr.io/$GH_REPO_LC-migrate@$MIGRATE_DIGEST" "${ATTEST_FLAGS[@]}" \
  && copy "ghcr.io/$GH_REPO_LC-migrate@$MIGRATE_DIGEST" "${MIGRATE_AR_REPO}:sha-$SHA"
MIGRATE_IMAGE="$MIGRATE_AR_REPO@$MIGRATE_DIGEST"
# Metadata-only AR reads (no billed egress): each sha- tag must resolve to exactly the attested digest.
[ "$(crane digest "${AR_REPO}:sha-$SHA")" = "$DIGEST" ] && echo "AR app OK" || echo "STOP: AR app digest differs from GHCR"
[ "$(crane digest "${MIGRATE_AR_REPO}:sha-$SHA")" = "$MIGRATE_DIGEST" ] && echo "AR migrate OK" || echo "STOP: AR migrate digest differs from GHCR"

# 2. Record what is serving now (for rollback and the prod-previous tag)
PREV_REVISION=$(gcloud run services describe shoestring --region "$REGION" --project "$PROJECT" --format=json \
  | jq -r '[.status.traffic[] | select(.percent==100) | .revisionName] | if length==1 then .[0] else empty end')
REV=$(gcloud run revisions describe "$PREV_REVISION" --region "$REGION" --project "$PROJECT" --format=json)
PREV_IMAGE=$(printf '%s' "$REV" | jq -r '.spec.containers[0].image')
PREV_RELEASE=$(printf '%s' "$REV" | jq -r '.spec.containers[0].env[]? | select(.name=="APP_RELEASE") | .value')
echo "previous: $PREV_REVISION $PREV_RELEASE $PREV_IMAGE"
#   One revision; release = the newest Deploy log row; image = $AR_REPO@sha256:… and not $IMAGE. Anything else: STOP.

# 3. Migrations first (migrator role, expand-only), with the NEW release's MIGRATE image.
#    FIRST CHANGE TO PRODUCTION. If time has passed since step 0, re-run its window line first.
#    The image's entrypoint runs the migration: never add --command or --args. Its only config is the
#    MIGRATOR_DATABASE_URL secret pinned on the job. It has no Sentry: --wait exiting non-zero and the
#    job log are the only failure signals.
gcloud run jobs update shoestring-migrate --image "$MIGRATE_IMAGE" --region "$REGION" --project "$PROJECT"
gcloud run jobs execute shoestring-migrate --region "$REGION" --project "$PROJECT" --wait

# 4. New revision with NO traffic, reachable on a tag URL
gcloud run deploy shoestring --image "$IMAGE" --region "$REGION" --project "$PROJECT" \
  --no-traffic --tag candidate --update-env-vars "APP_RELEASE=$SHA"

# 5. Readiness gate on the candidate (wakes the DB, checks migrations). healthz and readyz are exempt
#    from the Host check, so they answer on the run.app tag URL.
CANDIDATE_URL=$(gcloud run services describe shoestring --region "$REGION" --project "$PROJECT" --format=json \
  | jq -r '.status.traffic[] | select(.tag=="candidate") | .url')
curl -fsS -m 15 --retry 5 --retry-delay 3 "$CANDIDATE_URL/api/readyz" && echo    # {"status":"ok",...}
V=$(curl -fsS -m 15 "$CANDIDATE_URL/api/healthz" | jq -r .version)
printf '%s' "$SHA" | grep -Eqx '[0-9a-f]{40}' && [ "$V" = "$SHA" ] && echo "candidate version OK" || echo "STOP: candidate reports '$V', expected '$SHA'"
# F-10 gate. A probe on the candidate URL can't show it: the app's Host check answers 400 to any run.app host
# before routing. Instead re-run the Dockerfile's test-hook tripwire on the exact digest being deployed.
# Read it from public GHCR by @$DIGEST (never a tag), NOT from AR: AR has no free internet egress, so
# exporting "$IMAGE" billed the Nov 2026 $0.01 (billing-protection.md §5c). The digest is content-addressed
# and crane verifies every blob against it, so these are exactly the bytes Cloud Run runs from
# "$AR_REPO@$DIGEST"; step 1 attested this GHCR digest and copied from it. Any failure falls through to STOP.
# F-71: export to a file first, so crane's exit status (including its digest checks) is part of the OK
# condition; a partial export can no longer pass on a half-extracted app/dist.
F10=$(mktemp -d); ex=0; crane export "ghcr.io/$GH_REPO_LC@$DIGEST" "$F10/fs.tar" && tar -xf "$F10/fs.tar" -C "$F10" app/dist || ex=$?
rc=0; grep -rIlw --include='*.js' --include='*.mjs' --include='*.cjs' -e '_test' -e '__SHOESTRING_TEST_HOOKS__' "$F10/app/dist" || rc=$?
{ [ "$ex" -eq 0 ] && [ -s "$F10/app/dist/server.js" ] && [ "$rc" -eq 1 ] && echo "F-10 OK: no test-hook code in the image"; } || echo "F-10 STOP (export $ex, grep $rc)"; rm -rf "$F10"
#   Go on to step 6a only if readyz printed ok, and you saw "candidate version OK" and "F-10 OK".

# 6a. Shift all traffic, drop the tag, and re-probe on the PUBLIC URL
gcloud run services update-traffic shoestring --to-latest --region "$REGION" --project "$PROJECT"
#    Drop the candidate tag. Safe to re-run: if the tag is already gone, it says so and skips.
if gcloud run services describe shoestring --region "$REGION" --project "$PROJECT" --format=json \
     | jq -e 'any(.status.traffic[]; .tag=="candidate")' >/dev/null; then
  gcloud run services update-traffic shoestring --remove-tags candidate --region "$REGION" --project "$PROJECT"
else echo "no candidate tag (already removed)"; fi
curl -s -o /dev/null -w '%{http_code}\n' -m 15 -X POST "https://shoestring.$DOMAIN/api/_test/reset"   # must print 404 (F-10); else roll back NOW. 000 = never reached the app (DNS/network): re-run, never a pass
curl -fsS -m 15 --retry 5 --retry-delay 3 "https://shoestring.$DOMAIN/api/readyz" && echo
V=$(curl -fsS -m 15 "https://shoestring.$DOMAIN/api/healthz" | jq -r .version)
printf '%s' "$SHA" | grep -Eqx '[0-9a-f]{40}' && [ "$V" = "$SHA" ] && echo "public version OK" || echo "STOP: public URL reports '$V', expected '$SHA'"
curl -s -o /dev/null -w '%{http_code}\n' -m 15 -H 'Accept: text/html' "https://shoestring.$DOMAIN/"   # must print 200 (the SPA page; send Accept: text/html like a browser)
#   Go on to 6b only if _test/reset printed 404 and you saw "public version OK" and 200.
#   _test/reset not 404 (and not 000): roll back NOW (rollback.md). Anything else: paste the output to the tech lead.

# 6b. Point the app-image jobs at the new image
gcloud run jobs update shoestring-purge --image "$IMAGE" --region "$REGION" --project "$PROJECT"
gcloud run jobs update shoestring-admin --image "$IMAGE" --region "$REGION" --project "$PROJECT"
gcloud run jobs update shoestring-rewrap-mfa --image "$IMAGE" --region "$REGION" --project "$PROJECT"
# shoestring-backup uses its own image and is NOT rolled here. Roll its digest when the image scan or
# Dependabot flags the backup base or packages (F-68): bootstrap-production.md 12g, "Rolling the backup image".

# 7. Protect the rollback target and the images the jobs use from the registry cleanup policy (safe to re-run)
gcloud artifacts docker tags add "$PREV_IMAGE" "${AR_REPO}:prod-previous"
gcloud artifacts docker tags add "$IMAGE" "${AR_REPO}:prod-current"
gcloud artifacts docker tags add "$MIGRATE_IMAGE" "${MIGRATE_AR_REPO}:prod-current"   # the job's image; no prod-previous (rollback never migrates)
#    prod-previous now moves off the release before $PREV_RELEASE. From here only $PREV_RELEASE is a protected rollback target.
```
Steps 4 and 6a use `gcloud run` flags until deploy/cloudrun/service.yaml exists. After that, step 4 becomes `gcloud run services replace deploy/cloudrun/service.yaml` with the image digest filled in, preceded by the same command with `--dry-run`.

## Verify
- `curl -fsS https://shoestring.<domain>/api/healthz | jq -r .version` prints the new full SHA (the field is `version`).
- `curl -s -o /dev/null -w '%{http_code}\n' -X POST https://shoestring.<domain>/api/_test/reset` prints **404** (F-10). Step 6a already ran it; repeat it here as the final check. Anything else: roll back at once (rollback.md) and tell the tech lead (security incident).
- On your phone: open the app, sign in, add a transaction, see it in the month view (J2/J3).
- **Sentry smoke check** (below): it passes, and Sentry shows no new `production` issues within 15 minutes.
- Better Stack monitor is green.
- **Registry protection:** billing-protection.md §5b block B prints 7 `OK` lines (the service and three app-image jobs on the new app digest, migrate on the new migrate digest, backup unchanged, `prod-previous` on `$PREV_IMAGE`). Every image the service, the five jobs and the rollback target use carries a `prod-` tag, so the live cleanup policy can't delete it. A `STOP` usually means step 7 didn't run: run it, then re-check.

### Sentry smoke check (read-only; sends no user data)
It proves the release is wired to Sentry without creating a fake error from user traffic. Run it from your Mac after `source ~/shoestring-deploy.env` (for `DOMAIN`) and `source ~/shoestring-prod.env` (for `SENTRY_DSN_WEB`), with `SHA` set to the new release. The blocks write the new `SHA` into the state file; the manual path doesn't, so `export SHA=` again after sourcing. Every request for the page (`/`) is a GET with `Accept: text/html`, as a browser sends. The `.map` probes in check 3 send no `Accept` header on purpose: with it, a missing map would get the SPA page and a false 200.
```sh
SITE="https://shoestring.$DOMAIN"
WEB_HOST=$(printf '%s' "$SENTRY_DSN_WEB" | sed -E 's#^https://[^@]+@([^/]+)/.*#\1#')
curl -s -o /dev/null -w '%{http_code}\n' -H 'Accept: text/html' "$SITE/"   # 0. 200, or checks 1-3 are void: STOP and paste the output
# JS files referenced by the page and one level of imports (the Sentry SDK is a lazy chunk)
assets() { curl -fsS -H 'Accept: text/html' "$SITE/" | grep -Eo '/assets/[A-Za-z0-9_.-]+\.js' | sort -u | while read -r a; do
  echo "$a"; curl -fsS "$SITE$a" | grep -Eo 'assets/[A-Za-z0-9_.-]+\.js' | sed 's#^#/#'; done | sort -u; }
assets | wc -l                                                                      # 0b. at least 1 (index.html lists only the entry chunks, 2 on 8d4038e; imports add more)
assets | while read -r a; do curl -fsS "$SITE$a"; echo; done | grep -c "$WEB_HOST"   # 1. >= 1: the SPA build has the web DSN
assets | while read -r a; do curl -fsS "$SITE$a"; echo; done | grep -c "$SHA"        # 2. >= 1: the SPA reports this release
assets | while read -r a; do printf '%s ' "$(curl -s -o /dev/null -w '%{http_code}' "$SITE$a.map")"; done; echo   # 3. all 404: maps are not public
curl -sS -D - -o /dev/null -H 'Accept: text/html' "$SITE/" | grep -i '^content-security-policy' | grep -c "connect-src 'self' https://$WEB_HOST"   # 4. 1: CSP allows exactly that host
curl -sS -D - -o /dev/null -H 'Accept: text/html' "$SITE/" | grep -i '^reporting-endpoints'                                             # 5. csp="https://<same host>/api/<api project id>/security/?sentry_key=…"
```
6. In Sentry: **Releases** lists `$SHA`. `shoestring-web` → Settings → **Source Maps → Artifact Bundles** shows a bundle uploaded for this build (ci-engineer's private upload). A missing bundle means unreadable stack traces, not a broken site. Tell the tech lead, but don't roll back for it.
7. **Backend path**, without a test error:
   - Monitors → Crons → `purge` shows the last check-in as OK, with the release it ran. The next scheduled run (08:00 UTC) uses this release's image.
   - For an immediate check, `gcloud scheduler jobs run shoestring-purge-daily --project "$PROJECT" --location "$REGION"`. Purge is idempotent, so this is safe outside 08:00–09:30 UTC.
   - Then the newest check-in turns green within 2 minutes.
8. **[needs backend: admin command `sentry-test`]** This sends one fixed-text `info` event from the production image, with the release and environment and **no user data**:
   ```sh
   gcloud run jobs execute shoestring-admin --args sentry-test --region "$REGION" --project "$PROJECT" --wait
   ```
   - The event appears in `shoestring-api` (environment `production`, release `$SHA`).
   - Run docs/runbooks/sentry-data-check.md step 1 on it: `user` has no IP, and there is no request data.
   - The **first** run ever also sends an `error-new` email, which proves the alert path. Later runs reuse the same issue and stay quiet. Leave that issue unresolved.

**If 1, 2 or 4 fails:** the release reports nothing, or the browser blocks the reports. That isn't user-facing, so there is **no rollback**. Tell the tech lead (ci-engineer for 1–2, backend-engineer for 4–5).
**If 3 fails** (a `.map` returns 200): source code is public. Roll back (rollback.md) and tell the tech lead.
**After any change** to the Sentry SDK setup or the Sentry settings, also run the canary (sentry-data-check.md step 2).
- Record the deploy in the **Deploy log** below: date, SHA, revision, digest prefixes, migrations, contents, gate results.

## Back out
- **Before step 6a** (gate failed): nothing serves the new revision. Run `gcloud run services update-traffic shoestring --remove-tags candidate --region "$REGION" --project "$PROJECT"`. The expand-only migration can stay.
- **After step 6a:** follow rollback.md (one command: traffic back to `$PREV_REVISION`).
- **Step 5's F-10 check prints STOP:** stop and do not shift traffic. Drop the tag as above and tell the tech lead (F-10).
- **Step 6a's custom-domain `/api/_test/reset` probe is not 404:** roll back at once (rollback.md step 2), then tell the tech lead (security incident, F-10).
- **Migration job failed:** nothing was deployed (the job runs no Sentry, so this is the only place it shows). Read the job logs (`gcloud run jobs executions list --job shoestring-migrate --region "$REGION" --project "$PROJECT"`, then Logging), and hand them to the tech lead for data-engineer. Do not re-run blindly.

## Deploy log
Every production deploy, newest first. All run by the owner. Digests are the first 12 hex of the `sha256:` (AR packages `app` and `migrate`). Kept here rather than in bootstrap-production.md's Record table: that table records the one-time setup steps, and this log is where the next deploy reads its rollback target.

**Rollback target now:** 8ff5dd7 on `shoestring-00008-sov` (`app:prod-previous` = `app@b676ee558d6b`). b592379 and older are no longer protected by a `prod-` tag; the cleanup policy may delete their images.

| Date (UTC) | Release | Revision | App | Migrate | Migrations applied | Contents | Gates and notes |
|---|---|---|---|---|---|---|---|
| 2026-12-09 ~20:00 | `8d4038e632f56649be943f94b0c810fd60f03404` | `shoestring-00011-rox` | `de17214f1c68` | `d70b89db91c0` | `20261208000100_checkbook_mode` (execution `shoestring-migrate-kt2qw`; expand-only) | #46 checkbook mode, #47 deps (incl. Sentry 11.20), #48 rename-form fix | Blocks 0–8 OK; block B 7/7. Sentry canary skipped: security-reviewer ruled it unnecessary for an SDK-only Sentry bump. `prod-previous` moved to 8ff5dd7 |
| 2026-11-25 ~23:30 | `8ff5dd72793531bfab6261b6fdb3067666c50f50` | `shoestring-00008-sov` | `b676ee558d6b` | `33bcfb070364` | none | #37 deps (Sentry 11.12, Playwright 1.65.1), #39 opening/no-nav loader, #40 chips, #41 no sideways scroll | All gates passed, including the Sentry canary on both projects. `prod-previous` moved to b592379 |
| 2026-11-24 | `b5923798c068d33b0951f42ce1c6509c7f9fe05e` | `shoestring-00005-gix` | `d5ea200e91b7` | not recorded | none | #32 AR cleanup go-live, #33 ivory and navy recolour, #34 F-10 gate reads GHCR, #35 loader cycles, #36 quick-add keyboard | — |
| 2026-11-23 | `01dbb059fbedc2d6c8584a9ec7e41068a0a9292c` | not recorded | `d118648fb1c2` | `8edda3863022` | none | #28–#31 (runbook lessons, V34 provenance, step 16 records, lace loader) | Second deploy. Its F-10 gate exported from AR and billed $0.01 (billing-protection.md §11) |
| 2026-11-19 | `30577e54226e96551c3382ee6c3ec02b116338e4` | `shoestring-00001-sg9` | `09d34dd381fd` | `b7eaaa030963` | all up to `20261114000100` | first deploy (bootstrap-production.md step 12) | Recorded in the bootstrap Record table, row 12–13 |
