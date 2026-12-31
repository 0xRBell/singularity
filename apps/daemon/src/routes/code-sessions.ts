import { Hono, type Context } from 'hono';
import {
  AddCodeSessionMountInputSchema,
  ArchiveCodeSessionInputSchema,
  BindPullRequestInputSchema,
  BuildCodeSessionInputSchema,
  CreateCodeSessionInputSchema,
  DeleteCodeSessionInputSchema,
  OpenPullRequestInputSchema,
  SpawnChildSpecSchema,
  PullRequestIdentityInputSchema,
  PushWorktreeBranchInputSchema,
  RefreshCodeSessionPullRequestsInputSchema,
  SendCodeMessageInputSchema,
  UpdateCodeSessionInputSchema,
  type ActorKind,
  type CodeSessionStatus,
  type ListAgentRunsResponse,
} from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import {
  CodeSessionError,
  type CodeSessionOrchestrator,
} from '../code/code-session-orchestrator.js';
import { GitWorktreeError } from '../code/git-worktree.js';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';

export interface CodeSessionRoutesOptions {
  storage: StorageProvider;
  orchestrator: CodeSessionOrchestrator;
}

function handleError(c: Context<DaemonAppEnv>, err: unknown): Response {
  if (err instanceof CodeSessionError) {
    return c.json(err.toResponseBody(), err.status);
  }
  if (err instanceof GitWorktreeError) {
    return c.json({ error: err.message, code: err.code }, err.status);
  }
  return c.json({ error: err instanceof Error ? err.message : 'Internal Server Error' }, 500);
}

async function parseOptionalJsonBody<T>(
  c: Context<DaemonAppEnv>,
  schema: {
    safeParse(
      input: unknown,
    ): { success: true; data: T } | { success: false; error: { issues: unknown[] } };
  },
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  const rawText = await c.req.text();
  if (!rawText.trim()) {
    const parsed = schema.safeParse({});
    if (!parsed.success) {
      return {
        ok: false,
        response: c.json({ error: 'Validation failed', issues: parsed.error.issues }, 400),
      };
    }
    return { ok: true, data: parsed.data };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      response: c.json({ error: 'Invalid JSON request body' }, 400),
    };
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      response: c.json({ error: 'Validation failed', issues: parsed.error.issues }, 400),
    };
  }
  return { ok: true, data: parsed.data };
}

export function createCodeSessionRoutes(options: CodeSessionRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  const resolveWorkspaceId = async (ctxWorkspaceId: string): Promise<string> => {
    const ws = await options.storage.repos.workspaces.getDefault();
    return ws?.id ?? ctxWorkspaceId;
  };

  router.get('/', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const statusParam = c.req.query('status');
    let status: CodeSessionStatus | 'all' | undefined;
    if (statusParam === 'active' || statusParam === 'archived' || statusParam === 'all') {
      status = statusParam;
    }
    const originParam = c.req.query('origin');
    let createdByActorKind: ActorKind | undefined;
    if (originParam === 'human' || originParam === 'bot' || originParam === 'harness') {
      createdByActorKind = originParam;
    }
    const projectId = c.req.query('projectId') || undefined;
    const codeSessions = await options.orchestrator.listCodeSessions(workspaceId, {
      status,
      projectId,
      createdByActorKind,
    });
    return c.json({ codeSessions });
  });

  router.post('/', async (c) => {
    const ctx = c.get('requestContext');
    if (ctx.actor.kind !== 'human' && ctx.actor.kind !== 'bot') {
      return c.json({ error: 'Only human or Bot actors may launch or message Code Sessions' }, 403);
    }

    const body = await parseJsonBody(c, CreateCodeSessionInputSchema);
    if (!body.ok) return body.response;

    if (body.data.autonomyPolicy === 'code_loose' && (ctx.actor.kind as string) !== 'human') {
      return c.json({ error: 'Only human actors may enable code_loose Autonomy Policy' }, 403);
    }

    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);

    try {
      const result = await options.orchestrator.createCodeSession(workspaceId, body.data, {
        actorKind: ctx.actor.kind,
        actorId: ctx.actor.id,
      });
      return c.json(result, 201);
    } catch (err) {
      return handleError(c, err);
    }
  });

  // Must be registered before /:id routes so Hono does not match "pull-requests" as :id.
  router.post('/pull-requests/refresh', async (c) => {
    const body = await parseOptionalJsonBody(c, RefreshCodeSessionPullRequestsInputSchema);
    if (!body.ok) return body.response;

    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    void options.orchestrator
      .refreshPullRequestsForAllSessions(workspaceId, { refresh: body.data.refresh })
      .catch(() => undefined);
    return c.json({ ok: true });
  });

  router.get('/:id/tree', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const includeArchived = c.req.query('includeArchived') === 'true';
    const tree = await options.orchestrator.getCodeSessionTree(workspaceId, c.req.param('id'), {
      includeArchived,
    });
    if (!tree) {
      return c.json({ error: 'Code Session not found', code: 'NOT_FOUND' }, 404);
    }
    return c.json(tree);
  });

  router.post('/:id/children', async (c) => {
    const ctx = c.get('requestContext');
    if ((ctx.actor.kind as string) !== 'human') {
      return c.json({ error: 'Only human actors may manually spawn a child Code Session' }, 403);
    }
    const body = await parseJsonBody(c, SpawnChildSpecSchema);
    if (!body.ok) return body.response;
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    try {
      const spawned = await options.orchestrator.spawnChildren(
        workspaceId,
        c.req.param('id'),
        { children: [body.data] },
        { caller: 'human', autonomous: false },
      );
      const childId = spawned.children[0]?.id;
      if (!childId) {
        return c.json({ error: 'Child Code Session was not created' }, 500);
      }
      const detail = await options.orchestrator.getCodeSession(workspaceId, childId);
      if (!detail) {
        return c.json({ error: 'Child Code Session was not created' }, 500);
      }
      return c.json(
        {
          child: detail.codeSession,
          mounts: detail.mounts,
          turnId: spawned.children[0]?.turnId,
        },
        201,
      );
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.post('/:id/stop-children', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    try {
      const result = await options.orchestrator.stopChildren(workspaceId, c.req.param('id'));
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.get('/:id', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const detail = await options.orchestrator.getCodeSession(workspaceId, c.req.param('id'));
    if (!detail) {
      return c.json({ error: 'Code Session not found' }, 404);
    }
    return c.json(detail);
  });

  router.patch('/:id', async (c) => {
    const body = await parseJsonBody(c, UpdateCodeSessionInputSchema);
    if (!body.ok) return body.response;

    const ctx = c.get('requestContext');
    if (body.data.autonomyPolicy === 'code_loose' && (ctx.actor.kind as string) !== 'human') {
      return c.json({ error: 'Only human actors may enable code_loose Autonomy Policy' }, 403);
    }
    if (body.data.linkedConversationId !== undefined && (ctx.actor.kind as string) !== 'human') {
      return c.json(
        { error: 'Only human actors may unlink a Code Session from a conversation' },
        403,
      );
    }

    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    try {
      const result = await options.orchestrator.updateCodeSession(
        workspaceId,
        c.req.param('id'),
        body.data,
      );
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.get('/:id/runs', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const id = c.req.param('id');
    const session = await options.storage.repos.codeSessions.getById(id);
    if (!session || session.workspaceId !== workspaceId) {
      return c.json({ error: 'Code Session not found' }, 404);
    }

    const limitRaw = c.req.query('limit');
    const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 200) : 50;
    const runs = await options.storage.repos.agentRuns.listByCodeSession(id, limit);
    const response: ListAgentRunsResponse = { runs };
    return c.json(response);
  });

  router.get('/:id/messages', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const id = c.req.param('id');
    const session = await options.storage.repos.codeSessions.getById(id);
    if (!session || session.workspaceId !== workspaceId) {
      return c.json({ error: 'Code Session not found' }, 404);
    }

    const limitRaw = c.req.query('limit');
    const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 200) : 50;
    const beforeCreatedAt = c.req.query('beforeCreatedAt') || undefined;
    const beforeId = c.req.query('beforeId') || undefined;

    const result = await options.storage.repos.codeMessages.listByCodeSession(id, {
      limit,
      beforeCreatedAt,
      beforeId,
    });
    return c.json(result);
  });

  router.post('/:id/build', async (c) => {
    const ctx = c.get('requestContext');
    if ((ctx.actor.kind as string) !== 'human') {
      return c.json(
        { error: 'Only human actors may Build from a plan Agent', code: 'FORBIDDEN' },
        403,
      );
    }
    const body = await parseJsonBody(c, BuildCodeSessionInputSchema);
    if (!body.ok) return body.response;
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    try {
      const result = await options.orchestrator.buildFromPlan(
        workspaceId,
        c.req.param('id'),
        body.data,
      );
      return c.json(result, 202);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.post('/:id/messages', async (c) => {
    const ctx = c.get('requestContext');
    if (ctx.actor.kind !== 'human' && ctx.actor.kind !== 'bot') {
      return c.json({ error: 'Only human or Bot actors may launch or message Code Sessions' }, 403);
    }

    const body = await parseJsonBody(c, SendCodeMessageInputSchema);
    if (!body.ok) return body.response;

    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    try {
      const result = await options.orchestrator.sendMessage(
        workspaceId,
        c.req.param('id'),
        body.data,
        {
          authorKind: ctx.actor.kind,
          authorId: ctx.actor.id,
        },
      );
      return c.json(result, 202);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.post('/:id/stop', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    try {
      const result = await options.orchestrator.stopTurn(workspaceId, c.req.param('id'));
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.post('/:id/mounts', async (c) => {
    const body = await parseJsonBody(c, AddCodeSessionMountInputSchema);
    if (!body.ok) return body.response;

    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    try {
      const result = await options.orchestrator.addMount(workspaceId, c.req.param('id'), body.data);
      return c.json(result, 201);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.delete('/:id/mounts/:worktreeId', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    try {
      const result = await options.orchestrator.removeMount(
        workspaceId,
        c.req.param('id'),
        c.req.param('worktreeId'),
      );
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.post('/:id/archive', async (c) => {
    const body = await parseOptionalJsonBody(c, ArchiveCodeSessionInputSchema);
    if (!body.ok) return body.response;

    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    try {
      const result = await options.orchestrator.archiveCodeSession(
        workspaceId,
        c.req.param('id'),
        body.data,
      );
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.post('/:id/reopen', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    try {
      const result = await options.orchestrator.reopenCodeSession(workspaceId, c.req.param('id'));
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.delete('/:id/checklist', async (c) => {
    const ctx = c.get('requestContext');
    if ((ctx.actor.kind as string) !== 'human') {
      return c.json({ error: 'Only humans can dismiss a checklist', code: 'FORBIDDEN' }, 403);
    }
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    try {
      const result = await options.orchestrator.dismissChecklist(workspaceId, c.req.param('id'));
      return c.json(result, 200);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.delete('/:id', async (c) => {
    const body = await parseOptionalJsonBody(c, DeleteCodeSessionInputSchema);
    if (!body.ok) return body.response;

    const queryForce = c.req.query('forceDirty');
    const forceDirty = body.data.forceDirty === true || queryForce === 'true' || queryForce === '1';

    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    try {
      const result = await options.orchestrator.deleteCodeSession(workspaceId, c.req.param('id'), {
        forceDirty,
      });
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.get('/:id/worktrees/:worktreeId/files', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const relPath = c.req.query('path') ?? '';
    try {
      const entries = await options.orchestrator.listWorktreeFiles(
        workspaceId,
        c.req.param('id'),
        c.req.param('worktreeId'),
        relPath,
      );
      return c.json({ entries });
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.get('/:id/worktrees/:worktreeId/diff', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    try {
      const diff = await options.orchestrator.getWorktreeDiff(
        workspaceId,
        c.req.param('id'),
        c.req.param('worktreeId'),
      );
      return c.json(diff);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.post('/:id/worktrees/:worktreeId/push', async (c) => {
    const ctx = c.get('requestContext');
    if (ctx.actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may push via this endpoint' }, 403);
    }
    const body = await parseOptionalJsonBody(c, PushWorktreeBranchInputSchema);
    if (!body.ok) return body.response;

    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    try {
      const result = await options.orchestrator.pushWorktreeBranch(
        workspaceId,
        c.req.param('id'),
        c.req.param('worktreeId'),
        {
          actorKind: 'human',
          ...(body.data.force ? { force: true } : {}),
        },
      );
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.post('/:id/worktrees/:worktreeId/pr', async (c) => {
    const ctx = c.get('requestContext');
    if (ctx.actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may open PRs via this endpoint' }, 403);
    }
    const body = await parseJsonBody(c, OpenPullRequestInputSchema);
    if (!body.ok) return body.response;

    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    try {
      const result = await options.orchestrator.openOrEditPullRequest(
        workspaceId,
        c.req.param('id'),
        c.req.param('worktreeId'),
        body.data,
        { actorKind: 'human' },
      );
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.get('/:id/pr-status', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const refreshParam = c.req.query('refresh');
    const refresh = refreshParam === '1' || refreshParam === 'true';
    try {
      const status = await options.orchestrator.getPrStatus(workspaceId, c.req.param('id'), {
        refresh,
      });
      return c.json(status);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.post('/:id/pull-requests/bind', async (c) => {
    const ctx = c.get('requestContext');
    if (ctx.actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may bind Pull Requests' }, 403);
    }
    const body = await parseJsonBody(c, BindPullRequestInputSchema);
    if (!body.ok) return body.response;

    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    try {
      const result = await options.orchestrator.bindPullRequest(
        workspaceId,
        c.req.param('id'),
        body.data.ref,
      );
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.post('/:id/pull-requests/unbind', async (c) => {
    const ctx = c.get('requestContext');
    if (ctx.actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may unbind Pull Requests' }, 403);
    }
    const body = await parseJsonBody(c, PullRequestIdentityInputSchema);
    if (!body.ok) return body.response;

    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    try {
      const result = await options.orchestrator.unbindPullRequest(
        workspaceId,
        c.req.param('id'),
        body.data,
      );
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.post('/:id/pull-requests/pin', async (c) => {
    const ctx = c.get('requestContext');
    if (ctx.actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may pin Pull Requests' }, 403);
    }
    const body = await parseJsonBody(c, PullRequestIdentityInputSchema);
    if (!body.ok) return body.response;

    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    try {
      const result = await options.orchestrator.pinPullRequest(
        workspaceId,
        c.req.param('id'),
        body.data,
      );
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  router.post('/:id/pull-requests/unpin', async (c) => {
    const ctx = c.get('requestContext');
    if (ctx.actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may unpin Pull Requests' }, 403);
    }

    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    try {
      const result = await options.orchestrator.unpinPullRequest(workspaceId, c.req.param('id'));
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  return router;
}
