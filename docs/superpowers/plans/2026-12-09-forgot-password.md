# Forgot Password (FP wave) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Visitors reset their password via an emailed link — no email-enumeration oracle, no abuse vector, sessions revoked on reset.

**Architecture:** Two new public auth endpoints (`POST /auth/forgot-password`, `POST /auth/reset-password`); single-use sha256-hashed tokens in a new RLS-enabled `password_reset_tokens` table; a small `mail/` module wrapping a nodemailer SMTP transport (Gmail app-password sender, env-gated, disabled when unconfigured); two new frontend pages wired through the existing CSRF/api-client patterns.

**Tech Stack:** NestJS + TypeORM + PostgreSQL (migration with RLS), @nestjs/throttler (Redis-backed storage, fail-open), nodemailer (new dependency), Next.js 15 + next-intl + react-hook-form/zod.

**Spec:** `docs/superpowers/specs/2026-12-09-forgot-password-design.md` (read alongside this plan).

**Branch:** `work/forgot-password` off `main`. Wave convention: FP audit checklist (`docs/FORGOT_PASSWORD_AUDIT.md`, FP- IDs) is created by the lead before Task 1; codex review of the branch diff before `--no-ff` merge.

**Execution note (project convention):** implementer subagents do NOT commit — they leave the tree to the lead, who reviews each task and runs its Commit step. Gates before every commit: `pnpm exec tsc --noEmit`, scoped jest (backend, with `TEST_DATABASE_URL` against a throwaway docker DB), eslint, `git diff --check`.

## Global Constraints

- No email-enumeration oracle (PD-A4): `forgot-password` answers the same generic 200 body whether or not the account exists; emails normalized `toLowerCase().trim()` like login (P0-3).
- Tokens: 32-byte `crypto.randomBytes`, raw value only in the email link; DB stores `sha256` hex via the existing `hashToken()` pattern; TTL 60 min; single-use — the row is deleted on successful use; expired rows cleaned lazily (mirror the refresh-session hygiene delete).
- Successful reset swaps `password_hash` (bcrypt, cost 10), deletes ALL of that user's reset tokens, and calls `revokeAllForUser(userId)` (PD-A2).
- Password policy matches `RegisterDto`: `@MinLength(12)`.
- New table migration must `ENABLE ROW LEVEL SECURITY` on it (RLS-2: CI asserts zero public tables without RLS).
- Mail is env-gated: without `SMTP_USER`/`SMTP_PASS` the client is disabled — no throw, endpoint still answers the generic 200, one warning log. No real emails in tests.
- i18n: DE default, EN available; every user-visible string exists in both `messages/de.json` and `messages/en.json`.
- Frontend state-changing calls go through `ensureCsrfToken()` first (PD-A3; a global backend `CsrfGuard` covers the new POSTs automatically).
- New dependencies: `nodemailer` + `@types/nodemailer` only. No other additions.
- Never boot the backend with the repo `.env` (it points at prod Supabase); backend tests use `TEST_DATABASE_URL` against a throwaway DB.

## Review Focus

1. **Known vs unknown email must be indistinguishable** in the `forgot-password` response — same body constant both ways; mail send is fire-and-forget so latency does not oracle existence. (Pinned by Task 3 unit test.)
2. **Token lifecycle**: expired → 401; reuse after a successful reset → 401 (row deleted); a second outstanding link dies when one is used. (Pinned by Task 4 integration test.)
3. **Stolen sessions die on reset** — a refresh cookie that worked before the reset must 401 after. (Pinned by Task 4 integration test.)
4. **Victim-inbox protection**: a per-email silent daily cap (3/day, Redis fixed window, fail-open like the throttler) stops third-party mail-bombing through distributed IPs while the HTTP response stays generic. (Pinned by Task 2 unit test.)
5. **RLS on `password_reset_tokens`** — a fresh migrate must end with `relrowsecurity = true` on the table, or CI's zero-unprotected-tables assertion fails. (Pinned by Task 1 contract test.)

---

### Task 1: `PasswordResetToken` entity + RLS migration + contract test

**Files:**
- Create: `apps/backend/src/modules/auth/entities/password-reset-token.entity.ts`
- Create: `apps/backend/src/database/migrations/1796860800000-CreatePasswordResetTokens.ts`
- Modify: `apps/backend/src/database/data-source.ts` (migrations + entities arrays)
- Modify: `apps/backend/src/modules/auth/auth.module.ts` (`TypeOrmModule.forFeature([PasswordResetToken])`)
- Test: `apps/backend/src/database/migrations/create-password-reset-tokens.spec.ts`

**Interfaces:**
- Produces: entity `PasswordResetToken extends BaseEntity` with columns `user_id: string` (uuid, FK → `users.id`, `onDelete: 'CASCADE'`), `token_hash: string` (varchar 64, unique index), `expires_at: Date` (timestamptz); exported class name `PasswordResetToken`, table `password_reset_tokens`. Later tasks inject `Repository<PasswordResetToken>` from `@InjectRepository(PasswordResetToken)`.

- [ ] **Step 1: Write the failing contract test** — mirror the structure of the RLS-2 migration spec (find it: `ls apps/backend/src/database/migrations/*.spec.ts`). Assertions: after a clean double migrate on the throwaway DB, `password_reset_tokens` exists; `pg_class.relrowsecurity = true` for it; unique index on `token_hash`; FK to `users` with `ON DELETE CASCADE`; reverting then re-applying is idempotent (double migrate, second pass no-op).
- [ ] **Step 2: Run it to verify it fails** — `cd apps/backend && TEST_DATABASE_URL=<throwaway> pnpm test -- create-password-reset-tokens` → FAIL (table missing).
- [ ] **Step 3: Write the entity and the migration.** Entity mirrors `refresh-session.entity.ts` (same FK/index decorators). Migration mirrors `1792713600000-CreateRefreshSessions.ts` for the BaseEntity columns (uuid pk, `created_at`/`updated_at` timestamptz); table columns as in Interfaces; final statement `ALTER TABLE "password_reset_tokens" ENABLE ROW LEVEL SECURITY;` — `down()` drops the table. Register in `data-source.ts` and `auth.module.ts`.
- [ ] **Step 4: Run the test to verify it passes** (same command → PASS, including the CI-style clean double migrate).
- [ ] **Step 5: Commit** — `feat(auth): add password_reset_tokens table with RLS`.

### Task 2: Mail module — nodemailer transport, env-gated, de/en template, per-email cap

**Files:**
- Create: `apps/backend/src/modules/mail/mail.module.ts`, `apps/backend/src/modules/mail/mail.service.ts`
- Modify: `apps/backend/package.json` (add `nodemailer`, `@types/nodemailer` — dev), `apps/backend/src/modules/auth/auth.module.ts` (import + export wiring: `MailModule` exports `MailService`)
- Test: `apps/backend/src/modules/mail/mail.service.spec.ts`

**Interfaces:**
- Produces (consumed by Task 3):
```ts
export type ResetEmailLang = 'de' | 'en';
@Injectable() class MailService {
  isConfigured(): boolean;   // true iff SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS are all set
  /** Throws nothing; logs a warning and returns when unconfigured or over the per-email daily cap. */
  async sendPasswordResetEmail(to: string, resetUrl: string, lang: ResetEmailLang): Promise<void>;
}
```
- Env: `SMTP_HOST` (default `smtp.gmail.com`), `SMTP_PORT` (default `465`), `SMTP_USER`, `SMTP_PASS` (Google app password), `MAIL_FROM_NAME` (default `Doclos`); from header = `"${MAIL_FROM_NAME}" <${SMTP_USER}>`.

- [ ] **Step 1: Write the failing tests** (`mail.service.spec.ts`, nodemailer mocked via `jest.mock('nodemailer')`):
  - `returns without sending when SMTP env is unset` — no throw, `createTransport` not called, one warn logged.
  - `sends the de template with the reset link` — configured env + `sendPasswordResetEmail('a@b.co', 'https://f/reset-password?token=x', 'de')` → `sendMail` called once with from `"Doclos" <user>`, subject `Doclos — Passwort zurücksetzen`, html containing the full `resetUrl` and `60 Minuten`.
  - `sends the en template` — subject `Doclos — Reset your password`, html contains the link and `60 minutes`.
  - `skips sending silently once the per-email daily cap (3) is hit` — pre-seed the counter to 3 (own Redis test key, fixed window like `common/quota`/`RedisThrottlerStorage`, fail-open on Redis errors) → no `sendMail`, no throw; response-irrelevant (Task 3 owns the HTTP shape).
- [ ] **Step 2: Run to verify failure** — `pnpm test -- mail.service` → FAIL.
- [ ] **Step 3: Implement `MailService`** — lazy `nodemailer.createTransport({ host, port, secure: port === 465, auth: { user, pass } })` on first send; per-email cap: Redis `INCR` on `pwdreset:day:<sha256(email)>:<UTC yyyyMMdd>` with `PEXPIRE 24h`, skip (warn) when > 3 or when Redis errors (fail-open, comment referencing the quota/throttler precedent); fire-and-forget semantics live with the caller, this method just sends.
- [ ] **Step 4: Run to verify pass** — PASS.
- [ ] **Step 5: Commit** — `feat(mail): env-gated SMTP mail service with password-reset templates`.

### Task 3: `POST /auth/forgot-password` — generic 200, token issuance, throttled

**Files:**
- Create: `apps/backend/src/modules/auth/dto/forgot-password.dto.ts`
- Modify: `apps/backend/src/modules/auth/auth.service.ts` (`requestPasswordReset`), `apps/backend/src/modules/auth/auth.controller.ts` (endpoint), `apps/backend/src/modules/auth/auth.module.ts` (inject the Task 1 repo; `MailService` via Task 2)
- Test: `apps/backend/src/modules/auth/auth.service.spec.ts` (extend), `apps/backend/src/modules/auth/auth.service.forgot-password.integration.spec.ts` (new)

**Interfaces:**
- Consumes: `MailService.sendPasswordResetEmail` (Task 2), `Repository<PasswordResetToken>` (Task 1), `hashToken()` (exists in `auth.service.ts`).
- Produces:
```ts
export class ForgotPasswordDto {   // validated by the global ValidationPipe
  @IsEmail() email: string;
  @IsOptional() @IsIn(['de', 'en']) lang?: ResetEmailLang;
}
// AuthService
async requestPasswordReset(dto: ForgotPasswordDto): Promise<{ message: string }>;
// Controller — @Post('forgot-password') @HttpCode(HttpStatus.OK)
// @Throttle({ default: { limit: 3, ttl: 3_600_000 } })  (overrides the class-wide 10/min, like register)
export const PASSWORD_RESET_REQUESTED_MESSAGE = 'If an account with this email exists, a reset link has been sent.';
```

- [ ] **Step 1: Write the failing unit tests** (extend `auth.service.spec.ts`, mocked repositories + mocked `MailService`):
  - `answers the generic message for an unknown email` — response body is exactly `{ message: PASSWORD_RESET_REQUESTED_MESSAGE }`; no token row created; mail not called.
  - `answers the identical generic message for an existing email` — same constant; a token row IS created with `token_hash = sha256(rawToken)` and `expires_at ≈ now + 60 min`; the mail got the SAME raw token in `resetUrl = ${FRONTEND_URL}/reset-password?token=<raw>`.
  - `normalizes the email like login does` (`' A@B.Co '` → lookup by `a@b.co`).
  - `deletes expired reset tokens lazily` — pre-seeded expired row gone after the call.
  - `still answers the generic message when mail is unconfigured` (mail mocked as unconfigured; token row still created).
- [ ] **Step 2: Run to verify failure.**
- [ ] **Step 3: Implement `requestPasswordReset`.** Order: normalize → lazy cleanup → user lookup → if found: create token row (`crypto.randomBytes(32).toString('hex')`, hash stored) → fire-and-forget `sendPasswordResetEmail(...).catch(logger.error)` with `lang ?? 'de'` → always return the constant. Mail call must not be awaited (Review Focus 1). Never throw on mail failure.
- [ ] **Step 4: Add the integration test** (throwaway DB, real repos): unknown email → 200 generic; existing user → exactly one fresh unexpired token row, response generic; expired-only rows → gone after a new request. Run with the unit suite.
- [ ] **Step 5: Run all → PASS; Commit** — `feat(auth): forgot-password endpoint with single-use reset tokens`.

### Task 4: `POST /auth/reset-password` — swap hash, kill tokens and sessions

**Files:**
- Create: `apps/backend/src/modules/auth/dto/reset-password.dto.ts`
- Modify: `apps/backend/src/modules/auth/auth.service.ts` (`resetPassword`), `apps/backend/src/modules/auth/auth.controller.ts` (endpoint)
- Test: `apps/backend/src/modules/auth/auth.service.spec.ts` (extend), `apps/backend/src/modules/auth/auth.service.reset-password.integration.spec.ts` (new)

**Interfaces:**
- Consumes: `Repository<PasswordResetToken>` (Task 1), `revokeAllForUser` (exists), `bcrypt` (exists).
- Produces:
```ts
export class ResetPasswordDto {
  @IsString() @MinLength(32) token: string;      // 64-char hex from the email link
  @IsString() @MinLength(12) password: string;   // matches RegisterDto
}
// AuthService
async resetPassword(dto: ResetPasswordDto): Promise<{ message: string }>;
// Controller — @Post('reset-password') @HttpCode(HttpStatus.OK); class-wide throttle applies
export const PASSWORD_RESET_DONE_MESSAGE = 'Password has been reset. You can now log in with your new password.';
```

- [ ] **Step 1: Write the failing unit tests**:
  - `rejects an unknown token with UnauthorizedException`.
  - `rejects an expired token with UnauthorizedException`.
  - `swaps the password hash, deletes ALL of the user's reset tokens, and revokes all sessions` — assert bcrypt.compare(newPassword, savedHash) true; repository delete called with `{ user_id }`; `revokeAllForUser` invoked; returns `{ message: PASSWORD_RESET_DONE_MESSAGE }`.
- [ ] **Step 2: Run to verify failure.**
- [ ] **Step 3: Implement `resetPassword`** — hash lookup → existence + expiry check (401 `'Invalid or expired reset token'` for both) → user must exist (same 401) → `bcrypt.hash(dto.password, 10)` → save user → `delete({ user_id })` all reset tokens → `revokeAllForUser(user.id)` → return the constant.
- [ ] **Step 4: Add the integration test** (throwaway DB; bypasses mail by inserting a token row directly with a known raw token + its sha256):
  - journey: register user → login (capture refresh cookie) → insert fresh token row → `POST /auth/reset-password` → 200 constant → login with the NEW password → 200 → the pre-reset refresh cookie → 401 on `POST /auth/refresh` (Review Focus 3) → re-POST the SAME token → 401 (Review Focus 2) → the second outstanding token row for that user is gone (deleted with the first use).
- [ ] **Step 5: Run all → PASS; Commit** — `feat(auth): reset-password endpoint revoking tokens and sessions`.

### Task 5: Frontend — forgot/reset pages, login link, api-client, i18n

**Files:**
- Modify: `apps/frontend/src/lib/api-client.ts` (`authApi.forgotPassword(email, lang)`, `authApi.resetPassword(token, password)` — both `await ensureCsrfToken()` first, POST via `apiClient`), `apps/frontend/src/lib/validation.ts` (`createForgotPasswordSchema(T)`, `createResetPasswordSchema(T)` — email; password min 12, mirroring `createRegisterSchema`), `apps/frontend/src/app/login/page.tsx` (link to `/forgot-password` under the submit button), `apps/frontend/messages/de.json`, `apps/frontend/messages/en.json`
- Create: `apps/frontend/src/app/forgot-password/page.tsx`, `apps/frontend/src/app/reset-password/page.tsx`
- Test: no frontend test infra — gates are `pnpm exec tsc --noEmit`, eslint, `pnpm build` in `apps/frontend`

**Interfaces:**
- Consumes: `POST /api/v1/auth/forgot-password` and `POST /api/v1/auth/reset-password` (Tasks 3–4); the locale cookie via `useLocale()` from next-intl for the `lang` field.
- Produces: routes `/forgot-password` and `/reset-password?token=…`; message keys (exact copy — de default):
  - `login.forgotPassword`: "Passwort vergessen?" / "Forgot password?"
  - `forgotPassword.title` "Passwort vergessen?" / "Forgot your password?"; `.subtitle`; `.emailLabel` "E-Mail" / "Email"; `.submit` "Link senden" / "Send link"; `.success` (generic, no existence hint — same text always) "Falls ein Konto mit dieser E-Mail existiert, wurde ein Link zum Zurücksetzen gesendet." / "If an account with this email exists, a reset link has been sent."; `.backToLogin` "Zurück zur Anmeldung" / "Back to login"
  - `resetPassword.title` "Neues Passwort setzen" / "Set a new password"; `.passwordLabel` "Neues Passwort (mind. 12 Zeichen)" / "New password (min. 12 characters)"; `.submit` "Passwort speichern" / "Save password"; `.success` "Passwort gespeichert. Sie werden zur Anmeldung weitergeleitet…" / "Password saved. Redirecting to login…"; `.invalidToken` "Dieser Link ist ungültig oder abgelaufen." / "This link is invalid or has expired."; `.goToForgot` "Neuen Link anfordern" / "Request a new link"

- [ ] **Step 1: api-client + validation schemas** — exact signatures above; follow the `register`/`login` precedents in the same files (CSRF first, typed responses).
- [ ] **Step 2: `/forgot-password` page** — form (react-hook-form + zod like the register page): email → submit → disable + show the generic `.success` text (never switch text based on any response) + `.backToLogin` link. Send `lang` = active locale.
- [ ] **Step 3: `/reset-password` page** — reads `token` from `useSearchParams()` (page body wrapped in `<Suspense>` — Next 15 requirement); missing token → `.invalidToken` state with `.goToForgot` link; valid shape → password form → on success show `.success` then `router.push('/login')` after ~2 s; API 401 → `.invalidToken` state.
- [ ] **Step 4: login page link + both message files** — keys/copy exactly as above in `de.json` and `en.json`.
- [ ] **Step 5: Gates** — in `apps/frontend`: `pnpm exec tsc --noEmit` green, eslint green, `pnpm build` green; manual check `http://localhost:3000/de|en/forgot-password` renders both locales (local `pnpm dev` only — frontend has no prod data risk).
- [ ] **Step 6: Commit** — `feat(frontend): forgot-password and reset-password pages (de/en)`.

### Task 6: Env docs, deployment doc, smoke guard, TODO closure

**Files:**
- Modify: `.env.example` (new block: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM_NAME` with a Gmail app-password comment and the unset-disabled behavior note)
- Modify: `docs/DEPLOYMENT_RENDER.md` (new subsection in the config section: the five env vars on Render + the Google app-password steps: Security → 2-Step Verification (authenticator app) → App passwords → "Mail")
- Modify: `scripts/smoke-demo.mjs` (one new step after the auth section: `POST /api/v1/auth/reset-password` with `token: 'f'.repeat(64)` and a 12-char password → expect 401; no email side effects, runs with SMTP unset in the smoke env)
- Modify: `docs/NEXT_SESSION_TODO.md` (TODO-1 entry → addressed by the FP wave, pending merge; retention/rotation items untouched)
- Test: `node --check scripts/smoke-demo.mjs`

- [ ] **Step 1:** `.env.example` + deployment doc updates (exact var names from Task 2).
- [ ] **Step 2:** smoke step — mirror the surrounding step style (labeled failure via `readJson`/assert helpers); `node --check scripts/smoke-demo.mjs` green.
- [ ] **Step 3:** NEXT_SESSION_TODO update.
- [ ] **Step 4:** Commit — `docs: document SMTP env vars and add a reset-password smoke guard`.

---

## Post-branch (lead, after all tasks)

1. Full backend suite on a throwaway DB — expected new baseline **27 suites + 4 new/extended files ≈ 30 suites / ~250+ tests**, all green.
2. Lead review of the whole branch diff + FP audit checklist (`docs/FORGOT_PASSWORD_AUDIT.md`) filled with FP- IDs; offer the user the codex review over the branch diff before merge.
3. Merge `--no-ff` to `main` (after codex blockers, if any, are closed), push → Render auto-deploy; user adds the five `SMTP_*`/`MAIL_FROM_NAME` vars on Render; live acceptance: forgot-password on the deployed demo sends a real email and the full reset journey works.
