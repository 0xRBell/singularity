import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DaemonLifecycleMode } from './tray-model';

export interface DaemonLifecycleStatus {
  online: boolean;
  mode: DaemonLifecycleMode;
  port: number;
  url: string;
  pid: number | null;
  keepDaemonOnQuit: boolean;
  lastError: string | null;
}

export interface SpawnedProcessLike {
  readonly pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
  unref(): void;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
}

export interface DaemonLifecycleOptions {
  port?: number;
  singularityHome?: string;
  daemonEntryCandidates?: string[];
  nodeExecutable?: string;
  isElectronRuntime?: boolean;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  existsSync?: (p: string) => boolean;
  readFileSync?: (p: string, encoding: BufferEncoding) => string;
  statMtimeMs?: (p: string) => number | null;
  spawnImpl?: (
    command: string,
    args: string[],
    options: {
      detached: boolean;
      stdio: 'ignore' | ['ignore', number, number];
      env: NodeJS.ProcessEnv;
    },
  ) => SpawnedProcessLike;
  sleepImpl?: (ms: number) => Promise<void>;
  startupPollAttempts?: number;
  startupPollIntervalMs?: number;
}

export function resolveDaemonRuntime(params: {
  explicitNodeExecutable?: string;
  processExecPath?: string;
  isElectronRuntime?: boolean;
  env?: NodeJS.ProcessEnv;
  existsSync?: (p: string) => boolean;
  platform?: NodeJS.Platform;
}): { executable: string; useElectronRunAsNode: boolean } {
  const env = params.env ?? process.env;
  const existsSync = params.existsSync ?? ((p: string) => fs.existsSync(p));
  const execPath = params.processExecPath ?? process.execPath;
  const isElectron = params.isElectronRuntime ?? Boolean(process.versions?.electron);
  const platform = params.platform ?? process.platform;

  if (params.explicitNodeExecutable) {
    return {
      executable: params.explicitNodeExecutable,
      useElectronRunAsNode: isElectron && params.explicitNodeExecutable === execPath,
    };
  }

  const envOverride = env.SINGULARITY_NODE_BIN?.trim();
  if (envOverride && existsSync(envOverride)) {
    return { executable: envOverride, useElectronRunAsNode: false };
  }

  if (!isElectron) {
    return { executable: execPath, useElectronRunAsNode: false };
  }

  // Inside Electron, prefer a real Node executable so native addons (better-sqlite3)
  // match the Node ABI they were built against instead of Electron's embedded ABI.
  const binName = platform === 'win32' ? 'node.exe' : 'node';
  const pathDirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const fallbackDirs =
    platform === 'darwin'
      ? [
          path.join(os.homedir(), '.local', 'share', 'mise', 'shims'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
        ]
      : platform === 'linux'
        ? [
            path.join(os.homedir(), '.local', 'share', 'mise', 'shims'),
            '/usr/local/bin',
            '/usr/bin',
          ]
        : [];

  const seen = new Set<string>();
  for (const dir of [...pathDirs, ...fallbackDirs]) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const candidate = path.join(dir, binName);
    if (existsSync(candidate)) {
      return { executable: candidate, useElectronRunAsNode: false };
    }
  }

  return { executable: execPath, useElectronRunAsNode: true };
}

export function resolveDaemonPort(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.SINGULARITY_PORT ?? '43010');
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
    return 43010;
  }
  return parsed;
}

export function defaultDaemonEntryCandidates(baseDir: string): string[] {
  const envEntry = process.env.SINGULARITY_DAEMON_ENTRY?.trim();
  const candidates: string[] = [];
  if (envEntry) candidates.push(envEntry);

  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'daemon', 'index.js'));
  }

  // Monorepo layout from apps/desktop/out/main -> apps/daemon/dist/index.js
  candidates.push(path.resolve(baseDir, '../../../daemon/dist/index.js'));
  candidates.push(path.resolve(baseDir, '../../../../apps/daemon/dist/index.js'));
  candidates.push(path.resolve(process.cwd(), '../daemon/dist/index.js'));
  candidates.push(path.resolve(process.cwd(), 'apps/daemon/dist/index.js'));

  return candidates;
}

export class DaemonLifecycleManager {
  readonly port: number;
  readonly singularityHome: string;
  private readonly daemonEntryCandidates: string[];
  private readonly nodeExecutable: string;
  private readonly useElectronRunAsNode: boolean;
  private readonly useLogFileStdio: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly existsSync: (p: string) => boolean;
  private readonly readFileSync: (p: string, encoding: BufferEncoding) => string;
  private readonly statMtimeMs: (p: string) => number | null;
  private readonly spawnImpl: NonNullable<DaemonLifecycleOptions['spawnImpl']>;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly startupPollAttempts: number;
  private readonly startupPollIntervalMs: number;

  private managedChild: SpawnedProcessLike | null = null;
  private mode: DaemonLifecycleMode = 'offline';
  private online = false;
  private keepDaemonOnQuit = true;
  private lastError: string | null = null;
  private lastHealthBuildMtimeMs: number | null = null;

  constructor(options: DaemonLifecycleOptions = {}) {
    this.env = options.env ?? process.env;
    this.port = options.port ?? resolveDaemonPort(this.env);
    this.singularityHome =
      options.singularityHome ??
      this.env.SINGULARITY_HOME ??
      path.join(os.homedir(), '.singularity');
    this.daemonEntryCandidates = options.daemonEntryCandidates ?? [];
    this.existsSync = options.existsSync ?? ((p) => fs.existsSync(p));
    this.readFileSync = options.readFileSync ?? ((p, enc) => fs.readFileSync(p, enc));
    this.statMtimeMs =
      options.statMtimeMs ??
      ((p) => {
        try {
          return Math.floor(fs.statSync(p).mtimeMs);
        } catch {
          return null;
        }
      });
    const runtime = resolveDaemonRuntime({
      explicitNodeExecutable: options.nodeExecutable,
      isElectronRuntime: options.isElectronRuntime,
      env: this.env,
      existsSync: this.existsSync,
    });
    this.nodeExecutable = runtime.executable;
    this.useElectronRunAsNode = runtime.useElectronRunAsNode;
    this.useLogFileStdio = !options.spawnImpl;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.spawnImpl =
      options.spawnImpl ??
      ((command, args, opts) => spawn(command, args, opts) as unknown as ChildProcess);
    this.sleepImpl =
      options.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.startupPollAttempts = options.startupPollAttempts ?? 25;
    this.startupPollIntervalMs = options.startupPollIntervalMs ?? 200;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  setKeepDaemonOnQuit(value: boolean): void {
    this.keepDaemonOnQuit = value;
  }

  getStatus(): DaemonLifecycleStatus {
    return {
      online: this.online,
      mode: this.mode,
      port: this.port,
      url: this.url,
      pid: this.managedChild?.pid ?? null,
      keepDaemonOnQuit: this.keepDaemonOnQuit,
      lastError: this.lastError,
    };
  }

  resolveDaemonEntry(): string | null {
    for (const candidate of this.daemonEntryCandidates) {
      if (candidate && this.existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  private readLocalToken(): string | null {
    const tokenPath = path.join(this.singularityHome, 'daemon.token');
    try {
      if (this.existsSync(tokenPath)) {
        return this.readFileSync(tokenPath, 'utf8').trim() || null;
      }
    } catch {
      return null;
    }
    return null;
  }

  async checkHealth(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const token = this.readLocalToken();
      const headers: Record<string, string> = {};
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      const res = await this.fetchImpl(`${this.url}/api/v1/system/health`, {
        signal: controller.signal,
        headers,
      });
      const ok = res.ok;
      this.online = ok;
      if (ok) {
        this.lastError = null;
        this.mode = this.managedChild ? 'managed' : 'external';
        try {
          const data = (await res.json()) as { buildMtimeMs?: unknown };
          this.lastHealthBuildMtimeMs =
            typeof data?.buildMtimeMs === 'number' ? data.buildMtimeMs : null;
        } catch {
          this.lastHealthBuildMtimeMs = null;
        }
      } else if (this.mode !== 'starting') {
        this.mode = 'offline';
        this.lastHealthBuildMtimeMs = null;
      }
      return ok;
    } catch {
      this.online = false;
      this.lastHealthBuildMtimeMs = null;
      if (this.mode !== 'starting') {
        this.mode = 'offline';
      }
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestRemoteShutdown(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const token = this.readLocalToken();
      const headers: Record<string, string> = {};
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      const res = await this.fetchImpl(`${this.url}/api/v1/system/shutdown`, {
        method: 'POST',
        signal: controller.signal,
        headers,
      });
      if (!res.ok) {
        return false;
      }
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }

    for (let i = 0; i < 15; i += 1) {
      await this.sleepImpl(120);
      if (!(await this.checkHealth())) {
        return true;
      }
    }
    return false;
  }

  async ensureRunning(): Promise<DaemonLifecycleStatus> {
    if (await this.checkHealth()) {
      const entry = this.resolveDaemonEntry();
      const entryMtime = entry ? this.statMtimeMs(entry) : null;
      if (
        entry &&
        entryMtime !== null &&
        this.lastHealthBuildMtimeMs !== null &&
        entryMtime > this.lastHealthBuildMtimeMs + 1000
      ) {
        if (this.managedChild) {
          this.stopManagedDaemon();
          await this.sleepImpl(150);
        } else {
          await this.requestRemoteShutdown();
        }
        if (await this.checkHealth()) {
          return this.getStatus();
        }
      } else {
        return this.getStatus();
      }
    }

    const entry = this.resolveDaemonEntry();
    if (!entry) {
      this.online = false;
      this.mode = 'offline';
      this.lastError = 'Local daemon entrypoint not found; start apps/daemon manually.';
      return this.getStatus();
    }

    this.mode = 'starting';
    this.lastError = null;

    let logFd: number | null = null;
    try {
      let stdio: 'ignore' | ['ignore', number, number] = 'ignore';
      if (this.useLogFileStdio) {
        try {
          const logsDir = path.join(this.singularityHome, 'logs');
          fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
          logFd = fs.openSync(path.join(logsDir, 'daemon.log'), 'a', 0o600);
          stdio = ['ignore', logFd, logFd];
        } catch {
          stdio = 'ignore';
        }
      }

      const childEnv: NodeJS.ProcessEnv = {
        ...this.env,
        SINGULARITY_PORT: String(this.port),
        SINGULARITY_HOME: this.singularityHome,
      };
      if (this.useElectronRunAsNode) {
        childEnv.ELECTRON_RUN_AS_NODE = '1';
      } else {
        delete childEnv.ELECTRON_RUN_AS_NODE;
      }

      const child = this.spawnImpl(this.nodeExecutable, [entry], {
        detached: true,
        stdio,
        env: childEnv,
      });
      if (logFd !== null) {
        try {
          fs.closeSync(logFd);
        } catch {
          // Ignore close error; child inherited descriptor
        }
        logFd = null;
      }
      this.managedChild = child;

      let exitedEarly: { code: number | null; signal: NodeJS.Signals | null } | null = null;
      let spawnErrored = false;

      child.on('exit', (code, signal) => {
        if (this.managedChild === child) {
          exitedEarly = { code, signal };
          this.managedChild = null;
          if (this.mode === 'managed' || this.mode === 'starting') {
            this.online = false;
            this.mode = 'offline';
            this.lastError = `Local daemon exited unexpectedly (${signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`})`;
          }
        }
      });

      child.on('error', (err) => {
        spawnErrored = true;
        this.lastError = err.message;
        this.online = false;
        this.mode = 'error';
      });

      for (let i = 0; i < this.startupPollAttempts; i += 1) {
        if (await this.checkHealth()) {
          this.mode = 'managed';
          this.online = true;
          return this.getStatus();
        }
        if (exitedEarly || spawnErrored) {
          this.online = false;
          this.mode = 'error';
          return this.getStatus();
        }
        await this.sleepImpl(this.startupPollIntervalMs);
      }

      this.online = false;
      this.mode = 'error';
      this.lastError = `Timed out waiting for daemon on 127.0.0.1:${this.port}`;
      return this.getStatus();
    } catch (err) {
      if (logFd !== null) {
        try {
          fs.closeSync(logFd);
        } catch {
          // Ignore close error
        }
      }
      this.online = false;
      this.mode = 'error';
      this.lastError = err instanceof Error ? err.message : 'Failed to start local daemon';
      return this.getStatus();
    }
  }

  stopManagedDaemon(): boolean {
    if (!this.managedChild) {
      return false;
    }
    const child = this.managedChild;
    this.managedChild = null;
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore already exited child
    }
    this.online = false;
    this.mode = 'offline';
    return true;
  }

  async restart(): Promise<DaemonLifecycleStatus> {
    if (this.managedChild) {
      this.stopManagedDaemon();
      await this.sleepImpl(150);
    } else {
      await this.requestRemoteShutdown();
    }
    return this.ensureRunning();
  }

  handleAppQuit(keepDaemonOverride?: boolean): 'detached' | 'stopped' | 'external' {
    const keepRunning = keepDaemonOverride ?? this.keepDaemonOnQuit;
    if (!this.managedChild) {
      return 'external';
    }
    if (keepRunning) {
      try {
        this.managedChild.unref();
      } catch {
        // Ignore unref failures
      }
      return 'detached';
    }
    this.stopManagedDaemon();
    return 'stopped';
  }
}
