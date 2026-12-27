import type { WsEventEnvelope } from '../packages/contracts/src/index.ts';

export async function connectWs(
  url: string,
): Promise<{ ws: WebSocket; events: WsEventEnvelope[] }> {
  const events: WsEventEnvelope[] = [];
  const ws = new WebSocket(url);
  ws.addEventListener('message', (event) => {
    const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
    if (typeof parsed.seq === 'number') {
      events.push(parsed as unknown as WsEventEnvelope);
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error(`WebSocket failed: ${url}`)), {
      once: true,
    });
  });
  return { ws, events };
}

export function waitForWsEvent(
  events: WsEventEnvelope[],
  predicate: (event: WsEventEnvelope) => boolean,
  timeoutMs: number,
): Promise<WsEventEnvelope> {
  const existing = events.find(predicate);
  if (existing) return Promise.resolve(existing);

  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const match = events.find(predicate);
      if (match) {
        clearInterval(timer);
        resolve(match);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(
          new Error(
            `Timed out waiting for WS event; got: ${events.map((event) => event.type).join(', ')}`,
          ),
        );
      }
    }, 25);
  });
}

export function isTerminalTurnEvent(
  event: WsEventEnvelope,
  turnId: string,
  surface: 'conversation' | 'code_session',
): boolean {
  const payload = event.payload as { turnId?: string };
  if (payload.turnId !== turnId) return false;
  if (surface === 'conversation') {
    return (
      event.type === 'turn.completed' ||
      event.type === 'turn.failed' ||
      event.type === 'turn.interrupted'
    );
  }
  return (
    event.type === 'code_session.turn_completed' ||
    event.type === 'code_session.turn_failed' ||
    event.type === 'code_session.turn_interrupted'
  );
}
