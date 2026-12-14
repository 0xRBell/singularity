import { Hono } from 'hono';
import {
  CreateServiceInputSchema,
  UpdateServiceInputSchema,
} from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import type { ServiceManager } from '../automation/service-manager.js';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';

export interface ServiceRoutesOptions {
  storage: StorageProvider;
  serviceManager: ServiceManager;
}

export function createServiceRoutes(options: ServiceRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  const resolveWorkspaceId = async (ctxWorkspaceId: string): Promise<string> => {
    const ws = await options.storage.repos.workspaces.getDefault();
    return ws?.id ?? ctxWorkspaceId;
  };

  router.get('/', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const services = await options.serviceManager.listServices(workspaceId);
    return c.json({ services });
  });

  router.post('/', async (c) => {
    const body = await parseJsonBody(c, CreateServiceInputSchema);
    if (!body.ok) return body.response;

    const ctx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    const detail = await options.serviceManager.createService(
      workspaceId,
      body.data,
      ctx.actor,
    );
    return c.json(detail, 201);
  });

  router.get('/:id', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const detail = await options.serviceManager.getServiceDetail(
      workspaceId,
      c.req.param('id'),
    );
    if (!detail) {
      return c.json({ error: 'Service not found' }, 404);
    }
    return c.json(detail);
  });

  router.patch('/:id', async (c) => {
    const body = await parseJsonBody(c, UpdateServiceInputSchema);
    if (!body.ok) return body.response;

    const ctx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    const detail = await options.serviceManager.updateService(
      workspaceId,
      c.req.param('id'),
      body.data,
      ctx.actor,
    );
    if (!detail) {
      return c.json({ error: 'Service not found' }, 404);
    }
    return c.json(detail);
  });

  router.delete('/:id', async (c) => {
    const ctx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    const deleted = await options.serviceManager.deleteService(
      workspaceId,
      c.req.param('id'),
      ctx.actor,
    );
    if (!deleted) {
      return c.json({ error: 'Service not found' }, 404);
    }
    return c.json({ ok: true, id: c.req.param('id') });
  });

  router.post('/:id/start', async (c) => {
    const ctx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    const service = await options.serviceManager.startService(
      workspaceId,
      c.req.param('id'),
      ctx.actor,
    );
    return c.json(service);
  });

  router.post('/:id/stop', async (c) => {
    const ctx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    const service = await options.serviceManager.stopService(
      workspaceId,
      c.req.param('id'),
      ctx.actor,
    );
    return c.json(service);
  });

  router.post('/:id/restart', async (c) => {
    const ctx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    const service = await options.serviceManager.restartService(
      workspaceId,
      c.req.param('id'),
      ctx.actor,
    );
    return c.json(service);
  });

  router.get('/:id/logs', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const svc = await options.storage.repos.services.getById(c.req.param('id'));
    if (!svc || svc.workspaceId !== workspaceId) {
      return c.json({ error: 'Service not found' }, 404);
    }
    const tailRaw = c.req.query('tail');
    const tail = tailRaw ? Math.min(Math.max(Number(tailRaw) || 200, 1), 1000) : 200;
    const logs = options.serviceManager.getLogs(svc.id, tail);
    return c.json(logs);
  });

  return router;
}
