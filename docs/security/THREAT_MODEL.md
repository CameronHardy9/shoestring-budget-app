# Threat model
Owner: security-reviewer. Updated whenever a new endpoint, data flow, integration, or role appears.

- **Version:** v3.1 (2026-11-17), after the Sentry follow-ups review (§5.11, T128–T131 and T133). Earlier: v3.0 (2026-11-17), the Sentry integration review. Earlier: v2.7 (2026-11-16), the test-suite review (§5.9). Earlier: v2.6 (2026-11-14), the frontend code review (§5.8). Earlier code reviews: data layer (v2.3, §5.6) and backend (v2.4–v2.5, §5.7). v2 was the re-review of contract revision 2; v1 (2026-11-12) the first design review.
- **Sources reviewed:** ARCHITECTURE.md; contracts auth.md (rev 2), data-model.md, errors.md, api.openapi.yaml, admin-commands.md, test-hooks.md; ADR-0001 to ADR-0010; mvp-planning/README.md and 01–10 (10 holds the owner's rulings OD-1 to OD-8 and the hosting decision).
- **Statuses in §5:** each row's *mitigation* reflects revision 2. Where a row cites a finding, that finding's current status (`contract-fixed`, `partially-fixed`, `open`) is in the FINDINGS.md summary table, which is the source of truth. New threats from revision 2 are T80 to T92 (§5.4).
- **Findings:** each `F-xx` below is described in [FINDINGS.md](FINDINGS.md). The implementation checklist is in [mvp-security-checklist.md](mvp-security-checklist.md).
- **Status legend:** *designed* means the contract mitigates it and the implementation must be verified · *F-xx* means a gap, with a finding · *R-x* means an accepted or proposed residual risk (see "Open risks").

## 1. System summary and assumptions
Shoestring is a same-origin SPA plus a JSON API (`https://shoestring.<domain>`, `/api`) in one container.

Hosting (ADR-0007, accepted 2026-11-12):
- **Runtime:** Cloud Run in us-east1, max 2 instances, scale to zero, Cloud Billing spend cap, behind Cloud Run domain mapping with Cloudflare DNS in DNS-only mode. The fallback is a Cloudflare proxy, which needs security sign-off first.
- **Database:** Neon free Postgres (aws-us-east-1), reachable from the internet.
- **Other services:** Resend email on `mail.<domain>` (Brevo as fallback), Sentry free, Better Stack and the HIBP range API.

Operations:
- CI/CD runs on GitHub Actions in a **public** repository, deploying through WIF pinned to `main` and the environment.
- Nightly backups run from a GitHub Actions job and land in a private GCS bucket in a separate project.
- Admin powers exist only as CLI commands, run by the owner as **Cloud Run jobs** in the private prod project.

Users: the beta is invite-only, with fewer than 10 US users who mostly know the owner personally.

Assumptions this model depends on (if one changes, revisit):
1. A1: users are invited personally by the owner, so the owner can verify identity out of band (needed for `reset-mfa`).
2. A2: the only free sign-up path is an owner-created invite. An attacker therefore cannot just create a Shoestring account. Several invitation threats rely on this.
3. A3: no file uploads, no user-supplied URLs, and no server-side fetching of user-controlled destinations. There is no SSRF surface beyond the fixed HIBP and email-provider hosts.
4. A4: no bank credentials or tokens, card numbers or government IDs are stored (owner decision).
5. A5: the owner's shared apex domain hosts other services. Sibling subdomains are **same-site, but not same-origin**, and are not trusted.
6. A6: free-tier terms (quotas, log retention, IP allow-listing) can change without notice.

## 2. Assets and data classification
### 2.1 Data assets
Classes follow data-model.md "Data classification" (PII, Sensitive, Secret, Internal). Rows marked † are classifications this review adds (F-07, F-26).

| Asset | Class | Where it lives | Legitimate readers | Impact if disclosed or altered |
|---|---|---|---|---|
| Transactions (amount, payee, memo, date, splits) | Sensitive | `transactions`, `transaction_splits`; API responses; CSV export; backups | Budget members | Financial privacy breach for a household; tampering silently breaks "totals are always right" |
| Plans, budget and category names | Sensitive | `plan_entries`, `budgets`, `categories` | Budget members (budget name also goes to invitees) | Same as above, lower impact |
| Running balances (ADR-0011) | Sensitive (derived) | Computed per list request; API responses only (never stored, logged or exported) | Budget members | Same as transactions and plans: it is derived from them |
| `transactions.settled_at`, `budgets.checkbook_enabled` (ADR-0011) | Internal | DB; API as `settled` / `checkbookEnabled`; not in the CSV export | Budget members | Reveals when a member reconciled; no amounts |
| Email address | PII | `users`, `signup_invites`, `budget_invitations`, `user_tokens.new_email`; email provider; backups | The user; the budget owner, for invitees | Phishing and enumeration; the email address is also the account-recovery channel |
| Display name | PII | `users`; members list; CSV `created_by`; invitation emails | Co-members, invitees | Low |
| Client IP | PII | `security_events.ip` (90 days); **host platform request logs** †; Sentry, unless IP storage is disabled † | Owner (incident response) | Location tracking |
| User agent / device label | PII (low) | `sessions.device_label` (coarse); **host platform request logs (raw UA)** † | The user | Low |
| Passkey name | PII (low) | `webauthn_credentials.name` | The user | Low |
| Password hash (argon2id) | Secret | `users.password_hash`; backups | Backend only | Offline cracking; mitigated by argon2id and the breached-password check |
| Session token | Secret | Cookie only (DB holds SHA-256) | Browser and backend | Full account access for up to 30 days, sliding (no absolute cap: R-3) |
| CSRF token | Secret | `sessions.csrf_token` (plaintext); SPA memory | Backend, SPA | Useless without the session cookie |
| TOTP secret | Secret | `totp_credentials.secret_ciphertext` (AES-256-GCM) | Backend with `APP_KEYRING` (`totp-v1`) | Defeats MFA. Encryption keeps a DB-only or backup-only leak from exposing it |
| Recovery-code hashes | Secret | `recovery_codes.code_hash`: HMAC-SHA-256 with the `recovery-code-v1` subkey (rev 2, F-04) | Backend | Offline brute force now needs `APP_KEYRING` too, the same bar as TOTP |
| Email-change cancel tokens | Secret | `user_tokens` (`email_change_cancel`, 24 h; exempt from revocation) | The holder of the *old* mailbox | Reverts the account email within 24 h; an earlier token always wins (F-33 fixed); residual R-11 accepted |
| Admin-command arguments (target email) | PII | Cloud Run job execution records (no time limit) and System Event audit logs (400 days, locked) in the private prod project | Owner | Kept outside the app's deletion promise (R-12) |
| One-time token hashes (sign-up, reset, email change) | Secret | `signup_invites`, `user_tokens` | Backend | Low (256-bit tokens, hashed) |
| Plaintext one-time tokens | Secret | **Email body and links; email provider logs and click-tracking †; URL fragment, browser history and Sentry page URLs †** | The addressee | Account creation, password reset or email takeover within the expiry window (F-06) |
| WebAuthn challenges | Secret | `webauthn_challenges` | Backend | Low (single use, 5 minutes) |
| `idempotency_keys.request_hash` | Internal (derived from Sensitive) † | DB, 24 h | Backend | Hash of a body that contains payee and memo; low entropy for amounts. Never log it |
| `security_events` (audit log) | Internal + PII (IP) | DB, 90 days | Owner | Tampering hides an intrusion (F-26) |
| Backups (`pg_dump`, encrypted) | Contains all of the above | Private backup storage, 35 days | Owner | Full breach if storage is public or the key leaks (F-17) |

### 2.2 Operational secrets and control assets
| Asset | Held by | Impact if compromised |
|---|---|---|
| `DATABASE_URL` (app role) | Host secret store; jobs that need it | Read/write of all user data, bypassing the API |
| `DATABASE_MIGRATOR_URL` | Release/migration step **only** (F-28) | DDL, ownership of the schema |
| `APP_KEYRING` (replaces `MFA_ENCRYPTION_KEY` and `THROTTLE_KEY`; versioned, HKDF subkeys) | Secret Manager; mounted only on the service and `shoestring-rewrap-mfa`; offline escrow in a separate vault | Combined with a DB leak: decrypts every TOTP secret, makes recovery codes brute-forceable, and makes rate-limit keys reversible |
| `EMAIL_API_KEY` | Host secret store | Phishing from the app's own sending domain; burns the free quota |
| Sentry org auth token (`org:ci`, source-map upload) | GitHub environment secret `SENTRY_AUTH_TOKEN` on environment `sentry` (main only); passed to the digest-pinned sentry-cli container by name | Low: it can create releases and upload maps, but not read events or change settings. Forged maps could mislead triage (T130) |
| Deploy credentials (OIDC/WIF or a token) | GitHub environment | **Code execution in production** |
| Backup encryption private key (`age`) | Owner, offline | Decrypts every backup |
| Sentry CLI OAuth login on the owner's Mac (`project:write`, `alerts:write`, `event:read`; expires ~2026-12-15) | Owner's Mac (local CLI config), usable by any local process including agent sessions | Turn off project-level IP scrubbing, JS source fetching or Allowed Domains; silence A2/A6 alert rules; read events (opaque data). Not org-level Security & Privacy (`org:write`) (T133) |
| Owner's GitHub, host, Neon, email-provider, Sentry, DNS-registrar and domain-email accounts | Owner | **Each one is equivalent to full production compromise** (F-03) |
| Source-code integrity (public repo, dependencies, Actions) | GitHub, npm | Backdoor shipped to production (F-16) |
| Sending-domain reputation (SPF/DKIM/DMARC) | DNS | Spoofed "reset your password" phishing; lost deliverability means lost recovery |

## 3. Actors
| Actor | Capability | Typical goal |
|---|---|---|
| Internet attacker | Anonymous HTTP; can host pages; may control a sibling subdomain if one of the owner's other DNS records is dangling | Credential stuffing, enumeration, CSRF, denial of service or denial of wallet |
| Phisher / credential stuffer | Holds a user's password (MFA is optional: R-1) | Take over the account and persist |
| Mailbox attacker | Controls or reads a user's mailbox | Reset the password; confirm an email change |
| Device-access attacker (ex-partner, family member) | Brief access to an unlocked phone with a live 30-day session | Read or export data; share it with themselves; persist |
| Malicious or curious co-member | A legitimate member of a shared budget (an equal member) | Alter or wipe household data, export everything (R-4) |
| Other beta user (non-member) | Has a valid account | Cross-budget reads or writes; invitation abuse |
| Third-party insider or breach | Email provider, Sentry, host, Neon, HIBP | Read whatever data reaches them |
| Supply-chain attacker | Malicious npm package or Action; a fork PR | Run code in CI or production; steal secrets |
| Owner as operator (mistakes) | Prod credentials, CLI | Wrong-target `reset-mfa`; PII in logs; a botched restore |

## 4. Trust boundaries
```mermaid
flowchart LR
  subgraph Device["TB-DEV: user device (possibly shared)"]
    B[Browser / installed PWA]
  end
  subgraph Mail["TB-MAIL: user mailbox (recovery channel)"]
    MB[Inbox]
  end
  subgraph Host["TB-HOST: host platform"]
    EDGE[Platform edge / proxy\nTLS, X-Forwarded-For]
    APP[Fastify app + SPA static]
    JOB[Admin CLI / purge job]
  end
  DB[(TB-DB: Postgres, Neon\nreachable over the internet)]
  EP[Email provider]
  SEN[Sentry]
  HIBP[HIBP range API]
  subgraph GH["TB-GH: public GitHub repo + Actions"]
    CI[CI / deploy / cron]
  end
  BK[(TB-BK: private backup storage)]
  OWN[Owner workstation + platform console]
  B -- TB1 HTTPS same-origin --> EDGE --> APP
  APP -- TB3 TLS, password auth --> DB
  JOB --> DB
  APP -- TB4 --> EP --> MB --> B
  APP -- TB5 --> HIBP
  APP -- TB6 --> SEN
  B -- TB6 --> SEN
  JOB -- TB6 check-ins --> SEN
  CI -- TB6 source maps --> SEN
  CI -- TB7 OIDC/secrets --> Host
  CI -- TB7 --> BK
  OWN -- TB8 --> JOB
  OWN -- TB8 --> GH
```

| ID | Boundary | What crosses it | Main controls |
|---|---|---|---|
| TB1 | Browser to edge/app | Cookie, CSRF token, JSON bodies, one-time tokens (in bodies) | TLS + HSTS, `__Host-` Strict cookie, Origin/Sec-Fetch-Site + CSRF token, CSP, schema validation |
| TB2 | Edge/proxy to app | Client IP (X-Forwarded-For), Host | `trustProxy` set to the platform's hop count (F-08); Host header check (F-23) |
| TB3 | App/CLI/backup job to Postgres | All data | Separate `app`/`migrator` roles, TLS `verify-full`, strong random passwords; the DB is internet-reachable on free tiers (F-28) |
| TB4 | App to email provider to mailbox | Email addresses, plaintext one-time links, budget and display names | No financial data; tracking off (F-06); escaped plain text (F-29); quota guard (F-09); SPF/DKIM/DMARC |
| TB5 | App to HIBP | 5 hex characters of SHA-1(password); server IP | k-anonymity, `Add-Padding`, 2 s timeout, fallback list (F-24) |
| TB6 | App/SPA/admin jobs to Sentry; CI to Sentry | Server: 5xx events (error type, `code=`/`constraint=` values, frames, requestId, opaque user ID, route template), A6 quota alerts, purge cron check-ins. Browser: uncaught errors and non-contract API responses (type, `SAFE_MESSAGES`-only message, frames, route template, opaque user ID, requestId, User-Agent, fetch/navigation breadcrumbs as paths and templates). CSP reports (document URL without fragment). CI: source maps (public-repo code) | Both SDKs rebuild every event from an allowlist; v11 `dataCollection` all off; no default integrations, replay, tracing or sessions; `infer_ip: never`; browser SDK lazy, after `load` and after the boot-entry fragment capture (F-50); project settings: IP storage off, scrubber, geo removal (sre bootstrap 11b, canary). Verified 2026-11-17 (F-06, F-07, F-23, F-50); F-59, F-60 fixed in the follow-ups; F-62 verified 2026-11-17 (accepted residual); open F-63 (Low, web) |
| TB7 | GitHub Actions to host, DB and backup storage | Deploy identity, DB creds for cron jobs, backups | Environment-scoped secrets, OIDC attribute conditions, SHA pins, no secrets on fork PRs (F-16, F-17, F-02) |
| TB8 | Owner to admin CLI and consoles | Prod credentials, target emails | Platform-side execution, no PII in output, MFA on every operator account (F-02, F-03) |
| TB9 | Backup storage | Full encrypted dumps | Private, write-only CI credential, expiry of 35 days or less, offline key (F-17) |
| TB-DEV | The user's device | Session cookie, in-memory data (query cache, CSRF token, link token, return path, unsaved draft), downloaded CSV and recovery-code file, clipboard (recovery codes), URL history, Cache Storage (app shell only), localStorage (theme, last budget ID) | No API data cached, `no-store`, service worker never touches `/api`, sign-out clears state, bfcache handling (F-32, verified 2026-11-16); a sign-out the server did not confirm keeps the person signed in and says so (F-51, verified); the draft and return path are bound to the user ID (F-54, verified); storage ban covers `window.*`, `caches`, `cookieStore` and `document.cookie` (F-52, verified) |
| TB-TEN | **Between budgets** (logical) | IDs in paths and bodies, cursors, idempotency keys | `BudgetScope`, composite FKs, 404 for non-members, generated isolation tests (F-18) |
| — | **Between co-members of one budget** | Everything in the budget | **None by design.** Members are equal; owner-only actions are limited to sharing and deletion (R-4) |

## 5. STRIDE analysis
S = Spoofing, T = Tampering, R = Repudiation, I = Information disclosure, D = Denial of service, E = Elevation of privilege.

### 5.1 Journeys
| ID | Journey / area | Threat | STRIDE | Mitigation in contract | Status |
|---|---|---|---|---|---|
| T1 | J1 sign-up | Sign-up token guessed or replayed | S | 32-byte token, hashed, 7-day expiry, single use in the same transaction, re-issue revokes the old one, `signup` rate limit, one `INVITATION_INVALID` code | designed |
| T2 | J1 | Sign-up token leaks through the URL fragment to Sentry, browser history or synced tabs, or through the email provider's click tracking | I | Fragment only (not sent to the server or in Referer) | **F-06** |
| T3 | J1 | Login CSRF or sign-up CSRF from a cross-site page | S | Exact Origin match (Sec-Fetch-Site fallback) on public unsafe endpoints; JSON only | designed |
| T4 | J1 | Session fixation at sign-up or login | S | New session row and cookie on sign-up, login and MFA completion; old session revoked | designed |
| T5 | J1 | Weak or breached password chosen | S | 12–128 characters, HIBP plus a 100k fallback list, not equal to the email | designed (F-24 minor) |
| T6 | J1 / J2 | Budget creation spam fills storage | D | 10 budgets per user, 120 writes/min per user, 64 KiB bodies | designed |
| T7 | J2 quick-add | Write into another budget, or reference another budget's category in a split | T/E | Membership check produces `BudgetScope`; composite FKs `(budget_id, id)`; sub-resources looked up within the scope | designed; error mapping and enforcement gaps **F-18** |
| T8 | J2 | Idempotency key used to read another budget's or a deleted resource ("replay returns current state") | I | PK `(user_id, key)`; request hash includes path params; membership check (step 8) runs before replay (step 12) | designed; replay must go through scope and respect soft delete (**F-18**) |
| T9 | J2 / J4 | Stored XSS through payee, memo, category, budget, display or passkey names shown to co-members | E/I | React escaping; CSP `script-src 'self'`, no third-party scripts | designed; lint rules in checklist; CSP style details **F-23** |
| T10 | J2 / J4 | Payee, memo or amounts leak into logs or Sentry, including through DB error details on 5xx | I | Field redaction list; no bodies logged | **F-07** |
| T11 | J3 summary | Summary includes another budget's rows | I | Scoped query; generated isolation tests | designed (F-18) |
| T12 | J4 list | Cursor or `categoryId` filter from another budget used to read it | I | Every query filtered by `scope.budgetId`; cursor bound to its filters | designed; bind cursor to budget and filters with a MAC (F-18) |
| T13 | J4 | Lost update by a co-member | T | `version` + 409 | designed |
| T14 | J4 | Co-member wipes or alters history (soft delete, overwrite on copy-plan) with no undo | T/R | Soft delete for 30 days; `updated_by_user_id` | **R-4** (accepted risk proposed); restore path F-14 |
| T15 | J5 copy plan | Copies from another budget | I/T | Scoped | designed |
| T16 | J6 invite | Guessing an invitation ID to accept someone else's invitation | E | No token; accept requires `invitation.email == caller.email` (verified); others get 404 | designed |
| T17 | J6 | Device-access attacker or stolen session invites the attacker's own existing account, giving persistent access that survives session revocation and password change | E | Owner-only; rate limits | **F-13** (no re-auth), **F-12** (no notification on acceptance) |
| T18 | J6 | Email change used to claim invitations addressed to an address the attacker controls | E | Email change requires a confirmation token at the new address | designed: proving control of the address is the intended authorization. See §7 |
| T19 | J6 | Invitation flooding or harassment; budget name used to inject phishing text into emails | D/S | 10 pending per budget, 20/budget/day, 30/user/day; notifications only to existing accounts | **F-29**, **F-31** (Low) |
| T20 | J6 | Enumerating whether an email has an account through invitation creation | I | Identical response; 1 s padding | **F-22** verified 2026-11-16 (invite, reset and email-change timing tests) |
| T21 | J6 | Removed member keeps access | E | Membership checked on every request (no cached roles) | designed |
| T22 | J6 | Compromised owner deletes the shared budget; members cannot recover it | T/D | Re-auth (password only if no MFA); soft delete | **F-14**, F-12 |
| T23 | J7 login | Credential stuffing / phished password, with no MFA | S | Breached-password check, login rate limits, invite-only | **R-1** (accepted 2026-11-12); detective control gap **F-12** |
| T24 | J7 | Brute-forcing TOTP across login, re-auth and password reset | S | 5 per pending session, 20 per user per 24 h on `mfa-verify`, 5 per reset token | **F-05** (counters not unified) |
| T25 | J7 | Offline cracking of recovery codes from a DB or backup leak | S/I | SHA-256, ~50 bits | **F-04** |
| T26 | J7 password reset | Reset used to bypass MFA | E | MFA required at `complete`; passkey challenge bound to the token; 5 failures invalidate it; all sessions revoked | designed (F-05) |
| T27 | J7 email change | Attacker with the password requests an email change; the victim resets the password; the attacker then confirms with the still-valid token and takes over | S/E | Re-auth; notice to the old address | **F-01 (High)** |
| T28 | J7 | Account lockout by sending 10 bad passwords per 15 min for a victim's email | D | (email, IP) key, per-email ceiling of 100 per day with notice, reset clears counters | **F-21** verified 2026-11-16; concurrency residual: **F-58** (notice fixed; counters deferred) |
| T29 | J7 | Evicting a victim's sessions by creating many `mfa_pending` sessions | D | 20-session cap | **F-20** (Low) |
| T30 | J7 device list | Spoofed device label; attacker revokes the victim's sessions | S/D | Coarse label; password change revokes the others | designed; label from a fixed vocabulary (F-20) |
| T31 | J7 | Stolen cookie valid indefinitely if used every 30 days | S | Sliding expiry, device list, revoke | **R-3** / **F-19** (owner decision) |
| T32 | J7 | Repudiation of security-relevant actions | R | `security_events` (insert-only, no UPDATE) | gaps in coverage and DELETE privilege **F-26** |
| T33 | Account deletion | Deletion request races an invitation acceptance; purge then deletes a budget that now has another member | T/D | Blocked by `OWNS_SHARED_BUDGET`; accept requires an active owner | **F-25** (Low) |
| T34 | Export | Exfiltration through export from a stolen session | I | Re-auth, 10/hour | designed; no security event is recorded for exports, so add `data_exported` (F-26) |
| T35 | Export | Spreadsheet formula injection from a co-member's payee or memo | E (on the victim's desktop) | Prefix `'` on `= + - @ \t \r`; input is trimmed and control characters are banned | designed; apply to every user-text column (checklist) |
| T36 | All unsafe routes | CSRF from a sibling subdomain (same-site, so SameSite does not help) | S | Exact Origin match; `__Host-` blocks cookie tossing; CSRF token | designed |
| T37 | All | DNS rebinding / Host header injection into email links | S/I | APP_ORIGIN config | **F-23** (Host check), **F-30** (local dev) |
| T38 | All | argon2id memory exhaustion; autoscaling drives cost (denial of wallet) | D | Login rate limits | **F-15** |
| T39 | All | Client IP spoofed via X-Forwarded-For, bypassing per-IP limits and forging audit IPs | S/R | Hop-count trust, never `true`; IPv6 /64 keys | **F-08** verified in code and tests 2026-11-16 (forged-XFF integration tests through the e2e edge); production hop count waits for V26 |
| T40 | Email | Email bombing via reset requests exhausts the free daily email quota, blocking recovery for everyone | D | 3 per email per hour and 5 per 24 h (silent), 5 per IP per hour, 60 per day app budget with priority mail, all reserve-first | **F-09** verified (app) 2026-11-16; owner alert with sre; race class **F-57** fixed |
| T41 | Device | Back button after sign-out on a shared phone restores financial data from bfcache | I | In-memory cache cleared at sign-out; `no-store` on API | **F-32** (Low): implemented 2026-11-14. The e2e test exists (2026-11-16), but it does not prove a bfcache restore (`pageshow.persisted` not asserted), so the finding stays contract-fixed (T117). **Verified 2026-11-16:** the production-build test asserts `pageshow.persisted === true` on Chromium (#13) |

### 5.2 Admin CLI, test hooks, backups and CI
| ID | Area | Threat | STRIDE | Mitigation in contract | Status |
|---|---|---|---|---|---|
| T50 | Admin CLI | Social engineering of `reset-mfa`; a mailbox attacker asks the owner by email | S/E | Out-of-band identity check (runbook) | runbook requirements in F-02; **OD-1** |
| T51 | Admin CLI | Emails and the "who had MFA reset" information exposed in public Actions logs or workflow_dispatch inputs; CLI prints emails into platform job logs | I | "May print the target email" | **F-02 (High)** |
| T52 | Admin CLI | Secret sprawl: the CLI loads every server secret, including when it runs in GitHub | I/E | "same environment variables as the server" | **F-02**, F-28 |
| T53 | Admin CLI | `revoke-sessions` / `reset-mfa` leave one-time tokens alive | E | — | **F-01** |
| T54 | Admin CLI | Wrong target or accidental destructive run | T | Type-the-email confirmation; `--yes` only for scheduled runs | designed |
| T55 | Test hooks | `/_test/login` (no password, no MFA) reachable in production | E | Refuse to start with `TEST_HOOKS=1` and `NODE_ENV=production`; separate module | **F-10** (the controls conflict with "one image deployed unchanged") |
| T56 | Test hooks | LAN or DNS-rebinding access to local hooks during phone testing | E/I | Origin match on POST | **F-30** (Low, synthetic data only) |
| T57 | Backups | Dump in public-repo Actions artifacts, downloadable by any signed-in GitHub user | I | ADR-0007 §7 forbids it unless security accepts | **Not accepted**: **F-17** |
| T58 | Backups | Restore resurrects revoked sessions, removed members, old passwords, removed MFA and purged data | E/I | — | **F-11** |
| T59 | Backups | Backup job credential is the app or migrator role | E | — | **F-17** (dedicated read-only role) |
| T60 | Backups | Key loss makes backups useless | D | Owner holds the key | restore drill (sre); F-17 |
| T61 | CI / supply chain | Malicious npm install script or a compromised Action steals CI or deploy secrets | E/I | SHA-pinned Actions, Dependabot without automerge, osv-scanner | **F-16** |
| T62 | CI | Fork PR or `pull_request_target` gets secrets; OIDC trust too broad | E | "No secrets for fork PRs" | **F-16** |
| T63 | Public repo | Committed secret (`.env.production` is not git-ignored today) | I | gitleaks, push protection (planned) | F-28 (ci-engineer task 1 covers it) |
| T64 | Public repo | Open vulnerability details published in FINDINGS.md | I | — | **F-27**, **OD-6** |
| T65 | Operator accounts | Phished owner GitHub/host/Neon/registrar account gives full production compromise | S/E | — (not specified) | **F-03 (High)** |

### 5.3 Third parties
| ID | Third party | Threat | STRIDE | Mitigation | Status |
|---|---|---|---|---|---|
| T70 | Email provider | Provider stores message bodies containing live one-time links; click tracking rewrites links and records full URLs including fragments | I | Short expiries, single use | **F-06** (tracking off) · **R-5** (provider sees addresses and links) |
| T71 | Email provider | Spoofed mail from the sending subdomain used for phishing | S | SPF/DKIM/DMARC (sre) | checklist (DMARC `p=reject` on the subdomain) |
| T72 | Email provider | Quota exhausted or account suspended (complaints), leaving no recovery channel | D | — | **F-09** |
| T73 | Sentry | PII or Sensitive data in events (URLs with fragments, DOM breadcrumbs with labels, DB error details, client IP) | I | Allowlist rebuild on both sides, `SAFE_MESSAGES` (signed off 2026-11-17), no DOM/console breadcrumbs, `infer_ip: never`, IP storage off | **F-06**, **F-07** verified 2026-11-17; defence in depth **F-59** |
| T74 | Sentry | Public DSN abused to flood the free quota and blind alerting | D | Inbound filters, Allowed Domains, spike protection; the 5,000/month quota cannot bill | **Owner ruling 2026-11-16:** spike protection only (per-key limit is paid). Residual: Sentry blind until the 1st (A2, A6; A3 cron check-ins use their own quota) |
| T75 | HIBP | Hash-prefix disclosure; response-size analysis; outage | I/D | k-anonymity; 2 s timeout; fallback list | designed; `Add-Padding` (F-24) |
| T76 | Host | Platform request logs keep client IP, raw UA and full URL (query strings) for their default retention | I | No sensitive values in query strings by design | **R-5**; checklist (no sensitive values in URLs) |
| T77 | Host | Spoofable proxy header; free tier without a hard billing cap (denial of wallet) | S/D | max-instances (C7), billing alerts | **F-08**, **F-15** |
| T78 | Neon | DB reachable from the internet with password auth (no IP allow-list on free tiers); console access = all data | S/I | Separate roles; TLS | **F-28**, **F-03** |
| T79 | Neon | Provider-side branches or PITR copies outlive the 35-day backup promise | I | — | checklist (sre confirms the provider's history window; document it in the privacy notice) |

### 5.4 New in revision 2 (2026-11-13)
| ID | Area | Threat | STRIDE | Mitigation in revision 2 | Status |
|---|---|---|---|---|---|
| T80 | Email-change cancel/revert | Attacker uses a *later* cancel token to delete the victim's earlier cancel link, then keeps the account | S/E | Per-change cancel tokens; an earlier token always wins; one change per 24 h (429) | F-33 contract-fixed |
| T81 | Email-change cancel/revert | Whoever controls the *old* mailbox reverts a legitimate change within 24 h (for example, the user moved away from a compromised mailbox) | S | Sessions revoked; restored address advised to reset | Deviation 2 accepted; both addresses notified; **R-11 accepted 2026-11-13** |
| T82 | Email-change confirm | Confirm without the requester's session | S | Requires an active session of the same user; revoking the requesting session cascades to the token | designed |
| T83 | New-sign-in notice | Attacker signs in with the victim's usual browser/OS (or spoofs the User-Agent) so the notice is skipped | R/S | Notice sent on every successful sign-in | F-34 contract-fixed |
| T84 | MFA failure budget | A credentialed attacker (password, stolen session or mailbox) burns 20 failures and locks the victim out of MFA prompts for 24 h | D | Existing sessions keep working; the user is emailed | Accepted as a side effect of F-05 (part of R-1) |
| T85 | Ownership transfer | Phished owner (re-auth with password only) transfers ownership to a co-conspirator member; the former owner cannot reclaim it | E | Re-auth; target must be an active member; priority notice to all members | Deviation 5 accepted; under R-1/R-4 |
| T86 | Self-service restore | Non-owner restores, or reads the deleted-budget list, through IDs | E/I | Handler checks owner membership and the window; 404 otherwise; no re-auth (it only undoes harm) | designed; `DeletedBudgetScope` (F-36 contract-fixed) |
| T87 | Self-service restore | Owner pending deletion cannot restore; purge re-check pages daily | D | Same rule in both checks; the owner's purge ends the window | F-35 contract-fixed |
| T88 | Admin jobs | Target emails retained in GCP execution records (no time limit until 1,000 newer executions) and System Event audit logs (`_Required`, 400 days, locked), beyond the deletion promise | I | Owner-only project; output never repeats the email | Deviation 3 accepted; **R-12 accepted 2026-11-13**; no cleanup (owner, 2026-11-23) |
| T89 | `security-events` command | IPs copied into Cloud Logging output | I | Same project, 30-day `_Default` retention, owner-run only | Deviation 6 accepted under R-6 |
| T90 | Backup workflow | Compromised action or tool in the GitHub `backup` environment uses the read-all `backup` DB credential to exfiltrate the database | I | Backup now runs as the Cloud Run job `shoestring-backup`; no DB credential or app key enters GitHub (ADR-0007 constraint 6) | Resolved: F-17 contract-fixed |
| T91 | Cloudflare proxy fallback | Forged `CF-Connecting-IP`, or origin reached directly | S | Shared-secret header required; Host check blocks `run.app` | designed; **security sign-off required before switching** |
| T92 | Email budget | Attacker fills the 60 per day budget so resets are dropped | D | Per-email 5 per 24 h caps anonymous reset mail below the budget at this user count; priority mail continues; owner alert | Deviation 4 accepted |

### 5.5 Operations (ops review 2026-11-13)
| ID | Area | Threat | STRIDE | Mitigation in the runbooks | Status |
|---|---|---|---|---|---|
| T93 | Backup job | The deploy identity runs `shoestring-backup` with env overrides (attacker `age` key or bucket, or an attacker database) or deletes it | I/T | No `serviceAccountUser` for the deployer on the backup SA; `objectCreator` create-only | **F-39** (project-level `run.developer` still reaches the job) |
| T94 | Backup restore | A poisoned "newest" object is chosen at restore time | T/E | Only the backup SA can create objects; no overwrite | **F-39** (provenance check in restore.md) |
| T95 | Backup heartbeat | Forged success pings hide failed backups (URL readable from the job config) | R | Monthly check of job execution history | Accepted (ops item 1, owner decision); depends on F-39 |
| T96 | Spend cap | The cap pauses Cloud Run: backups **and purge** stop while the site is down | D/I | No writes while down; the last backup stays within the 34-day lifecycle | Accepted with conditions (ops item 6): manual purge after lifting; no cap on the backup bucket |
| T97 | Operator workstation | Keyring, `age` key or DB URLs leak through Universal Clipboard, clipboard history or process arguments; leftover key file; dev server with test hooks on drill data | I/E | Values never printed; clipboard cleared | **F-40** |
| T98 | Keyring compromise | A burned key must stay live until every user regenerates recovery codes | I | Users asked to regenerate | **F-38** |
| T99 | Admin args | A comma inside an email injects an extra flag into the comma-joined `--args` | T | Owner types the email; `--expect-user-id` | F-02 note (reject `,` in the CLI) |
| T100 | Passkey sync account | Apple ID / iCloud Keychain account recovery (for example SMS) bypasses every passkey-based operator factor | S/E | — | **F-03 partially-fixed: blocking row for the ops PR** |

### 5.6 Data layer implementation (code review 2026-11-13, `feat/db-data-layer`)
New code-level surfaces: the `@shoestring/db` package boundary, the migrate CLI (local role bootstrap, dbmate, roles.sql), the seed CLI, `@shoestring/db/testing` and the database privilege model as built.

| ID | Area | Threat | STRIDE | Mitigation in code | Status |
|---|---|---|---|---|---|
| T101 | Tenant isolation | Backend code mints a `BudgetScope` without a membership check (exported `issueBudgetScope`) or calls raw-`budgetId` DAL internals through a relative import into `db/src` | E/I | WeakSet registry, Semgrep cast bans, two-household suite with a coverage check | **F-41** (Medium; tooling gap in the R-7 condition) |
| T102 | Migrate / testing | A superuser URL that only looks local (`?host=` override) bootstraps roles or TRUNCATEs a remote database; the migrator URL is used without `verify-full` | T/I | Hostname allowlist; refusals never echo the URL | **F-42** |
| T103 | Seed | Demo accounts with an operator-known password are created in production (seed ships in the image, no environment guard) | S/E | example.com addresses; random password unless `SEED_USER_PASSWORD` is set | **F-43** closed 2026-11-17: the guard was verified on 2026-11-13, and now nothing of `db/` is in the app image and no seed is in the migrate image (checked on the built images) |
| T104 | DB roles | `app` creates temporary objects (default PUBLIC `TEMPORARY`) | E | `pg_temp` pinned last in the only SECURITY DEFINER function | **F-44** |
| T105 | Audit log | `app` deletes or rewrites security events | R/T | INSERT/SELECT only; `purge_security_events()` takes no "now" and uses the database clock | Verified (F-26) |
| T106 | Category delete vs quick-add race | Deferred split→category FK moves the failure to the transaction's COMMIT (raw 23503) | D/I | Pre-check plus `SET CONSTRAINTS … IMMEDIATE` in `deleteCategory`; composite FK unchanged | Accepted deviation; backend F-07 serializer must cover commit-time errors. **Covered 2026-11-14** (backend ledger test: commit-time 23503 is 500 with allowlisted fields only) |

### 5.7 Backend implementation (code review 2026-11-14, `feat/backend-api`)
New code-level surfaces: the Fastify pipeline (Host, global limit, session, CSRF, writes limit, pending deletion, JSON-only parser, contract-driven route table), in-process limiter state, the hashing queue, the outbound HIBP and Resend clients (fixed hosts, `redirect: "error"`, timeouts), the admin CLI entry, the dev entry with test hooks, and the production build (rolldown bundle plus `pnpm deploy`). No new endpoint, role or integration beyond the contracts.

| ID | Area | Threat | STRIDE | Mitigation in code | Status |
|---|---|---|---|---|---|
| T107 | MFA failure limits | Parallel second-factor attempts all pass the "under budget" read before any failure is recorded, so one burst exceeds both the 5-per-session/token kill switch and the 20-per-24 h user budget | S/E | Budget read before each check; per-session and per-token counters; completion re-checks the session or token | F-45: **fixed and verified 2026-11-14** (atomic slot reservation, reserve-first budget) |
| T108 | In-memory limiter | Rotating client keys (IPv6 /64s) grows the global-limit map without bound; above 10,000 keys every request runs a full sweep that frees nothing | D | Fixed windows; sweep at 10,000 keys of entries older than a day | F-46: **fixed and verified 2026-11-14** |
| T109 | Production image | Test-hook and dev-entry source ship in the image because `pnpm deploy` copies the whole backend package | E | dist tripwire, config refuses `TEST_HOOKS=1` in production, `@shoestring/db/testing` not shipped, so the dev entry cannot start | F-47: **fixed and verified 2026-11-14** (image allowlist plus image-smoke) |
| T110 | Email content | Budget and display names with Unicode dot equivalents or bidi controls slip past the plain-text defanging | S | Control characters stripped, ASCII `. / @ :` replaced, schema length caps | F-48: **fixed and verified 2026-11-14** (input ban plus DB rule plus mail stripping) |
| T111 | Session handling | Cookie replay, fixation, cross-user session deletion | S/E | `__Host-` cookie, rotation on login/sign-up/MFA, `replacesSessionId` only from the caller's own cookie, `revokeSession(userId, id)`, DB-enforced expiry | Holds (reviewed 2026-11-14) |
| T113 | Deleted-budget restore | A restore waiting on the budget lock succeeds after the owner's deletion request commits; the owner's status is read in the locking statement, and the `lockUser` result is unchecked | T/E | The purge re-check skips the user and fails its run (alert) | **F-49** (Low): fixed and verified 2026-11-16 (owner status re-checked after `lockUser`; tests in both orders) |
| T112 | Logs | Financial data, emails, tokens or IPs in app logs | I | F-07 allowlist serializer with DB fixtures, pino redaction, one request line with the route template and opaque IDs, transports never log bodies or recipients, console transport refused in production | Holds (reviewed 2026-11-14) |

### 5.8 Frontend implementation (code review 2026-11-14, `feat/frontend`)
New code-level surfaces:
- the SPA served same-origin from `STATIC_DIR` by the backend (SPA fallback for non-`/api` HTML GETs);
- a service worker with a build-time shell precache in Cache Storage;
- localStorage for the theme and last budget ID;
- in-memory session state (CSRF token, link token, return path, quick-add draft stash, TanStack Query cache);
- client-side QR rendering (`uqr`);
- passkeys via `@simplewebauthn/browser`;
- blob downloads (CSV export, recovery codes) and the clipboard (recovery codes).

No new endpoint, role or third-party integration. The CSP gains exactly two `style-src` hashes (owner ruling and security sign-off, 2026-11-14).

| ID | Area | Threat | STRIDE | Mitigation in code | Status |
|---|---|---|---|---|---|
| T114 | CSP styles | The style exception lets injected markup add attacker CSS (exfiltration via selectors, UI redress) | I/T | `style-src 'self'` plus two sha256 hashes of React Aria's fixed `<style>` text; no `'unsafe-inline'`, nonce or `'unsafe-hashes'`; backend pin and guard tests, frontend recompute test, cross-package drift test | **Signed off 2026-11-14.** The e2e violation gate on the production build (WebKit as iOS, plus Chromium) and the tests/ drift test were verified 2026-11-16 (F-23 verified). Gate hardening: F-55. Smoke gap: F-53 |
| T115 | Service worker | A stale worker or cached `index.html` serves old code, or a cached response drops the CSP, or API data lands in Cache Storage | T/I | Shell-only precache fixed at build; `/api` and cross-origin never intercepted; network-first navigations; the cached shell keeps its original headers; `updateViaCache: none`; check-dist rejects `/api` and `.map` entries | Holds (reviewed 2026-11-14) |
| T116 | Link tokens | The token leaks to error tracking before the fragment is stripped | I | Capture module imported first; `replaceState` before render; token held in memory | **F-50** (Low): shared chunks evaluate first in the bundle; no exposure until Sentry is added |
| T117 | Sign-out on a shared phone | The UI shows sign-in while the server session is still live, so the next person is signed in | S/I | Memory cleared and `location.replace('/signin')` | **F-51** verified 2026-11-16: only 2xx or 401 counts as signed out; otherwise the person stays signed in and is told |
| T118 | Device storage | A future change persists financial data or tokens to web storage despite ADR-0002 | I | Only preferences.ts touches localStorage; ESLint bans | **F-52** verified 2026-11-16 (`no-restricted-properties` plus a 29-case fixture test) |
| T119 | Same-tab user switch | The next user inherits the previous user's unsaved draft and return path | I | Draft scoped to a budget ID and the user ID; return path bound to the user ID; non-members get 404 | **F-54** verified 2026-11-16 |
| T120 | Open redirect and URL sinks | A return path or a server value navigates off-site or into `javascript:` | S | `safeReturnPath` on every `navigate()`; hrefs only from route constants and server UUIDs; `script-src 'self'` blocks `javascript:` | Holds (reviewed 2026-11-14) |

### 5.9 Test infrastructure (review 2026-11-16, `feat/test-suite`)
New surfaces, all local or CI-only, with no production component:
- `tests/scripts/prod-server.mjs`, a loopback-only server for the production frontend build. It copies the backend's security headers and proxies `/api` to the e2e stack, rewriting `Origin` only when it equals its own origin.
- `tests/.prod-build/` (gitignored).
- `tests/.env.stack`, the throwaway credentials of a local stack (mode 600, gitignored).
- Direct DB connections from the suites: `app` through the DAL, and a superuser for seeding and table locks.
- Committed visual baselines.
- Playwright traces uploaded as public CI artifacts on failure.
- A pinned Playwright container with host networking for the visual suite.

No new endpoint, role or integration.

| ID | Area | Threat | STRIDE | Mitigation | Status |
|---|---|---|---|---|---|
| T121 | Test proxy | The Origin rewrite masks a CSRF gap, or the proxy is reachable from the LAN | S/T | Listens on 127.0.0.1; rewrites only its own origin, so a foreign Origin passes through and is refused; CSRF is proven directly against the API (`check-order.test.ts`) and in backend unit tests | Holds (reviewed 2026-11-16) |
| T122 | Suites vs real databases | An exported shell `DATABASE_URL`/`DATABASE_ADMIN_URL` overrides the stack file; the factories write synthetic rows, or a superuser `LOCK TABLE` blocks sign-ins, on a non-local database | T/D | HTTP hooks fail closed (global setup needs `_test/reset` = 204); DB URLs checked local with pg's parser; stack file used whole | **F-56** verified 2026-11-16 (#13) |
| T123 | Real data in artifacts | Screenshots, fixtures or CI traces carry real financial data or secrets into a public repo | I | Fixed synthetic household; `@example.test` only; passwords and tokens generated at run time; throwaway CI stack; gitleaks over the working tree | Holds (24 baselines inspected 2026-11-16) |
| T124 | CSP gate | A real CSP violation goes unreported because the gate reads only the last document, or the visual suite clears it | T | Gate on the production build in WebKit (as iOS) and Chromium, and proves itself live; violations collected Node-side across navigations | **F-55** verified 2026-11-16 (#13) |

### 5.10 Pre-launch hardening (review 2026-11-16, `fix/pre-launch-hardening`)
New surfaces:
- The e2e `edge` proxy (.github/scripts/e2e-edge.mjs), in docker-compose.test.yml only. It is the one trusted hop in the e2e stack and honours a test-only `X-E2E-Client-IP` override.
- `make e2e-up`/`e2e-down`, a long-lived local e2e stack writing tests/.env.stack (mode 600).
- The CSV export on the pending-deletion screen: the same `exportMyData` endpoint, already `x-pending-deletion-allowed` and `x-reauth`.

No new production endpoint, role, integration or data flow.

| ID | Area | Threat | STRIDE | Mitigation | Status |
|---|---|---|---|---|---|
| T125 | e2e edge | The client-IP override (a spoofing primitive by design) or `TRUST_PROXY_HOPS=1` reaches the production image or a deployed config | S | `.github` is dockerignored, and the Dockerfile copies only `/out` and `/public`; the edge exists only in docker-compose.test.yml; the backend has no code for the header; ports bound to 127.0.0.1 | Holds (reviewed 2026-11-16) |
| T126 | Rate limits | A concurrent burst passes read-then-increment limits (reset per address, daily email budget, invite caps, email change, login failure counters) | D/S | Reserve-first atomic upsert with refund on refusal; one-shot notices | **F-57** fixed and verified; **F-58** notice fixed and verified (one-shot per UTC day); login counter overshoot owner-deferred |

### 5.11 Sentry integration (review 2026-11-17, `feat/sentry`)
New surfaces and flows:
- **Server SDK** (@sentry/node 11.12.0, bundled into a lazy `dist/chunks/esm-*.js`, loaded only with `SENTRY_DSN`) in the service and the admin jobs. It sends 5xx events, A6 email-quota alerts (60%, the non-priority cutoff, and 100%, one-shot per UTC day; 80% before F-60) and A3 purge cron check-ins.
- **Browser SDK** (@sentry/browser 11.12.0, a lazy chunk started after `load`, DSN baked in at build time on main only).
- **CSP reports** now reach the `shoestring-api` project (`report-to csp`).
- **Boot entry:** `boot-*.js` runs first and captures the link token (F-50).
- **CI `sourcemaps` job:** main only, GitHub environment `sentry`, org token. Maps never ship in the image or as artifacts.
- **Owner-run canary** (deploy/scripts/sentry-canary.sh): synthetic data only.

No new API endpoint or role.

| ID | Area | Threat | STRIDE | Mitigation | Status |
|---|---|---|---|---|---|
| T127 | Browser errors | An error message quotes API or user data (JSON.parse snippets, React args, interpolated values) and is sent | I | Message kept only for a contract code or a whole-string `SAFE_MESSAGES` match; React args stripped; everything else becomes `[message removed]` | Holds; list signed off 2026-11-17 (FINDINGS "Sentry integration review") |
| T128 | Stack frames | Frame-shaped lines inside a multi-line message become frames whose filename or function carries the text | I | Server skips the V8 header by line count and re-derives SDK-built frames; web keeps only own hashed chunks (else `<external>`) and drops frames found in the message tail; identifier-only function names on both sides | **F-59** verified 2026-11-17. **F-62** verified 2026-11-17 (`fix/offline-and-f62`): the web haystack includes the SDK's `(error: …)` rewrite; both sides keep frames only when `stack` starts with exactly the current header (web: V8 only, all linked errors). Accepted residual (security-reviewer): a header cut exactly at a line break after the first `.stack` read; no trigger, F-59 bounds. Open **F-63** (Low, web): the header's first line (names without `Error`) and multi-line names are not in the haystack; the linked-error cap can skip an SDK-reported error |
| T129 | Email budget | A signed-in attacker floods non-priority mail to the 60% cutoff, silently suppressing password resets for everyone until UTC midnight, below the 80% alert | D | Per-user invitation and reset caps; priority notices still go out; A6 `warning` now fires at the cutoff itself (`bulkCutoff`) | **F-60** verified 2026-11-17 (the alert rules themselves are still pending step 13) |
| T130 | CI / Sentry | The org token leaks, or a non-main workflow reads it, and forged maps or releases mislead triage | T | Environment secret limited to main; step env only; digest-pinned sentry-cli; `org:ci` scope; no artifacts | Holds (zizmor clean). 2026-11-17: the environment was auto-created without a policy by PR #19's CI; checked, with no exposure: the only deployment is from main (14:18Z), before the secret existed (15:11Z); main-only policy confirmed |
| T131 | Supply chain | The bundled server SDK is a devDependency, so its advisories are triaged as dev-only although it runs in production | T/I | Exact pins, 7-day release age, no install scripts, osv scans the whole lockfile; ADR-0008 triage rule; build.test.ts pins the bundled package set (`bundled-runtime-packages.json`) | **F-61** verified 2026-11-17 |
| T132 | Source maps | Maps or `sourceMappingURL` reach users (source exposure; maps would also defeat the hidden-maps design) | I | `hidden` maps; the Dockerfile moves maps out of `/public` and fails if any remain; image-smoke asserts 404 and no `sourceMappingURL` | Holds (the maps are public-repo code anyway) |
| T133 | Sentry config | A local process using the owner's Sentry CLI login (an agent session or malware) changes project settings (IP scrubbing, JS fetching, Allowed Domains) or deletes or loosens the alert rules, so data or alerts are silently lost | T/I | Narrow scopes (no `org:write`, no `event:admin`); org-level Security & Privacy still enforces scrubbing; `--dry-run` discipline; login expiry ~2026-12-15 | **Info (2026-11-17):** log out as soon as bootstrap step 13 is done; re-run the canary after any CLI write to project settings |

### 5.12 Pre-deploy pass (review 2026-11-17, `chore/pre-deploy`)
New artifacts and flows:
- A second image per commit, `migrate` (distroless, nonroot): it holds the compiled migrate CLI, pg, dbmate, migrations and roles.sql, and runs only as the `shoestring-migrate` job with `MIGRATOR_DATABASE_URL`. The app image holds nothing of `db/`.
- The owner ruled that the **GHCR packages (app, migrate, backup) are public** (2026-11-17). The deploy copies from them by digest without credentials.
  - Since 2026-11-24 any operator read of image *contents* (the deploy.md F-10 gate) also comes from public GHCR by `@digest`, never from Artifact Registry (AR internet egress is billed; billing-protection.md §5c). Same digest, same bytes; AR is read by the operator for metadata only.
- The runbooks now run roles.sql as the database owner from a repo checkout or `git show` (bootstrap 8, the deploy precondition, restore 5).
- `TRUST_PROXY_HOPS=1` is set on the service.

No new endpoint, role or data store.

| ID | Area | Threat | STRIDE | Mitigation | Status |
|---|---|---|---|---|---|
| T134 | Public images | Pulling a public image reveals a secret, config or code that the public repo doesn't | I | No secret build args (the auth token goes to `docker run -e`); build-stage ARGs and RUN lines aren't in the final history; `.env*`, `.git`, `.github`, `.claude`, `docs` and `infra` are dockerignored; only the `/out`, `/public` and `/migrate` assemblies reach a final stage; backend maps aren't served | Holds (checked on the built images 2026-11-17). Publish workflow checked 2026-11-17 (§5.13): main only, `packages: write` only on publish, no secret build args, `--provenance=false`, GitHub attestations |
| T135 | Migrate job | The migrator credential runs arbitrary code through a job override, or migrate logs leak the URL | E/I | Dedicated image (no admin or server code; overrides can't change the command); one secret; dbmate gets the URL through env; the CLI prints SQLSTATEs only; image-smoke greps every run for the passwords | Holds. Deployer rights over the job are unchanged (F-39) |
| T136 | Restore | roles.sql runs as `neondb_owner` from a wrong or unreviewed commit (empty `SERVING_SHA` means the index copy; any fetched branch; an `APP_RELEASE` env value the deployer can set) | T/E | The migrate job's verify block fails closed on a missing owner part | **F-64** fixed and verified 2026-11-17: `check_sha` (full SHA, on `origin/main`, file exists), the SHA of the revision taking 100% of traffic, pipefail, owner URL not exported and unset; porcelain checks in bootstrap and deploy |
| T137 | Client IP | `TRUST_PROXY_HOPS` measured on `run.app` but wrong for the domain mapping, or set high enough to trust a forged entry on the other public path | S/D | `TRUST_PROXY_HOPS=1` required and bounded 1–5 in production; hop-count trust function; no use of forwarded Host or Proto | **F-65** fixed in the runbook 2026-11-17 (mandatory 14a and 14b, stop on a mismatch); the measurement is still the F-08/V26 launch gate |

### 5.13 Image publish (review 2026-11-17, `feat/image-publish`)
New artifacts and flows:
- **The CI `publish` job** runs on a push to main only. It has `packages: write`, `id-token: write` and `attestations: write`, and no checkout.
  - It loads the image job's 1-day public artifact and refuses any image whose ID differs from the image job's outputs.
  - It pushes `sha-<sha>` for the app, migrate and backup images to public GHCR, then attests each digest through public-good Sigstore. The Rekor entries are permanent.
- **The backup image** (`Dockerfile.backup`: alpine pinned by digest, pg_dump 17, age, curl, uid 10001) is now built and published by CI. The owner deploys it separately (bootstrap 12g).
- **New trust boundary:** this is the first main-branch job that can mint a GitHub OIDC token. The WIF provider admits main-branch tokens; only the deployer binding requires the `production` environment.

| ID | Area | Threat | STRIDE | Mitigation | Status |
|---|---|---|---|---|---|
| T138 | Registry write | A PR, fork, manual run or repo code gets `packages: write` and pushes or re-points a `sha-<sha>` tag that the owner then deploys | T/E | Workflow default `permissions: {}`; publish only on push to main and not a fork; no checkout; SHA-pinned GitHub-owned actions; no `latest`; deploy by digest | Holds. **F-67** fixed and verified 2026-11-17 (mandatory verify, then copy `@digest`); add `--source-digest "$SHA"` (recommended) |
| T139 | Artifact handoff | Another job in the same run (a compromised npm dependency reading `ACTIONS_RUNTIME_TOKEN` from runner memory) replaces the images artifact | T | The image IDs come from image-job outputs; `docker load` checks diff_ids; publish refuses an ID mismatch; immutable artifact names | Holds (DoS only). Residual Info: dockerd parses the archive before the check |
| T140 | WIF | A main-branch job without the `production` environment (publish, or a future one) exchanges its OIDC token and reaches GCP through a broadened `principalSet` grant | E | The deployer binding is an exact subject with the environment | **F-66** fixed and verified 2026-11-17 (immutable-form subject, `environment=='production'` in the condition, no `principalSet`) |
| T141 | Backup image | A known OS CVE (openssl, libpq, curl, musl) persists in the deployed backup or app image | T/I | No listener; outbound TLS (`verify-full`) to fixed peers only; signed apk repos; digest-pinned base plus Dependabot | **F-68** (Low; follow-up after the first tester): rollout rule done (sre); the CI image scan is open (ci-engineer) |
| T142 | Public transparency log | Attestations disclose repo, workflow, run and digests permanently | I | All of it is already public (public repo, Actions and packages) | Info, accepted |

### 5.14 Checkbook mode (review 2026-12-08, `feat/checkbook`, ADR-0011)
New surface:
- **One new endpoint:** `PUT /budgets/{b}/transactions/{t}/settled` (`x-budget-role: member`, session `active`, CSRF, no re-auth, no Idempotency-Key, no `version`).
- **One new owner-only field:** `BudgetUpdate.checkbookEnabled`, through the existing `PATCH /budgets/{b}`.
- **A new derived Sensitive value:** `TransactionPage.runningBalances[].balanceCents`, computed by one SQL statement over the month's transactions, splits and plan entries.
- **The first exception to the versioning rule:** the `transactions` version trigger skips an UPDATE that changes only `settled_at`.
No new role, integration or trust boundary. Data flows stay inside TB-API ↔ TB-DB.

| ID | Area | Threat | STRIDE | Mitigation | Status |
|---|---|---|---|---|---|
| T143 | Version-trigger exception | A write path changes content columns together with `settled_at` and skips the version bump, so a co-member's stale edit silently overwrites it | T | The trigger's `WHEN` compares the whole row minus `settled_at` as jsonb, so any other column (including future ones, `updated_at`, `deleted_at` or a forged `version`) still bumps. `setTransactionSettled` writes only `settled_at`. Tested on raw SQL (db checkbook.test.ts "skips only updates that change settled_at and nothing else") | OK (verified 2026-12-08) |
| T144 | Running balance | The window query mixes in another budget's plan entries or splits | I | Every CTE filters by the scope's `budget_id` (`month_tx`, `expense_categories`, `planned`, and `s.budget_id` on splits). The cursor is MAC-bound to budget and filters; `after` and `limit` are bound parameters | OK (verified 2026-12-08: db isolation suite row and "running balances use only A's plan and splits") |
| T145 | Settle endpoint | A non-member settles or probes another budget's transaction, or settles a soft-deleted one | E/I | `requireMembership` → 404 for non-members; the DAL `UPDATE` is scoped by `budget_id` and `deleted_at IS NULL`, then `getTransaction` through the same scope → `NOT_FOUND` | OK (verified 2026-12-08: isolation suite, route tests) |
| T146 | Settle endpoint | Cross-site request ticks or unticks rows | T | Generic pipeline: exact Origin (or `Sec-Fetch-Site: same-origin`) plus `X-CSRF-Token` on every unsafe method with a session; per-IP global limit (300/min) and per-user writes limit (120/min) | OK |
| T147 | Settle endpoint | A co-member unticks rows (or ticks them while the mode is off) and leaves no trace: no `updated_by_user_id`, no version, no audit event | R | Accepted by design (ADR-0011, owner 2026-12-08). `settled_at` is Internal and has no effect on any total or balance; members can already edit and delete every transaction | Info, accepted |
| T148 | Logging / Sentry | `balanceCents`, amounts or the payee in the error toast reach logs or Sentry | I | Backend logs no bodies (F-07 serializer, fixed `RangeError` text in the int8 parser). Frontend: DOM and console breadcrumbs are off; fetch breadcrumbs keep method, path (UUIDs only) and status; the toast is DOM-only; unexpected API errors go through the F-06 allowlist | OK |
| T149 | CSP | The new React Aria Checkbox and Switch inject styles outside the two signed hashes | T | Checked on the shipped bundle (built after the last source edit): still exactly 3 `createElement('style')` sites (usePress, usePreventScroll, unused React precedence hoisting); react-aria-components unchanged at 1.22.1; no `style` props in the new UI | OK |

## 6. Cross-budget isolation review (every endpoint)
Rule under test: a caller who is not a member of budget B can neither read nor modify anything in B, nor learn that B exists. Every row assumes the contract's check order (errors.md): session, then CSRF, then validation, then membership (404), then role (403), then re-auth, then sub-resource lookup within the scope.

| Endpoint group | Foreign IDs the caller can supply | Leak or tamper vector checked | Result |
|---|---|---|---|
| `GET/PATCH/DELETE /budgets/{b}` | `b` | Non-member and deleted budget both return 404 | OK |
| `GET /budgets` | — | Must list only the caller's memberships (non-deleted) | OK (test) |
| `POST /budgets` (idempotent replay) | Idempotency-Key | Replay of a key whose budget has since been deleted must not return the deleted budget | OK in the DAL: replay goes through `requireMembership` (db test, 2026-11-13) |
| `/budgets/{b}/members`, `DELETE …/members/{u}` | `u` | `u` from another budget gives 404; member removing another member gives 403 | OK |
| `/budgets/{b}/invitations[/{i}]` | `i` | `i` must be looked up within `b`; revoking another budget's invitation gives 404 | OK (test) |
| `/me/invitations`, `…/{i}/accept`, `…/{i}/decline` | `i` | Email match; returns `budgetName` and inviter only for invitations addressed to me | OK (see §7) |
| `/budgets/{b}/categories[/{c}]` | `c` | `c` looked up within `b` | OK |
| `PUT …/months/{m}/plan/{c}` | `c` | Composite FK backstop; must answer 404 before the FK fires (a raw FK error is a 500 whose detail contains values: F-07) | OK (tests/ isolation suite 2026-11-16: A's `c` under B's path gives 404 and A is unchanged; F-18 verified) |
| `POST …/plan/copy-previous` | — | Source and target are both within `b` | OK |
| `GET …/summary` | — | Scoped aggregation | OK (test with two households) |
| `GET /budgets/{b}/transactions` | `categoryId`, `cursor` | Filter by a foreign category returns nothing; a cursor is meaningless outside its budget. Bind it anyway (MAC over budget and filters) so the error is deterministic | OK (tests/ 2026-11-16: a foreign `categoryId` returns an empty page; A's cursor on B gives 400 `query.cursor`) |
| `POST/PUT /budgets/{b}/transactions[/{t}]` | `t`, `splits[].categoryId` | Foreign category in a split: the error is **unspecified** (404? 400? FK 500?) | OK in the DAL: 400 `VALIDATION_FAILED` before any write; foreign `t` is 404 (isolation suite, 2026-11-13) |
| `PUT /budgets/{b}/transactions/{t}/settled` (ADR-0011) | `t` | Foreign, missing or soft-deleted `t` must be 404 and change nothing; no version, so no 409 oracle | OK (db isolation suite and route tests, 2026-12-08) |
| `GET /budgets/{b}/transactions` with `runningBalances` (ADR-0011) | `cursor` | The month window must use only `b`'s transactions, splits and plan entries | OK (db isolation test with identical plans in A and B, 2026-12-08) |
| `POST /me/export` | — | Must iterate memberships through `requireMembership` (not a raw join that could include deleted budgets or ex-memberships) | OK in the DAL: `requireMembership` for each budget (isolation suite, 2026-11-13) |
| `/me/sessions/{id}`, `/me/mfa/passkeys/{id}` | `id` | Other users' IDs give 404 | OK |
| Admin CLI, purge | — | Cross-budget by design; never exposed over HTTP | OK |

## 7. Invitation abuse review
**Sign-up invites** (owner CLI, emailed token):
- *Guessing:* 256-bit token, hashed, rate-limited preview. Not feasible.
- *Reuse:* consumed in the user-creating transaction; a partial unique index allows one open invite per email. OK.
- *Expiry:* 7 days; purged 7 days after expiry. OK.
- *Forwarding:* whoever holds the link can sign up **as the invited email**, so a forwarded link creates an account bound to the original address. That account can still only see budgets it is invited to. Acceptable.
- *Leakage:* fragment-only, but see F-06 (Sentry, history, click tracking).
- *Mistyped address:* the token goes to a stranger, who gets an empty account. Low. The owner can notice from the preview or the account list.

**Budget invitations** (no token; authorized by matching the verified email):
- *Guessing or forging the ID:* requires the caller's email to match, so the result is 404. OK.
- *Reuse:* only `pending` invitations can be accepted; one pending per (budget, email). OK.
- *Expiry:* 14 days, derived. OK.
- *Interaction with email change (architect's item 8):*
  - A user who changes their email from X to Y loses sight of invitations to X ("not transferred"). This is correct: the invitation was for X.
  - A user who changes their email **to** X (proving control through the confirmation token) gains invitations addressed to X. This is by design: control of the address is the authorization. The residual case is a shared mailbox (for example `family@`), where any existing user who can read it can claim the invitation. That is low risk, and **F-12** (notify the budget owner on acceptance) makes it visible.
  - The real interaction risk is **F-01**: a pending email-change token survives the victim's recovery actions. Invitations themselves are not the prize there: an attacker who completes the change sees only invitations addressed to the new, attacker-controlled address. The harm is that the attacker takes over the account, including its existing memberships.
  - *Revision 2:* confirm now needs the requester's session, and the old address gets a 24 h cancel/revert link. A user who changes email to X and then reverts to the old address via the cancel link loses any invitations to X they had not yet accepted. That is harmless. The open flaw is the cancel-token chain (F-33).
- *Enumeration:* identical response and 1 s padding (F-22 caveat). The `accepted`/`declined` status later reveals that an account exists, but only after the invitee chooses to act. Acceptable.
- *Flooding:* bounded by the per-budget and per-user limits, but `MyInvitationList.maxItems: 50` is below the reachable count (F-31).
- *Persistence by a compromised session:* F-13.

## 8. Account deletion and purge review
- **Request:** blocked by `OWNS_SHARED_BUDGET`; revokes pending invitations on owned budgets and all sessions. Gap: it does not lock the owned budgets against a concurrent acceptance (**F-25**). Gap: it does not invalidate open `user_tokens` (a pending email change could still be confirmed during the grace period: **F-01**).
- **Grace period:** sign-in allowed, with a restricted endpoint set (`x-pending-deletion-allowed`). The user still appears in co-members' member lists for 30 days. Acceptable; say so in the privacy notice.
- **Purge, step 1:** deletes owned budgets, then the user. CASCADE removes sessions, MFA, tokens, memberships, idempotency keys and **security_events** (the audit trail goes with the user: acceptable for privacy; incident data should be exported before a purge if an investigation is open). `SET NULL` keeps **content the user authored in other people's budgets** (payees, memos and amounts stay, unattributed). This is correct for the household, but it **must be stated in the privacy notice**. The purge must re-check "no other members" before deleting a budget (F-25).
- **Purge, steps 2–4:** time-based and idempotent. After a restore, rerunning the purge correctly re-deletes anything whose time has passed. It does **not** re-apply event-based changes (revocations, removals, password or MFA changes): **F-11**.
- **Revision 2:**
  - Deletion requests and acceptance now lock the budget rows, and the purge re-checks and fails loudly (F-25 fixed).
  - Ownership transfer gives an owner of a shared budget a way out before deleting their account (ADR-0010).
  - The two checks still disagree about **soft-deleted** shared budgets. Such a budget, owned by a pending-deletion user, cannot be restored by anyone and makes the purge fail daily until it is hard-deleted (F-35).
  - After a restore from backup, `revoke-sessions --all --notify-restore` and then `purge` run before traffic reopens (F-11 fixed). Cancel tokens should be deleted too (F-11 note).
- **Residual copies:** backups (35 days), email-provider logs, Sentry (opaque IDs only, if F-07 is fixed), host request logs (IP and UA), and Neon history or branches (T79). These are stated as 30 + 35 days in data-model.md; the third-party retention periods belong in the privacy notice.

## 9. Open risks
Accepted risks need the owner's sign-off and a date. "Proposed" risks are ones this review believes are reasonable to accept but which **have not been signed off yet**. They are listed for the owner's decision.

| ID | Risk | Why it exists | Mitigations in place | Status |
|---|---|---|---|---|
| **R-1** | **MFA is optional for every user, including the owner's own app account and owners of shared budgets.** A phished, reused or guessed password gives full access to that user's budgets: export, and for owners, sharing (re-auth is password-only without MFA), ownership transfer and budget deletion. Re-auth protects against cookie theft, not against password compromise. | Owner chose beta friction over the security-reviewer's recommendation (meetings 1 and 8; ADR-0003). **Reconfirmed by OD-1** (mvp-planning/10), again against the recommendation to require MFA for owners who share. | Invite-only sign-up; argon2id; HIBP plus the fallback list; login limits and the per-user MFA failure budget; re-auth for sensitive actions including invitations and transfer (F-13); 90-day session cap; revocable device list; priority notification emails for new sign-ins and every security or sharing change (F-12; on every sign-in, F-34 fixed); email-change cancel/revert link (F-01; chain closed, F-33 fixed); self-service budget restore (ADR-0010); admin powers only as Cloud Run jobs; once enabled, MFA is never bypassed by email reset. | **Accepted, owner sign-off 2026-11-12; reconfirmed under OD-1 (mvp-planning/10, 2026-11-12).** The acceptance relies on the F-12/F-13 mitigations; F-33 and F-34 are fixed in the contract (2026-11-13). Revisit before any wider beta (ADR-0003). |
| R-2 | Up to 24 hours of data can be lost in a restore (RPO 24 h on free tiers). | $0 constraint. | Nightly encrypted dumps plus any Neon restore window (V8); restore drill before launch, including the post-restore revocation steps. | Accepted, owner sign-off 2026-11-12 (mvp-planning README) |
| R-3 | A stolen session cookie stays valid for **up to 90 days** if it is used at least once every 30 days. | Long phone sessions (owner decision). | **90-day absolute cap (OD-2)** enforced by DB `CHECK`s; device list; revoke-others; password change revokes others; owner `revoke-sessions`; new-sign-in notice (F-34). | **Reduced by OD-2 (owner, 2026-11-12):** 90-day cap on top of the 30-day sliding expiry. The residual (≤ 90 days) is inherent to the decision |
| R-4 | Co-members are fully trusted. Any member can alter or soft-delete all transactions and plans and export everything, including other members' entries and display names. There is no per-transaction undo, and content a user entered in someone else's budget survives their own account purge. | Owner decision: "owner + equal members" (meeting 1). | `updated_by_user_id`; soft delete for 30 days; optimistic versions; budget-level self-service restore by the owner (ADR-0010). | **Accepted, owner sign-off 2026-11-12 (OD-7)** |
| R-5 | Third parties see PII. Resend sees addresses, names in invitation emails, and live one-time links until they expire. Cloud Run request logs hold client IP, raw UA and URLs for 30 days. HIBP sees a 20-bit hash prefix and the server IP. Sentry sees opaque user and request IDs, route templates, error types and frames, the User-Agent, and CSP report document URLs without fragments (IP storage off, `infer_ip: never`, verified 2026-11-17). Neon holds all data. Cloudflare sees DNS only, or all traffic if the proxy fallback is used. | $0 free-tier services. | No financial data in email, logs or Sentry; short token expiries; tracking off (F-06); Sentry IP storage off (F-07); no sensitive values in URLs; Cloud Run request logs are **excluded** from `_Default` (bootstrap step 4, billing-protection §6), so client IP and raw UA are not kept by our logging. | **Accepted, owner sign-off 2026-11-12 (OD-7)**; list in the privacy notice |
| R-6 | Client IPs are retained in `security_events.ip` for 90 days, and in `security-events` command output in Cloud Logging for 30 days. | Incident response (account-takeover investigation). | PII class; purged at 90 days; deleted on account purge; command output only when the owner runs it. | **Accepted, owner sign-off 2026-11-12 (OD-7)**; covers deviation 6 |
| R-7 | No Postgres RLS. Tenant isolation rests on `BudgetScope`, composite FKs and generated tests. | ADR-0006 (accepted by the owner 2026-11-12). | Branded scope; composite FKs; Semgrep rules; startup route check; two-household isolation suite (F-18 written into ADR-0006 and auth.md §12). Deleted-budget routes need their own scope (F-36). | Accepted with ADR-0006 (2026-11-12), **conditional on F-18 being implemented and passing in `make audit`**. Progress 2026-11-13: DAL parts done (scope assertions, composite FKs, body-ID 400, scoped replay and export, isolation suite with a coverage check, Semgrep cast bans). Still open: F-41 (scope minting and relative imports), the backend startup route check, the cursor MAC |
| R-8 | A single human reviewer; agents carry most of the review load. | Team shape. | `make audit` in CI, branch protection, required checks, security review per diff. | **Accepted, owner sign-off 2026-11-12 (OD-7)** |
| R-9 | Whether the FTC Safeguards Rule (GLBA) or state privacy laws apply has not been assessed by a lawyer. | Out of scope for agents. | US-only free friends-and-family beta, privacy notice, data minimization. | **Accepted as unassessed, owner 2026-11-12 (OD-8)**; revisit before any wider launch |
| R-10 | Denial of wallet: a request flood could cost a few dollars, up to the low tens, before the Cloud Billing spend cap acts (billing data lags). | $0 constraint with a card on file; no free platform rate limiting on Cloud Run (ADR-0007 R1). | Max 2 instances, concurrency 20, argon2 semaphore, app rate limits, Host check blocks `run.app`, spend cap plus a $0.01 alert; Cloudflare proxy as a fallback. V0 (cap behaviour) is still to be verified. | **Accepted, owner sign-off 2026-11-12 (OD-7; ADR-0007 R1)** |
| R-11 | For 24 h after an email change, whoever controls the **old** mailbox can revert it. That includes an attacker in a mailbox the user is moving away from; the attacker can then reset the password if the user has no MFA. | Deviation 2: the revert is the only way back for a phished user (F-01). | All sessions revoked on revert; notices to both addresses (F-33 item 3); one email change per 24 h (F-33 item 2); MFA (when enabled) still guards the password reset. | **Accepted, owner sign-off 2026-11-13** (auth.md §9) |
| R-12 | Admin-command target emails stay in the private project in two places (measured 2026-11-23): Cloud Run job execution records, which keep args with no time limit until the job has 1,000 newer executions; and the System Event audit entry written for each finished execution (`protoPayload.response` holds the container args), in `_Required`: 400 days, locked, cannot be shortened or deleted. `RunJob` is a Data Access event (off), so Admin Activity holds no args. That outlives the 30 + 35-day deletion promise. | Deviation 3: Cloud Run jobs take arguments; there is no stdin. | Owner-only project with phishing-resistant MFA (F-03); command output never repeats the email. | **Accepted, owner sign-off 2026-11-13:** target emails stay in GCP job records and audit logs, disclosed in the privacy notice. **Updated 2026-11-23:** owner ruled no cleanup; the notice (C14.6, not yet written) says "at least 400 days, no fixed end date" |

## 10. Change log
| Date | Version | Change |
|---|---|---|
| 2026-11-12 | v1 | First full model from the MVP contract review: assets, boundaries, STRIDE for J1–J7, admin CLI, test hooks, backups, CI and third parties; isolation, invitation and purge reviews; open risks R-1 to R-10. |
| 2026-11-13 | v2 | Re-review of contract revision 2. Hosting fixed as Cloud Run + Neon + Cloudflare DNS + Resend. New threats T80–T92 (email-change cancel/revert, ownership transfer, self-service restore, admin jobs, backup workflow, email budget). Owner rulings recorded: R-1 reconfirmed (OD-1); R-3 reduced to a 90-day cap (OD-2); R-4, R-5, R-6, R-8 and R-10 accepted (OD-7, 2026-11-12); R-9 accepted as unassessed (OD-8). New proposed risks R-11 and R-12. New findings F-33 to F-36. |
| 2026-11-13 | v2.1 | Clearance pass: F-33 and F-34 confirmed in the contract text, so the contracts are cleared for owner approval. R-11 and R-12 accepted by the owner (2026-11-13). Backups moved to a Cloud Run job (T90 resolved). `APP_KEYRING` replaces the two app keys (F-24 note). New Low F-37 (restore vs `BudgetList` bound). |
| 2026-11-13 | v2.2 | Ops review of the sre runbooks and the backup job: T93–T100; R-5 reduced (request logs excluded); new F-38 to F-40; F-03 checklist gap (blocking for the ops PR); Cloudflare fallback sign-off criteria (§11). |
| 2026-11-13 | v2.3 | First code review (data layer, `feat/db-data-layer`): §5.6 T101–T106; §6 rows for idempotent replay, split category IDs and export resolved in the DAL; R-7 progress noted; F-25, F-26 and F-35 verified; new F-41 (Medium) and F-42 to F-44 (Low); three data-engineer deviations accepted. |
| 2026-11-14 | v2.4 | Backend code review (`feat/backend-api`): §5.7 T107–T112; new F-45 (Medium) and F-46 to F-48 (Low); the email-budget constant-key deviation is accepted; the `acceptInvitation` owner-status race is assessed as not exploitable (serialized by the budget row lock). |
| 2026-11-14 | v2.5 | Final pass before the PR: F-45 to F-48 fixed and verified; F-10 verified at image level; new T113 / F-49 (Low, deferred by the owner). |
| 2026-11-14 | v2.6 | Frontend code review (`feat/frontend`, 371b77c): §5.8 T114–T120; TB-DEV expanded (Cache Storage shell, localStorage, clipboard, blob downloads); CSP two-hash `style-src` signed off; F-32 implemented; new F-50 to F-54 (Low); PR #6 throttle refunds checked against F-45 (no weakening). |
| 2026-11-16 | v2.7 | Test-suite review (`feat/test-suite`, 52a556a plus the Phase B tree): §5.9 T121–T124. F-01, F-18, F-23, F-33, F-34 and F-36 verified by tests. §6 plan and cursor rows resolved. T41/F-32 e2e present but the bfcache path is unproven. New F-55 and F-56 (Low). BUG-1 (GET bodies ignored) ruled not a security issue. |
| 2026-11-16 | v2.8 | Pre-launch hardening review (`fix/pre-launch-hardening`, PR #14; follow-up: F-58 notice fixed, CodeQL #6 ruled Info): §5.10 T125–T126. F-51, F-52, F-53 and F-54 closed; F-08 (V26 still open), F-09 (app), F-21 and F-22 verified by integration tests; F-32, F-55 and F-56 verified from #13. New F-57 (Medium, fixed in the PR) and F-58 (Low; notice fixed in the PR, counters owner-deferred). TB-DEV, T20, T28, T39, T40, T41, T117–T119, T122 and T124 updated. |
| 2026-11-16 | v2.9 | F-49 fix review (`fix/f49-restore-race`): T113 resolved; lock-order reasoning and the data-engineer's status-read sweep confirmed; `lockBudget` stale-role note (Info). |
| 2026-11-17 | v3.0 | Sentry integration review (`feat/sentry`): §5.11 T127–T132; TB6 and the Sentry token asset rewritten; T73 and T74 updated (owner's spike-protection-only ruling); R-5 detail. F-50 closed; the Sentry halves of F-06 and F-07, the Sentry parts of F-23 and the F-09 alert code verified. `SAFE_MESSAGES` signed off. New F-59, F-60 and F-61 (Low). |
| 2026-11-17 | v3.1 | Sentry follow-ups review (`fix/sentry-followups`): F-59, F-60 and F-61 verified; T128–T131 updated; new T133 (Sentry CLI login on the owner's Mac) and its §2.2 asset row; §5.11 A6 thresholds updated to 60%/100%. New F-62 (Low, F-59 residuals). CodeQL alerts #1–#4 triaged as not real (FINDINGS). |
| 2026-11-17 | v3.2 | Offline and F-62 review (`fix/offline-and-f62`): F-62 verified with an accepted residual; TB6 and T128 updated; new F-63 (Low, web). "Online to save" (mutations `networkMode: "always"`, offline states) adds no endpoint, data flow, storage or trust boundary: no queued writes remain, retries reuse the Idempotency-Key under T8's existing controls. |
| 2026-11-17 | v3.3 | Pre-deploy pass (`chore/pre-deploy`): §5.12 T134–T137 (separate migrate image, public GHCR packages per the owner's ruling, owner-run roles.sql, `TRUST_PROXY_HOPS`). F-43 closed (T103); F-47 still closed; F-10 post-deploy probes and the F-44 owner runs are now in the runbooks. New F-64 and F-65 (Low, sre). |
| 2026-11-17 | v3.4 | Image publish review (`feat/image-publish`): §5.13 T138–T142 (the publish job, the artifact handoff, WIF and the first main-branch OIDC token, the backup image, Rekor); T134 updated. New F-66 and F-67 (Low, sre) and F-68 (Low, ci-engineer and sre; follow-up). Same day: F-66 and F-67 fixed and verified; the F-68 sre half done. |
| 2026-11-23 | v3.5 | Measured audit-log facts (`fix/v34-execution-provenance`): R-12, T88 and the data inventory corrected. Admin args live in execution records (no time limit) and System Event audit entries (400 days, locked), not Admin Activity; owner ruled no cleanup; privacy notice wording "at least 400 days, no fixed end date" (C14.6). Reviewed the restore.md step 2 provenance check (System Event creator + succeededCount) for F-39. |
| 2026-11-24 | v3.6 | `fix/deploy-check-ghcr-egress`: the F-10 gate exports the deployed digest from public GHCR instead of AR (§5.12 note). No new endpoint, role or trust boundary. New F-71 (Low, sre, pre-existing): the gate ignores the export's exit status. |
| 2026-12-08 | v3.7 | Checkbook mode review (`feat/checkbook`, ADR-0011): §5.14 T143–T149; §6 rows for the settle endpoint and running balances; §2.1 rows for running balances (Sensitive, derived) and `settled_at` / `checkbook_enabled` (Internal). New endpoint and the first versioning exception; no new role, integration or trust boundary. No new findings. |

## 11. Cloudflare proxy fallback: sign-off criteria (security-reviewer is the gate)
The owner ruling (2026-11-13) says neither variant in infra/hosting-evaluation.md §3a is switched on without a recorded security-reviewer review. That review checks the following and records the result here.

1. **Third party with plaintext access.** Cloudflare terminates TLS and sees cookies and financial data. The owner must accept this as an extension of R-5 (dated) before the switch.
2. **Client IP.** `CF-Connecting-IP` is trusted only when the origin-auth header (secret `shoestring-origin-auth`, compared in constant time) is present. Without it, the request is treated as an unknown client under the global limit, or rejected. The hop count for the variant has been measured (as in V26), and the forged-header test passes.
3. **Host check.**
   - P1 keeps `Host: shoestring.<domain>`.
   - P2 (Worker to `run.app`) arrives with the `run.app` Host, so the backend change must accept that Host **only** together with a valid origin-auth header. Plain `run.app` requests stay rejected.
   - Email links still come only from `APP_ORIGIN`.
4. **Cloudflare features off:** Rocket Loader, Email Obfuscation, Web Analytics injection, Zaraz and Bot Fight Mode. A Cache Rule bypasses `/api/*`. The production CSP and header smoke test passes through the proxy, and e2e shows no `securitypolicyviolation`.
5. **Cookies and HSTS:** `__Host-ss_sid` is unchanged (no Domain attribute added by any rule), and HSTS comes from the app. SSL mode is Full (strict).
6. **Worker code (P2):** reviewed like application code; no logging of bodies, headers or cookies; no caching.
7. **Rate-limit rule (if used):** it does not block the PWA's normal API pattern.
8. **Rollback:** switching the record back to DNS-only is documented and tested.
