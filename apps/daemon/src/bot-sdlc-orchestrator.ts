import crypto from 'node:crypto';
import { resolveModelAndEffortAgainstCatalog } from '@singularity/acp';
import {
  BotDispatchInputSchema,
  BotDispatchSessionSpecSchema,
  CodeBriefSchema,
  summarizeChecklistProgress,
  type Approval,
  type Bot,
  type BotCyclePausedState,
  type BotDispatchSessionSpec,
  type ChecklistProgressSummary,
  type CodeSession,
  type Conversation,
  type EditedSplitPayload,
  type ProviderProfile,
  type PullRequestBinding,
} from '@singularity/contracts';
import type { BotPendingWake, StorageProvider } from '@singularity/storage';
import type { ApprovalGate } from './approval-gate.js';
import { CodeSessionError } from './code/code-session-error.js';
import type { CodeSessionOrchestrator } from './code/code-session-orchestrator.js';
import type { GitWorktreeService } from './code/git-worktree.js';
import {
  detectOwnsOverlapWarnings,
  formatBotDispatchNote,
  parseStoredBrief,
} from './code/orchestration-protocol.js';
import { selectDefaultWorktree } from './code/pull-request-bindings.js';
import type { WsHub } from './ws-hub.js';

export interface BotSdlcConversationHost {
  ensureDirectChatForBot(workspaceId: string, bot: Bot): Promise<Conversation>;
  isBotSessionBusy(workspaceId: string, botId: string, conversationId: string): boolean;
  triggerBotWakeTurn(params: {
    workspaceId: string;
    bot: Bot;
    conversation: Conversation;
    promptText: string;
  }): Promise<{ turnId: string; assistantMessageId: string; queued: boolean }>;
  appendSystemNote?(workspaceId: string, conversationId: string, contentMd: string): Promise<void>;
}

export interface BotSdlcOrchestratorOptions {
  storage: StorageProvider;
  gitWorktree: GitWorktreeService;
  approvalGate: ApprovalGate;
  wsHub: WsHub;
  codeSessionOrchestrator: CodeSessionOrchestrator;
  conversationHost: BotSdlcConversationHost;
}

export interface LaunchedDispatchedSession {
  id: string;
  title: string;
  projectId: string | null;
  branch: string | null;
  worktreeId: string | null;
  turnId: string;
}

export type BotDispatchResult =
  | {
      status: 'launched';
      sessions: LaunchedDispatchedSession[];
      overlapWarnings: string[];
      warnings?: string[];
    }
  | {
      status: 'pending_approval';
      approvalId: string;
      overlapWarnings: string[];
      warnings?: string[];
    }
  | {
      status: 'paused_spawn_limit';
      approvalId: string;
      unattendedDispatchCount: number;
      overlapWarnings: string[];
      warnings?: string[];
    };

export interface MessageManagerResult {
  wakeId: string;
  delivered: 'queued' | 'triggered' | 'paused_cycle_limit';
}

interface BotWakePrSummary {
  number: number;
  url: string;
  glance: string;
  state: string;
}

interface BotWakePayload {
  title: string;
  summary?: string;
  message?: string;
  updateKind?: 'escalation' | 'update';
  error?: string;
  branch: string | null;
  commitSummary?: string | null;
  diffStat: string | null;
  primaryPr: BotWakePrSummary | null;
  childPrs?: BotWakePrSummary[];
  checklistProgress: ChecklistProgressSummary | null;
}

function parseBotWakePayload(raw: string): BotWakePayload {
  try {
    const parsed = JSON.parse(raw) as Partial<BotWakePayload>;
    return {
      title: typeof parsed.title === 'string' ? parsed.title : 'Agent',
      summary: typeof parsed.summary === 'string' ? parsed.summary : undefined,
      message: typeof parsed.message === 'string' ? parsed.message : undefined,
      updateKind:
        parsed.updateKind === 'update' || parsed.updateKind === 'escalation'
          ? parsed.updateKind
          : undefined,
      error: typeof parsed.error === 'string' ? parsed.error : undefined,
      branch: typeof parsed.branch === 'string' ? parsed.branch : null,
      commitSummary: typeof parsed.commitSummary === 'string' ? parsed.commitSummary : null,
      diffStat: typeof parsed.diffStat === 'string' ? parsed.diffStat : null,
      primaryPr: parsed.primaryPr ?? null,
      childPrs: Array.isArray(parsed.childPrs) ? parsed.childPrs : undefined,
      checklistProgress: parsed.checklistProgress ?? null,
    };
  } catch {
    return {
      title: 'Agent',
      branch: null,
      commitSummary: null,
      diffStat: null,
      primaryPr: null,
      checklistProgress: null,
    };
  }
}

function normalizeSpecsForComparison(raw: unknown): string {
  const parsed = BotDispatchInputSchema.safeParse({ sessions: raw });
  if (!parsed.success) return '';
  return JSON.stringify(
    parsed.data.sessions.map((s) => ({
      title: s.title.trim(),
      projectId: s.projectId,
      baseBranch: s.baseBranch?.trim() || undefined,
      branch: s.branch?.trim() || undefined,
      providerProfileId: s.providerProfileId || undefined,
      model: s.model?.trim() || undefined,
      effort: s.effort?.trim() || undefined,
      brief: {
        goal: s.brief.goal.trim(),
        projectId: s.brief.projectId || undefined,
        baseBranch: s.brief.baseBranch?.trim() || undefined,
        owns: s.brief.owns.map((x) => x.trim()).filter(Boolean),
        constraints: s.brief.constraints.map((x) => x.trim()).filter(Boolean),
        acceptanceCheck: s.brief.acceptanceCheck.trim(),
        sharedDecisions: s.brief.sharedDecisions.map((x) => x.trim()).filter(Boolean),
        skills: Array.from(new Set((s.brief.skills ?? []).map((x) => x.trim()).filter(Boolean))),
      },
    })),
  );
}

export class BotSdlcOrchestrator {
  private readonly delivering = new Set<string>();
  private readonly retryDelivery = new Set<string>();
  private readonly launchingTargets = new Set<string>();
  private readonly dispatchQueues = new Map<string, Promise<unknown>>();

  constructor(private readonly options: BotSdlcOrchestratorOptions) {}

  private runSerializedDispatch<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.dispatchQueues.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.dispatchQueues.set(key, tail);
    void tail.finally(() => {
      if (this.dispatchQueues.get(key) === tail) {
        this.dispatchQueues.delete(key);
      }
    });
    return next;
  }

  public async dispatchCodeSessions(
    workspaceId: string,
    botId: string,
    conversationId: string,
    rawInput: unknown,
  ): Promise<BotDispatchResult> {
    return this.runSerializedDispatch(`${botId}:${conversationId}`, async () => {
      const parsed = BotDispatchInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new CodeSessionError(
          400,
          'INVALID_STATE',
          `launch_code_session requires 1–12 sessions with projectId and brief: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        );
      }

      const bot = await this.options.storage.repos.bots.getById(botId);
      if (!bot || bot.workspaceId !== workspaceId) {
        throw new CodeSessionError(404, 'NOT_FOUND', `Bot not found: ${botId}`);
      }

      const sessions = parsed.data.sessions;
      const overlapWarnings = detectOwnsOverlapWarnings(sessions);
      const warnings = await this.validateDispatchSpecs(workspaceId, bot, sessions);

      if (bot.autonomyPolicy.mode !== 'full_auto') {
        const approval = await this.options.approvalGate.createStandaloneApproval({
          workspaceId,
          botId: bot.id,
          codeSessionId: null,
          conversationId,
          category: 'code_dispatch',
          title:
            sessions.length === 1
              ? `Dispatch Code Session: ${sessions[0]!.title}`
              : `Dispatch ${sessions.length} Code Sessions`,
          payload: {
            children: sessions,
            overlapWarnings,
            botId: bot.id,
            conversationId,
          },
        });
        return {
          status: 'pending_approval',
          approvalId: approval.id,
          overlapWarnings,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }

      const workspace = await this.options.storage.repos.workspaces.getById(workspaceId);
      const pauseAt = workspace?.settings.codeSpawnPause ?? 8;
      const autoState = await this.options.storage.repos.botAutonomousState.get(
        bot.id,
        conversationId,
      );
      const currentCount = autoState?.unattendedDispatchCount ?? 0;
      if (currentCount + sessions.length > pauseAt) {
        const approval = await this.options.approvalGate.createStandaloneApproval({
          workspaceId,
          botId: bot.id,
          codeSessionId: null,
          conversationId,
          category: 'code_spawn_continue',
          title: `Unattended dispatch pause reached (${currentCount}/${pauseAt})`,
          payload: {
            kind: 'bot_dispatch',
            children: sessions,
            overlapWarnings,
            botId: bot.id,
            conversationId,
            unattendedDispatchCount: currentCount,
            codeSpawnPause: pauseAt,
          },
        });
        return {
          status: 'paused_spawn_limit',
          approvalId: approval.id,
          unattendedDispatchCount: currentCount,
          overlapWarnings,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }

      const launched = await this.launchDispatchedBatch(workspaceId, bot, conversationId, sessions);
      await this.options.storage.repos.botAutonomousState.incrementUnattendedDispatchCount(
        workspaceId,
        bot.id,
        conversationId,
        launched.length,
      );
      return {
        status: 'launched',
        sessions: launched,
        overlapWarnings,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    });
  }

  public async preflightCodeDispatch(
    workspaceId: string,
    approvalId: string,
    decision: 'approve_once' | 'deny',
    editedSplit?: EditedSplitPayload,
  ): Promise<void> {
    const { approval, botId } = await this.requireDispatchApproval(workspaceId, approvalId);
    if (decision === 'deny') return;
    await this.prepareDispatchLaunch(
      workspaceId,
      botId,
      editedSplit?.children ?? approval.payload.children,
      (issues) =>
        `Dispatch requires 1–12 valid sessions with projectId: ${issues.map((i) => i.message).join('; ')}`,
    );
  }

  public async resolveCodeDispatch(
    workspaceId: string,
    approvalId: string,
    decision: 'approve_once' | 'deny',
    editedSplit?: EditedSplitPayload,
  ): Promise<{
    status: 'launched' | 'denied';
    sessions: LaunchedDispatchedSession[];
    overlapWarnings: string[];
  }> {
    const { approval, botId, conversationId } = await this.requireDispatchApproval(
      workspaceId,
      approvalId,
    );

    if (decision === 'deny') {
      await this.resetAutonomousStateForTarget(workspaceId, botId, conversationId);
      return { status: 'denied', sessions: [], overlapWarnings: [] };
    }

    const { bot, sessions, overlapWarnings } = await this.prepareDispatchLaunch(
      workspaceId,
      botId,
      editedSplit?.children ?? approval.payload.children,
      (issues) =>
        `Dispatch requires 1–12 valid sessions with projectId: ${issues.map((i) => i.message).join('; ')}`,
    );

    await this.resetAutonomousStateForTarget(workspaceId, botId, conversationId);
    const launched = await this.launchDispatchedBatch(workspaceId, bot, conversationId, sessions);

    const actuallyEdited =
      Boolean(editedSplit) &&
      normalizeSpecsForComparison(editedSplit!.children) !==
        normalizeSpecsForComparison(approval.payload.children);
    if (actuallyEdited && this.options.conversationHost.appendSystemNote) {
      await this.options.conversationHost
        .appendSystemNote(workspaceId, conversationId, formatBotDispatchNote(sessions, true))
        .catch(() => undefined);
    }

    return { status: 'launched', sessions: launched, overlapWarnings };
  }

  public async preflightBotSpawnContinue(
    workspaceId: string,
    approvalId: string,
    decision: 'approve_once' | 'deny',
  ): Promise<void> {
    const { approval, botId } = await this.requireBotSpawnContinueApproval(workspaceId, approvalId);
    if (decision === 'deny') return;
    await this.prepareDispatchLaunch(
      workspaceId,
      botId,
      approval.payload.children,
      () => 'Paused dispatch payload is invalid',
    );
  }

  public async resolveBotSpawnContinue(
    workspaceId: string,
    approvalId: string,
    decision: 'approve_once' | 'deny',
  ): Promise<{
    status: 'launched' | 'denied';
    sessions: LaunchedDispatchedSession[];
    overlapWarnings: string[];
  }> {
    const { approval, botId, conversationId } = await this.requireBotSpawnContinueApproval(
      workspaceId,
      approvalId,
    );

    if (decision === 'deny') {
      await this.resetAutonomousStateForTarget(workspaceId, botId, conversationId);
      return { status: 'denied', sessions: [], overlapWarnings: [] };
    }

    const { bot, sessions, overlapWarnings } = await this.prepareDispatchLaunch(
      workspaceId,
      botId,
      approval.payload.children,
      () => 'Paused dispatch payload is invalid',
    );

    await this.resetAutonomousStateForTarget(workspaceId, botId, conversationId);
    const launched = await this.launchDispatchedBatch(workspaceId, bot, conversationId, sessions);
    await this.options.storage.repos.botAutonomousState.incrementUnattendedDispatchCount(
      workspaceId,
      bot.id,
      conversationId,
      launched.length,
    );
    return { status: 'launched', sessions: launched, overlapWarnings };
  }

  private async requireDispatchApproval(
    workspaceId: string,
    approvalId: string,
  ): Promise<{
    approval: Approval;
    botId: string;
    conversationId: string;
  }> {
    const approval = await this.options.storage.repos.approvals.getById(approvalId);
    if (
      !approval ||
      approval.workspaceId !== workspaceId ||
      approval.category !== 'code_dispatch'
    ) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Dispatch Approval not found: ${approvalId}`);
    }
    const botId =
      typeof approval.payload.botId === 'string' ? approval.payload.botId : approval.botId;
    const conversationId =
      typeof approval.payload.conversationId === 'string'
        ? approval.payload.conversationId
        : approval.conversationId;
    if (!botId || !conversationId) {
      throw new CodeSessionError(
        400,
        'INVALID_STATE',
        'Dispatch Approval is missing botId or conversationId',
      );
    }
    return { approval, botId, conversationId };
  }

  private async requireBotSpawnContinueApproval(
    workspaceId: string,
    approvalId: string,
  ): Promise<{
    approval: Approval;
    botId: string;
    conversationId: string;
  }> {
    const approval = await this.options.storage.repos.approvals.getById(approvalId);
    if (
      !approval ||
      approval.workspaceId !== workspaceId ||
      approval.category !== 'code_spawn_continue'
    ) {
      throw new CodeSessionError(
        404,
        'NOT_FOUND',
        `Dispatch continue Approval not found: ${approvalId}`,
      );
    }
    const botId =
      typeof approval.payload.botId === 'string' ? approval.payload.botId : approval.botId;
    const conversationId =
      typeof approval.payload.conversationId === 'string'
        ? approval.payload.conversationId
        : approval.conversationId;
    if (!botId || !conversationId) {
      throw new CodeSessionError(
        400,
        'INVALID_STATE',
        'Dispatch pause Approval is missing botId or conversationId',
      );
    }
    return { approval, botId, conversationId };
  }

  private async prepareDispatchLaunch(
    workspaceId: string,
    botId: string,
    rawSessions: unknown,
    invalidMessage: (issues: Array<{ message: string }>) => string,
  ): Promise<{
    bot: Bot;
    sessions: BotDispatchSessionSpec[];
    overlapWarnings: string[];
  }> {
    const bot = await this.options.storage.repos.bots.getById(botId);
    if (!bot || bot.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Bot not found: ${botId}`);
    }

    const parsed = BotDispatchInputSchema.safeParse({ sessions: rawSessions });
    if (!parsed.success) {
      throw new CodeSessionError(400, 'INVALID_STATE', invalidMessage(parsed.error.issues));
    }

    const sessions = parsed.data.sessions;
    const overlapWarnings = detectOwnsOverlapWarnings(sessions);
    await this.validateDispatchSpecs(workspaceId, bot, sessions);
    return { bot, sessions, overlapWarnings };
  }

  public async handleMessageManager(
    workspaceId: string,
    codeSessionId: string,
    contentMd: string,
    kind: 'escalation' | 'update' = 'escalation',
  ): Promise<MessageManagerResult> {
    const session = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!session || session.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }
    if (session.parentCodeSessionId !== null || !session.linkedBotId) {
      throw new CodeSessionError(
        403,
        'FORBIDDEN',
        'message_manager is only allowed on a Bot-managed root Code Session',
      );
    }

    const bot = await this.options.storage.repos.bots.getById(session.linkedBotId);
    if (!bot || bot.workspaceId !== workspaceId || bot.archivedAt) {
      throw new CodeSessionError(
        404,
        'NOT_FOUND',
        `Managing Bot not found: ${session.linkedBotId}`,
      );
    }

    const targetConversation = await this.resolveWakeDestination(workspaceId, bot, session);
    const payload = await this.buildWakePayload(workspaceId, session, {
      message: contentMd,
      updateKind: kind,
    });

    const wake: BotPendingWake = {
      id: `bpw_${crypto.randomUUID()}`,
      workspaceId,
      botId: bot.id,
      conversationId: targetConversation.id,
      sourceCodeSessionId: session.id,
      kind: 'escalation',
      payloadJson: JSON.stringify(payload),
      createdAt: new Date().toISOString(),
    };
    await this.options.storage.repos.botPendingWakes.insert(wake);
    const delivered = await this.deliverPendingWakes(workspaceId, bot.id, targetConversation.id);
    return { wakeId: wake.id, delivered };
  }

  public async recordRootTurnSettledWake(
    workspaceId: string,
    codeSession: CodeSession,
    outcome: 'completed' | 'failed',
    summary: string,
  ): Promise<{ botId: string; conversationId: string } | null> {
    if (codeSession.parentCodeSessionId !== null) return null;
    if (!codeSession.linkedBotId) return null;
    if (codeSession.lastTurnInitiator !== 'bot') return null;

    const bot = await this.options.storage.repos.bots.getById(codeSession.linkedBotId);
    if (!bot || bot.workspaceId !== workspaceId || bot.archivedAt) return null;

    const targetConversation = await this.resolveWakeDestination(workspaceId, bot, codeSession);
    const payload = await this.buildWakePayload(workspaceId, codeSession, {
      summary: outcome === 'completed' ? summary : undefined,
      error: outcome === 'failed' ? summary : undefined,
    });

    const wake: BotPendingWake = {
      id: `bpw_${crypto.randomUUID()}`,
      workspaceId,
      botId: bot.id,
      conversationId: targetConversation.id,
      sourceCodeSessionId: codeSession.id,
      kind: outcome,
      payloadJson: JSON.stringify(payload),
      createdAt: new Date().toISOString(),
    };
    await this.options.storage.repos.botPendingWakes.insert(wake);
    return { botId: bot.id, conversationId: targetConversation.id };
  }

  public async onRootTurnSettled(
    workspaceId: string,
    codeSession: CodeSession,
    outcome: 'completed' | 'failed',
    summary: string,
  ): Promise<void> {
    const target = await this.recordRootTurnSettledWake(workspaceId, codeSession, outcome, summary);
    if (!target) return;
    await this.deliverPendingWakes(workspaceId, target.botId, target.conversationId);
  }

  public async onRootTurnInterrupted(workspaceId: string, codeSession: CodeSession): Promise<void> {
    if (codeSession.parentCodeSessionId !== null) return;
    if (!codeSession.linkedBotId) return;
    if (codeSession.lastTurnInitiator !== 'bot') return;

    const bot = await this.options.storage.repos.bots.getById(codeSession.linkedBotId);
    if (!bot || bot.workspaceId !== workspaceId || bot.archivedAt) return;

    const targetConversation = await this.resolveWakeDestination(workspaceId, bot, codeSession);
    await this.deliverPendingWakes(workspaceId, bot.id, targetConversation.id);
  }

  public async deliverPendingWakes(
    workspaceId: string,
    botId: string,
    conversationId: string,
  ): Promise<'queued' | 'triggered' | 'paused_cycle_limit'> {
    const key = `${botId}:${conversationId}`;
    if (this.launchingTargets.has(key)) {
      return 'queued';
    }
    if (this.delivering.has(key)) {
      this.retryDelivery.add(key);
      return 'queued';
    }
    if (this.options.conversationHost.isBotSessionBusy(workspaceId, botId, conversationId)) {
      return 'queued';
    }

    const wakes = await this.options.storage.repos.botPendingWakes.listByTarget(
      botId,
      conversationId,
    );
    if (wakes.length === 0) return 'queued';

    // Wave-coalesced wakes: hold `completed` wakes while sibling managed roots
    // targeting this conversation are still running; failures and escalations wake immediately.
    const allCompletedOnly = wakes.every((w) => w.kind === 'completed');
    if (allCompletedOnly) {
      const ownedSessions = await this.options.storage.repos.codeSessions.list(workspaceId, {
        status: 'active',
        linkedBotId: botId,
      });
      const anySiblingStillRunning = ownedSessions.some((s) => {
        if (s.parentCodeSessionId !== null) return false;
        if (s.lastTurnInitiator !== 'bot') return false;
        const targetConv = s.linkedConversationId ?? conversationId;
        if (targetConv !== conversationId) return false;
        return this.options.codeSessionOrchestrator.getRuntimeState(s.id) !== 'idle';
      });
      if (anySiblingStillRunning) {
        return 'queued';
      }
    }

    this.delivering.add(key);
    try {
      const [ws, bot, conversation] = await Promise.all([
        this.options.storage.repos.workspaces.getById(workspaceId),
        this.options.storage.repos.bots.getById(botId),
        this.options.storage.repos.conversations.getById(conversationId),
      ]);
      if (!bot || bot.workspaceId !== workspaceId || bot.archivedAt) return 'queued';
      if (!conversation || conversation.workspaceId !== workspaceId || conversation.archivedAt) {
        return 'queued';
      }

      const cycleLimit = ws?.settings.botAutonomousCycleLimit ?? 6;
      const state = await this.options.storage.repos.botAutonomousState.get(botId, conversationId);
      const currentCycleCount = state?.cycleCount ?? 0;

      if (currentCycleCount >= cycleLimit) {
        await this.options.storage.repos.botAutonomousState.setCyclePaused(
          workspaceId,
          botId,
          conversationId,
          true,
        );
        const pausedState = this.buildPausedCycleState({
          conversationId,
          bot,
          cycleCount: currentCycleCount,
          cycleLimit,
          wakes,
        });
        this.options.wsHub.broadcast(workspaceId, 'bot.cycle_limit_reached', pausedState);
        return 'paused_cycle_limit';
      }

      const promptText = await this.formatBatchedWakePrompt(workspaceId, bot, wakes);
      if (this.options.conversationHost.appendSystemNote) {
        await this.options.conversationHost
          .appendSystemNote(workspaceId, conversationId, promptText)
          .catch(() => undefined);
      }
      await this.options.conversationHost.triggerBotWakeTurn({
        workspaceId,
        bot,
        conversation,
        promptText,
      });
      await this.options.storage.repos.botAutonomousState.incrementCycleCount(
        workspaceId,
        botId,
        conversationId,
      );
      await this.options.storage.repos.botPendingWakes.deleteByIds(wakes.map((w) => w.id));
      return 'triggered';
    } finally {
      this.delivering.delete(key);
      if (this.retryDelivery.delete(key)) {
        void this.deliverPendingWakes(workspaceId, botId, conversationId).catch(() => undefined);
      }
    }
  }

  public async listPausedCycles(
    workspaceId: string,
    conversationId: string,
  ): Promise<BotCyclePausedState[]> {
    const [ws, pausedRows] = await Promise.all([
      this.options.storage.repos.workspaces.getById(workspaceId),
      this.options.storage.repos.botAutonomousState.listPausedByConversation(
        workspaceId,
        conversationId,
      ),
    ]);
    const cycleLimit = ws?.settings.botAutonomousCycleLimit ?? 6;
    const result: BotCyclePausedState[] = [];
    for (const row of pausedRows) {
      const [bot, wakes] = await Promise.all([
        this.options.storage.repos.bots.getById(row.botId),
        this.options.storage.repos.botPendingWakes.listByTarget(row.botId, row.conversationId),
      ]);
      if (!bot) continue;
      result.push(
        this.buildPausedCycleState({
          conversationId: row.conversationId,
          bot,
          cycleCount: row.cycleCount,
          cycleLimit,
          wakes,
        }),
      );
    }
    return result;
  }

  public async continueCycle(
    workspaceId: string,
    conversationId: string,
    botId: string,
  ): Promise<{ ok: true; deliveredCount: number }> {
    const wakes = await this.options.storage.repos.botPendingWakes.listByTarget(
      botId,
      conversationId,
    );
    await this.options.storage.repos.botAutonomousState.reset(botId, conversationId);
    const delivered = await this.deliverPendingWakes(workspaceId, botId, conversationId);
    const deliveredCount = delivered === 'triggered' ? wakes.length : 0;
    this.options.wsHub.broadcast(workspaceId, 'bot.cycle_resumed', {
      conversationId,
      botId,
      deliveredCount,
    });
    return { ok: true, deliveredCount };
  }

  public async dismissCycle(
    workspaceId: string,
    conversationId: string,
    botId: string,
  ): Promise<{ ok: true; dismissedCount: number }> {
    const dismissedCount = await this.options.storage.repos.botPendingWakes.deleteByTarget(
      botId,
      conversationId,
    );
    await this.options.storage.repos.botAutonomousState.setCyclePaused(
      workspaceId,
      botId,
      conversationId,
      false,
    );
    this.options.wsHub.broadcast(workspaceId, 'bot.cycle_dismissed', {
      conversationId,
      botId,
      dismissedCount,
    });
    return { ok: true, dismissedCount };
  }

  public async onHumanConversationActivity(
    workspaceId: string,
    conversationId: string,
    opts?: { excludeBotIds?: ReadonlySet<string> },
  ): Promise<void> {
    const paused = await this.options.storage.repos.botAutonomousState.listPausedByConversation(
      workspaceId,
      conversationId,
    );
    await this.options.storage.repos.botAutonomousState.resetForConversation(
      workspaceId,
      conversationId,
    );
    for (const row of paused) {
      let deliveredCount = 0;
      if (!opts?.excludeBotIds?.has(row.botId)) {
        const wakes = await this.options.storage.repos.botPendingWakes.listByTarget(
          row.botId,
          conversationId,
        );
        if (wakes.length > 0) {
          try {
            const res = await this.deliverPendingWakes(workspaceId, row.botId, conversationId);
            if (res === 'triggered') deliveredCount = wakes.length;
          } catch {
            // Best-effort resume delivery
          }
        }
      }
      this.options.wsHub.broadcast(workspaceId, 'bot.cycle_resumed', {
        conversationId,
        botId: row.botId,
        deliveredCount,
      });
    }
  }

  public async drainWorkspacePendingWakes(workspaceId: string): Promise<void> {
    const wakes = await this.options.storage.repos.botPendingWakes.listByWorkspace(workspaceId);
    const seen = new Set<string>();
    for (const wake of wakes) {
      const key = `${wake.botId}:${wake.conversationId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        await this.deliverPendingWakes(workspaceId, wake.botId, wake.conversationId);
      } catch {
        // One broken Bot/profile must not abort daemon boot recovery for remaining wakes.
      }
    }
  }

  private async resetAutonomousStateForTarget(
    workspaceId: string,
    botId: string,
    conversationId: string,
  ): Promise<void> {
    const existing = await this.options.storage.repos.botAutonomousState.get(botId, conversationId);
    await this.options.storage.repos.botAutonomousState.reset(botId, conversationId);
    if (existing?.cyclePaused) {
      this.options.wsHub.broadcast(workspaceId, 'bot.cycle_resumed', {
        conversationId,
        botId,
        deliveredCount: 0,
      });
    }
  }

  private async validateDispatchSpecs(
    workspaceId: string,
    bot: Bot,
    sessions: BotDispatchSessionSpec[],
  ): Promise<string[]> {
    const worktreesByProject = new Map<
      string,
      Awaited<ReturnType<GitWorktreeService['listGitWorktrees']>>
    >();
    const seenExplicitBranches = new Set<string>();
    const warnings: string[] = [];

    for (const spec of sessions) {
      const validSpec = BotDispatchSessionSpecSchema.parse(spec);
      const brief = CodeBriefSchema.parse(validSpec.brief);
      const resolvedProjectId = validSpec.projectId ?? brief.projectId;
      if (validSpec.projectId && brief.projectId && brief.projectId !== validSpec.projectId) {
        throw new CodeSessionError(
          400,
          'INVALID_STATE',
          'Session projectId must match brief.projectId',
        );
      }

      const baseBranch = validSpec.baseBranch ?? brief.baseBranch;
      if (!resolvedProjectId && (baseBranch || validSpec.branch)) {
        throw new CodeSessionError(
          400,
          'INVALID_STATE',
          'baseBranch and branch require a projectId',
        );
      }

      if (brief.skills && brief.skills.length > 0) {
        await this.options.codeSessionOrchestrator.resolveBriefSkills(workspaceId, brief.skills);
      }

      const profile = await this.resolveDispatchProfile(
        workspaceId,
        bot,
        validSpec.providerProfileId,
      );
      if (!this.options.codeSessionOrchestrator.hasDriver(profile.driverId)) {
        throw new CodeSessionError(400, 'INVALID_STATE', `Driver not found: ${profile.driverId}`);
      }

      const fallbackModel = profile.childDefaultModel ?? profile.defaultModel ?? null;
      const modelCheck = resolveModelAndEffortAgainstCatalog({
        profileName: profile.name,
        catalog: profile.modelCatalog,
        requestedModel: validSpec.model,
        requestedEffort: validSpec.effort,
        fallbackModel,
      });
      if (!modelCheck.ok) {
        throw new CodeSessionError(400, 'INVALID_MODEL', modelCheck.error, {
          field: modelCheck.field,
          requested: modelCheck.requested,
          validOptions: modelCheck.validOptions,
        });
      }
      warnings.push(...modelCheck.warnings);

      if (!resolvedProjectId) {
        continue;
      }

      const project = await this.options.storage.repos.projects.getById(resolvedProjectId);
      if (!project || project.workspaceId !== workspaceId) {
        throw new CodeSessionError(
          400,
          'INVALID_STATE',
          `Project is not registered: ${resolvedProjectId}`,
        );
      }

      if (baseBranch) {
        const exists = await this.options.gitWorktree.refExists(project.rootPath, baseBranch);
        if (!exists) {
          throw new CodeSessionError(
            400,
            'INVALID_STATE',
            `Base branch or ref not found in Project "${project.name}": ${baseBranch}`,
          );
        }
      }

      if (validSpec.branch) {
        const branchKey = `${project.id}:${validSpec.branch}`;
        if (seenExplicitBranches.has(branchKey)) {
          throw new CodeSessionError(
            409,
            'BRANCH_CHECKED_OUT',
            `Duplicate branch "${validSpec.branch}" in dispatch batch`,
          );
        }
        seenExplicitBranches.add(branchKey);

        let existingWorktrees = worktreesByProject.get(project.id);
        if (!existingWorktrees) {
          existingWorktrees = await this.options.gitWorktree.listGitWorktrees(project.rootPath);
          worktreesByProject.set(project.id, existingWorktrees);
        }
        if (existingWorktrees.some((wt) => wt.branch === validSpec.branch)) {
          throw new CodeSessionError(
            409,
            'BRANCH_CHECKED_OUT',
            `Branch ${validSpec.branch} is already checked out in another Worktree`,
          );
        }
      }
    }

    return warnings;
  }

  private async resolveDispatchProfile(
    workspaceId: string,
    bot: Bot,
    explicitProfileId?: string,
  ): Promise<ProviderProfile> {
    const requestedId =
      explicitProfileId ?? bot.defaultCodeProviderProfileId ?? bot.defaultProviderProfileId;
    if (requestedId) {
      const found = await this.options.storage.repos.providerProfiles.getById(requestedId);
      if (found && found.workspaceId === workspaceId) {
        return found;
      }
      if (explicitProfileId) {
        throw new CodeSessionError(
          400,
          'INVALID_STATE',
          `Provider profile not found: ${explicitProfileId}`,
        );
      }
    }
    const all = await this.options.storage.repos.providerProfiles.list(workspaceId);
    const fallback = all[0];
    if (!fallback) {
      throw new CodeSessionError(400, 'INVALID_STATE', 'No Provider Profile configured');
    }
    return fallback;
  }

  private resolveDispatchModelAndEffort(
    bot: Bot,
    spec: BotDispatchSessionSpec,
    profile: ProviderProfile,
  ): { model: string | null; effort: string | null } {
    const botDefaultProfileId = bot.defaultCodeProviderProfileId ?? bot.defaultProviderProfileId;
    const canUseBotCodeModel =
      !spec.providerProfileId || spec.providerProfileId === botDefaultProfileId;

    const fallbackModel =
      canUseBotCodeModel && bot.defaultCodeModel != null && bot.defaultCodeModel.trim() !== ''
        ? bot.defaultCodeModel.trim()
        : (profile.childDefaultModel ?? profile.defaultModel ?? null);

    const normalized = resolveModelAndEffortAgainstCatalog({
      profileName: profile.name,
      catalog: profile.modelCatalog,
      requestedModel: spec.model,
      requestedEffort: spec.effort,
      fallbackModel,
    });
    const explicitModel = normalized.ok ? normalized.model : null;
    const explicitEffort = normalized.ok ? normalized.effort : null;

    const model = explicitModel !== null ? explicitModel : fallbackModel;

    const effort =
      explicitEffort !== null
        ? explicitEffort
        : canUseBotCodeModel &&
            bot.defaultCodeReasoningLevel != null &&
            bot.defaultCodeReasoningLevel.trim() !== ''
          ? bot.defaultCodeReasoningLevel.trim()
          : (profile.childDefaultReasoningLevel ?? profile.defaultReasoningLevel ?? null);

    return { model, effort };
  }

  private async launchDispatchedBatch(
    workspaceId: string,
    bot: Bot,
    conversationId: string,
    sessions: BotDispatchSessionSpec[],
  ): Promise<LaunchedDispatchedSession[]> {
    const launched: LaunchedDispatchedSession[] = [];
    const launchKey = `${bot.id}:${conversationId}`;
    this.launchingTargets.add(launchKey);
    try {
      for (const spec of sessions) {
        const profile = await this.resolveDispatchProfile(workspaceId, bot, spec.providerProfileId);
        const { model, effort } = this.resolveDispatchModelAndEffort(bot, spec, profile);
        const result = await this.options.codeSessionOrchestrator.createDispatchedRootSession(
          workspaceId,
          {
            title: spec.title,
            projectId: spec.projectId ?? spec.brief.projectId,
            baseBranch: spec.baseBranch ?? spec.brief.baseBranch,
            branch: spec.branch,
            providerProfileId: profile.id,
            model,
            effort,
            brief: CodeBriefSchema.parse(spec.brief),
            linkedBotId: bot.id,
            linkedConversationId: conversationId,
          },
        );
        launched.push(result);
      }
    } finally {
      this.launchingTargets.delete(launchKey);
    }
    void this.deliverPendingWakes(workspaceId, bot.id, conversationId).catch(() => undefined);
    return launched;
  }

  private async resolveWakeDestination(
    workspaceId: string,
    bot: Bot,
    session: CodeSession,
  ): Promise<Conversation> {
    if (session.linkedConversationId) {
      const linked = await this.options.storage.repos.conversations.getById(
        session.linkedConversationId,
      );
      if (linked && linked.workspaceId === workspaceId && !linked.archivedAt) {
        return linked;
      }
    }
    return this.options.conversationHost.ensureDirectChatForBot(workspaceId, bot);
  }

  private async buildWakePayload(
    workspaceId: string,
    session: CodeSession,
    extra: {
      summary?: string;
      error?: string;
      message?: string;
      updateKind?: 'escalation' | 'update';
    },
  ): Promise<BotWakePayload> {
    let mounts: Awaited<ReturnType<CodeSessionOrchestrator['getCodeSession']>> extends infer R
      ? R extends { mounts: infer M }
        ? M
        : never
      : never;
    let primaryPr: PullRequestBinding | null;
    let descendantPrs: PullRequestBinding[];
    try {
      const [detail, tree] = await Promise.all([
        this.options.codeSessionOrchestrator.getCodeSession(workspaceId, session.id),
        this.options.codeSessionOrchestrator.getCodeSessionTree(workspaceId, session.id, {
          includeArchived: true,
        }),
      ]);
      mounts = detail?.mounts ?? [];
      primaryPr = tree?.root.primaryPullRequest ?? detail?.primaryPullRequest ?? null;
      descendantPrs = tree?.root.descendantPullRequestBindings ?? [];
    } catch {
      mounts = [];
      primaryPr = null;
      descendantPrs = [];
    }
    const defaultWt = selectDefaultWorktree(mounts);
    let commitSummary: string | null = null;
    let diffStat: string | null = null;
    if (defaultWt) {
      const brief = parseStoredBrief(session.briefJson);
      const project = await this.options.storage.repos.projects.getById(defaultWt.projectId);
      const baseRef = brief?.baseBranch ?? project?.defaultBranch ?? 'main';
      try {
        const commits = await this.options.gitWorktree.getBranchCommitSummary(
          defaultWt.path,
          baseRef,
        );
        if (commits) {
          if (commits.commitsAhead > 0) {
            const pushNote = commits.pushed ? 'pushed' : `${commits.unpushedCommits} unpushed`;
            commitSummary = `${commits.commitsAhead} commit${commits.commitsAhead === 1 ? '' : 's'} ahead of ${commits.baseRef} (${commits.filesChanged} file${commits.filesChanged === 1 ? '' : 's'}, +${commits.insertions}/-${commits.deletions}, ${pushNote})`;
          } else {
            commitSummary = `0 commits ahead of ${commits.baseRef}`;
          }
        }
      } catch {
        commitSummary = null;
      }
      try {
        const diff = await this.options.gitWorktree.getWorktreeDiffSummary(defaultWt.path);
        const files = diff.summary.filesChanged;
        if (files > 0) {
          diffStat = `${files} uncommitted file${files === 1 ? '' : 's'} (+${diff.summary.insertions}/-${diff.summary.deletions})`;
        } else if (!commitSummary) {
          diffStat = 'clean working tree';
        }
      } catch {
        diffStat = null;
      }
    }

    const childPrSummaries: BotWakePrSummary[] = [];
    const seenPrKeys = new Set<string>();
    if (primaryPr) {
      seenPrKeys.add(`${primaryPr.host}/${primaryPr.owner}/${primaryPr.repo}#${primaryPr.number}`);
    }
    for (const pr of descendantPrs) {
      const key = `${pr.host}/${pr.owner}/${pr.repo}#${pr.number}`;
      if (seenPrKeys.has(key)) continue;
      seenPrKeys.add(key);
      childPrSummaries.push({
        number: pr.number,
        url: pr.url,
        glance: pr.glance,
        state: pr.state,
      });
    }

    return {
      title: session.title,
      ...(extra.summary ? { summary: extra.summary.slice(0, 1800) } : {}),
      ...(extra.error ? { error: extra.error.slice(0, 1200) } : {}),
      ...(extra.message ? { message: extra.message.slice(0, 1800) } : {}),
      ...(extra.updateKind ? { updateKind: extra.updateKind } : {}),
      branch: defaultWt?.branch ?? null,
      commitSummary,
      diffStat,
      primaryPr: primaryPr
        ? {
            number: primaryPr.number,
            url: primaryPr.url,
            glance: primaryPr.glance,
            state: primaryPr.state,
          }
        : null,
      ...(childPrSummaries.length > 0 ? { childPrs: childPrSummaries } : {}),
      checklistProgress: summarizeChecklistProgress(session.checklist),
    };
  }

  private async formatBatchedWakePrompt(
    workspaceId: string,
    bot: Bot,
    wakes: BotPendingWake[],
  ): Promise<string> {
    const lines = [
      `## Agent Updates for @${bot.slug}`,
      'The following managed root Agent update(s) settled since your last turn (compact summaries only; use `read_code_session` or inspect branches read-only if you need deeper details):',
    ];

    for (const wake of wakes) {
      const payload = parseBotWakePayload(wake.payloadJson);
      const label =
        wake.kind === 'escalation'
          ? payload.updateKind === 'update'
            ? 'Update'
            : 'Escalation'
          : wake.kind === 'failed'
            ? 'Failed'
            : 'Completed';
      const metaParts: string[] = [];
      if (payload.branch) metaParts.push(`branch: ${payload.branch}`);
      if (payload.commitSummary) metaParts.push(payload.commitSummary);
      if (payload.diffStat) metaParts.push(payload.diffStat);
      if (payload.primaryPr) {
        metaParts.push(
          `Pull Request #${payload.primaryPr.number} (${payload.primaryPr.glance}) ${payload.primaryPr.url}`,
        );
      }
      if (payload.checklistProgress) {
        const cp = payload.checklistProgress;
        metaParts.push(
          `checklist: ${cp.completed}/${cp.total}${cp.currentStepTitle ? ` (${cp.currentStepTitle})` : ''}`,
        );
      }
      lines.push(
        metaParts.length > 0
          ? `- [${label}] ${payload.title} (${metaParts.join(' · ')})`
          : `- [${label}] ${payload.title}`,
      );
      if (payload.childPrs && payload.childPrs.length > 0) {
        lines.push(
          `  Child Pull Requests: ${payload.childPrs.map((pr) => `#${pr.number} (${pr.glance}) ${pr.url}`).join(', ')}`,
        );
      }
      if (payload.message) {
        lines.push(`  Message: ${payload.message}`);
      } else if (payload.error) {
        lines.push(`  Error: ${payload.error}`);
      } else if (payload.summary) {
        lines.push(`  Summary: ${payload.summary}`);
      }
    }

    const ownedSessions = await this.options.storage.repos.codeSessions.list(workspaceId, {
      status: 'active',
      linkedBotId: bot.id,
    });
    const stillRunning = ownedSessions.filter(
      (s) =>
        s.parentCodeSessionId === null &&
        this.options.codeSessionOrchestrator.getRuntimeState(s.id) !== 'idle',
    );
    lines.push(
      stillRunning.length > 0
        ? `Still running managed roots: ${stillRunning.map((s) => `${s.title} (${this.options.codeSessionOrchestrator.getRuntimeState(s.id)})`).join(', ')}`
        : 'Still running managed roots: none',
    );
    lines.push(
      'Review what landed, coordinate next steps or steer if needed (remember ~2-retry cap before escalating), and give the human a concise update.',
    );

    return lines.join('\n');
  }

  private buildPausedCycleState(params: {
    conversationId: string;
    bot: Bot;
    cycleCount: number;
    cycleLimit: number;
    wakes: BotPendingWake[];
  }): BotCyclePausedState {
    const titles = Array.from(
      new Set(params.wakes.map((w) => parseBotWakePayload(w.payloadJson).title).filter(Boolean)),
    );
    return {
      conversationId: params.conversationId,
      botId: params.bot.id,
      botSlug: params.bot.slug,
      cycleCount: params.cycleCount,
      cycleLimit: params.cycleLimit,
      pendingWakeCount: params.wakes.length,
      sessionTitles: titles,
    };
  }
}
