# Next Session TODO

## Current state (updated 2026-12-09: keep-alive re-decided — stay on the free tier; scheduled uptime reality measured)

- **2026-12-09: keep-alive RE-DECIDED (stay on the free tier), now with a
  harder constraint.** The Render URL was already sent to a prospective
  employer, so moving the frontend to Netlify (CDN hosting, no cold starts,
  $0) is rejected — the URL must not change. Measured the same day: GitHub
  scheduled runs land only ~2×/day (gaps 6–14 h across Dec 6–8) instead of
  the planned 48, so the 30-min keep-alive is effectively nil — the
  workflow's real jobs are outage detection (failure emails) and the
  Supabase keep-alive, and it fulfils both. Live cold starts: backend
  77.3 s; frontend 0.18 s warm right after a visit. Render Starter remains
  deferred. The cheap mitigation was then requested and documented the
  same day (docs/DEPLOYMENT_RENDER.md §5.1): an external cron-job.org ping
  on the FRONTEND only every ~30 min (~360 h/month, fits the 750 h budget
  with headroom, URL unchanged) makes ~half of the visits load instantly;
  the job was CREATED by the user the same day in the cron-job.org
  dashboard — watch its execution history over the next days: green every
  30 min is the proof, an occasional red timeout is just a deep cold
  start outliving the ping and is harmless.
- **2026-12-09 (same day, after the frontend pinger went live): backend
  keep-alive ping added to the plan.** The frontend-only pinger leaves
  every API interaction cold — the measured pain is the backend's ~77 s
  cold start on the visitor's first API call. A second cron-job.org job
  pings `GET /readyz` hourly (public, response carries no secrets; each
  hit touches Postgres → doubles as the Supabase keep-alive). Budget:
  ~360 (frontend) + ~180 (backend) = ~540 of the 750 shared
  instance-hours per month, leaving ~210 h for konfequem-backend. The
  backend job was CREATED by the user the same day (settings in
  docs/DEPLOYMENT_RENDER.md §5.1); its history reading red
  "Failed (timeout)" on every hourly ping is expected by design — the
  30 s timeout cap is outlived by the ~77 s cold boot, but each hit
  still wakes the service.
- **Deploy gap: the 2026-11-29 17:19 UTC deploy of `d3e437f` FAILED**
  (build ok, Render "Port scan timeout"; user-provided log) — production
  still serves the previous deployment, functionally identical (the diff
  is docs-only). Syncing prod to `main` needs one click: Manual Deploy →
  Deploy latest commit. If port-scan timeouts recur, consider pinning
  `NODE_VERSION` (Render auto-picked Node 26.13.1 against engines
  `>=22.13.0`).
- **Uptime workflow frontend step FIXED (2026-11-29, `c6d1c47`).** Every
  scheduled run was dying at the single-attempt frontend ping: runs land
  hours apart (GitHub's cron scheduler delays the 30-minute schedule), so
  the Render Free frontend is always spun down and its deep cold start
  (~50 s measured live) outlived `--max-time 60` — 5/5 scheduled runs
  failed on 2026-11-28/29. Worse, the backend liveness/readiness steps
  never fired at all, losing the Postgres keep-alive that prevents the
  Supabase auto-pause (the 2026-11-10 → 2026-11-28 incident). The step now
  retries like the backend steps (3 attempts, `--max-time 120`, 30 s
  backoff); verified green via `workflow_dispatch` (run 46287166408,
  1m18s, frontend cold start absorbed). Watch the next scheduled run(s)
  to confirm the recurring path.
- **Retention sweep observability FIXED (2026-11-29).** Production logs
  (17:01–17:10 UTC window) showed the sweep armed at every boot
  (`Demo retention enabled` — `DEMO_RETENTION_DAYS` valid) but never
  speaking: `sweep()` logged only when it purged ≥1 account, so a
  zero-purge run was indistinguishable from a missed tick. The 17:06 UTC
  boot-sweep ran silent → nothing eligible (most plausibly: the accounts
  from the 2026-11-06 smoke crossed the 14-day cutoff on 2026-11-20,
  during the Supabase downtime, and were purged by the first healthy
  boot sweeps on 2026-11-28 — inference, not observed). Compounding it,
  EVERY push to `main` redeploys the backend and resets the 24h
  `setInterval`, so the recurring tick rarely fires at all. The sweep now
  logs every completed run (`Retention sweep: N eligible, M purged`).
  Verifying the recurring path takes a ≥24h deploy freeze: one sweep
  line ~60 s after this deploy's boot, the next ~24 h later.
- **Extraction display finding FIXED (2026-11-28, `bf62bd1`, main
  `e95da1e`; merged without codex/PR by lead decision — CI runs on the
  main push too).** Root cause: `GET /documents/:id` renamed the item's
  `line_total` to `total_price` on the wire and dropped `unit`, while the
  frontend `InvoiceItemDto` reads `line_total`/`unit` — the values were
  stored correctly the whole time; quantity/unit_price/invoice total
  rendered only because their keys happened to match. Item keys now mirror
  the entity columns; a repository-mocked contract test pins the exact
  per-item key set. **Acceptance CONFIRMED on the deployed demo
  (2026-11-28, user-verified)**: a fresh sample renders `€960.00`,
  `€1,260.00`, `€440.00` with `Std.` units. Two follow-up UI nits from the
  same session, also fixed on `main` (`88fab5a`, frontend-only, tsc +
  eslint + `next build` green): the header status badge could sit
  off-center while processing (title falls back to the long demo filename
  until extraction completes; `leading-none` on the h1 keeps the badge on
  the glyphs' visual center in every state) and the Line Items grand total
  dropped its serif `text-lg` styling to match the table's numeric cells.
  New backend test baseline: **27 suites / 234 tests** on a clean throwaway DB
  (the older 215/24 figure is stale). The finding has NO audit ID — never
  label it DD-5 (that ID belongs to the smoke finding).
- **DD-5 FIXED (2026-11-28, `032e6a5`)** — every JSON parse in
  `scripts/smoke-demo.mjs` goes through `readJson()`, which fails labeled
  (step, status, body snippet) on non-JSON 2xx bodies; `node --check`
  green, happy-path parsing unchanged.
- **Keep-alive DECIDED: stay as is.** Render dashboard (Billing → Monthly
  Included Usage): 750 free instance-hours/month shared by THREE active
  services (doclos-frontend, doclos-backend, konfequem-backend); burn
  ≈ 23.3 h/day = both doclos services at ~50% duty-cycle from the 30-min
  GH pings; 630.13/750 on Nov 28 → month ends ≈ 698, fits. 750 h ≈ exactly
  ONE service awake 24/7, so an external 5-min pinger (backend-only
  ~720 h) leaves zero budget for any frontend monitoring — rejected. The
  GH 30-min cadence already keeps `/readyz` hitting Postgres twice an hour
  (Supabase auto-pause stays solved). The real cold-start fix is upgrading
  the backend to Starter (~$7/mo) — revisit only if cold starts bother
  visitors.
- **All compromised secrets are rotated (2026-11-28) — see
  `docs/SECRETS_ROTATION.md` rotation log.** JWT, GLM (international Z.ai,
  Standard API key), R2 keys and the Supabase DB password are dead-and-
  replaced; every leaked value from the pre-2026-09-22 history is now
  unusable. Verified live: auth, full synthetic pipeline (`parsed`), R2
  read (presigned + streamed) and write (fresh-account upload), `/readyz`
  all-ok. Upstash Redis deliberately skipped (never leaked).
- Public demo hardening merged into `main`; PRs #1–#14 all merged.
  The MF wave (2026-11-28, `docs/archive/MVP_FOLLOWUP_AUDIT.md`) is closed:
  MF-1 — the duplicate-registration race returns the uniform PD-A4 body
  instead of 500 (4b68990); MF-2 — the scheduled uptime smoke
  (`.github/workflows/uptime.yml`) is live on `main`, first
  `workflow_dispatch` run green in 45 s (46086432840). The same day the
  deployed backend went down because the Supabase free-tier project
  auto-paused after ~a week idle (`tenant/user not found` at the pooler);
  it was restored from the Supabase dashboard and the backend
  self-recovered — `/healthz` and `/readyz` green.
  - #3 (`fix/account-deletion-fk-order`, fe1abe5): DD-3 — account deletion /
    retention clears `documents."invoiceId"` before deleting invoices.
  - #4 (`fix/smoke-reset-json-body`, e12de1a): smoke script reads JSON bodies
    explicitly in the delete-path assertions.
  - #5 (`fix/rls-internal-tables`, a766e97): RLS-1 — row-level security
    enabled on `refresh_sessions` and `pending_storage_deletions`.
  - #6 (`work/verify-dd3-smoke-fixes`, merge c1534db): DD-4 (`a910a3d`) — the
    smoke journey covers `DELETE /account` against a tenant still holding a
    processed, invoice-linked sample; DD-6 (`a242cfa`) — post-deletion 401s
    are proven with a pinned, proven-live pre-deletion cookie copy. Backend
    untouched by both.
  - #9 (`fix/rls-2-clean-db-rls`, 6f35c21, merge 98126f5): RLS-2 — the
    migration chain now ENABLEs row-level security on EVERY public base
    table (idempotent, same role preflight, no policies, no grants,
    deliberately irreversible `down()`). Closes the clean-replay gap: a
    fresh database used to end with RLS on only 2 of 11 public tables — the
    other 9 were reachable through the Supabase Data API (PostgREST, anon
    key) subject to grants alone; the full lockdown existed only where the
    one-off `enable-rls.cjs` had been run. The CI `migrations` job now
    asserts the property (zero public tables without RLS) after a clean
    double migrate.
  - #11 (`fix/retention-null-last-login`, merge b3472e1): PD-D4 — the
    retention sweep also selects never-logged-in accounts (`last_login`
    NULL ages from `created_at`); deployed, production result below.
- `main` = `d3e437f` (2026-11-29: docs — verification plan, uptime retry
  and retention-sweep records; before that `88fab5a` 2026-11-28:
  extraction display fix + DD-5 merged --no-ff from
  `work/detail-items-dd5`, docs closure, then the two UI fixes — all
  direct-to-main without PRs per the lead's session decision: CI triggers
  on the main push, so small verified fixes skip the PR page; PRs remain
  for multi-finding waves). Both deploys verified live
  post-push: `/readyz` all-ok, frontend 200 with redirect chain.
- **Deployed smoke PASSED (2026-11-06, main c1534db; last confirmed
  deployed run before RLS-2 reached production)** against
  `https://doclos-frontend.onrender.com`:
  - `/healthz` and `/readyz` green; postgres, redis, storage all `ok`.
  - Registration + login of two isolated users, tenant isolation, GLM
    pipeline, R2 download and Excel export — green.
  - Account deletion (DD-3 path): `DELETE /account` against a tenant still
    holding a processed, invoice-linked sample → 200; the pinned
    pre-deletion cookies answered 200 on refresh and API before the deletion
    and 401 on both after it (DD-6 proof live).
  - The surviving user processed their own sample through the pipeline;
    per-document delete, idempotent reset, quota-survives-deletion, logout
    and revoked-session rejection — green.
- Deployed environment (confirmed):
  - Render backend runs from `main`; frontend live at
    `https://doclos-frontend.onrender.com`.
  - The RLS migration `EnableRlsOnInternalTables` (1793923200000) was applied
    to the Supabase production database via `pnpm db:migrate`; the Supabase
    Advisor warnings for `refresh_sessions` and `pending_storage_deletions`
    are gone.
  - RLS-2 deployed (PR #9, 2026-11-07): `EnableRlsOnAllPublicTables`
    (1794806400000) was applied manually with `pnpm db:migrate` after merge;
    the backend is on Render Free and has no pre-deploy command.
    ALL 11 public tables now have row-level security enabled
    (`relrowsecurity = true`, `relforcerowsecurity = false` — intentional:
    the app connects as the owning/BYPASSRLS role and never uses the Data
    API), with zero policies and no grant changes. Supabase Advisor is
    clean — no `rls_disabled_in_public` warnings remain.
  - PD-D4 deployed (PR #11, merge b3472e1; production check 2026-11-10):
    `DEMO_RETENTION_DAYS=14`. The first sweep after the backend start
    purged 10 inactive accounts and successfully deleted 2 linked R2
    files; the observed log fragment contained no errors. Only this
    post-startup run is confirmed — see "Not verified".
  - Supabase, Upstash Redis, Cloudflare R2 and Z.ai Standard API configured.
- The local `codex_audit` file stays untracked and out of commits.

## Verified locally (2026-11-06, before the merge)

On `work/verify-dd3-smoke-fixes`:

- Backend `tsc --noEmit`, eslint, `nest build`: green (run before the RLS-1
  merge; `tsc --noEmit` re-run green after the rebase, see below).
- Jest with `TEST_DATABASE_URL` against a throwaway local Postgres (clean DB,
  migrations applied by the suites):
  - **195/195 tests, 22 suites** (11 integration) — the original run on this
    branch **before** the RLS-1 merge/rebase.
  - **205/205 tests, 23 suites** — re-run on this branch (597dd3f tree)
    **after** the rebase onto e7960ed, so the RLS migration spec is included;
    `tsc --noEmit` green in the same run.
- DD-3 regression proof: with the fix reverted in the working tree (not
  committed), 4/5 account-deletion integration tests fail with the production
  error verbatim (23503 on `FK_998c6b9d2d3f298243299a14d72`); with the fix,
  green again.
- DD-4 smoke coverage (commit a910a3d): `node --check` green; every asserted
  status/response shape checked statically against the current backend
  contract — `AccountController` answers 200
  `{ message, storage_objects_queued }`; `JwtStrategy.validate()` and
  `refreshTokens()` both 401 once the user and its refresh sessions are gone;
  the script's cookie jar already echoes the CSRF header on state-changing
  calls; a single run stays within the sample/registration rate budgets (2 of
  2/h/IP sample posts; second run within an hour already trips registration,
  unchanged).
- DD-6 hardening (commit a242cfa): `node --check` green; the control pairs
  verified statically — live-session refresh → 200 (rotation), the pinned
  copy → 200 on `GET /documents` pre-deletion, → 401 on refresh and API
  post-deletion via `callWithCookies()` (never absorbs responses).

On `fix/rls-internal-tables` (a766e97, pre-merge, recorded in the RLS-1
report — not attributed to this branch):

- **205/205 tests, 23 suites** incl. integration, plus clean-DB double
  migrate, revert scope, restricted-role refusal and a live boot check.

On `fix/rls-2-clean-db-rls` (6f35c21, pre-merge):

- **215/215 tests, 24 suites** incl. integration (205 prior + 10 new unit
  checks pinning the RLS-2 SQL contract); `tsc --noEmit` and eslint green.
- Disposable Postgres 16: clean replay → RLS on **11/11** public tables
  (double migrate, second pass no-op); replaying the same migration on a
  script-protected (production-like) database → no-op, state unchanged;
  forced `migration:revert` on the protected DB throws before any DDL and
  leaves RLS 11/11 with the migrations ledger intact; grants untouched (77
  `role_table_grants` rows before/after).

## Not verified (do not assume)

- **Retention sweeps: boot-path verified, interval tick not.** Boot
  sweeps are observed in production (2026-11-10 purge run; 2026-12-09
  zero-purge runs on two consecutive deploys — see the checklist above).
  The literal 24-hour `setInterval` tick has never fired on the free
  tier — every deploy or GH ping cold-boot resets the timer — and cannot
  be observed there by design; do not claim the 24h recurrence runs.
- The earlier "full deployed smoke passed" note predates the smoke-script
  fix: its delete/reset assertions were unreliable, and before 2026-11-06 the
  smoke had never called `DELETE /account` — consistent with DD-3 surfacing
  in the production logs only after that earlier run. The 2026-11-06 run
  above is the first one with correct assertions and account-deletion
  coverage.

## Open findings (reported, not fixed — audit-first)

- ~~DD-5 (Low, `scripts/smoke-demo.mjs`)~~ — FIXED 2026-11-28 (`032e6a5`,
  merged in `e95da1e`); see `docs/archive/DEMO_DELETE_AUDIT.md`. The DD wave has no
  open findings left.

## Next session

- [x] **Extraction display acceptance CONFIRMED (2026-11-28, user-verified
      on the deployed demo):** the key-mismatch fix (`bf62bd1`) renders
      `960,00` / `Std.` correctly — see the Current state block; the
      checkbox here was stale.
- [x] **Keep-alive (decided 2026-11-28): stay as is** — see the Current
      state block for the instance-hours math (750 h ≈ one always-awake
      service; external pinger rejected; the Starter upgrade remains the
      real cold-start fix).
- [x] TODO-1 (fixed by the forgot-password wave, MERGED 2026-12-09 as main
      `47dface`; branch deleted; migration applied to prod Supabase via
      `pnpm db:migrate` the same day — table + RLS live): the login form
      now has a "forgot password" path — env-gated SMTP mail (Gmail app
      password) with single-use reset tokens; with SMTP unset the endpoint
      still answers 200 and no email is sent (feature off).
- [x] **DIAGNOSIS CLOSED 2026-12-19: the reset email never leaves Render —
      outbound SMTP from the Render Free container is blocked; the app code
      is healthy end to end.** Evidence: fresh boot 04:39 UTC; POST
      04:39:49 → generic 200 in 207 ms (CSRF/validation/DB fine, account
      found, token row written, fire-and-forget send started); exactly
      +120 s later `ERROR [MailService] Password reset email to
      nonkccc1@yandex.ru failed: Connection timeout`. SMTP_HOST verified
      `smtp.gmail.com` in the dashboard; SMTP_PORT flipped 465 → 587,
      redeploy, POST 04:48:08 → byte-identical `Connection timeout` at
      04:50:08 (+120 s again). Gmail itself is up (both ports reachable
      from the user's own machine). Silent TCP drops on BOTH standard
      submission ports with a verified host = network-level egress filter,
      not code or config — and it rules out ANY SMTP relay on Render Free;
      only an HTTP-API mail provider can deliver. Also resolved: (a) the
      send-failure log comes from **[MailService]** (`mail.service.ts:95`
      — the service swallows its own send errors), NOT under [AuthService];
      the [AuthService] fire-and-forget catch is for unexpected rejections
      only, so the 2026-12-10 "search under [AuthService]" lead was a
      misread; (b) SUCCESS logs nothing, so "zero MailService lines" was
      branch-ambiguous (success vs unknown email vs not-configured) until
      the +120 s window was actually watched; (c) the "check Gmail Sent
      Mail" branch is moot — Gmail never accepted a connection. The
      fire-and-forget design worked as specified: generic 200, error only
      in logs, no oracle. Cap accounting for the test address on
      2026-12-19: 2 of 3 daily attempts used (04:39, 04:48).
      → **DECIDED 2026-12-19 (the parked TODO-1 provider question is
      closed): Brevo free tier with the verified Gmail address as sender.**
      $0, arbitrary recipients; accepted trade-off: From=gmail.com sent
      from Brevo IPs → elevated spam-folder risk for recipients.
      **IMPLEMENTATION DEFERRED to the next session.** Design sketched
      2026-12-19 (presented, not yet formally approved): one new env
      `BREVO_API_KEY` — when set, MailService sends via
      `POST https://api.brevo.com/v3/smtp/email` (api-key header, global
      fetch, ~15 s timeout, zero new dependencies); unset → the current
      nodemailer SMTP path stays as is (local dev unaffected).
      sender.email = SMTP_USER (the Gmail verified in Brevo), display name
      = MAIL_FROM_NAME; nothing removed from the Render env
      (SMTP_PORT=587 becomes inert). Daily cap, de/en templates,
      swallow-and-log under [MailService], fire-and-forget, generic-200 —
      all unchanged; non-2xx from Brevo logs the same quiet way.
      Tests: Brevo branch with a mocked fetch (config detection, request
      body, swallowed error, cap gating) + existing SMTP tests untouched.
      Branch `work/brevo-mail-transport`, tsc + Jest on a throwaway DB,
      review (codex or lead), merge `--no-ff`; docs in `.env.example` +
      docs/DEPLOYMENT_RENDER.md §1.1. USER HOMEWORK before the live test:
      Brevo account → verify the Gmail sender (the code arrives at that
      mailbox) → create the API key → set `BREVO_API_KEY` on Render.
      Note: the daily cap for the 2026-12-19 test address has 1 attempt
      left today; resets at UTC midnight.
      Also still pending: the cron-job.org backend job fails instantly with
      "invalid URL" — the URL field carries a stray trailing `│` character;
      fix in the cron-job.org dashboard: retype exactly
      `https://doclos-backend.onrender.com/readyz`.
      **UPDATE 2026-12-20: the user re-saved the URL in the cron-job.org
      dashboard** (on inspection it already read as the correct
      `/readyz` URL — the stray `│` may have been gone already).
      **CONFIRMED the same day: the Failed panel now lists both jobs as
      `Failed (HTTP error)` — no instant `invalid URL` anywhere, so the
      URL fix landed and the backend job reaches the HTTP stage.** Both
      targets verified live 200 when awake (frontend `/login` 0.2 s,
      backend `/readyz` all-ok 0.3 s), so the red board is the accepted
      cold-start heater mode: pings land on sleeping services, the
      ~50–80 s boot outlives the 30 s cron-job.org cap, but every hit
      still wakes the service. (2026-12-09 observations read
      `Failed (timeout)`; the label now reads `Failed (HTTP error)` —
      same benign mode; a DETAILS glance showing a ~30 s duration
      confirms it is the cap expiring during the boot, not a fast 4xx/5xx.)
- [x] Retention sweep observability CONFIRMED (2026-12-09, user-provided
      Render logs): both same-day deploys (merge `28fce7d`, docs
      `24234b7`) booted clean — no port-scan timeout — and each emitted
      `Retention sweep: 0 eligible, 0 purged (>14d)` exactly 60 s after
      start (23:51:04 and 00:04:56 UTC). The ≥24 h-freeze criterion was
      MOOT anyway (GH pings land ~2×/day, each cold-boot resetting the
      24h `setInterval`; retention runs via the +60 s boot sweep on every
      wake). The only thing never observed remains the literal 24h
      interval tick — unreachable on the free tier by design. (First
      post-startup PURGE run remains 2026-11-10, 10 accounts; today's
      runs found nothing eligible.)
- [x] DD-5 fixed (2026-11-28, `032e6a5`) — labeled `readJson()` helper in
      the smoke script.
- [x] Custom domain: DECIDED (2026-11-29) — deferred, not planned; the
      Render URL is pinned anyway (employer has it, 2026-12-09).
- [x] **Brevo mail transport IMPLEMENTED + MERGED (2026-12-20, main `fb1ffa1`,
      merge of `work/brevo-mail-transport` — branch deleted).** Spec
      `docs/superpowers/specs/2026-12-19-brevo-mail-transport-design.md`, plan
      `docs/superpowers/plans/2026-12-19-brevo-mail-transport.md`; commit
      `d591904` (feat + 9 unit tests with a mocked fetch; full suite
      **31 suites / 268 tests, 0 failures** on throwaway DB `doclos_brevo_test`,
      tsc + eslint green) and `96b058a` (docs: `.env.example` key +
      `docs/DEPLOYMENT_RENDER.md` §1.1 production path). All three review seats
      clean — task reviews ×2 and the whole-branch final review (verdict
      "Ready to merge: Yes"); 5 minors parked with rulings (session ledger,
      workspace deleted at close). **Same day the merge discipline changed
      (CLAUDE.md item 6, `4b87b2c`): the external-auditor review step is
      dropped** — reviews run in-session (fresh reviewer per task + final
      whole-branch review), user decides when to merge.
- [x] **LOGGED-OUT live acceptance CONFIRMED (2026-12-20, user-verified):** the
      user completed the Brevo homework (Gmail sender verified, `BREVO_API_KEY`
      set on Render) and walked the full path — forgot-password → reset email
      arrived → link opened logged out → new password set → login OK. The
      forgot-password mail wave is fully closed: implemented, merged
      (`fb1ffa1`), deployed, and live-accepted the same day. Deliverability
      outcome: the email landed in Gmail's **Promotions** category, NOT spam —
      the accepted trade-off (gmail.com From via Brevo IPs → spam-folder risk)
      did not materialize for this recipient.
- [ ] Watch the pinger effect (a few days after the backend job goes
      live): Render Billing → Monthly Included Usage should show ~18 h/day
      combined for the two doclos services; if the shared 750 h are at
      risk (konfequem usage unknown), stretch the backend cron-job.org
      job to every 2 h.
- [ ] Confirm the 14-day demo retention setting remains intentional.
- [ ] Schedule periodic rotation of Z.ai, R2, JWT and Redis credentials —
      next planned rotation ≈ late February 2027 (90 days after the
      2026-11-28 rotation).
- [ ] Review R2 bucket contents and remove only confirmed obsolete test
      objects, if desired.
- [ ] Consider upgrading the backend from Render Free if cold starts or
      outbound-traffic limits become a problem (re-confirmed deferred
      2026-12-09).

## Guardrails

- Do not run destructive database commands against production.
- Do not run the smoke against production without explicit confirmation.
- Do not commit `.env`, credentials or the local `codex_audit` file.

## Known behavior

- GitHub's cron scheduler delays the Uptime workflow's 30-minute schedule
  to hours apart — measured 2026-12-09 at only ~2 runs/day (gaps 6–14 h);
  each run therefore hits cold services by design. Since
  `c6d1c47` (2026-11-29) the frontend step retries and the run reaches the
  backend pings, which double as the Postgres keep-alive.
- Render Free services sleep after inactivity; the first request can be slow.
- The Supabase free-tier project auto-pauses after ~a week of inactivity —
  the pooler then answers `tenant/user not found` and the backend
  crash-loops at boot (happened 2026-11-10 → 2026-11-28). The uptime
  workflow's pings now double as keep-alive activity, but after any future
  pause the recovery is a Supabase dashboard restore.
- Resetting a synthetic sample does not reset the `1 sample/day/user` quota.
- The smoke test consumes demo quota and creates temporary test
  accounts/documents; it also deletes one account (user A) mid-journey.
