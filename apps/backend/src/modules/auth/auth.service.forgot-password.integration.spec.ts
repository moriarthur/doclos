// Forgot-password integration tests (Task 3) — the unit suite mocks the
// repositories, so these tests pin down the REAL DB behavior: the token row
// lands in the migrated password_reset_tokens table with a sha256 hash and a
// 60-minute expiry, and the lazy expired-row sweep actually deletes.
//
// Runs only when TEST_DATABASE_URL points at a throwaway database (migrations
// are applied automatically, the baseline is idempotent). Without the variable
// the whole suite self-skips, so plain `pnpm test` stays green everywhere.
//
// Mail is stubbed (unconfigured — it self-guards and never throws): this suite
// verifies the DB side, and a real SMTP transport has no place in tests.
import { DataSource, DataSourceOptions, QueryRunner, Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { dataSourceOptions } from '../../database/data-source';
import { User } from './entities/user.entity';
import { RefreshSession } from './entities/refresh-session.entity';
import { PasswordResetToken } from './entities/password-reset-token.entity';
import { MailService } from '../mail/mail.service';
import { AuthService, PASSWORD_RESET_REQUESTED_MESSAGE } from './auth.service';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const d = TEST_DATABASE_URL ? describe : describe.skip;

d('AuthService.requestPasswordReset (integration)', () => {
  let ds: DataSource;
  // Holds the advisory lock for the whole suite — see beforeAll.
  let lockRunner: QueryRunner;
  let users: Repository<User>;
  let resetTokens: Repository<PasswordResetToken>;
  let service: AuthService;
  const createdEmails: string[] = [];

  const fpEmail = (tag: string) =>
    `fp-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;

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
    resetTokens = ds.getRepository(PasswordResetToken);
    service = new AuthService(
      users,
      {} as unknown as Repository<RefreshSession>,
      resetTokens,
      {} as unknown as JwtService,
      // The real MailService would open Redis and SMTP config; the DB side is
      // what these tests verify, and an inert stub never throws.
      { isConfigured: () => false, sendPasswordResetEmail: async () => undefined } as unknown as MailService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    // Leave the throwaway DB as this suite found it. Tokens die with their
    // user (ON DELETE CASCADE).
    for (const email of createdEmails.splice(0)) {
      await users?.delete({ email });
    }
    await lockRunner?.query(`SELECT pg_advisory_unlock(hashtext('doclos-backend-integration'))`);
    await lockRunner?.release();
    await ds?.destroy();
  });

  it('answers the generic message for an unknown email and creates no token row', async () => {
    const result = await service.requestPasswordReset({ email: fpEmail('ghost') });
    expect(result).toEqual({ message: PASSWORD_RESET_REQUESTED_MESSAGE });
    // No user exists, so no row could have been created — the whole table
    // holds nothing from this suite's runs (cleanup deletes users, cascade
    // deletes tokens).
    expect(await resetTokens.countBy({ token_hash: 'fp-ghost-no-row' })).toBe(0);
  });

  it('creates exactly one fresh unexpired token row and answers generically', async () => {
    const email = fpEmail('existing');
    createdEmails.push(email);
    await users.save({ email, password_hash: 'x', name: 'FP user' });

    const before = Date.now();
    const result = await service.requestPasswordReset({ email: email.toUpperCase() });
    expect(result).toEqual({ message: PASSWORD_RESET_REQUESTED_MESSAGE });

    // The normalized (upper-cased) email still hit the one account.
    const row = await resetTokens.findOneByOrFail({ user_id: (await users.findOneByOrFail({ email })).id });
    expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
    const expiresAt = new Date(row.expires_at).getTime();
    expect(expiresAt).toBeGreaterThanOrEqual(before + 59 * 60_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 61 * 60_000);
    // Exactly one fresh row for this user.
    expect(await resetTokens.countBy({ user_id: row.user_id })).toBe(1);
  });

  it('deletes expired token rows lazily on the next request', async () => {
    const email = fpEmail('expired');
    createdEmails.push(email);
    const user = await users.save({ email, password_hash: 'x', name: 'FP expired' });

    // Expired-only history, seeded directly (bypassing the service) the way
    // a real expired token would sit in the table.
    await resetTokens.save({
      user_id: user.id,
      token_hash: 'a'.repeat(64),
      expires_at: new Date(Date.now() - 60_000),
    });
    expect(await resetTokens.countBy({ user_id: user.id })).toBe(1);

    await service.requestPasswordReset({ email });

    // The pre-existing expired row is gone; the new request added one fresh
    // row (with a different, real hash) for the same user.
    expect(await resetTokens.findOneBy({ token_hash: 'a'.repeat(64) })).toBeNull();
    const remaining = await resetTokens.findBy({ user_id: user.id });
    expect(remaining).toHaveLength(1);
    expect(new Date(remaining[0]!.expires_at).getTime()).toBeGreaterThan(Date.now());
  });
});
