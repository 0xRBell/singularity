import crypto from 'node:crypto';
import type { StorageProvider } from '@singularity/storage';
import type { ApprovalGate } from './approval-gate.js';
import type { BotSdlcOrchestrator } from './bot-sdlc-orchestrator.js';
import type { CodeSessionOrchestrator } from './code/code-session-orchestrator.js';

export interface BootCrashRecoverySummary {
  workspaceId: string;
  interruptedMessages: number;
  interruptedCodeMessages: number;
  interruptedAgentRuns: number;
  releasedWriterLocks: number;
  parkedSessions: number;
  parkedCodeSessions: number;
  interruptedRoutineRuns: number;
  expiredApprovals: number;
  resetServices: number;
  recoveredChecklists: number;
}

export interface RunBootCrashRecoveryOptions {
  storage: StorageProvider;
  workspaceId: string;
  approvalGate?: ApprovalGate;
  codeSessionOrchestrator?: CodeSessionOrchestrator;
  botSdlcOrchestrator?: BotSdlcOrchestrator;
}

/**
 * Reconciles durable state left open by an unclean daemon crash or restart:
 * - In-flight `streaming` Bot messages -> `interrupted` (preserving partial output & blocks)
 * - In-flight `streaming` Code Session messages -> `interrupted`
 * - In-flight `running` / `waiting_approval` Agent Runs -> `interrupted` (`daemon_restarted`)
 * - Held `writer` Code Session worktree locks -> `reader`
 * - Prior `warm` ACP Sessions (Bots & Code Sessions) -> `parked` (preserving `acpSessionId` for lazy `session/load`)
 * - In-flight `running` / `waiting_approval` Routine runs -> `interrupted`
 * - Orphaned `pending` Approvals (including Code Session approvals) -> `expired`
 * - Stale `running` / `starting` Service records -> `stopped` (before autostart brings them up)
 * - In-flight `in_progress` Checklist items on Conversations & Code Sessions -> `pending`
 */
export async function runBootCrashRecovery(
  options: RunBootCrashRecoveryOptions,
): Promise<BootCrashRecoverySummary> {
  const { storage, workspaceId, approvalGate, codeSessionOrchestrator, botSdlcOrchestrator } =
    options;
  const nowIso = new Date().toISOString();
  const allPendingBeforeBoot = await storage.repos.approvals.list(workspaceId, {
    status: 'pending',
  });
  const pendingSplits = allPendingBeforeBoot.filter(
    (approval) => approval.category === 'code_split',
  );
  const pendingDispatches = allPendingBeforeBoot.filter(
    (approval) => approval.category === 'code_dispatch',
  );
  const pendingSpawnContinues = allPendingBeforeBoot.filter(
    (approval) => approval.category === 'code_spawn_continue',
  );

  const interruptedMessages = await storage.repos.messages.markInFlightInterrupted(workspaceId);
  const interruptedCodeMessages =
    await storage.repos.codeMessages.markInFlightInterrupted(workspaceId);
  const interruptedAgentRuns = await storage.repos.agentRuns.markActiveInterruptedOnBoot(
    workspaceId,
    nowIso,
  );
  const releasedWriterLocks = await storage.repos.codeSessions.releaseAllWriterLocks(workspaceId);
  const parkedCodeSessions = await storage.repos.sessions.markCodeSessionsParked(workspaceId);
  const parkedRemainingSessions = await storage.repos.sessions.markAllParked(workspaceId);
  const parkedSessions = parkedCodeSessions + parkedRemainingSessions;
  const interruptedRoutineRuns =
    await storage.repos.routines.markRunningRunsInterrupted(workspaceId);

  let expiredApprovals = 0;
  if (approvalGate) {
    expiredApprovals = await approvalGate.expireOrphanedPending(workspaceId);
  } else {
    const pendingList = await storage.repos.approvals.list(workspaceId, {
      status: 'pending',
    });
    for (const approval of pendingList) {
      await storage.repos.approvals.upsert({
        ...approval,
        status: 'expired',
        resolutionNote: 'Expired on daemon restart',
        resolvedAt: nowIso,
      });
      expiredApprovals += 1;
    }
  }

  const resetServices = await storage.repos.services.resetRuntimeStatusesOnBoot(workspaceId);
  const recoveredConversationChecklists =
    await storage.repos.conversations.finalizeInFlightChecklists(workspaceId, nowIso);
  const recoveredCodeSessionChecklists =
    await storage.repos.codeSessions.finalizeInFlightChecklists(workspaceId, nowIso);
  const recoveredChecklists = recoveredConversationChecklists + recoveredCodeSessionChecklists;

  const summary: BootCrashRecoverySummary = {
    workspaceId,
    interruptedMessages,
    interruptedCodeMessages,
    interruptedAgentRuns,
    releasedWriterLocks,
    parkedSessions,
    parkedCodeSessions,
    interruptedRoutineRuns,
    expiredApprovals,
    resetServices,
    recoveredChecklists,
  };

  const totalRecovered =
    interruptedMessages +
    interruptedCodeMessages +
    interruptedAgentRuns +
    releasedWriterLocks +
    parkedSessions +
    interruptedRoutineRuns +
    expiredApprovals +
    resetServices +
    recoveredChecklists;

  if (approvalGate) {
    for (const split of pendingSplits) {
      const parentId =
        typeof split.payload.parentCodeSessionId === 'string'
          ? split.payload.parentCodeSessionId
          : split.codeSessionId;
      if (!parentId) continue;
      await approvalGate.createStandaloneApproval({
        workspaceId,
        botId: null,
        codeSessionId: parentId,
        category: 'code_split',
        title: split.title,
        payload: split.payload,
      });
    }
    for (const dispatch of pendingDispatches) {
      const botId =
        typeof dispatch.payload.botId === 'string' ? dispatch.payload.botId : dispatch.botId;
      const conversationId =
        typeof dispatch.payload.conversationId === 'string'
          ? dispatch.payload.conversationId
          : dispatch.conversationId;
      if (!botId || !conversationId) continue;
      await approvalGate.createStandaloneApproval({
        workspaceId,
        botId,
        codeSessionId: null,
        conversationId,
        category: 'code_dispatch',
        title: dispatch.title,
        payload: dispatch.payload,
      });
    }
    for (const spawnContinue of pendingSpawnContinues) {
      const isBotDispatchPause =
        spawnContinue.payload.kind === 'bot_dispatch' ||
        (spawnContinue.botId !== null && spawnContinue.codeSessionId === null);
      if (isBotDispatchPause) {
        const botId =
          typeof spawnContinue.payload.botId === 'string'
            ? spawnContinue.payload.botId
            : spawnContinue.botId;
        const conversationId =
          typeof spawnContinue.payload.conversationId === 'string'
            ? spawnContinue.payload.conversationId
            : spawnContinue.conversationId;
        if (!botId || !conversationId) continue;
        await approvalGate.createStandaloneApproval({
          workspaceId,
          botId,
          codeSessionId: null,
          conversationId,
          category: 'code_spawn_continue',
          title: spawnContinue.title,
          payload: spawnContinue.payload,
        });
        continue;
      }
      const parentId =
        typeof spawnContinue.payload.parentCodeSessionId === 'string'
          ? spawnContinue.payload.parentCodeSessionId
          : spawnContinue.codeSessionId;
      if (!parentId) continue;
      await approvalGate.createStandaloneApproval({
        workspaceId,
        botId: null,
        codeSessionId: parentId,
        category: 'code_spawn_continue',
        title: spawnContinue.title,
        payload: spawnContinue.payload,
      });
    }
  }

  if (codeSessionOrchestrator) {
    const wakes = await storage.repos.codeSessionPendingWakes.listByWorkspace(workspaceId);
    const targets = [...new Set(wakes.map((wake) => wake.targetCodeSessionId))];
    for (const targetId of targets) {
      await codeSessionOrchestrator.treeOrchestrator.deliverQueuedWakes(workspaceId, targetId);
    }
  }

  if (botSdlcOrchestrator) {
    await botSdlcOrchestrator.drainWorkspacePendingWakes(workspaceId);
  }

  if (totalRecovered > 0) {
    await storage.repos.auditLogs.append({
      id: `audit_${crypto.randomUUID()}`,
      workspaceId,
      actor: { kind: 'service', id: 'daemon', displayName: 'Singularity Daemon' },
      action: 'daemon.boot_recovery',
      targetType: 'workspace',
      targetId: workspaceId,
      detail: {
        interruptedMessages,
        interruptedCodeMessages,
        interruptedAgentRuns,
        releasedWriterLocks,
        parkedSessions,
        parkedCodeSessions,
        interruptedRoutineRuns,
        expiredApprovals,
        resetServices,
        recoveredChecklists,
      },
      createdAt: new Date().toISOString(),
    });
  }

  return summary;
}
