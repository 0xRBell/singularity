import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from 'hono';
import type { DaemonAppEnv } from './routes/helpers.js';
import { STATIC_SECURITY_HEADERS } from './security.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
};

const UNAVAILABLE_MESSAGE = [
  'Singularity web UI assets are not available.',
  'Build them with: mise exec -- pnpm --filter @singularity/web build',
  'Or pass --web-dir <path> (or set SINGULARITY_WEB_DIR).',
].join('\n');

function isValidWebDir(dirPath: string): string | null {
  try {
    const resolved = path.resolve(dirPath);
    const canonicalRoot = fs.realpathSync(resolved);
    const indexPath = path.resolve(canonicalRoot, 'index.html');
    const canonicalIndex = fs.realpathSync(indexPath);
    if (!canonicalIndex.startsWith(canonicalRoot + path.sep)) return null;
    if (!fs.statSync(canonicalIndex).isFile()) return null;
    return canonicalRoot;
  } catch {
    return null;
  }
}

export interface ResolveWebAssetsDirOptions {
  cliWebDir?: string | null;
  envWebDir?: string | null;
  daemonDir?: string;
}

export function resolveWebAssetsDir(options: ResolveWebAssetsDirOptions = {}): string | null {
  const cliWebDir = options.cliWebDir?.trim();
  if (cliWebDir) {
    return isValidWebDir(cliWebDir);
  }

  const envWebDir = options.envWebDir?.trim();
  if (envWebDir) {
    return isValidWebDir(envWebDir);
  }

  const daemonDir = options.daemonDir
    ? path.resolve(options.daemonDir)
    : path.dirname(fileURLToPath(import.meta.url));

  const candidates = [
    path.resolve(daemonDir, 'web'),
    path.resolve(daemonDir, '../../web/dist'),
    path.resolve(daemonDir, '../web/dist'),
    path.resolve(daemonDir, '../../../apps/web/dist'),
  ];

  for (const candidate of candidates) {
    const valid = isValidWebDir(candidate);
    if (valid) return valid;
  }

  return null;
}

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

function extractRawPath(c: Context<DaemonAppEnv>): string {
  const incoming = (c.env as { incoming?: http.IncomingMessage } | undefined)?.incoming;
  const rawUrl = incoming?.url;
  if (rawUrl) {
    const queryIdx = rawUrl.indexOf('?');
    const hashIdx = rawUrl.indexOf('#');
    let end = rawUrl.length;
    if (queryIdx >= 0 && queryIdx < end) end = queryIdx;
    if (hashIdx >= 0 && hashIdx < end) end = hashIdx;
    return rawUrl.slice(0, end);
  }
  const url = c.req.url;
  const schemeEnd = url.indexOf('://');
  const pathStart = schemeEnd >= 0 ? url.indexOf('/', schemeEnd + 3) : 0;
  if (pathStart < 0) return '/';
  const rest = url.slice(pathStart);
  const queryIdx = rest.indexOf('?');
  const hashIdx = rest.indexOf('#');
  let end = rest.length;
  if (queryIdx >= 0 && queryIdx < end) end = queryIdx;
  if (hashIdx >= 0 && hashIdx < end) end = hashIdx;
  return rest.slice(0, end);
}

/**
 * Validates and splits raw request path segments, rejecting traversal,
 * null bytes, backslashes, encoded slashes, and dotfiles/dot-segments.
 */
function parseSafeSegments(rawPath: string): string[] | null {
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) return null;
  if (/%00|%5c/i.test(rawPath)) return null;

  const rawSegments = rawPath.split('/');
  const segments: string[] = [];

  for (const rawSeg of rawSegments) {
    if (rawSeg === '') continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return null;
    }
    if (
      decoded.length === 0 ||
      decoded.includes('\0') ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.startsWith('.')
    ) {
      return null;
    }
    segments.push(decoded);
  }

  return segments;
}

function resolveContainedFile(
  canonicalRoot: string,
  segments: string[],
  requiredSubdir?: string,
): string | null {
  const candidate = path.resolve(canonicalRoot, ...segments);
  const containmentRoot = requiredSubdir
    ? path.resolve(canonicalRoot, requiredSubdir)
    : canonicalRoot;

  if (!candidate.startsWith(containmentRoot + path.sep)) {
    return null;
  }

  try {
    const canonicalTarget = fs.realpathSync(candidate);
    if (!canonicalTarget.startsWith(containmentRoot + path.sep)) {
      return null;
    }
    const stat = fs.statSync(canonicalTarget);
    if (!stat.isFile()) return null;
    return canonicalTarget;
  } catch {
    return null;
  }
}

function buildFileResponse(
  filePath: string,
  cacheControl: string,
  isHead: boolean,
): Response {
  const headers = new Headers(STATIC_SECURITY_HEADERS);
  headers.set('Content-Type', getMimeType(filePath));
  headers.set('Cache-Control', cacheControl);

  if (isHead) {
    const stat = fs.statSync(filePath);
    headers.set('Content-Length', String(stat.size));
    return new Response(null, {
      status: 200,
      headers,
    });
  }

  const bytes = fs.readFileSync(filePath);
  headers.set('Content-Length', String(bytes.byteLength));
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers,
  });
}

function buildPlainResponse(status: 404 | 503, body: string, isHead: boolean): Response {
  const headers = new Headers(STATIC_SECURITY_HEADERS);
  headers.set('Content-Type', 'text/plain; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new Response(isHead ? null : body, {
    status,
    headers,
  });
}

export interface WebAssetsHandlerOptions {
  webDir: string | null;
}

export function createWebAssetsHandler(options: WebAssetsHandlerOptions) {
  return (c: Context<DaemonAppEnv>): Response => {
    const isHead = c.req.method.toUpperCase() === 'HEAD';
    const rawPath = extractRawPath(c);
    const segments = parseSafeSegments(rawPath);

    if (segments === null) {
      return buildPlainResponse(404, 'Not found', isHead);
    }

    if (!options.webDir) {
      return buildPlainResponse(503, UNAVAILABLE_MESSAGE, isHead);
    }

    const canonicalRoot = isValidWebDir(options.webDir);
    if (!canonicalRoot) {
      return buildPlainResponse(503, UNAVAILABLE_MESSAGE, isHead);
    }

    // 1. /assets/* -> immutable hashed static assets; never SPA fallback
    if (segments[0] === 'assets') {
      if (segments.length < 2) {
        return buildPlainResponse(404, 'Not found', isHead);
      }
      const assetFile = resolveContainedFile(canonicalRoot, segments, 'assets');
      if (!assetFile) {
        return buildPlainResponse(404, 'Not found', isHead);
      }
      return buildFileResponse(
        assetFile,
        'private, max-age=31536000, immutable',
        isHead,
      );
    }

    // 2. Any path whose basename has a file extension -> exact static file or 404 (never SPA fallback)
    const lastSegment = segments[segments.length - 1];
    if (lastSegment && path.extname(lastSegment).length > 1) {
      const staticFile = resolveContainedFile(canonicalRoot, segments);
      if (!staticFile) {
        return buildPlainResponse(404, 'Not found', isHead);
      }
      return buildFileResponse(staticFile, 'no-cache', isHead);
    }

    // 3. Unmatched non-API document routes -> SPA fallback to index.html
    const indexFile = resolveContainedFile(canonicalRoot, ['index.html']);
    if (!indexFile) {
      return buildPlainResponse(503, UNAVAILABLE_MESSAGE, isHead);
    }
    return buildFileResponse(indexFile, 'no-cache', isHead);
  };
}
