# Deployment — Render (public demo preview)

> Decisions locked by the user (2026-10-15): **Upstash Redis (EU, TLS) is the
> primary Redis provider** — Render Key Value is fallback-only. Backend and
> frontend are **two Render Web Services** (existing Next.js server model).
> Cloudflare stays for R2/DNS/TLS only; no Cloudflare Pages/Workers migration.
>
> Nothing here creates resources automatically — every step is manual,
> dashboard-first. No secret values appear in this document.

## 0. Prerequisites (rotate first — see SECRETS_ROTATION.md)

- Supabase project reachable; **DB password rotated**; `DATABASE_URL` ready
  (transaction pooler, IPv4, TLS via the pinned CA
  `apps/backend/certs/supabase-prod-ca-2021.crt`).
- Cloudflare R2 bucket **private** (no public access, no custom-domain
  publishing) + a fresh API token (Object Read & Write on that bucket only).
- Z.ai/GLM key.
- Upstash account: create a **Regional (EU) Redis (Free tier)** — copy the
  `rediss://` URL from the console; never commit or print it.

## 1. Render blueprint — backend (Web Service)

| Setting | Value |
|---|---|
| Service type | Web Service (Docker off — runtime: Node) |
| Repo / branch | this repo / `main` (after merge) |
| Region | Frankfurt (EU) — close to Supabase + Upstash |
| Build command | `pnpm install --frozen-lockfile && pnpm --filter @doclos/backend build` |
| Pre-deploy command | `pnpm db:migrate` |
| Start command | `pnpm --filter @doclos/backend start:prod` |
| Health check path | `/healthz` |
| Instance | Free tier is enough for the demo (spins down when idle — first request is slow) |

Backend environment variables (Render dashboard → Environment):

```
NODE_ENV=production
PORT            # injected by Render automatically — the app reads it first
DATABASE_URL=postgresql://…pooler.supabase.com:6543/postgres   # value only in Render
DB_CA_CERT_PATH=certs/supabase-prod-ca-2021.crt
REDIS_URL=rediss://default:<value>@<host>.upstash.io:6379      # value only in Render
JWT_SECRET=<32–64 random chars — generate with `openssl rand -base64 48`>
JWT_ACCESS_EXPIRATION=15m
JWT_REFRESH_EXPIRATION=30d
FRONTEND_URL=https://<frontend-service>.onrender.com
S3_REGION=auto
S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
S3_BUCKET=<bucket>
S3_ACCESS_KEY_ID=<value>
S3_SECRET_ACCESS_KEY=<value>
S3_SIGNED_URL_EXPIRATION=900
GLM_API_KEY=<value>
GLM_MODEL=glm-4.5-flash
GLM_THINKING_CLASSIFY=disabled
GLM_THINKING_EXTRACT=disabled
TRUST_PROXY_HOPS=1
# optional:
# DEMO_RETENTION_DAYS=14
# SMTP_HOST=smtp.gmail.com        # password-reset mail — omit all five to disable
# SMTP_PORT=465
# SMTP_USER=<gmail address>
# SMTP_PASS=<16-char app password>
# MAIL_FROM_NAME=Doclos
```

Notes:
- `TRUST_PROXY_HOPS=1` — Render fronts the service with exactly one reverse
  proxy; req.ip resolves from the trusted hop only.
- The pinned CA file is in the repo (`apps/backend/certs/`), so
  `DB_CA_CERT_PATH=certs/supabase-prod-ca-2021.crt` needs no secret file
  upload.
- `APP_PORT` is unnecessary — `resolvePort()` reads `PORT` first.

### 1.1 Password-reset email (SMTP — optional)

The "forgot password" flow (`POST /api/v1/auth/forgot-password`) sends a
single-use reset link by email when SMTP is configured. With `SMTP_USER` /
`SMTP_PASS` unset the endpoint still answers 200 but no email is sent — the
feature is simply off. To enable it, add five env vars to the backend
service (Render dashboard → Environment):

```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_USER=<your Gmail address>
SMTP_PASS=<16-char Google App Password>
MAIL_FROM_NAME=Doclos
```

Getting the values (Google App Password):

1. Google Account → **Security**.
2. Enable **2-Step Verification** if not already on (an authenticator app is
   the simplest second step).
3. Back on Security → **App passwords** (only visible once 2-Step
   Verification is on).
4. Create a new app password named **"Mail"** — Google shows a 16-character
   value once. That value is `SMTP_PASS`; the Gmail address is `SMTP_USER`
   (it doubles as the sender address).

Then redeploy/restart the backend service so the vars are picked up.

Production path (Render Free — Brevo HTTP API):

The SMTP steps above do not work on Render Free: the 2026-12-19 diagnosis
found that outbound SMTP connections are blocked there, so the mail attempt
times out before reaching Gmail. Brevo's HTTP API is unaffected — email goes
out as plain HTTPS. When `BREVO_API_KEY` is set alongside `SMTP_USER`, the
reset email is sent via `POST https://api.brevo.com/v3/smtp/email` instead of
SMTP (Brevo takes precedence); send failures are swallowed and only logged
under `[MailService]`, and `POST /api/v1/auth/forgot-password` still answers
its generic 200 either way.

Getting the values (Brevo):

1. Create a Brevo account (the free plan covers the demo volume).
2. **Senders & IP** → add the Gmail address from `SMTP_USER` as a sender.
   Brevo emails a confirmation code to that mailbox — enter it there to
   complete verification. The address must be verified: it doubles as the
   sender of the reset emails.
3. **SMTP & API** → **API keys** → create a v3 API key (it is shown once).
   That value is `BREVO_API_KEY`.

Then add to the backend service env (Render dashboard → Environment) and
redeploy/restart:

```
BREVO_API_KEY=<v3 API key>
SMTP_USER=<the Gmail address verified in Brevo>
MAIL_FROM_NAME=Doclos
```

Notes:
- Keep the existing SMTP vars (`SMTP_HOST`, `SMTP_PORT`, `SMTP_PASS`) — they
  stay set but become inert once `BREVO_API_KEY` is present. `SMTP_USER` is
  the exception: it must remain the verified Gmail address, since Brevo uses
  it as the sender.
- Accepted trade-off: the mail now carries a `From:` on gmail.com but leaves
  through Brevo's IPs, which raises the spam-folder risk compared to Gmail's
  own SMTP servers — check the spam folder when testing the flow.

## 2. Render blueprint — frontend (Web Service)

| Setting | Value |
|---|---|
| Service type | Web Service (Next.js server — NOT static: middleware + the `/api/v1` rewrite need the server) |
| Region | Frankfurt (EU) |
| Build command | `pnpm install --frozen-lockfile && pnpm --filter @doclos/frontend build` |
| Start command | `pnpm --filter @doclos/frontend start` |
| Health check path | `/` |

Frontend environment variables:

```
NODE_ENV=production
BACKEND_ORIGIN=https://<backend-service>.onrender.com
# NEXT_PUBLIC_API_URL — leave UNSET (same-origin proxy; no backend secrets
# ever go into NEXT_PUBLIC_*)
```

Why Render (not Vercel/Cloudflare Pages): the app relies on `middleware.ts`
(auth redirects) and the same-origin `/api/v1/*` rewrite to `BACKEND_ORIGIN` —
both need a running Next server, and the cookie-based session transport
depends on first-party cookies from the frontend origin. Render runs the
existing model as-is; no code or architecture change (user-confirmed
decision).

## 3. Order of operations (first deploy)

1. Rotate all secrets (SECRETS_ROTATION.md).
2. Create the Upstash EU Redis instance → copy `rediss://` URL.
3. Create both Render services with the commands/env above (frontend needs
   the backend's `.onrender.com` URL — create the backend first).
4. Trigger the backend deploy — the pre-deploy command runs
   `pnpm db:migrate` (idempotent, verified on clean Postgres in CI).
5. Verify: `curl https://<backend>.onrender.com/healthz` → `{"status":"ok"}`,
   `…/readyz` → all checks `ok`.
6. Open the frontend, register, **Load synthetic sample**, watch it process.
7. Run the smoke suite from your machine:
   `FRONTEND_URL=https://<frontend>.onrender.com BACKEND_ORIGIN=https://<backend>.onrender.com node scripts/smoke-demo.mjs`
   (see POST_DEPLOY_SMOKE.md).

## 4. Operational notes

- **Free-tier spin-down**: both services sleep when idle; the first request
  pays a cold start (~30–60 s). The smoke script's first steps may need a
  retry on a cold instance.
- **Render Key Value fallback**: if Upstash is unavailable, a Render Key
  Value (redis:// URL) works with the same `REDIS_URL` variable — the app
  parses any redis/rediss URL. Upstash remains the primary choice (EU region,
  free tier, TLS).
- **Redis is not load-bearing**: if Redis dies, uploads fail closed (queue
  unavailable) but the boot-time recovery sweep requeues any stale
  `processing` documents after restart; rate limits fail open (documented
  defense-in-depth).
- **No destructive commands against production**: migrations only, never
  `db:reset:dev` against a hosted database.
- Logs: request lines carry method/path/status/duration + correlation ID only;
  provider error bodies are redacted. Render log streams are safe to share on
  that basis — still, treat them as internal.

## 5. Uptime monitoring

`.github/workflows/uptime.yml` pings the deployed demo on a schedule (every
30 min, off the :00/:30 marks) and on manual `workflow_dispatch`:

- **Frontend** `https://doclos-frontend.onrender.com/` — follows the middleware's
  anonymous redirect to `/login`, asserts HTTP 200 + the "Doclos" page title.
- **Backend liveness** `https://doclos-backend.onrender.com/healthz` — 200 with
  `"status":"ok"`.
- **Backend readiness** `…/readyz` — 200 with `postgres`, `redis`, and `storage`
  all reporting `"ok"` (the response carries no secrets).

Backend steps retry up to 3 times (`sleep 30` between attempts) because a
Render Free cold start outlives one request — the hit itself wakes the
service. A failing run sends GitHub's "first failure after success" email.
Honest caveat: GitHub's scheduler delays scheduled runs by hours at times,
so the keep-awake side effect is partial — the primary value is production
monitoring, not reliably patching over the 15-minute idle spin-down.

### 5.1 Keep-alive pingers (cron-job.org: frontend every 30 min + backend hourly)

GitHub's delays were measured on 2026-12-09 at only ~2 scheduled runs/day
(gaps of 6–14 h), so the workflow cannot keep the demo warm. External
pingers that fire on schedule fill that gap — with a hard budget cap:
Render Free grants **750 instance-hours per month shared by ALL services in
the workspace** (doclos-frontend, doclos-backend, konfequem-backend), and
750 h ≈ one service awake 24/7. A ping every 30 min keeps a service awake
for its 15-min idle timeout each time (~50% duty ≈ 360 h/month); an hourly
ping keeps it awake ~15 min of every hour (~25% duty ≈ 180 h/month).

Therefore (decided 2026-12-09): ping the **frontend every 30 minutes** and
the **backend hourly**.

- Frontend pings make the page itself load instantly for ~half of the
  visits — the first thing a visitor sees.
- The backend pings target `/readyz` (public, the response carries no
  secrets) so the visitor's first API call — registration, login, upload —
  no longer waits out the ~77 s backend cold start (measured live
  2026-12-02). Each hit also touches Postgres, doubling as the Supabase
  auto-pause keep-alive that previously rode only on the GH workflow's
  ~2 runs/day.
- Budget: ~360 (frontend) + ~180 (backend) = ~540 h/month for the two
  doclos services, leaving ~210 h for konfequem-backend. Pinging both
  services every 30 min (~720 h) does not fit. Verify the real burn under
  Render Billing → Monthly Included Usage and lengthen the backend job to
  every 2 h if the meter approaches the cap.

Setup (console.cron-job.org — free account, ~5 minutes):

1. Register at https://console.cron-job.org.
2. **Cronjobs → Create cronjob** — job 1:
   - Title: `doclos-frontend keep-alive`
   - URL: `https://doclos-frontend.onrender.com/login` — `/login` answers
     200 directly; `/` returns the middleware's 307 redirect, so it is a
     noisier target.
   - Schedule: **every 30 minutes** (preset).
   - Method `GET`, "Save responses" off.
3. Same for job 2:
   - Title: `doclos-backend keep-alive`
   - URL: `https://doclos-backend.onrender.com/readyz` — 200 with
     `postgres`, `redis`, and `storage` all reporting `"ok"`.
   - Schedule: **every 1 hour** (preset).
   - Method `GET`, "Save responses" off.
4. **Leave the request timeout at the default — the UI caps it at 30 s**
   (the REST API documents `requestTimeout` values up to 300, but the
   dashboard does not offer them). Consequence, accepted by design: with
   30-min/hourly spacing every ping lands on a cold instance (each service
   sleeps again 15 min after a wake), the ~50–80 s boot outlives the
   30 s timeout, and cron-job.org marks every run "Failed (timeout)".
   That red history is expected and harmless — each timed-out hit still
   woke the service; the jobs are heaters, not monitors.
5. Failure notifications: keep **off** on both — with the 30 s cap every
   run reads as a failure and would only spam. Real outage detection stays
   with the uptime workflow above (200 + page title, retried, failure
   email on the first break).
6. Verify: each service stays awake for ~15 min after its ping; the
   cron-job.org histories going red on every run are the heaters working,
   not an outage. The real effect check is Render Billing → Monthly
   Included Usage (~18 h/day combined for the two doclos services).

The demo URL does not change; this only warms what is already deployed.
