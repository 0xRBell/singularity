import type {
  ProviderProfile,
  SessionContextType,
  SessionPointer,
} from '@singularity/contracts';
import type {
  AcpSessionHandle,
  ProviderDriver,
  SpawnSessionParams,
} from './driver.js';
import type { AcpTurnEvent, PermissionRequest, PermissionResolution } from './events.js';

export const DEFAULT_SESSION_IDLE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_REAP_INTERVAL_MS = 60 * 1000;

export function makeSessionKey(
  workspaceId: string,
  botId: string,
  contextType: SessionContextType,
  contextId: string,
): string {
  return `${workspaceId}:${botId}:${contextType}:${contextId}`;
}

export interface PooledSessionEntry {
  key: string;
  workspaceId: string;
  botId: string;
  contextType: SessionContextType;
  contextId: string;
  providerProfileId: string;
  providerProfileName: string;
  acpSessionId: string;
  handle: AcpSessionHandle;
  lastActiveAt: number;
  busy: boolean;
  currentTurnSink?: (event: AcpTurnEvent) => void;
  currentPermissionSink?: (
    request: PermissionRequest,
  ) => Promise<PermissionResolution>;
}

export interface SessionPoolOptions {
  idleTtlMs?: number;
  reapIntervalMs?: number;
  now?: () => number;
  onPark?: (entry: PooledSessionEntry) => Promise<void> | void;
}

export interface AcquireSessionParams {
  workspaceId: string;
  botId: string;
  contextType: SessionContextType;
  contextId: string;
  profile: ProviderProfile;
  driver: ProviderDriver;
  existingPointer?: SessionPointer | null;
  buildSpawnParams: (sinks: {
    onEvent: (event: AcpTurnEvent) => void;
    onPermissionRequest: (request: PermissionRequest) => Promise<PermissionResolution>;
  }) => SpawnSessionParams;
  onEvent: (event: AcpTurnEvent) => void;
  onPermissionRequest: (request: PermissionRequest) => Promise<PermissionResolution>;
}

export interface AcquireSessionResult {
  key: string;
  entry: PooledSessionEntry;
  handle: AcpSessionHandle;
  reused: boolean;
  rehydrated: boolean;
  needsHandoffContext: boolean;
  handoffFromProfileId?: string | null;
  handoffFromProfileName?: string | null;
}

export interface SpawnEphemeralSessionParams {
  driver: ProviderDriver;
  spawnParams: SpawnSessionParams;
}

/**
 * Manages warm ACP subprocess sessions with idle TTL reaping, lazy session/load
 * rehydration, and clean provider profile switching.
 */
export class SessionPool {
  private readonly entries = new Map<string, PooledSessionEntry>();
  private readonly idleTtlMs: number;
  private readonly reapIntervalMs: number;
  private readonly now: () => number;
  private readonly onPark?: (entry: PooledSessionEntry) => Promise<void> | void;
  private reaperTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: SessionPoolOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS;
    this.reapIntervalMs = options.reapIntervalMs ?? DEFAULT_REAP_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());
    this.onPark = options.onPark;
  }

  public get size(): number {
    return this.entries.size;
  }

  public get(key: string): PooledSessionEntry | undefined {
    return this.entries.get(key);
  }

  public listEntries(): PooledSessionEntry[] {
    return Array.from(this.entries.values());
  }

  public startReaper(): void {
    if (this.reaperTimer || this.reapIntervalMs <= 0) return;
    this.reaperTimer = setInterval(() => {
      void this.reapIdle();
    }, this.reapIntervalMs);
    this.reaperTimer.unref?.();
  }

  public stopReaper(): void {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
  }

  public markBusy(key: string): void {
    const entry = this.entries.get(key);
    if (entry) {
      entry.busy = true;
      entry.lastActiveAt = this.now();
    }
  }

  public markIdle(key: string): void {
    const entry = this.entries.get(key);
    if (entry) {
      entry.busy = false;
      entry.currentTurnSink = undefined;
      entry.currentPermissionSink = undefined;
      entry.lastActiveAt = this.now();
    }
  }

  public async acquire(params: AcquireSessionParams): Promise<AcquireSessionResult> {
    const key = makeSessionKey(
      params.workspaceId,
      params.botId,
      params.contextType,
      params.contextId,
    );

    const existingWarm = this.entries.get(key);
    if (existingWarm && existingWarm.handle.isAlive && !existingWarm.handle.isAlive()) {
      this.entries.delete(key);
      try {
        await existingWarm.handle.close();
      } catch {
        // Ignore close errors on dead handle
      }
    }

    const liveWarm = this.entries.get(key);
    if (liveWarm && liveWarm.providerProfileId === params.profile.id) {
      liveWarm.busy = true;
      liveWarm.currentTurnSink = params.onEvent;
      liveWarm.currentPermissionSink = params.onPermissionRequest;
      liveWarm.lastActiveAt = this.now();
      return {
        key,
        entry: liveWarm,
        handle: liveWarm.handle,
        reused: true,
        rehydrated: false,
        needsHandoffContext: false,
      };
    }

    let handoffFromProfileId: string | null | undefined;
    let handoffFromProfileName: string | null | undefined;

    if (liveWarm && liveWarm.providerProfileId !== params.profile.id) {
      handoffFromProfileId = liveWarm.providerProfileId;
      handoffFromProfileName = liveWarm.providerProfileName;
      this.entries.delete(key);
      try {
        await this.onPark?.(liveWarm);
      } catch {
        // Best-effort park notification
      }
      try {
        await liveWarm.handle.close();
      } catch {
        // Ignore close errors on handoff
      }
    }

    if (
      handoffFromProfileId === undefined &&
      params.existingPointer &&
      params.existingPointer.providerProfileId !== params.profile.id
    ) {
      handoffFromProfileId = params.existingPointer.providerProfileId;
    }

    const entry: PooledSessionEntry = {
      key,
      workspaceId: params.workspaceId,
      botId: params.botId,
      contextType: params.contextType,
      contextId: params.contextId,
      providerProfileId: params.profile.id,
      providerProfileName: params.profile.name,
      acpSessionId: '',
      handle: null as unknown as AcpSessionHandle,
      lastActiveAt: this.now(),
      busy: true,
      currentTurnSink: params.onEvent,
      currentPermissionSink: params.onPermissionRequest,
    };

    const spawnParams = params.buildSpawnParams({
      onEvent: (event) => entry.currentTurnSink?.(event),
      onPermissionRequest: async (request) => {
        if (entry.currentPermissionSink) {
          return entry.currentPermissionSink(request);
        }
        return { decision: 'deny' };
      },
    });

    let handle: AcpSessionHandle;
    let rehydrated = false;
    let needsHandoffContext = handoffFromProfileId !== undefined;

    if (
      !needsHandoffContext &&
      params.existingPointer?.acpSessionId &&
      params.existingPointer.providerProfileId === params.profile.id &&
      params.profile.capabilities.supportsLoadSession
    ) {
      try {
        handle = await params.driver.resumeSession({
          ...spawnParams,
          acpSessionId: params.existingPointer.acpSessionId,
        });
        rehydrated = true;
      } catch {
        // Seamless fallback to fresh session + deterministic Session Handoff context pack
        needsHandoffContext = true;
        handle = await params.driver.spawnSession(spawnParams);
      }
    } else {
      if (params.existingPointer && !liveWarm) {
        needsHandoffContext = true;
      }
      handle = await params.driver.spawnSession(spawnParams);
    }

    entry.handle = handle;
    entry.acpSessionId = handle.acpSessionId;
    entry.lastActiveAt = this.now();
    this.entries.set(key, entry);

    return {
      key,
      entry,
      handle,
      reused: false,
      rehydrated,
      needsHandoffContext,
      handoffFromProfileId,
      handoffFromProfileName,
    };
  }

  /**
   * Spawns a one-shot ephemeral ACP session directly via the driver without
   * inserting it into the persistent pool or touching any pooled session key.
   * Callers are responsible for closing the returned handle in a `finally` block.
   */
  public async spawnEphemeral(
    params: SpawnEphemeralSessionParams,
  ): Promise<AcpSessionHandle> {
    return params.driver.spawnSession(params.spawnParams);
  }

  /**
   * Runs `fn` inside a one-shot ephemeral ACP session and guarantees `handle.close()`
   * runs in `finally` without touching the persistent pool.
   */
  public async withEphemeralSession<T>(
    params: SpawnEphemeralSessionParams,
    fn: (handle: AcpSessionHandle) => Promise<T>,
  ): Promise<T> {
    const handle = await this.spawnEphemeral(params);
    try {
      return await fn(handle);
    } finally {
      try {
        await handle.close();
      } catch {
        // Ignore close errors on ephemeral handle
      }
    }
  }

  public async reapIdle(nowMs?: number): Promise<PooledSessionEntry[]> {
    const current = nowMs ?? this.now();
    const reaped: PooledSessionEntry[] = [];

    for (const entry of Array.from(this.entries.values())) {
      if (entry.busy) continue;
      if (current - entry.lastActiveAt < this.idleTtlMs) continue;

      this.entries.delete(entry.key);
      reaped.push(entry);
      try {
        await this.onPark?.(entry);
      } catch {
        // Ignore park callback errors
      }
      try {
        await entry.handle.close();
      } catch {
        // Ignore close errors
      }
    }

    return reaped;
  }

  public async evict(key: string): Promise<boolean> {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    try {
      await entry.handle.close();
    } catch {
      // Ignore close errors
    }
    return true;
  }

  public async evictIdle(): Promise<number> {
    const idle = Array.from(this.entries.values()).filter((e) => !e.busy);
    for (const entry of idle) {
      this.entries.delete(entry.key);
      try {
        await this.onPark?.(entry);
      } catch {
        // Ignore park callback errors
      }
      try {
        await entry.handle.close();
      } catch {
        // Ignore close errors
      }
    }
    return idle.length;
  }

  public async evictByBot(botId: string): Promise<number> {
    const matching = Array.from(this.entries.values()).filter((e) => e.botId === botId);
    for (const entry of matching) {
      this.entries.delete(entry.key);
      try {
        await entry.handle.close();
      } catch {
        // Ignore close errors
      }
    }
    return matching.length;
  }

  public async closeAll(): Promise<void> {
    this.stopReaper();
    const all = Array.from(this.entries.values());
    this.entries.clear();
    await Promise.all(
      all.map(async (entry) => {
        try {
          await this.onPark?.(entry);
        } catch {
          // Ignore park callback errors
        }
        try {
          await entry.handle.close();
        } catch {
          // Ignore close errors
        }
      }),
    );
  }
}
