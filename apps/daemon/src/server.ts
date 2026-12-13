import type http from 'node:http';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { WebSocketServer } from 'ws';
import {
  WsClientFrameSchema,
  type SystemHealth,
} from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import { extractBearerToken, type AuthStrategy, type RequestContext } from './auth.js';

export interface DaemonServerOptions {
  host?: string;
  port: number;
  version?: string;
  storage: StorageProvider;
  auth: AuthStrategy;
}

export interface RunningDaemon {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

type AppVariables = {
  requestContext: RequestContext;
};

export function createDaemonApp(options: DaemonServerOptions): Hono<{ Variables: AppVariables }> {
  const startedAt = Date.now();
  const version = options.version ?? '0.1.0';
  const app = new Hono<{ Variables: AppVariables }>();

  app.use(
    '/api/*',
    cors({
      origin: (origin) => {
        if (!origin) return '*';
        if (
          origin.startsWith('http://localhost:') ||
          origin.startsWith('http://127.0.0.1:') ||
          origin === 'app://singularity'
        ) {
          return origin;
        }
        return '';
      },
      allowHeaders: ['Authorization', 'Content-Type'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    }),
  );

  app.use('/api/v1/*', async (c, next) => {
    const token = extractBearerToken(c.req.header('authorization'));
    const ctx = await options.auth.authenticate(token);
    if (!ctx) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    c.set('requestContext', ctx);
    await next();
    return undefined;
  });

  app.get('/api/v1/system/health', async (c) => {
    const ws = await options.storage.repos.workspaces.getDefault();
    const health: SystemHealth = {
      ok: true,
      version,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      initialized: Boolean(ws?.initialized),
      workspaceId: ws?.id ?? null,
      storageAdapter: options.storage.kind,
    };
    return c.json(health);
  });

  return app;
}

export async function startDaemonServer(
  options: DaemonServerOptions,
): Promise<RunningDaemon> {
  const host = options.host ?? '127.0.0.1';
  const app = createDaemonApp(options);

  const server = await new Promise<http.Server>((resolve) => {
    const srv = serve(
      {
        fetch: app.fetch,
        hostname: host,
        port: options.port,
      },
      () => resolve(srv as http.Server),
    );
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', async (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${host}`);
    if (url.pathname !== '/api/v1/ws') {
      socket.destroy();
      return;
    }

    const token =
      extractBearerToken(req.headers.authorization) ?? url.searchParams.get('token');
    const ctx = await options.auth.authenticate(token);
    if (!ctx) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (raw) => {
        try {
          const parsed = WsClientFrameSchema.safeParse(JSON.parse(raw.toString('utf8')));
          if (!parsed.success) return;
          if (parsed.data.type === 'ping') {
            ws.send(JSON.stringify({ type: 'pong', ts: new Date().toISOString() }));
          }
        } catch {
          // Ignore malformed client frames
        }
      });
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : options.port;

  return {
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    async close() {
      wss.close();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
