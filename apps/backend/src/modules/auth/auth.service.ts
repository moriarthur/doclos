import { Injectable, UnauthorizedException, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThan, IsNull, QueryFailedError } from 'typeorm';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { User } from './entities/user.entity';
import { RefreshSession } from './entities/refresh-session.entity';
import { PasswordResetToken } from './entities/password-reset-token.entity';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { MailService } from '../mail/mail.service';

// Part 4: API Specification - Auth service
// Part 7: Security & GDPR - Password hashing with bcrypt
//
// PD-A2 (public-demo audit): refresh tokens are server-side sessions now —
// every refresh token issued has a row holding only its SHA-256 hash. Each
// refresh ROTATES the token (old session revoked, new one issued); reusing a
// revoked token is treated as theft and revokes the user's entire chain.

// PD-A4: identical body for fresh and duplicate registrations.
export const REGISTER_SUCCESS_MESSAGE = 'Registration successful. You can now log in.';

// Forgot-password: no email-existence oracle — unknown and existing addresses
// get the byte-identical body; only the token row and the mail send tell the
// two paths apart, and neither is visible to the caller.
export const PASSWORD_RESET_REQUESTED_MESSAGE =
  'If an account with this email exists, a reset link has been sent.';

// Reset-password success: the caller is told to log in again. Every failure
// path (unknown hash, expired token, missing user) 401s with the same message
// before this body can ever be reached — no oracle for any of them.
export const PASSWORD_RESET_DONE_MESSAGE =
  'Password has been reset. You can now log in with your new password.';

export function parseDurationMs(raw: string): number {
  const m = raw.match(/^(\d+)([smhd])$/);
  if (!m) return 30 * 24 * 3_600_000; // 30d default
  const n = parseInt(m[1], 10);
  const unitMs: Record<string, number> = {
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
    d: 24 * 3_600_000,
  };
  return n * unitMs[m[2]];
}

// MF-1 (follow-up audit): the users.email unique constraint, as written by the
// baseline migration (1700000000000-BaselineSchema) — the same deterministic
// UQ_<hash> name TypeORM generates for the entity's `@Column({ unique: true })`.
// Matching the exact constraint scopes the race fallback in register() to THIS
// insert; a 23505 from any other constraint still surfaces untouched.
const USERS_EMAIL_UNIQUE_CONSTRAINT = 'UQ_97672ac88f789774dd47f7c8be3';

/**
 * MF-1: true when the rejection is the Postgres unique-violation (23505) on
 * the users.email constraint — i.e. this insert lost the concurrent-
 * registration race.
 *
 * Property path verified against the installed typeorm 0.3.30
 * (error/QueryFailedError.js): the constructor copies every own property of
 * the driver error except `name` onto the QueryFailedError itself, so `code`
 * and `constraint` are readable directly; `driverError.*` is the declared
 * path (see QueryFailedError.d.ts) and is kept as a fallback.
 */
function isUsersEmailUniqueViolation(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const driver = err.driverError as { code?: unknown; constraint?: unknown } | undefined;
  const code = (err as { code?: unknown }).code ?? driver?.code;
  const constraint = (err as { constraint?: unknown }).constraint ?? driver?.constraint;
  return code === '23505' && constraint === USERS_EMAIL_UNIQUE_CONSTRAINT;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @InjectRepository(User)
    private usersRepository: Repository<User>,
    @InjectRepository(RefreshSession)
    private refreshSessionsRepository: Repository<RefreshSession>,
    @InjectRepository(PasswordResetToken)
    private passwordResetTokensRepository: Repository<PasswordResetToken>,
    private jwtService: JwtService,
    private mailService: MailService,
  ) {}

  async register(dto: RegisterDto) {
    // P0-3 (audit): normalize email so john@x.com and JOHN@x.com are one account
    const email = dto.email.toLowerCase().trim();
    // Check if user exists
    const existingUser = await this.usersRepository.findOne({
      where: { email },
    });

    if (existingUser) {
      // PD-A4 (public-demo audit): no "User already exists" oracle. The
      // response is byte-identical to a fresh registration (same 201, same
      // body, no Set-Cookie difference), and a bcrypt round burns the same
      // CPU as the real path so timing doesn't answer either. Login is the
      // single gate — it already answers a uniform "Invalid credentials".
      await bcrypt.hash(dto.password, 10);
      return { message: REGISTER_SUCCESS_MESSAGE };
    }

    // Hash password
    const password_hash = await bcrypt.hash(dto.password, 10);

    // Create user
    const user = this.usersRepository.create({
      email,
      name: dto.name,
      password_hash,
    });
    // MF-1 (follow-up audit): the existence check above is not atomic — two
    // concurrent registrations can both pass it, and the loser's insert dies
    // on the users.email unique constraint. PD-A4 allows only the uniform
    // response, so the race loser answers exactly like a winner (and like a
    // duplicate caught by the guard): same 201, same body, nothing new to
    // enumerate on. Only this insert's unique violation is absorbed; every
    // other failure propagates untouched.
    try {
      await this.usersRepository.save(user);
    } catch (err) {
      if (isUsersEmailUniqueViolation(err)) {
        return { message: REGISTER_SUCCESS_MESSAGE };
      }
      throw err;
    }

    return { message: REGISTER_SUCCESS_MESSAGE };
  }

  async login(dto: LoginDto) {
    // P0-3 (audit): match the register-side normalization
    const email = dto.email.toLowerCase().trim();
    // Find user
    const user = await this.usersRepository.findOne({
      where: { email },
    });
    if (!user || !user.password_hash) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // Verify password
    const isValid = await bcrypt.compare(dto.password, user.password_hash);
    if (!isValid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // Update last login
    user.last_login = new Date();
    await this.usersRepository.save(user);

    // Hygiene: expired sessions have no forensic value — drop them lazily.
    await this.refreshSessionsRepository.delete({ expires_at: LessThan(new Date()) });

    // Generate tokens
    const tokens = await this.generateTokens(user.id);
    // PD-A1: tokens travel as cookies (set by the controller); the body
    // identifies the user only.
    return { user_id: user.id, ...tokens };
  }

  async refreshTokens(dto: RefreshTokenDto) {
    if (!dto.refresh_token) {
      throw new UnauthorizedException('Invalid refresh token');
    }
    let payload: { sub: string; type?: string };
    try {
      payload = this.jwtService.verify<{ sub: string; type?: string }>(dto.refresh_token, {
        secret: process.env.JWT_SECRET,
      });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // P0-3 (audit): refresh endpoint must accept refresh tokens only
    if (payload.type !== 'refresh') {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const hash = hashToken(dto.refresh_token);
    const session = await this.refreshSessionsRepository.findOne({
      where: { token_hash: hash },
    });

    // Signed correctly but no live session row: purged or never issued.
    if (!session) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // PD-A2: reuse of an already-rotated/revoked refresh token is theft —
    // burn the user's whole session chain so the stolen token and the
    // legitimate one both die.
    if (session.revoked_at) {
      this.logger.warn(`Refresh token reuse detected for user ${session.user_id} — revoking all sessions`);
      await this.revokeAllForUser(session.user_id);
      throw new UnauthorizedException('Refresh token reuse detected — all sessions revoked');
    }

    if (session.expires_at.getTime() <= Date.now()) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // Rotate: this exact token can never be used again.
    session.revoked_at = new Date();
    session.last_used_at = session.revoked_at;
    await this.refreshSessionsRepository.save(session);

    // Belt and braces: the user must still exist.
    const user = await this.usersRepository.findOne({
      where: { id: session.user_id },
    });
    if (!user) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    return this.generateTokens(user.id);
  }

  /** PD-A2: server-side logout — the refresh token dies here, not just in the browser. */
  async logout(refreshToken?: string): Promise<{ message: string }> {
    if (refreshToken) {
      await this.refreshSessionsRepository.update(
        { token_hash: hashToken(refreshToken) },
        { revoked_at: new Date() },
      );
    }
    // Idempotent: an unknown/expired token still counts as logged out.
    return { message: 'Logged out' };
  }

  /**
   * Forgot-password: issues a single-use reset token (only its sha256 hash is
   * stored — same discipline as PD-A2's refresh sessions) and emails the raw
   * link. The answer is generic on every path, so deliverability problems and
   * unknown emails are indistinguishable from the outside.
   */
  async requestPasswordReset(dto: ForgotPasswordDto): Promise<{ message: string }> {
    // P0-3 pattern: normalize email so case/whitespace variants hit one account.
    const email = dto.email.toLowerCase().trim();

    // Hygiene: expired tokens have no forensic or functional value — drop them
    // lazily, same pattern as login's expired-session sweep.
    await this.passwordResetTokensRepository.delete({ expires_at: LessThan(new Date()) });

    const user = await this.usersRepository.findOne({
      where: { email },
    });

    if (user) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const token = this.passwordResetTokensRepository.create({
        user_id: user.id,
        token_hash: hashToken(rawToken),
        expires_at: new Date(Date.now() + 60 * 60_000),
      });
      await this.passwordResetTokensRepository.save(token);

      const resetUrl = `${process.env.FRONTEND_URL}/reset-password?token=${rawToken}`;
      // Fire-and-forget: the response must never wait on SMTP, and a mail
      // failure must never surface (the generic answer is unconditional).
      void this.mailService
        .sendPasswordResetEmail(user.email, resetUrl, dto.lang ?? 'de')
        .catch((err: unknown) =>
          this.logger.error(`Password reset email failed: ${(err as Error).message}`),
        );
    }

    return { message: PASSWORD_RESET_REQUESTED_MESSAGE };
  }

  /** PD-A2: kill every live session of a user (theft response / account deletion). */
  async revokeAllForUser(userId: string): Promise<void> {
    await this.refreshSessionsRepository.update(
      { user_id: userId, revoked_at: IsNull() },
      { revoked_at: new Date() },
    );
  }

  /**
   * Forgot-password completion: consumes the single-use token via its sha256
   * hash (the raw material is never stored), swaps the password hash, then
   * kills every outstanding reset token AND every live session of the user.
   * Unknown hash, expired token and missing user share one 401 message —
   * the endpoint cannot distinguish (or leak) any of them.
   */
  async resetPassword(dto: ResetPasswordDto): Promise<{ message: string }> {
    const row = await this.passwordResetTokensRepository.findOne({
      where: { token_hash: hashToken(dto.token) },
    });

    // One 401 for unknown, expired and user-less tokens alike.
    if (!row || row.expires_at.getTime() <= Date.now()) {
      throw new UnauthorizedException('Invalid or expired reset token');
    }

    const user = await this.usersRepository.findOne({ where: { id: row.user_id } });
    if (!user) {
      throw new UnauthorizedException('Invalid or expired reset token');
    }

    user.password_hash = await bcrypt.hash(dto.password, 10);
    await this.usersRepository.save(user);

    // Single-use means single-USER: ALL of the user's outstanding links die
    // with this consumption — an older email must never reset a new password.
    await this.passwordResetTokensRepository.delete({ user_id: row.user_id });

    // PD-A2: a password swap revokes every live session — whoever holds a
    // stolen refresh token must not survive the reset.
    await this.revokeAllForUser(user.id);

    return { message: PASSWORD_RESET_DONE_MESSAGE };
  }

  private async generateTokens(userId: string) {
    // P0-3 (audit): access and refresh are no longer interchangeable —
    // JwtStrategy rejects tokens without type 'access'
    const access_token = this.jwtService.sign(
      { sub: userId, type: 'access' },
      {
        expiresIn: process.env.JWT_ACCESS_EXPIRATION || '15m',
      },
    );
    const refresh_token = this.jwtService.sign(
      { sub: userId, type: 'refresh' },
      {
        expiresIn: process.env.JWT_REFRESH_EXPIRATION || '30d',
      },
    );

    // PD-A2: persist the session (hash only). Rotation invalidates the old
    // row; logout and reuse detection flip revoked_at.
    const refreshTtlMs = parseDurationMs(process.env.JWT_REFRESH_EXPIRATION || '30d');
    const session = this.refreshSessionsRepository.create({
      user_id: userId,
      token_hash: hashToken(refresh_token),
      expires_at: new Date(Date.now() + refreshTtlMs),
    });
    await this.refreshSessionsRepository.save(session);

    return { access_token, refresh_token };
  }

  async findById(id: string) {
    return this.usersRepository.findOne({ where: { id } });
  }
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}
