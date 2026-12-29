import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type AuthMode = 'cookie' | 'bearer';

export interface RequestContext {
  workspaceId: string;
  actor: { kind: 'human'; id: string };
  scopes: string[];
  authMode?: AuthMode;
}

export interface AuthStrategy {
  authenticate(token: string | null): Promise<RequestContext | null>;
  /**
   * Resolves a RequestContext after the daemon has already authenticated the
   * caller via an HMAC-verified session cookie or single-use bootstrap code.
   */
  resolveSessionContext?(): Promise<RequestContext | null>;
  /**
   * Derives a domain-separated key for signing browser session cookies.
   * Must never return the raw daemon bearer token.
   */
  deriveSessionSigningKey?(): Buffer;
}

export const SESSION_COOKIE_NAME = 'singularity_session';
export const SESSION_COOKIE_MAX_AGE_SEC = 2_592_000; // 30 days
export const SESSION_SIGNING_DOMAIN = 'singularity:web-session:v1';
export const BOOTSTRAP_CODE_TTL_MS = 300_000; // 5 minutes
export const AUTH_RATE_LIMIT_MAX_FAILURES = 10;
export const AUTH_RATE_LIMIT_WINDOW_MS = 60_000; // 60 seconds

export function ensureLocalDaemonToken(tokenPath: string): string {
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 32) {
      try {
        fs.chmodSync(tokenPath, 0o600);
      } catch {
        // Best-effort permission tightening
      }
      return existing;
    }
  }
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenPath, `${generated}\n`, { mode: 0o600 });
  return generated;
}

export type WorkspaceIdResolver = string | (() => Promise<string | null> | string | null);

export class LocalTokenAuthStrategy implements AuthStrategy {
  private readonly expectedBuffer: Buffer;
  private readonly workspaceIdResolver: WorkspaceIdResolver;

  constructor(token: string, defaultWorkspaceId: WorkspaceIdResolver = 'default') {
    this.expectedBuffer = Buffer.from(token, 'utf8');
    this.workspaceIdResolver = defaultWorkspaceId;
  }

  deriveSessionSigningKey(): Buffer {
    return crypto
      .createHmac('sha256', this.expectedBuffer)
      .update(SESSION_SIGNING_DOMAIN)
      .digest();
  }

  async resolveSessionContext(): Promise<RequestContext> {
    const resolvedWorkspaceId =
      typeof this.workspaceIdResolver === 'function'
        ? (await this.workspaceIdResolver()) ?? 'default'
        : this.workspaceIdResolver;

    return {
      workspaceId: resolvedWorkspaceId,
      actor: { kind: 'human', id: 'local-owner' },
      scopes: ['*'],
    };
  }

  async authenticate(token: string | null): Promise<RequestContext | null> {
    if (!token) return null;
    const provided = Buffer.from(token, 'utf8');
    if (provided.length !== this.expectedBuffer.length) return null;
    if (!crypto.timingSafeEqual(provided, this.expectedBuffer)) return null;

    const ctx = await this.resolveSessionContext();
    return {
      ...ctx,
      authMode: 'bearer',
    };
  }
}

export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  return match?.[1] ?? null;
}

export function parseSessionCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const name = trimmed.slice(0, eqIndex).trim();
    if (name !== SESSION_COOKIE_NAME) continue;
    const value = trimmed.slice(eqIndex + 1).trim();
    return value.length > 0 ? value : null;
  }
  return null;
}

export interface SessionCookieClaims {
  jti: string;
  iat: number;
  exp: number;
}

export interface IssuedSessionCookie {
  cookieValue: string;
  jti: string;
  expiresAt: string;
}

interface RawSessionPayload {
  v: 1;
  jti: string;
  iat: number;
  exp: number;
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export class SessionCookieManager {
  private readonly signingKey: Buffer;
  private readonly maxAgeSec: number;
  /** Maps revoked jti -> expiry timestamp in unix seconds. */
  private readonly revokedJtis = new Map<string, number>();

  constructor(signingKey: Buffer, options?: { maxAgeSec?: number }) {
    this.signingKey = Buffer.from(signingKey);
    this.maxAgeSec = options?.maxAgeSec ?? SESSION_COOKIE_MAX_AGE_SEC;
  }

  issue(nowMs = Date.now()): IssuedSessionCookie {
    const iat = Math.floor(nowMs / 1000);
    const exp = iat + this.maxAgeSec;
    const jti = crypto.randomBytes(16).toString('hex');
    const payload: RawSessionPayload = { v: 1, jti, iat, exp };
    const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = crypto
      .createHmac('sha256', this.signingKey)
      .update(encodedPayload)
      .digest('base64url');

    return {
      cookieValue: `${encodedPayload}.${signature}`,
      jti,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  verify(
    cookieValue: string | null | undefined,
    nowMs = Date.now(),
  ): SessionCookieClaims | null {
    if (!cookieValue || typeof cookieValue !== 'string') return null;
    const dotIndex = cookieValue.indexOf('.');
    if (dotIndex <= 0 || dotIndex !== cookieValue.lastIndexOf('.')) return null;

    const encodedPayload = cookieValue.slice(0, dotIndex);
    const providedSig = cookieValue.slice(dotIndex + 1);
    if (!encodedPayload || !providedSig) return null;
    if (!BASE64URL_RE.test(encodedPayload) || !BASE64URL_RE.test(providedSig)) return null;

    const expectedSigBuf = crypto
      .createHmac('sha256', this.signingKey)
      .update(encodedPayload)
      .digest();
    const providedSigBuf = Buffer.from(providedSig, 'base64url');
    if (
      providedSigBuf.length !== expectedSigBuf.length ||
      providedSigBuf.toString('base64url') !== providedSig
    ) {
      return null;
    }
    if (!crypto.timingSafeEqual(providedSigBuf, expectedSigBuf)) return null;

    let parsed: unknown;
    try {
      const json = Buffer.from(encodedPayload, 'base64url').toString('utf8');
      parsed = JSON.parse(json);
    } catch {
      return null;
    }

    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Partial<RawSessionPayload>;
    if (
      record.v !== 1 ||
      typeof record.jti !== 'string' ||
      record.jti.length === 0 ||
      typeof record.iat !== 'number' ||
      !Number.isInteger(record.iat) ||
      typeof record.exp !== 'number' ||
      !Number.isInteger(record.exp)
    ) {
      return null;
    }

    const nowSec = Math.floor(nowMs / 1000);
    this.pruneRevocations(nowSec);
    if (record.exp <= nowSec) return null;
    if (this.revokedJtis.has(record.jti)) return null;

    return {
      jti: record.jti,
      iat: record.iat,
      exp: record.exp,
    };
  }

  revoke(jti: string, expSec?: number, nowMs = Date.now()): void {
    const nowSec = Math.floor(nowMs / 1000);
    this.pruneRevocations(nowSec);
    const effectiveExp = expSec ?? nowSec + this.maxAgeSec;
    if (effectiveExp > nowSec) {
      this.revokedJtis.set(jti, effectiveExp);
    }
  }

  get revokedCount(): number {
    return this.revokedJtis.size;
  }

  parseSessionCookie(cookieHeader: string | undefined): string | null {
    return parseSessionCookie(cookieHeader);
  }

  formatSetCookieHeader(
    value: string,
    options?: { secure?: boolean; maxAgeSec?: number },
  ): string {
    const maxAgeSec = options?.maxAgeSec ?? this.maxAgeSec;
    const secureSuffix = options?.secure ? '; Secure' : '';
    return `${SESSION_COOKIE_NAME}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${secureSuffix}`;
  }

  formatClearCookieHeader(options?: { secure?: boolean }): string {
    const secureSuffix = options?.secure ? '; Secure' : '';
    return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureSuffix}`;
  }

  private pruneRevocations(nowSec: number): void {
    for (const [jti, exp] of this.revokedJtis) {
      if (exp <= nowSec) {
        this.revokedJtis.delete(jti);
      }
    }
  }
}

interface BootstrapCodeEntry {
  code: string;
  buf: Buffer;
  expiresAtMs: number;
}

export class BootstrapCodeStore {
  private readonly ttlMs: number;
  private readonly entries = new Set<BootstrapCodeEntry>();

  constructor(options?: { ttlMs?: number }) {
    this.ttlMs = options?.ttlMs ?? BOOTSTRAP_CODE_TTL_MS;
  }

  mint(nowMs = Date.now()): string {
    this.pruneExpired(nowMs);
    const code = `bstrap_${crypto.randomBytes(32).toString('hex')}`;
    this.entries.add({
      code,
      buf: Buffer.from(code, 'utf8'),
      expiresAtMs: nowMs + this.ttlMs,
    });
    return code;
  }

  consume(code: string, nowMs = Date.now()): boolean {
    if (!code || typeof code !== 'string') {
      this.pruneExpired(nowMs);
      return false;
    }

    const provided = Buffer.from(code, 'utf8');
    let matched: BootstrapCodeEntry | null = null;

    // Constant-time scan over active entries without early exit
    for (const entry of this.entries) {
      if (
        provided.length === entry.buf.length &&
        crypto.timingSafeEqual(provided, entry.buf)
      ) {
        matched = entry;
      }
    }

    if (matched) {
      // Delete atomically on first lookup regardless of expiry
      this.entries.delete(matched);
    }

    this.pruneExpired(nowMs);

    if (!matched) return false;
    return matched.expiresAtMs > nowMs;
  }

  get size(): number {
    return this.entries.size;
  }

  private pruneExpired(nowMs: number): void {
    for (const entry of this.entries) {
      if (entry.expiresAtMs <= nowMs) {
        this.entries.delete(entry);
      }
    }
  }
}

export type RateLimitCheckResult =
  | { allowed: true }
  | { allowed: false; retryAfterSec: number };

export class AuthRateLimiter {
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly failuresByIp = new Map<string, number[]>();

  constructor(options?: { maxFailures?: number; windowMs?: number }) {
    this.maxFailures = options?.maxFailures ?? AUTH_RATE_LIMIT_MAX_FAILURES;
    this.windowMs = options?.windowMs ?? AUTH_RATE_LIMIT_WINDOW_MS;
  }

  check(ip: string, nowMs = Date.now()): RateLimitCheckResult {
    const timestamps = this.pruneIp(ip, nowMs);
    if (timestamps.length >= this.maxFailures) {
      const oldestBlocking = timestamps[timestamps.length - this.maxFailures] ?? timestamps[0]!;
      const retryAfterMs = Math.max(1000, oldestBlocking + this.windowMs - nowMs);
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      };
    }
    return { allowed: true };
  }

  recordFailure(ip: string, nowMs = Date.now()): void {
    const timestamps = this.pruneIp(ip, nowMs);
    timestamps.push(nowMs);
    this.failuresByIp.set(ip, timestamps);
    if (this.failuresByIp.size > 10_000) {
      for (const [key] of this.failuresByIp) {
        this.pruneIp(key, nowMs);
      }
    }
  }

  reset(ip: string): void {
    this.failuresByIp.delete(ip);
  }

  private pruneIp(ip: string, nowMs: number): number[] {
    const existing = this.failuresByIp.get(ip);
    if (!existing) return [];
    const cutoff = nowMs - this.windowMs;
    const filtered = existing.filter((ts) => ts > cutoff);
    if (filtered.length === 0) {
      this.failuresByIp.delete(ip);
    } else if (filtered.length !== existing.length) {
      this.failuresByIp.set(ip, filtered);
    }
    return filtered;
  }
}
