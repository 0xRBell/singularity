import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  extractSessionCookieValue,
  isAllowedWindowNavigation,
  resolveAuthoritativeWorkspaceRoot,
  resolveTargetWorkbenchUrl,
  seedWindowSessionCookie,
  type ElectronCookieDetails,
} from './shell-helpers';

describe('shell-helpers', () => {
  describe('extractSessionCookieValue', () => {
    it('extracts singularity_session from a Set-Cookie header string or array', () => {
      expect(
        extractSessionCookieValue(
          'singularity_session=payload123.sig456; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000',
        ),
      ).toBe('payload123.sig456');

      expect(
        extractSessionCookieValue([
          'other=abc; Path=/',
          'singularity_session=abc_DEF-123.987654; HttpOnly; SameSite=Strict; Path=/',
        ]),
      ).toBe('abc_DEF-123.987654');

      expect(extractSessionCookieValue('other=1; Path=/')).toBeNull();
      expect(extractSessionCookieValue(null)).toBeNull();
    });
  });

  describe('seedWindowSessionCookie', () => {
    it('exchanges Bearer token via POST /api/v1/auth/session and sets an HttpOnly SameSite=Strict cookie on targetOrigin', async () => {
      const expiresAt = '2027-01-28T00:00:00.000Z';
      const headers = new Headers({
        'Content-Type': 'application/json',
        'Set-Cookie':
          'singularity_session=eyJ2IjoxfQ.deadbeef; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000',
      });
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(JSON.stringify({ ok: true, expiresAt }), { status: 200, headers }),
        );
      const setCookie = vi
        .fn<(details: ElectronCookieDetails) => Promise<void>>()
        .mockResolvedValue();

      const result = await seedWindowSessionCookie({
        daemonUrl: 'http://127.0.0.1:43010',
        targetOrigin: 'http://127.0.0.1:5173',
        token: 'tok_secret_local',
        fetchImpl: fetchMock,
        setCookie,
      });

      expect(result).toEqual({ ok: true, expiresAt });
      expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:43010/api/v1/auth/session', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_secret_local' },
      });
      expect(setCookie).toHaveBeenCalledWith({
        url: 'http://127.0.0.1:5173',
        name: 'singularity_session',
        value: 'eyJ2IjoxfQ.deadbeef',
        httpOnly: true,
        sameSite: 'strict',
        path: '/',
        expirationDate: Math.floor(Date.parse(expiresAt) / 1000),
      });
    });

    it('returns error without setting cookie when daemon rejects auth or omits Set-Cookie', async () => {
      const setCookie = vi.fn<(details: ElectronCookieDetails) => Promise<void>>();
      const unauthorizedFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(JSON.stringify({ error: 'Invalid' }), { status: 401 }));

      const res401 = await seedWindowSessionCookie({
        daemonUrl: 'http://127.0.0.1:43010',
        targetOrigin: 'http://127.0.0.1:43010',
        token: 'bad_token',
        fetchImpl: unauthorizedFetch,
        setCookie,
      });
      expect(res401.ok).toBe(false);
      expect(res401.error).toContain('401');
      expect(setCookie).not.toHaveBeenCalled();

      const missingCookieFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

      const resMissing = await seedWindowSessionCookie({
        daemonUrl: 'http://127.0.0.1:43010',
        targetOrigin: 'http://127.0.0.1:43010',
        token: 'tok_good',
        fetchImpl: missingCookieFetch,
        setCookie,
      });
      expect(resMissing.ok).toBe(false);
      expect(resMissing.error).toContain('singularity_session');
      expect(setCookie).not.toHaveBeenCalled();
    });

    it('sets secure: true when targetOrigin uses https', async () => {
      const headers = new Headers({
        'Content-Type': 'application/json',
        'Set-Cookie': 'singularity_session=abc.def; HttpOnly; SameSite=Strict; Path=/',
      });
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200, headers }));
      const setCookie = vi
        .fn<(details: ElectronCookieDetails) => Promise<void>>()
        .mockResolvedValue();

      const res = await seedWindowSessionCookie({
        daemonUrl: 'http://127.0.0.1:43010',
        targetOrigin: 'https://singularity.tailnet.ts.net',
        token: 'tok_secret',
        fetchImpl: fetchMock,
        setCookie,
      });

      expect(res.ok).toBe(true);
      expect(setCookie).toHaveBeenCalledWith(
        expect.objectContaining({
          url: 'https://singularity.tailnet.ts.net',
          secure: true,
        }),
      );
    });
  });

  describe('resolveTargetWorkbenchUrl', () => {
    it('returns valid http/https devRendererUrl or falls back to daemon loopback URL', () => {
      expect(resolveTargetWorkbenchUrl(43010, 'http://127.0.0.1:5173')).toBe(
        'http://127.0.0.1:5173',
      );
      expect(resolveTargetWorkbenchUrl(43010)).toBe('http://127.0.0.1:43010');
      expect(resolveTargetWorkbenchUrl(44000, '')).toBe('http://127.0.0.1:44000');
      expect(resolveTargetWorkbenchUrl(43010, 'file:///etc/passwd')).toBe('http://127.0.0.1:43010');
      expect(resolveTargetWorkbenchUrl(43010, 'not-a-url')).toBe('http://127.0.0.1:43010');
    });
  });

  describe('isAllowedWindowNavigation', () => {
    const offlinePath = path.resolve('/app/out/main/offline.html');
    const offlineUrl = pathToFileURL(offlinePath).toString();

    it('permits only the active target origin and the exact offline.html file URL', () => {
      expect(
        isAllowedWindowNavigation('http://127.0.0.1:43010/', 'http://127.0.0.1:43010', offlinePath),
      ).toBe(true);
      expect(
        isAllowedWindowNavigation(
          'http://127.0.0.1:43010/settings',
          'http://127.0.0.1:43010',
          offlinePath,
        ),
      ).toBe(true);
      expect(
        isAllowedWindowNavigation(
          `${offlineUrl}?error=Daemon+offline`,
          'http://127.0.0.1:43010',
          offlinePath,
        ),
      ).toBe(true);

      // Disallowed origins & arbitrary file:// URLs
      expect(
        isAllowedWindowNavigation('http://localhost:3000/', 'http://127.0.0.1:43010', offlinePath),
      ).toBe(false);
      expect(
        isAllowedWindowNavigation('https://example.com', 'http://127.0.0.1:43010', offlinePath),
      ).toBe(false);
      expect(
        isAllowedWindowNavigation('file:///etc/passwd', 'http://127.0.0.1:43010', offlinePath),
      ).toBe(false);
      expect(
        isAllowedWindowNavigation(
          pathToFileURL(path.resolve('/app/out/main/other.html')).toString(),
          'http://127.0.0.1:43010',
          offlinePath,
        ),
      ).toBe(false);
      expect(
        isAllowedWindowNavigation('javascript:alert(1)', 'http://127.0.0.1:43010', offlinePath),
      ).toBe(false);
    });
  });

  describe('resolveAuthoritativeWorkspaceRoot', () => {
    it('queries GET /api/v1/system/workspace with Bearer auth and reads top-level rootPath', async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            id: 'ws_default',
            name: 'Singularity',
            rootPath: '/Users/ryan/Singularity',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const root = await resolveAuthoritativeWorkspaceRoot({
        daemonUrl: 'http://127.0.0.1:43010',
        token: 'tok_ws_123',
        fetchImpl: fetchMock,
      });

      expect(root).toBe('/Users/ryan/Singularity');
      expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:43010/api/v1/system/workspace', {
        headers: { Authorization: 'Bearer tok_ws_123' },
      });
    });

    it('returns null when token is absent or workspace is uninitialized (404)', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(JSON.stringify({ error: 'Not found' }), { status: 404 }));

      expect(
        await resolveAuthoritativeWorkspaceRoot({
          daemonUrl: 'http://127.0.0.1:43010',
          token: null,
          fetchImpl: fetchMock,
        }),
      ).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();

      expect(
        await resolveAuthoritativeWorkspaceRoot({
          daemonUrl: 'http://127.0.0.1:43010',
          token: 'tok_ws_123',
          fetchImpl: fetchMock,
        }),
      ).toBeNull();
    });
  });
});
