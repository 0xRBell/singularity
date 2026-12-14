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

/**
 * Multiplexed WebSocket event hub with monotonic sequence numbers and bounded
 * in-memory replay buffer for reconnects (`?afterSeq=<n>`).
 */
export class WsHub {
  private seq = 0;
  private readonly bufferSize: number;
  private readonly buffer: BufferedEvent[] = [];
  private readonly clients = new Set<ConnectedClient>();
  private readonly onClientFrame?: (frame: WsClientFrame, ws: WebSocket) => void;

  constructor(options: WsHubOptions = {}) {
    this.bufferSize = Math.max(1, options.bufferSize ?? 2000);
    this.onClientFrame = options.onClientFrame;
  }

  get currentSeq(): number {
    return this.seq;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  broadcast<T>(workspaceId: string, type: WsEventType, payload: T): WsEventEnvelope<T> {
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
          this.safeSend(
            client,
            JSON.stringify({ type: 'pong', ts: new Date().toISOString() }),
          );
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
    for (const client of this.clients) {
      try {
        client.ws.close();
      } catch {
        // Ignore close errors during shutdown
      }
    }
    this.clients.clear();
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
