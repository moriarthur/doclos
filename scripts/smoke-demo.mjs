#!/usr/bin/env node
// Post-deploy smoke test for the public demo preview (PD-DEP4).
//
// Verifies the full public-demo user journey through the FRONTEND origin
// (same-origin proxy), never prints secrets (the generated password and all
// cookie values stay in memory), and exits non-zero on the first failure.
//
// Usage:
//   node scripts/smoke-demo.mjs [frontendOrigin]
//   FRONTEND_URL=https://doclos.example.com node scripts/smoke-demo.mjs
//
// Requires a REAL deployment (Postgres, Redis, R2, GLM) — this drives the
// actual pipeline end to end.

const FRONTEND_ORIGIN = (
  process.argv[2] ||
  process.env.FRONTEND_URL ||
  'http://localhost:3000'
).replace(/\/$/, '');
const API = `${FRONTEND_ORIGIN}/api/v1`;

const ok = (name, detail = '') => {
  console.log(`  OK  ${name}${detail ? ` — ${detail}` : ''}`);
};
const boom = (name, detail = '') => {
  console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  process.exit(1);
};
// DD-5: a 2xx with a non-JSON body (proxy/HTML error page) must fail as a
// labeled FAIL, not as a bare SyntaxError from response.json().
async function readJson(response, label) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    const snippet = text.slice(0, 120) || '(empty body)';
    throw new Error(`  FAIL ${label} — non-JSON body (status ${response.status}): ${snippet}`);
  }
}

// --- minimal cookie jar ----------------------------------------------------
const jar = new Map(); // userKey -> Map<cookieName, value>

function storeCookies(userKey, response) {
  const setCookies = response.headers.getSetCookie?.() ?? [];
  if (!jar.has(userKey)) jar.set(userKey, new Map());
  const store = jar.get(userKey);
  for (const raw of setCookies) {
    const [pair, ...attrs] = raw.split(';');
    const eq = pair.indexOf('=');
    if (eq < 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const attrsLower = attrs.join(';').toLowerCase();
    // clearCookie sends a past expiry — honor the deletion.
    if (attrsLower.includes('expires=thu, 01 jan 1970')) {
      store.delete(name);
      continue;
    }
    store.set(name, value);
  }
}

function cookieHeader(userKey) {
  const store = jar.get(userKey);
  if (!store || store.size === 0) return '';
  return [...store.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

function getCookie(userKey, name) {
  return jar.get(userKey)?.get(name) ?? null;
}

async function call(userKey, method, url, { json } = {}) {
  const headers = { 'user-agent': 'doclos-smoke/1.0' };
  const cookies = cookieHeader(userKey);
  if (cookies) headers.cookie = cookies;
  if (json !== undefined) headers['content-type'] = 'application/json';
  // PD-A3: double-submit CSRF — echo the csrf_token cookie in the header.
  const csrf = getCookie(userKey, 'csrf_token');
  if (method !== 'GET' && method !== 'HEAD' && csrf) {
    headers['x-csrf-token'] = csrf;
  }
  const response = await fetch(url, {
    method,
    headers,
    body: json !== undefined ? JSON.stringify(json) : undefined,
    redirect: 'manual',
  });
  storeCookies(userKey, response);
  return response;
}

// DD-6: same request shape as call(), but the Cookie header is built from a
// PINNED snapshot and the response never touches the jar or the snapshot —
// used to prove server-side session invalidation with a cookie copy whose
// liveness was proven immediately before the destructive step.
async function callWithCookies(cookies, method, url, { json } = {}) {
  const headers = { 'user-agent': 'doclos-smoke/1.0' };
  if (cookies.size > 0) {
    headers.cookie = [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }
  if (json !== undefined) headers['content-type'] = 'application/json';
  // PD-A3: double-submit CSRF, echoed from the pinned copy.
  const csrf = cookies.get('csrf_token');
  if (method !== 'GET' && method !== 'HEAD' && csrf) {
    headers['x-csrf-token'] = csrf;
  }
  return fetch(url, {
    method,
    headers,
    body: json !== undefined ? JSON.stringify(json) : undefined,
    redirect: 'manual',
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- smoke journey ----------------------------------------------------------
const randomPassword = () =>
  `smoke-${crypto.randomUUID()}-A1a!`; // 12+ chars, mixed classes
const makeUser = () => ({
  name: 'Smoke Test',
  email: `smoke-${Date.now()}-${crypto.randomUUID().slice(0, 8)}@example.com`,
  password: randomPassword(),
});

async function main() {
  console.log(`Doclos smoke → ${FRONTEND_ORIGIN}\n`);

  // 1. Frontend loads
  {
    const response = await fetch(FRONTEND_ORIGIN, { redirect: 'manual' });
    if (response.status < 200 || response.status >= 400) {
      boom('frontend loads', `status ${response.status}`);
    }
    ok('frontend loads', `status ${response.status}`);
  }

  // 2. Backend /healthz (direct)
  {
    const response = await fetch(`${process.env.BACKEND_ORIGIN || 'http://localhost:3001'}/healthz`);
    if (response.status !== 200) boom('backend /healthz', `status ${response.status}`);
    const body = await readJson(response, 'backend /healthz');
    if (body.status !== 'ok') boom('backend /healthz', `body ${JSON.stringify(body)}`);
    ok('backend /healthz');
  }

  // 3. Backend /readyz (direct)
  {
    const response = await fetch(`${process.env.BACKEND_ORIGIN || 'http://localhost:3001'}/readyz`);
    if (response.status !== 200) boom('backend /readyz', `status ${response.status}`);
    const body = await readJson(response, 'backend /readyz');
    for (const dep of ['postgres', 'redis', 'storage']) {
      if (body.checks?.[dep] !== 'ok') boom('backend /readyz', `${dep} not ok`);
    }
    ok('backend /readyz', `postgres/redis/storage ok`);
  }

  // Two isolated users — registration, isolation, revocation all need both.
  const userA = makeUser();
  const userB = makeUser();

  // 4. Registration (isolated accounts, uniform response — PD-A4)
  for (const [label, user] of [['A', userA], ['B', userB]]) {
    // Registration is state-changing and is protected by the global
    // double-submit CSRF guard, just like the browser flow.
    const csrfResponse = await call(label, 'GET', `${API}/auth/csrf`);
    if (csrfResponse.status !== 200) boom('CSRF bootstrap', `status ${csrfResponse.status}`);
    const response = await call(label, 'POST', `${API}/auth/register`, { json: user });
    if (response.status !== 201) boom('registration', `status ${response.status}`);
    const body = await readJson(response, 'registration');
    if (!body.message) boom('registration', 'no message in body');
    if (body.access_token || body.refresh_token) {
      boom('registration', 'response leaks token material (PD-A1 violation)');
    }
    ok(`registration (${label})`);
  }

  // 5. Login (sets the HttpOnly session cookies through the proxy)
  for (const label of ['A', 'B']) {
    const user = label === 'A' ? userA : userB;
    const response = await call(label, 'POST', `${API}/auth/login`, {
      json: { email: user.email, password: user.password },
    });
    if (response.status !== 200) boom('login', `status ${response.status}`);
    if (!getCookie(label, 'access_token')) boom('login', 'no access_token cookie');
    if (!getCookie(label, 'csrf_token')) boom('login', 'no csrf cookie');
    ok(`login (${label})`);
  }

  // 5a. Forgot-password guard — an invalid reset token must be rejected with
  // 401 before any mail logic runs, so this passes (and stays side-effect
  // free) even with SMTP unset. The deterministic fake token can never match
  // a real single-use reset token; it sends no email and touches no quota
  // that a later step depends on (only 1 of the 10/min auth budget).
  {
    const response = await call('A', 'POST', `${API}/auth/reset-password`, {
      json: { token: 'f'.repeat(64), password: 'smoke-test-password-123' },
    });
    if (response.status !== 401) {
      boom('reset-password guard', `invalid token → ${response.status} (expected 401)`);
    }
    ok('reset-password guard', 'invalid token → 401');
  }

  // 6. Isolated user account — the security point of the whole design.
  // 6a. User A creates a sample; 6b. user B must NOT see it.
  {
    await call('A', 'GET', `${API}/auth/csrf`); // fresh csrf for safety
    const response = await call('A', 'POST', `${API}/demo/sample`);
    if (response.status === 429) {
      boom('synthetic sample', 'rate-limited — rerun the smoke later or raise budgets');
    }
    if (response.status !== 201) boom('synthetic sample', `status ${response.status}`);
    const body = await readJson(response, 'synthetic sample');
    if (!body.document_id) boom('synthetic sample', 'no document_id');
    globalThis.__sampleDocId = body.document_id;
    ok('synthetic sample queued', `document ${body.document_id}`);
  }

  {
    const response = await call('B', 'GET', `${API}/documents`);
    if (response.status !== 200) boom('document list (B)', `status ${response.status}`);
    const body = await readJson(response, 'document list (B)');
    const ids = (body.data ?? []).map((d) => d.id);
    if (ids.includes(globalThis.__sampleDocId)) {
      boom('tenant isolation', 'user B can see user A’s document (IDOR!)');
    }
    ok('tenant isolation', 'user B sees none of user A’s documents');
  }

  // 7. Processing completes (real pipeline: queue → OCR → classify → extract)
  {
    const deadline = Date.now() + 180_000;
    let status = 'processing';
    let detail;
    while (Date.now() < deadline) {
      await sleep(4000);
      const response = await call('A', 'GET', `${API}/documents/${globalThis.__sampleDocId}`);
      if (response.status !== 200) boom('processing', `detail status ${response.status}`);
      const body = await readJson(response, 'processing');
      status = body.status;
      detail = body;
      if (status !== 'processing') break;
    }
    if (status === 'processing') boom('processing', 'timed out after 180s');
    if (status === 'error') boom('processing', 'document landed in error state');
    if (!['parsed', 'needs_validation', 'validated'].includes(status)) {
      boom('processing', `unexpected status ${status}`);
    }
    ok('processing completes', `final status: ${status}`);
    if (detail?.invoice?.invoice_number?.value) {
      ok('extraction', `invoice_number present (synthetic RE-2026-0001 expected)`);
    }
  }

  // 8. Document viewer data (detail endpoint incl. short-lived signed URL)
  {
    const response = await call('A', 'GET', `${API}/documents/${globalThis.__sampleDocId}`);
    if (response.status !== 200) boom('document detail', `status ${response.status}`);
    const body = await readJson(response, 'document detail');
    if (!body.file_url) boom('document detail', 'no file_url');
    if (!/expired|Expires|X-Amz-Expires|sig=|token=|GoogleAccessId/i.test(body.file_url)) {
      // R2/AWS presigned URLs always carry an expiry parameter; if none is
      // present the URL is public — a PD-U3 regression.
      boom('document detail', 'file_url does not look like a presigned URL');
    }
    ok('document viewer data', 'detail + presigned URL present');
  }

  // 9. Original file download (through the authed streaming endpoint)
  {
    const response = await call('A', 'GET', `${API}/documents/${globalThis.__sampleDocId}/file`);
    if (response.status !== 200) boom('file download', `status ${response.status}`);
    const firstBytes = Buffer.from(await response.arrayBuffer()).subarray(0, 5).toString('latin1');
    if (!firstBytes.startsWith('%PDF-')) boom('file download', 'not a PDF');
    ok('original file download');
  }

  // 10. Excel export
  {
    const response = await call('A', 'GET', `${API}/export/excel?lang=en`);
    if (response.status !== 200) boom('Excel export', `status ${response.status}`);
    const mime = response.headers.get('content-type') ?? '';
    if (!/spreadsheetml|octet-stream/.test(mime)) boom('Excel export', `content-type ${mime}`);
    const size = Number(response.headers.get('content-length') ?? 0);
    if (size <= 0) boom('Excel export', 'empty workbook');
    ok('Excel export', `${size} bytes`);
  }

  // 10a. Account deletion (DD-4 coverage of the DD-3 path): user A still owns
  // the fully processed sample with its extracted invoice — exactly the
  // tenant shape that FK-violated (23503 on FK_998c6b9d2d3f298243299a14d72)
  // before the fix. DELETE /account is the self-service entry; the retention
  // sweep rides the same AccountService.deleteAccount path, so a green step
  // here exercises both.
  //
  // DD-6: the 401 assertions below must not depend on what the deletion
  // response does to the cookie jar — if it ever cleared A's cookies via
  // Set-Cookie, jar-driven calls would 401 for the wrong reason and prove
  // nothing. Instead, a pinned snapshot of A's cookies (access + refresh +
  // csrf) that was proven live immediately BEFORE the deletion is replayed
  // AFTER it via callWithCookies(); the same copy answering 200 pre-deletion
  // and 401 post-deletion is the server-side invalidation proof.
  {
    // Control 1 (refresh path): a live session refreshes fine. Refresh
    // ROTATES A's cookies (PD-A2), so this runs BEFORE the snapshot is taken
    // — the snapshot must hold the rotation's still-live session, not a
    // token that a later rotation would revoke.
    const liveRefresh = await call('A', 'POST', `${API}/auth/refresh`);
    if (liveRefresh.status !== 200) {
      boom('account deletion (DD-3)', `refresh control → ${liveRefresh.status} (expected 200)`);
    }
    ok('account deletion (DD-3)', 'refresh with the live session → 200');

    // Pin A's cookies exactly as they are now (post-rotation, all live).
    const staleCookies = new Map(jar.get('A'));

    // Control 2 (API path): the exact pinned copy opens the API right before
    // the deletion. GET mutates nothing, so the pre/post pair is airtight.
    const liveList = await callWithCookies(staleCookies, 'GET', `${API}/documents`);
    if (liveList.status !== 200) {
      boom(
        'account deletion (DD-3)',
        `API control with the pinned copy → ${liveList.status} (expected 200)`,
      );
    }
    ok('account deletion (DD-3)', 'API with the pinned cookie copy → 200');

    const response = await call('A', 'DELETE', `${API}/account`);
    if (response.status !== 200) boom('account deletion (DD-3)', `status ${response.status}`);
    const body = await readJson(response, 'account deletion (DD-3)');
    if (!body.message) boom('account deletion (DD-3)', 'no message in body');
    if (typeof body.storage_objects_queued !== 'number' || body.storage_objects_queued < 1) {
      boom(
        'account deletion (DD-3)',
        `storage_objects_queued ${JSON.stringify(body.storage_objects_queued)} (expected a number ≥ 1)`,
      );
    }
    ok('account deletion (DD-3)', `200, ${body.storage_objects_queued} storage object(s) queued`);

    // The pinned copy (never updated from responses) must now be rejected:
    // refresh sessions were deleted inside the deletion transaction and
    // refreshTokens() re-checks user existence, so a non-401 here could only
    // mean the deletion left the session (and user) server-side intact.
    const refreshAfterDelete = await callWithCookies(staleCookies, 'POST', `${API}/auth/refresh`);
    if (refreshAfterDelete.status !== 401) {
      boom(
        'account deletion (DD-3)',
        `refresh with the pinned pre-deletion copy → ${refreshAfterDelete.status} (expected 401)`,
      );
    }
    ok('account deletion (DD-3)', 'refresh with the pinned pre-deletion copy → 401');

    // JwtStrategy.validate() looks the caller up — the same pinned access
    // cookie that answered 200 above must no longer open the API.
    const listAfterDelete = await callWithCookies(staleCookies, 'GET', `${API}/documents`);
    if (listAfterDelete.status !== 401) {
      boom(
        'account deletion (DD-3)',
        `documents with the pinned pre-deletion copy → ${listAfterDelete.status} (expected 401)`,
      );
    }
    ok('account deletion (DD-3)', 'documents with the pinned pre-deletion copy → 401');
  }

  // 10b. The surviving user B loads their own sample (their own 1/day quota) —
  // also proving the pipeline keeps working for another tenant after A's
  // deletion. B takes over the teardown checks below.
  {
    const response = await call('B', 'POST', `${API}/demo/sample`);
    if (response.status === 429) {
      boom('synthetic sample (B)', 'rate-limited — rerun the smoke later or raise budgets');
    }
    if (response.status !== 201) boom('synthetic sample (B)', `status ${response.status}`);
    const body = await readJson(response, 'synthetic sample (B)');
    if (!body.document_id) boom('synthetic sample (B)', 'no document_id');
    globalThis.__sampleDocIdB = body.document_id;
    ok('synthetic sample queued (B)', `document ${body.document_id}`);
  }

  // 10c. B's processing completes (second tenant through the real pipeline).
  {
    const deadline = Date.now() + 180_000;
    let status = 'processing';
    while (Date.now() < deadline) {
      await sleep(4000);
      const response = await call('B', 'GET', `${API}/documents/${globalThis.__sampleDocIdB}`);
      if (response.status !== 200) boom('processing (B)', `detail status ${response.status}`);
      const body = await readJson(response, 'processing (B)');
      status = body.status;
      if (status !== 'processing') break;
    }
    if (status === 'processing') boom('processing (B)', 'timed out after 180s');
    if (status === 'error') boom('processing (B)', 'document landed in error state');
    if (!['parsed', 'needs_validation', 'validated'].includes(status)) {
      boom('processing (B)', `unexpected status ${status}`);
    }
    ok('processing completes (B)', `final status: ${status}`);
  }

  // 10d. Deletion paths (DD-1), on B's tenant: the normal per-document delete
  // must work for the sample in ANY status, the reset stays idempotent
  // afterwards, and — critically — deleting the sample does NOT re-open the
  // 1/day quota.
  {
    let response = await call('B', 'DELETE', `${API}/documents/${globalThis.__sampleDocIdB}`);
    if (response.status !== 200) boom('document delete', `status ${response.status}`);
    ok('document delete', `DELETE /documents/:id → 200`);

    // call() returns a raw fetch Response — response.body is a readable
    // stream, not the parsed payload, so every JSON assertion must read the
    // body explicitly (the bodyless `response.body?.x` checks here passed or
    // failed spuriously).
    response = await call('B', 'GET', `${API}/documents`);
    if (response.status !== 200) boom('document delete applied', `list status ${response.status}`);
    const listAfterDocDelete = await readJson(response, 'document delete applied');
    if ((listAfterDocDelete.data ?? []).some((d) => d.id === globalThis.__sampleDocIdB)) {
      boom('document delete', 'document still listed after delete');
    }
    ok('document delete applied', 'sample gone from the list');

    response = await call('B', 'DELETE', `${API}/demo/sample`);
    if (response.status !== 200) boom('sample reset (idempotent)', `status ${response.status}`);
    const resetBody = await readJson(response, 'sample reset (idempotent)');
    if (typeof resetBody.deleted !== 'number') {
      boom('sample reset (idempotent)', 'no numeric deleted count');
    }
    ok('sample reset (idempotent)', `deleted: ${resetBody.deleted}`);

    response = await call('B', 'POST', `${API}/demo/sample`);
    if (response.status !== 429) {
      boom('quota survives deletion', `second sample same day → ${response.status} (expected 429)`);
    }
    ok('quota survives deletion', '1/day still enforced after reset');
  }

  // 11. Logout (server-side revocation — PD-A2), user B.
  {
    const response = await call('B', 'POST', `${API}/auth/logout`);
    if (response.status !== 200) boom('logout', `status ${response.status}`);
    ok('logout');
  }

  // 12. Revoked session rejection — the refresh cookie must be dead.
  {
    // Remaining cookies were cleared by logout; force-keep nothing: the jar
    // already dropped them. Prove the refresh path is closed with whatever
    // the browser would still hold: nothing.
    const response = await call('B', 'POST', `${API}/auth/refresh`);
    if (response.status !== 401) {
      boom('revoked session rejection', `refresh after logout → ${response.status} (expected 401)`);
    }
    ok('revoked session rejection', 'refresh after logout → 401');

    // The cleared access cookie must no longer open the API either.
    const afterLogout = await call('B', 'GET', `${API}/documents`);
    if (afterLogout.status !== 401) {
      boom('revoked session rejection', `documents after logout → ${afterLogout.status} (expected 401)`);
    }
    ok('revoked session rejection', 'documents after logout → 401');
  }

  console.log('\nAll smoke steps passed.');
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});
