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
```

Notes:
- `TRUST_PROXY_HOPS=1` — Render fronts the service with exactly one reverse
  proxy; req.ip resolves from the trusted hop only.
- The pinned CA file is in the repo (`apps/backend/certs/`), so
  `DB_CA_CERT_PATH=certs/supabase-prod-ca-2021.crt` needs no secret file
  upload.
- `APP_PORT` is unnecessary — `resolvePort()` reads `PORT` first.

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

### 5.1 Keep-alive pinger (cron-job.org, frontend only)

GitHub's delays were measured on 2026-12-09 at only ~2 scheduled runs/day
(gaps of 6–14 h), so the workflow cannot keep the demo warm. An external
pinger that fires on schedule fills that gap — with a hard budget cap:
Render Free grants **750 instance-hours per month shared by ALL services in
the workspace** (doclos-frontend, doclos-backend, konfequem-backend), and
750 h ≈ one service awake 24/7. A ping every 30 min keeps a service awake
for its 15-min idle timeout each time (~50% duty ≈ 360 h/month).

Therefore: ping **the frontend only, every 30 minutes**.

- Frontend pings make the page itself load instantly for ~half of the
  visits — the first thing a visitor sees.
- Pinging the backend too, or shortening the interval to 15 min, blows the
  budget (that is the full 720 h for one service before the other two get
  anything). The backend stays on the GH workflow's pings (~2×/day keeps
  Supabase from auto-pausing) and wakes on the visitor's first API call.

Setup (console.cron-job.org — free account, ~3 minutes):

1. Register at https://console.cron-job.org.
2. **Cronjobs → Create cronjob**:
   - Title: `doclos-frontend keep-alive`
   - URL: `https://doclos-frontend.onrender.com/login` — `/login` answers
     200 directly; `/` returns the middleware's 307 redirect, so it is a
     noisier target.
   - Schedule: **every 30 minutes** (preset).
   - Method `GET`, "Save responses" off.
3. **Leave the request timeout at the default — the UI caps it at 30 s**
   (the REST API documents `requestTimeout` values up to 300, but the
   dashboard does not offer them). Consequence, accepted by design: with
   30-min spacing every ping lands on a cold instance (the frontend
   sleeps again 15 min after each wake), the ~50–80 s boot outlives the
   30 s timeout, and cron-job.org marks every run "Failed (timeout)".
   That red history is expected and harmless — each timed-out hit still
   woke the service; the job is a heater, not a monitor.
4. Failure notifications: keep **off** — with the 30 s cap every run
   reads as a failure and would only spam. Real outage detection stays
   with the uptime workflow above (200 + page title, retried, failure
   email on the first break).
5. Verify: Render's frontend stays awake for ~15 min after each ping
   (~50% of visits load instantly); the cron-job.org history going red
   every 30 min is the heater working, not an outage.

The demo URL does not change; this only warms what is already deployed.
