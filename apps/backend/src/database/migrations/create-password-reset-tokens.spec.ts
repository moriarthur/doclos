// Forgot-password wave, Task 1 — database contract test for the
// CreatePasswordResetTokens migration (1796860800000). Runs a clean migrate
// against the throwaway database (TEST_DATABASE_URL), then pins the real
// catalog state: the table exists with RLS enabled, token_hash carries a
// UNIQUE index, the FK targets users(id) with ON DELETE CASCADE, and the
// double migrate is a no-op. Two behavioural checks exercise the constraint
// machinery itself (unique violation on a duplicate hash, cascade on user
// delete) — both self-cleaning through the CASCADE they verify.
//
// Mirrors the RLS-2 migration spec's discipline (assert on the exact SQL
// contract, nothing beyond it) and the integration suites' environment rules:
// runs only when TEST_DATABASE_URL points at a throwaway database, otherwise
// the whole suite self-skips so plain `pnpm test` stays green everywhere.
import { DataSource, DataSourceOptions, QueryRunner } from 'typeorm';
import { dataSourceOptions } from '../data-source';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
// This file ALSO matches the data-source migrations glob
// (src/database/migrations/*{.ts,.js}): every DataSource.initialize() in the
// jest run AND every `pnpm db:migrate` CLI pass requires it alongside the
// real migrations (it exports no classes, so TypeORM's loader ignores it as a
// migration — but its module body still executes). Register the suite only
// when jest itself is loading this file as the test entry; otherwise the
// top-level describe()/hooks would run inside another suite's worker mid-run
// and blow that suite up — and in the CLI context jest globals don't even
// exist.
const isTestEntry =
  typeof expect !== 'undefined' &&
  (expect.getState().testPath ?? '').endsWith(
    'create-password-reset-tokens.spec.ts',
  );
// In the foreign-import context we register NOTHING (not even describe.skip —
// any registration mid-run breaks the importing suite). In our own context
// without TEST_DATABASE_URL the suite self-skips, so plain `pnpm test` is
// green everywhere.
const d: jest.Describe = isTestEntry
  ? TEST_DATABASE_URL
    ? describe
    : describe.skip
  : (() => {
      // no-op — swallowed registration in a foreign import context
    }) as unknown as jest.Describe;

d('CreatePasswordResetTokens1796860800000 (contract)', () => {
  let ds: DataSource;
  // Holds the advisory lock for the whole suite — see beforeAll.
  let lockRunner: QueryRunner;
  // Migrations applied by the SECOND runMigrations pass — must be none.
  let secondPass: unknown[];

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
    // Serialize against the other DB integration suites — jest runs spec
    // files in parallel workers against this one database, and the double
    // migrate must not interleave. Same lock key as the other suites.
    lockRunner = ds.createQueryRunner();
    await lockRunner.query(
      `SELECT pg_advisory_lock(hashtext('doclos-backend-integration'))`,
    );
    await ds.runMigrations(); // clean migrate on the throwaway database
    secondPass = await ds.runMigrations(); // double migrate — must no-op
    // Long hook timeout: the advisory lock above can queue behind the other
    // DB integration suites' full run (jest hook default is 5 s).
  }, 120000);

  afterAll(async () => {
    await lockRunner?.query(
      `SELECT pg_advisory_unlock(hashtext('doclos-backend-integration'))`,
    );
    await lockRunner?.release();
    await ds?.destroy();
  }, 120000);

  it('the double migrate is idempotent — the second pass applies nothing', () => {
    expect(secondPass).toHaveLength(0);
  });

  it('password_reset_tokens exists with row-level security enabled', async () => {
    const rows = await ds.query(`
      SELECT c.relrowsecurity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind = 'r'
        AND c.relname = 'password_reset_tokens'
    `);
    expect(rows).toHaveLength(1);
    expect(rows[0].relrowsecurity).toBe(true);
  });

  it('token_hash carries exactly one unique b-tree index', async () => {
    const rows = await ds.query(`
      SELECT i.relname AS index_name, ix.indisunique, ix.indisvalid,
             pg_get_indexdef(i.oid) AS definition
      FROM pg_class t
      JOIN pg_index ix ON ix.indrelid = t.oid
      JOIN pg_class i ON i.oid = ix.indexrelid
      WHERE t.relname = 'password_reset_tokens'
        AND t.relkind = 'r'
    `);
    const uniqueOnTokenHash = rows.filter(
      (r: { indisunique: boolean; definition: string }) =>
        r.indisunique && /\(token_hash\)/.test(r.definition),
    );
    expect(uniqueOnTokenHash).toHaveLength(1);
  });

  it('the FK targets users(id) with ON DELETE CASCADE', async () => {
    const rows = await ds.query(`
      SELECT conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = 'public.password_reset_tokens'::regclass
        AND contype = 'f'
    `);
    expect(rows).toHaveLength(1);
    expect(rows[0].definition).toMatch(
      /FOREIGN KEY \(user_id\) REFERENCES users\(id\) ON DELETE CASCADE/,
    );
  });

  it('the columns match the entity contract exactly', async () => {
    const rows = await ds.query(`
      SELECT column_name, data_type, is_nullable, character_maximum_length
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'password_reset_tokens'
      ORDER BY ordinal_position
    `);
    expect(rows).toEqual([
      { column_name: 'id', data_type: 'uuid', is_nullable: 'NO', character_maximum_length: null },
      { column_name: 'user_id', data_type: 'uuid', is_nullable: 'NO', character_maximum_length: null },
      { column_name: 'token_hash', data_type: 'character varying', is_nullable: 'NO', character_maximum_length: 64 },
      { column_name: 'created_at', data_type: 'timestamp with time zone', is_nullable: 'NO', character_maximum_length: null },
      { column_name: 'updated_at', data_type: 'timestamp with time zone', is_nullable: 'NO', character_maximum_length: null },
      { column_name: 'expires_at', data_type: 'timestamp with time zone', is_nullable: 'NO', character_maximum_length: null },
    ]);
  });

  it('enforces uniqueness at the database level — a duplicate hash dies with 23505', async () => {
    const email = `fp1-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
    const userRes = await ds.query(
      `INSERT INTO users (email) VALUES ($1) RETURNING id`,
      [email],
    );
    const userId = userRes[0].id;
    try {
      await ds.query(
        `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
         VALUES ($1, repeat('a', 64), NOW() + interval '1 hour')`,
        [userId],
      );
      await expect(
        ds.query(
          `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
           VALUES ($1, repeat('a', 64), NOW() + interval '1 hour')`,
          [userId],
        ),
      ).rejects.toMatchObject({ code: '23505' });
    } finally {
      // Self-cleaning: the cascade removes the token row with the user.
      await ds.query(`DELETE FROM users WHERE id = $1`, [userId]);
    }
    const leftovers = await ds.query(
      `SELECT count(*)::int AS n FROM password_reset_tokens WHERE user_id = $1`,
      [userId],
    );
    expect(leftovers[0].n).toBe(0);
  });

  it('deleting the user cascades to their reset tokens', async () => {
    const email = `fp1-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
    const userRes = await ds.query(
      `INSERT INTO users (email) VALUES ($1) RETURNING id`,
      [email],
    );
    const userId = userRes[0].id;
    await ds.query(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
       VALUES ($1, repeat('b', 64), NOW() + interval '1 hour'),
              ($1, repeat('c', 64), NOW() + interval '1 hour')`,
      [userId],
    );
    await ds.query(`DELETE FROM users WHERE id = $1`, [userId]);
    const leftovers = await ds.query(
      `SELECT count(*)::int AS n FROM password_reset_tokens WHERE user_id = $1`,
      [userId],
    );
    expect(leftovers[0].n).toBe(0);
  });
});
