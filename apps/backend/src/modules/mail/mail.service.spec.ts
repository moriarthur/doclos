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
  let fetchMock: jest.Mock;
  // The environment's jest copy lacks stubGlobal/unstubGlobals, so the fetch
  // stub is swapped (and restored) directly on the global — same contract.
  const globalFetchRef = globalThis as { fetch?: unknown };
  let prevFetch: unknown;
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
    for (const name of [
      'SMTP_HOST',
      'SMTP_PORT',
      'SMTP_USER',
      'SMTP_PASS',
      'MAIL_FROM_NAME',
      'BREVO_API_KEY',
    ]) {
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

    delete process.env.BREVO_API_KEY;

    sendMail = jest.fn(async () => undefined);
    fetchMock = jest.fn();
    prevFetch = globalFetchRef.fetch;
    globalFetchRef.fetch = fetchMock;
    mockedCreateTransport.mockClear();
    mockedCreateTransport.mockImplementation(() => ({ sendMail }) as unknown as Transporter);
  });

  afterEach(() => {
    globalFetchRef.fetch = prevFetch;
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

  it('uses Brevo when BREVO_API_KEY is set, without touching SMTP', async () => {
    setEnv();
    process.env.BREVO_API_KEY = 'brevo-key';
    fetchMock.mockResolvedValue({ ok: true, status: 201, text: async () => '' });
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'de')).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockedCreateTransport).not.toHaveBeenCalled();
  });

  it('isConfigured() is true with BREVO_API_KEY + SMTP_USER alone (SMTP_PASS unset)', () => {
    setEnv({ SMTP_PASS: '' });
    process.env.BREVO_API_KEY = 'brevo-key';

    expect(makeService().isConfigured()).toBe(true);
  });

  it('posts the exact Brevo request body', async () => {
    setEnv();
    process.env.BREVO_API_KEY = 'brevo-key';
    fetchMock.mockResolvedValue({ ok: true, status: 201, text: async () => '' });

    await makeService().sendPasswordResetEmail(EMAIL, RESET_URL, 'de');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'api-key': 'brevo-key', 'content-type': 'application/json' });
    const body = JSON.parse(init.body as string) as {
      sender: { email: string; name: string };
      to: { email: string }[];
      subject: string;
      htmlContent: string;
    };
    expect(body.sender).toEqual({ email: 'user', name: 'Doclos' });
    expect(body.to).toEqual([{ email: EMAIL }]);
    expect(body.subject).toBe('Doclos — Passwort zurücksetzen');
    expect(body.htmlContent).toContain(RESET_URL);
  });

  it('skips with a warning when BREVO_API_KEY is set without SMTP_USER', async () => {
    delete process.env.SMTP_USER;
    process.env.BREVO_API_KEY = 'brevo-key';
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'en')).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockedCreateTransport).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0); // cap never consumed
  });

  it('logs and swallows a Brevo non-2xx response without falling back to SMTP', async () => {
    setEnv();
    process.env.BREVO_API_KEY = 'brevo-key';
    fetchMock.mockResolvedValue({ ok: false, status: 401, text: async () => '{"code":"unauthorized"}' });
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'de')).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(String(logger.error.mock.calls[0][0])).toContain('401');
    expect(mockedCreateTransport).not.toHaveBeenCalled();
  });

  it('logs and swallows a fetch network error', async () => {
    setEnv();
    process.env.BREVO_API_KEY = 'brevo-key';
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'en')).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(String(logger.error.mock.calls[0][0])).toContain('ECONNREFUSED');
  });

  it('enforces the per-email daily cap on the Brevo branch', async () => {
    setEnv();
    process.env.BREVO_API_KEY = 'brevo-key';
    store.set(capKey(EMAIL), 3); // next attempt is over the cap
    const service = makeService();

    await expect(service.sendPasswordResetEmail(EMAIL, RESET_URL, 'de')).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1); // the cap warning
  });

  it('maps the 15 s Brevo timeout to a clear logged error', async () => {
    setEnv();
    process.env.BREVO_API_KEY = 'brevo-key';
    fetchMock.mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('The operation was aborted')));
        }),
    );
    const service = makeService();

    const promise = service.sendPasswordResetEmail(EMAIL, RESET_URL, 'en');
    await jest.advanceTimersByTimeAsync(15_000);
    await expect(promise).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(String(logger.error.mock.calls[0][0])).toContain('timed out');
  });

  it('uses SMTP without calling fetch when BREVO_API_KEY is unset', async () => {
    setEnv();

    await makeService().sendPasswordResetEmail(EMAIL, RESET_URL, 'de');

    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
