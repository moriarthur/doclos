# Brevo Mail Transport — Design

> Status: APPROVED (short design confirmed by the user, 2026-12-19; this document pins it).
> Parent flow: forgot-password (TODO-1, `docs/FORGOT_PASSWORD_AUDIT.md`).
> Diagnosis it answers: 2026-12-19 — Render Free blocks outbound SMTP
> (`docs/NEXT_SESSION_TODO.md`, "DIAGNOSIS CLOSED" block), so the nodemailer
> SMTP path can never deliver from production. Only an HTTP-API mail provider
> can deliver there.

## Intent & why

The deployed demo's "forgot password" flow writes a reset token but the email
never leaves Render: outbound SMTP (ports 465 and 587) is silently dropped at
the network level on the free tier. The code is healthy; the transport is the
problem. Brevo's free tier ($0, arbitrary recipients) provides an HTTP API
that is unaffected by the SMTP egress filter. This design adds a Brevo
transport to `MailService`, switched on by one new env var.

## Goals

- One new env `BREVO_API_KEY`: when set (together with `SMTP_USER`, which
  doubles as the sender), `MailService` sends the password-reset email via
  `POST https://api.brevo.com/v3/smtp/email`.
- Zero new dependencies: global `fetch` + `AbortController` only.
- Everything upstream stays exactly as it is: per-recipient daily cap, de/en
  templates, fire-and-forget in `AuthService`, generic-200 answer, quiet
  swallow-and-log under `[MailService]`.
- With `BREVO_API_KEY` unset, behavior is byte-identical to today (local dev
  keeps the nodemailer SMTP path).

## Non-goals / anti-goals

- No provider abstraction layer beyond the two branches inside `MailService`.
- No `textContent` part (Brevo needs `htmlContent` or `textContent`; we send
  the existing HTML only).
- No Brevo webhooks, tracking, or templates — plain transactional send.
- No changes to `apps/frontend` or to the auth module (`auth.service.ts` /
  controller / DTOs untouched).
- No removal of the SMTP path or the SMTP env vars (on Render
  `SMTP_PORT=587` becomes inert but stays set; nothing to clean up).

## Constraints

- Zero new npm dependencies; nodemailer stays for the SMTP path.
- The daily cap (3 emails per recipient per UTC day, Redis fixed window,
  fail-open) gates BOTH transports — the cap runs before the transport choice.
- All send failures (fetch rejection, non-2xx, timeout) are swallowed and
  logged under `[MailService]`; `sendPasswordResetEmail` always resolves and
  never throws.
- Existing SMTP unit tests keep passing without edits to their assertions;
  shared spec scaffolding may only gain the `fetch` stub and
  `BREVO_API_KEY` env hygiene.
- Tests run only against a throwaway local database via `TEST_DATABASE_URL`
  (docker compose Postgres) — never against the production Supabase; the
  backend is never booted locally.
- Commit messages: lowercase `feat:`/`docs:` prefixes, what changed, no tool
  names or attributions.

## Approaches considered (email provider — decided 2026-12-19)

- Direct SMTP from Render Free — ruled out by the 2026-12-19 diagnosis
  (network-level egress filter; both standard submission ports timeout).
- Brevo free tier — chosen: $0, HTTP API, arbitrary recipients, verified
  Gmail address as sender. Accepted trade-off: `From: gmail.com` sent from
  Brevo IPs → elevated spam-folder risk for recipients.
- Other HTTP providers (Resend, Postmark, Mailgun) — none considered cheaper
  or simpler than Brevo free for this volume; Brevo also accepts the already
  verified Gmail sender without domain ownership.

## Decided

- **Config detection.** Brevo branch requires `BREVO_API_KEY && SMTP_USER`
  (the API key alone is not enough — the sender address comes from
  `SMTP_USER`). `isConfigured()` returns true when the Brevo pair OR the SMTP
  pair (`SMTP_USER && SMTP_PASS`) is set. Brevo takes precedence when both
  are configured (Render reality).
- **Endpoint & request.** `POST https://api.brevo.com/v3/smtp/email`, headers
  `api-key: <BREVO_API_KEY>` and `content-type: application/json`; JSON body
  `{ sender: { email: SMTP_USER, name: MAIL_FROM_NAME || 'Doclos' },
  to: [{ email: <recipient> }], subject, htmlContent }` — subject/html from
  the existing de/en templates, unchanged.
- **Timeout.** 15 s via `AbortController`; an aborted request maps to a clear
  error message ("Brevo request timed out after 15 s") so the quiet log is
  diagnosable.
- **Error handling.** Non-2xx responses throw an `Error` carrying the status
  and a ≤200-char response-body snippet; the existing catch in
  `sendPasswordResetEmail` logs it the same quiet way
  (`Password reset email to <to> failed: <message>`). Fetch network errors
  and timeouts take the same path. Nothing falls back to SMTP after a Brevo
  failure.
- **Unconfigured behavior.** With no Brevo pair and no SMTP pair the service
  stays inert: one warning, no send, no cap consumption — same shape as
  today; the warning text now names both gates.
- **Tests.** New unit tests in `mail.service.spec.ts` with a stubbed global
  `fetch`: transport preference (Brevo when key set, SMTP untouched), exact
  request body/headers, key-without-sender skip, non-2xx swallowed (no SMTP
  fallback), network error swallowed, cap gating on the Brevo branch, 15 s
  timeout mapping, and the inverse guard (SMTP path never calls fetch).
- **Docs.** `.env.example` gains `BREVO_API_KEY=""` in the mail block with
  the precedence note; `docs/DEPLOYMENT_RENDER.md` §1.1 gains the production
  path (Brevo account → verify the Gmail sender → create API key → set
  `BREVO_API_KEY` on Render, keep `SMTP_USER`).

## Left to the builder

- Prose wording inside the two docs (facts above are binding, phrasing is
  not).
- Internal private-method naming and helper shapes, within the existing
  spec-file style.
- The exact cap-key/counter reuse is already fixed by the existing
  `consumeDailyCap` — no new cap code.
