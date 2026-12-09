# Forgot-Password Wave Audit (FP)

**Wave:** Forgot-password / reset-password feature
**Date:** 2026-12-09
**Branch:** `work/forgot-password` (6 feature commits, HEAD `03331b4` at audit start)
**Plan:** `docs/superpowers/plans/2026-12-09-forgot-password.md`
**Spec:** `docs/superpowers/specs/2026-12-09-forgot-password-design.md`
**Status:** Fix wave applied — pending final re-review + merge

Findings below come from the final wave review
(`.superpowers/sdd/2026-12-09-forgot-password/review-8f61bb7..03331b4.diff`).
Convention: one finding = one commit referencing its ID (`FP-1`, …).

---

## FP-1 (Critical): middleware blocked the forgot/reset journey for logged-out users

**What:** `apps/frontend/src/middleware.ts` listed only `/login` and `/register`
in `publicRoutes`. Every visitor without a session was redirected from
`/forgot-password` and `/reset-password` back to `/login`, and the redirect
stripped the query string — so the emailed reset token was lost. The feature's
entire audience could not use it.

**Why the per-task gates missed it:** each task gate verified its own pages in
a logged-in dev browser (valid `access_token` cookie present), so the
middleware's logged-out redirect branch never fired during development. No task
listed the middleware file, so it was never reviewed as part of the wave.

**Fix:** both routes added to `publicRoutes` AND exempted from the
logged-in bounce (`resetRoutes` list in the same file). A logged-in user
opening their own reset link (or clicking "Forgot password?") must not be
bounced to the dashboard — that redirect would strip the token query.
Controller ruling, 2026-12-09: password reset is legitimate for both audiences.

## FP-2 (Important): false security claim in mail.service.ts comment

**What:** the header comment of
`apps/backend/src/modules/mail/mail.service.ts` claimed "the per-user
DB-token limit (Task 3) is the real abuse barrier." No such limit exists —
`AuthService.requestPasswordReset` creates a new token row unconditionally for
existing accounts (multi-link design is intentional, see Rulings).

**Fix (comment-only):** the comment now describes the actual barrier set:
per-email daily mail cap (this module) + 3/h/IP throttle on forgot-password
(`@Throttle` in auth.controller.ts) + 60-min token expiry + lazy expired-row
sweep. No code behavior changed; no token-row deletion added.

## FP-3: deferred minors (recorded, no fixes planned)

- `resetPassword` save → delete → revoke runs without a transaction (rare
  window; the sequential shape was mandated by the plan).
- Mail `consumeDailyCap` lacks a `pttl < 0` repair (key is day-scoped, so a
  missing TTL self-heals at UTC midnight; worst case is garbage).
- `@types/*` lockfile drift (type-only, dev-only).

## Rulings (binding decisions on this wave)

- **Email-case in the daily-cap hash:** closed by design — Task 3 passes the
  canonical stored lowercase `user.email` into the mailer; no case-folding
  needed in the cap key.
- **Multiple outstanding reset links per account:** intentional design. Do not
  "fix" by deleting prior token rows on a new request.
- **`FRONTEND_URL` dev-only no-fallback:** accepted — Joi requires it in prod.
- **Middleware logged-in exemption** (decided 2026-12-09): both new routes are
  public AND exempt from the logged-in bounce.

## Verification note (post-merge live acceptance)

The logged-out journey MUST be exercised end-to-end after merge: click
"Forgot password?" with **no session**, submit the email, and open the emailed
link **while logged out**. This is the path no prior gate covered (see FP-1).

## Plan defects noted

- Task 5's file list omitted `apps/frontend/src/middleware.ts` — root cause of
  FP-1.
- The plan's mail section authored the phantom "Task 3 per-user DB-token
  limit" — root cause of FP-2.
