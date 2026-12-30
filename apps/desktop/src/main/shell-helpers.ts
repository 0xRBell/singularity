import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ElectronCookieDetails {
  url: string;
  name: string;
  value: string;
  httpOnly: boolean;
  sameSite: 'strict';
  path: string;
  secure?: boolean;
  expirationDate?: number;
}

export interface SeedWindowSessionCookieParams {
  daemonUrl: string;
  targetOrigin: string;
  token: string;
  fetchImpl?: typeof fetch;
  setCookie: (details: ElectronCookieDetails) => Promise<void>;
}

export interface SeedWindowSessionCookieResult {
  ok: boolean;
  expiresAt?: string;
  error?: string;
}

export interface ResolveWorkspaceRootParams {
  daemonUrl: string;
  token: string | null;
  fetchImpl?: typeof fetch;
}

const SESSION_COOKIE_NAME = 'singularity_session';

export function extractSessionCookieValue(
  setCookieHeader: string | string[] | null | undefined,
): string | null {
  if (!setCookieHeader) return null;
  const entries = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  const prefix = `${SESSION_COOKIE_NAME}=`;

  for (const raw of entries) {
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const trimmed = raw.trim();
    if (trimmed.startsWith(prefix)) {
      const semiIdx = trimmed.indexOf(';');
      const value = (
        semiIdx >= 0 ? trimmed.slice(prefix.length, semiIdx) : trimmed.slice(prefix.length)
      ).trim();
      if (value.length > 0) return value;
    }

    const match = trimmed.match(/(?:^|,\s*)singularity_session=([^;\s,]+)/);
    if (match?.[1]) {
      return match[1];
    }
  }

  return null;
}

export async function seedWindowSessionCookie(
  params: SeedWindowSessionCookieParams,
): Promise<SeedWindowSessionCookieResult> {
  const fetchImpl = params.fetchImpl ?? ((input, init) => fetch(input, init));
  const baseUrl = params.daemonUrl.replace(/\/+$/, '');

  try {
    const res = await fetchImpl(`${baseUrl}/api/v1/auth/session`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.token}`,
      },
    });

    if (!res.ok) {
      return {
        ok: false,
        error: `Daemon session authentication failed (HTTP ${res.status}).`,
      };
    }

    const headersWithGetSetCookie = res.headers as Headers & {
      getSetCookie?: () => string[];
    };
    const rawSetCookies =
      typeof headersWithGetSetCookie.getSetCookie === 'function'
        ? headersWithGetSetCookie.getSetCookie()
        : res.headers.get('set-cookie');

    const cookieValue = extractSessionCookieValue(
      Array.isArray(rawSetCookies) && rawSetCookies.length > 0
        ? rawSetCookies
        : res.headers.get('set-cookie'),
    );

    if (!cookieValue) {
      return {
        ok: false,
        error: 'Daemon response did not include a singularity_session cookie.',
      };
    }

    let expiresAt: string | undefined;
    let expirationDate: number | undefined;
    try {
      const body = (await res.json()) as { expiresAt?: unknown };
      if (typeof body?.expiresAt === 'string') {
        expiresAt = body.expiresAt;
        const parsedMs = Date.parse(body.expiresAt);
        if (Number.isFinite(parsedMs) && parsedMs > 0) {
          expirationDate = Math.floor(parsedMs / 1000);
        }
      }
    } catch {
      // Optional expiresAt metadata; cookie itself is still valid
    }

    let isHttpsOrigin = false;
    try {
      isHttpsOrigin = new URL(params.targetOrigin).protocol === 'https:';
    } catch {
      isHttpsOrigin = false;
    }

    await params.setCookie({
      url: params.targetOrigin,
      name: SESSION_COOKIE_NAME,
      value: cookieValue,
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
      ...(isHttpsOrigin ? { secure: true } : {}),
      ...(expirationDate !== undefined ? { expirationDate } : {}),
    });

    return { ok: true, ...(expiresAt ? { expiresAt } : {}) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to seed daemon session cookie.',
    };
  }
}

export function resolveTargetWorkbenchUrl(
  daemonPort: number,
  devRendererUrl?: string | null,
): string {
  const candidate = devRendererUrl?.trim();
  if (candidate) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return candidate;
      }
    } catch {
      // Fall back to daemon-served URL
    }
  }
  return `http://127.0.0.1:${daemonPort}`;
}

function canonicalizePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isAllowedWindowNavigation(
  targetUrl: string,
  allowedOrigin: string,
  offlineHtmlPath: string,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    try {
      const normalizedAllowed = new URL(allowedOrigin).origin;
      return parsed.origin === normalizedAllowed;
    } catch {
      return parsed.origin === allowedOrigin;
    }
  }

  if (parsed.protocol === 'file:') {
    try {
      const targetFilePath = fileURLToPath(parsed);
      return canonicalizePath(targetFilePath) === canonicalizePath(offlineHtmlPath);
    } catch {
      return false;
    }
  }

  return false;
}

export async function resolveAuthoritativeWorkspaceRoot(
  params: ResolveWorkspaceRootParams,
): Promise<string | null> {
  if (!params.token) return null;
  const fetchImpl = params.fetchImpl ?? ((input, init) => fetch(input, init));
  const baseUrl = params.daemonUrl.replace(/\/+$/, '');

  try {
    const res = await fetchImpl(`${baseUrl}/api/v1/system/workspace`, {
      headers: { Authorization: `Bearer ${params.token}` },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { rootPath?: unknown };
    return typeof data?.rootPath === 'string' && data.rootPath.trim().length > 0
      ? data.rootPath
      : null;
  } catch {
    return null;
  }
}
