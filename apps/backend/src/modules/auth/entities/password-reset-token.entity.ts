// Forgot-password (Task 1): single-use password reset tokens. Only the
// SHA-256 hash of the raw token is stored — a DB leak must never yield a
// usable reset token (same discipline as PD-A2's refresh_sessions). Rows die
// with their user (ON DELETE CASCADE) and are never resurrected.
import { Entity, Column, Index, ManyToOne, JoinColumn } from 'typeorm';
import { BaseEntity } from '../../../database/base.entity';
import { User } from './user.entity';

@Entity('password_reset_tokens')
@Index(['token_hash'], { unique: true })
@Index(['user_id'])
export class PasswordResetToken extends BaseEntity {
  @Column({ name: 'user_id', type: 'uuid' })
  user_id: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user: User;

  // sha256 hex of the raw reset token (64 chars)
  @Column({ name: 'token_hash', type: 'varchar', length: 64 })
  token_hash: string;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expires_at: Date;
}
