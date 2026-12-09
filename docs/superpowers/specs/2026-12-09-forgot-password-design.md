# Forgot Password (TODO-1) — Design

Date: 2026-12-09 · Status: drafted; provider decision recorded via user choice
Wave: FP (audit-first checklist with FP- IDs to be created at planning;
one finding = one commit; codex review before merge)

## Intent & why

TODO-1 from `docs/NEXT_SESSION_TODO.md`: the login form has no "forgot
password" path. For a public portfolio demo this is the last visible product
gap — visitors register with their own emails, and a lost password currently
means a dead account.

## Goals

- A visitor can reset their password via an email link without help.
- No new oracle leaks whether an email is registered (PD-A4 discipline).
- The public unauthenticated endpoint cannot be abused to burn the email
  provider quota or spam third parties.

## Non-goals / anti-goals

- No email verification at registration; no change-password in settings;
  no OAuth additions.
- Delivery failures are logged, not alerted (this is not a monitoring feature).
- Anti-goal: an endpoint that lets one IP trigger hundreds of emails.

## Constraints

- Free tier only; **no custom domain** (deferred; the Render URL is pinned) —
  the sender must work from a verified mailbox, not a verified domain.
- RLS-2: every new public table's migration must ENABLE row-level security
  (CI asserts zero public tables without RLS).
- Password policy lives in `RegisterDto` (MinLength 12); reset must match.
- i18n de/en (next-intl; DE default); the email must exist in both languages.
- Sessions: refresh rotation + reuse detection exist; a successful reset must
  revoke all live refresh sessions (`revokeAllForUser`, PD-A2).

## Approaches considered (email provider)

| Option | Verdict |
|---|---|
| **Brevo free** (300/day, HTTP API, sender = verified mailbox) | **PICKED** — the only major free tier that sends to arbitrary recipients without a verified domain; no SMTP dependency; EU company |
| SendGrid free (100/day) | works, but heavier onboarding (Twilio account) and a smaller quota |
| Resend free (100/day) | best DX, but without a verified domain its test sender reaches only the account owner's mailbox — unusable for a public demo; becomes the top pick if a custom domain ever arrives |

## Decided

1. **Provider: Brevo HTTP API** (`POST https://api.brevo.com/v3/smtp/email`,
   `api-key` header). Sender: the user's verified mailbox. New env:
   `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME` (documented in
   `.env.example`; Render env vars added by the user).
2. **Endpoints** (auth module):
   - `POST /api/v1/auth/forgot-password {email}` → always the same generic
     200 body; email normalized like login (lowercase/trim); throttle
     ~3/h/IP (stricter than the class-wide 10/min).
   - `POST /api/v1/auth/reset-password {token, password}` (MinLength 12) →
     password hash swap, token deleted, `revokeAllForUser(userId)`.
3. **Tokens**: 32-byte crypto-random, sha256-hashed at rest (the existing
   `hashToken()` pattern), single-use, TTL 60 min, stored in a new table
   `password_reset_tokens` (user FK, `token_hash` unique, `expires_at`,
   `created_at`) — the migration enables RLS on it.
4. **Email**: link `${FRONTEND_URL}/reset-password?token=…`; de/en template
   chosen by a `lang` field on the forgot-password request (the frontend
   sends its active locale; default de).
5. **Frontend**: "Forgot password?" link on `/login` → `/forgot-password`
   page (email form, generic success state) → `/reset-password` page (reads
   the token from the query, new-password form, success routes to /login).
   next-intl messages de/en; api-client functions follow the CSRF
   double-submit pattern (`ensureCsrfToken`).

## Left to the builder

- Mail service shape (e.g. a `mail/` module wrapping Brevo via fetch/axios —
  no nodemailer) and where templates live.
- Exact throttler config; audit-log entry for the reset event; lazy cleanup
  of expired tokens (mirroring the refresh-session hygiene delete).
- Test strategy: unit + integration on the throwaway-DB pattern; the Brevo
  client is mocked — no real emails in tests, never point tests at production.
- User steps: create the Brevo account, verify the sender mailbox, add the
  three env vars on Render — recorded in `docs/DEPLOYMENT_RENDER.md`.
