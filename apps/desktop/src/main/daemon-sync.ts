import WebSocket from 'ws';
import type { TrayServiceSummary, TrayStateSnapshot } from './tray-model';

export interface MainWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'open', listener: () => void): this;
  on(event: 'message', listener: (data: unknown) => void): this;
  on(event: 'close', listener: (code?: number, reason?: unknown) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
}

export interface DaemonSyncClientOptions {
  baseUrl: string;
  readToken: () => string | null;
  onStateChange: (patch: Partial<TrayStateSnapshot>) => void;
  onKeepDaemonOnQuitChange?: (keep: boolean) => void;
  onAuthRotated?: () => void;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string, headers: Record<string, string>) => MainWebSocketLike;
  heartbeatIntervalMs?: number;
  reconnectBaseDelayMs?: number;
}

export interface DaemonTrayState {
  pendingApprovalIds: Set<string>;
  routines: Map<string, { id: string; enabled: boolean }>;
  services: Map<string, TrayServiceSummary>;
  keepDaemonOnQuit: boolean;
}

export interface StopAllResult {
  ok: boolean;
  cancelledCount: number;
  stoppedBotTurns?: number;
  stoppedCodeSessionTurns?: number;
}

const WS_READY_STATE_OPEN = 1;
const MAX_TRAY_SERVICES = 8;
const MAX_RECONNECT_DELAY_MS = 15_000;

export function createDaemonTrayState(): DaemonTrayState {
  return {
    pendingApprovalIds: new Set(),
    routines: new Map(),
    services: new Map(),
    keepDaemonOnQuit: true,
  };
}

export function normalizeServiceSummary(raw: unknown): TrayServiceSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || obj.id.length === 0) return null;
  const status =
    obj.runtimeStatus === 'running' ||
    obj.runtimeStatus === 'starting' ||
    obj.runtimeStatus === 'crashed'
      ? obj.runtimeStatus
      : 'stopped';
  return {
    id: obj.id,
    name: typeof obj.name === 'string' && obj.name.length > 0 ? obj.name : 'Service',
    runtimeStatus: status,
    assignedPort: typeof obj.assignedPort === 'number' ? obj.assignedPort : null,
  };
}

export function computeTrayStatePatch(
  state: DaemonTrayState,
  daemonOnline: boolean,
): Partial<TrayStateSnapshot> {
  let enabledRoutines = 0;
  for (const routine of state.routines.values()) {
    if (routine.enabled) enabledRoutines += 1;
  }

  let runningServices = 0;
  let crashedServices = 0;
  const allServices: TrayServiceSummary[] = [];
  for (const svc of state.services.values()) {
    allServices.push(svc);
    if (svc.runtimeStatus === 'running') runningServices += 1;
    else if (svc.runtimeStatus === 'crashed') crashedServices += 1;
  }

  return {
    daemonOnline,
    pendingApprovals: state.pendingApprovalIds.size,
    enabledRoutines,
    totalRoutines: state.routines.size,
    runningServices,
    crashedServices,
    totalServices: allServices.length,
    keepDaemonOnQuit: state.keepDaemonOnQuit,
    services: allServices.slice(0, MAX_TRAY_SERVICES),
  };
}

export function applyDaemonWsEvent(
  state: DaemonTrayState,
  type: string,
  payload: unknown,
): { changed: boolean; keepDaemonOnQuit?: boolean } {
  if (!payload || typeof payload !== 'object') {
    return { changed: false };
  }
  const obj = payload as Record<string, unknown>;

  switch (type) {
    case 'approval.created': {
      const approval = obj.approval as Record<string, unknown> | undefined;
      if (!approval || typeof approval.id !== 'string') return { changed: false };
      const status = typeof approval.status === 'string' ? approval.status : 'pending';
      if (status === 'pending') {
        state.pendingApprovalIds.add(approval.id);
      } else {
        state.pendingApprovalIds.delete(approval.id);
      }
      return { changed: true };
    }
    case 'approval.resolved': {
      const approval = obj.approval as Record<string, unknown> | undefined;
      if (!approval || typeof approval.id !== 'string') return { changed: false };
      if (approval.status === 'pending') {
        state.pendingApprovalIds.add(approval.id);
      } else {
        state.pendingApprovalIds.delete(approval.id);
      }
      return { changed: true };
    }
    case 'routine.upserted': {
      const routine = obj.routine as Record<string, unknown> | undefined;
      if (!routine || typeof routine.id !== 'string') return { changed: false };
      state.routines.set(routine.id, {
        id: routine.id,
        enabled: Boolean(routine.enabled),
      });
      return { changed: true };
    }
    case 'routine.deleted': {
      const routineId = obj.routineId;
      if (typeof routineId !== 'string') return { changed: false };
      return { changed: state.routines.delete(routineId) };
    }
    case 'service.status_changed': {
      const summary = normalizeServiceSummary(obj.service);
      if (!summary) return { changed: false };
      state.services.set(summary.id, summary);
      return { changed: true };
    }
    case 'workspace.settings_updated': {
      const workspace = obj.workspace as Record<string, unknown> | undefined;
      const settings = workspace?.settings as Record<string, unknown> | undefined;
      if (typeof settings?.keepDaemonOnQuit === 'boolean') {
        state.keepDaemonOnQuit = settings.keepDaemonOnQuit;
        return { changed: true, keepDaemonOnQuit: settings.keepDaemonOnQuit };
      }
      return { changed: false };
    }
    default:
      return { changed: false };
  }
}

function decodeWsMessage(raw: unknown): string | null {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (Array.isArray(raw)) {
    const buffers = raw.filter((chunk): chunk is Buffer => Buffer.isBuffer(chunk));
    if (buffers.length === raw.length) {
      return Buffer.concat(buffers).toString('utf8');
    }
  }
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(raw).toString('utf8');
  }
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  }
  return null;
}

function extractList<T>(data: unknown, key: string): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === 'object') {
    const nested = (data as Record<string, unknown>)[key];
    if (Array.isArray(nested)) return nested as T[];
  }
  return [];
}

function defaultWebSocketFactory(url: string, headers: Record<string, string>): MainWebSocketLike {
  return new WebSocket(url, { headers }) as unknown as MainWebSocketLike;
}

/**
 * Direct main-process HTTP + WebSocket client that keeps Electron's tray state
 * and daemon lifecycle preferences synchronized with `apps/daemon` even when no
 * BrowserWindow is open.
 */
export class DaemonSyncClient {
  private readonly baseUrl: string;
  private readonly readToken: () => string | null;
  private readonly onStateChange: (patch: Partial<TrayStateSnapshot>) => void;
  private readonly onKeepDaemonOnQuitChange?: (keep: boolean) => void;
  private readonly onAuthRotated?: () => void;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (
    url: string,
    headers: Record<string, string>,
  ) => MainWebSocketLike;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectBaseDelayMs: number;

  private readonly state: DaemonTrayState = createDaemonTrayState();
  private ws: MainWebSocketLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private hasHydrated = false;
  private wasDisconnected = false;
  private reconnectAttempt = 0;
  private lastSeq = 0;
  private lastSyncedToken: string | null = null;
  private sawAuthFailure = false;

  constructor(options: DaemonSyncClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.readToken = options.readToken;
    this.onStateChange = options.onStateChange;
    this.onKeepDaemonOnQuitChange = options.onKeepDaemonOnQuitChange;
    this.onAuthRotated = options.onAuthRotated;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25_000;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1_000;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.wasDisconnected = false;
    void this.hydrate();
    this.connectWs();
  }

  stop(): void {
    this.started = false;
    this.clearTimers();
    this.teardownWs();
  }

  async refreshNow(): Promise<boolean> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    if (this.started) {
      this.wasDisconnected = false;
      this.connectWs();
    }
    return this.hydrate();
  }

  async hydrate(): Promise<boolean> {
    const token = this.readToken();
    if (!token) return false;

    const headers = { Authorization: `Bearer ${token}` };

    try {
      const [approvalsRes, routinesRes, servicesRes, workspaceRes] = await Promise.all([
        this.fetchImpl(`${this.baseUrl}/api/v1/approvals?status=pending`, { headers }),
        this.fetchImpl(`${this.baseUrl}/api/v1/routines`, { headers }),
        this.fetchImpl(`${this.baseUrl}/api/v1/services`, { headers }),
        this.fetchImpl(`${this.baseUrl}/api/v1/system/workspace`, { headers }),
      ]);

      if (
        approvalsRes.status === 401 ||
        routinesRes.status === 401 ||
        servicesRes.status === 401 ||
        workspaceRes.status === 401
      ) {
        this.sawAuthFailure = true;
        return false;
      }

      if (!approvalsRes.ok || !routinesRes.ok || !servicesRes.ok) {
        return false;
      }

      const [approvalsJson, routinesJson, servicesJson] = await Promise.all([
        approvalsRes.json(),
        routinesRes.json(),
        servicesRes.json(),
      ]);

      const nextApprovalIds = new Set<string>();
      for (const item of extractList<Record<string, unknown>>(approvalsJson, 'approvals')) {
        if (
          typeof item?.id === 'string' &&
          (item.status === undefined || item.status === 'pending')
        ) {
          nextApprovalIds.add(item.id);
        }
      }

      const nextRoutines = new Map<string, { id: string; enabled: boolean }>();
      for (const item of extractList<Record<string, unknown>>(routinesJson, 'routines')) {
        if (typeof item?.id === 'string') {
          nextRoutines.set(item.id, { id: item.id, enabled: Boolean(item.enabled) });
        }
      }

      const nextServices = new Map<string, TrayServiceSummary>();
      for (const item of extractList<unknown>(servicesJson, 'services')) {
        const normalized = normalizeServiceSummary(item);
        if (normalized) {
          nextServices.set(normalized.id, normalized);
        }
      }

      this.state.pendingApprovalIds = nextApprovalIds;
      this.state.routines = nextRoutines;
      this.state.services = nextServices;

      if (workspaceRes.ok) {
        try {
          const workspaceJson = (await workspaceRes.json()) as {
            settings?: { keepDaemonOnQuit?: unknown };
          };
          if (typeof workspaceJson?.settings?.keepDaemonOnQuit === 'boolean') {
            this.state.keepDaemonOnQuit = workspaceJson.settings.keepDaemonOnQuit;
            this.onKeepDaemonOnQuitChange?.(this.state.keepDaemonOnQuit);
          }
        } catch {
          // Ignore malformed workspace payload while keeping tray online
        }
      }
      // Note: 404 from /api/v1/system/workspace means onboarding has not initialized a workspace yet.

      this.hasHydrated = true;
      this.notifyAuthIfRotated(token);
      this.onStateChange(computeTrayStatePatch(this.state, true));
      return true;
    } catch {
      return false;
    }
  }

  async stopAll(): Promise<StopAllResult> {
    const token = this.readToken();
    if (!token) {
      return { ok: false, cancelledCount: 0 };
    }

    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/v1/system/stop-all`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 401) {
        this.sawAuthFailure = true;
        return { ok: false, cancelledCount: 0 };
      }
      if (!res.ok) {
        return { ok: false, cancelledCount: 0 };
      }
      const data = (await res.json()) as Partial<StopAllResult>;
      return {
        ok: true,
        cancelledCount: typeof data.cancelledCount === 'number' ? data.cancelledCount : 0,
        ...(typeof data.stoppedBotTurns === 'number'
          ? { stoppedBotTurns: data.stoppedBotTurns }
          : {}),
        ...(typeof data.stoppedCodeSessionTurns === 'number'
          ? { stoppedCodeSessionTurns: data.stoppedCodeSessionTurns }
          : {}),
      };
    } catch {
      return { ok: false, cancelledCount: 0 };
    }
  }

  private buildWsUrl(): string {
    const url = new URL('/api/v1/ws', `${this.baseUrl}/`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    if (this.lastSeq > 0) {
      url.searchParams.set('afterSeq', String(this.lastSeq));
    }
    return url.toString();
  }

  private notifyAuthIfRotated(token: string): boolean {
    const tokenRotated = this.lastSyncedToken !== null && token !== this.lastSyncedToken;
    if (tokenRotated || this.sawAuthFailure) {
      this.sawAuthFailure = false;
      this.lastSyncedToken = token;
      this.onAuthRotated?.();
      return true;
    }
    if (this.lastSyncedToken === null) {
      this.lastSyncedToken = token;
    }
    return false;
  }

  private connectWs(): void {
    if (!this.started) return;
    this.teardownWs();

    const token = this.readToken();
    if (!token) {
      this.scheduleReconnect();
      return;
    }

    let ws: MainWebSocketLike;
    try {
      ws = this.webSocketFactory(this.buildWsUrl(), {
        Authorization: `Bearer ${token}`,
      });
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;

    ws.on('open', () => {
      if (this.ws !== ws || !this.started) return;
      this.reconnectAttempt = 0;
      this.startHeartbeat(ws);

      const rotated = this.notifyAuthIfRotated(token);
      if (this.wasDisconnected || rotated || !this.hasHydrated) {
        this.wasDisconnected = false;
        void this.hydrate();
      }
    });

    ws.on('message', (raw) => {
      if (this.ws !== ws || !this.started) return;
      const text = decodeWsMessage(raw);
      if (!text) return;

      let parsed: Record<string, unknown>;
      try {
        const value: unknown = JSON.parse(text);
        if (!value || typeof value !== 'object') return;
        parsed = value as Record<string, unknown>;
      } catch {
        return;
      }

      if (parsed.type === 'pong') {
        return;
      }

      if (parsed.type === 'resync_required') {
        this.lastSeq =
          typeof parsed.latestSeq === 'number' &&
          Number.isInteger(parsed.latestSeq) &&
          parsed.latestSeq >= 0
            ? parsed.latestSeq
            : 0;
        void this.hydrate();
        return;
      }

      if (typeof parsed.type !== 'string') return;

      let sequenceReset = false;
      if (typeof parsed.seq === 'number' && Number.isInteger(parsed.seq) && parsed.seq >= 1) {
        if (this.lastSeq > 0 && parsed.seq < this.lastSeq) {
          sequenceReset = true;
          this.lastSeq = parsed.seq;
        } else if (parsed.seq > this.lastSeq) {
          this.lastSeq = parsed.seq;
        }
      }

      const applied = applyDaemonWsEvent(this.state, parsed.type, parsed.payload);
      if (applied.keepDaemonOnQuit !== undefined) {
        this.onKeepDaemonOnQuitChange?.(applied.keepDaemonOnQuit);
      }
      if (applied.changed) {
        this.onStateChange(computeTrayStatePatch(this.state, true));
      }
      if (sequenceReset) {
        void this.hydrate();
      }
    });

    ws.on('error', (err) => {
      if (this.ws !== ws) return;
      if (/\b401\b|unauthorized/i.test(err.message)) {
        this.sawAuthFailure = true;
      }
    });

    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.stopHeartbeat();
      this.ws = null;
      if (!this.started) return;
      this.wasDisconnected = true;
      this.onStateChange({ daemonOnline: false });
      this.scheduleReconnect();
    });
  }

  private startHeartbeat(ws: MainWebSocketLike): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WS_READY_STATE_OPEN) return;
      try {
        ws.send(JSON.stringify({ type: 'ping' }));
      } catch {
        // Ignore send errors; close handler drives reconnect
      }
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.started || this.reconnectTimer) return;
    const delay = Math.min(
      this.reconnectBaseDelayMs * 2 ** this.reconnectAttempt,
      MAX_RECONNECT_DELAY_MS,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.started) return;
      this.connectWs();
    }, delay);
  }

  private clearTimers(): void {
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private teardownWs(): void {
    this.stopHeartbeat();
    const current = this.ws;
    this.ws = null;
    if (current) {
      try {
        current.close();
      } catch {
        // Ignore close failures on teardown
      }
    }
  }
}
