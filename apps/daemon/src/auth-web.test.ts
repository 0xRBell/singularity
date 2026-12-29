import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { WsEventEnvelope } from '@singularity/contracts';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import {
  AuthRateLimiter,
  BootstrapCodeStore,
  LocalTokenAuthStrategy,
  SESSION_COOKIE_NAME,
  SessionCookieManager,
} from './auth.js';
import {
  formatDisplayHost,
  openBrowserUrl,
  parseDaemonCliArgs,
  shouldMintBootstrapCode,
  validateBindHost,
} from './index.js';
import {
  isHttpsRequest,
  isLoopbackHost,
  resolveAllowedCorsOrigins,
  resolveAllowedHosts,
  STATIC_SECURITY_HEADERS,
  validateCookieCsrf,
  validateHostHeader,
} from './security.js';
import { createDaemonApp, startDaemonServer, type RunningDaemon } from './server.js';
import { resolveWebAssetsDir } from './web-assets.js';

const execFileAsync = promisify(execFile);

function extractCookiePair(setCookieHeader: string | null): string {
  expect(setCookieHeader).toBeTruthy();
  const pair = setCookieHeader!.split(';')[0]!.trim();
  expect(pair.startsWith(`${SESSION_COOKIE_NAME}=`)).toBe(true);
  return pair;
}

function connectWsExpectError(
  url: string,
  headers?: Record<string, string>,
): Promise<number> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      ws.terminate();
      reject(new Error(`Timed out waiting for WebSocket error (${url})`));
    }, 5_000);
    timer.unref?.();

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    ws.once('open', () => {
      finish(() => {
        ws.terminate();
        reject(new Error(`Expected WebSocket handshake to fail, but it opened (${url})`));
      });
    });
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      finish(() => {
        ws.terminate();
        resolve(res.statusCode ?? 0);
      });
    });
    ws.on('error', (err) => {
      finish(() => reject(err));
    });
  });
}

async function connectWsSuccess(
  url: string,
  headers: Record<string, string>,
): Promise<{ ws: WebSocket; events: WsEventEnvelope[] }> {
  const events: WsEventEnvelope[] = [];
  const ws = new WebSocket(url, { headers });
  ws.on('message', (data) => {
    const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
    if (typeof parsed.seq === 'number') {
      events.push(parsed as unknown as WsEventEnvelope);
    }
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out waiting for WebSocket open (${url})`));
    }, 5_000);
    timer.unref?.();
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  return { ws, events };
}

function sendRawHttpRequest(
  port: number,
  rawRequest: string,
): Promise<{ statusCode: number; headersText: string; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(rawRequest);
    });
    sock.setTimeout(5_000, () => {
      sock.destroy(new Error(`Raw HTTP request timed out on port ${port}`));
    });
    let chunks = '';
    sock.on('data', (chunk) => {
      chunks += chunk.toString('utf8');
    });
    sock.on('end', () => {
      const splitIdx = chunks.indexOf('\r\n\r\n');
      const headersText = splitIdx >= 0 ? chunks.slice(0, splitIdx) : chunks;
      const body = splitIdx >= 0 ? chunks.slice(splitIdx + 4) : '';
      const statusLine = headersText.split('\r\n')[0] ?? '';
      const match = /^HTTP\/\d\.\d\s+(\d+)/.exec(statusLine);
      resolve({
        statusCode: match ? Number(match[1]) : 0,
        headersText,
        body,
      });
    });
    sock.on('error', reject);
  });
}

function sendHttpRequestWithCustomHost(options: {
  port: number;
  method?: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body,
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

describe('Milestone 1 — Daemon Auth, Security, Static UI Serving & CLI', () => {
  const token = 'test-daemon-secret-0123456789abcdef0123456789abcdef0123456789ab';
  let storage: StorageProvider;
  let tempDir: string;
  let webDir: string;
  const activeDaemons: RunningDaemon[] = [];

  beforeEach(async () => {
    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-m1-test-'));
    webDir = path.join(tempDir, 'web-dist');
    fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(webDir, 'index.html'),
      '<!doctype html><html><head><title>Singularity</title></head><body><div id="app"></div></body></html>',
      'utf8',
    );
    fs.writeFileSync(
      path.join(webDir, 'assets', 'app-abc123.js'),
      'console.log("singularity-web");',
      'utf8',
    );
    fs.writeFileSync(path.join(webDir, 'favicon.png'), Buffer.from([137, 80, 78, 71]));
    fs.writeFileSync(path.join(webDir, '.env'), 'SECRET=should-never-be-served\n', 'utf8');
    fs.writeFileSync(path.join(tempDir, 'daemon.token'), `${token}\n`, 'utf8');
  });

  afterEach(async () => {
    while (activeDaemons.length > 0) {
      const daemon = activeDaemons.pop()!;
      await daemon.close();
    }
    await storage.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function startTestDaemon(overrides?: Partial<Parameters<typeof startDaemonServer>[0]>) {
    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      webhookPort: 0,
      startWebhookListener: true,
      startMemoryGardener: false,
      storage,
      auth: new LocalTokenAuthStrategy(token, async () => {
        const ws = await storage.repos.workspaces.getDefault();
        return ws?.id ?? 'default';
      }),
      appInternalRoot: path.join(tempDir, '.singularity'),
      webDir,
      ...overrides,
    });
    activeDaemons.push(daemon);
    return daemon;
  }

  describe('Auth primitives unit tests', () => {
    it('derives domain-separated HMAC signing keys, enforces expiry & revocation, and prunes expired revocations', () => {
      const strategy = new LocalTokenAuthStrategy(token);
      const signingKey = strategy.deriveSessionSigningKey();
      expect(signingKey.equals(Buffer.from(token, 'utf8'))).toBe(false);
      expect(signingKey.length).toBe(32);

      const manager = new SessionCookieManager(signingKey);
      const t0 = 1_700_000_000_000;
      const issued = manager.issue(t0);

      expect(issued.cookieValue).not.toContain(token);
      const verified = manager.verify(issued.cookieValue, t0 + 1_000);
      expect(verified).toEqual({
        jti: issued.jti,
        iat: Math.floor(t0 / 1000),
        exp: Math.floor(t0 / 1000) + 2_592_000,
      });

      // Tampered signature / payload rejected
      expect(manager.verify(`${issued.cookieValue}x`, t0 + 1_000)).toBeNull();
      const [payloadPart, sigPart] = issued.cookieValue.split('.');
      expect(manager.verify(`${payloadPart}A.${sigPart}`, t0 + 1_000)).toBeNull();

      // Expired after 30 days
      expect(manager.verify(issued.cookieValue, t0 + 2_592_000 * 1000)).toBeNull();

      // Revocation invalidates immediately and prunes after exp
      manager.revoke(issued.jti, verified!.exp, t0 + 10_000);
      expect(manager.revokedCount).toBe(1);
      expect(manager.verify(issued.cookieValue, t0 + 20_000)).toBeNull();

      const second = manager.issue(t0 + 2_592_001 * 1000);
      expect(manager.verify(second.cookieValue, t0 + 2_592_002 * 1000)).not.toBeNull();
      expect(manager.revokedCount).toBe(0);
    });

    it('enforces single-use and 5-minute TTL on BootstrapCodeStore', () => {
      const store = new BootstrapCodeStore();
      const t0 = 1_700_000_000_000;
      const code = store.mint(t0);
      expect(code).toMatch(/^bstrap_[0-9a-f]{64}$/);
      expect(store.size).toBe(1);

      expect(store.consume('bstrap_wrong', t0 + 100)).toBe(false);
      expect(store.size).toBe(1);

      expect(store.consume(code, t0 + 100)).toBe(true);
      expect(store.size).toBe(0);
      expect(store.consume(code, t0 + 200)).toBe(false);

      const expiring = store.mint(t0);
      expect(store.consume(expiring, t0 + 300_000)).toBe(false);
      expect(store.size).toBe(0);
    });

    it('enforces sliding-window 10 failures / 60s on AuthRateLimiter', () => {
      const limiter = new AuthRateLimiter();
      const t0 = 1_700_000_000_000;

      for (let i = 0; i < 10; i += 1) {
        expect(limiter.check('127.0.0.1', t0 + i * 1_000)).toEqual({ allowed: true });
        limiter.recordFailure('127.0.0.1', t0 + i * 1_000);
      }

      const blocked = limiter.check('127.0.0.1', t0 + 15_000);
      expect(blocked.allowed).toBe(false);
      if (!blocked.allowed) {
        expect(blocked.retryAfterSec).toBe(45);
      }

      // Different IP is unaffected
      expect(limiter.check('10.0.0.2', t0 + 15_000)).toEqual({ allowed: true });

      // After first failure slides out (> 60s), requests are allowed again
      expect(limiter.check('127.0.0.1', t0 + 60_001)).toEqual({ allowed: true });

      limiter.reset('127.0.0.1');
      expect(limiter.check('127.0.0.1', t0 + 15_000)).toEqual({ allowed: true });
    });

    it('validates Host allowlists, cookie CSRF, CORS origins, and HTTPS detection', () => {
      expect(isLoopbackHost('127.0.0.1')).toBe(true);
      expect(isLoopbackHost('localhost')).toBe(true);
      expect(isLoopbackHost('::1')).toBe(true);
      expect(isLoopbackHost('[::1]')).toBe(true);
      expect(isLoopbackHost('0.0.0.0')).toBe(false);
      expect(isLoopbackHost('192.168.1.5')).toBe(false);

      const boundList = resolveAllowedHosts({
        boundHost: '127.0.0.1',
        port: 43010,
      });
      expect(validateHostHeader('127.0.0.1:43010', boundList)).toBe(true);
      expect(validateHostHeader('localhost:43010', boundList)).toBe(true);
      expect(validateHostHeader('[::1]:43010', boundList)).toBe(true);
      expect(validateHostHeader('localhost', boundList)).toBe(false);
      expect(validateHostHeader('evil.example:43010', boundList)).toBe(false);

      const port80List = resolveAllowedHosts({ boundHost: '127.0.0.1', port: 80 });
      expect(validateHostHeader('localhost', port80List)).toBe(true);
      expect(validateHostHeader('127.0.0.1:80', port80List)).toBe(true);

      const nonLoopbackList = resolveAllowedHosts({
        boundHost: '192.168.1.25',
        port: 43010,
        extraAllowedHosts: 'singularity.tailnet.ts.net:43010, mybox.local',
      });
      expect(validateHostHeader('192.168.1.25:43010', nonLoopbackList)).toBe(true);
      expect(validateHostHeader('singularity.tailnet.ts.net:43010', nonLoopbackList)).toBe(true);
      expect(validateHostHeader('mybox.local', nonLoopbackList)).toBe(true);
      expect(validateHostHeader('evil.example:43010', nonLoopbackList)).toBe(false);

      expect(
        validateCookieCsrf({
          method: 'POST',
          originHeader: 'http://127.0.0.1:43010',
          validatedHost: '127.0.0.1:43010',
        }),
      ).toBe(true);
      expect(
        validateCookieCsrf({
          method: 'POST',
          secFetchSiteHeader: 'same-origin',
          validatedHost: '127.0.0.1:43010',
        }),
      ).toBe(true);
      expect(
        validateCookieCsrf({
          method: 'POST',
          originHeader: 'http://localhost:3000',
          validatedHost: '127.0.0.1:43010',
        }),
      ).toBe(false);
      expect(
        validateCookieCsrf({
          method: 'POST',
          secFetchSiteHeader: 'cross-site',
          validatedHost: '127.0.0.1:43010',
        }),
      ).toBe(false);
      expect(
        validateCookieCsrf({
          method: 'POST',
          validatedHost: '127.0.0.1:43010',
        }),
      ).toBe(false);
      expect(
        validateCookieCsrf({
          method: 'GET',
          originHeader: 'http://127.0.0.1:43010',
          secFetchSiteHeader: 'same-origin',
          validatedHost: '127.0.0.1:43010',
          isWebSocketUpgrade: true,
        }),
      ).toBe(true);
      expect(
        validateCookieCsrf({
          method: 'GET',
          secFetchSiteHeader: 'same-origin',
          validatedHost: '127.0.0.1:43010',
          isWebSocketUpgrade: true,
        }),
      ).toBe(false);

      expect(resolveAllowedCorsOrigins(undefined).size).toBe(0);
      expect(resolveAllowedCorsOrigins('*, https://ui.example.com/ , http://127.0.0.1:5173')).toEqual(
        new Set(['https://ui.example.com', 'http://127.0.0.1:5173']),
      );

      expect(isHttpsRequest({ 'x-forwarded-proto': 'https, http' })).toBe(true);
      expect(isHttpsRequest({ 'x-forwarded-proto': 'http' })).toBe(false);
      expect(isHttpsRequest({}, true)).toBe(true);
    });
  });

  describe('POST /api/v1/auth/session, cookie lifecycle, restart, rotation & logout', () => {
    it('issues HttpOnly SameSite=Strict cookie (plus Secure on HTTPS), never exposes raw token, survives restart, fails on rotation and logout', async () => {
      const daemon1 = await startTestDaemon();

      // Rejects invalid token
      const badRes = await fetch(`${daemon1.url}/api/v1/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'wrong-token' }),
      });
      expect(badRes.status).toBe(401);

      // Accepts valid { token } body
      const okRes = await fetch(`${daemon1.url}/api/v1/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      expect(okRes.status).toBe(200);
      const setCookie = okRes.headers.get('set-cookie');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Strict');
      expect(setCookie).toContain('Path=/');
      expect(setCookie).toContain('Max-Age=2592000');
      expect(setCookie).not.toContain('Secure');
      expect(setCookie).not.toContain(token);

      const okBodyText = await okRes.text();
      expect(okBodyText).not.toContain(token);
      const okBody = JSON.parse(okBodyText) as { ok: boolean; expiresAt: string };
      expect(okBody.ok).toBe(true);
      expect(Number.isNaN(Date.parse(okBody.expiresAt))).toBe(false);

      const cookieHeader = extractCookiePair(setCookie);

      // Accepts Authorization: Bearer with empty body AND sets ; Secure when X-Forwarded-Proto: https
      const bearerSessionRes = await fetch(`${daemon1.url}/api/v1/auth/session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Forwarded-Proto': 'https',
        },
      });
      expect(bearerSessionRes.status).toBe(200);
      expect(bearerSessionRes.headers.get('set-cookie')).toContain('; Secure');

      // Also accepts Authorization: Bearer with {} body
      const bearerEmptyObjRes = await fetch(`${daemon1.url}/api/v1/auth/session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      expect(bearerEmptyObjRes.status).toBe(200);

      // Cookie authenticates GET /api/v1/auth/status & /api/v1/system/health
      const statusRes = await fetch(`${daemon1.url}/api/v1/auth/status`, {
        headers: { Cookie: cookieHeader },
      });
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toEqual({
        authenticated: true,
        mode: 'cookie',
        actor: { kind: 'human', id: 'local-owner' },
        workspaceId: 'default',
      });

      const bearerStatusRes = await fetch(`${daemon1.url}/api/v1/auth/status`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(bearerStatusRes.status).toBe(200);
      expect(((await bearerStatusRes.json()) as { mode: string }).mode).toBe('bearer');

      // Cookie authenticates /api/v1/ws with same-origin Origin
      const ws1 = await connectWsSuccess(`${daemon1.url.replace(/^http/, 'ws')}/api/v1/ws`, {
        Cookie: cookieHeader,
        Origin: daemon1.url,
      });
      ws1.ws.close();

      // Simulated daemon restart with SAME daemon.token -> cookie remains valid on HTTP + WS
      await daemon1.close();
      activeDaemons.pop();
      const daemon2 = await startTestDaemon();

      const afterRestartHealth = await fetch(`${daemon2.url}/api/v1/system/health`, {
        headers: { Cookie: cookieHeader },
      });
      expect(afterRestartHealth.status).toBe(200);

      const ws2 = await connectWsSuccess(`${daemon2.url.replace(/^http/, 'ws')}/api/v1/ws`, {
        Cookie: cookieHeader,
        Origin: daemon2.url,
      });
      ws2.ws.close();

      // Logout revokes cookie jti and emits clear cookie header
      const logoutRes = await fetch(`${daemon2.url}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          Cookie: cookieHeader,
          Origin: daemon2.url,
        },
      });
      expect(logoutRes.status).toBe(200);
      expect(await logoutRes.json()).toEqual({ ok: true });
      const clearCookie = logoutRes.headers.get('set-cookie');
      expect(clearCookie).toContain(`${SESSION_COOKIE_NAME}=;`);
      expect(clearCookie).toContain('Max-Age=0');

      // Revoked cookie fails with 401 on HTTP and WS
      const postLogoutHealth = await fetch(`${daemon2.url}/api/v1/system/health`, {
        headers: { Cookie: cookieHeader },
      });
      expect(postLogoutHealth.status).toBe(401);

      const postLogoutWsStatus = await connectWsExpectError(
        `${daemon2.url.replace(/^http/, 'ws')}/api/v1/ws`,
        { Cookie: cookieHeader, Origin: daemon2.url },
      );
      expect(postLogoutWsStatus).toBe(401);

      // Fresh cookie fails immediately after daemon.token rotates
      const freshSession = await fetch(`${daemon2.url}/api/v1/auth/session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const freshCookie = extractCookiePair(freshSession.headers.get('set-cookie'));

      await daemon2.close();
      activeDaemons.pop();

      const rotatedToken = 'rotated-daemon-token-fedcba9876543210fedcba9876543210fedcba9876';
      const daemonRotated = await startTestDaemon({
        auth: new LocalTokenAuthStrategy(rotatedToken),
      });

      const rotatedHttp = await fetch(`${daemonRotated.url}/api/v1/system/health`, {
        headers: { Cookie: freshCookie },
      });
      expect(rotatedHttp.status).toBe(401);

      const rotatedWsStatus = await connectWsExpectError(
        `${daemonRotated.url.replace(/^http/, 'ws')}/api/v1/ws`,
        { Cookie: freshCookie, Origin: daemonRotated.url },
      );
      expect(rotatedWsStatus).toBe(401);
    });
  });

  describe('POST /api/v1/auth/exchange & AuthRateLimiter', () => {
    it('exchanges a bootstrap code exactly once (including concurrent attempts) and rejects expired codes', async () => {
      const bootstrapCodes = new BootstrapCodeStore({ ttlMs: 5 * 60 * 1000 });
      const daemon = await startTestDaemon({ bootstrapCodes });

      // Concurrent exchange race: only 1 succeeds
      const code = bootstrapCodes.mint();
      const [r1, r2] = await Promise.all([
        fetch(`${daemon.url}/api/v1/auth/exchange`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code }),
        }),
        fetch(`${daemon.url}/api/v1/auth/exchange`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code }),
        }),
      ]);

      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 401]);

      const winner = r1.status === 200 ? r1 : r2;
      const cookie = extractCookiePair(winner.headers.get('set-cookie'));
      const health = await fetch(`${daemon.url}/api/v1/system/health`, {
        headers: { Cookie: cookie },
      });
      expect(health.status).toBe(200);

      // Replay fails
      const replay = await fetch(`${daemon.url}/api/v1/auth/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      expect(replay.status).toBe(401);

      // Expired code (> 5 min) fails
      const expiredCode = bootstrapCodes.mint(Date.now() - 301_000);
      const expiredRes = await fetch(`${daemon.url}/api/v1/auth/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: expiredCode }),
      });
      expect(expiredRes.status).toBe(401);
    });

    it('returns 429 with Retry-After on the 11th failed attempt within 60s on /session and /exchange', async () => {
      const daemon1 = await startTestDaemon();
      for (let i = 0; i < 10; i += 1) {
        const res = await fetch(`${daemon1.url}/api/v1/auth/session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: `bad-${i}` }),
        });
        expect(res.status).toBe(401);
      }

      const eleventhSession = await fetch(`${daemon1.url}/api/v1/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'bad-11' }),
      });
      expect(eleventhSession.status).toBe(429);
      expect(Number(eleventhSession.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

      // Separate daemon instance to test /exchange rate limit cleanly
      const daemon2 = await startTestDaemon();
      for (let i = 0; i < 10; i += 1) {
        const res = await fetch(`${daemon2.url}/api/v1/auth/exchange`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: `bstrap_bad_${i}` }),
        });
        expect(res.status).toBe(401);
      }

      const eleventhExchange = await fetch(`${daemon2.url}/api/v1/auth/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'bstrap_bad_11' }),
      });
      expect(eleventhExchange.status).toBe(429);
      expect(Number(eleventhExchange.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    });
  });

  describe('Host guard, Cookie CSRF/CSWSH, WS ?token= removal & CORS lockdown', () => {
    it('rejects ?token= on WS with 401, rejects bad Host with 403, enforces CSWSH on cookie WS, and allows Bearer WS', async () => {
      const daemon = await startTestDaemon();
      const wsBase = `${daemon.url.replace(/^http/, 'ws')}/api/v1/ws`;

      // ?token= query param MUST fail with 401
      const queryTokenStatus = await connectWsExpectError(
        `${wsBase}?token=${encodeURIComponent(token)}`,
      );
      expect(queryTokenStatus).toBe(401);

      // Authorization: Bearer succeeds with no Origin
      const bearerConn = await connectWsSuccess(wsBase, {
        Authorization: `Bearer ${token}`,
      });
      bearerConn.ws.close();

      // Spoofed Host header on WS fails with 403 even with valid Bearer token
      const badHostWs = await connectWsExpectError(wsBase, {
        Host: `evil.example:${daemon.port}`,
        Authorization: `Bearer ${token}`,
      });
      expect(badHostWs).toBe(403);

      // Obtain valid cookie
      const sessionRes = await fetch(`${daemon.url}/api/v1/auth/session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const cookieHeader = extractCookiePair(sessionRes.headers.get('set-cookie'));

      // Cookie WS with cross-origin Origin -> 403
      const crossOriginWs = await connectWsExpectError(wsBase, {
        Cookie: cookieHeader,
        Origin: 'http://localhost:3000',
      });
      expect(crossOriginWs).toBe(403);

      // Cookie WS with missing Origin -> 403
      const missingOriginWs = await connectWsExpectError(wsBase, {
        Cookie: cookieHeader,
      });
      expect(missingOriginWs).toBe(403);

      // Cookie WS with Sec-Fetch-Site: cross-site -> 403
      const crossSiteFetchWs = await connectWsExpectError(wsBase, {
        Cookie: cookieHeader,
        Origin: daemon.url,
        'Sec-Fetch-Site': 'cross-site',
      });
      expect(crossSiteFetchWs).toBe(403);

      // Cookie WS with matching same-origin Origin -> succeeds
      const cookieConn = await connectWsSuccess(wsBase, {
        Cookie: cookieHeader,
        Origin: daemon.url,
        'Sec-Fetch-Site': 'same-origin',
      });
      cookieConn.ws.close();
    });

    it('rejects evil/missing Host headers on HTTP with 403 and enforces Cookie CSRF on mutations while allowing Bearer without Origin', async () => {
      const daemon = await startTestDaemon();

      // Evil Host header on API & static routes -> 403
      const evilApi = await sendHttpRequestWithCustomHost({
        port: daemon.port,
        path: '/api/v1/system/health',
        headers: {
          Host: `evil.example:${daemon.port}`,
          Authorization: `Bearer ${token}`,
        },
      });
      expect(evilApi.statusCode).toBe(403);
      expect(JSON.parse(evilApi.body)).toEqual({ error: 'Forbidden host' });

      const evilStatic = await sendHttpRequestWithCustomHost({
        port: daemon.port,
        path: '/',
        headers: { Host: `evil.example:${daemon.port}` },
      });
      expect(evilStatic.statusCode).toBe(403);

      // HTTP/1.0 missing Host header -> 403
      const missingHost = await sendRawHttpRequest(
        daemon.port,
        'GET /api/v1/system/health HTTP/1.0\r\n\r\n',
      );
      expect(missingHost.statusCode).toBe(403);

      // In-memory createDaemonApp({ port: 0 }) also rejects evil Host
      const inMemApp = createDaemonApp({
        port: 0,
        storage,
        auth: new LocalTokenAuthStrategy(token),
        webDir,
      });
      const inMemEvil = await inMemApp.request('/api/v1/system/health', {
        headers: {
          Host: 'evil.example:43010',
          Authorization: `Bearer ${token}`,
        },
      });
      expect(inMemEvil.status).toBe(403);

      // Obtain cookie
      const sessionRes = await fetch(`${daemon.url}/api/v1/auth/session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const cookieHeader = extractCookiePair(sessionRes.headers.get('set-cookie'));

      // Cookie mutation with cross-origin Origin -> 403
      const csrfOrigin = await fetch(`${daemon.url}/api/v1/system/stop-all`, {
        method: 'POST',
        headers: {
          Cookie: cookieHeader,
          Origin: 'http://localhost:3000',
        },
      });
      expect(csrfOrigin.status).toBe(403);

      // Cookie mutation with Sec-Fetch-Site: cross-site -> 403
      const csrfFetchSite = await fetch(`${daemon.url}/api/v1/system/stop-all`, {
        method: 'POST',
        headers: {
          Cookie: cookieHeader,
          'Sec-Fetch-Site': 'cross-site',
        },
      });
      expect(csrfFetchSite.status).toBe(403);

      // Cookie mutation with neither Origin nor Sec-Fetch-Site -> 403
      const csrfNeither = await fetch(`${daemon.url}/api/v1/system/stop-all`, {
        method: 'POST',
        headers: {
          Cookie: cookieHeader,
        },
      });
      expect(csrfNeither.status).toBe(403);

      // Cookie mutation with matching same-origin Origin -> 200
      const csrfSameOrigin = await fetch(`${daemon.url}/api/v1/system/stop-all`, {
        method: 'POST',
        headers: {
          Cookie: cookieHeader,
          Origin: daemon.url,
        },
      });
      expect(csrfSameOrigin.status).toBe(200);

      // Cookie mutation with Sec-Fetch-Site: same-origin (no Origin) -> 200
      const csrfSameOriginHeader = await fetch(`${daemon.url}/api/v1/system/stop-all`, {
        method: 'POST',
        headers: {
          Cookie: cookieHeader,
          'Sec-Fetch-Site': 'same-origin',
        },
      });
      expect(csrfSameOriginHeader.status).toBe(200);

      // Cookie logout with cross-origin Origin -> 403
      const csrfLogout = await fetch(`${daemon.url}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          Cookie: cookieHeader,
          Origin: 'http://localhost:3000',
        },
      });
      expect(csrfLogout.status).toBe(403);

      // Bearer mutation without Origin -> 200 (bypasses cookie CSRF)
      const bearerPost = await fetch(`${daemon.url}/api/v1/system/stop-all`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(bearerPost.status).toBe(200);
    });

    it('denies cross-origin CORS by default and allows only exact configured SINGULARITY_ALLOWED_ORIGINS', async () => {
      const defaultDaemon = await startTestDaemon({ allowedOrigins: [] });

      for (const disallowed of ['http://localhost:3000', 'app://singularity']) {
        const res = await fetch(`${defaultDaemon.url}/api/v1/system/health`, {
          headers: {
            Authorization: `Bearer ${token}`,
            Origin: disallowed,
          },
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('access-control-allow-origin')).toBeNull();

        const preflight = await fetch(`${defaultDaemon.url}/api/v1/system/health`, {
          method: 'OPTIONS',
          headers: { Origin: disallowed },
        });
        expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
      }

      const customDaemon = await startTestDaemon({
        allowedOrigins: ['https://allowed.example'],
      });
      const allowedRes = await fetch(`${customDaemon.url}/api/v1/system/health`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: 'https://allowed.example',
        },
      });
      expect(allowedRes.status).toBe(200);
      expect(allowedRes.headers.get('access-control-allow-origin')).toBe(
        'https://allowed.example',
      );

      const otherRes = await fetch(`${customDaemon.url}/api/v1/system/health`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: 'http://localhost:3000',
        },
      });
      expect(otherRes.headers.get('access-control-allow-origin')).toBeNull();
    });
  });

  describe('Static UI serving, SPA fallback, traversal defense & Webhook port isolation', () => {
    it('serves index.html with security headers, immutable /assets/*, strict 404s on misses/traversal/symlinks, JSON 404 on /api & /internal, and 503 when webDir missing', async () => {
      // Symlink escaping webDir
      fs.symlinkSync(path.join(tempDir, 'daemon.token'), path.join(webDir, 'leak.txt'));
      fs.symlinkSync(
        path.join(tempDir, 'daemon.token'),
        path.join(webDir, 'assets', 'leak-asset.js'),
      );

      const daemon = await startTestDaemon({ webDir });

      // GET / -> index.html + no-cache + security headers
      const rootRes = await fetch(`${daemon.url}/`);
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get('content-type')).toContain('text/html');
      expect(rootRes.headers.get('cache-control')).toBe('no-cache');
      for (const [k, v] of Object.entries(STATIC_SECURITY_HEADERS)) {
        expect(rootRes.headers.get(k)).toBe(v);
      }
      expect(await rootRes.text()).toContain('<title>Singularity</title>');

      // HEAD / -> 200 with empty body and headers
      const headRes = await fetch(`${daemon.url}/`, { method: 'HEAD' });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('x-frame-options')).toBe('DENY');
      expect(await headRes.text()).toBe('');

      // SPA fallback on unmatched document route
      const spaRes = await fetch(`${daemon.url}/chat/123`);
      expect(spaRes.status).toBe(200);
      expect(spaRes.headers.get('cache-control')).toBe('no-cache');
      expect(spaRes.headers.get('content-security-policy')).toBe(
        STATIC_SECURITY_HEADERS['Content-Security-Policy'],
      );
      expect(await spaRes.text()).toContain('<div id="app"></div>');

      // /assets/* -> immutable caching
      const assetRes = await fetch(`${daemon.url}/assets/app-abc123.js`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get('cache-control')).toBe(
        'private, max-age=31536000, immutable',
      );
      expect(assetRes.headers.get('content-type')).toContain('text/javascript');
      expect(assetRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await assetRes.text()).toContain('singularity-web');

      // Root static file with extension -> no-cache
      const faviconRes = await fetch(`${daemon.url}/favicon.png`);
      expect(faviconRes.status).toBe(200);
      expect(faviconRes.headers.get('cache-control')).toBe('no-cache');
      expect(faviconRes.headers.get('content-type')).toBe('image/png');

      // Missing hashed asset & extensioned file -> 404 (never index.html)
      const missingAsset = await fetch(`${daemon.url}/assets/missing.js`);
      expect(missingAsset.status).toBe(404);
      expect(await missingAsset.text()).not.toContain('<!doctype html>');

      const missingExt = await fetch(`${daemon.url}/missing.css`);
      expect(missingExt.status).toBe(404);

      // Dotfiles, symlinks escaping webDir, and raw path traversal -> 404
      expect((await fetch(`${daemon.url}/.env`)).status).toBe(404);
      expect((await fetch(`${daemon.url}/leak.txt`)).status).toBe(404);
      expect((await fetch(`${daemon.url}/assets/leak-asset.js`)).status).toBe(404);

      const rawTraversal1 = await sendRawHttpRequest(
        daemon.port,
        `GET /../daemon.token HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(rawTraversal1.statusCode).toBe(404);
      expect(rawTraversal1.body).not.toContain(token);

      const rawTraversal2 = await sendRawHttpRequest(
        daemon.port,
        `GET /%2e%2e/daemon.token HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\nConnection: close\r\n\r\n`,
      );
      expect([400, 404]).toContain(rawTraversal2.statusCode);
      expect(rawTraversal2.body).not.toContain(token);

      const rawTraversalEncodedSlash = await sendRawHttpRequest(
        daemon.port,
        `GET /assets/..%2f..%2fdaemon.token HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(rawTraversalEncodedSlash.statusCode).toBe(404);
      expect(rawTraversalEncodedSlash.body).not.toContain(token);

      // Direct Hono app test ensures web-assets itself returns 404 for %2e%2e even without node-server's 400 guard
      const inMemWebApp = createDaemonApp({
        port: 0,
        storage,
        auth: new LocalTokenAuthStrategy(token),
        webDir,
      });
      expect((await inMemWebApp.request('/%2e%2e/daemon.token')).status).toBe(404);

      const rawTraversalNoExt = await sendRawHttpRequest(
        daemon.port,
        `GET /../../etc/passwd HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(rawTraversalNoExt.statusCode).toBe(404);

      const rawNullByte = await sendRawHttpRequest(
        daemon.port,
        `GET /assets/app%00.js HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(rawNullByte.statusCode).toBe(404);

      // Unmatched /api/* and /internal/* -> JSON 404
      const api404 = await fetch(`${daemon.url}/api/v1/nonexistent`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(api404.status).toBe(404);
      expect(await api404.json()).toEqual({ error: 'Not found' });

      const internal404 = await fetch(`${daemon.url}/internal/nonexistent`);
      expect(internal404.status).toBe(404);
      expect(await internal404.json()).toEqual({ error: 'Not found' });

      // Isolated WebhookReceiverServer (:43020) returns 404 for /, /assets/*, and /api/v1/auth/session
      expect(daemon.webhookUrl).toBeTruthy();
      expect((await fetch(`${daemon.webhookUrl}/health`)).status).toBe(200);
      expect((await fetch(`${daemon.webhookUrl}/`)).status).toBe(404);
      expect((await fetch(`${daemon.webhookUrl}/assets/app-abc123.js`)).status).toBe(404);
      expect(
        (
          await fetch(`${daemon.webhookUrl}/api/v1/auth/session`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token }),
          })
        ).status,
      ).toBe(404);

      // Missing webDir -> 503 plain text with build command
      const unbuiltDaemon = await startTestDaemon({ webDir: null });
      const unbuiltRes = await fetch(`${unbuiltDaemon.url}/`);
      expect(unbuiltRes.status).toBe(503);
      expect(await unbuiltRes.text()).toContain(
        'mise exec -- pnpm --filter @singularity/web build',
      );
    });

    it('resolves webDir with precedence cliWebDir > envWebDir > <daemonDir>/web > sibling workspace', () => {
      const cliDir = path.join(tempDir, 'cli-web');
      const envDir = path.join(tempDir, 'env-web');
      const fakeDaemonDir = path.join(tempDir, 'apps', 'daemon', 'dist');
      const bundledWeb = path.join(fakeDaemonDir, 'web');
      const siblingWeb = path.join(tempDir, 'apps', 'web', 'dist');

      for (const dir of [cliDir, envDir, bundledWeb, siblingWeb]) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'index.html'), '<html></html>', 'utf8');
      }

      expect(
        resolveWebAssetsDir({
          cliWebDir: cliDir,
          envWebDir: envDir,
          daemonDir: fakeDaemonDir,
        }),
      ).toBe(fs.realpathSync(cliDir));

      expect(
        resolveWebAssetsDir({
          envWebDir: envDir,
          daemonDir: fakeDaemonDir,
        }),
      ).toBe(fs.realpathSync(envDir));

      expect(resolveWebAssetsDir({ daemonDir: fakeDaemonDir })).toBe(
        fs.realpathSync(bundledWeb),
      );

      fs.rmSync(bundledWeb, { recursive: true, force: true });
      expect(resolveWebAssetsDir({ daemonDir: fakeDaemonDir })).toBe(
        fs.realpathSync(siblingWeb),
      );

      expect(
        resolveWebAssetsDir({ cliWebDir: path.join(tempDir, 'does-not-exist') }),
      ).toBeNull();
    });
  });

  describe('Workspace settings WS broadcast', () => {
    it('broadcasts workspace.settings_updated over WsHub when PATCH /api/v1/system/settings succeeds', async () => {
      const daemon = await startTestDaemon();
      const headers = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      };

      const initRes = await fetch(`${daemon.url}/api/v1/system/initialize`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'Settings WS Test',
          rootPath: path.join(tempDir, 'workspace'),
        }),
      });
      expect(initRes.status).toBe(200);

      const { ws, events } = await connectWsSuccess(
        `${daemon.url.replace(/^http/, 'ws')}/api/v1/ws`,
        { Authorization: `Bearer ${token}` },
      );

      const patchRes = await fetch(`${daemon.url}/api/v1/system/settings`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          settings: { keepDaemonOnQuit: false },
        }),
      });
      expect(patchRes.status).toBe(200);

      await vi.waitFor(() => {
        const evt = events.find((e) => e.type === 'workspace.settings_updated');
        expect(evt).toBeDefined();
        expect(
          (evt!.payload as { workspace: { settings: { keepDaemonOnQuit: boolean } } })
            .workspace.settings.keepDaemonOnQuit,
        ).toBe(false);
      });

      ws.close();
    });
  });

  describe('Daemon CLI parsing, non-loopback guardrail & bootstrap gating', () => {
    it('parses CLI flags, applies env fallbacks, validates ports, gates bootstrap codes, and dispatches browser opener', () => {
      expect(
        parseDaemonCliArgs(
          ['--port', '44000', '--host', 'localhost', '--web-dir', '/tmp/web', '--open'],
          {},
        ),
      ).toEqual({
        host: 'localhost',
        port: 44000,
        webDir: '/tmp/web',
        open: true,
        allowNonLoopback: false,
      });

      expect(parseDaemonCliArgs(['--open', '--no-open'], {})).toMatchObject({ open: false });
      expect(
        parseDaemonCliArgs([], {
          SINGULARITY_PORT: '45000',
          SINGULARITY_HOST: '::1',
          SINGULARITY_WEB_DIR: '/srv/web',
          SINGULARITY_ALLOW_NON_LOOPBACK: '1',
        }),
      ).toEqual({
        host: '::1',
        port: 45000,
        webDir: '/srv/web',
        open: false,
        allowNonLoopback: true,
      });

      expect(() => parseDaemonCliArgs(['--port', '80'], {})).toThrow(/Invalid port/);
      expect(() => parseDaemonCliArgs(['--port', 'abc'], {})).toThrow(/Invalid port/);

      expect(validateBindHost('127.0.0.1', false)).toEqual({ ok: true });
      expect(validateBindHost('::1', false)).toEqual({ ok: true });
      const refused = validateBindHost('0.0.0.0', false);
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.error).toContain('--allow-non-loopback');
      }

      const optedIn = validateBindHost('0.0.0.0', true);
      expect(optedIn.ok).toBe(true);
      if (optedIn.ok) {
        expect(optedIn.warning).toContain('cleartext HTTP');
      }

      expect(shouldMintBootstrapCode({ open: false, isTTY: false })).toBe(false);
      expect(shouldMintBootstrapCode({ open: false, isTTY: true })).toBe(true);
      expect(shouldMintBootstrapCode({ open: true, isTTY: false })).toBe(true);

      expect(formatDisplayHost('0.0.0.0')).toBe('127.0.0.1');
      expect(formatDisplayHost('::')).toBe('[::1]');
      expect(formatDisplayHost('::1')).toBe('[::1]');

      const spawnCalls: Array<{ cmd: string; args: string[] }> = [];
      const fakeSpawn = ((cmd: string, args: string[]) => {
        spawnCalls.push({ cmd, args });
        return { on: () => {}, unref: () => {} };
      }) as unknown as Parameters<typeof openBrowserUrl>[1] extends { spawnImpl?: infer S }
        ? S
        : never;

      openBrowserUrl('http://127.0.0.1:43010/#code=abc', {
        platform: 'darwin',
        spawnImpl: fakeSpawn,
      });
      openBrowserUrl('http://127.0.0.1:43010/#code=abc', {
        platform: 'linux',
        spawnImpl: fakeSpawn,
      });
      openBrowserUrl('http://127.0.0.1:43010/#code=abc', {
        platform: 'win32',
        spawnImpl: fakeSpawn,
      });
      expect(spawnCalls).toEqual([
        { cmd: 'open', args: ['http://127.0.0.1:43010/#code=abc'] },
        { cmd: 'xdg-open', args: ['http://127.0.0.1:43010/#code=abc'] },
        { cmd: 'cmd', args: ['/c', 'start', '', 'http://127.0.0.1:43010/#code=abc'] },
      ]);
    });

    it('exits non-zero when CLI is launched with --host 0.0.0.0 without --allow-non-loopback', async () => {
      const daemonDir = path.dirname(fileURLToPath(import.meta.url));
      const entryTs = path.join(daemonDir, 'index.ts');
      const homeDir = path.join(tempDir, 'cli-home');

      let exitCode: number | null = 0;
      let stderr = '';
      try {
        await execFileAsync(process.execPath, ['--import', 'tsx', entryTs, '--host', '0.0.0.0'], {
          env: {
            ...process.env,
            SINGULARITY_HOME: homeDir,
            SINGULARITY_ALLOW_NON_LOOPBACK: '',
          },
          timeout: 10_000,
        });
      } catch (err) {
        const e = err as { code?: number; stderr?: string };
        exitCode = typeof e.code === 'number' ? e.code : 1;
        stderr = e.stderr ?? '';
      }

      expect(exitCode).toBe(1);
      expect(stderr).toContain('--allow-non-loopback');
    });
  });

  describe('Review regression guards (cross-origin auth POSTs & idempotent logout)', () => {
    it('blocks cross-origin POSTs to /auth/session and /auth/exchange with 403 before consuming rate limit or bootstrap codes', async () => {
      const bootstrapCodes = new BootstrapCodeStore();
      const daemon = await startTestDaemon({ bootstrapCodes });
      const code = bootstrapCodes.mint();

      // 12 cross-site POSTs should all be rejected with 403 without triggering 429 rate limit
      for (let i = 0; i < 12; i += 1) {
        const res = await fetch(`${daemon.url}/api/v1/auth/session`, {
          method: 'POST',
          headers: {
            'Content-Type': 'text/plain',
            Origin: 'https://evil.example',
            'Sec-Fetch-Site': 'cross-site',
          },
          body: JSON.stringify({ token: 'bad' }),
        });
        expect(res.status).toBe(403);
      }

      // Cross-site exchange must be blocked with 403 without consuming the bootstrap code
      const crossExchange = await fetch(`${daemon.url}/api/v1/auth/exchange`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://localhost:3000',
          'Sec-Fetch-Site': 'cross-site',
        },
        body: JSON.stringify({ code }),
      });
      expect(crossExchange.status).toBe(403);

      // Legitimate same-origin exchange STILL succeeds and rate limit was NOT poisoned
      const legitExchange = await fetch(`${daemon.url}/api/v1/auth/exchange`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: daemon.url,
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ code }),
      });
      expect(legitExchange.status).toBe(200);
    });

    it('makes POST /api/v1/auth/logout idempotent for repeated, unauthenticated, and stale-cookie calls while still blocking cross-origin logout', async () => {
      const daemon = await startTestDaemon();

      // Login -> get cookie
      const login = await fetch(`${daemon.url}/api/v1/auth/session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const cookie = extractCookiePair(login.headers.get('set-cookie'));

      // Cross-origin logout blocked (403)
      const crossLogout = await fetch(`${daemon.url}/api/v1/auth/logout`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: 'https://evil.example' },
      });
      expect(crossLogout.status).toBe(403);

      // First same-origin logout succeeds (200 + Max-Age=0)
      const logout1 = await fetch(`${daemon.url}/api/v1/auth/logout`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: daemon.url },
      });
      expect(logout1.status).toBe(200);
      expect(logout1.headers.get('set-cookie')).toContain('Max-Age=0');

      // Second identical logout with revoked cookie is still 200 idempotent and clears cookie
      const logout2 = await fetch(`${daemon.url}/api/v1/auth/logout`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: daemon.url },
      });
      expect(logout2.status).toBe(200);
      expect(logout2.headers.get('set-cookie')).toContain('Max-Age=0');

      // Logout with no cookie (already logged out) is still 200 idempotent with same-origin header
      const logoutEmpty = await fetch(`${daemon.url}/api/v1/auth/logout`, {
        method: 'POST',
        headers: { Origin: daemon.url },
      });
      expect(logoutEmpty.status).toBe(200);
      expect(logoutEmpty.headers.get('set-cookie')).toContain('Max-Age=0');
    });
  });
});
