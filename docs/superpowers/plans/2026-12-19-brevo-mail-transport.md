# Brevo Mail Transport Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When `BREVO_API_KEY` (+ `SMTP_USER`) is set, `MailService` sends the password-reset email via Brevo's HTTP API; with it unset the existing nodemailer SMTP path is untouched.

**Architecture:** A config-detection branch inside `MailService`: a new private `sendViaBrevo()` (global `fetch` + `AbortController`, 15 s timeout) sits beside the existing `getTransporter().sendMail()` path, chosen after the unchanged daily cap. Cap, de/en templates, fire-and-forget, generic-200 and swallow-and-log semantics are all pre-existing and must not change.

**Tech Stack:** NestJS, TypeScript (strict), Jest. **Zero new dependencies.**

**Spec:** `docs/superpowers/specs/2026-12-19-brevo-mail-transport-design.md`

## Global Constraints

- Zero new dependencies: global `fetch` + `AbortController` only; nodemailer stays for the SMTP path.
- `apps/frontend` untouched; `apps/backend/src/modules/auth/**` untouched (fire-and-forget, generic-200, cap and templates keep current behavior).
- The daily cap (3/recipient/UTC day, Redis fixed window, fail-open) gates BOTH transports — it runs before the transport choice.
- All send failures are swallowed and logged under `[MailService]`; `sendPasswordResetEmail` always resolves.
- Brevo branch requires `BREVO_API_KEY && SMTP_USER` (SMTP_USER doubles as the verified Brevo sender); Brevo takes precedence when both paths are configured; no SMTP fallback after a Brevo failure.
- Existing SMTP unit tests keep passing without edits to their assertions; shared spec scaffolding may only gain the `fetch` stub and `BREVO_API_KEY` env hygiene.
- Tests only on a throwaway local DB via `TEST_DATABASE_URL` (docker compose Postgres) — never the production Supabase URL; never boot the backend.
- Commit messages: lowercase `feat:`/`docs:` prefix, no tool names or attributions.

## Review Focus

1. `BREVO_API_KEY` set without `SMTP_USER` → service must be inert (one warning, no request, no cap write) — a person would expect "no sender configured" to disable mail, not a 500 or a send with an empty sender. Pinned: Task 1 step 1, test "skips with a warning when BREVO_API_KEY is set without SMTP_USER".
2. Both transports configured (the Render reality: SMTP vars stay set + key added) → exactly one send, via Brevo — a person would expect one email, not two. Pinned: Task 1 step 1, test "uses Brevo when BREVO_API_KEY is set, without touching SMTP".
3. Brevo answers non-2xx (401 key, unverified sender) → quiet log under `[MailService]`, no throw, no SMTP fallback — the endpoint's generic-200 contract must hold. Pinned: Task 1 step 1, test "logs and swallows a Brevo non-2xx response without falling back to SMTP".
4. Brevo hangs → 15 s abort mapped to a clear logged error; the fire-and-forget promise settles (no dangling promise) — a person would expect the service to give up, not leak a pending promise per attempt. Pinned: Task 1 step 1, test "maps the 15 s Brevo timeout to a clear logged error".
5. Reset URL carries a query string (`?token=…`) → it reaches `htmlContent` verbatim, and `content-type` is `application/json` — a person would expect the link to work as-is. Pinned: Task 1 step 1, test "posts the exact Brevo request body".

---

### Task 1: Brevo branch in MailService + unit tests

**Files:**
- Modify: `apps/backend/src/modules/mail/mail.service.ts`
- Test: `apps/backend/src/modules/mail/mail.service.spec.ts`

**Interfaces:**
- Consumes: existing `consumeDailyCap(to)` (unchanged), existing de/en template build (unchanged), `process.env` gates.
- Produces: `MailService.isConfigured(): boolean` (signature unchanged, semantics now include the Brevo pair); new private `sendViaBrevo(to: string, subject: string, html: string): Promise<void>`; new module constants `BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email'`, `BREVO_TIMEOUT_MS = 15_000`, `BREVO_BODY_SNIPPET_MAX = 200`. No exported API changes.

- [ ] **Step 1: Write the failing tests** — add to the existing `describe('MailService')` block in `mail.service.spec.ts` (keep every existing test untouched):

  Shared scaffolding changes only:
  - Add `'BREVO_API_KEY'` to the env-save/delete list in `beforeAll` (same `prevEnv` pattern as the other five names).
  - Add `delete process.env.BREVO_API_KEY;` to `beforeEach`.
  - Add a `let fetchMock: jest.Mock;` set up in `beforeEach` with `fetchMock = jest.fn(); jest.stubGlobal('fetch', fetchMock);` and in `afterEach` add `jest.unstubGlobals();`.

  The nine new tests:

  ```ts
  it('uses Brevo when BREVO_API_KEY is set, without touching SMTP', async () => {
    setEnv();
    process.env.BREVO_API_KEY = 'brevo-key';
    fetchMock.mockResolvedValue({ ok: true, status: 201, text: async () => '' });
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'de')).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockedCreateTransport).not.toHaveBeenCalled();
  });

  it('isConfigured() is true with BREVO_API_KEY + SMTP_USER alone (SMTP_PASS unset)', () => {
    setEnv({ SMTP_PASS: '' });
    process.env.BREVO_API_KEY = 'brevo-key';

    expect(makeService().isConfigured()).toBe(true);
  });

  it('posts the exact Brevo request body', async () => {
    setEnv();
    process.env.BREVO_API_KEY = 'brevo-key';
    fetchMock.mockResolvedValue({ ok: true, status: 201, text: async () => '' });

    await makeService().sendPasswordResetEmail(EMAIL, RESET_URL, 'de');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'api-key': 'brevo-key', 'content-type': 'application/json' });
    const body = JSON.parse(init.body as string) as {
      sender: { email: string; name: string };
      to: { email: string }[];
      subject: string;
      htmlContent: string;
    };
    expect(body.sender).toEqual({ email: 'user', name: 'Doclos' });
    expect(body.to).toEqual([{ email: EMAIL }]);
    expect(body.subject).toBe('Doclos — Passwort zurücksetzen');
    expect(body.htmlContent).toContain(RESET_URL);
  });

  it('skips with a warning when BREVO_API_KEY is set without SMTP_USER', async () => {
    delete process.env.SMTP_USER;
    process.env.BREVO_API_KEY = 'brevo-key';
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'en')).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockedCreateTransport).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0); // cap never consumed
  });

  it('logs and swallows a Brevo non-2xx response without falling back to SMTP', async () => {
    setEnv();
    process.env.BREVO_API_KEY = 'brevo-key';
    fetchMock.mockResolvedValue({ ok: false, status: 401, text: async () => '{"code":"unauthorized"}' });
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'de')).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(String(logger.error.mock.calls[0][0])).toContain('401');
    expect(mockedCreateTransport).not.toHaveBeenCalled();
  });

  it('logs and swallows a fetch network error', async () => {
    setEnv();
    process.env.BREVO_API_KEY = 'brevo-key';
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'en')).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(String(logger.error.mock.calls[0][0])).toContain('ECONNREFUSED');
  });

  it('enforces the per-email daily cap on the Brevo branch', async () => {
    setEnv();
    process.env.BREVO_API_KEY = 'brevo-key';
    store.set(capKey(EMAIL), 3); // next attempt is over the cap
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'de')).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1); // the cap warning
  });

  it('maps the 15 s Brevo timeout to a clear logged error', async () => {
    setEnv();
    process.env.BREVO_API_KEY = 'brevo-key';
    fetchMock.mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('The operation was aborted')));
        }),
    );
    const service = makeService();

    const promise = service.sendPasswordResetEmail(EMAIL, RESET_URL, 'en');
    await jest.advanceTimersByTimeAsync(15_000);
    await expect(promise).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(String(logger.error.mock.calls[0][0])).toContain('timed out');
  });

  it('uses SMTP without calling fetch when BREVO_API_KEY is unset', async () => {
    setEnv();
    const service = makeService();

    await makeService().sendPasswordResetEmail(EMAIL, RESET_URL, 'de');

    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  ```

  Note on `setEnv({ SMTP_PASS: '' })`: the helper uses `??`, so an empty string passes through (not `'pass'`) — that is the point of that test. Note on test "skips with a warning…": the warn count is 1 because the unconfigured gate fires before the cap; keep the `store.size` assertion.

- [ ] **Step 2: Run the new tests to verify they fail**

  Run: `cd apps/backend && pnpm test -- mail.service.spec`
  Expected: the nine new tests FAIL (no Brevo branch yet — fetch never called / isConfigured false), the six existing tests still PASS.

- [ ] **Step 3: Implement the Brevo branch in `mail.service.ts`**

  Three parts, keeping every existing line that isn't named here intact:

  a) Module constants (beside the existing `DEFAULT_*` constants):
  ```ts
  const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';
  const BREVO_TIMEOUT_MS = 15_000;
  const BREVO_BODY_SNIPPET_MAX = 200;
  ```

  b) Config detection — replace the body of `isConfigured()` and add the private pair (update the `/** Credentials are the gate… */` doc comment to name both gates):
  ```ts
  isConfigured(): boolean {
    return this.isBrevoConfigured() || Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
  }

  /** Brevo needs the key AND a sender — SMTP_USER doubles as the verified Brevo sender. */
  private isBrevoConfigured(): boolean {
    return Boolean(process.env.BREVO_API_KEY && process.env.SMTP_USER);
  }
  ```

  c) In `sendPasswordResetEmail`, update the unconfigured warning to name both gates (e.g. `Mail transport not configured (set BREVO_API_KEY + SMTP_USER, or SMTP_USER/SMTP_PASS) — password reset email for ${to} skipped`) and replace the single `try`-block send with the branch (still inside the existing try/catch so all failures take the same quiet log):
  ```ts
  if (this.isBrevoConfigured()) {
    await this.sendViaBrevo(to, mail.subject, mail.html);
  } else {
    await this.getTransporter().sendMail({
      from: `"${fromName}" <${process.env.SMTP_USER}>`,
      to,
      ...mail,
    });
  }
  ```

  d) New private method (the timeout/error mapping is the algorithm the tests pin; place it before `consumeDailyCap`):
  ```ts
  /** POST the built mail to Brevo's transactional API. Throws for the caller's
   * catch to log. 2026-12-19 diagnosis: Render Free blocks outbound SMTP, so
   * production delivers via this HTTP API instead of nodemailer. */
  private async sendViaBrevo(to: string, subject: string, html: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BREVO_TIMEOUT_MS);
    try {
      const res = await fetch(BREVO_ENDPOINT, {
        method: 'POST',
        headers: {
          'api-key': process.env.BREVO_API_KEY!,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          sender: {
            email: process.env.SMTP_USER!,
            name: process.env.MAIL_FROM_NAME || DEFAULT_FROM_NAME,
          },
          to: [{ email: to }],
          subject,
          htmlContent: html,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const snippet = (await res.text().catch(() => '')).slice(0, BREVO_BODY_SNIPPET_MAX).trim();
        throw new Error(`Brevo API responded ${res.status}${snippet ? `: ${snippet}` : ''}`);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error(`Brevo request timed out after ${BREVO_TIMEOUT_MS / 1000}s`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  ```

- [ ] **Step 4: Run the whole spec to verify it passes**

  Run: `cd apps/backend && pnpm test -- mail.service.spec`
  Expected: 15 tests (6 existing + 9 new), 0 failed. Then `pnpm exec tsc --noEmit` — green.

- [ ] **Step 5: Commit**

  ```bash
  git add apps/backend/src/modules/mail/mail.service.ts apps/backend/src/modules/mail/mail.service.spec.ts
  git commit -m "feat: send password-reset mail via the Brevo HTTP API when BREVO_API_KEY is set"
  ```

### Task 2: Docs + branch-level verification

**Files:**
- Modify: `.env.example`
- Modify: `docs/DEPLOYMENT_RENDER.md`

**Interfaces:**
- Consumes: the shipped behavior of Task 1 (`BREVO_API_KEY` gate, `SMTP_USER` as sender, SMTP vars become inert).
- Produces: documentation only; nothing downstream.

- [ ] **Step 1: `.env.example` — add the key to the mail block** (after `MAIL_FROM_NAME="Doclos"`, same comment style as the SMTP block):

  ```
  # Brevo HTTP API transport (optional; Render Free blocks outbound SMTP, so the
  # deployed demo sends via Brevo instead). When BREVO_API_KEY + SMTP_USER are
  # set, Brevo takes precedence and SMTP_HOST/SMTP_PORT/SMTP_PASS become inert —
  # keep SMTP_USER: it doubles as the sender (the Gmail address verified in
  # Brevo). Locally (SMTP only) leave BREVO_API_KEY unset.
  BREVO_API_KEY=""
  ```

- [ ] **Step 2: `docs/DEPLOYMENT_RENDER.md` — extend §1.1** with the production path (append after the existing Gmail App Password steps, before §2). Facts that must appear: why (2026-12-19 diagnosis — outbound SMTP blocked on Render Free, HTTP API unaffected); the setup order (Brevo account → Senders & IP → verify the Gmail address — confirmation code arrives at that mailbox → SMTP & API → API keys → create a v3 key); the Render env (`BREVO_API_KEY=<key>`, keep `SMTP_USER` = the verified Gmail address, `MAIL_FROM_NAME`; the SMTP vars stay set but become inert); the behavior note (email goes via `POST https://api.brevo.com/v3/smtp/email`, failures log only under `[MailService]`, the endpoint still answers a generic 200); the accepted trade-off (`From: gmail.com` from Brevo IPs → elevated spam-folder risk). Phrasing free; facts binding.

- [ ] **Step 3: Branch-level verification**

  Run (from `apps/backend`):
  - `pnpm exec tsc --noEmit` → green
  - `pnpm lint` → green

  Full suite on a throwaway DB (never the production Supabase URL; run from repo root):
  ```bash
  docker compose -f docker/docker-compose.yml up -d postgres
  docker compose -f docker/docker-compose.yml exec -T postgres psql -U doclos -c 'DROP DATABASE IF EXISTS doclos_brevo_test; CREATE DATABASE doclos_brevo_test;'
  cd apps/backend && TEST_DATABASE_URL=postgresql://doclos:doclos_dev_password@localhost:5432/doclos_brevo_test pnpm test
  ```
  Expected: 0 failed suites/tests; record the actual suite/test count in the report (the pre-wave baseline is stale — do not assert a specific number).

- [ ] **Step 4: Commit**

  ```bash
  git add .env.example docs/DEPLOYMENT_RENDER.md
  git commit -m "docs: document the Brevo mail transport for production deploys"
  ```
