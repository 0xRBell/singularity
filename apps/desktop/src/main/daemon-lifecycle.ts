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
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  existsSync?: (p: string) => boolean;
  readFileSync?: (p: string, encoding: BufferEncoding) => string;
  spawnImpl?: (
    command: string,
    args: string[],
    options: { detached: boolean; stdio: 'ignore'; env: NodeJS.ProcessEnv },
  ) => SpawnedProcessLike;
  sleepImpl?: (ms: number) => Promise<void>;
  startupPollAttempts?: number;
  startupPollIntervalMs?: number;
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
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly existsSync: (p: string) => boolean;
  private readonly readFileSync: (p: string, encoding: BufferEncoding) => string;
  private readonly spawnImpl: NonNullable<DaemonLifecycleOptions['spawnImpl']>;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly startupPollAttempts: number;
  private readonly startupPollIntervalMs: number;

  private managedChild: SpawnedProcessLike | null = null;
  private mode: DaemonLifecycleMode = 'offline';
  private online = false;
  private keepDaemonOnQuit = true;
  private lastError: string | null = null;

  constructor(options: DaemonLifecycleOptions = {}) {
    this.env = options.env ?? process.env;
    this.port = options.port ?? resolveDaemonPort(this.env);
    this.singularityHome =
      options.singularityHome ??
      this.env.SINGULARITY_HOME ??
      path.join(os.homedir(), '.singularity');
    this.daemonEntryCandidates = options.daemonEntryCandidates ?? [];
    this.nodeExecutable = options.nodeExecutable ?? process.execPath;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.existsSync = options.existsSync ?? ((p) => fs.existsSync(p));
    this.readFileSync = options.readFileSync ?? ((p, enc) => fs.readFileSync(p, enc));
    this.spawnImpl =
      options.spawnImpl ??
      ((command, args, opts) => spawn(command, args, opts) as unknown as ChildProcess);
    this.sleepImpl =
      options.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.startupPollAttempts = options.startupPollAttempts ?? 15;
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
      } else if (this.mode !== 'starting') {
        this.mode = 'offline';
      }
      return ok;
    } catch {
      this.online = false;
      if (this.mode !== 'starting') {
        this.mode = 'offline';
      }
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async ensureRunning(): Promise<DaemonLifecycleStatus> {
    if (await this.checkHealth()) {
      return this.getStatus();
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

    try {
      const child = this.spawnImpl(this.nodeExecutable, [entry], {
        detached: true,
        stdio: 'ignore',
        env: {
          ...this.env,
          ELECTRON_RUN_AS_NODE: '1',
          SINGULARITY_PORT: String(this.port),
          SINGULARITY_HOME: this.singularityHome,
        },
      });
      this.managedChild = child;

      child.on('exit', () => {
        if (this.managedChild === child) {
          this.managedChild = null;
          if (this.mode === 'managed' || this.mode === 'starting') {
            this.online = false;
            this.mode = 'offline';
          }
        }
      });

      child.on('error', (err) => {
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
        await this.sleepImpl(this.startupPollIntervalMs);
      }

      this.online = false;
      this.mode = 'error';
      this.lastError = `Timed out waiting for daemon on 127.0.0.1:${this.port}`;
      return this.getStatus();
    } catch (err) {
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
    this.stopManagedDaemon();
    await this.sleepImpl(150);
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
