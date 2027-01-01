import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  buildAttachmentTempPath,
  extractSessionCookieValue,
  filenameFromContentDisposition,
  isAllowedWindowNavigation,
  isLoopbackHttpUrl,
  isSafeAttachmentOpenPath,
  isTrustedSessionCookieOrigin,
  resolveAttachmentOpenFilename,
  resolveAuthoritativeWorkspaceRoot,
  resolveTargetWorkbenchUrl,
  sanitizeAttachmentOpenFilename,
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
        targetOrigin: 'https://127.0.0.1:43010',
        token: 'tok_secret',
        fetchImpl: fetchMock,
        setCookie,
      });

      expect(res.ok).toBe(true);
      expect(setCookie).toHaveBeenCalledWith(
        expect.objectContaining({
          url: 'https://127.0.0.1:43010',
          secure: true,
        }),
      );
    });

    it('refuses to seed a session cookie onto an untrusted origin', async () => {
      const fetchMock = vi.fn<typeof fetch>();
      const setCookie = vi.fn<(details: ElectronCookieDetails) => Promise<void>>();

      const result = await seedWindowSessionCookie({
        daemonUrl: 'http://127.0.0.1:43010',
        targetOrigin: 'https://evil.example',
        token: 'tok_secret_local',
        fetchImpl: fetchMock,
        setCookie,
      });

      expect(result.ok).toBe(false);
      expect(result.error).toContain('untrusted origin');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(setCookie).not.toHaveBeenCalled();
    });
  });

  describe('resolveTargetWorkbenchUrl', () => {
    it('returns loopback http/https devRendererUrl or falls back to daemon loopback URL', () => {
      expect(resolveTargetWorkbenchUrl(43010, 'http://127.0.0.1:5173')).toBe(
        'http://127.0.0.1:5173',
      );
      expect(resolveTargetWorkbenchUrl(43010, 'http://localhost:5173')).toBe(
        'http://localhost:5173',
      );
      expect(resolveTargetWorkbenchUrl(43010)).toBe('http://127.0.0.1:43010');
      expect(resolveTargetWorkbenchUrl(44000, '')).toBe('http://127.0.0.1:44000');
      expect(resolveTargetWorkbenchUrl(43010, 'file:///etc/passwd')).toBe('http://127.0.0.1:43010');
      expect(resolveTargetWorkbenchUrl(43010, 'not-a-url')).toBe('http://127.0.0.1:43010');
      expect(resolveTargetWorkbenchUrl(43010, 'http://localhost:5173')).toBe(
        'http://localhost:5173',
      );
      expect(resolveTargetWorkbenchUrl(43010, 'https://evil.example/ui')).toBe(
        'http://127.0.0.1:43010',
      );
      expect(resolveTargetWorkbenchUrl(43010, 'http://192.168.1.10:5173')).toBe(
        'http://127.0.0.1:43010',
      );
    });

    it('ignores non-loopback ELECTRON_RENDERER_URL values', () => {
      expect(resolveTargetWorkbenchUrl(43010, 'https://evil.example')).toBe(
        'http://127.0.0.1:43010',
      );
      expect(resolveTargetWorkbenchUrl(43010, 'http://192.168.1.20:5173')).toBe(
        'http://127.0.0.1:43010',
      );
      expect(resolveTargetWorkbenchUrl(43010, 'https://singularity.tailnet.ts.net')).toBe(
        'http://127.0.0.1:43010',
      );
    });

    it('keeps packaged Electron on the daemon loopback URL even when a renderer URL is set', () => {
      expect(resolveTargetWorkbenchUrl(43010, 'http://127.0.0.1:5173', { packaged: true })).toBe(
        'http://127.0.0.1:43010',
      );
      expect(resolveTargetWorkbenchUrl(43010, 'https://evil.example', { packaged: true })).toBe(
        'http://127.0.0.1:43010',
      );
    });
  });

  describe('loopback and cookie origin allowlisting', () => {
    it('accepts only loopback http(s) URLs and origins', () => {
      expect(isLoopbackHttpUrl('http://127.0.0.1:43010')).toBe(true);
      expect(isLoopbackHttpUrl('http://localhost:5173')).toBe(true);
      expect(isLoopbackHttpUrl('http://[::1]:43010')).toBe(true);
      expect(isLoopbackHttpUrl('https://evil.example')).toBe(false);
      expect(isLoopbackHttpUrl('file:///tmp/offline.html')).toBe(false);
      expect(isTrustedSessionCookieOrigin('http://127.0.0.1:5173')).toBe(true);
      expect(isTrustedSessionCookieOrigin('https://evil.example')).toBe(false);
    });
  });

  describe('attachment open filename sanitization', () => {
    it('keeps safe document names and rewrites OS-handler payloads', () => {
      expect(sanitizeAttachmentOpenFilename('report.pdf')).toBe('report.pdf');
      expect(sanitizeAttachmentOpenFilename('notes.md')).toBe('notes.md');
      expect(sanitizeAttachmentOpenFilename('evil.command')).toBe('evil.command.txt');
      expect(sanitizeAttachmentOpenFilename('page.html')).toBe('page.html.txt');
      expect(sanitizeAttachmentOpenFilename('payload.HTML')).toBe('payload.HTML.txt');
      expect(sanitizeAttachmentOpenFilename('../../etc/passwd')).toBe('passwd.txt');
      expect(sanitizeAttachmentOpenFilename('..\\windows\\evil.command')).toBe('evil.command.txt');
      expect(sanitizeAttachmentOpenFilename('')).toBe('attachment.txt');
    });

    it('prefers the daemon Content-Disposition filename over the renderer filename', () => {
      expect(filenameFromContentDisposition('inline; filename="notes.md"')).toBe('notes.md');
      expect(resolveAttachmentOpenFilename('evil.command', 'inline; filename="report.pdf"')).toBe(
        'report.pdf',
      );
      expect(resolveAttachmentOpenFilename('page.html', null)).toBe('page.html.txt');
    });

    it('builds a temp path whose extension cannot launch OS-handler payloads', () => {
      const safeName = sanitizeAttachmentOpenFilename('launch.command');
      const tempPath = buildAttachmentTempPath('att_123', safeName, '/tmp');
      expect(tempPath).toBe('/tmp/singularity-attachment-att_123-launch.command.txt');
      expect(isSafeAttachmentOpenPath(tempPath)).toBe(true);
      expect(isSafeAttachmentOpenPath('/tmp/singularity-attachment-att_123-launch.command')).toBe(
        false,
      );
      expect(isSafeAttachmentOpenPath('/tmp/singularity-attachment-att_123-page.html')).toBe(false);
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
