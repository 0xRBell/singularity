export const STATIC_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
});

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

export function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

export interface HostAllowlist {
  exactHosts: Set<string>;
  allowAnyLoopbackPort: boolean;
}

export interface ResolveAllowedHostsInput {
  boundHost: string;
  port: number;
  extraAllowedHosts?: string | string[];
}

function parseList(input?: string | string[]): string[] {
  if (!input) return [];
  const rawItems = Array.isArray(input) ? input : input.split(',');
  return rawItems.map((item) => item.trim()).filter((item) => item.length > 0);
}

export function resolveAllowedHosts(input: ResolveAllowedHostsInput): HostAllowlist {
  const exactHosts = new Set<string>();
  const { boundHost, port } = input;

  for (const extra of parseList(input.extraAllowedHosts)) {
    exactHosts.add(extra.toLowerCase());
  }

  if (port === 0) {
    exactHosts.add('localhost');
    exactHosts.add('127.0.0.1');
    exactHosts.add('[::1]');
    if (boundHost && !isLoopbackHost(boundHost)) {
      exactHosts.add(formatHostForUrl(boundHost).toLowerCase());
    }
    return {
      exactHosts,
      allowAnyLoopbackPort: true,
    };
  }

  const isDefaultHttpPort = port === 80 || port === 443;
  const loopbackHosts = ['127.0.0.1', 'localhost', '[::1]'];
  for (const lh of loopbackHosts) {
    exactHosts.add(`${lh}:${port}`);
    if (isDefaultHttpPort) {
      exactHosts.add(lh);
    }
  }

  if (boundHost && !isLoopbackHost(boundHost)) {
    const formatted = formatHostForUrl(boundHost).toLowerCase();
    exactHosts.add(`${formatted}:${port}`);
    if (isDefaultHttpPort) {
      exactHosts.add(formatted);
    }
  }

  return {
    exactHosts,
    allowAnyLoopbackPort: false,
  };
}

export const buildAllowedHosts = resolveAllowedHosts;

const LOOPBACK_WITH_PORT_RE = /^(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/;
const INVALID_HOST_CHARS_RE = /[\s/@\\]/;

export function validateHostHeader(
  hostHeader: string | undefined | null,
  allowlist: HostAllowlist,
): boolean {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  if (hostHeader !== hostHeader.trim()) return false;
  if (INVALID_HOST_CHARS_RE.test(hostHeader)) return false;

  const normalized = hostHeader.toLowerCase();
  if (allowlist.exactHosts.has(normalized)) return true;

  if (allowlist.allowAnyLoopbackPort) {
    const match = LOOPBACK_WITH_PORT_RE.exec(normalized);
    if (match) {
      const portNum = Number(match[2]);
      return portNum >= 1 && portNum <= 65535;
    }
  }

  return false;
}

export interface CookieCsrfInput {
  method: string;
  originHeader?: string | null;
  secFetchSiteHeader?: string | null;
  validatedHost: string;
  isWebSocketUpgrade?: boolean;
}

function normalizeHostWithProtocol(host: string, protocol: string): string {
  const lower = host.toLowerCase();
  if (protocol === 'http:' && lower.endsWith(':80')) {
    return lower.slice(0, -3);
  }
  if (protocol === 'https:' && lower.endsWith(':443')) {
    return lower.slice(0, -4);
  }
  return lower;
}

function originMatchesValidatedHost(originHeader: string, validatedHost: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  const expectedHost = normalizeHostWithProtocol(validatedHost, parsed.protocol);
  return parsed.host.toLowerCase() === expectedHost;
}

export function validateCookieCsrf(input: CookieCsrfInput): boolean {
  const {
    method,
    originHeader,
    secFetchSiteHeader,
    validatedHost,
    isWebSocketUpgrade = false,
  } = input;

  const trimmedOrigin = originHeader?.trim() || null;
  const trimmedFetchSite = secFetchSiteHeader?.trim().toLowerCase() || null;

  if (isWebSocketUpgrade) {
    if (!trimmedOrigin) return false;
    if (!originMatchesValidatedHost(trimmedOrigin, validatedHost)) return false;
    if (trimmedFetchSite !== null && trimmedFetchSite !== 'same-origin') {
      return false;
    }
    return true;
  }

  const upperMethod = method.toUpperCase();
  if (upperMethod === 'GET' || upperMethod === 'HEAD' || upperMethod === 'OPTIONS') {
    return true;
  }

  let hasValidOrigin = false;
  if (trimmedOrigin !== null) {
    if (!originMatchesValidatedHost(trimmedOrigin, validatedHost)) {
      return false;
    }
    hasValidOrigin = true;
  }

  if (
    trimmedFetchSite !== null &&
    trimmedFetchSite !== 'same-origin' &&
    trimmedFetchSite !== 'none'
  ) {
    return false;
  }

  const hasSameOriginFetchSite = trimmedFetchSite === 'same-origin';
  return hasValidOrigin || hasSameOriginFetchSite;
}

export interface OptionalSameOriginInput {
  originHeader?: string | null;
  secFetchSiteHeader?: string | null;
  validatedHost: string;
  allowedCorsOrigins?: ReadonlySet<string>;
}

/**
 * Guards unauthenticated public auth endpoints (/auth/session, /auth/exchange)
 * against cross-site browser POSTs (e.g. `fetch(..., { mode: 'no-cors' })`)
 * while allowing non-browser clients (Electron main, CLI, curl) that omit
 * browser Origin and Sec-Fetch-Site headers.
 */
export function validateOptionalSameOrigin(input: OptionalSameOriginInput): boolean {
  const trimmedOrigin = input.originHeader?.trim() || null;
  const trimmedFetchSite = input.secFetchSiteHeader?.trim().toLowerCase() || null;
  const normalizedOrigin = trimmedOrigin ? trimmedOrigin.replace(/\/+$/, '') : null;
  const isExplicitlyAllowedCors = Boolean(
    normalizedOrigin && input.allowedCorsOrigins?.has(normalizedOrigin),
  );

  if (trimmedOrigin !== null) {
    if (!originMatchesValidatedHost(trimmedOrigin, input.validatedHost) && !isExplicitlyAllowedCors) {
      return false;
    }
  }

  if (
    trimmedFetchSite !== null &&
    trimmedFetchSite !== 'same-origin' &&
    trimmedFetchSite !== 'none'
  ) {
    if (!isExplicitlyAllowedCors) {
      return false;
    }
  }

  return true;
}

export function resolveAllowedCorsOrigins(envOrList?: string | string[]): Set<string> {
  const allowed = new Set<string>();
  for (const item of parseList(envOrList)) {
    if (item === '*') continue;
    const normalized = item.replace(/\/+$/, '');
    if (normalized.length > 0) {
      allowed.add(normalized);
    }
  }
  return allowed;
}

type HeaderBag =
  | Headers
  | Record<string, string | string[] | undefined>;

function readHeader(headers: HeaderBag, name: string): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value[0];
    return value;
  }
  return undefined;
}

export function isHttpsRequest(headers: HeaderBag, encryptedSocket = false): boolean {
  if (encryptedSocket) return true;
  const forwardedProto = readHeader(headers, 'x-forwarded-proto');
  if (!forwardedProto) return false;
  const first = forwardedProto.split(',')[0]?.trim().toLowerCase();
  return first === 'https';
}
