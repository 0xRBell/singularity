import crypto from 'node:crypto';
import { Hono } from 'hono';
import {
  CreateRoutineInputSchema,
  RoutineRetryPolicySchema,
  TriggerRoutineInputSchema,
  UpdateRoutineInputSchema,
  type Routine,
  type RoutineOverlapPolicy,
} from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import { validateCronExpression } from '../automation/cron.js';
import type { RoutineEngine } from '../automation/routine-engine.js';
import type { RoutineScheduler } from '../automation/scheduler.js';
import type { WebhookReceiverServer } from '../automation/webhook-server.js';
import type { WsHub } from '../ws-hub.js';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';

export interface RoutineRoutesOptions {
  storage: StorageProvider;
  engine: RoutineEngine;
  scheduler: RoutineScheduler;
  webhookServer?: WebhookReceiverServer;
  wsHub?: WsHub;
}

export async function validateRoutineDefinition(
  storage: StorageProvider,
  workspaceId: string,
  routine: Routine,
): Promise<string | null> {
  if (routine.trigger.kind === 'cron') {
    try {
      validateCronExpression(routine.trigger.expression, routine.trigger.timezone);
    } catch (err) {
      return err instanceof Error ? err.message : 'Invalid cron expression';
    }
  } else if (routine.trigger.kind === 'webhook') {
    const targetSlug = routine.trigger.slug;
    const existing = await storage.repos.routines.list(workspaceId);
    const conflict = existing.find(
      (r) =>
        r.id !== routine.id &&
        r.trigger.kind === 'webhook' &&
        r.trigger.slug === targetSlug,
    );
    if (conflict) {
      return `Webhook slug "${targetSlug}" is already used by Routine "${conflict.name}"`;
    }
  }

  if (routine.target.kind === 'bot') {
    const bot = await storage.repos.bots.getById(routine.target.botId);
    if (!bot || bot.workspaceId !== workspaceId || bot.archivedAt) {
      return `Target Bot not found: ${routine.target.botId}`;
    }
    if (routine.target.providerProfileId) {
      const profile = await storage.repos.providerProfiles.getById(
        routine.target.providerProfileId,
      );
      if (!profile || profile.workspaceId !== workspaceId) {
        return `Provider profile not found: ${routine.target.providerProfileId}`;
      }
    }
    if (routine.target.destination.kind === 'channel') {
      if (!routine.target.destination.id) {
        return 'Channel destination requires destination.id';
      }
      const conv = await storage.repos.conversations.getById(routine.target.destination.id);
      if (!conv || conv.workspaceId !== workspaceId) {
        return `Destination conversation not found: ${routine.target.destination.id}`;
      }
    }
  } else if (routine.target.kind === 'service') {
    const byId = await storage.repos.services.getById(routine.target.serviceId);
    const bySlug = byId
      ? byId
      : await storage.repos.services.getBySlug(workspaceId, routine.target.serviceId);
    if (!bySlug || bySlug.workspaceId !== workspaceId) {
      return `Target Service not found: ${routine.target.serviceId}`;
    }
  }

  return null;
}

export function resolveOverlapPolicy(
  explicit: RoutineOverlapPolicy | undefined,
  trigger: Routine['trigger'],
  fallback: RoutineOverlapPolicy = 'skip',
): RoutineOverlapPolicy {
  if (explicit) return explicit;
  if (trigger.kind === 'cron' || trigger.kind === 'interval') {
    return trigger.overlapPolicy ?? fallback;
  }
  return fallback;
}

export function createRoutineRoutes(options: RoutineRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  const resolveWorkspaceId = async (ctxWorkspaceId: string): Promise<string> => {
    const ws = await options.storage.repos.workspaces.getDefault();
    return ws?.id ?? ctxWorkspaceId;
  };

  router.get('/', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const routines = await options.storage.repos.routines.list(workspaceId);
    return c.json({ routines });
  });

  router.get('/webhook-status', async (c) => {
    if (options.webhookServer) {
      const status = await options.webhookServer.getStatus();
      return c.json(status);
    }
    const ws = await options.storage.repos.workspaces.getDefault();
    const port = ws?.settings.webhookPort ?? 43020;
    return c.json({
      port,
      listening: false,
      localBaseUrl: `http://127.0.0.1:${port}`,
      tunnelProvider: ws?.settings.tunnelProvider ?? 'none',
      tunnelStatus: 'stopped',
      publicBaseUrl: null,
      lastError: null,
    });
  });

  router.post('/', async (c) => {
    const body = await parseJsonBody(c, CreateRoutineInputSchema);
    if (!body.ok) return body.response;

    const ctx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    const now = new Date().toISOString();

    const overlapPolicy = resolveOverlapPolicy(body.data.overlapPolicy, body.data.trigger);
    const normalizedTrigger =
      body.data.trigger.kind === 'cron' || body.data.trigger.kind === 'interval'
        ? { ...body.data.trigger, overlapPolicy }
        : body.data.trigger;

    const routine: Routine = {
      id: `rtn_${crypto.randomUUID()}`,
      workspaceId,
      name: body.data.name,
      enabled: body.data.enabled,
      trigger: normalizedTrigger,
      preCheck: body.data.preCheck ?? null,
      target: body.data.target,
      overlapPolicy,
      retryPolicy: RoutineRetryPolicySchema.parse(body.data.retryPolicy ?? {}),
      unattendedApprovalMode: body.data.unattendedApprovalMode,
      approvalTimeoutMs: body.data.approvalTimeoutMs ?? null,
      scopedAllowlist: body.data.scopedAllowlist ?? [],
      lastRunAt: null,
      nextRunAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const validationError = await validateRoutineDefinition(
      options.storage,
      workspaceId,
      routine,
    );
    if (validationError) {
      return c.json({ error: validationError }, 400);
    }

    const saved = await options.storage.repos.routines.upsert(routine);
    const synced = await options.scheduler.syncRoutine(saved);

    await options.storage.repos.auditLogs.append({
      id: `audit_${crypto.randomUUID()}`,
      workspaceId,
      actor: ctx.actor,
      action: 'routine.created',
      targetType: 'routine',
      targetId: synced.id,
      detail: { name: synced.name, triggerKind: synced.trigger.kind },
      createdAt: now,
    });

    options.wsHub?.broadcast(workspaceId, 'routine.upserted', { routine: synced });
    return c.json(synced, 201);
  });

  router.get('/:id', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const routine = await options.storage.repos.routines.getById(c.req.param('id'));
    if (!routine || routine.workspaceId !== workspaceId) {
      return c.json({ error: 'Routine not found' }, 404);
    }
    return c.json(routine);
  });

  router.patch('/:id', async (c) => {
    const ctx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    const existing = await options.storage.repos.routines.getById(c.req.param('id'));
    if (!existing || existing.workspaceId !== workspaceId) {
      return c.json({ error: 'Routine not found' }, 404);
    }

    const body = await parseJsonBody(c, UpdateRoutineInputSchema);
    if (!body.ok) return body.response;

    const nextTrigger = body.data.trigger ?? existing.trigger;
    const overlapPolicy = resolveOverlapPolicy(
      body.data.overlapPolicy,
      nextTrigger,
      existing.overlapPolicy,
    );
    const normalizedTrigger =
      nextTrigger.kind === 'cron' || nextTrigger.kind === 'interval'
        ? { ...nextTrigger, overlapPolicy }
        : nextTrigger;

    const now = new Date().toISOString();
    const updated: Routine = {
      ...existing,
      name: body.data.name ?? existing.name,
      enabled: body.data.enabled ?? existing.enabled,
      trigger: normalizedTrigger,
      preCheck: body.data.preCheck !== undefined ? body.data.preCheck : existing.preCheck,
      target: body.data.target ?? existing.target,
      overlapPolicy,
      retryPolicy: body.data.retryPolicy
        ? RoutineRetryPolicySchema.parse(body.data.retryPolicy)
        : existing.retryPolicy,
      unattendedApprovalMode:
        body.data.unattendedApprovalMode ?? existing.unattendedApprovalMode,
      approvalTimeoutMs:
        body.data.approvalTimeoutMs !== undefined
          ? body.data.approvalTimeoutMs
          : existing.approvalTimeoutMs,
      scopedAllowlist: body.data.scopedAllowlist ?? existing.scopedAllowlist,
      updatedAt: now,
    };

    const validationError = await validateRoutineDefinition(
      options.storage,
      workspaceId,
      updated,
    );
    if (validationError) {
      return c.json({ error: validationError }, 400);
    }

    const saved = await options.storage.repos.routines.upsert(updated);
    const synced = await options.scheduler.syncRoutine(saved);

    await options.storage.repos.auditLogs.append({
      id: `audit_${crypto.randomUUID()}`,
      workspaceId,
      actor: ctx.actor,
      action: 'routine.updated',
      targetType: 'routine',
      targetId: synced.id,
      detail: { enabled: synced.enabled, name: synced.name },
      createdAt: now,
    });

    options.wsHub?.broadcast(workspaceId, 'routine.upserted', { routine: synced });
    return c.json(synced);
  });

  router.delete('/:id', async (c) => {
    const ctx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    const existing = await options.storage.repos.routines.getById(c.req.param('id'));
    if (!existing || existing.workspaceId !== workspaceId) {
      return c.json({ error: 'Routine not found' }, 404);
    }

    options.scheduler.removeRoutine(existing.id);
    await options.storage.repos.routines.delete(existing.id);
    await options.storage.repos.auditLogs.append({
      id: `audit_${crypto.randomUUID()}`,
      workspaceId,
      actor: ctx.actor,
      action: 'routine.deleted',
      targetType: 'routine',
      targetId: existing.id,
      detail: { name: existing.name },
      createdAt: new Date().toISOString(),
    });

    options.wsHub?.broadcast(workspaceId, 'routine.deleted', { routineId: existing.id });
    return c.json({ ok: true, id: existing.id });
  });

  router.post('/:id/trigger', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const routine = await options.storage.repos.routines.getById(c.req.param('id'));
    if (!routine || routine.workspaceId !== workspaceId) {
      return c.json({ error: 'Routine not found' }, 404);
    }

    let payload: unknown = { source: 'manual' };
    const rawText = await c.req.text();
    if (rawText.trim().length > 0) {
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(rawText);
      } catch {
        return c.json({ error: 'Invalid JSON request body' }, 400);
      }
      const parsed = TriggerRoutineInputSchema.safeParse(rawJson);
      if (!parsed.success) {
        return c.json({ error: 'Validation failed', issues: parsed.error.issues }, 400);
      }
      payload = parsed.data.payload ?? { source: 'manual' };
    }

    const run = await options.engine.fire(routine, payload);
    return c.json({ run }, 201);
  });

  router.get('/:id/runs', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const routine = await options.storage.repos.routines.getById(c.req.param('id'));
    if (!routine || routine.workspaceId !== workspaceId) {
      return c.json({ error: 'Routine not found' }, 404);
    }

    const limitRaw = c.req.query('limit');
    const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 200) : 50;
    const runs = await options.storage.repos.routines.listRuns(routine.id, limit);
    return c.json({ runs });
  });

  return router;
}
