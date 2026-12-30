import crypto from 'node:crypto';
import type http from 'node:http';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import type { Routine, WebhookIngressStatus, WebhookProviderPreset } from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import type { PluginManager } from '../plugin-manager.js';
import type { RoutineEngine } from './routine-engine.js';
import type { RoutineScheduler } from './scheduler.js';

export interface WebhookServerOptions {
  host?: string;
  port: number;
  storage: StorageProvider;
  scheduler: RoutineScheduler;
  engine: RoutineEngine;
  pluginManager: PluginManager;
}

function constantTimeEqualHex(expectedHex: string, actualHex: string): boolean {
  const a = Buffer.from(expectedHex.toLowerCase(), 'utf8');
  const b = Buffer.from(actualHex.toLowerCase(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function constantTimeEqualString(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function verifyWebhookHmac(params: {
  preset: WebhookProviderPreset;
  secret: string;
  rawBody: string;
  headers: Record<string, string | undefined>;
}): boolean {
  const { preset, secret, rawBody, headers } = params;

  if (preset === 'stripe') {
    const header = headers['stripe-signature'];
    if (!header) return false;
    let timestamp = '';
    const signatures: string[] = [];
    for (const part of header.split(',')) {
      const [k, v] = part.trim().split('=');
      if (k === 't' && v) timestamp = v;
      if (k === 'v1' && v) signatures.push(v);
    }
    if (!timestamp || signatures.length === 0) return false;
    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');
    return signatures.some((sig) => constantTimeEqualHex(expected, sig));
  }

  const rawHeader =
    preset === 'github' ? headers['x-hub-signature-256'] : headers['x-singularity-signature'];
  if (!rawHeader) return false;

  const provided = rawHeader.trim().replace(/^sha256=/i, '');
  if (!provided) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return constantTimeEqualHex(expected, provided);
}

/**
 * Dedicated isolated HTTP webhook listener strictly bound to 127.0.0.1:<webhookPort>
 * (default 43020). Never mounts any control plane (/api/v1/*) routes.
 */
export class WebhookReceiverServer {
  private server: http.Server | null = null;
  private actualPort: number;
  private readonly host: string;
  private lastError: string | null = null;

  constructor(private readonly options: WebhookServerOptions) {
    this.host = options.host ?? '127.0.0.1';
    this.actualPort = options.port;
  }

  public get port(): number {
    return this.actualPort;
  }

  public get url(): string {
    return `http://${this.host}:${this.actualPort}`;
  }

  public createApp(): Hono {
    const app = new Hono();

    app.get('/health', (c) => c.json({ ok: true, listener: 'webhook' }));

    app.post('/hooks/:slug', async (c) => {
      const slug = c.req.param('slug');
      const routine = await this.resolveWebhookRoutine(slug);
      if (!routine || routine.trigger.kind !== 'webhook') {
        return c.json({ error: 'Webhook routine not found' }, 404);
      }

      const rawBody = await c.req.text();
      const secretStore = this.options.pluginManager.getSecretStore(routine.workspaceId);
      const secret = await secretStore.get(routine.trigger.secretRef);
      if (!secret) {
        return c.json({ error: 'Webhook secret not configured' }, 401);
      }

      let authorized: boolean;
      if (routine.trigger.authMode === 'bearer') {
        const authHeader = c.req.header('authorization') ?? '';
        const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
        authorized = Boolean(match?.[1] && constantTimeEqualString(secret, match[1].trim()));
      } else {
        authorized = verifyWebhookHmac({
          preset: routine.trigger.providerPreset ?? 'singularity',
          secret,
          rawBody,
          headers: {
            'x-singularity-signature': c.req.header('x-singularity-signature'),
            'x-hub-signature-256': c.req.header('x-hub-signature-256'),
            'stripe-signature': c.req.header('stripe-signature'),
          },
        });
      }

      if (!authorized) {
        return c.json({ error: 'Invalid webhook signature or token' }, 401);
      }

      let parsedBody: unknown = rawBody;
      const contentType = c.req.header('content-type') ?? '';
      if (
        contentType.includes('application/json') ||
        rawBody.trim().startsWith('{') ||
        rawBody.trim().startsWith('[')
      ) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }

      const run = await this.options.engine.fire(routine, {
        source: 'webhook',
        slug,
        body: parsedBody,
      });

      return c.json({ ok: true, runId: run.id, status: run.status }, 202);
    });

    app.notFound((c) => c.json({ error: 'Not found' }, 404));

    return app;
  }

  public async start(): Promise<void> {
    if (this.server) return;
    const app = this.createApp();
    try {
      this.server = await new Promise<http.Server>((resolve, reject) => {
        const srv = serve(
          {
            fetch: app.fetch,
            hostname: this.host,
            port: this.options.port,
          },
          () => resolve(srv as http.Server),
        );
        (srv as http.Server).once('error', reject);
      });
      const addr = this.server.address();
      if (typeof addr === 'object' && addr) {
        this.actualPort = addr.port;
      }
      this.lastError = null;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.server = null;
    }
  }

  public async getStatus(): Promise<WebhookIngressStatus> {
    const ws = await this.options.storage.repos.workspaces.getDefault();
    const tunnelProvider = ws?.settings.tunnelProvider ?? 'none';
    return {
      port: this.actualPort,
      listening: this.server !== null,
      localBaseUrl: `http://${this.host}:${this.actualPort}`,
      tunnelProvider,
      tunnelStatus: tunnelProvider === 'none' ? 'stopped' : 'stopped',
      publicBaseUrl: null,
      lastError: this.lastError,
    };
  }

  public async close(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeIdleConnections?.();
      srv.closeAllConnections?.();
    });
  }

  private async resolveWebhookRoutine(slug: string): Promise<Routine | null> {
    const cached = this.options.scheduler.findWebhookRoutine(slug);
    if (cached) return cached;

    const ws = await this.options.storage.repos.workspaces.getDefault();
    if (!ws) return null;
    const routines = await this.options.storage.repos.routines.list(ws.id);
    return (
      routines.find((r) => r.enabled && r.trigger.kind === 'webhook' && r.trigger.slug === slug) ??
      null
    );
  }
}
