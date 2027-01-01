import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import {
  ServiceEventInputSchema,
  ServiceManifestSchema,
  type ActorRef,
  type CreateServiceInput,
  type ServiceDetailResponse,
  type ServiceLogEntry,
  type ServiceLogStream,
  type ServiceLogsResponse,
  type ServiceManifest,
  type ServiceRecord,
  type UpdateServiceInput,
  type Workspace,
} from '@singularity/contracts';
import { resolveRealPathSafe } from '@singularity/acp';
import { assertPathWithin, type StorageProvider } from '@singularity/storage';
import { extractBearerToken } from '../auth.js';
import type { PluginManager } from '../plugin-manager.js';
import type { WsHub } from '../ws-hub.js';

const PORT_RANGE_START = 43100;
const PORT_RANGE_END = 43999;
const DEFAULT_RING_BUFFER_SIZE = 1000;
const MAX_LOG_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per service
const STOP_GRACE_MS = 4000;
const MAX_BACKOFF_MS = 60_000;
export const HEALTH_PERSIST_MIN_INTERVAL_MS = 60_000;

export interface ServiceManagerOptions {
  storage: StorageProvider;
  wsHub: WsHub;
  pluginManager?: PluginManager;
  appInternalRoot?: string;
  ringBufferSize?: number;
  stopGraceMs?: number;
  fetchImpl?: typeof fetch;
  healthPersistMinIntervalMs?: number;
  onServiceEvent?: (params: {
    workspaceId: string;
    serviceId: string;
    serviceSlug: string;
    eventType: string;
    payload?: unknown;
  }) => Promise<unknown>;
}

interface ManagedProcess {
  serviceId: string;
  workspaceId: string;
  slug: string;
  child: ChildProcess | null;
  manifest: ServiceManifest;
  eventToken: string | null;
  stopping: boolean;
  stdoutRemainder: string;
  stderrRemainder: string;
  crashTimestamps: number[];
  restartTimer: ReturnType<typeof setTimeout> | null;
  healthTimer: ReturnType<typeof setInterval> | null;
  consecutiveHealthFailures: number;
  lastHealthPersistAtMs: number;
  exitPromise: Promise<void> | null;
}

interface ServiceLogRing {
  seq: number;
  entries: ServiceLogEntry[];
}

function makeHttpError(message: string, status: number): Error {
  const err = new Error(message);
  (err as unknown as { status: number }).status = status;
  return err;
}

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once('error', () => {
      resolve(false);
    });
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, '127.0.0.1');
  });
}

const SERVICE_HEALTH_INHERITED_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'SHELL',
  'NODE_ENV',
] as const;

/**
 * Explicit Service health-check environment. Script probes must not inherit the
 * daemon process environment, including `SINGULARITY_*` control-plane variables
 * and host credentials.
 */
export function buildServiceHealthCheckEnv(
  assignedPort: number | null,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: baseEnv.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: baseEnv.HOME ?? os.homedir(),
    TMPDIR: baseEnv.TMPDIR ?? os.tmpdir(),
  };
  for (const key of SERVICE_HEALTH_INHERITED_ENV_KEYS) {
    const value = baseEnv[key];
    if (value !== undefined) env[key] = value;
  }
  if (assignedPort !== null) {
    env.PORT = String(assignedPort);
  }
  return env;
}

function checkTcpPort(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export class ServiceManager {
  private readonly managed = new Map<string, ManagedProcess>();
  private readonly logRings = new Map<string, ServiceLogRing>();
  private readonly eventTokens = new Map<
    string,
    { workspaceId: string; serviceId: string; serviceSlug: string }
  >();
  private readonly appInternalRoot: string;
  private readonly logsDir: string;
  private readonly ringBufferSize: number;
  private readonly stopGraceMs: number;
  private readonly fetchImpl: typeof fetch;
  private daemonBaseUrl: string | null = null;
  private closed = false;

  constructor(private readonly options: ServiceManagerOptions) {
    this.appInternalRoot =
      options.appInternalRoot ??
      process.env.SINGULARITY_HOME ??
      path.join(os.homedir(), '.singularity');
    this.logsDir = path.join(this.appInternalRoot, 'logs', 'services');
    this.ringBufferSize = Math.max(10, options.ringBufferSize ?? DEFAULT_RING_BUFFER_SIZE);
    this.stopGraceMs = Math.max(200, options.stopGraceMs ?? STOP_GRACE_MS);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public setDaemonBaseUrl(url: string): void {
    this.daemonBaseUrl = url.replace(/\/+$/, '');
  }

  public async initialize(workspaceId: string): Promise<void> {
    await this.options.storage.repos.services.resetRuntimeStatusesOnBoot(workspaceId);
    await this.discoverWorkspaceManifests(workspaceId);

    const services = await this.options.storage.repos.services.list(workspaceId);
    for (const service of services) {
      if (service.autostart || service.desiredState === 'running') {
        try {
          await this.startService(workspaceId, service.id);
        } catch (err) {
          const msg = this.redactText(err instanceof Error ? err.message : String(err));
          this.appendLog(
            service.workspaceId,
            service.id,
            service.slug,
            'system',
            `Autostart failed: ${msg}`,
          );
        }
      }
    }
  }

  /**
   * Scans `<workspaceRoot>/services/<slug>/service.json` and reconciles any unregistered manifests.
   */
  public async discoverWorkspaceManifests(workspaceId: string): Promise<ServiceRecord[]> {
    const ws = await this.resolveWorkspace(workspaceId);
    if (!ws?.rootPath) return [];

    const servicesDir = path.join(resolveRealPathSafe(ws.rootPath), 'services');
    let dirents;
    try {
      dirents = await fs.readdir(servicesDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const discovered: ServiceRecord[] = [];
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      const manifestAbsPath = path.join(servicesDir, dirent.name, 'service.json');
      try {
        const raw = await fs.readFile(manifestAbsPath, 'utf8');
        const parsed = ServiceManifestSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) continue;
        const manifest = parsed.data;
        const relManifestPath = path
          .relative(resolveRealPathSafe(ws.rootPath), manifestAbsPath)
          .split(path.sep)
          .join('/');

        const existing = await this.options.storage.repos.services.getBySlug(
          workspaceId,
          manifest.id,
        );
        const now = new Date().toISOString();
        if (existing) {
          const updated: ServiceRecord = {
            ...existing,
            name: manifest.name,
            description: manifest.description,
            runtime: manifest.runtime,
            manifestPath: relManifestPath,
            autostart: manifest.autostart,
            updatedAt: now,
          };
          const saved = await this.options.storage.repos.services.upsert(updated);
          discovered.push(saved);
        } else {
          const record: ServiceRecord = {
            id: `svc_${crypto.randomUUID()}`,
            workspaceId,
            slug: manifest.id,
            name: manifest.name,
            description: manifest.description,
            runtime: manifest.runtime,
            manifestPath: relManifestPath,
            autostart: manifest.autostart,
            assignedPort: null,
            desiredState: manifest.autostart ? 'running' : 'stopped',
            runtimeStatus: 'stopped',
            pid: null,
            lastHealthAt: null,
            restartCount: 0,
            lastError: null,
            createdBy: { kind: 'service', id: manifest.id, displayName: manifest.name },
            createdAt: now,
            updatedAt: now,
          };
          const saved = await this.options.storage.repos.services.upsert(record);
          discovered.push(saved);
        }
      } catch {
        // Ignore folders without valid service.json
      }
    }

    return discovered;
  }

  public async listServices(workspaceId: string): Promise<ServiceRecord[]> {
    return this.options.storage.repos.services.list(workspaceId);
  }

  public async getServiceByIdOrSlug(
    workspaceId: string,
    idOrSlug: string,
  ): Promise<ServiceRecord | null> {
    const byId = await this.options.storage.repos.services.getById(idOrSlug);
    if (byId && byId.workspaceId === workspaceId) return byId;
    return this.options.storage.repos.services.getBySlug(workspaceId, idOrSlug);
  }

  public async getServiceDetail(
    workspaceId: string,
    id: string,
  ): Promise<ServiceDetailResponse | null> {
    const service = await this.options.storage.repos.services.getById(id);
    if (!service || service.workspaceId !== workspaceId) {
      return null;
    }
    const manifest = await this.readManifestSafe(workspaceId, service.manifestPath);
    return { service, manifest };
  }

  public async createService(
    workspaceId: string,
    input: CreateServiceInput,
    actor: ActorRef,
  ): Promise<ServiceDetailResponse> {
    const ws = await this.resolveWorkspace(workspaceId);
    if (!ws?.rootPath) {
      throw makeHttpError('Workspace is not initialized', 400);
    }
    const realWsRoot = resolveRealPathSafe(ws.rootPath);
    const servicesRoot = path.join(realWsRoot, 'services');
    await fs.mkdir(servicesRoot, { recursive: true });

    let manifest: ServiceManifest;
    let relManifestPath: string;

    if (input.manifest) {
      manifest = ServiceManifestSchema.parse(input.manifest);
      const serviceDir = assertPathWithin(servicesRoot, path.join(servicesRoot, manifest.id));
      await fs.mkdir(serviceDir, { recursive: true });
      const manifestAbsPath = path.join(serviceDir, 'service.json');
      await fs.writeFile(manifestAbsPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      relManifestPath = path.relative(realWsRoot, manifestAbsPath).split(path.sep).join('/');
    } else {
      const targetRel = input.manifestPath ?? `services/${input.slug}/service.json`;
      const manifestAbsPath = assertPathWithin(servicesRoot, path.resolve(realWsRoot, targetRel));
      let raw: string;
      try {
        raw = await fs.readFile(manifestAbsPath, 'utf8');
      } catch {
        throw makeHttpError(`Service manifest not found: ${targetRel}`, 404);
      }
      const parsed = ServiceManifestSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        throw makeHttpError(
          `Invalid service.json manifest: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
          400,
        );
      }
      manifest = parsed.data;
      relManifestPath = path.relative(realWsRoot, manifestAbsPath).split(path.sep).join('/');
    }

    const existing = await this.options.storage.repos.services.getBySlug(workspaceId, manifest.id);
    if (existing) {
      throw makeHttpError(`Service with slug "${manifest.id}" already exists`, 409);
    }

    const now = new Date().toISOString();
    const record: ServiceRecord = {
      id: `svc_${crypto.randomUUID()}`,
      workspaceId,
      slug: manifest.id,
      name: manifest.name,
      description: manifest.description,
      runtime: manifest.runtime,
      manifestPath: relManifestPath,
      autostart: manifest.autostart,
      assignedPort: null,
      desiredState: 'stopped',
      runtimeStatus: 'stopped',
      pid: null,
      lastHealthAt: null,
      restartCount: 0,
      lastError: null,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
    };

    const saved = await this.options.storage.repos.services.upsert(record);
    await this.appendAudit(workspaceId, actor, 'service.created', saved.id, {
      slug: saved.slug,
      runtime: saved.runtime,
      manifestPath: saved.manifestPath,
    });
    this.broadcastStatus(saved);

    return { service: saved, manifest };
  }

  public async updateService(
    workspaceId: string,
    id: string,
    input: UpdateServiceInput,
    actor: ActorRef,
  ): Promise<ServiceDetailResponse | null> {
    const existing = await this.options.storage.repos.services.getById(id);
    if (!existing || existing.workspaceId !== workspaceId) {
      return null;
    }

    const ws = await this.resolveWorkspace(workspaceId);
    let manifest = await this.readManifestSafe(workspaceId, existing.manifestPath);

    if (input.manifest) {
      if (input.manifest.id !== existing.slug) {
        throw makeHttpError('Cannot change Service slug via update', 400);
      }
      manifest = ServiceManifestSchema.parse(input.manifest);
    } else if (manifest) {
      manifest = {
        ...manifest,
        name: input.name ?? manifest.name,
        description: input.description ?? manifest.description,
        autostart: input.autostart ?? manifest.autostart,
      };
    }

    if (manifest && ws?.rootPath) {
      const realWsRoot = resolveRealPathSafe(ws.rootPath);
      const servicesRoot = path.join(realWsRoot, 'services');
      const manifestAbsPath = assertPathWithin(
        servicesRoot,
        path.resolve(realWsRoot, existing.manifestPath),
      );
      await fs.mkdir(path.dirname(manifestAbsPath), { recursive: true });
      await fs.writeFile(manifestAbsPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    }

    const updated: ServiceRecord = {
      ...existing,
      name: input.name ?? manifest?.name ?? existing.name,
      description: input.description ?? manifest?.description ?? existing.description,
      runtime: manifest?.runtime ?? existing.runtime,
      autostart: input.autostart ?? manifest?.autostart ?? existing.autostart,
      updatedAt: new Date().toISOString(),
    };

    const saved = await this.options.storage.repos.services.upsert(updated);
    await this.appendAudit(workspaceId, actor, 'service.updated', saved.id, {
      slug: saved.slug,
      autostart: saved.autostart,
    });
    this.broadcastStatus(saved);

    return { service: saved, manifest };
  }

  public async deleteService(workspaceId: string, id: string, actor: ActorRef): Promise<boolean> {
    const existing = await this.options.storage.repos.services.getById(id);
    if (!existing || existing.workspaceId !== workspaceId) {
      return false;
    }

    await this.stopService(workspaceId, id, actor);
    this.managed.delete(id);
    this.logRings.delete(id);
    await this.options.storage.repos.services.delete(id);
    await this.appendAudit(workspaceId, actor, 'service.deleted', id, {
      slug: existing.slug,
    });
    return true;
  }

  public async startService(
    workspaceId: string,
    id: string,
    actor?: ActorRef,
  ): Promise<ServiceRecord> {
    if (this.closed) {
      throw makeHttpError('ServiceManager is shutting down', 409);
    }

    const existing = await this.options.storage.repos.services.getById(id);
    if (!existing || existing.workspaceId !== workspaceId) {
      throw makeHttpError('Service not found', 404);
    }

    const currentProc = this.managed.get(id);
    if (currentProc?.child && !currentProc.stopping && existing.runtimeStatus === 'running') {
      return existing;
    }

    // Clear any pending backoff timer before manual start
    if (currentProc?.restartTimer) {
      clearTimeout(currentProc.restartTimer);
      currentProc.restartTimer = null;
    }

    const manifest = await this.readManifestRequired(workspaceId, existing.manifestPath);
    const assignedPort =
      manifest.portMode === 'auto' ? await this.allocatePort(workspaceId, existing) : null;

    const now = new Date().toISOString();
    const startingRecord: ServiceRecord = {
      ...existing,
      name: manifest.name,
      description: manifest.description,
      runtime: manifest.runtime,
      autostart: manifest.autostart,
      assignedPort,
      desiredState: 'running',
      runtimeStatus: 'starting',
      pid: null,
      lastError: null,
      updatedAt: now,
    };
    await this.options.storage.repos.services.upsert(startingRecord);
    this.broadcastStatus(startingRecord);

    const managed: ManagedProcess = {
      serviceId: id,
      workspaceId,
      slug: existing.slug,
      child: null,
      manifest,
      eventToken: null,
      stopping: false,
      stdoutRemainder: '',
      stderrRemainder: '',
      crashTimestamps: [],
      restartTimer: null,
      healthTimer: null,
      consecutiveHealthFailures: 0,
      lastHealthPersistAtMs: 0,
      exitPromise: null,
    };
    this.managed.set(id, managed);

    if (actor) {
      await this.appendAudit(workspaceId, actor, 'service.started', id, {
        slug: existing.slug,
        assignedPort,
      });
    }

    return this.spawnManagedProcess(startingRecord, managed);
  }

  public async stopService(
    workspaceId: string,
    id: string,
    actor?: ActorRef,
  ): Promise<ServiceRecord> {
    const existing = await this.options.storage.repos.services.getById(id);
    if (!existing || existing.workspaceId !== workspaceId) {
      throw makeHttpError('Service not found', 404);
    }

    const managed = this.managed.get(id);
    if (managed) {
      managed.stopping = true;
      if (managed.restartTimer) {
        clearTimeout(managed.restartTimer);
        managed.restartTimer = null;
      }
      if (managed.healthTimer) {
        clearInterval(managed.healthTimer);
        managed.healthTimer = null;
      }
      if (managed.eventToken) {
        this.eventTokens.delete(managed.eventToken);
        managed.eventToken = null;
      }

      if (managed.child && managed.child.exitCode === null && !managed.child.killed) {
        this.appendLog(workspaceId, id, existing.slug, 'system', 'Stopping service (SIGTERM)...');
        try {
          managed.child.kill('SIGTERM');
        } catch {
          // Process may have already exited
        }

        const exitPromise = managed.exitPromise ?? Promise.resolve();
        await Promise.race([
          exitPromise,
          new Promise<void>((resolve) => {
            const hardKill = setTimeout(() => {
              if (managed.child && managed.child.exitCode === null) {
                this.appendLog(
                  workspaceId,
                  id,
                  existing.slug,
                  'system',
                  'Service did not exit in time; escalating to SIGKILL',
                );
                try {
                  managed.child.kill('SIGKILL');
                } catch {
                  // ignore
                }
              }
              resolve();
            }, this.stopGraceMs);
            hardKill.unref?.();
          }),
        ]);
      }

      managed.child = null;
      this.managed.delete(id);
    }

    const stopped: ServiceRecord = {
      ...existing,
      desiredState: 'stopped',
      runtimeStatus: 'stopped',
      pid: null,
      updatedAt: new Date().toISOString(),
    };
    const saved = await this.options.storage.repos.services.upsert(stopped);
    this.broadcastStatus(saved);

    if (actor) {
      await this.appendAudit(workspaceId, actor, 'service.stopped', id, {
        slug: existing.slug,
      });
    }
    return saved;
  }

  public async restartService(
    workspaceId: string,
    id: string,
    actor?: ActorRef,
  ): Promise<ServiceRecord> {
    await this.stopService(workspaceId, id, actor);
    const existing = await this.options.storage.repos.services.getById(id);
    if (existing) {
      await this.options.storage.repos.services.upsert({
        ...existing,
        restartCount: 0,
        lastError: null,
        updatedAt: new Date().toISOString(),
      });
    }
    return this.startService(workspaceId, id, actor);
  }

  public getLogs(serviceId: string, tail = 200): ServiceLogsResponse {
    const ring = this.logRings.get(serviceId);
    if (!ring) {
      return { serviceId, entries: [], totalBuffered: 0 };
    }
    const clampedTail = Math.max(1, Math.min(tail, this.ringBufferSize));
    const entries = ring.entries.slice(-clampedTail);
    return {
      serviceId,
      entries,
      totalBuffered: ring.entries.length,
    };
  }

  /**
   * Invokes a running Service's localhost HTTP endpoint (used by `call_service` MCP tool).
   */
  public async callServiceHttp(
    workspaceId: string,
    idOrSlug: string,
    endpoint: string,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'GET',
    body?: unknown,
  ): Promise<{ status: number; ok: boolean; body: unknown }> {
    const svc = await this.getServiceByIdOrSlug(workspaceId, idOrSlug);
    if (!svc) {
      throw makeHttpError(`Service not found: ${idOrSlug}`, 404);
    }
    if (svc.runtimeStatus !== 'running' || !svc.assignedPort) {
      throw makeHttpError(
        `Service "${svc.slug}" is not running with an HTTP port (status: ${svc.runtimeStatus})`,
        409,
      );
    }

    const normalizedPath = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
    const url = `http://127.0.0.1:${svc.assignedPort}${normalizedPath}`;
    const res = await this.fetchImpl(url, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined && method !== 'GET' ? JSON.stringify(body) : undefined,
    });
    const text = this.redactText(await res.text());
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Leave as redacted string
    }
    return { status: res.status, ok: res.ok, body: parsed };
  }

  /**
   * Internal HTTP route for running Services to emit structured events to `service_event` Routines.
   */
  public createInternalEventRoutes(): Hono {
    const router = new Hono();

    router.post('/events', async (c) => {
      const token = extractBearerToken(c.req.header('authorization'));
      if (!token) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      const identity = this.eventTokens.get(token);
      if (!identity) {
        return c.json({ error: 'Invalid service event token' }, 401);
      }

      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid JSON request body' }, 400);
      }

      const parsed = ServiceEventInputSchema.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: 'Validation failed', issues: parsed.error.issues }, 400);
      }

      const triggered = this.options.onServiceEvent
        ? await this.options.onServiceEvent({
            workspaceId: identity.workspaceId,
            serviceId: identity.serviceId,
            serviceSlug: identity.serviceSlug,
            eventType: parsed.data.eventType,
            payload: parsed.data.payload,
          })
        : [];

      return c.json(
        {
          ok: true,
          serviceId: identity.serviceId,
          eventType: parsed.data.eventType,
          triggeredCount: Array.isArray(triggered) ? triggered.length : 0,
        },
        202,
      );
    });

    return router;
  }

  public async close(): Promise<void> {
    this.closed = true;
    const ids = Array.from(this.managed.entries()).map(([id, m]) => ({
      id,
      workspaceId: m.workspaceId,
    }));
    await Promise.allSettled(ids.map(({ workspaceId, id }) => this.stopService(workspaceId, id)));
    this.eventTokens.clear();
  }

  private async spawnManagedProcess(
    record: ServiceRecord,
    managed: ManagedProcess,
  ): Promise<ServiceRecord> {
    const ws = await this.resolveWorkspace(record.workspaceId);
    if (!ws?.rootPath) {
      throw makeHttpError('Workspace root path not initialized', 400);
    }

    const realWsRoot = resolveRealPathSafe(ws.rootPath);
    const servicesRoot = path.join(realWsRoot, 'services');
    const manifestAbsPath = assertPathWithin(
      servicesRoot,
      path.resolve(realWsRoot, record.manifestPath),
    );
    const serviceDir = path.dirname(manifestAbsPath);

    // Mint per-process ephemeral event token
    if (managed.eventToken) {
      this.eventTokens.delete(managed.eventToken);
    }
    const eventToken = `svcevt_${crypto.randomBytes(24).toString('hex')}`;
    managed.eventToken = eventToken;
    this.eventTokens.set(eventToken, {
      workspaceId: record.workspaceId,
      serviceId: record.id,
      serviceSlug: record.slug,
    });

    // Build scoped process environment (ONLY explicitly declared manifest.secrets!)
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: os.homedir(),
      TMPDIR: os.tmpdir(),
      SINGULARITY_SERVICE_ID: record.id,
      SINGULARITY_SERVICE_SLUG: record.slug,
      SINGULARITY_WORKSPACE_ROOT: realWsRoot,
      SINGULARITY_SERVICE_EVENT_TOKEN: eventToken,
    };
    if (this.daemonBaseUrl) {
      env.SINGULARITY_SERVICE_EVENT_URL = `${this.daemonBaseUrl}/internal/services/events`;
    }
    if (record.assignedPort !== null) {
      env.PORT = String(record.assignedPort);
    }

    if (managed.manifest.secrets.length > 0 && this.options.pluginManager) {
      const secretStore = this.options.pluginManager.getSecretStore(record.workspaceId);
      const redactor = this.options.pluginManager.getRedactor();
      for (const secretRef of managed.manifest.secrets) {
        const val = await secretStore.get(secretRef);
        if (val !== null) {
          env[secretRef] = val;
          redactor.register(val);
        }
      }
    }

    const manifest = managed.manifest;
    let child: ChildProcess;
    try {
      child = spawn(manifest.command, manifest.args, {
        cwd: serviceDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const msg = this.redactText(err instanceof Error ? err.message : String(err));
      const failed: ServiceRecord = {
        ...record,
        runtimeStatus: 'crashed',
        pid: null,
        lastError: msg,
        updatedAt: new Date().toISOString(),
      };
      await this.options.storage.repos.services.upsert(failed);
      this.broadcastStatus(failed);
      this.appendLog(record.workspaceId, record.id, record.slug, 'system', `Spawn failed: ${msg}`);
      return failed;
    }

    managed.child = child;
    managed.stopping = false;
    managed.stdoutRemainder = '';
    managed.stderrRemainder = '';
    managed.consecutiveHealthFailures = 0;

    let resolveExit!: () => void;
    managed.exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    this.appendLog(
      record.workspaceId,
      record.id,
      record.slug,
      'system',
      `Started "${manifest.command}${manifest.args.length ? ` ${manifest.args.join(' ')}` : ''}" (pid ${child.pid ?? 'unknown'}${record.assignedPort ? `, port ${record.assignedPort}` : ''})`,
    );

    child.stdout?.on('data', (chunk: Buffer) => {
      this.consumeStreamChunk(managed, 'stdout', chunk.toString('utf8'));
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      this.consumeStreamChunk(managed, 'stderr', chunk.toString('utf8'));
    });

    const runningRecord: ServiceRecord = {
      ...record,
      runtimeStatus: 'running',
      pid: child.pid ?? null,
      lastError: null,
      updatedAt: new Date().toISOString(),
    };
    await this.options.storage.repos.services.upsert(runningRecord);
    this.broadcastStatus(runningRecord);

    this.startHealthCheckLoop(runningRecord, managed);

    child.on('error', (err) => {
      const msg = this.redactText(err.message);
      this.appendLog(record.workspaceId, record.id, record.slug, 'stderr', `Process error: ${msg}`);
      // Node may emit 'error' without 'close' if spawn itself failed asynchronously (e.g. ENOENT)
      if (child.exitCode === null && !managed.stopping) {
        resolveExit();
        void this.handleUnexpectedExit(record.workspaceId, record.id, managed, null, null, msg);
      }
    });

    child.on('close', (code, signal) => {
      this.flushStreamRemainder(managed, 'stdout');
      this.flushStreamRemainder(managed, 'stderr');
      if (managed.healthTimer) {
        clearInterval(managed.healthTimer);
        managed.healthTimer = null;
      }
      if (managed.eventToken) {
        this.eventTokens.delete(managed.eventToken);
        managed.eventToken = null;
      }
      resolveExit();

      if (managed.stopping || this.closed) {
        return;
      }

      void this.handleUnexpectedExit(record.workspaceId, record.id, managed, code, signal);
    });

    return runningRecord;
  }

  private async handleUnexpectedExit(
    workspaceId: string,
    serviceId: string,
    managed: ManagedProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    explicitError?: string,
  ): Promise<void> {
    if (managed.stopping || this.closed) return;
    if (this.managed.get(serviceId) !== managed) return;

    managed.child = null;
    const latest = await this.options.storage.repos.services.getById(serviceId);
    if (!latest || latest.desiredState !== 'running') {
      return;
    }

    const reason =
      explicitError ??
      `Process exited unexpectedly (code=${String(code)}, signal=${String(signal)})`;
    this.appendLog(workspaceId, serviceId, latest.slug, 'system', reason);

    const nowMs = Date.now();
    const policy = managed.manifest.restartPolicy;
    managed.crashTimestamps.push(nowMs);
    managed.crashTimestamps = managed.crashTimestamps.filter((ts) => nowMs - ts <= policy.windowMs);

    const crashesInWindow = managed.crashTimestamps.length;
    const nextRestartCount = latest.restartCount + 1;

    if (policy.maxRestarts === 0 || crashesInWindow > policy.maxRestarts) {
      const crashMsg = `Crash loop protection tripped: ${crashesInWindow} crashes within ${policy.windowMs}ms (maxRestarts=${policy.maxRestarts}). Last exit: ${reason}`;
      this.appendLog(workspaceId, serviceId, latest.slug, 'system', crashMsg);
      const crashed: ServiceRecord = {
        ...latest,
        runtimeStatus: 'crashed',
        pid: null,
        restartCount: nextRestartCount,
        lastError: crashMsg,
        updatedAt: new Date().toISOString(),
      };
      await this.options.storage.repos.services.upsert(crashed);
      this.broadcastStatus(crashed);
      return;
    }

    const backoffMs = Math.min(
      policy.backoffBaseMs * Math.pow(2, crashesInWindow - 1),
      MAX_BACKOFF_MS,
    );
    this.appendLog(
      workspaceId,
      serviceId,
      latest.slug,
      'system',
      `Scheduling auto-restart #${crashesInWindow}/${policy.maxRestarts} in ${backoffMs}ms`,
    );

    const restarting: ServiceRecord = {
      ...latest,
      runtimeStatus: 'starting',
      pid: null,
      restartCount: nextRestartCount,
      lastError: reason,
      updatedAt: new Date().toISOString(),
    };
    await this.options.storage.repos.services.upsert(restarting);
    this.broadcastStatus(restarting);

    managed.restartTimer = setTimeout(() => {
      managed.restartTimer = null;
      if (managed.stopping || this.closed) return;
      if (this.managed.get(serviceId) !== managed) return;
      void (async () => {
        const current = await this.options.storage.repos.services.getById(serviceId);
        if (!current || current.desiredState !== 'running') return;
        await this.spawnManagedProcess(current, managed);
      })();
    }, backoffMs);
    managed.restartTimer.unref?.();
  }

  private startHealthCheckLoop(record: ServiceRecord, managed: ManagedProcess): void {
    const hc = managed.manifest.healthCheck;
    if (!hc) return;

    if (managed.healthTimer) {
      clearInterval(managed.healthTimer);
    }

    const runCheck = async () => {
      if (managed.stopping || this.closed || !managed.child) return;
      let healthy = false;
      try {
        if (hc.kind === 'http' && record.assignedPort) {
          const pathSuffix = hc.path?.startsWith('/') ? hc.path : `/${hc.path ?? 'health'}`;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), hc.timeoutMs);
          try {
            const res = await this.fetchImpl(
              `http://127.0.0.1:${record.assignedPort}${pathSuffix}`,
              { signal: controller.signal },
            );
            healthy = res.ok;
          } finally {
            clearTimeout(timer);
          }
        } else if (hc.kind === 'tcp' && record.assignedPort) {
          healthy = await checkTcpPort(record.assignedPort, hc.timeoutMs);
        } else if (hc.kind === 'script' && hc.command) {
          healthy = await new Promise<boolean>((resolve) => {
            const p = spawn(hc.command!, hc.args ?? [], {
              stdio: 'ignore',
              env: buildServiceHealthCheckEnv(record.assignedPort),
            });
            const timer = setTimeout(() => {
              try {
                p.kill('SIGKILL');
              } catch {
                // ignore
              }
              resolve(false);
            }, hc.timeoutMs);
            p.once('error', () => {
              clearTimeout(timer);
              resolve(false);
            });
            p.once('close', (code) => {
              clearTimeout(timer);
              resolve(code === 0);
            });
          });
        }
      } catch {
        healthy = false;
      }

      if (managed.stopping || this.closed) return;
      if (healthy) {
        managed.consecutiveHealthFailures = 0;
        const persistMinIntervalMs =
          this.options.healthPersistMinIntervalMs ?? HEALTH_PERSIST_MIN_INTERVAL_MS;
        const nowMs = Date.now();
        if (
          managed.lastHealthPersistAtMs !== 0 &&
          nowMs - managed.lastHealthPersistAtMs < persistMinIntervalMs
        ) {
          return;
        }
        const latest = await this.options.storage.repos.services.getById(record.id);
        if (latest && latest.runtimeStatus === 'running') {
          const updated: ServiceRecord = {
            ...latest,
            lastHealthAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          await this.options.storage.repos.services.upsert(updated);
          managed.lastHealthPersistAtMs = nowMs;
          this.broadcastStatus(updated);
        }
      } else {
        managed.consecutiveHealthFailures += 1;
        this.appendLog(
          record.workspaceId,
          record.id,
          record.slug,
          'system',
          `Health check failed (${managed.consecutiveHealthFailures}/3)`,
        );
        if (managed.consecutiveHealthFailures >= 3 && managed.child) {
          this.appendLog(
            record.workspaceId,
            record.id,
            record.slug,
            'system',
            'Service unhealthy after 3 consecutive failures; terminating for restart',
          );
          try {
            managed.child.kill('SIGTERM');
          } catch {
            // ignore
          }
        }
      }
    };

    managed.healthTimer = setInterval(() => {
      void runCheck();
    }, hc.intervalMs);
    managed.healthTimer.unref?.();
  }

  private consumeStreamChunk(
    managed: ManagedProcess,
    stream: 'stdout' | 'stderr',
    text: string,
  ): void {
    const combined =
      (stream === 'stdout' ? managed.stdoutRemainder : managed.stderrRemainder) + text;
    const parts = combined.split(/\r?\n/);
    const remainder = parts.pop() ?? '';
    if (stream === 'stdout') {
      managed.stdoutRemainder = remainder;
    } else {
      managed.stderrRemainder = remainder;
    }

    for (const line of parts) {
      this.appendLog(managed.workspaceId, managed.serviceId, managed.slug, stream, line);
    }
  }

  private flushStreamRemainder(managed: ManagedProcess, stream: 'stdout' | 'stderr'): void {
    const remainder = stream === 'stdout' ? managed.stdoutRemainder : managed.stderrRemainder;
    if (!remainder) return;
    if (stream === 'stdout') {
      managed.stdoutRemainder = '';
    } else {
      managed.stderrRemainder = '';
    }
    this.appendLog(managed.workspaceId, managed.serviceId, managed.slug, stream, remainder);
  }

  private appendLog(
    workspaceId: string,
    serviceId: string,
    slug: string,
    stream: ServiceLogStream,
    rawLine: string,
  ): void {
    const line = this.redactText(rawLine);
    let ring = this.logRings.get(serviceId);
    if (!ring) {
      ring = { seq: 0, entries: [] };
      this.logRings.set(serviceId, ring);
    }
    ring.seq += 1;
    const entry: ServiceLogEntry = {
      seq: ring.seq,
      ts: new Date().toISOString(),
      stream,
      line,
    };
    ring.entries.push(entry);
    if (ring.entries.length > this.ringBufferSize) {
      ring.entries.shift();
    }

    this.options.wsHub.broadcastServiceLog(workspaceId, serviceId, entry);
    void this.writeRotatingLogLine(slug, entry).catch(() => undefined);
  }

  private async writeRotatingLogLine(slug: string, entry: ServiceLogEntry): Promise<void> {
    await fs.mkdir(this.logsDir, { recursive: true });
    const logPath = path.join(this.logsDir, `${slug}.log`);
    try {
      const stat = await fs.stat(logPath);
      if (stat.size >= MAX_LOG_FILE_BYTES) {
        const rotated = `${logPath}.1`;
        await fs.rename(logPath, rotated).catch(() => undefined);
      }
    } catch {
      // File does not exist yet
    }
    await fs.appendFile(logPath, `[${entry.ts}] [${entry.stream}] ${entry.line}\n`, 'utf8');
  }

  private async allocatePort(workspaceId: string, service: ServiceRecord): Promise<number> {
    const all = await this.options.storage.repos.services.list(workspaceId);
    const usedByOthers = new Set<number>(
      all.filter((s) => s.id !== service.id && s.assignedPort !== null).map((s) => s.assignedPort!),
    );

    if (
      service.assignedPort !== null &&
      service.assignedPort >= PORT_RANGE_START &&
      service.assignedPort <= PORT_RANGE_END &&
      !usedByOthers.has(service.assignedPort) &&
      (await isPortAvailable(service.assignedPort))
    ) {
      return service.assignedPort;
    }

    for (let port = PORT_RANGE_START; port <= PORT_RANGE_END; port++) {
      if (usedByOthers.has(port)) continue;
      if (await isPortAvailable(port)) {
        return port;
      }
    }

    throw makeHttpError(
      `No free localhost ports available in reserved Service range (${PORT_RANGE_START}-${PORT_RANGE_END})`,
      500,
    );
  }

  private async readManifestSafe(
    workspaceId: string,
    manifestPath: string,
  ): Promise<ServiceManifest | null> {
    try {
      return await this.readManifestRequired(workspaceId, manifestPath);
    } catch {
      return null;
    }
  }

  private async readManifestRequired(
    workspaceId: string,
    manifestPath: string,
  ): Promise<ServiceManifest> {
    const ws = await this.resolveWorkspace(workspaceId);
    if (!ws?.rootPath) {
      throw makeHttpError('Workspace root path is not initialized', 400);
    }
    const realWsRoot = resolveRealPathSafe(ws.rootPath);
    const servicesRoot = path.join(realWsRoot, 'services');
    const absPath = assertPathWithin(servicesRoot, path.resolve(realWsRoot, manifestPath));
    const raw = await fs.readFile(absPath, 'utf8');
    const parsed = ServiceManifestSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      throw makeHttpError(
        `Invalid service.json at ${manifestPath}: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        400,
      );
    }
    return parsed.data;
  }

  private broadcastStatus(service: ServiceRecord): void {
    this.options.wsHub.broadcast(service.workspaceId, 'service.status_changed', {
      serviceId: service.id,
      service,
    });
  }

  private async appendAudit(
    workspaceId: string,
    actor: ActorRef,
    action: string,
    targetId: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    await this.options.storage.repos.auditLogs.append({
      id: `audit_${crypto.randomUUID()}`,
      workspaceId,
      actor,
      action,
      targetType: 'service',
      targetId,
      detail,
      createdAt: new Date().toISOString(),
    });
  }

  private async resolveWorkspace(workspaceId: string): Promise<Workspace | null> {
    return (
      (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
      (await this.options.storage.repos.workspaces.getDefault())
    );
  }

  private redactText(text: string): string {
    return this.options.pluginManager ? this.options.pluginManager.redactText(text) : text;
  }
}
