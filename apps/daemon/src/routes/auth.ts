import type http from 'node:http';
import type { TLSSocket } from 'node:tls';
import { Hono, type Context } from 'hono';
import {
  CreateAuthSessionInputSchema,
  ExchangeBootstrapCodeInputSchema,
  type AuthSessionResult,
  type AuthStatusResponse,
} from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import {
  BOOTSTRAP_CODE_TTL_MS,
  extractBearerToken,
  type AuthRateLimiter,
  type AuthStrategy,
  type BootstrapCodeStore,
  type SessionCookieManager,
} from '../auth.js';
import { isHttpsRequest, validateOptionalSameOrigin } from '../security.js';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';

export interface AuthRoutesOptions {
  auth: AuthStrategy;
  storage: StorageProvider;
  sessionCookies: SessionCookieManager;
  bootstrapCodes: BootstrapCodeStore;
  rateLimiter: AuthRateLimiter;
  allowedCorsOrigins?: ReadonlySet<string>;
}

function getIncoming(c: Context<DaemonAppEnv>): http.IncomingMessage | undefined {
  return (c.env as { incoming?: http.IncomingMessage } | undefined)?.incoming;
}

function getClientIp(c: Context<DaemonAppEnv>): string {
  const remoteAddress = getIncoming(c)?.socket?.remoteAddress;
  return remoteAddress && remoteAddress.length > 0 ? remoteAddress : '127.0.0.1';
}

function isEncryptedConnection(c: Context<DaemonAppEnv>): boolean {
  const socket = getIncoming(c)?.socket as TLSSocket | undefined;
  return Boolean(socket?.encrypted);
}

export function createAuthRoutes(options: AuthRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  router.post('/session', async (c) => {
    const validatedHost = c.get('validatedHost') ?? '';
    if (
      !validateOptionalSameOrigin({
        originHeader: c.req.header('origin'),
        secFetchSiteHeader: c.req.header('sec-fetch-site'),
        validatedHost,
        allowedCorsOrigins: options.allowedCorsOrigins,
      })
    ) {
      return c.json({ error: 'Cross-origin request blocked' }, 403);
    }

    const ip = getClientIp(c);
    const limit = options.rateLimiter.check(ip);
    if (!limit.allowed) {
      c.header('Retry-After', String(limit.retryAfterSec));
      return c.json({ error: 'Too many authentication attempts' }, 429);
    }

    const bearerToken = extractBearerToken(c.req.header('authorization'));
    const rawBody = await c.req.text();
    let candidateToken: string | null;

    if (rawBody.trim().length === 0) {
      if (bearerToken) {
        candidateToken = bearerToken;
      } else {
        return c.json({ error: 'Validation failed' }, 400);
      }
    } else {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        return c.json({ error: 'Invalid JSON request body' }, 400);
      }

      const isEmptyObject =
        Boolean(parsedJson) &&
        typeof parsedJson === 'object' &&
        !Array.isArray(parsedJson) &&
        Object.keys(parsedJson as Record<string, unknown>).length === 0;

      if (bearerToken && isEmptyObject) {
        candidateToken = bearerToken;
      } else {
        const parsed = CreateAuthSessionInputSchema.safeParse(parsedJson);
        if (!parsed.success) {
          return c.json(
            {
              error: 'Validation failed',
              issues: parsed.error.issues,
            },
            400,
          );
        }
        candidateToken = parsed.data.token;
      }
    }

    const ctx = await options.auth.authenticate(candidateToken);
    if (!ctx) {
      options.rateLimiter.recordFailure(ip);
      return c.json({ error: 'Invalid authentication token' }, 401);
    }

    options.rateLimiter.reset(ip);
    const issued = options.sessionCookies.issue();
    const secure = isHttpsRequest(c.req.raw.headers, isEncryptedConnection(c));
    c.header(
      'Set-Cookie',
      options.sessionCookies.formatSetCookieHeader(issued.cookieValue, { secure }),
    );

    const response: AuthSessionResult = {
      ok: true,
      expiresAt: issued.expiresAt,
    };
    return c.json(response, 200);
  });

  router.post('/exchange', async (c) => {
    const validatedHost = c.get('validatedHost') ?? '';
    if (
      !validateOptionalSameOrigin({
        originHeader: c.req.header('origin'),
        secFetchSiteHeader: c.req.header('sec-fetch-site'),
        validatedHost,
        allowedCorsOrigins: options.allowedCorsOrigins,
      })
    ) {
      return c.json({ error: 'Cross-origin request blocked' }, 403);
    }

    const ip = getClientIp(c);
    const limit = options.rateLimiter.check(ip);
    if (!limit.allowed) {
      c.header('Retry-After', String(limit.retryAfterSec));
      return c.json({ error: 'Too many authentication attempts' }, 429);
    }

    const body = await parseJsonBody(c, ExchangeBootstrapCodeInputSchema);
    if (!body.ok) return body.response;

    const consumed = options.bootstrapCodes.consume(body.data.code);
    if (!consumed) {
      options.rateLimiter.recordFailure(ip);
      return c.json({ error: 'Sign-in link expired or already used' }, 401);
    }

    const ctx = options.auth.resolveSessionContext
      ? await options.auth.resolveSessionContext()
      : null;
    if (!ctx) {
      options.rateLimiter.recordFailure(ip);
      return c.json({ error: 'Unauthorized' }, 401);
    }

    // Ensure workspace storage is accessible (initialized or first-run default)
    await options.storage.repos.workspaces.getDefault();

    options.rateLimiter.reset(ip);
    const issued = options.sessionCookies.issue();
    const secure = isHttpsRequest(c.req.raw.headers, isEncryptedConnection(c));
    c.header(
      'Set-Cookie',
      options.sessionCookies.formatSetCookieHeader(issued.cookieValue, { secure }),
    );

    const response: AuthSessionResult = {
      ok: true,
      expiresAt: issued.expiresAt,
    };
    return c.json(response, 200);
  });

  router.post('/logout', (c) => {
    const claims = c.get('sessionCookieClaims');
    if (claims) {
      options.sessionCookies.revoke(claims.jti, claims.exp);
    } else {
      const rawCookie = options.sessionCookies.parseSessionCookie(c.req.header('cookie'));
      const verified = rawCookie ? options.sessionCookies.verify(rawCookie) : null;
      if (verified) {
        options.sessionCookies.revoke(verified.jti, verified.exp);
      }
    }

    const secure = isHttpsRequest(c.req.raw.headers, isEncryptedConnection(c));
    c.header('Set-Cookie', options.sessionCookies.formatClearCookieHeader({ secure }));
    return c.json({ ok: true }, 200);
  });

  router.post('/bootstrap-code', (c) => {
    const ctx = c.get('requestContext');
    if (ctx.authMode !== 'bearer' || (ctx.actor.kind as string) !== 'human') {
      return c.json(
        {
          error: 'Bootstrap codes may only be minted via bearer authentication by a human actor',
        },
        403,
      );
    }
    const code = options.bootstrapCodes.mint();
    return c.json({ code, expiresInMs: BOOTSTRAP_CODE_TTL_MS }, 200);
  });

  router.get('/status', (c) => {
    const ctx = c.get('requestContext');
    const response: AuthStatusResponse = {
      authenticated: true,
      mode: ctx.authMode ?? 'bearer',
      actor: ctx.actor,
      workspaceId: ctx.workspaceId,
    };
    return c.json(response, 200);
  });

  return router;
}
