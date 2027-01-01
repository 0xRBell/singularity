import type { WebSocket } from 'ws';
import {
  WsClientFrameSchema,
  type ServiceLogEntry,
  type WsClientFrame,
  type WsEventEnvelope,
  type WsEventType,
} from '@singularity/contracts';

export interface WsHubOptions {
  /** Maximum number of events retained in the replay ring buffer. */
  bufferSize?: number;
  /**
   * Milliseconds to coalesce Bot/Agent token deltas before live fanout.
   * `0` sends each delta immediately. Defaults to 16.
   */
  deltaCoalesceMs?: number;
  /** Optional handler for non-ping client frames. */
  onClientFrame?: (frame: WsClientFrame, ws: WebSocket) => void;
}

interface ConnectedClient {
  ws: WebSocket;
  workspaceId: string;
  serviceLogSubscriptions: Set<string>;
}

interface BufferedEvent {
  seq: number;
  workspaceId: string;
  encoded: string;
}

interface PendingDelta {
  workspaceId: string;
  type: WsEventType;
  payload: Record<string, unknown>;
}

const TOKEN_DELTA_TYPES = new Set<WsEventType>(['turn.delta', 'code_session.turn_delta']);
const DEFAULT_DELTA_COALESCE_MS = 16;

function isTokenDeltaType(type: WsEventType): boolean {
  return TOKEN_DELTA_TYPES.has(type);
}

function asRecord(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  return payload as Record<string, unknown>;
}

function deltaCoalesceKey(
  workspaceId: string,
  type: WsEventType,
  payload: Record<string, unknown>,
): string | null {
  const messageId = payload.messageId;
  const turnId = payload.turnId;
  if (typeof messageId !== 'string' || typeof turnId !== 'string') return null;
  const channel = typeof payload.channel === 'string' ? payload.channel : 'content';
  if (type === 'turn.delta') {
    const conversationId = payload.conversationId;
    if (typeof conversationId !== 'string') return null;
    return `${workspaceId}|${type}|${conversationId}|${messageId}|${turnId}|${channel}`;
  }
  const codeSessionId = payload.codeSessionId;
  if (typeof codeSessionId !== 'string') return null;
  return `${workspaceId}|${type}|${codeSessionId}|${messageId}|${turnId}|${channel}`;
}

/**
 * Multiplexed WebSocket event hub with monotonic sequence numbers and bounded
 * in-memory replay buffer for reconnects (`?afterSeq=<n>`).
 */
export class WsHub {
  private seq = 0;
  private readonly bufferSize: number;
  private readonly deltaCoalesceMs: number;
  private readonly buffer: BufferedEvent[] = [];
  private readonly clients = new Set<ConnectedClient>();
  private readonly onClientFrame?: (frame: WsClientFrame, ws: WebSocket) => void;
  private readonly pendingDeltas = new Map<string, PendingDelta>();
  private readonly lastDeltaSeqByWorkspace = new Map<string, number>();
  private deltaFlushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: WsHubOptions = {}) {
    this.bufferSize = Math.max(1, options.bufferSize ?? 2000);
    this.deltaCoalesceMs = Math.max(0, options.deltaCoalesceMs ?? DEFAULT_DELTA_COALESCE_MS);
    this.onClientFrame = options.onClientFrame;
  }

  get currentSeq(): number {
    return this.seq;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  broadcast<T>(workspaceId: string, type: WsEventType, payload: T): WsEventEnvelope<T> {
    if (isTokenDeltaType(type)) {
      return this.broadcastTokenDelta(workspaceId, type, payload);
    }
    this.flushPendingDeltas();
    return this.broadcastBuffered(workspaceId, type, payload);
  }

  /**
   * Streams a service log entry to clients in the workspace that subscribed to
   * `serviceId` via `subscribe_service_logs`. Intentionally bypasses the global
   * replay ring buffer so high-volume service stdout never evicts turn/approval events.
   */
  broadcastServiceLog(
    workspaceId: string,
    serviceId: string,
    entry: ServiceLogEntry,
  ): WsEventEnvelope<{ serviceId: string; entry: ServiceLogEntry }> {
    this.flushPendingDeltas();
    this.seq += 1;
    const envelope: WsEventEnvelope<{ serviceId: string; entry: ServiceLogEntry }> = {
      seq: this.seq,
      ts: new Date().toISOString(),
      workspaceId,
      type: 'service.log_chunk',
      payload: { serviceId, entry },
    };

    const encoded = JSON.stringify(envelope);
    for (const client of this.clients) {
      if (client.workspaceId !== workspaceId) continue;
      if (!client.serviceLogSubscriptions.has(serviceId)) continue;
      this.safeSend(client, encoded);
    }

    return envelope;
  }

  handleConnection(ws: WebSocket, workspaceId: string, afterSeq?: number): void {
    const client: ConnectedClient = {
      ws,
      workspaceId,
      serviceLogSubscriptions: new Set(),
    };
    this.clients.add(client);

    ws.on('error', () => {
      this.clients.delete(client);
    });

    ws.on('close', () => {
      this.clients.delete(client);
    });

    if (afterSeq !== undefined && Number.isInteger(afterSeq) && afterSeq >= 0) {
      this.replaySince(client, afterSeq);
    }

    ws.on('message', (raw) => {
      try {
        const parsed = WsClientFrameSchema.safeParse(JSON.parse(raw.toString('utf8')));
        if (!parsed.success) return;
        if (parsed.data.type === 'ping') {
          this.safeSend(client, JSON.stringify({ type: 'pong', ts: new Date().toISOString() }));
          return;
        }
        if (parsed.data.type === 'subscribe_service_logs') {
          client.serviceLogSubscriptions.add(parsed.data.serviceId);
        } else if (parsed.data.type === 'unsubscribe_service_logs') {
          client.serviceLogSubscriptions.delete(parsed.data.serviceId);
        }
        this.onClientFrame?.(parsed.data, ws);
      } catch {
        // Ignore malformed client frames
      }
    });
  }

  closeAll(): void {
    this.flushPendingDeltas();
    for (const client of this.clients) {
      try {
        client.ws.close();
      } catch {
        // Ignore close errors during shutdown
      }
    }
    this.clients.clear();
  }

  private broadcastTokenDelta<T>(
    workspaceId: string,
    type: WsEventType,
    payload: T,
  ): WsEventEnvelope<T> {
    const record = asRecord(payload);
    const key = record ? deltaCoalesceKey(workspaceId, type, record) : null;
    if (!record || !key || typeof record.delta !== 'string') {
      this.flushPendingDeltas();
      return this.sendLiveDelta(workspaceId, type, payload);
    }

    const pending = this.pendingDeltas.get(key);
    if (pending && typeof pending.payload.delta === 'string') {
      pending.payload = {
        ...pending.payload,
        delta: `${pending.payload.delta}${record.delta}`,
      };
    } else {
      this.pendingDeltas.set(key, {
        workspaceId,
        type,
        payload: { ...record },
      });
    }

    if (this.deltaCoalesceMs === 0) {
      this.flushPendingDeltas();
    } else {
      this.scheduleDeltaFlush();
    }

    // Sequence numbers are assigned at flush so coalesced tokens share one live event.
    return {
      seq: this.seq,
      ts: new Date().toISOString(),
      workspaceId,
      type,
      payload,
    };
  }

  private scheduleDeltaFlush(): void {
    if (this.deltaFlushTimer) return;
    this.deltaFlushTimer = setTimeout(() => {
      this.deltaFlushTimer = null;
      this.flushPendingDeltas();
    }, this.deltaCoalesceMs);
    this.deltaFlushTimer.unref?.();
  }

  private flushPendingDeltas(): void {
    if (this.deltaFlushTimer) {
      clearTimeout(this.deltaFlushTimer);
      this.deltaFlushTimer = null;
    }
    if (this.pendingDeltas.size === 0) return;
    const pending = [...this.pendingDeltas.values()];
    this.pendingDeltas.clear();
    for (const entry of pending) {
      this.sendLiveDelta(entry.workspaceId, entry.type, entry.payload);
    }
  }

  private sendLiveDelta<T>(workspaceId: string, type: WsEventType, payload: T): WsEventEnvelope<T> {
    this.seq += 1;
    const envelope: WsEventEnvelope<T> = {
      seq: this.seq,
      ts: new Date().toISOString(),
      workspaceId,
      type,
      payload,
    };
    this.lastDeltaSeqByWorkspace.set(workspaceId, envelope.seq);
    const encoded = JSON.stringify(envelope);
    for (const client of this.clients) {
      if (client.workspaceId !== workspaceId) continue;
      this.safeSend(client, encoded);
    }
    return envelope;
  }

  private broadcastBuffered<T>(
    workspaceId: string,
    type: WsEventType,
    payload: T,
  ): WsEventEnvelope<T> {
    this.seq += 1;
    const envelope: WsEventEnvelope<T> = {
      seq: this.seq,
      ts: new Date().toISOString(),
      workspaceId,
      type,
      payload,
    };

    // Serialize immediately so replay buffer entries are immutable snapshots
    const encoded = JSON.stringify(envelope);
    this.buffer.push({
      seq: envelope.seq,
      workspaceId,
      encoded,
    });
    if (this.buffer.length > this.bufferSize) {
      this.buffer.shift();
    }

    for (const client of this.clients) {
      if (client.workspaceId !== workspaceId) continue;
      this.safeSend(client, encoded);
    }

    return envelope;
  }

  private safeSend(client: ConnectedClient, data: string): void {
    if (client.ws.readyState !== client.ws.OPEN) {
      return;
    }
    try {
      client.ws.send(data);
    } catch {
      this.clients.delete(client);
    }
  }

  private replaySince(client: ConnectedClient, afterSeq: number): void {
    this.flushPendingDeltas();

    // If the client's sequence is ahead of our current sequence (e.g. daemon restarted),
    // instruct it to resync cleanly.
    if (afterSeq > this.seq) {
      this.safeSend(
        client,
        JSON.stringify({
          type: 'resync_required',
          reason: 'sequence_reset',
          latestSeq: this.seq,
        }),
      );
      return;
    }

    if (afterSeq === this.seq) {
      return;
    }

    const lastDeltaSeq = this.lastDeltaSeqByWorkspace.get(client.workspaceId) ?? 0;
    if (afterSeq < lastDeltaSeq) {
      this.safeSend(
        client,
        JSON.stringify({
          type: 'resync_required',
          reason: 'replay_buffer_overflow',
          latestSeq: this.seq,
        }),
      );
      return;
    }

    const earliestBufferedSeq = this.buffer[0]?.seq ?? this.seq + 1;
    if (afterSeq + 1 < earliestBufferedSeq) {
      this.safeSend(
        client,
        JSON.stringify({
          type: 'resync_required',
          reason: 'replay_buffer_overflow',
          latestSeq: this.seq,
        }),
      );
      return;
    }

    for (const entry of this.buffer) {
      if (entry.workspaceId !== client.workspaceId) continue;
      if (entry.seq <= afterSeq) continue;
      this.safeSend(client, entry.encoded);
    }
  }
}
