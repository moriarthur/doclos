import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { createHash } from 'crypto';
import { createTransport, type Transporter } from 'nodemailer';
import Redis from 'ioredis';
import { redisConnectionOptions } from '../../config/redis-options';

export type ResetEmailLang = 'de' | 'en';

const DAY_MS = 24 * 3_600_000;
/** Max password-reset emails per recipient per UTC day. */
const PASSWORD_RESET_EMAILS_PER_DAY = 3;
const DEFAULT_FROM_NAME = 'Doclos';
const DEFAULT_SMTP_HOST = 'smtp.gmail.com';
const DEFAULT_SMTP_PORT = 465;
const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';
const BREVO_TIMEOUT_MS = 15_000;
const BREVO_BODY_SNIPPET_MAX = 200;

// Mail delivery is env-gated: without a Brevo pair (BREVO_API_KEY + SMTP_USER)
// or the SMTP pair (SMTP_USER/SMTP_PASS, Google app password) the service
// stays inert and every send logs a warning instead of failing —
// the auth flow must never leak its outcome through a mail error.
//
// Per-recipient daily cap: Redis fixed-window counter (INCR + first-hit
// PEXPIRE), same shape as common/quota and RedisThrottlerStorage. The email is
// hashed into the key so raw addresses never sit in Redis. Like those
// precedents, the counter fails OPEN on a Redis outage — a broken counter must
// not lock users out of password resets. The abuse barriers are layered: this
// per-email daily mail cap, the 3/h/IP throttle on forgot-password, the 60-min
// token expiry, and the lazy sweep of expired token rows.
//
// Fire-and-forget semantics live with the caller — this method just sends.
@Injectable()
export class MailService implements OnApplicationShutdown {
  private readonly logger = new Logger(MailService.name);
  private readonly redis: Redis;
  private transporter: Transporter | null = null;

  constructor() {
    this.redis = new Redis({ ...redisConnectionOptions(), lazyConnect: false });
    this.redis.on('error', () => {
      /* logged per-operation in consumeDailyCap; keep the process quiet */
    });
  }

  /** Either transport's credentials are the gate — SMTP_HOST/SMTP_PORT have usable defaults. */
  isConfigured(): boolean {
    return this.isBrevoConfigured() || Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
  }

  /** Brevo needs the key AND a sender — SMTP_USER doubles as the verified Brevo sender. */
  private isBrevoConfigured(): boolean {
    return Boolean(process.env.BREVO_API_KEY && process.env.SMTP_USER);
  }

  /** Throws nothing; logs a warning and returns when unconfigured or over the per-email daily cap. */
  async sendPasswordResetEmail(
    to: string,
    resetUrl: string,
    lang: ResetEmailLang,
  ): Promise<void> {
    if (!this.isConfigured()) {
      this.logger.warn(
        `Mail transport not configured (set BREVO_API_KEY + SMTP_USER, or SMTP_USER/SMTP_PASS) — password reset email for ${to} skipped`,
      );
      return;
    }

    const allowed = await this.consumeDailyCap(to);
    if (!allowed) return;

    const fromName = process.env.MAIL_FROM_NAME || DEFAULT_FROM_NAME;
    const mail =
      lang === 'de'
        ? {
            subject: `${fromName} — Passwort zurücksetzen`,
            html: [
              '<p>Hallo,</p>',
              '<p>Sie haben angefordert, Ihr Passwort zurückzusetzen. Der Link ist 60 Minuten gültig:</p>',
              `<p><a href="${resetUrl}">${resetUrl}</a></p>`,
              '<p>Wenn Sie das nicht waren, können Sie diese E-Mail ignorieren.</p>',
            ].join('\n'),
          }
        : {
            subject: `${fromName} — Reset your password`,
            html: [
              '<p>Hello,</p>',
              '<p>You requested a password reset. The link is valid for 60 minutes:</p>',
              `<p><a href="${resetUrl}">${resetUrl}</a></p>`,
              '<p>If this wasn’t you, you can safely ignore this email.</p>',
            ].join('\n'),
          };

    try {
      if (this.isBrevoConfigured()) {
        await this.sendViaBrevo(to, mail.subject, mail.html);
      } else {
        await this.getTransporter().sendMail({
          from: `"${fromName}" <${process.env.SMTP_USER}>`,
          to,
          ...mail,
        });
      }
    } catch (err) {
      // Swallow send errors: callers may fire-and-forget this promise, and a
      // failed reset email must not surface as an unhandled rejection or leak
      // deliverability state into the auth response.
      this.logger.error(`Password reset email to ${to} failed: ${(err as Error).message}`);
    }
  }

  /** Lazy transport: built on first actual send, with the SMTP defaults. */
  private getTransporter(): Transporter {
    const port = parseInt(process.env.SMTP_PORT || String(DEFAULT_SMTP_PORT), 10);
    this.transporter ??= createTransport({
      host: process.env.SMTP_HOST || DEFAULT_SMTP_HOST,
      port,
      secure: port === 465,
      auth: {
        user: process.env.SMTP_USER!,
        pass: process.env.SMTP_PASS!,
      },
    });
    return this.transporter;
  }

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

  /** Fixed-window INCR/PEXPIRE counter per email per UTC day; false when over the cap. */
  private async consumeDailyCap(to: string): Promise<boolean> {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const key = `pwdreset:day:${createHash('sha256').update(to).digest('hex')}:${day}`;
    try {
      const hits = await this.redis.incr(key);
      if (hits === 1) await this.redis.pexpire(key, DAY_MS);
      if (hits > PASSWORD_RESET_EMAILS_PER_DAY) {
        this.logger.warn(
          `Password reset email daily cap (${PASSWORD_RESET_EMAILS_PER_DAY}) hit for ${to} — skipping send`,
        );
        return false;
      }
      return true;
    } catch (err) {
      // Fail open, matching the quota/rate-limit precedents.
      this.logger.error(`Password reset cap counter unavailable (failing open): ${(err as Error).message}`);
      return true;
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.redis.quit().catch(() => this.redis.disconnect());
  }
}
