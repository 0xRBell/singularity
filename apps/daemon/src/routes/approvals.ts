import { Hono, type Context } from 'hono';
import {
  ApprovalStatusSchema,
  ResolveApprovalInputSchema,
  type Approval,
  type ApprovalDecision,
  type EditedSplitPayload,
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

type LaunchApprovalDecision = Extract<ApprovalDecision, 'approve_once' | 'deny'>;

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

      const launchDecision: LaunchApprovalDecision | null =
        body.data.decision === 'approve_once' || body.data.decision === 'deny'
          ? body.data.decision
          : null;

      const specialLaunch = isSpecialResolution ? classifySpecialLaunch(existing!, options) : null;

      if (specialLaunch && body.data.decision === 'approve_always') {
        return c.json({ error: specialLaunch.approveAlwaysError }, 400);
      }

      if (specialLaunch && launchDecision) {
        try {
          await specialLaunch.preflight(
            workspaceId,
            existing!.id,
            launchDecision,
            body.data.editedSplit,
          );
        } catch (err) {
          return specialLaunchError(c, err, specialLaunch.failureMessage);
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
        return c.json({ error: 'Approval already resolved', approval: result.approval }, 409);
      }
      if (result.status === 'invalid_decision') {
        return c.json({ error: result.error }, 400);
      }

      if (specialLaunch && launchDecision) {
        try {
          await specialLaunch.launch(
            workspaceId,
            existing!.id,
            launchDecision,
            body.data.editedSplit,
          );
        } catch (err) {
          return specialLaunchError(c, err, specialLaunch.failureMessage);
        }
      } else if (!isSpecialResolution) {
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

function classifySpecialLaunch(
  approval: Approval,
  options: ApprovalRoutesOptions,
): {
  approveAlwaysError: string;
  failureMessage: string;
  preflight: (
    workspaceId: string,
    approvalId: string,
    decision: LaunchApprovalDecision,
    editedSplit?: EditedSplitPayload,
  ) => Promise<void>;
  launch: (
    workspaceId: string,
    approvalId: string,
    decision: LaunchApprovalDecision,
    editedSplit?: EditedSplitPayload,
  ) => Promise<unknown>;
} | null {
  if (approval.category === 'code_dispatch' && options.botSdlcOrchestrator) {
    const orchestrator = options.botSdlcOrchestrator;
    return {
      approveAlwaysError:
        'Approve Always is not supported for Dispatch or Project registration approvals',
      failureMessage: 'Failed to resolve dispatch Approval',
      preflight: (workspaceId, approvalId, decision, editedSplit) =>
        orchestrator.preflightCodeDispatch(workspaceId, approvalId, decision, editedSplit),
      launch: (workspaceId, approvalId, decision, editedSplit) =>
        orchestrator.resolveCodeDispatch(workspaceId, approvalId, decision, editedSplit),
    };
  }

  if (
    approval.category === 'code_spawn_continue' &&
    (approval.payload.kind === 'bot_dispatch' ||
      (approval.botId !== null && approval.codeSessionId === null)) &&
    options.botSdlcOrchestrator
  ) {
    const orchestrator = options.botSdlcOrchestrator;
    return {
      approveAlwaysError:
        'Approve Always is not supported for Dispatch or Project registration approvals',
      failureMessage: 'Failed to resolve dispatch continue Approval',
      preflight: (workspaceId, approvalId, decision) =>
        orchestrator.preflightBotSpawnContinue(workspaceId, approvalId, decision),
      launch: (workspaceId, approvalId, decision) =>
        orchestrator.resolveBotSpawnContinue(workspaceId, approvalId, decision),
    };
  }

  if (
    (approval.category === 'code_split' || approval.category === 'code_spawn_continue') &&
    options.codeSessionOrchestrator
  ) {
    const tree = options.codeSessionOrchestrator.treeOrchestrator;
    return {
      approveAlwaysError:
        'Approve Always is not supported for Split, Continue Spawning, or Project registration approvals',
      failureMessage: 'Failed to resolve tree Approval',
      preflight: (workspaceId, approvalId, decision, editedSplit) =>
        approval.category === 'code_split'
          ? tree.preflightCodeSplit(workspaceId, approvalId, decision, editedSplit)
          : tree.preflightSpawnContinue(workspaceId, approvalId, decision),
      launch: (workspaceId, approvalId, decision, editedSplit) =>
        approval.category === 'code_split'
          ? tree.resolveCodeSplit(workspaceId, approvalId, decision, editedSplit)
          : tree.resolveSpawnContinue(workspaceId, approvalId, decision),
    };
  }

  return null;
}

function specialLaunchError(c: Context<DaemonAppEnv>, err: unknown, fallback: string): Response {
  if (err instanceof CodeSessionError) {
    return c.json(err.toResponseBody(), err.status);
  }
  return c.json({ error: err instanceof Error ? err.message : fallback }, 500);
}
