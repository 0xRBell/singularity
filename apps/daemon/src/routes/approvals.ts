import { Hono } from 'hono';
import {
  ApprovalStatusSchema,
  ResolveApprovalInputSchema,
} from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import type { ApprovalGate } from '../approval-gate.js';
import type { BotSdlcOrchestrator } from '../bot-sdlc-orchestrator.js';
import {
  CodeSessionError,
  type CodeSessionOrchestrator,
} from '../code/code-session-orchestrator.js';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';

export interface ApprovalRoutesOptions {
  storage: StorageProvider;
  approvalGate: ApprovalGate;
  codeSessionOrchestrator?: CodeSessionOrchestrator;
  botSdlcOrchestrator?: BotSdlcOrchestrator;
}

export function createApprovalRoutes(options: ApprovalRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  const resolveWorkspaceId = async (ctxWorkspaceId: string): Promise<string> => {
    const ws = await options.storage.repos.workspaces.getDefault();
    return ws?.id ?? ctxWorkspaceId;
  };

  router.get('/', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);

    const statusParam = c.req.query('status');
    let statusFilter: 'pending' | 'approved' | 'denied' | 'expired' | undefined;
    if (statusParam) {
      const parsed = ApprovalStatusSchema.safeParse(statusParam);
      if (!parsed.success) {
        return c.json({ error: 'Invalid status filter' }, 400);
      }
      statusFilter = parsed.data;
    }

    const approvals = await options.storage.repos.approvals.list(workspaceId, {
      status: statusFilter,
    });
    return c.json({ approvals });
  });

  const inFlightApprovals = new Set<string>();

  router.post('/:id/resolve', async (c) => {
    const body = await parseJsonBody(c, ResolveApprovalInputSchema);
    if (!body.ok) return body.response;

    const ctx = c.get('requestContext');
    if (ctx.actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may resolve Approvals' }, 403);
    }

    const approvalId = c.req.param('id');
    if (inFlightApprovals.has(approvalId)) {
      return c.json({ error: 'Approval is currently being resolved' }, 409);
    }

    inFlightApprovals.add(approvalId);
    try {
      const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
      const existing = await options.storage.repos.approvals.getById(approvalId);
      const isSpecialResolution =
        Boolean(existing) &&
        existing!.workspaceId === workspaceId &&
        existing!.status === 'pending' &&
        (existing!.category === 'code_dispatch' ||
          existing!.category === 'code_split' ||
          existing!.category === 'code_spawn_continue');

      if (
        existing &&
        existing.workspaceId === workspaceId &&
        existing.status === 'pending' &&
        existing.category === 'code_dispatch' &&
        options.botSdlcOrchestrator
      ) {
        if (body.data.decision === 'approve_always') {
          return c.json(
            {
              error:
                'Approve Always is not supported for Code Session, Dispatch, or Project registration approvals',
            },
            400,
          );
        }
        try {
          await options.botSdlcOrchestrator.resolveCodeDispatch(
            workspaceId,
            existing.id,
            body.data.decision,
            body.data.editedSplit,
          );
        } catch (err) {
          if (err instanceof CodeSessionError) {
            return c.json(err.toResponseBody(), err.status);
          }
          return c.json(
            { error: err instanceof Error ? err.message : 'Failed to resolve dispatch Approval' },
            500,
          );
        }
      } else if (
        existing &&
        existing.workspaceId === workspaceId &&
        existing.status === 'pending' &&
        existing.category === 'code_spawn_continue' &&
        (existing.payload.kind === 'bot_dispatch' ||
          (existing.botId !== null && existing.codeSessionId === null)) &&
        options.botSdlcOrchestrator
      ) {
        if (body.data.decision === 'approve_always') {
          return c.json(
            {
              error:
                'Approve Always is not supported for Code Session, Dispatch, or Project registration approvals',
            },
            400,
          );
        }
        try {
          await options.botSdlcOrchestrator.resolveBotSpawnContinue(
            workspaceId,
            existing.id,
            body.data.decision,
          );
        } catch (err) {
          if (err instanceof CodeSessionError) {
            return c.json(err.toResponseBody(), err.status);
          }
          return c.json(
            {
              error:
                err instanceof Error ? err.message : 'Failed to resolve dispatch continue Approval',
            },
            500,
          );
        }
      } else if (
        existing &&
        existing.workspaceId === workspaceId &&
        existing.status === 'pending' &&
        (existing.category === 'code_split' || existing.category === 'code_spawn_continue') &&
        options.codeSessionOrchestrator
      ) {
        if (body.data.decision === 'approve_always') {
          return c.json(
            {
              error:
                'Approve Always is not supported for Code Session or Project registration approvals',
            },
            400,
          );
        }
        try {
          if (existing.category === 'code_split') {
            await options.codeSessionOrchestrator.treeOrchestrator.resolveCodeSplit(
              workspaceId,
              existing.id,
              body.data.decision,
              body.data.editedSplit,
            );
          } else {
            await options.codeSessionOrchestrator.treeOrchestrator.resolveSpawnContinue(
              workspaceId,
              existing.id,
              body.data.decision,
            );
          }
        } catch (err) {
          if (err instanceof CodeSessionError) {
            return c.json(err.toResponseBody(), err.status);
          }
          return c.json(
            { error: err instanceof Error ? err.message : 'Failed to resolve tree Approval' },
            500,
          );
        }
      }

      const result = await options.approvalGate.resolveApproval(
        approvalId,
        body.data.decision,
        ctx.actor.id,
        body.data.note,
        workspaceId,
      );

      if (result.status === 'not_found') {
        return c.json({ error: 'Approval not found' }, 404);
      }
      if (result.status === 'already_resolved') {
        return c.json(
          { error: 'Approval already resolved', approval: result.approval },
          409,
        );
      }
      if (result.status === 'invalid_decision') {
        return c.json({ error: result.error }, 400);
      }

      if (!isSpecialResolution) {
        if (result.approval.codeSessionId && options.codeSessionOrchestrator) {
          await options.codeSessionOrchestrator.treeOrchestrator.resetUnattendedCount(
            result.approval.codeSessionId,
          );
        }
        if (result.approval.conversationId && options.botSdlcOrchestrator) {
          await options.botSdlcOrchestrator
            .onHumanConversationActivity(workspaceId, result.approval.conversationId)
            .catch(() => undefined);
        }
      }

      return c.json({ approval: result.approval });
    } finally {
      inFlightApprovals.delete(approvalId);
    }
  });

  return router;
}
