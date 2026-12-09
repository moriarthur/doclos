import { createHash } from 'crypto';
import { createTransport, type Transporter } from 'nodemailer';
import { MailService } from './mail.service';

// Unit tests only: nodemailer is mocked (no SMTP), Redis is a fake
// incr/pexpire pair (quota.service.spec.ts pattern) — no real Redis client.
jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({ sendMail: jest.fn(async () => undefined) })),
}));

const mockedCreateTransport = jest.mocked(createTransport);

describe('MailService', () => {
  const DAY_MS = 24 * 3_600_000;
  const EMAIL = 'a@b.co';
  const RESET_URL = 'https://f/reset-password?token=x';

  let sendMail: jest.Mock;
  let redis: {
    incr: jest.Mock;
    pexpire: jest.Mock;
    quit: jest.Mock;
    on: jest.Mock;
  };
  let logger: { log: jest.Mock; warn: jest.Mock; error: jest.Mock };
  let store: Map<string, number>;
  const prevEnv: Record<string, string | undefined> = {};

  const makeService = () => {
    const service = Object.create(MailService.prototype) as MailService;
    Object.defineProperty(service, 'redis', { value: redis });
    Object.defineProperty(service, 'logger', { value: logger });
    return service;
  };

  const capKey = (email: string): string => {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    return `pwdreset:day:${createHash('sha256').update(email).digest('hex')}:${day}`;
  };

  const setEnv = (over: Record<string, string | undefined> = {}) => {
    process.env.SMTP_USER = over.SMTP_USER ?? 'user';
    process.env.SMTP_PASS = over.SMTP_PASS ?? 'pass';
  };

  beforeAll(() => {
    for (const name of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'MAIL_FROM_NAME']) {
      prevEnv[name] = process.env[name];
      delete process.env[name];
    }
  });

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-09T10:00:00Z'));

    store = new Map();
    redis = {
      incr: jest.fn(async (key: string) => {
        store.set(key, (store.get(key) ?? 0) + 1);
        return store.get(key)!;
      }),
      pexpire: jest.fn(async () => 1),
      quit: jest.fn(async () => undefined),
      on: jest.fn(),
    };
    logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

    sendMail = jest.fn(async () => undefined);
    mockedCreateTransport.mockClear();
    mockedCreateTransport.mockImplementation(() => ({ sendMail }) as unknown as Transporter);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  afterAll(() => {
    for (const [name, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('returns without sending when SMTP env is unset', async () => {
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'de')).resolves.toBeUndefined();

    expect(mockedCreateTransport).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('sends the de template with the reset link', async () => {
    setEnv();
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'de')).resolves.toBeUndefined();

    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0][0] as { from: string; subject: string; html: string };
    expect(mail.from).toBe('"Doclos" <user>');
    expect(mail.subject).toBe('Doclos — Passwort zurücksetzen');
    expect(mail.html).toContain(RESET_URL);
    expect(mail.html).toContain('60 Minuten');
  });

  it('sends the en template', async () => {
    setEnv();
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'en')).resolves.toBeUndefined();

    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0][0] as { from: string; subject: string; html: string };
    expect(mail.subject).toBe('Doclos — Reset your password');
    expect(mail.html).toContain(RESET_URL);
    expect(mail.html).toContain('60 minutes');
  });

  it('skips sending silently once the per-email daily cap (3) is hit', async () => {
    setEnv();
    // Pre-seed today's counter to 3: the next attempt (4th) is over the cap.
    store.set(capKey(EMAIL), 3);
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'de')).resolves.toBeUndefined();

    expect(sendMail).not.toHaveBeenCalled();
    expect(redis.pexpire).not.toHaveBeenCalled(); // TTL only set on first hit of a window
  });

  it('fails open and sends when the cap counter is unavailable', async () => {
    setEnv();
    redis.incr.mockRejectedValue(new Error('down'));
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'en')).resolves.toBeUndefined();

    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('builds the transport with the SMTP defaults (host, port 465, secure)', async () => {
    setEnv();
    const service = makeService();

    expect(service.isConfigured()).toBe(true);
    expect(mockedCreateTransport).not.toHaveBeenCalled(); // lazy until first send

    await makeService().sendPasswordResetEmail(EMAIL, RESET_URL, 'de');

    expect(mockedCreateTransport).toHaveBeenCalledWith({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: 'user', pass: 'pass' },
    });
    expect(redis.pexpire).toHaveBeenCalledWith(
      capKey(EMAIL),
      DAY_MS,
    );
  });
});
