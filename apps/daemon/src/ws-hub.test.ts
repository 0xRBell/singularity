import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { WsHub } from './ws-hub.js';

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: string[] = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }
}

describe('WsHub', () => {
  it('assigns monotonic seqs, isolates workspaces, and replays immutable snapshots', () => {
    const hub = new WsHub({ bufferSize: 10, deltaCoalesceMs: 0 });
    const payload = { nested: 'v1' };
    hub.broadcast('ws-a', 'turn.completed', payload);
    // Mutating payload after broadcast must not affect replay buffer
    payload.nested = 'mutated';
    hub.broadcast('ws-b', 'turn.completed', { nested: 'other-ws' });
    hub.broadcast('ws-a', 'message.created', { done: true });

    const clientA = new FakeSocket();
    hub.handleConnection(clientA as unknown as WebSocket, 'ws-a', 0);

    expect(clientA.sent).toHaveLength(2);
    const first = JSON.parse(clientA.sent[0]!) as { seq: number; payload: { nested: string } };
    const second = JSON.parse(clientA.sent[1]!) as { seq: number; type: string };
    expect(first.seq).toBe(1);
    expect(first.payload.nested).toBe('v1');
    expect(second.seq).toBe(3);
    expect(second.type).toBe('message.created');
  });

  it('sends resync_required on replay buffer overflow and on sequence reset after daemon restart', () => {
    const hub = new WsHub({ bufferSize: 2, deltaCoalesceMs: 0 });
    hub.broadcast('ws-a', 'turn.completed', { i: 1 });
    hub.broadcast('ws-a', 'turn.completed', { i: 2 });
    hub.broadcast('ws-a', 'turn.completed', { i: 3 });

    // Missed seq 1 (evicted from bufferSize=2) -> overflow
    const overflowSocket = new FakeSocket();
    hub.handleConnection(overflowSocket as unknown as WebSocket, 'ws-a', 0);
    expect(overflowSocket.sent).toHaveLength(1);
    expect(JSON.parse(overflowSocket.sent[0]!)).toEqual({
      type: 'resync_required',
      reason: 'replay_buffer_overflow',
      latestSeq: 3,
    });

    // Client has seq 50 from before daemon restart -> sequence_reset
    const resetSocket = new FakeSocket();
    hub.handleConnection(resetSocket as unknown as WebSocket, 'ws-a', 50);
    expect(resetSocket.sent).toHaveLength(1);
    expect(JSON.parse(resetSocket.sent[0]!)).toEqual({
      type: 'resync_required',
      reason: 'sequence_reset',
      latestSeq: 3,
    });
  });

  it('responds to ping frames and removes clients on error/close', () => {
    const hub = new WsHub();
    const sock = new FakeSocket();
    hub.handleConnection(sock as unknown as WebSocket, 'ws-a');
    expect(hub.clientCount).toBe(1);

    sock.emit('message', Buffer.from(JSON.stringify({ type: 'ping' })));
    expect(sock.sent).toHaveLength(1);
    expect((JSON.parse(sock.sent[0]!) as { type: string }).type).toBe('pong');

    // Malformed frame ignored safely
    sock.emit('message', Buffer.from('not-json'));
    expect(sock.sent).toHaveLength(1);

    sock.emit('error', new Error('boom'));
    expect(hub.clientCount).toBe(0);
  });

  it('coalesces token deltas, keeps them out of the replay ring, and resyncs missed deltas', () => {
    const hub = new WsHub({ bufferSize: 10, deltaCoalesceMs: 50 });
    const live = new FakeSocket();
    hub.handleConnection(live as unknown as WebSocket, 'ws-a');

    hub.broadcast('ws-a', 'turn.started', { turnId: 't1' });
    hub.broadcast('ws-a', 'turn.delta', {
      conversationId: 'c1',
      messageId: 'm1',
      turnId: 't1',
      delta: 'Hel',
    });
    hub.broadcast('ws-a', 'turn.delta', {
      conversationId: 'c1',
      messageId: 'm1',
      turnId: 't1',
      delta: 'lo',
    });
    hub.broadcast('ws-a', 'turn.completed', { turnId: 't1' });

    const liveTypes = live.sent.map(
      (raw) => JSON.parse(raw) as { type: string; payload: { delta?: string } },
    );
    expect(liveTypes.map((event) => event.type)).toEqual([
      'turn.started',
      'turn.delta',
      'turn.completed',
    ]);
    expect(liveTypes[1]?.payload.delta).toBe('Hello');

    const replay = new FakeSocket();
    hub.handleConnection(replay as unknown as WebSocket, 'ws-a', 1);
    expect(replay.sent).toHaveLength(1);
    expect(JSON.parse(replay.sent[0]!)).toMatchObject({
      type: 'resync_required',
      reason: 'replay_buffer_overflow',
    });

    const caughtUp = new FakeSocket();
    hub.handleConnection(caughtUp as unknown as WebSocket, 'ws-a', hub.currentSeq);
    expect(caughtUp.sent).toHaveLength(0);
  });

  it('does not evict buffered turn events when many token deltas are broadcast', () => {
    const hub = new WsHub({ bufferSize: 2, deltaCoalesceMs: 0 });
    hub.broadcast('ws-a', 'turn.started', { turnId: 't1' });
    for (let i = 0; i < 20; i += 1) {
      hub.broadcast('ws-a', 'turn.delta', {
        conversationId: 'c1',
        messageId: 'm1',
        turnId: 't1',
        delta: 'x',
      });
    }
    hub.broadcast('ws-a', 'approval.created', { id: 'appr_1' });

    const caughtUpAfterStart = new FakeSocket();
    hub.handleConnection(caughtUpAfterStart as unknown as WebSocket, 'ws-a', 1);
    expect(JSON.parse(caughtUpAfterStart.sent[0]!)).toMatchObject({
      type: 'resync_required',
      reason: 'replay_buffer_overflow',
    });

    const afterDeltas = new FakeSocket();
    hub.handleConnection(afterDeltas as unknown as WebSocket, 'ws-a', hub.currentSeq - 1);
    expect(afterDeltas.sent).toHaveLength(1);
    expect(JSON.parse(afterDeltas.sent[0]!)).toMatchObject({
      type: 'approval.created',
      payload: { id: 'appr_1' },
    });
  });
});
