// Reset-password integration tests (Task 4) — the unit suite mocks the
// repositories, so these tests pin down the REAL end-to-end journey against
// the migrated schema: register → login → consume a reset token → the old
// password stops working, the old refresh session is dead, the consumed
// token can never be reused, and the user's other outstanding links die
// together with the one that was used.
//
// Mail is bypassed entirely: the token rows are seeded directly with known
// raw tokens and their sha256 hashes (what requestPasswordReset would store),
// so no SMTP transport is ever needed.
//
// Runs only when TEST_DATABASE_URL points at a throwaway database (migrations
// are applied automatically, the baseline is idempotent). Without the variable
// the whole suite self-skips, so plain `pnpm test` stays green everywhere.
import * as crypto from 'crypto';
import { DataSource, DataSourceOptions, QueryRunner, Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { dataSourceOptions } from '../../database/data-source';
import { User } from './entities/user.entity';
import { RefreshSession } from './entities/refresh-session.entity';
import { PasswordResetToken } from './entities/password-reset-token.entity';
import { MailService } from '../mail/mail.service';
import { AuthService, PASSWORD_RESET_DONE_MESSAGE } from './auth.service';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const d = TEST_DATABASE_URL ? describe : describe.skip;

const sha256 = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

d('AuthService.resetPassword (integration)', () => {
  let ds: DataSource;
  // Holds the advisory lock for the whole suite — see beforeAll.
  let lockRunner: QueryRunner;
  let users: Repository<User>;
  let refreshSessions: Repository<RefreshSession>;
  let resetTokens: Repository<PasswordResetToken>;
  let service: AuthService;
  const createdEmails: string[] = [];

  const rpEmail = (tag: string) =>
    `rp-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;

  beforeAll(async () => {
    const url = new URL(TEST_DATABASE_URL!);
    const options = {
      ...dataSourceOptions,
      host: url.hostname,
      port: Number(url.port) || 5432,
      username: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: url.pathname.replace(/^\//, ''),
      ssl: false,
    } as DataSourceOptions;
    ds = new DataSource(options);
    await ds.initialize();
    // Serialize the DB integration suites — jest runs spec files in parallel
    // workers against this one database, and runMigrations must not
    // interleave. Same lock key as the other integration suites; a crashed
    // worker releases it implicitly by disconnecting. The lock rides a
    // dedicated query runner so acquire and unlock use the SAME pooled
    // connection.
    lockRunner = ds.createQueryRunner();
    await lockRunner.query(`SELECT pg_advisory_lock(hashtext('doclos-backend-integration'))`);
    await ds.runMigrations(); // idempotent — the baseline skips applied steps
    users = ds.getRepository(User);
    refreshSessions = ds.getRepository(RefreshSession);
    resetTokens = ds.getRepository(PasswordResetToken);
    // Unlike the forgot-password suite, the full journey needs live sessions:
    // login issues real refresh tokens, and the reset must revoke them.
    const secret = process.env.JWT_SECRET || 'reset-password-integration-secret';
    process.env.JWT_SECRET = secret;
    service = new AuthService(
      users,
      refreshSessions,
      resetTokens,
      new JwtService({ secret }),
      // The journey never emails (tokens are seeded directly); an inert stub
      // keeps the constructor real without opening Redis or SMTP config.
      { isConfigured: () => false, sendPasswordResetEmail: async () => undefined } as unknown as MailService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    // Leave the throwaway DB as this suite found it. Tokens and sessions die
    // with their user (ON DELETE CASCADE).
    for (const email of createdEmails.splice(0)) {
      await users?.delete({ email });
    }
    await lockRunner?.query(`SELECT pg_advisory_unlock(hashtext('doclos-backend-integration'))`);
    await lockRunner?.release();
    await ds?.destroy();
  });

  it('completes the full reset journey: new password works, old session dies, token is single-use', async () => {
    // Register and log in — the login's refresh token is the material the
    // browser would hold in its HttpOnly cookie.
    const email = rpEmail('journey');
    createdEmails.push(email);
    await service.register({ email, password: 'old-password-123', name: 'RP journey' });
    const preReset = await service.login({ email, password: 'old-password-123' });

    // Two outstanding token rows, seeded directly (bypassing mail) exactly as
    // requestPasswordReset would store them: raw token, sha256 hash stored.
    const rawUsed = crypto.randomBytes(32).toString('hex');
    const rawOther = crypto.randomBytes(32).toString('hex');
    await resetTokens.save([
      {
        user_id: preReset.user_id,
        token_hash: sha256(rawUsed),
        expires_at: new Date(Date.now() + 60 * 60_000),
      },
      {
        user_id: preReset.user_id,
        token_hash: sha256(rawOther),
        expires_at: new Date(Date.now() + 60 * 60_000),
      },
    ]);

    // Consume the first token.
    const result = await service.resetPassword({ token: rawUsed, password: 'new-password-456' });
    expect(result).toEqual({ message: PASSWORD_RESET_DONE_MESSAGE });

    // The NEW password logs in.
    const relogin = await service.login({ email, password: 'new-password-456' });
    expect(relogin.user_id).toBe(preReset.user_id);
    // …and the OLD password no longer does.
    await expect(
      service.login({ email, password: 'old-password-123' }),
    ).rejects.toMatchObject({ status: 401 } satisfies Record<string, unknown>);

    // Review Focus 3: the pre-reset refresh session is dead — the token the
    // browser held before the reset cannot refresh.
    await expect(
      service.refreshTokens({ refresh_token: preReset.refresh_token }),
    ).rejects.toMatchObject({ status: 401 } satisfies Record<string, unknown>);

    // Review Focus 2: the SAME token can never be consumed again.
    await expect(
      service.resetPassword({ token: rawUsed, password: 'another-password-78' }),
    ).rejects.toMatchObject({
      status: 401,
      message: 'Invalid or expired reset token',
    } satisfies Record<string, unknown>);

    // The second outstanding link died together with the consumed one —
    // ALL of the user's reset tokens are gone after the first use.
    expect(await resetTokens.countBy({ user_id: preReset.user_id })).toBe(0);
  });
});
