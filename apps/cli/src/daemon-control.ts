import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DaemonConfigSchema,
  SystemHealthSchema,
  type DaemonConfig,
  type SystemHealth,
} from '@singularity/contracts';

export interface SpawnedProcessLike {
  readonly pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
  unref?(): void;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
}

export type SpawnImpl = (
  command: string,
  args: string[],
  options: {
    detached?: boolean;
    stdio: 'inherit' | 'ignore' | ['ignore', number, number];
    env: NodeJS.ProcessEnv;
  },
) => SpawnedProcessLike;

export interface DaemonControlDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  spawnImpl?: SpawnImpl;
  sleepImpl?: (ms: number) => Promise<void>;
  existsSync?: (p: string) => boolean;
  readFileSync?: (p: string, encoding: BufferEncoding) => string;
  mkdirSync?: typeof fs.mkdirSync;
  openSync?: typeof fs.openSync;
  readSync?: typeof fs.readSync;
  closeSync?: typeof fs.closeSync;
  statSync?: typeof fs.statSync;
  platform?: NodeJS.Platform;
  nodeExecutable?: string;
  daemonEntryCandidates?: string[];
  startupPollAttempts?: number;
  startupPollIntervalMs?: number;
  shutdownPollAttempts?: number;
  shutdownPollIntervalMs?: number;
  logFollowPollIntervalMs?: number;
}

export interface TargetEndpoint {
  singularityHome: string;
  host: string;
  connectHost: string;
  port: number;
  url: string;
  mcpUrl: string;
}

export type HealthProbeResult =
  | { online: true; health: SystemHealth }
  | { online: false; authMismatch: true; status: number; error: string }
  | { online: false; authMismatch: false; error: string };

export function formatDaemonAuthMismatchMessage(url: string, status: number): string {
  return `A Singularity daemon is already running at ${url}, but local authentication failed (HTTP ${status}). Check ~/.singularity/daemon.token or SINGULARITY_HOME.`;
}

export class DaemonAuthMismatchError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(url: string, status: number) {
    super(formatDaemonAuthMismatchMessage(url, status));
    this.name = 'DaemonAuthMismatchError';
    this.status = status;
    this.url = url;
  }
}

export class DaemonOfflineError extends Error {
  constructor(message = 'Run "singularity start" first') {
    super(message);
    this.name = 'DaemonOfflineError';
  }
}

export function resolveSingularityHome(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.SINGULARITY_HOME?.trim();
  return custom && custom.length > 0 ? custom : path.join(os.homedir(), '.singularity');
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

export function formatDisplayHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed === '0.0.0.0') return '127.0.0.1';
  if (trimmed === '::' || trimmed === '[::]') return '[::1]';
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

export function parsePortValue(raw: string | number): number {
  const str = typeof raw === 'number' ? String(raw) : raw.trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid port "${raw}". Expected an integer between 1024 and 65535.`);
  }
  const port = Number(str);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Invalid port "${raw}". Expected an integer between 1024 and 65535.`);
  }
  return port;
}

export function readDaemonConfigSync(
  singularityHome: string,
  deps: Pick<DaemonControlDeps, 'existsSync' | 'readFileSync'> = {},
): DaemonConfig {
  const existsSync = deps.existsSync ?? ((p: string) => fs.existsSync(p));
  const readFileSync =
    deps.readFileSync ?? ((p: string, enc: BufferEncoding) => fs.readFileSync(p, enc));
  const configPath = path.join(singularityHome, 'config.json');

  if (!existsSync(configPath)) {
    return DaemonConfigSchema.parse({});
  }
  const raw = readFileSync(configPath, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  return DaemonConfigSchema.parse(parsed);
}

export function resolveTargetEndpoint(
  options: {
    host?: string;
    port?: string | number;
    singularityHome?: string;
  } = {},
  deps: Pick<DaemonControlDeps, 'env' | 'existsSync' | 'readFileSync'> = {},
): TargetEndpoint {
  const env = deps.env ?? process.env;
  const singularityHome = options.singularityHome ?? resolveSingularityHome(env);
  const config = readDaemonConfigSync(singularityHome, deps);

  const rawHost = options.host ?? env.SINGULARITY_HOST ?? config.host ?? '127.0.0.1';
  const host = rawHost.trim();
  if (!host) {
    throw new Error('Host cannot be empty.');
  }

  const rawPort = options.port ?? env.SINGULARITY_PORT ?? config.port ?? 43010;
  const port = parsePortValue(rawPort);

  const connectHost = formatDisplayHost(host);
  const url = `http://${connectHost}:${port}`;
  return {
    singularityHome,
    host,
    connectHost,
    port,
    url,
    mcpUrl: `${url}/mcp`,
  };
}

export function readDaemonToken(
  singularityHome: string,
  deps: Pick<DaemonControlDeps, 'existsSync' | 'readFileSync'> = {},
): string | null {
  const existsSync = deps.existsSync ?? ((p: string) => fs.existsSync(p));
  const readFileSync =
    deps.readFileSync ?? ((p: string, enc: BufferEncoding) => fs.readFileSync(p, enc));
  const tokenPath = path.join(singularityHome, 'daemon.token');
  try {
    if (!existsSync(tokenPath)) {
      return null;
    }
    const token = readFileSync(tokenPath, 'utf8').trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

export function defaultDaemonEntryCandidates(
  env: NodeJS.ProcessEnv = process.env,
  baseDir = path.dirname(fileURLToPath(import.meta.url)),
): string[] {
  const candidates: string[] = [];
  const envEntry = env.SINGULARITY_DAEMON_ENTRY?.trim();
  if (envEntry) {
    candidates.push(envEntry);
  }
  candidates.push(path.resolve(baseDir, '../../daemon/dist/index.js'));
  candidates.push(path.resolve(baseDir, '../../../apps/daemon/dist/index.js'));
  candidates.push(path.resolve(process.cwd(), 'apps/daemon/dist/index.js'));
  candidates.push(path.resolve(process.cwd(), '../daemon/dist/index.js'));
  return candidates;
}

export function resolveDaemonEntry(
  deps: Pick<DaemonControlDeps, 'env' | 'existsSync' | 'daemonEntryCandidates'> = {},
): string | null {
  const env = deps.env ?? process.env;
  const existsSync = deps.existsSync ?? ((p: string) => fs.existsSync(p));
  const candidates = deps.daemonEntryCandidates ?? defaultDaemonEntryCandidates(env);
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function coerceHealthPayload(data: unknown): SystemHealth | null {
  const parsed = SystemHealthSchema.safeParse(data);
  if (parsed.success) {
    return parsed.data;
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>;
    if (rec.ok === false) return null;
    return {
      ok: true,
      version: typeof rec.version === 'string' ? rec.version : 'unknown',
      uptimeSec: typeof rec.uptimeSec === 'number' ? rec.uptimeSec : 0,
      initialized: typeof rec.initialized === 'boolean' ? rec.initialized : true,
      workspaceId: typeof rec.workspaceId === 'string' ? rec.workspaceId : null,
      storageAdapter: typeof rec.storageAdapter === 'string' ? rec.storageAdapter : 'unknown',
      ...(typeof rec.buildMtimeMs === 'number' ? { buildMtimeMs: rec.buildMtimeMs } : {}),
    };
  }
  return null;
}

export async function probeDaemonHealth(
  options: { url: string; singularityHome: string; timeoutMs?: number },
  deps: Pick<DaemonControlDeps, 'fetchImpl' | 'existsSync' | 'readFileSync'> = {},
): Promise<HealthProbeResult> {
  const fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 1500);
  try {
    const token = readDaemonToken(options.singularityHome, deps);
    const headers: Record<string, string> = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetchImpl(`${options.url}/api/v1/system/health`, {
      signal: controller.signal,
      headers,
    });
    if (res.status === 401 || res.status === 403) {
      return {
        online: false,
        authMismatch: true,
        status: res.status,
        error: formatDaemonAuthMismatchMessage(options.url, res.status),
      };
    }
    if (!res.ok) {
      return {
        online: false,
        authMismatch: false,
        error: `Daemon health check returned HTTP ${res.status}`,
      };
    }
    let body: unknown = {};
    try {
      body = await res.json();
    } catch {
      return {
        online: false,
        authMismatch: false,
        error: 'Daemon health check returned invalid JSON',
      };
    }
    const health = coerceHealthPayload(body);
    if (!health || !health.ok) {
      return {
        online: false,
        authMismatch: false,
        error: 'Daemon reported unhealthy status',
      };
    }
    return { online: true, health };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { online: false, authMismatch: false, error: message };
  } finally {
    clearTimeout(timer);
  }
}

export function openBrowserUrl(
  url: string,
  deps: Pick<DaemonControlDeps, 'platform' | 'spawnImpl'> = {},
): void {
  const platform = deps.platform ?? process.platform;
  const spawnImpl: SpawnImpl =
    deps.spawnImpl ??
    ((command, args, opts) => spawn(command, args, opts) as unknown as ChildProcess);

  let cmd: string;
  let args: string[];
  if (platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else if (platform === 'win32') {
    cmd = 'cmd';
    args = ['/c', 'start', '', url];
  } else {
    cmd = 'xdg-open';
    args = [url];
  }

  try {
    const child = spawnImpl(cmd, args, {
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.on('error', () => {
      // Best-effort browser launch; ignore missing opener binaries
    });
    child.unref?.();
  } catch {
    // Best-effort browser launch
  }
}

export interface StartDaemonOptions {
  host?: string;
  port?: string | number;
  allowNonLoopback?: boolean;
  singularityHome?: string;
}

export interface StartDaemonResult {
  status: 'started' | 'already_running';
  endpoint: TargetEndpoint;
  pid: number | null;
  health: SystemHealth;
}

export async function startDaemon(
  options: StartDaemonOptions = {},
  deps: DaemonControlDeps = {},
): Promise<StartDaemonResult> {
  const env = deps.env ?? process.env;
  const endpoint = resolveTargetEndpoint(options, deps);
  const existing = await probeDaemonHealth(
    { url: endpoint.url, singularityHome: endpoint.singularityHome },
    deps,
  );
  if (existing.online) {
    return {
      status: 'already_running',
      endpoint,
      pid: null,
      health: existing.health,
    };
  }
  if (existing.authMismatch) {
    throw new DaemonAuthMismatchError(endpoint.url, existing.status);
  }

  const entry = resolveDaemonEntry(deps);
  if (!entry) {
    throw new Error(
      'Daemon entrypoint not found (expected apps/daemon/dist/index.js or SINGULARITY_DAEMON_ENTRY).',
    );
  }

  const mkdirSync = deps.mkdirSync ?? fs.mkdirSync;
  const openSync = deps.openSync ?? fs.openSync;
  const closeSync = deps.closeSync ?? fs.closeSync;
  const sleepImpl =
    deps.sleepImpl ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const spawnImpl: SpawnImpl =
    deps.spawnImpl ??
    ((command, args, opts) => spawn(command, args, opts) as unknown as ChildProcess);

  const logsDir = path.join(endpoint.singularityHome, 'logs');
  const logPath = path.join(logsDir, 'daemon.log');
  mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  const logFd = openSync(logPath, 'a', 0o600);

  const childArgs = ['--host', endpoint.host, '--port', String(endpoint.port)];
  if (options.allowNonLoopback) {
    childArgs.push('--allow-non-loopback');
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    SINGULARITY_HOME: endpoint.singularityHome,
    SINGULARITY_HOST: endpoint.host,
    SINGULARITY_PORT: String(endpoint.port),
  };
  if (options.allowNonLoopback) {
    childEnv.SINGULARITY_ALLOW_NON_LOOPBACK = '1';
  }
  delete childEnv.ELECTRON_RUN_AS_NODE;

  let child: SpawnedProcessLike;
  try {
    child = spawnImpl(deps.nodeExecutable ?? process.execPath, [entry, ...childArgs], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: childEnv,
    });
  } finally {
    try {
      closeSync(logFd);
    } catch {
      // Ignore close error; child inherited descriptor
    }
  }

  let exitedEarly: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  let spawnError: Error | null = null;

  child.on('exit', (code, signal) => {
    exitedEarly = { code, signal };
  });
  child.on('error', (err) => {
    spawnError = err;
  });
  child.unref?.();

  const attempts = deps.startupPollAttempts ?? 25;
  const intervalMs = deps.startupPollIntervalMs ?? 200;

  for (let i = 0; i < attempts; i += 1) {
    const probe = await probeDaemonHealth(
      { url: endpoint.url, singularityHome: endpoint.singularityHome },
      deps,
    );
    if (probe.online) {
      return {
        status: 'started',
        endpoint,
        pid: child.pid ?? null,
        health: probe.health,
      };
    }
    if (probe.authMismatch) {
      throw new DaemonAuthMismatchError(endpoint.url, probe.status);
    }
    if (spawnError) {
      const err: Error = spawnError;
      throw new Error(`Failed to spawn Singularity daemon: ${err.message}`);
    }
    if (exitedEarly) {
      const detail = exitedEarly as { code: number | null; signal: NodeJS.Signals | null };
      const reason = detail.signal ? `signal ${detail.signal}` : `code ${detail.code ?? 'unknown'}`;
      throw new Error(
        `Singularity daemon exited during startup (${reason}). Check logs at ${logPath}.`,
      );
    }
    await sleepImpl(intervalMs);
  }

  throw new Error(
    `Timed out waiting for Singularity daemon at ${endpoint.url}. Check logs at ${logPath}.`,
  );
}

export interface ServeDaemonOptions {
  host?: string;
  port?: string | number;
  open?: boolean;
  noOpen?: boolean;
  allowNonLoopback?: boolean;
  webDir?: string;
  singularityHome?: string;
}

export async function serveDaemon(
  options: ServeDaemonOptions = {},
  deps: DaemonControlDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const endpoint = resolveTargetEndpoint(options, deps);
  const existing = await probeDaemonHealth(
    { url: endpoint.url, singularityHome: endpoint.singularityHome },
    deps,
  );
  if (existing.online) {
    throw new Error(
      `Singularity daemon is already running at ${endpoint.url}. Stop it with "singularity stop" or choose a different --port.`,
    );
  }
  if (existing.authMismatch) {
    throw new DaemonAuthMismatchError(endpoint.url, existing.status);
  }

  const entry = resolveDaemonEntry(deps);
  if (!entry) {
    throw new Error(
      'Daemon entrypoint not found (expected apps/daemon/dist/index.js or SINGULARITY_DAEMON_ENTRY).',
    );
  }

  const childArgs = ['--host', endpoint.host, '--port', String(endpoint.port)];
  if (options.open) childArgs.push('--open');
  if (options.noOpen) childArgs.push('--no-open');
  if (options.allowNonLoopback) childArgs.push('--allow-non-loopback');
  if (options.webDir) childArgs.push('--web-dir', options.webDir);

  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    SINGULARITY_HOME: endpoint.singularityHome,
  };
  delete childEnv.ELECTRON_RUN_AS_NODE;

  const spawnImpl: SpawnImpl =
    deps.spawnImpl ??
    ((command, args, opts) => spawn(command, args, opts) as unknown as ChildProcess);

  const child = spawnImpl(deps.nodeExecutable ?? process.execPath, [entry, ...childArgs], {
    stdio: 'inherit',
    env: childEnv,
  });

  return await new Promise<number>((resolve, reject) => {
    let forwardedSignal = false;
    const onSignal = (sig: NodeJS.Signals) => {
      forwardedSignal = true;
      try {
        child.kill(sig);
      } catch {
        // Child may already be exiting
      }
    };

    const cleanup = () => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    };
    const onSigint = () => onSignal('SIGINT');
    const onSigterm = () => onSignal('SIGTERM');

    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);

    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
    child.on('exit', (code, signal) => {
      cleanup();
      if (typeof code === 'number') {
        resolve(code);
      } else if (forwardedSignal && signal) {
        resolve(0);
      } else {
        resolve(1);
      }
    });
  });
}

export interface StopDaemonResult {
  status: 'stopped' | 'not_running';
  endpoint: TargetEndpoint;
}

export async function stopDaemon(
  options: { host?: string; port?: string | number; singularityHome?: string } = {},
  deps: DaemonControlDeps = {},
): Promise<StopDaemonResult> {
  const endpoint = resolveTargetEndpoint(options, deps);
  const existing = await probeDaemonHealth(
    { url: endpoint.url, singularityHome: endpoint.singularityHome },
    deps,
  );
  if (!existing.online) {
    if (existing.authMismatch) {
      throw new DaemonAuthMismatchError(endpoint.url, existing.status);
    }
    return { status: 'not_running', endpoint };
  }

  const fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const sleepImpl =
    deps.sleepImpl ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const token = readDaemonToken(endpoint.singularityHome, deps);
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetchImpl(`${endpoint.url}/api/v1/system/shutdown`, {
      method: 'POST',
      headers,
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) {
      throw new DaemonAuthMismatchError(endpoint.url, res.status);
    }
    if (!res.ok) {
      throw new Error(`Shutdown request to ${endpoint.url} failed with HTTP ${res.status}`);
    }
  } finally {
    clearTimeout(timer);
  }

  const attempts = deps.shutdownPollAttempts ?? 40;
  const intervalMs = deps.shutdownPollIntervalMs ?? 125;
  for (let i = 0; i < attempts; i += 1) {
    await sleepImpl(intervalMs);
    const probe = await probeDaemonHealth(
      { url: endpoint.url, singularityHome: endpoint.singularityHome },
      deps,
    );
    if (!probe.online) {
      if (probe.authMismatch) {
        throw new DaemonAuthMismatchError(endpoint.url, probe.status);
      }
      return { status: 'stopped', endpoint };
    }
  }

  throw new Error(`Timed out waiting for daemon at ${endpoint.url} to shut down.`);
}

export async function restartDaemon(
  options: StartDaemonOptions = {},
  deps: DaemonControlDeps = {},
): Promise<StartDaemonResult> {
  await stopDaemon(options, deps);
  return startDaemon(options, deps);
}

export interface OpenDaemonResult {
  endpoint: TargetEndpoint;
  openedUrl: string;
}

export async function openDaemonUi(
  options: { host?: string; port?: string | number; singularityHome?: string } = {},
  deps: DaemonControlDeps = {},
): Promise<OpenDaemonResult> {
  const endpoint = resolveTargetEndpoint(options, deps);
  const probe = await probeDaemonHealth(
    { url: endpoint.url, singularityHome: endpoint.singularityHome },
    deps,
  );
  if (!probe.online) {
    if (probe.authMismatch) {
      throw new DaemonAuthMismatchError(endpoint.url, probe.status);
    }
    throw new DaemonOfflineError('Run "singularity start" first');
  }

  const fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const token = readDaemonToken(endpoint.singularityHome, deps);
  let targetUrl = `${endpoint.url}/`;

  if (token) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const res = await fetchImpl(`${endpoint.url}/api/v1/auth/bootstrap-code`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        signal: controller.signal,
      });
      if (res.ok) {
        const data = (await res.json()) as { code?: unknown };
        if (typeof data?.code === 'string' && data.code.trim().length > 0) {
          targetUrl = `${endpoint.url}/#code=${encodeURIComponent(data.code.trim())}`;
        }
      }
    } catch {
      // Fallback to unauthenticated base URL if bootstrap-code endpoint is unavailable
    } finally {
      clearTimeout(timer);
    }
  }

  openBrowserUrl(targetUrl, deps);
  return { endpoint, openedUrl: targetUrl };
}

export interface TailLogsResult {
  exists: boolean;
  logPath: string;
  content: string;
  byteOffset: number;
}

export function readTailLogs(
  options: { singularityHome: string; lines: number },
  deps: Pick<DaemonControlDeps, 'existsSync' | 'readFileSync'> = {},
): TailLogsResult {
  const existsSync = deps.existsSync ?? ((p: string) => fs.existsSync(p));
  const readFileSync =
    deps.readFileSync ?? ((p: string, enc: BufferEncoding) => fs.readFileSync(p, enc));
  const logPath = path.join(options.singularityHome, 'logs', 'daemon.log');

  if (!existsSync(logPath)) {
    return { exists: false, logPath, content: '', byteOffset: 0 };
  }

  const raw = readFileSync(logPath, 'utf8');
  const byteOffset = Buffer.byteLength(raw, 'utf8');
  if (options.lines <= 0 || raw.length === 0) {
    return { exists: true, logPath, content: '', byteOffset };
  }

  const hasTrailingNewline = raw.endsWith('\n');
  const splitLines = (hasTrailingNewline ? raw.slice(0, -1) : raw).split('\n');
  const tail = splitLines.slice(-options.lines);
  const content = tail.join('\n') + (tail.length > 0 ? '\n' : '');
  return { exists: true, logPath, content, byteOffset };
}

export async function followLogs(
  options: {
    logPath: string;
    initialOffset: number;
    onChunk: (chunk: string) => void;
    signal?: AbortSignal;
  },
  deps: Pick<
    DaemonControlDeps,
    'statSync' | 'openSync' | 'readSync' | 'closeSync' | 'logFollowPollIntervalMs'
  > = {},
): Promise<void> {
  const statSync = deps.statSync ?? fs.statSync;
  const openSync = deps.openSync ?? fs.openSync;
  const readSync = deps.readSync ?? fs.readSync;
  const closeSync = deps.closeSync ?? fs.closeSync;
  const pollMs = deps.logFollowPollIntervalMs ?? 200;

  let offset = options.initialOffset;

  const readAppended = () => {
    try {
      const stat = statSync(options.logPath);
      if (stat.size < offset) {
        offset = 0;
      }
      if (stat.size === offset) {
        return;
      }
      const length = stat.size - offset;
      const buf = Buffer.alloc(length);
      const fd = openSync(options.logPath, 'r');
      try {
        const bytesRead = readSync(fd, buf, 0, length, offset);
        if (bytesRead > 0) {
          offset += bytesRead;
          options.onChunk(buf.subarray(0, bytesRead).toString('utf8'));
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      // Log file may not exist yet or may be rotating; wait for next poll
    }
  };

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      options.signal?.removeEventListener('abort', finish);
      resolve();
    };

    if (options.signal?.aborted) {
      finish();
      return;
    }

    const timer = setInterval(readAppended, pollMs);
    process.on('SIGINT', finish);
    process.on('SIGTERM', finish);
    options.signal?.addEventListener('abort', finish, { once: true });
  });
}
