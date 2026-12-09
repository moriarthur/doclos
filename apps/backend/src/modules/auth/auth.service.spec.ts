import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { QueryFailedError } from 'typeorm';
import {
  AuthService,
  PASSWORD_RESET_DONE_MESSAGE,
  PASSWORD_RESET_REQUESTED_MESSAGE,
  REGISTER_SUCCESS_MESSAGE,
} from './auth.service';
import { ForgotPasswordDto } from './dto/forgot-password.dto';

// PD-A2 (public-demo audit): refresh sessions — rotation, reuse detection,
// revocation. Repos and JwtService are mocked; sessions live in a Map keyed
// by token hash, exactly what the production table stores.
describe('AuthService refresh sessions', () => {
  const sha256 = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

  type Tokens = { access_token: string; refresh_token: string };

  const makeHarness = () => {
    const sessions = new Map<string, Record<string, unknown>>();
    let tokenCounter = 0;
    const users = new Map<string, Record<string, unknown>>([
      ['u1', { id: 'u1', email: 'a@x.com', password_hash: '$2a$10$hashed' }],
      ['u2', { id: 'u2', email: 'b@x.com', password_hash: '$2a$10$hashed' }],
    ]);

    const sessionsRepository = {
      create: (x: Record<string, unknown>) => ({ revoked_at: null, last_used_at: null, ...x }),
      save: async (s: Record<string, unknown>) => {
        sessions.set(s.token_hash as string, { ...s });
        return s;
      },
      findOne: async ({ where }: { where: { token_hash: string } }) =>
        sessions.get(where.token_hash) ?? null,
      update: async (criteria: Record<string, unknown>, patch: Record<string, unknown>) => {
        // `revoked_at` in criteria mirrors the service's IsNull() condition —
        // only touch sessions that are still live.
        const onlyUnrevoked = 'revoked_at' in criteria;
        for (const s of sessions.values()) {
          if (criteria.token_hash !== undefined && s.token_hash !== criteria.token_hash) continue;
          if (criteria.user_id !== undefined && s.user_id !== criteria.user_id) continue;
          if (onlyUnrevoked && s.revoked_at) continue;
          Object.assign(s, patch);
        }
      },
      delete: async () => undefined,
    };

    const usersRepository = {
      findOne: async ({ where }: { where: { id?: string; email?: string } }) => {
        if (where.id) return users.get(where.id) ?? null;
        for (const u of users.values()) if (u.email === where.email) return u;
        return null;
      },
      create: (x: Record<string, unknown>) => ({ id: 'u-new', ...x }),
      save: async (u: Record<string, unknown>) => {
        users.set(u.id as string, u);
        return u;
      },
    };

    const jwtService = {
      verify: (token: string) => {
        // Only tokens this harness signed verify.
        if (!token.startsWith('rt-') && !token.startsWith('at-')) {
          throw new Error('jwt malformed');
        }
        const [prefix, sub] = token.split('|');
        return { sub, type: prefix.startsWith('rt') ? 'refresh' : 'access' };
      },
      sign: (payload: { sub: string; type: string }) => {
        const token =
          payload.type === 'refresh'
            ? `rt-${++tokenCounter}|${payload.sub}|sig${tokenCounter}`
            : `at-${++tokenCounter}|${payload.sub}|sig${tokenCounter}`;
        return token;
      },
    };

    const service = Object.create(AuthService.prototype) as AuthService;
    Object.defineProperty(service, 'usersRepository', {
      configurable: true, value: usersRepository });
    Object.defineProperty(service, 'refreshSessionsRepository', {
      configurable: true, value: sessionsRepository });
    Object.defineProperty(service, 'jwtService', {
      configurable: true, value: jwtService });
    Object.defineProperty(service, 'logger', {
      configurable: true, value: { warn: jest.fn(), log: jest.fn() } });

    // Token issuance under test: generateTokens is private, so the harness
    // reaches it through one typed cast instead of driving the register path.
    const issue = async (userId: string): Promise<Tokens> =>
      (
        service as unknown as {
          generateTokens: (id: string) => Promise<Tokens>;
        }
      ).generateTokens(userId);

    return { service, sessions, issue };
  };

  it('token issuance stores only the hash of the refresh token, never the token', async () => {
    const { sessions, issue } = makeHarness();
    const tokens = await issue('u1');
    const hashes = [...sessions.keys()];
    expect(hashes).toHaveLength(1);
    expect(hashes[0]).toBe(sha256(tokens.refresh_token));
    // The stored hash must not contain (or equal) the raw token material.
    expect(sessions.get(hashes[0])!.token_hash).toBe(sha256(tokens.refresh_token));
  });

  it('refresh rotates: old token revoked, new pair issued', async () => {
    const { service, sessions, issue } = makeHarness();
    const first = await issue('u1');

    const second = await service.refreshTokens({ refresh_token: first.refresh_token });
    expect(second.refresh_token).not.toBe(first.refresh_token);

    // Old session is revoked, new one is live.
    const oldSession = sessions.get(sha256(first.refresh_token))!;
    const newSession = sessions.get(sha256(second.refresh_token))!;
    expect(oldSession.revoked_at).toBeTruthy();
    expect(newSession.revoked_at).toBeNull();
  });

  it('an access token against the refresh endpoint is rejected (401)', async () => {
    const { service, issue } = makeHarness();
    const { access_token } = await issue('u1');
    await expect(
      service.refreshTokens({ refresh_token: access_token }),
    ).rejects.toMatchObject({ status: 401 } satisfies Record<string, unknown>);
  });

  it('a token with no session row is rejected (purged / never issued)', async () => {
    const { service } = makeHarness();
    await expect(
      service.refreshTokens({ refresh_token: 'rt-999|u1|forged-but-signed-shape' }),
    ).rejects.toMatchObject({ status: 401 } satisfies Record<string, unknown>);
  });

  it('reuse of a rotated refresh token revokes the whole user chain (401)', async () => {
    const { service, sessions, issue } = makeHarness();
    const first = await issue('u1');
    const second = await service.refreshTokens({ refresh_token: first.refresh_token });

    await expect(
      service.refreshTokens({ refresh_token: first.refresh_token }),
    ).rejects.toMatchObject({ status: 401 } satisfies Record<string, unknown>);

    // Theft response: BOTH the rotated-away and the current token are dead.
    expect(sessions.get(sha256(first.refresh_token))!.revoked_at).toBeTruthy();
    expect(sessions.get(sha256(second.refresh_token))!.revoked_at).toBeTruthy();
  });

  it('reuse detection is scoped to the affected user', async () => {
    const { service, sessions, issue } = makeHarness();
    const a1 = await issue('u1');
    const b1 = await issue('u2');

    await service.refreshTokens({ refresh_token: a1.refresh_token });
    // User A replays an old token → user A's chain burns…
    await expect(
      service.refreshTokens({ refresh_token: a1.refresh_token }),
    ).rejects.toMatchObject({ status: 401 } satisfies Record<string, unknown>);

    // …but user B's session is untouched and still refreshes.
    expect(sessions.get(sha256(b1.refresh_token))!.revoked_at).toBeNull();
    await expect(
      service.refreshTokens({ refresh_token: b1.refresh_token }),
    ).resolves.toMatchObject({ refresh_token: expect.any(String) });
  });

  it('logout revokes the session server-side; further refresh fails', async () => {
    const { service, issue } = makeHarness();
    const tokens = await issue('u1');

    await service.logout(tokens.refresh_token);

    await expect(
      service.refreshTokens({ refresh_token: tokens.refresh_token }),
    ).rejects.toMatchObject({ status: 401 } satisfies Record<string, unknown>);
  });

  it('logout is idempotent for unknown tokens', async () => {
    const { service } = makeHarness();
    await expect(service.logout('rt-404|u1|nope')).resolves.toMatchObject({
      message: 'Logged out',
    });
  });

  it('refresh is pinned to the issuing user (session lookup by hash)', async () => {
    const { service, issue } = makeHarness();
    const a = await issue('u1');
    const rotated = await service.refreshTokens({ refresh_token: a.refresh_token });
    // The new tokens belong to the SAME user — a token can never mint
    // sessions for anyone else.
    expect(rotated.refresh_token).toContain('|u1|');
    expect(rotated.access_token).toContain('|u1|');
  });

  describe('PD-A4: registration does not leak email existence', () => {
    const usersRepositoryWith = (existingEmails: string[]) => {
      const users = new Map(existingEmails.map((e) => [e, { id: 'u-x', email: e }]));
      return {
        findOne: async ({ where }: { where: { id?: string; email?: string } }) => {
          if (where.id) return users.get(where.id) ?? null;
          return where.email && users.has(where.email) ? users.get(where.email)! : null;
        },
        create: (x: Record<string, unknown>) => ({ id: 'u-new', ...x }),
        save: async (u: Record<string, unknown>) => u,
      };
    };

    const makeRegisterService = (existingEmails: string[]) => {
      const { service } = makeHarness();
      Object.defineProperty(service, 'usersRepository', {
      configurable: true,
        value: usersRepositoryWith(existingEmails),
      });
      Object.defineProperty(service, 'refreshSessionsRepository', {
      configurable: true,
        value: {
          create: (x: object) => x,
          save: async (x: object) => x,
          delete: async () => undefined,
        },
      });
      return service;
    };

    it('a duplicate registration answers the same body as a fresh one', async () => {
      const fresh = await makeRegisterService([]).register({
        email: 'Newcomer@x.com',
        password: 'long-enough-password',
        name: 'N',
      });
      const duplicate = await makeRegisterService(['taken@x.com']).register({
        email: 'TAKEN@x.com',
        password: 'whatever-password',
        name: 'D',
      });
      expect(duplicate).toEqual(fresh);
      expect(duplicate.message).toContain('You can now log in');
    });
  });

  // MF-1: the findOne existence guard is not atomic — two concurrent
  // registrations can both pass it, and the loser's INSERT dies on the
  // users.email unique constraint (pg 23505). The catch path must absorb that
  // one error into the uniform PD-A4 body; everything else rethrows.
  describe('MF-1: duplicate-registration race (lost insert)', () => {
    const emailConstraint = 'UQ_97672ac88f789774dd47f7c8be3';

    // A genuine QueryFailedError, built the way typeorm 0.3.30 builds it in
    // production: the driver's pg error object (severity, code, detail,
    // schema, table, constraint…) wrapped as driverError — the constructor
    // then copies those properties onto the QueryFailedError itself. That is
    // the exact shape a losing INSERT rejects with, not a hand-rolled mock.
    const makeUniqueViolation = (constraint: string) => {
      const driverError = Object.assign(
        new Error(`duplicate key value violates unique constraint "${constraint}"`),
        {
          length: 218,
          severity: 'ERROR',
          code: '23505',
          detail: 'Key (email)=(taken@x.com) already exists.',
          schema: 'public',
          table: 'users',
          constraint,
          file: 'nbtinsert.c',
          line: '441',
          routine: '_bt_check_unique',
        },
      );
      return new QueryFailedError('INSERT INTO "users"("email", "name", "password_hash") VALUES ($1, $2, $3)', [], driverError);
    };

    const makeRaceService = (saveError: Error) => {
      const { service } = makeHarness();
      let lookups = 0;
      const save = jest.fn(async () => {
        throw saveError;
      });
      Object.defineProperty(service, 'usersRepository', {
        configurable: true,
        value: {
          findOne: async ({ where }: { where: { id?: string; email?: string } }) => {
            lookups += 1;
            // First lookup = the register() guard inside the race window: the
            // concurrent row is committed but not yet visible, so the guard
            // misses it and register() proceeds to the doomed INSERT.
            if (lookups === 1) return null;
            return where.email === 'taken@x.com' ? { id: 'u-race', email: 'taken@x.com' } : null;
          },
          create: (x: Record<string, unknown>) => ({ id: 'u-new', ...x }),
          save,
        },
      });
      return { service, save };
    };

    it('the race loser answers the uniform success body instead of the 23505', async () => {
      const { service, save } = makeRaceService(makeUniqueViolation(emailConstraint));
      const result = await service.register({
        email: 'Taken@x.com',
        password: 'long-enough-password',
        name: 'R',
      });
      // The insert path was really taken (the guard missed) and save really
      // threw the genuine QueryFailedError before the catch absorbed it.
      expect(save).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ message: REGISTER_SUCCESS_MESSAGE });
    });

    it('a unique violation on ANY OTHER constraint is rethrown untouched', async () => {
      const other = makeUniqueViolation('UQ_refresh_sessions_token_hash');
      const { service } = makeRaceService(other);
      await expect(
        service.register({ email: 'Taken@x.com', password: 'long-enough-password', name: 'R' }),
      ).rejects.toBe(other);
    });

    it('failures that are not unique violations propagate untouched', async () => {
      const boom = new Error('connection terminated unexpectedly');
      const { service } = makeRaceService(boom);
      await expect(
        service.register({ email: 'Taken@x.com', password: 'long-enough-password', name: 'R' }),
      ).rejects.toBe(boom);
    });

    it('detection still works when the pg properties live only on driverError', async () => {
      const violation = makeUniqueViolation(emailConstraint);
      // Simulates a typeorm without the driver-property copy: only the
      // declared driverError path carries code/constraint.
      const withProps = violation as unknown as Record<string, unknown>;
      delete withProps.code;
      delete withProps.constraint;
      const { service } = makeRaceService(violation);
      await expect(
        service.register({ email: 'Taken@x.com', password: 'long-enough-password', name: 'R' }),
      ).resolves.toEqual({ message: REGISTER_SUCCESS_MESSAGE });
    });
  });

  // Forgot-password (Task 3): the endpoint must not answer "does this email
  // exist" — unknown and existing addresses get the byte-identical generic
  // body (same discipline as PD-A4 for registration). Only the token row and
  // the mail call tell the two paths apart, and neither is visible to the
  // caller. Tokens are stored hashed only (sha256 of the raw material), and
  // the mail call is fire-and-forget so the response never waits on SMTP.
  describe('Forgot password: generic answer, hashed token, lazy cleanup', () => {
    const makeHarness = (opts?: { mailConfigured?: boolean }) => {
      const tokens = new Map<string, Record<string, unknown>>(); // keyed by token_hash
      const users = new Map<string, Record<string, unknown>>([
        ['u1', { id: 'u1', email: 'a@x.com' }],
      ]);
      const lookedUpEmails: (string | undefined)[] = [];

      const tokensRepository = {
        create: (x: Record<string, unknown>) => ({ ...x }),
        save: async (t: Record<string, unknown>) => {
          tokens.set(t.token_hash as string, { ...t });
          return t;
        },
        delete: async () => {
          // Mirrors the service's `expires_at: LessThan(new Date())` criterion.
          for (const [hash, t] of [...tokens]) {
            if ((t.expires_at as Date).getTime() < Date.now()) tokens.delete(hash);
          }
        },
      };

      const usersRepository = {
        findOne: async ({ where }: { where: { email?: string } }) => {
          lookedUpEmails.push(where.email);
          // The map is keyed by user id — find by email like the repo would.
          for (const u of users.values()) if (u.email === where.email) return u;
          return null;
        },
      };

      const mailService = {
        isConfigured: jest.fn(() => opts?.mailConfigured ?? true),
        // Explicit signature (house style: jest.fn<ret, [args]>) so the
        // captured call args are typed in assertions.
        sendPasswordResetEmail: jest.fn<Promise<void>, [string, string, 'de' | 'en']>(
          async () => undefined,
        ),
      };

      const service = Object.create(AuthService.prototype) as AuthService;
      Object.defineProperty(service, 'usersRepository', { configurable: true, value: usersRepository });
      Object.defineProperty(service, 'passwordResetTokensRepository', {
        configurable: true,
        value: tokensRepository,
      });
      Object.defineProperty(service, 'mailService', { configurable: true, value: mailService });
      Object.defineProperty(service, 'logger', {
        configurable: true,
        value: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
      });

      return { service, tokens, lookedUpEmails, mailService };
    };

    it('answers the generic message for an unknown email', async () => {
      const { service, tokens, mailService } = makeHarness();
      const result = await service.requestPasswordReset({ email: 'ghost@nowhere.com' });
      expect(result).toEqual({ message: PASSWORD_RESET_REQUESTED_MESSAGE });
      expect(tokens.size).toBe(0);
      expect(mailService.sendPasswordResetEmail).not.toHaveBeenCalled();
    });

    it('answers the identical generic message for an existing email', async () => {
      const { service, tokens, mailService } = makeHarness();
      const originalFrontendUrl = process.env.FRONTEND_URL;
      process.env.FRONTEND_URL = 'https://app.example.com';
      try {
        const before = Date.now();
        const result = await service.requestPasswordReset({ email: 'a@x.com' });
        const after = Date.now();
        expect(result).toEqual({ message: PASSWORD_RESET_REQUESTED_MESSAGE });

        // Exactly one token row, keyed by the sha256 of the raw token.
        expect(tokens.size).toBe(1);
        const [row] = [...tokens.values()];
        const resetUrl = mailService.sendPasswordResetEmail.mock.calls[0]![1] as string;
        const raw = new URL(resetUrl).searchParams.get('token')!;
        expect(row.token_hash).toBe(sha256(raw));
        // The mail got the SAME raw token in a FRONTEND_URL reset link.
        expect(resetUrl).toBe(`https://app.example.com/reset-password?token=${raw}`);
        expect(mailService.sendPasswordResetEmail.mock.calls[0]![0]).toBe('a@x.com');
        // expires_at ≈ now + 60 min.
        const expiresAt = (row.expires_at as Date).getTime();
        expect(expiresAt).toBeGreaterThanOrEqual(before + 59 * 60_000);
        expect(expiresAt).toBeLessThanOrEqual(after + 60 * 60_000);
      } finally {
        if (originalFrontendUrl === undefined) delete process.env.FRONTEND_URL;
        else process.env.FRONTEND_URL = originalFrontendUrl;
      }
    });

    it('normalizes the email like login does', async () => {
      const { service, lookedUpEmails, tokens } = makeHarness();
      await service.requestPasswordReset({ email: ' A@B.Co ' } as ForgotPasswordDto);
      expect(lookedUpEmails).toEqual(['a@b.co']);
      // Nothing stored — a@b.co is not among the seeded users.
      expect(tokens.size).toBe(0);
    });

    it('deletes expired reset tokens lazily', async () => {
      const { service, tokens } = makeHarness();
      // Pre-seed an expired row exactly as the production table would hold it.
      tokens.set('dead-hash', {
        token_hash: 'dead-hash',
        user_id: 'u1',
        expires_at: new Date(Date.now() - 60_000),
      });
      await service.requestPasswordReset({ email: 'a@x.com' });
      expect(tokens.has('dead-hash')).toBe(false);
    });

    it('still answers the generic message when mail is unconfigured', async () => {
      const { service, tokens, mailService } = makeHarness({ mailConfigured: false });
      const result = await service.requestPasswordReset({ email: 'a@x.com' });
      expect(result).toEqual({ message: PASSWORD_RESET_REQUESTED_MESSAGE });
      // The token row is created even though no mail can go out — the reset
      // answer must not depend on deliverability state.
      expect(tokens.size).toBe(1);
      expect(mailService.isConfigured()).toBe(false);
    });
  });

  // Forgot-password completion (Task 4): the reset consumes the single-use
  // token (hashed lookup only), swaps the password hash, then deletes ALL of
  // the user's outstanding reset tokens — an old email link must never reset
  // a new password — and revokes every live session (PD-A2). Unknown hash,
  // expired token and missing user share one 401 message: no oracle for any
  // of them.
  describe('Reset password: hash swap, token wipe, session revocation', () => {
    const makeHarness = () => {
      const tokens = new Map<string, Record<string, unknown>>(); // keyed by token_hash
      const users = new Map<string, Record<string, unknown>>([
        ['u1', { id: 'u1', email: 'a@x.com', password_hash: '$2a$10$oldhash' }],
      ]);
      const sessions = new Map<string, Record<string, unknown>>();
      const deleteCalls: Record<string, unknown>[] = [];

      const tokensRepository = {
        create: (x: Record<string, unknown>) => ({ ...x }),
        save: async (t: Record<string, unknown>) => {
          tokens.set(t.token_hash as string, { ...t });
          return t;
        },
        findOne: async ({ where }: { where: { token_hash: string } }) =>
          tokens.get(where.token_hash) ?? null,
        delete: async (criteria: Record<string, unknown>) => {
          deleteCalls.push(criteria);
          if (criteria.user_id !== undefined) {
            for (const [hash, t] of [...tokens]) {
              if (t.user_id === criteria.user_id) tokens.delete(hash);
            }
          }
        },
      };

      const usersRepository = {
        findOne: async ({ where }: { where: { id?: string } }) =>
          where.id ? (users.get(where.id) ?? null) : null,
        save: async (u: Record<string, unknown>) => {
          users.set(u.id as string, u);
          return u;
        },
      };

      // revokeAllForUser's target: only still-live sessions flip revoked_at.
      const sessionsRepository = {
        update: jest.fn(
          async (criteria: Record<string, unknown>, patch: Record<string, unknown>) => {
            for (const s of sessions.values()) {
              if (criteria.user_id !== undefined && s.user_id !== criteria.user_id) continue;
              if ('revoked_at' in criteria && s.revoked_at) continue;
              Object.assign(s, patch);
            }
          },
        ),
      };

      const service = Object.create(AuthService.prototype) as AuthService;
      Object.defineProperty(service, 'usersRepository', { configurable: true, value: usersRepository });
      Object.defineProperty(service, 'refreshSessionsRepository', {
        configurable: true,
        value: sessionsRepository,
      });
      Object.defineProperty(service, 'passwordResetTokensRepository', {
        configurable: true,
        value: tokensRepository,
      });
      Object.defineProperty(service, 'logger', {
        configurable: true,
        value: { warn: jest.fn(), log: jest.fn() },
      });

      return { service, tokens, users, sessions, deleteCalls, sessionsRepository };
    };

    it('rejects an unknown token with UnauthorizedException', async () => {
      const { service, users, deleteCalls } = makeHarness();
      await expect(
        service.resetPassword({ token: 'f'.repeat(64), password: 'long-enough-password' }),
      ).rejects.toMatchObject({
        status: 401,
        message: 'Invalid or expired reset token',
      } satisfies Record<string, unknown>);
      // Nothing moved: no token wipe, no password change.
      expect(deleteCalls).toHaveLength(0);
      expect(users.get('u1')!.password_hash).toBe('$2a$10$oldhash');
    });

    it('rejects an expired token with UnauthorizedException', async () => {
      const { service, tokens, users, deleteCalls } = makeHarness();
      const raw = 'e'.repeat(64);
      // Expired row exactly as the production table would hold it.
      tokens.set(sha256(raw), {
        token_hash: sha256(raw),
        user_id: 'u1',
        expires_at: new Date(Date.now() - 60_000),
      });
      await expect(
        service.resetPassword({ token: raw, password: 'long-enough-password' }),
      ).rejects.toMatchObject({
        status: 401,
        message: 'Invalid or expired reset token',
      } satisfies Record<string, unknown>);
      expect(deleteCalls).toHaveLength(0);
      expect(users.get('u1')!.password_hash).toBe('$2a$10$oldhash');
    });

    it('swaps the password hash, deletes ALL of the user\'s reset tokens, and revokes all sessions', async () => {
      const { service, tokens, users, sessions, deleteCalls, sessionsRepository } = makeHarness();
      const raw = 'c'.repeat(64);
      tokens.set(sha256(raw), {
        token_hash: sha256(raw),
        user_id: 'u1',
        expires_at: new Date(Date.now() + 60 * 60_000),
      });
      // A second outstanding link (an older email) for the same user — it
      // must die together with the consumed one.
      tokens.set('other-hash', {
        token_hash: 'other-hash',
        user_id: 'u1',
        expires_at: new Date(Date.now() + 60 * 60_000),
      });
      // One live session of the user.
      sessions.set('live-hash', { user_id: 'u1', token_hash: 'live-hash', revoked_at: null });

      const result = await service.resetPassword({
        token: raw,
        password: 'brand-new-password',
      });

      expect(result).toEqual({ message: PASSWORD_RESET_DONE_MESSAGE });
      // The stored hash now verifies against the NEW password.
      const savedHash = users.get('u1')!.password_hash as string;
      expect(await bcrypt.compare('brand-new-password', savedHash)).toBe(true);
      expect(savedHash).not.toBe('$2a$10$oldhash');
      // The wipe hit ALL of the user's tokens (one delete, by user_id).
      expect(deleteCalls).toContainEqual({ user_id: 'u1' });
      expect(tokens.size).toBe(0);
      // revokeAllForUser ran and the live session is dead.
      expect(sessionsRepository.update).toHaveBeenCalledWith(
        expect.objectContaining({ user_id: 'u1' }),
        expect.objectContaining({ revoked_at: expect.any(Date) }),
      );
      expect(sessions.get('live-hash')!.revoked_at).toBeTruthy();
    });
  });
});
