import { MigrationInterface, QueryRunner } from 'typeorm';

// Forgot-password (Task 1): single-use password reset tokens. Idempotent
// (IF NOT EXISTS) like the rest of the chain, so re-running the baseline on a
// pre-provisioned database never fails (phase 8.5). The UNIQUE index backs the
// one-token-per-hash guarantee; the FK cascades on user deletion. The final
// statement ENABLEs row-level security — every table created in this chain is
// locked down the same way (RLS-1/RLS-2), no policies, no grants: the app
// connects over plain Postgres as the owning/bypassing role.
export class CreatePasswordResetTokens1796860800000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash varchar(64) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT NOW(),
        updated_at timestamptz NOT NULL DEFAULT NOW(),
        expires_at timestamptz NOT NULL
      )
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_password_reset_tokens_token_hash ON password_reset_tokens (token_hash)`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_id ON password_reset_tokens (user_id)`,
    );
    await queryRunner.query(
      `ALTER TABLE "password_reset_tokens" ENABLE ROW LEVEL SECURITY;`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS password_reset_tokens`);
  }
}
