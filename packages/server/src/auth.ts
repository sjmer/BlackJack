import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const AUTH_COOKIE_NAME = 'bj_access';
export const DEFAULT_AUTH_MAX_ATTEMPTS = 5;
export const DEFAULT_AUTH_LOCKOUT_MS = 15 * 60 * 1000;
export const DEFAULT_AUTH_COOKIE_TTL_SEC = 30 * 24 * 60 * 60;
const MAX_TRACKED_IPS = 2_000;

export interface PasscodeGuardOptions {
  passcode?: string;
  maxAttempts?: number;
  lockoutMs?: number;
  cookieTtlSec?: number;
}

export type LoginAttemptResult =
  | { ok: true; setCookie: string }
  | { ok: false; status: 401; remaining: number; message: string }
  | { ok: false; status: 429; retryAfterSec: number; message: string };

interface IpAttemptState {
  fails: number;
  lockedUntil: number;
  updatedAt: number;
}

export function normalizeClientIp(raw: string | undefined): string {
  if (!raw) {
    return 'unknown';
  }

  const trimmed = raw.trim();
  if (trimmed.startsWith('::ffff:')) {
    return trimmed.slice(7);
  }

  return trimmed || 'unknown';
}

export function isLoopbackIp(raw: string | undefined): boolean {
  const ip = normalizeClientIp(raw);
  return ip === '127.0.0.1' || ip === '::1';
}

function parseCookieHeader(header: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!header) {
    return map;
  }

  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) {
      continue;
    }

    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name) {
      map.set(name, value);
    }
  }

  return map;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function formatRetryWait(retryAfterSec: number): string {
  if (retryAfterSec >= 60) {
    return `${Math.ceil(retryAfterSec / 60)} 分钟`;
  }

  return `${Math.max(1, retryAfterSec)} 秒`;
}

export class PasscodeGuard {
  readonly enabled: boolean;
  readonly maxAttempts: number;
  readonly lockoutMs: number;
  readonly cookieTtlSec: number;

  private readonly expectedDigest: Buffer | null;
  private readonly signingKey: Buffer | null;
  private readonly attempts = new Map<string, IpAttemptState>();

  constructor(options: PasscodeGuardOptions = {}) {
    const cleaned = (options.passcode ?? '').trim();
    this.enabled = cleaned.length > 0;
    this.maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? DEFAULT_AUTH_MAX_ATTEMPTS));
    this.lockoutMs = Math.max(1_000, Math.trunc(options.lockoutMs ?? DEFAULT_AUTH_LOCKOUT_MS));
    this.cookieTtlSec = Math.max(60, Math.trunc(options.cookieTtlSec ?? DEFAULT_AUTH_COOKIE_TTL_SEC));
    this.expectedDigest = this.enabled ? sha256(cleaned) : null;
    this.signingKey = this.enabled ? sha256(`bj-access-cookie:v1:${cleaned}`) : null;
  }

  isAuthorizedCookie(cookieHeader: string | undefined, now = Date.now()): boolean {
    if (!this.enabled || !this.signingKey) {
      return true;
    }

    const rawToken = parseCookieHeader(cookieHeader).get(AUTH_COOKIE_NAME);
    if (!rawToken) {
      return false;
    }

    const dot = rawToken.indexOf('.');
    if (dot <= 0) {
      return false;
    }

    const expiresText = rawToken.slice(0, dot);
    const sigHex = rawToken.slice(dot + 1);
    if (!/^\d+$/.test(expiresText) || !/^[0-9a-f]{64}$/.test(sigHex)) {
      return false;
    }

    const expiresAtSec = Number(expiresText);
    if (!Number.isSafeInteger(expiresAtSec) || expiresAtSec <= Math.floor(now / 1000)) {
      return false;
    }

    const expectedSig = createHmac('sha256', this.signingKey).update(expiresText).digest();
    const providedSig = Buffer.from(sigHex, 'hex');
    if (providedSig.length !== expectedSig.length) {
      return false;
    }

    return timingSafeEqual(expectedSig, providedSig);
  }

  attemptLogin(rawIp: string | undefined, candidate: unknown, now = Date.now()): LoginAttemptResult {
    if (!this.enabled || !this.expectedDigest || !this.signingKey) {
      return { ok: true, setCookie: this.buildClearCookieHeader() };
    }

    const ip = normalizeClientIp(rawIp);
    const current = this.attempts.get(ip);

    if (current && current.lockedUntil > now) {
      const retryAfterSec = Math.ceil((current.lockedUntil - now) / 1000);
      return {
        ok: false,
        status: 429,
        retryAfterSec,
        message: `尝试次数过多，请 ${formatRetryWait(retryAfterSec)}后再试`,
      };
    }

    const normalizedCandidate = typeof candidate === 'string' ? candidate.trim() : '';
    const candidateDigest = sha256(normalizedCandidate);
    const matched = normalizedCandidate.length > 0 && timingSafeEqual(this.expectedDigest, candidateDigest);

    if (matched) {
      this.attempts.delete(ip);
      return {
        ok: true,
        setCookie: this.buildSetCookieHeader(now),
      };
    }

    this.pruneIfNeeded(now);
    const priorFails = current && current.lockedUntil <= now ? (current.lockedUntil > 0 ? 0 : current.fails) : 0;
    const fails = priorFails + 1;

    if (fails >= this.maxAttempts) {
      const lockedUntil = now + this.lockoutMs;
      this.attempts.set(ip, { fails, lockedUntil, updatedAt: now });
      const retryAfterSec = Math.ceil(this.lockoutMs / 1000);
      return {
        ok: false,
        status: 429,
        retryAfterSec,
        message: `尝试次数过多，请 ${formatRetryWait(retryAfterSec)}后再试`,
      };
    }

    this.attempts.set(ip, { fails, lockedUntil: 0, updatedAt: now });
    const remaining = this.maxAttempts - fails;
    return {
      ok: false,
      status: 401,
      remaining,
      message: `暗号错误，还可尝试 ${remaining} 次`,
    };
  }

  buildSetCookieHeader(now = Date.now()): string {
    if (!this.signingKey) {
      return this.buildClearCookieHeader();
    }

    const expiresAtSec = Math.floor(now / 1000) + this.cookieTtlSec;
    const payload = String(expiresAtSec);
    const sig = createHmac('sha256', this.signingKey).update(payload).digest('hex');
    return `${AUTH_COOKIE_NAME}=${payload}.${sig}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${this.cookieTtlSec}`;
  }

  buildClearCookieHeader(): string {
    return `${AUTH_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  }

  private pruneIfNeeded(now: number): void {
    if (this.attempts.size < MAX_TRACKED_IPS) {
      return;
    }

    for (const [ip, state] of this.attempts.entries()) {
      const expiredLock = state.lockedUntil > 0 && state.lockedUntil <= now;
      const staleFail = state.lockedUntil === 0 && now - state.updatedAt > this.lockoutMs;
      if (expiredLock || staleFail) {
        this.attempts.delete(ip);
      }
    }

    if (this.attempts.size >= MAX_TRACKED_IPS) {
      const oldestKey = this.attempts.keys().next().value;
      if (oldestKey !== undefined) {
        this.attempts.delete(oldestKey);
      }
    }
  }
}

export function renderGatePageHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>BLACKJACK 21 · 访问验证</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #04100c;
      --card: rgba(7, 28, 21, 0.92);
      --gold: #d5a85a;
      --cream: #f5ebd4;
      --muted: #9eb3a8;
      --danger: #f08078;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      display: grid;
      place-items: center;
      padding: 24px;
      background:
        radial-gradient(ellipse at 50% 0%, rgba(45, 114, 83, 0.34), transparent 56%),
        linear-gradient(160deg, #071a13 0%, var(--bg) 100%);
      color: var(--cream);
      font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .gate {
      width: min(380px, 100%);
      padding: 28px 24px 24px;
      border: 1px solid rgba(213, 168, 90, 0.36);
      border-radius: 16px;
      background: var(--card);
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
    }
    .eyebrow {
      font-size: 11px;
      letter-spacing: 0.24em;
      color: var(--gold);
      font-weight: 700;
    }
    h1 {
      margin: 6px 0 18px;
      font-size: 24px;
      letter-spacing: 0.04em;
    }
    form {
      display: grid;
      gap: 12px;
    }
    input {
      width: 100%;
      height: 44px;
      padding: 0 14px;
      border: 1px solid rgba(213, 168, 90, 0.38);
      border-radius: 10px;
      background: rgba(3, 14, 10, 0.85);
      color: var(--cream);
      font-size: 15px;
      outline: none;
    }
    input:focus {
      border-color: var(--gold);
      box-shadow: 0 0 0 2px rgba(213, 168, 90, 0.22);
    }
    button {
      height: 44px;
      border: 2px solid #10150f;
      border-radius: 10px;
      background: linear-gradient(160deg, #fbf0d8, #dec89d);
      color: #121712;
      font-size: 14px;
      font-weight: 800;
      letter-spacing: 0.08em;
      cursor: pointer;
    }
    button:disabled {
      opacity: 0.6;
      cursor: not-allowed;
    }
    .error {
      min-height: 20px;
      margin: 10px 0 0;
      font-size: 13px;
      color: var(--danger);
    }
  </style>
</head>
<body>
  <main class="gate">
    <div class="eyebrow">PRIVATE TABLE</div>
    <h1>BLACKJACK 21</h1>
    <form id="gate-form" autocomplete="off">
      <input id="passcode" name="passcode" type="password" placeholder="输入访问暗号" autofocus required />
      <button id="submit-btn" type="submit">进入牌桌</button>
    </form>
    <p id="error" class="error" role="alert"></p>
  </main>
  <script>
    const form = document.getElementById('gate-form');
    const input = document.getElementById('passcode');
    const button = document.getElementById('submit-btn');
    const errorEl = document.getElementById('error');

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      errorEl.textContent = '';
      button.disabled = true;
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ passcode: input.value }),
        });
        if (res.ok) {
          window.location.reload();
          return;
        }
        const data = await res.json().catch(() => ({}));
        errorEl.textContent = data.error || '验证失败，请重试';
        input.select();
      } catch {
        errorEl.textContent = '网络异常，请稍后重试';
      } finally {
        button.disabled = false;
      }
    });
  </script>
</body>
</html>`;
}
