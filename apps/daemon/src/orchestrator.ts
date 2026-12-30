import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  appendTextBlock,
  finalizeChecklistInFlight,
  finalizeInFlightBlocks,
  isChecklistResolved,
  ProviderModelCatalogSchema,
  stripTrailingErrorBlocks,
  upsertCompactionBlock,
  type Bot,
  type Checklist,
  type ChecklistItem,
  type Conversation,
  type McpServerConfig,
  type Message,
  type MessageBlock,
  type PolicyRule,
  type ProviderModelCatalog,
  type ProviderProfile,
  type QueuedTurnSummary,
  type RotateConversationSessionResponse,
  type RotatedSessionSummary,
  type SessionContextType,
  type SessionPointer,
  type SessionRotationPolicy,
  type TriggeredTurnSummary,
  type UnattendedApprovalMode,
  type Workspace,
} from '@singularity/contracts';
import { applyTurnUsage, persistContextFromEvent } from './provider-usage.js';
import {
  buildHandoffContextPack,
  checkPathAccess,
  createExecutionIsolator,
  DEFAULT_HANDOFF_MAX_CHARS,
  DEFAULT_HANDOFF_MAX_MESSAGES,
  DEFAULT_ROTATION_HANDOFF_MAX_CHARS,
  DEFAULT_ROUTINE_CONTEXT_MAX_CHARS,
  DEFAULT_SESSION_IDLE_TTL_MS,
  formatArchivedTranscript,
  makeSessionKey,
  resolveEffectiveProviderDirs,
  resolveRealPathSafe,
  SessionPool,
  type AcpSessionHandle,
  type AcpTurnEvent,
  type ExecutionIsolator,
  type HandoffReason,
  type IsolationPolicy,
  type PermissionRequest,
  type PermissionResolution,
  type PromptContentBlock,
  type ProviderDriver,
  type SpawnSessionParams,
} from '@singularity/acp';
import type { StorageProvider, StoredAttachment } from '@singularity/storage';
import {
  attachmentHookMetadata,
  buildAttachmentDeliveryPlan,
  buildAttachmentPromptBlocks,
  collectConversationIdsForDelivery,
  listMemberConversationReadPaths,
} from './attachments/delivery.js';
import { createDefaultImageProcessor, type ImageProcessor } from './attachments/image-processor.js';
import {
  extractApprovalFields,
  inspectCodeLooseShellCommand,
  type ApprovalGate,
} from './approval-gate.js';
import type { BotSdlcOrchestrator } from './bot-sdlc-orchestrator.js';
import type {
  BotConsultRunParams,
  BotConsultRunResult,
  CodeSessionOrchestrator,
} from './code/code-session-orchestrator.js';
import type {
  HarnessDelegationResult,
  HarnessMcpServer,
  HarnessPingResult,
  HarnessSessionContext,
} from './harness-mcp.js';
import { parseBotMentions } from './mentions.js';
import type { PluginManager } from './plugin-manager.js';
import type { ProviderRuntimeAdapter } from './routes/providers.js';
import { composeSystemPromptParts, type SkillContextSummary } from './system-prompt.js';
import type { WsHub } from './ws-hub.js';

const DELTA_CHECKPOINT_INTERVAL_MS = 200;

function appendDeltaToContentMd(
  currentContentMd: string,
  prevBlocks: readonly MessageBlock[],
  safeDelta: string,
): string {
  if (!safeDelta) return currentContentMd;
  const lastBlock = prevBlocks[prevBlocks.length - 1];
  const needsSeparator =
    currentContentMd.length > 0 &&
    lastBlock !== undefined &&
    lastBlock.kind !== 'text' &&
    !/\s$/.test(currentContentMd) &&
    !/^\s/.test(safeDelta);
  return needsSeparator ? `${currentContentMd}\n\n${safeDelta}` : currentContentMd + safeDelta;
}

export interface TurnOrchestratorOptions {
  storage: StorageProvider;
  wsHub: WsHub;
  approvalGate: ApprovalGate;
  runtime: ProviderRuntimeAdapter;
  harnessMcp?: HarnessMcpServer;
  pluginManager?: PluginManager;
  isolator?: ExecutionIsolator;
  imageProcessor?: ImageProcessor;
  appInternalRoot?: string;
  sessionIdleTtlMs?: number;
  sessionReapIntervalMs?: number;
  distillationTimeoutMs?: number;
  isBotGardening?: (botId: string) => boolean;
}

interface ActiveTurn {
  turnId: string;
  sessionKey: string;
  conversationId: string;
  workspaceId: string;
  botId: string;
  messageId: string;
  traceId: string | null;
  hopCount: number;
  sessionHandle: AcpSessionHandle | null;
  cancelled: boolean;
  settledPromise: Promise<void>;
  resolveSettled: () => void;
  /** Allows in-flight harness delegation calls to append/update live MessageBlocks on this turn. */
  applyLiveBlock?: (block: MessageBlock) => void;
}

export interface RoutineTurnContext {
  routineRunId: string;
  routineTriggerPayload?: unknown;
  unattendedApprovalMode: UnattendedApprovalMode;
  approvalTimeoutMs: number | null;
  scopedAllowlist: PolicyRule[];
  onApprovalWaitChange?: (state: 'waiting_approval' | 'running') => void | Promise<void>;
}

interface QueuedTurnJob {
  activeTurn: ActiveTurn;
  workspaceId: string;
  conversation: Conversation;
  bot: Bot;
  profile: ProviderProfile;
  driver: ProviderDriver;
  model?: string;
  reasoningLevel?: string;
  promptText: string;
  assistantMessage: Message;
  triggeringUserMessageId?: string;
  handoffReason?: HandoffReason;
  forceFreshSession?: boolean;
  suppressAutoMentions?: boolean;
  readOnlyWorktreePaths?: string[];
  extraConversationReadPaths?: string[];
  extraAttachments?: StoredAttachment[];
  routineContext?: RoutineTurnContext;
  onTurnEvent?: (event: AcpTurnEvent) => void;
}

interface PausedTraceTrigger {
  kind: 'mention' | 'ping' | 'delegation';
  conversationId: string;
  workspaceId: string;
  traceId: string;
  hopCount: number;
  fromBotId: string;
  fromBotSlug: string;
  targetBotId: string;
  targetBotSlug: string;
  promptText: string;
  task?: string;
  providerProfileId?: string;
  parentMessageId?: string | null;
}

interface TraceBudgetState {
  workspaceId: string;
  conversationId: string;
  hopsUsed: number;
  maxHops: number;
  pausedTriggers: PausedTraceTrigger[];
}

interface ActiveDelegation {
  delegationId: string;
  delegationTurnId: string;
  parentTurnId: string | null;
  targetBotId: string;
  isDispatchedTurn: boolean;
  handle: AcpSessionHandle | null;
  cancelled: boolean;
  settledPromise: Promise<void>;
  resolveSettled: () => void;
}

const MAX_TRACKED_TRACES = 200;
export const MAX_MEMORY_INDEX_FILES = 30;
export const MAX_MEMORY_INDEX_CHARS = 6_000;
export const MAX_MEMORY_INDEX_READ_BYTES = 24 * 1024;
export const DEFAULT_DISTILLATION_TIMEOUT_MS = 60_000;
const MAX_DISTILLATION_TRANSCRIPT_CHARS = 16_000;
const MAX_ACTIVE_MEMORY_SCAN_CEILING = 500;
const HANDOFF_ARCHIVE_FILE_RE = /^handoff-.*\.md$/i;
const PARALLEL_MENTION_NOTE_PREFIX_RE = /^\[Singularity Channel Note:[^\]]*\]\s*/;

export const DEFAULT_SESSION_ROTATION_POLICY: SessionRotationPolicy = {
  idleRotateHours: 24,
  maxTurnsPerSession: 40,
  distillMinTurns: 4,
  handoffTailMessages: 6,
};

export function resolveSessionRotationPolicy(
  workspace: Workspace | null,
  bot: Bot,
): SessionRotationPolicy {
  const wsPolicy = workspace?.settings?.sessionRotation;
  const botOverride = bot.memorySettings?.rotationOverride;

  const base: SessionRotationPolicy = {
    idleRotateHours:
      wsPolicy?.idleRotateHours !== undefined
        ? wsPolicy.idleRotateHours
        : DEFAULT_SESSION_ROTATION_POLICY.idleRotateHours,
    maxTurnsPerSession:
      wsPolicy?.maxTurnsPerSession !== undefined
        ? wsPolicy.maxTurnsPerSession
        : DEFAULT_SESSION_ROTATION_POLICY.maxTurnsPerSession,
    distillMinTurns: wsPolicy?.distillMinTurns ?? DEFAULT_SESSION_ROTATION_POLICY.distillMinTurns,
    handoffTailMessages:
      wsPolicy?.handoffTailMessages ?? DEFAULT_SESSION_ROTATION_POLICY.handoffTailMessages,
  };

  if (!botOverride) return base;

  return {
    idleRotateHours:
      botOverride.idleRotateHours !== undefined
        ? botOverride.idleRotateHours
        : base.idleRotateHours,
    maxTurnsPerSession:
      botOverride.maxTurnsPerSession !== undefined
        ? botOverride.maxTurnsPerSession
        : base.maxTurnsPerSession,
    distillMinTurns:
      botOverride.distillMinTurns !== undefined
        ? botOverride.distillMinTurns
        : base.distillMinTurns,
    handoffTailMessages:
      botOverride.handoffTailMessages !== undefined
        ? botOverride.handoffTailMessages
        : base.handoffTailMessages,
  };
}

export function shouldRotateSession(params: {
  pointer: SessionPointer | null | undefined;
  conversationKind: Conversation['kind'];
  policy: SessionRotationPolicy;
  nowMs?: number;
}): 'turn_limit' | 'idle_age' | null {
  const { pointer, conversationKind, policy } = params;
  if (!pointer) return null;
  const turnCount = pointer.turnCount ?? 0;
  if (!pointer.acpSessionId && turnCount === 0) return null;

  if (policy.maxTurnsPerSession !== null && turnCount >= policy.maxTurnsPerSession) {
    return 'turn_limit';
  }

  if (
    (conversationKind === 'direct_chat' || conversationKind === 'channel') &&
    policy.idleRotateHours !== null
  ) {
    const lastActiveMs = Date.parse(pointer.lastActiveAt);
    const nowMs = params.nowMs ?? Date.now();
    if (
      Number.isFinite(lastActiveMs) &&
      nowMs - lastActiveMs > policy.idleRotateHours * 3_600_000
    ) {
      return 'idle_age';
    }
  }

  return null;
}

const ALLOWED_MEMORY_SANDBOX_TOOLS = new Set([
  'read_text_file',
  'write_text_file',
  'workspace_browse',
  'fs/read_text_file',
  'fs/write_text_file',
  'singularity-harness__workspace_browse',
]);

/**
 * Evaluates a permission request inside the strict memory-only sandbox used by
 * silent distillation turns. Allows ONLY read_text_file, write_text_file, and
 * workspace_browse targeting paths strictly inside `memoryDirReal` (verified via
 * `realpath` containment). Automatically denies shell, external MCP tools, and
 * any path outside `bots/<slug>/memory/`.
 */
export function isMemoryOnlyPermissionAllowed(
  request: PermissionRequest,
  memoryDirReal: string,
  cwd: string,
): boolean {
  if (request.category !== 'file_write' && request.category !== 'mcp_tool') {
    return false;
  }

  const payload = request.payload ?? {};
  const extracted = extractApprovalFields(request.category, payload, request.title);
  const rawToolName = (
    extracted.toolName ??
    (typeof payload.toolName === 'string' ? payload.toolName : undefined) ??
    (typeof payload.name === 'string' ? payload.name : undefined) ??
    (typeof payload.method === 'string' ? payload.method : undefined)
  )
    ?.trim()
    .toLowerCase();

  if (request.category === 'mcp_tool') {
    if (!rawToolName || !ALLOWED_MEMORY_SANDBOX_TOOLS.has(rawToolName)) {
      return false;
    }
  } else if (rawToolName && !ALLOWED_MEMORY_SANDBOX_TOOLS.has(rawToolName)) {
    return false;
  }

  const rawPath =
    extracted.path ??
    (typeof payload.path === 'string' ? payload.path : undefined) ??
    (typeof payload.filePath === 'string' ? payload.filePath : undefined) ??
    (typeof payload.directory === 'string' ? payload.directory : undefined);

  const isBrowse =
    rawToolName === 'workspace_browse' || rawToolName === 'singularity-harness__workspace_browse';

  const effectivePath = rawPath?.trim() ? rawPath.trim() : isBrowse ? cwd : '';
  if (!effectivePath) {
    return false;
  }

  const candidate = path.isAbsolute(effectivePath)
    ? effectivePath
    : path.resolve(cwd, effectivePath);

  let resolved: string;
  let resolvedRoot: string;
  try {
    resolved = resolveRealPathSafe(candidate);
    resolvedRoot = resolveRealPathSafe(memoryDirReal);
  } catch {
    return false;
  }

  const normalizedRoot = resolvedRoot.endsWith(path.sep) ? resolvedRoot.slice(0, -1) : resolvedRoot;

  return resolved === normalizedRoot || resolved.startsWith(`${normalizedRoot}${path.sep}`);
}

function formatParallelMentionPrompt(
  conversation: Conversation,
  targetBot: Bot,
  addressedBots: Bot[],
  promptText: string,
): string {
  if (conversation.kind !== 'channel' && conversation.kind !== 'thread') {
    return promptText;
  }
  const otherPeers = addressedBots.filter((b) => b.id !== targetBot.id).map((b) => `@${b.slug}`);
  if (otherPeers.length === 0) {
    return promptText;
  }
  const surface =
    conversation.kind === 'channel'
      ? `Channel #${conversation.title}`
      : `Thread "${conversation.title}"`;
  const peerList = otherPeers.join(', ');
  const backtickExample = `\`${otherPeers[0]}\``;
  return [
    `[Singularity Channel Note: This message in ${surface} also addressed ${peerList} directly — they are already replying in parallel. Handle only the part addressed to @${targetBot.slug}. Do not call delegate_to_bot, ping_bot, or answer on their behalf unless explicitly asked, and wrap peer handles in backticks (${backtickExample}) if referring to them without triggering another turn.]`,
    '',
    promptText,
  ].join('\n');
}

type DriverTerminalState =
  | { kind: 'completed' }
  | { kind: 'interrupted'; reason?: string }
  | { kind: 'failed'; error: string }
  | null;

function createActiveTurn(params: {
  turnId: string;
  sessionKey: string;
  conversationId: string;
  workspaceId: string;
  botId: string;
  messageId: string;
  traceId: string | null;
  hopCount: number;
}): ActiveTurn {
  let resolveSettled = () => {};
  const settledPromise = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  return {
    ...params,
    sessionHandle: null,
    cancelled: false,
    settledPromise,
    resolveSettled,
  };
}

function summarizePromptPreview(text: string, maxLen = 120): string {
  const cleaned = text.replace(PARALLEL_MENTION_NOTE_PREFIX_RE, '');
  const single = cleaned.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1).trimEnd()}…`;
}

export class TurnOrchestrator {
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly activeTurnBySession = new Map<string, ActiveTurn>();
  private readonly activeTurnByMessage = new Map<string, ActiveTurn>();
  private readonly activeDelegations = new Map<string, ActiveDelegation>();
  private readonly queuedTurnsBySession = new Map<string, QueuedTurnJob[]>();
  private readonly traceBudgets = new Map<string, TraceBudgetState>();
  private readonly harnessTokensBySession = new Map<string, string>();
  private readonly sessionSpawnEpoch = new Map<string, number>();
  private readonly sessionReadOnlyFingerprint = new Map<string, string>();
  private readonly botConfigEpoch = new Map<string, number>();
  private readonly inFlightDirectChats = new Map<string, Promise<Conversation>>();
  private readonly checklistQueues = new Map<string, Promise<void>>();
  private readonly rotatingSessions = new Set<string>();
  private readonly activeEphemeralBotOps = new Map<string, number>();
  private isBotGardeningCheck?: (botId: string) => boolean;
  private globalConfigEpoch = 0;
  private readonly sessionPool: SessionPool;
  private readonly explicitIsolator?: ExecutionIsolator;
  private readonly imageProcessor: ImageProcessor;
  private readonly appInternalRoot: string;
  private readonly distillationTimeoutMs: number;
  private daemonBaseUrl: string | null = null;
  private codeSessionOrchestrator?: CodeSessionOrchestrator;
  private botSdlcOrchestrator?: BotSdlcOrchestrator;

  constructor(private readonly options: TurnOrchestratorOptions) {
    this.explicitIsolator = options.isolator;
    this.imageProcessor = options.imageProcessor ?? createDefaultImageProcessor();
    this.appInternalRoot =
      options.appInternalRoot ??
      process.env.SINGULARITY_HOME ??
      path.join(os.homedir(), '.singularity');
    this.distillationTimeoutMs = options.distillationTimeoutMs ?? DEFAULT_DISTILLATION_TIMEOUT_MS;
    this.isBotGardeningCheck = options.isBotGardening;

    this.sessionPool = new SessionPool({
      idleTtlMs: options.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS,
      reapIntervalMs: options.sessionReapIntervalMs,
      onPark: async (entry) => {
        this.revokeHarnessToken(entry.key);
        this.sessionSpawnEpoch.delete(entry.key);
        try {
          const existing = await this.options.storage.repos.sessions.getByKey(
            entry.workspaceId,
            entry.botId,
            entry.contextType,
            entry.contextId,
          );
          // A deleted Channel or Thread no longer has a pointer to park.
          if (!existing && (entry.contextType === 'channel' || entry.contextType === 'thread'))
            return;
          if (existing && existing.acpSessionId !== entry.acpSessionId) {
            // A newer session replaced this one; do not regress its pointer to parked
            return;
          }
          const parkedAt = new Date(entry.lastActiveAt).toISOString();
          await this.options.storage.repos.sessions.upsert({
            id: existing?.id ?? `sess_${crypto.randomUUID()}`,
            workspaceId: entry.workspaceId,
            botId: entry.botId,
            contextType: entry.contextType,
            contextId: entry.contextId,
            providerProfileId: entry.providerProfileId,
            acpSessionId: entry.acpSessionId,
            state: 'parked',
            turnCount: existing?.turnCount ?? 0,
            rotatedAt: existing?.rotatedAt ?? null,
            lastRotatedMessageId: existing?.lastRotatedMessageId ?? null,
            lastActiveAt: parkedAt,
            createdAt: existing?.createdAt ?? parkedAt,
          });
        } catch {
          // Best-effort persistence on idle park
        }
      },
    });
    this.sessionPool.startReaper();

    if (options.harnessMcp) {
      options.harnessMcp.setCallbacks({
        pingBot: (params) => this.handleHarnessPingBot(params),
        delegateToBot: (params) => this.handleHarnessDelegateToBot(params),
      });
    }
  }

  public setDaemonBaseUrl(url: string): void {
    this.daemonBaseUrl = url.replace(/\/+$/, '');
  }

  public getSessionPool(): SessionPool {
    return this.sessionPool;
  }

  public setBotGardeningCheck(fn: (botId: string) => boolean): void {
    this.isBotGardeningCheck = fn;
  }

  private incrementEphemeralBotOp(botId: string): void {
    this.activeEphemeralBotOps.set(botId, (this.activeEphemeralBotOps.get(botId) ?? 0) + 1);
  }

  private decrementEphemeralBotOp(botId: string): void {
    const next = (this.activeEphemeralBotOps.get(botId) ?? 0) - 1;
    if (next <= 0) {
      this.activeEphemeralBotOps.delete(botId);
    } else {
      this.activeEphemeralBotOps.set(botId, next);
    }
  }

  public hasActiveWorkForBot(botId: string): boolean {
    if (this.sessionPool.listEntries().some((entry) => entry.botId === botId && entry.busy)) {
      return true;
    }
    for (const turn of this.activeTurnBySession.values()) {
      if (turn.botId === botId) {
        return true;
      }
    }
    return (this.activeEphemeralBotOps.get(botId) ?? 0) > 0;
  }

  /**
   * Invalidates warm sessions when Bots or Workspace isolation/prompt settings change.
   * Idle sessions are evicted immediately; busy sessions are marked stale and re-spawn
   * with fresh IsolationPolicy and system prompts on their next turn.
   */
  public async invalidateWarmSessions(botId?: string): Promise<void> {
    const ws = await this.options.storage.repos.workspaces.getDefault();
    if (ws) {
      // Clear persisted ACP session IDs so session/load does not resurrect a session
      // with stale system prompts, overrideBasePrompt, or isolation settings.
      await this.options.storage.repos.sessions.clearAcpSessionIds(ws.id, botId).catch(() => {});
    }

    if (botId) {
      this.botConfigEpoch.set(botId, (this.botConfigEpoch.get(botId) ?? 0) + 1);
      for (const entry of this.sessionPool.listEntries()) {
        if (entry.botId === botId && !entry.busy) {
          this.revokeHarnessToken(entry.key);
          this.sessionSpawnEpoch.delete(entry.key);
          await this.sessionPool.evict(entry.key);
        }
      }
      return;
    }

    this.globalConfigEpoch += 1;
    await this.sessionPool.evictIdle();
  }

  private getRequiredEpoch(botId: string): number {
    return this.globalConfigEpoch * 1_000_000 + (this.botConfigEpoch.get(botId) ?? 0);
  }

  private async resolveWorkspace(workspaceId: string): Promise<Workspace | null> {
    return (
      (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
      (await this.options.storage.repos.workspaces.getDefault())
    );
  }

  private isBotBusy(botId: string): boolean {
    for (const turn of this.activeTurns.values()) {
      if (turn.botId === botId && !turn.cancelled) return true;
    }
    for (const del of this.activeDelegations.values()) {
      if (del.targetBotId === botId && !del.cancelled) return true;
    }
    return false;
  }

  private broadcastBotIdleIfUnbusy(
    workspaceId: string,
    botId: string,
    conversationId: string,
  ): void {
    if (!this.isBotBusy(botId)) {
      this.options.wsHub.broadcast(workspaceId, 'bot.status_changed', {
        botId,
        conversationId,
        status: 'idle',
      });
    }
  }

  public hasActiveTurnForConversation(conversationId: string): boolean {
    for (const turn of this.activeTurns.values()) {
      if (turn.conversationId === conversationId) {
        return true;
      }
    }
    return false;
  }

  private enqueueConversationChecklistOp<T>(
    conversationId: string,
    op: () => Promise<T>,
  ): Promise<T> {
    const prev = this.checklistQueues.get(conversationId) ?? Promise.resolve();
    const result = prev.then(op, op);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.checklistQueues.set(conversationId, tail);
    void tail.finally(() => {
      if (this.checklistQueues.get(conversationId) === tail) {
        this.checklistQueues.delete(conversationId);
      }
    });
    return result;
  }

  private clearResolvedConversationChecklistIfNeeded(
    workspaceId: string,
    conversationId: string,
  ): Promise<void> {
    return this.enqueueConversationChecklistOp(conversationId, async () => {
      const latest = await this.options.storage.repos.conversations.getById(conversationId);
      if (!latest || !isChecklistResolved(latest.checklist)) {
        return;
      }
      await this.options.storage.repos.conversations.setChecklist(conversationId, null);
      this.options.wsHub.broadcast(workspaceId, 'conversation.checklist_updated', {
        conversationId,
        checklist: null,
      });
    });
  }

  public dismissChecklist(
    workspaceId: string,
    conversationId: string,
  ): Promise<{ status: 'ok' } | { status: 'not_found' } | { status: 'turn_running' }> {
    return this.enqueueConversationChecklistOp(conversationId, async () => {
      const conv = await this.options.storage.repos.conversations.getById(conversationId);
      if (!conv || conv.workspaceId !== workspaceId) {
        return { status: 'not_found' };
      }
      if (this.hasActiveTurnForConversation(conversationId)) {
        return { status: 'turn_running' };
      }
      await this.options.storage.repos.conversations.setChecklist(conversationId, null);
      this.options.wsHub.broadcast(workspaceId, 'conversation.checklist_updated', {
        conversationId,
        checklist: null,
      });
      return { status: 'ok' };
    });
  }

  private updateConversationChecklistFromPlan(params: {
    workspaceId: string;
    conversationId: string;
    bot: Bot;
    turnId: string;
    steps: readonly ChecklistItem[];
  }): Promise<void> {
    return this.enqueueConversationChecklistOp(params.conversationId, async () => {
      if (params.steps.length === 0) {
        await this.options.storage.repos.conversations.setChecklist(params.conversationId, null);
        this.options.wsHub.broadcast(params.workspaceId, 'conversation.checklist_updated', {
          conversationId: params.conversationId,
          checklist: null,
        });
        return;
      }

      const redactedItems: ChecklistItem[] = [];
      for (const step of params.steps) {
        const title = this.redactText(step.title).trim();
        if (!title) continue;
        redactedItems.push({ title, status: step.status });
      }
      if (redactedItems.length === 0) {
        return;
      }

      const checklist: Checklist = {
        items: redactedItems,
        actorBotId: params.bot.id,
        actorBotSlug: params.bot.slug,
        turnId: params.turnId,
        updatedAt: new Date().toISOString(),
      };
      await this.options.storage.repos.conversations.setChecklist(params.conversationId, checklist);
      this.options.wsHub.broadcast(params.workspaceId, 'conversation.checklist_updated', {
        conversationId: params.conversationId,
        checklist,
      });
    });
  }

  private finalizeConversationChecklistForTurn(
    workspaceId: string,
    conversationId: string,
    turnId: string,
    terminal: 'pending' | 'failed',
  ): Promise<void> {
    return this.enqueueConversationChecklistOp(conversationId, async () => {
      const conv = await this.options.storage.repos.conversations.getById(conversationId);
      if (!conv?.checklist || conv.checklist.turnId !== turnId) {
        return;
      }
      const next = finalizeChecklistInFlight(conv.checklist, terminal, new Date().toISOString());
      if (!next) {
        return;
      }
      await this.options.storage.repos.conversations.setChecklist(conversationId, next);
      this.options.wsHub.broadcast(workspaceId, 'conversation.checklist_updated', {
        conversationId,
        checklist: next,
      });
    });
  }

  public listQueuedTurns(conversationId: string): QueuedTurnSummary[] {
    const result: QueuedTurnSummary[] = [];
    for (const queue of this.queuedTurnsBySession.values()) {
      let pos = 0;
      for (const job of queue) {
        if (job.conversation.id === conversationId && !job.activeTurn.cancelled) {
          pos += 1;
          result.push({
            turnId: job.activeTurn.turnId,
            messageId: job.assistantMessage.id,
            conversationId: job.conversation.id,
            botId: job.bot.id,
            promptPreview: summarizePromptPreview(job.promptText),
            position: pos,
          });
        }
      }
    }
    return result;
  }

  /**
   * Resolves addressing rules for Direct Chats, Channels, and Threads, persists the
   * human message, mints a fresh traceId (hopCount = 0), and starts all addressed Bots
   * in parallel (with per-session queueing/steering for same-Bot turns).
   */
  public setCodeSessionOrchestrator(codeSessionOrchestrator: CodeSessionOrchestrator): void {
    this.codeSessionOrchestrator = codeSessionOrchestrator;
  }

  public setBotSdlcOrchestrator(botSdlcOrchestrator: BotSdlcOrchestrator): void {
    this.botSdlcOrchestrator = botSdlcOrchestrator;
  }

  public isBotSessionBusy(workspaceId: string, botId: string, conversationId: string): boolean {
    for (const kind of ['direct_chat', 'channel', 'thread'] as const) {
      const key = makeSessionKey(workspaceId, botId, kind, conversationId);
      if (
        this.activeTurnBySession.has(key) ||
        (this.queuedTurnsBySession.get(key)?.length ?? 0) > 0
      ) {
        return true;
      }
    }
    return false;
  }

  public async ensureDirectChatForBot(workspaceId: string, bot: Bot): Promise<Conversation> {
    return this.ensureDirectChat(workspaceId, bot);
  }

  public async appendSystemNote(
    workspaceId: string,
    conversationId: string,
    contentMd: string,
  ): Promise<void> {
    const now = new Date().toISOString();
    const noteMessage: Message = {
      id: `msg_${crypto.randomUUID()}`,
      workspaceId,
      conversationId,
      actor: { kind: 'service', id: 'singularity', displayName: 'Singularity' },
      turnId: null,
      providerProfileId: null,
      status: 'completed',
      contentMd,
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    };
    await this.options.storage.repos.messages.upsert(noteMessage);
    this.options.wsHub.broadcast(workspaceId, 'message.created', {
      conversationId,
      message: noteMessage,
    });
  }

  public async triggerBotWakeTurn(params: {
    workspaceId: string;
    bot: Bot;
    conversation: Conversation;
    promptText: string;
  }): Promise<{ turnId: string; assistantMessageId: string; queued: boolean }> {
    const profileId =
      (params.conversation.kind === 'direct_chat'
        ? params.conversation.selectedProviderProfileId
        : null) ?? params.bot.defaultProviderProfileId;
    const profile = await this.options.storage.repos.providerProfiles.getById(profileId);
    if (!profile || profile.workspaceId !== params.workspaceId) {
      throw new Error(`Provider profile not found: ${profileId}`);
    }
    const driver = this.options.runtime.getDriver(profile.driverId);
    if (!driver) {
      throw new Error(`Driver not found: ${profile.driverId}`);
    }

    const ws = await this.resolveWorkspace(params.workspaceId);
    const traceId = `trace_${crypto.randomUUID()}`;
    this.ensureTraceBudget(
      traceId,
      params.workspaceId,
      params.conversation.id,
      ws?.maxAutonomousHops ?? 6,
    );

    const dispatched = await this.dispatchBotTurn({
      workspaceId: params.workspaceId,
      conversation: params.conversation,
      bot: params.bot,
      profile,
      driver,
      model:
        params.conversation.kind === 'direct_chat'
          ? (params.conversation.selectedModelId ?? undefined)
          : undefined,
      reasoningLevel:
        params.conversation.kind === 'direct_chat'
          ? (params.conversation.selectedReasoningLevel ?? undefined)
          : undefined,
      promptText: params.promptText,
      traceId,
      hopCount: 0,
      mode: 'queue',
    });

    return {
      turnId: dispatched.turnId,
      assistantMessageId: dispatched.assistantMessage.id,
      queued: dispatched.queued,
    };
  }

  public async collectBotReadOnlyRepoPaths(workspaceId: string, botId: string): Promise<string[]> {
    const paths = new Set<string>();
    const [projects, sessions, allMounts, allWorktrees] = await Promise.all([
      this.options.storage.repos.projects.list(workspaceId),
      this.options.storage.repos.codeSessions.list(workspaceId, { status: 'active' }),
      this.options.storage.repos.codeSessions.listMountsByWorkspace(workspaceId),
      this.options.storage.repos.worktrees.listByWorkspace(workspaceId),
    ]);
    for (const project of projects) {
      if (project.rootPath) paths.add(project.rootPath);
    }

    const sessionById = new Map(sessions.map((s) => [s.id, s]));
    const ownedSessionIds = new Set<string>();
    for (const session of sessions) {
      let cur: typeof session | undefined = session;
      const visited = new Set<string>();
      while (cur && cur.parentCodeSessionId && !visited.has(cur.id)) {
        visited.add(cur.id);
        cur = sessionById.get(cur.parentCodeSessionId);
      }
      if ((cur?.linkedBotId ?? session.linkedBotId) === botId) {
        ownedSessionIds.add(session.id);
      }
    }

    const worktreeById = new Map(allWorktrees.map((w) => [w.id, w]));
    for (const mount of allMounts) {
      if (!ownedSessionIds.has(mount.codeSessionId)) continue;
      const wt = worktreeById.get(mount.worktreeId);
      if (wt?.path) paths.add(wt.path);
    }

    return Array.from(paths).sort();
  }

  public async sendHumanMessage(params: {
    workspaceId: string;
    actorId: string;
    conversation: Conversation;
    contentMd: string;
    providerProfileId?: string;
    model?: string;
    reasoningLevel?: string;
    mode?: 'queue' | 'steer';
    referencedCodeSessionIds?: string[];
    attachmentIds?: string[];
  }): Promise<{
    userMessage: Message;
    assistantMessage?: Message;
    assistantMessages: Message[];
    turnId: string | null;
    turns: TriggeredTurnSummary[];
    traceId: string;
    queued: boolean;
  }> {
    const mode = params.mode ?? 'queue';
    const traceId = `trace_${crypto.randomUUID()}`;
    const nowMs = Date.now();

    const targetBots = await this.resolveAddressedBots(
      params.workspaceId,
      params.conversation,
      params.contentMd,
    );

    // Pre-validate profiles & drivers before writing messages so invalid requests fail cleanly with 400
    const resolvedTargets: Array<{
      bot: Bot;
      profile: ProviderProfile;
      driver: ProviderDriver;
    }> = [];

    for (const bot of targetBots) {
      const profileId = params.providerProfileId ?? bot.defaultProviderProfileId;
      const profile = await this.options.storage.repos.providerProfiles.getById(profileId);
      if (!profile || profile.workspaceId !== params.workspaceId) {
        const err = new Error('Provider profile not found');
        (err as unknown as { status: number }).status = 400;
        throw err;
      }
      const driver = this.options.runtime.getDriver(profile.driverId);
      if (!driver) {
        const err = new Error(`Driver not found: ${profile.driverId}`);
        (err as unknown as { status: number }).status = 400;
        throw err;
      }
      resolvedTargets.push({ bot, profile, driver });
    }

    const refBlocks: MessageBlock[] = [];
    const refContextSections: string[] = [];
    const referencedReadOnlyPaths = new Set<string>();
    if (
      this.codeSessionOrchestrator &&
      Array.isArray(params.referencedCodeSessionIds) &&
      params.referencedCodeSessionIds.length > 0
    ) {
      const uniqueIds = Array.from(
        new Set(params.referencedCodeSessionIds.map((id) => id.trim()).filter(Boolean)),
      ).slice(0, 10);
      for (const csId of uniqueIds) {
        const snapshot = await this.codeSessionOrchestrator.buildCodeSessionContextSnapshot(
          params.workspaceId,
          csId,
        );
        if (!snapshot) continue;
        const primaryMount = snapshot.mounts[0];
        refBlocks.push({
          kind: 'code_session_ref',
          codeSessionId: snapshot.codeSession.id,
          title: snapshot.codeSession.title,
          ...(primaryMount?.projectName ? { projectName: primaryMount.projectName } : {}),
          branch: primaryMount?.worktree.branch ?? null,
        });
        refContextSections.push(this.codeSessionOrchestrator.formatSnapshotForBot(snapshot));
        for (const roPath of snapshot.readOnlyPaths) {
          referencedReadOnlyPaths.add(roPath);
        }
      }
    }

    const referencedCodeContextPrefix =
      refContextSections.length > 0
        ? [
            '<referenced_code_sessions>',
            'The human attached the following Code Session(s) to this message for reference. You may also call read_code_session(codeSessionId) for fresher details:',
            ...refContextSections,
            '</referenced_code_sessions>',
          ].join('\n')
        : null;

    const userMessage: Message = {
      id: `msg_${crypto.randomUUID()}`,
      workspaceId: params.workspaceId,
      conversationId: params.conversation.id,
      actor: { kind: 'human', id: params.actorId },
      turnId: null,
      providerProfileId: null,
      status: 'completed',
      contentMd: params.contentMd,
      blocks: refBlocks,
      attachments: [],
      traceId,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };

    await this.options.storage.repos.messages.upsert(userMessage);
    const boundUserMessage = await this.bindHumanAttachments(
      params.workspaceId,
      params.conversation.id,
      userMessage,
      params.attachmentIds ?? [],
    );
    this.options.wsHub.broadcast(params.workspaceId, 'message.created', {
      conversationId: params.conversation.id,
      message: boundUserMessage,
    });
    if (this.botSdlcOrchestrator) {
      await this.botSdlcOrchestrator
        .onHumanConversationActivity(params.workspaceId, params.conversation.id, {
          excludeBotIds: new Set(resolvedTargets.map((t) => t.bot.id)),
        })
        .catch(() => undefined);
    } else {
      await this.options.storage.repos.botAutonomousState
        .resetForConversation(params.workspaceId, params.conversation.id)
        .catch(() => undefined);
    }
    void this.options.pluginManager
      ?.runHooks(
        params.workspaceId,
        'on_message',
        {
          workspaceId: params.workspaceId,
          conversationId: params.conversation.id,
          messageId: boundUserMessage.id,
          actor: boundUserMessage.actor,
          contentMd: boundUserMessage.contentMd,
          attachments: attachmentHookMetadata(boundUserMessage.attachments ?? []),
        },
        { target: params.conversation.title },
      )
      .catch(() => undefined);

    const ws = await this.resolveWorkspace(params.workspaceId);
    this.ensureTraceBudget(
      traceId,
      params.workspaceId,
      params.conversation.id,
      ws?.maxAutonomousHops ?? 6,
    );

    const assistantMessages: Message[] = [];
    const turns: TriggeredTurnSummary[] = [];

    // Trigger all addressed Bots concurrently (different Bots have independent sessionKeys)
    const addressedBots = resolvedTargets.map((t) => t.bot);
    const dispatched = await Promise.all(
      resolvedTargets.map((target, index) =>
        this.dispatchBotTurn({
          workspaceId: params.workspaceId,
          conversation: params.conversation,
          bot: target.bot,
          profile: target.profile,
          driver: target.driver,
          model: params.model,
          reasoningLevel: params.reasoningLevel,
          promptText: (() => {
            const basePrompt = referencedCodeContextPrefix
              ? `${referencedCodeContextPrefix}\n\n${params.contentMd}`
              : params.contentMd;
            return formatParallelMentionPrompt(
              params.conversation,
              target.bot,
              addressedBots,
              basePrompt,
            );
          })(),
          traceId,
          hopCount: 0,
          mode,
          readOnlyWorktreePaths:
            referencedReadOnlyPaths.size > 0 ? Array.from(referencedReadOnlyPaths) : undefined,
          triggeringUserMessageId: boundUserMessage.id,
          createdAtMs: nowMs + 1 + index,
        }),
      ),
    );

    for (const item of dispatched) {
      assistantMessages.push(item.assistantMessage);
      turns.push({
        turnId: item.turnId,
        messageId: item.assistantMessage.id,
        botId: item.assistantMessage.actor.id,
        queued: item.queued,
      });
    }

    return {
      userMessage: boundUserMessage,
      assistantMessage: assistantMessages[0],
      assistantMessages,
      turnId: turns[0]?.turnId ?? null,
      turns,
      traceId,
      queued: turns.length > 0 && turns.every((t) => t.queued),
    };
  }

  private async collectDelegatedAttachments(session: {
    workspaceId: string;
    conversationId: string;
  }): Promise<{ attachments: StoredAttachment[]; readPaths: string[] }> {
    const ws = await this.resolveWorkspace(session.workspaceId);
    const history = await this.options.storage.repos.messages.listByConversation(
      session.conversationId,
      { limit: 50 },
    );
    const triggering = [...history]
      .reverse()
      .find((message) => message.actor.kind === 'human' && (message.attachments?.length ?? 0) > 0);
    if (!triggering || !ws?.rootPath) {
      return { attachments: [], readPaths: [] };
    }
    const attachments = await this.options.storage.repos.attachments.listByMessageIds([
      triggering.id,
    ]);
    return {
      attachments,
      readPaths: attachments.map((attachment) => path.join(ws.rootPath, attachment.relativePath)),
    };
  }

  private async bindHumanAttachments(
    workspaceId: string,
    conversationId: string,
    userMessage: Message,
    attachmentIds: string[],
  ): Promise<Message> {
    if (attachmentIds.length === 0) {
      return { ...userMessage, attachments: userMessage.attachments ?? [] };
    }
    const bound = await this.options.storage.repos.attachments.bindToMessage({
      workspaceId,
      conversationId,
      messageId: userMessage.id,
      attachmentIds,
      nowIso: new Date().toISOString(),
    });
    if (!bound.ok) {
      await this.options.storage.repos.messages.deleteById(userMessage.id);
      const err = new Error(bound.error);
      (err as unknown as { status: number }).status = bound.status;
      throw err;
    }
    return { ...userMessage, attachments: bound.attachments };
  }

  /**
   * Legacy single-bot send helper retained for backwards compatibility.
   */
  public async sendUserMessage(params: {
    workspaceId: string;
    actorId: string;
    conversation: Conversation;
    bot: Bot;
    profile: ProviderProfile;
    driver: ProviderDriver;
    contentMd: string;
    referencedCodeSessionIds?: string[];
    mode?: 'queue' | 'steer';
  }): Promise<{
    userMessage: Message;
    assistantMessage: Message;
    turnId: string;
    queued: boolean;
  }> {
    const mode = params.mode ?? 'queue';
    const traceId = `trace_${crypto.randomUUID()}`;
    const nowMs = Date.now();

    const refBlocks: MessageBlock[] = [];
    const refContextSections: string[] = [];
    const referencedReadOnlyPaths = new Set<string>();
    if (
      this.codeSessionOrchestrator &&
      Array.isArray(params.referencedCodeSessionIds) &&
      params.referencedCodeSessionIds.length > 0
    ) {
      const uniqueIds = Array.from(
        new Set(params.referencedCodeSessionIds.map((id) => id.trim()).filter(Boolean)),
      ).slice(0, 10);
      for (const csId of uniqueIds) {
        const snapshot = await this.codeSessionOrchestrator.buildCodeSessionContextSnapshot(
          params.workspaceId,
          csId,
        );
        if (!snapshot) continue;
        const primaryMount = snapshot.mounts[0];
        refBlocks.push({
          kind: 'code_session_ref',
          codeSessionId: snapshot.codeSession.id,
          title: snapshot.codeSession.title,
          ...(primaryMount?.projectName ? { projectName: primaryMount.projectName } : {}),
          branch: primaryMount?.worktree.branch ?? null,
        });
        refContextSections.push(this.codeSessionOrchestrator.formatSnapshotForBot(snapshot));
        for (const roPath of snapshot.readOnlyPaths) {
          referencedReadOnlyPaths.add(roPath);
        }
      }
    }

    const userMessage: Message = {
      id: `msg_${crypto.randomUUID()}`,
      workspaceId: params.workspaceId,
      conversationId: params.conversation.id,
      actor: { kind: 'human', id: params.actorId },
      turnId: null,
      providerProfileId: null,
      status: 'completed',
      contentMd: params.contentMd,
      blocks: refBlocks,
      attachments: [],
      traceId,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };
    await this.options.storage.repos.messages.upsert(userMessage);
    this.options.wsHub.broadcast(params.workspaceId, 'message.created', {
      conversationId: params.conversation.id,
      message: userMessage,
    });
    if (this.botSdlcOrchestrator) {
      await this.botSdlcOrchestrator
        .onHumanConversationActivity(params.workspaceId, params.conversation.id, {
          excludeBotIds: new Set([params.bot.id]),
        })
        .catch(() => undefined);
    } else {
      await this.options.storage.repos.botAutonomousState
        .resetForConversation(params.workspaceId, params.conversation.id)
        .catch(() => undefined);
    }
    void this.options.pluginManager
      ?.runHooks(
        params.workspaceId,
        'on_message',
        {
          workspaceId: params.workspaceId,
          conversationId: params.conversation.id,
          messageId: userMessage.id,
          actor: userMessage.actor,
          contentMd: userMessage.contentMd,
        },
        { target: params.conversation.title },
      )
      .catch(() => undefined);

    const dispatched = await this.dispatchBotTurn({
      workspaceId: params.workspaceId,
      conversation: params.conversation,
      bot: params.bot,
      profile: params.profile,
      driver: params.driver,
      promptText: params.contentMd,
      traceId,
      hopCount: 0,
      mode,
      triggeringUserMessageId: userMessage.id,
      createdAtMs: nowMs + 1,
    });

    return {
      userMessage,
      assistantMessage: dispatched.assistantMessage,
      turnId: dispatched.turnId,
      queued: dispatched.queued,
    };
  }

  /**
   * Triggers a Bot turn on behalf of a Routine, recording a canonical Routine-authored
   * trigger message, passing unattended approval posture, and returning handles to await
   * completion or cancel (e.g. for `cancel_previous` overlap policy).
   *
   * When `sessionMode` is `'fresh'` (the default), spawns an isolated ephemeral ACP
   * session without touching `SessionPool` or the destination conversation's
   * `SessionPointer`, and closes the handle immediately upon turn settlement.
   */
  public async triggerRoutineBotTurn(params: {
    workspaceId: string;
    routineId: string;
    routineName: string;
    routineRunId: string;
    conversation: Conversation;
    bot: Bot;
    providerProfileId?: string;
    promptText: string;
    routineTriggerPayload?: unknown;
    sessionMode?: 'fresh' | 'reuse';
    recentContextMessages?: number;
    unattendedApprovalMode: UnattendedApprovalMode;
    approvalTimeoutMs: number | null;
    scopedAllowlist: PolicyRule[];
    onApprovalWaitChange?: (state: 'waiting_approval' | 'running') => void | Promise<void>;
  }): Promise<{
    conversationId: string;
    triggerMessageId: string;
    assistantMessageId: string;
    turnId: string;
    settledPromise: Promise<void>;
    cancel: () => Promise<boolean>;
    getOutcome: () => Promise<{ status: 'completed' | 'interrupted' | 'failed'; error?: string }>;
  }> {
    const profileId = params.providerProfileId ?? params.bot.defaultProviderProfileId;
    const profile = await this.options.storage.repos.providerProfiles.getById(profileId);
    if (!profile || profile.workspaceId !== params.workspaceId) {
      throw new Error(`Provider profile not found: ${profileId}`);
    }
    const driver = this.options.runtime.getDriver(profile.driverId);
    if (!driver) {
      throw new Error(`Driver not found: ${profile.driverId}`);
    }

    const traceId = `trace_${crypto.randomUUID()}`;
    const nowMs = Date.now();
    const triggerMessage: Message = {
      id: `msg_${crypto.randomUUID()}`,
      workspaceId: params.workspaceId,
      conversationId: params.conversation.id,
      actor: { kind: 'routine', id: params.routineId, displayName: params.routineName },
      turnId: null,
      providerProfileId: null,
      status: 'completed',
      contentMd: params.promptText,
      blocks: [],
      traceId,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };

    await this.options.storage.repos.messages.upsert(triggerMessage);
    this.options.wsHub.broadcast(params.workspaceId, 'message.created', {
      conversationId: params.conversation.id,
      message: triggerMessage,
    });

    const ws = await this.resolveWorkspace(params.workspaceId);
    this.ensureTraceBudget(
      traceId,
      params.workspaceId,
      params.conversation.id,
      ws?.maxAutonomousHops ?? 6,
    );

    const sessionMode = params.sessionMode ?? 'fresh';
    if (sessionMode === 'fresh') {
      return this.executeFreshRoutineBotTurn({
        workspace: ws,
        workspaceId: params.workspaceId,
        conversation: params.conversation,
        bot: params.bot,
        profile,
        driver,
        promptText: params.promptText,
        triggerMessage,
        traceId,
        createdAtMs: nowMs + 1,
        recentContextMessages: params.recentContextMessages ?? 0,
        routineContext: {
          routineRunId: params.routineRunId,
          routineTriggerPayload: params.routineTriggerPayload,
          unattendedApprovalMode: params.unattendedApprovalMode,
          approvalTimeoutMs: params.approvalTimeoutMs,
          scopedAllowlist: params.scopedAllowlist,
          onApprovalWaitChange: params.onApprovalWaitChange,
        },
      });
    }

    const dispatched = await this.dispatchBotTurn({
      workspaceId: params.workspaceId,
      conversation: params.conversation,
      bot: params.bot,
      profile,
      driver,
      promptText: params.promptText,
      traceId,
      hopCount: 0,
      mode: 'queue',
      triggeringUserMessageId: triggerMessage.id,
      createdAtMs: nowMs + 1,
      routineContext: {
        routineRunId: params.routineRunId,
        routineTriggerPayload: params.routineTriggerPayload,
        unattendedApprovalMode: params.unattendedApprovalMode,
        approvalTimeoutMs: params.approvalTimeoutMs,
        scopedAllowlist: params.scopedAllowlist,
        onApprovalWaitChange: params.onApprovalWaitChange,
      },
    });

    const settledPromise = dispatched.settledPromise;

    return {
      conversationId: params.conversation.id,
      triggerMessageId: triggerMessage.id,
      assistantMessageId: dispatched.assistantMessage.id,
      turnId: dispatched.turnId,
      settledPromise,
      cancel: () => this.cancelTurn(dispatched.turnId, params.conversation.id),
      getOutcome: async () => {
        const finalMsg = await this.options.storage.repos.messages.getById(
          dispatched.assistantMessage.id,
        );
        if (!finalMsg || finalMsg.status === 'completed') {
          return { status: 'completed' };
        }
        if (finalMsg.status === 'interrupted') {
          return { status: 'interrupted' };
        }
        return {
          status: 'failed',
          error: finalMsg.contentMd || 'Bot turn failed',
        };
      },
    };
  }

  /**
   * Executes a Routine Bot turn in a fresh ephemeral ACP Session that is never
   * inserted into `SessionPool`, never reads or mutates the destination conversation's
   * `SessionPointer`, and closes its ACP handle immediately in `finally`.
   */
  private async executeFreshRoutineBotTurn(params: {
    workspace: Workspace | null;
    workspaceId: string;
    conversation: Conversation;
    bot: Bot;
    profile: ProviderProfile;
    driver: ProviderDriver;
    promptText: string;
    triggerMessage: Message;
    traceId: string;
    createdAtMs: number;
    recentContextMessages: number;
    routineContext: RoutineTurnContext;
  }): Promise<{
    conversationId: string;
    triggerMessageId: string;
    assistantMessageId: string;
    turnId: string;
    settledPromise: Promise<void>;
    cancel: () => Promise<boolean>;
    getOutcome: () => Promise<{ status: 'completed' | 'interrupted' | 'failed'; error?: string }>;
  }> {
    const { workspace: ws, workspaceId, conversation, bot, profile, driver } = params;
    const turnId = `turn_${crypto.randomUUID()}`;
    const ts = new Date(params.createdAtMs).toISOString();
    const isBotDefaultProfile = profile.id === bot.defaultProviderProfileId;
    const effectiveModel =
      (isBotDefaultProfile ? bot.defaultModel : null) ?? profile.defaultModel ?? null;
    const effectiveReasoningLevel =
      (isBotDefaultProfile ? (bot.defaultReasoningLevel ?? null) : null) ??
      profile.defaultReasoningLevel ??
      null;

    let mutableMessage: Message = {
      id: `msg_${crypto.randomUUID()}`,
      workspaceId,
      conversationId: conversation.id,
      actor: { kind: 'bot', id: bot.id, displayName: bot.name },
      turnId,
      providerProfileId: profile.id,
      model: effectiveModel,
      reasoningLevel: effectiveReasoningLevel,
      status: 'streaming',
      contentMd: '',
      blocks: [],
      traceId: params.traceId,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: ts,
      updatedAt: ts,
    };

    await this.options.storage.repos.messages.upsert(mutableMessage);

    let cancelled = false;
    let handle: AcpSessionHandle | null = null;
    let driverTerminal: DriverTerminalState = null;

    this.incrementEphemeralBotOp(bot.id);
    const runPromise = (async (): Promise<void> => {
      try {
        const allBots = await this.options.storage.repos.bots.list(workspaceId);
        const cwd = ws?.rootPath ? path.join(ws.rootPath, 'bots', bot.slug) : process.cwd();
        const isolator =
          this.explicitIsolator ??
          createExecutionIsolator(Boolean(ws?.isolationGlobalEnabled && bot.isolationEnabled));

        const [promptCtx, effectiveMcpServers, providerEnv, channelMemberBots, registeredProjects] =
          await Promise.all([
            this.buildPromptContext(ws, workspaceId, bot),
            this.buildEffectiveMcpServers(workspaceId, bot, profile),
            this.resolveProviderEnv(workspaceId, profile),
            conversation.kind === 'channel'
              ? this.resolveChannelMemberBots(workspaceId, conversation)
              : conversation.kind === 'thread'
                ? this.resolveThreadMemberBots(workspaceId, conversation)
                : Promise.resolve(undefined),
            this.options.storage.repos.projects.list(workspaceId),
          ]);
        const providerReadWritePaths = resolveEffectiveProviderDirs(driver, profile, providerEnv);
        const isolationPolicy = await this.buildIsolationPolicy(ws, workspaceId, bot, {
          providerReadWritePaths,
        });

        const systemPromptParts = composeSystemPromptParts({
          workspace: ws,
          bot,
          conversation,
          peerBots: allBots,
          channelMemberBots,
          enabledSkills: promptCtx.enabledSkills,
          registeredProjects,
          memoryFiles: promptCtx.memoryFiles,
          memoryIndexContent: promptCtx.memoryIndexContent,
          memoryBudgetPressure: promptCtx.memoryBudgetPressure,
          userRules: promptCtx.userRules,
          workspaceRules: promptCtx.workspaceRules,
          botRules: promptCtx.botRules,
          routineTriggerPayload: params.routineContext.routineTriggerPayload,
        });

        let contextPrefix: string | undefined;
        if (params.recentContextMessages > 0) {
          const recentHistory = await this.options.storage.repos.messages.listByConversation(
            conversation.id,
            { limit: params.recentContextMessages + 8 },
          );
          const excludeIds = new Set([params.triggerMessage.id, mutableMessage.id]);
          const eligible = recentHistory.filter(
            (m) => !excludeIds.has(m.id) && (m.contentMd.trim().length > 0 || m.blocks.length > 0),
          );
          const recentSlice = eligible.slice(-params.recentContextMessages);
          if (recentSlice.length > 0) {
            const botSlugById: Record<string, string> = {};
            for (const b of allBots) {
              botSlugById[b.id] = b.slug;
            }
            const pack = buildHandoffContextPack({
              botSlug: bot.slug,
              botName: bot.name,
              conversationKind: conversation.kind,
              conversationTitle: conversation.title,
              conversationTopic: conversation.topic,
              toProviderProfileName: profile.name,
              reason: 'routine_context',
              messages: recentSlice,
              botSlugById,
              maxMessages: params.recentContextMessages,
              maxChars: DEFAULT_ROUTINE_CONTEXT_MAX_CHARS,
            });
            contextPrefix = pack?.promptPrefix;
          }
        }

        const memoryNudge = `[Routine Memory Note: This is a fresh Routine run. Only update bots/${bot.slug}/memory/ for durable state changes, not routine run chatter.]`;
        const effectivePrompt = contextPrefix
          ? `${contextPrefix}\n\n${params.promptText}\n\n${memoryNudge}`
          : `${params.promptText}\n\n${memoryNudge}`;

        const harnessToken = this.options.harnessMcp?.issueToken({
          workspaceId,
          botId: bot.id,
          botSlug: bot.slug,
          conversationId: conversation.id,
          messageId: mutableMessage.id,
          traceId: params.traceId,
          hopCount: 0,
        });

        this.options.wsHub.broadcast(workspaceId, 'turn.started', {
          conversationId: conversation.id,
          messageId: mutableMessage.id,
          turnId,
          botId: bot.id,
          providerProfileId: profile.id,
          ...(mutableMessage.model ? { model: mutableMessage.model } : {}),
          ...(mutableMessage.reasoningLevel
            ? { reasoningLevel: mutableMessage.reasoningLevel }
            : {}),
        });

        try {
          handle = await this.sessionPool.spawnEphemeral({
            driver,
            spawnParams: {
              profile,
              botId: bot.id,
              cwd,
              mcpServers: [...this.buildHarnessMcpServers(harnessToken), ...effectiveMcpServers],
              ...(effectiveModel ? { model: effectiveModel } : {}),
              ...(effectiveReasoningLevel ? { reasoningLevel: effectiveReasoningLevel } : {}),
              ...(bot.autonomyPolicy.mode === 'full_auto'
                ? { permissionMode: 'auto' as const }
                : {}),
              systemPrompt: systemPromptParts.fullText
                ? {
                    mode: bot.overrideBasePrompt ? 'override' : 'append',
                    text: systemPromptParts.fullText,
                    stableText: systemPromptParts.stableText,
                  }
                : undefined,
              isolator,
              isolationPolicy,
              env: providerEnv,
              onEvent: (event) => {
                if (cancelled) return;
                persistContextFromEvent({
                  storage: this.options.storage,
                  workspaceId,
                  providerProfileId: profile.id,
                  event,
                });
                mutableMessage = applyTurnUsage(mutableMessage, event);
                if (event.type === 'message.delta' && event.delta) {
                  const safeDelta = this.redactText(event.delta);
                  const nextContentMd = appendDeltaToContentMd(
                    mutableMessage.contentMd,
                    mutableMessage.blocks,
                    safeDelta,
                  );
                  mutableMessage = {
                    ...mutableMessage,
                    contentMd: nextContentMd,
                    blocks: appendTextBlock(mutableMessage.blocks, safeDelta),
                    updatedAt: new Date().toISOString(),
                  };
                  this.options.wsHub.broadcast(workspaceId, 'turn.delta', {
                    conversationId: conversation.id,
                    messageId: mutableMessage.id,
                    turnId,
                    delta: safeDelta,
                  });
                  return;
                }

                const blockSnapshot = this.applyBlockEvent(mutableMessage.blocks, event);
                if (blockSnapshot) {
                  mutableMessage = {
                    ...mutableMessage,
                    updatedAt: new Date().toISOString(),
                  };
                  this.options.wsHub.broadcast(workspaceId, 'turn.block', {
                    conversationId: conversation.id,
                    messageId: mutableMessage.id,
                    turnId,
                    block: blockSnapshot,
                  });
                  return;
                }

                if (event.type === 'turn.completed') {
                  driverTerminal = { kind: 'completed' };
                } else if (event.type === 'turn.interrupted') {
                  driverTerminal = { kind: 'interrupted', reason: event.reason };
                } else if (event.type === 'turn.failed') {
                  driverTerminal = { kind: 'failed', error: this.redactText(event.error) };
                }
              },
              onPermissionRequest: async (request) => {
                const payload: Record<string, unknown> = { ...request.payload };
                const checkMode = payload.readOnly === true ? 'read' : 'write';
                if (
                  (request.category === 'file_write' || payload.readOnly === true) &&
                  typeof payload.outsideWorkspace !== 'boolean'
                ) {
                  const { path: targetPath } = extractApprovalFields(
                    request.category,
                    payload,
                    request.title,
                  );
                  if (isolationPolicy && targetPath) {
                    try {
                      const access = checkPathAccess(targetPath, checkMode, isolationPolicy, cwd);
                      payload.outsideWorkspace = !access.allowed;
                    } catch {
                      payload.outsideWorkspace = true;
                    }
                  }
                }
                const hookGate = await this.evaluateBeforeToolHook({
                  workspaceId,
                  conversationId: conversation.id,
                  bot,
                  category: request.category,
                  title: request.title,
                  payload,
                });
                if (hookGate.action === 'deny') {
                  return { decision: 'deny' };
                }
                const decision = await this.options.approvalGate.requestPermission({
                  workspaceId,
                  bot,
                  conversationId: conversation.id,
                  messageId: mutableMessage.id,
                  routineRunId: params.routineContext.routineRunId,
                  turnId,
                  category: request.category,
                  title: request.title,
                  payload,
                  isolationPolicy,
                  cwd,
                  forceAsk: hookGate.action === 'escalate',
                  unattendedApprovalMode: params.routineContext.unattendedApprovalMode,
                  approvalTimeoutMs: params.routineContext.approvalTimeoutMs,
                  scopedAllowlist: params.routineContext.scopedAllowlist,
                  onWaitStateChange: params.routineContext.onApprovalWaitChange,
                });
                return { decision };
              },
            },
          });

          if (cancelled) {
            const interrupted: Message = {
              ...mutableMessage,
              blocks: finalizeInFlightBlocks(mutableMessage.blocks, 'cancelled'),
              status: 'interrupted',
              updatedAt: new Date().toISOString(),
            };
            await this.options.storage.repos.messages.upsert(interrupted);
            this.options.wsHub.broadcast(workspaceId, 'turn.interrupted', {
              conversationId: conversation.id,
              messageId: interrupted.id,
              turnId,
              reason: 'cancelled',
              message: interrupted,
            });
            return;
          }

          await handle.prompt(effectivePrompt, turnId);

          const terminal = driverTerminal as DriverTerminalState;
          if (cancelled || terminal?.kind === 'interrupted') {
            const interrupted: Message = {
              ...mutableMessage,
              blocks: finalizeInFlightBlocks(mutableMessage.blocks, 'cancelled'),
              status: 'interrupted',
              updatedAt: new Date().toISOString(),
            };
            await this.options.storage.repos.messages.upsert(interrupted);
            this.options.wsHub.broadcast(workspaceId, 'turn.interrupted', {
              conversationId: conversation.id,
              messageId: interrupted.id,
              turnId,
              ...(terminal?.kind === 'interrupted' && terminal.reason
                ? { reason: terminal.reason }
                : {}),
              message: interrupted,
            });
            return;
          }

          if (terminal?.kind === 'failed') {
            const safeError = this.redactText(terminal.error);
            const failed: Message = {
              ...mutableMessage,
              status: 'failed',
              blocks: [
                ...finalizeInFlightBlocks(mutableMessage.blocks, 'failed'),
                { kind: 'error', message: safeError },
              ],
              updatedAt: new Date().toISOString(),
            };
            await this.options.storage.repos.messages.upsert(failed);
            this.options.wsHub.broadcast(workspaceId, 'turn.failed', {
              conversationId: conversation.id,
              messageId: failed.id,
              turnId,
              error: safeError,
              message: failed,
            });
            return;
          }

          const completed: Message = {
            ...mutableMessage,
            blocks: finalizeInFlightBlocks(mutableMessage.blocks, 'cancelled'),
            status: 'completed',
            updatedAt: new Date().toISOString(),
          };
          await this.options.storage.repos.messages.upsert(completed);
          this.options.wsHub.broadcast(workspaceId, 'turn.completed', {
            conversationId: conversation.id,
            messageId: completed.id,
            turnId,
            message: completed,
          });
        } catch (err) {
          if (cancelled) {
            const interrupted: Message = {
              ...mutableMessage,
              blocks: finalizeInFlightBlocks(mutableMessage.blocks, 'cancelled'),
              status: 'interrupted',
              updatedAt: new Date().toISOString(),
            };
            await this.options.storage.repos.messages.upsert(interrupted);
            this.options.wsHub.broadcast(workspaceId, 'turn.interrupted', {
              conversationId: conversation.id,
              messageId: interrupted.id,
              turnId,
              reason: 'cancelled',
              message: interrupted,
            });
            return;
          }

          const safeError = this.redactText(err instanceof Error ? err.message : String(err));
          const failed: Message = {
            ...mutableMessage,
            status: 'failed',
            blocks: [
              ...finalizeInFlightBlocks(mutableMessage.blocks, 'failed'),
              { kind: 'error', message: safeError },
            ],
            updatedAt: new Date().toISOString(),
          };
          await this.options.storage.repos.messages.upsert(failed);
          this.options.wsHub.broadcast(workspaceId, 'turn.failed', {
            conversationId: conversation.id,
            messageId: failed.id,
            turnId,
            error: safeError,
            message: failed,
          });
        } finally {
          if (harnessToken) {
            this.options.harnessMcp?.revokeToken(harnessToken);
          }
          if (handle) {
            await handle.close().catch(() => undefined);
          }
        }
      } finally {
        this.decrementEphemeralBotOp(bot.id);
      }
    })();

    return {
      conversationId: conversation.id,
      triggerMessageId: params.triggerMessage.id,
      assistantMessageId: mutableMessage.id,
      turnId,
      settledPromise: runPromise,
      cancel: async () => {
        if (cancelled) return true;
        cancelled = true;
        await this.options.approvalGate.cancelForTurn(turnId, 'Routine turn cancelled');
        try {
          await handle?.cancel();
        } catch {
          // Ignore cancel errors
        }
        return true;
      },
      getOutcome: async () => {
        const finalMsg = await this.options.storage.repos.messages.getById(mutableMessage.id);
        if (!finalMsg || finalMsg.status === 'completed') {
          return { status: 'completed' };
        }
        if (finalMsg.status === 'interrupted') {
          return { status: 'interrupted' };
        }
        const errorBlock = [...finalMsg.blocks]
          .reverse()
          .find((b): b is Extract<MessageBlock, { kind: 'error' }> => b.kind === 'error');
        return {
          status: 'failed',
          error: errorBlock?.message || finalMsg.contentMd || 'Bot turn failed',
        };
      },
    };
  }

  /**
   * Manually rotates one or more Bot Sessions in a Direct Chat, Channel, or Thread.
   * Archives the transcript since the previous rotation to `bots/<slug>/memory/archive/`,
   * runs a bounded fail-open memory-only distillation pass (when `turnCount >= distillMinTurns`
   * and `!skipDistillation`), evicts the warm ACP handle, resets `SessionPointer`,
   * records a `session_rotation` block, and broadcasts `session.rotated`.
   */
  public async rotateConversationSession(params: {
    workspaceId: string;
    conversation: Conversation;
    botId?: string;
    skipDistillation?: boolean;
  }): Promise<RotateConversationSessionResponse> {
    const { workspaceId, conversation } = params;
    const ws = await this.resolveWorkspace(workspaceId);

    const targetBots: Bot[] = [];
    if (conversation.kind === 'direct_chat') {
      const responderId = conversation.defaultResponderBotId;
      if (!responderId) {
        const err = new Error('No responder Bot configured for Direct Chat');
        (err as unknown as { statusCode: number }).statusCode = 400;
        throw err;
      }
      if (params.botId && params.botId !== responderId) {
        const err = new Error('Bot is not a member of this conversation');
        (err as unknown as { statusCode: number }).statusCode = 404;
        throw err;
      }
      const bot = await this.options.storage.repos.bots.getById(responderId);
      if (!bot || bot.workspaceId !== workspaceId) {
        const err = new Error('Bot not found');
        (err as unknown as { statusCode: number }).statusCode = 404;
        throw err;
      }
      targetBots.push(bot);
    } else {
      const memberBots =
        conversation.kind === 'channel'
          ? await this.resolveChannelMemberBots(workspaceId, conversation)
          : await this.resolveThreadMemberBots(workspaceId, conversation);

      if (params.botId) {
        const found = memberBots.find((b) => b.id === params.botId);
        if (!found) {
          const err = new Error('Bot is not a member of this conversation');
          (err as unknown as { statusCode: number }).statusCode = 404;
          throw err;
        }
        targetBots.push(found);
      } else {
        for (const bot of memberBots) {
          const sessionKey = makeSessionKey(
            workspaceId,
            bot.id,
            conversation.kind,
            conversation.id,
          );
          const pointer = await this.options.storage.repos.sessions.getByKey(
            workspaceId,
            bot.id,
            conversation.kind,
            conversation.id,
          );
          if (
            pointer ||
            this.sessionPool.get(sessionKey) ||
            this.activeTurnBySession.has(sessionKey)
          ) {
            targetBots.push(bot);
          }
        }
      }
    }

    // Check concurrency guard for ALL targeted Bots before mutating any session
    for (const bot of targetBots) {
      const sessionKey = makeSessionKey(workspaceId, bot.id, conversation.kind, conversation.id);
      if (
        this.activeTurnBySession.has(sessionKey) ||
        this.rotatingSessions.has(sessionKey) ||
        this.hasActiveWorkForBot(bot.id) ||
        this.isBotGardeningCheck?.(bot.id)
      ) {
        const err = new Error(
          'Bot is currently busy; wait for completion or cancel before rotating',
        );
        (err as unknown as { statusCode: number; status: number }).statusCode = 409;
        (err as unknown as { statusCode: number; status: number }).status = 409;
        throw err;
      }
    }

    const rotated: RotatedSessionSummary[] = [];
    for (const bot of targetBots) {
      const existingPointer = await this.options.storage.repos.sessions.getByKey(
        workspaceId,
        bot.id,
        conversation.kind,
        conversation.id,
      );
      const profileId = existingPointer?.providerProfileId ?? bot.defaultProviderProfileId;
      const profile = await this.options.storage.repos.providerProfiles.getById(profileId);
      const driver = profile ? this.options.runtime.getDriver(profile.driverId) : undefined;
      const policy = resolveSessionRotationPolicy(ws, bot);

      const outcome = await this.performSessionRotation({
        workspace: ws,
        workspaceId,
        conversation,
        bot,
        profile: profile ?? null,
        driver: driver ?? null,
        reason: 'manual',
        existingPointer,
        policy,
        skipDistillation: params.skipDistillation,
        allowBusySelf: false,
      });

      const now = new Date().toISOString();
      const noticeMessage: Message = {
        id: `msg_${crypto.randomUUID()}`,
        workspaceId,
        conversationId: conversation.id,
        actor: { kind: 'service', id: 'singularity', displayName: 'Singularity' },
        turnId: null,
        providerProfileId: null,
        status: 'completed',
        contentMd: '',
        blocks: [outcome.rotationBlock],
        traceId: null,
        hopCount: 0,
        parentDelegationId: null,
        createdAt: now,
        updatedAt: now,
      };
      await this.options.storage.repos.messages.upsert(noticeMessage);
      this.options.wsHub.broadcast(workspaceId, 'message.created', {
        conversationId: conversation.id,
        message: noticeMessage,
      });

      rotated.push(outcome.summary);
    }

    return { rotated };
  }

  private async performSessionRotation(params: {
    workspace: Workspace | null;
    workspaceId: string;
    conversation: Conversation;
    bot: Bot;
    profile: ProviderProfile | null;
    driver: ProviderDriver | null;
    reason: 'manual' | 'idle_age' | 'turn_limit';
    existingPointer: SessionPointer | null;
    policy: SessionRotationPolicy;
    skipDistillation?: boolean;
    excludeMessageIds?: string[];
    allowBusySelf: boolean;
  }): Promise<{
    summary: RotatedSessionSummary;
    rotationBlock: Extract<MessageBlock, { kind: 'session_rotation' }>;
  }> {
    const {
      workspace: ws,
      workspaceId,
      conversation,
      bot,
      reason,
      existingPointer,
      policy,
    } = params;
    const sessionKey = makeSessionKey(workspaceId, bot.id, conversation.kind, conversation.id);

    if (
      (!params.allowBusySelf && this.activeTurnBySession.has(sessionKey)) ||
      this.rotatingSessions.has(sessionKey)
    ) {
      const err = new Error(
        'Bot is currently mid-turn; wait for completion or cancel before rotating',
      );
      (err as unknown as { statusCode: number; status: number }).statusCode = 409;
      (err as unknown as { statusCode: number; status: number }).status = 409;
      throw err;
    }

    this.rotatingSessions.add(sessionKey);
    try {
      const now = new Date().toISOString();
      const [allMessages, allBots] = await Promise.all([
        this.options.storage.repos.messages.listByConversation(conversation.id, {
          limit: 500,
        }),
        this.options.storage.repos.bots.list(workspaceId),
      ]);

      const excludeSet = new Set(params.excludeMessageIds ?? []);
      const eligible = allMessages.filter((m) => !excludeSet.has(m.id));
      const lastRotatedId = existingPointer?.lastRotatedMessageId ?? null;
      let messagesSinceRotation = eligible;
      if (lastRotatedId) {
        const idx = eligible.findIndex((m) => m.id === lastRotatedId);
        if (idx >= 0) {
          messagesSinceRotation = eligible.slice(idx + 1);
        }
      }
      const latestMessageId =
        eligible.length > 0 ? (eligible[eligible.length - 1]?.id ?? lastRotatedId) : lastRotatedId;

      const botSlugById: Record<string, string> = {};
      for (const b of allBots) {
        botSlugById[b.id] = b.slug;
      }

      // 1. Archive messages since last rotation to Cold storage (bots/<slug>/memory/archive/)
      let archivePath: string | undefined;
      if (ws?.rootPath && messagesSinceRotation.length > 0) {
        const safeTs = now.replace(/[:.]/g, '-');
        const filename = `handoff-${conversation.id}-${safeTs}.md`;
        const relArchive = `bots/${bot.slug}/memory/archive/${filename}`;
        const absArchiveDir = path.join(ws.rootPath, 'bots', bot.slug, 'memory', 'archive');
        try {
          await fs.mkdir(absArchiveDir, { recursive: true });
          const absArchiveFile = path.join(absArchiveDir, filename);
          await fs.writeFile(
            absArchiveFile,
            formatArchivedTranscript(conversation.title, messagesSinceRotation, botSlugById),
            'utf8',
          );
          archivePath = relArchive;
        } catch {
          // Best-effort Cold archival
        }
      }

      // 2. Distillation decision (zero-turn skip guard + fail-open bounded distillation)
      const turnCount = existingPointer?.turnCount ?? 0;
      let distilled = false;
      let skippedReason: 'below_min_turns' | 'failed' | 'timeout' | undefined;

      if (params.skipDistillation || turnCount < policy.distillMinTurns) {
        distilled = false;
        skippedReason = 'below_min_turns';
      } else if (!params.profile || !params.driver || !ws?.rootPath) {
        distilled = false;
        skippedReason = 'failed';
      } else {
        const distillResult = await this.runSilentDistillation({
          workspace: ws,
          workspaceId,
          conversation,
          bot,
          profile: params.profile,
          driver: params.driver,
          messagesSinceRotation,
          botSlugById,
        });
        distilled = distillResult.distilled;
        skippedReason = distillResult.skippedReason;
      }

      // 3. Evict warm session handle and reset SessionPointer
      this.revokeHarnessToken(sessionKey);
      this.sessionSpawnEpoch.delete(sessionKey);
      this.sessionReadOnlyFingerprint.delete(sessionKey);
      await this.sessionPool.evict(sessionKey);

      await this.options.storage.repos.sessions.upsert({
        id: existingPointer?.id ?? `sess_${crypto.randomUUID()}`,
        workspaceId,
        botId: bot.id,
        contextType: conversation.kind,
        contextId: conversation.id,
        providerProfileId:
          existingPointer?.providerProfileId ?? params.profile?.id ?? bot.defaultProviderProfileId,
        acpSessionId: null,
        state: 'parked',
        turnCount: 0,
        rotatedAt: now,
        lastRotatedMessageId: latestMessageId,
        lastActiveAt: now,
        createdAt: existingPointer?.createdAt ?? now,
      });

      const rotationBlock: Extract<MessageBlock, { kind: 'session_rotation' }> = {
        kind: 'session_rotation',
        botId: bot.id,
        botSlug: bot.slug,
        reason,
        distilled,
        ...(skippedReason ? { distillationSkippedReason: skippedReason } : {}),
        ...(archivePath ? { archivePath } : {}),
      };

      this.options.wsHub.broadcast(workspaceId, 'session.rotated', {
        conversationId: conversation.id,
        botId: bot.id,
        botSlug: bot.slug,
        reason,
        distilled,
        ...(skippedReason ? { distillationSkippedReason: skippedReason } : {}),
        ...(archivePath ? { archivePath } : {}),
      });

      const summary: RotatedSessionSummary = {
        botId: bot.id,
        botSlug: bot.slug,
        distilled,
        ...(skippedReason ? { skippedReason } : {}),
        ...(archivePath ? { archivePath } : {}),
      };

      return { summary, rotationBlock };
    } finally {
      this.rotatingSessions.delete(sessionKey);
    }
  }

  /**
   * Runs a silent, bounded, fail-open distillation turn in an ephemeral ACP session
   * restricted strictly to `bots/<slug>/memory/`. Never prompts the human and never
   * blocks rotation on timeout or provider error.
   */
  private async runSilentDistillation(params: {
    workspace: Workspace;
    workspaceId: string;
    conversation: Conversation;
    bot: Bot;
    profile: ProviderProfile;
    driver: ProviderDriver;
    messagesSinceRotation: Message[];
    botSlugById: Record<string, string>;
  }): Promise<{ distilled: boolean; skippedReason?: 'failed' | 'timeout' }> {
    const { workspace, workspaceId, conversation, bot, profile, driver } = params;
    this.incrementEphemeralBotOp(bot.id);
    try {
      const rawMemoryDir = path.join(workspace.rootPath, 'bots', bot.slug, 'memory');
      await fs.mkdir(rawMemoryDir, { recursive: true });
      const memoryDirReal = resolveRealPathSafe(rawMemoryDir);

      const transcriptFull = formatArchivedTranscript(
        conversation.title,
        params.messagesSinceRotation,
        params.botSlugById,
      );
      const boundedTranscript =
        transcriptFull.length > MAX_DISTILLATION_TRANSCRIPT_CHARS
          ? `${transcriptFull.slice(-MAX_DISTILLATION_TRANSCRIPT_CHARS)}`
          : transcriptFull;

      const distillationPrompt = [
        `You are performing a silent memory distillation pass for @${bot.slug} before rotating the session for "${conversation.title}" (${conversation.kind}).`,
        `Your working directory is bots/${bot.slug}/memory/. You may ONLY read and write files inside bots/${bot.slug}/memory/.`,
        'Instructions:',
        '- Read MEMORY.md (and relevant topic files in memory/) if present.',
        '- Extract ONLY salience-gated durable notes from the conversation segment below:',
        '  - Semantic Memory: durable facts, user preferences, architectural/domain invariants → MEMORY.md Semantic section and/or semantic/<topic>.md.',
        '  - Procedural Memory: reusable how-tos, verification steps, recurring pitfalls, tool-usage patterns → procedural/<topic>.md.',
        '  - Episodic Memory: significant dated decisions or lessons → episodic/YYYY-MM-DD-<slug>.md.',
        '  - Working Priorities: current goals that must survive rotation, not a chat recap.',
        '- Salience gate: write a note only when it will still matter after this conversation ends. If the segment is only chatter, status, or implementation trivia, NOOP and leave memory unchanged.',
        '- Do NOT store chat summaries, Pull Request changelogs, CSS tokens, stale status snapshots, raw transcripts, or Session Handoff tails as durable memory. Those belong to Working Memory / Cold archive, not MEMORY.md.',
        '- Overwrite/update MEMORY.md (keep it concise and under 6,000 characters) and typed topic files in place. NEVER append duplicate entries or routine chatter.',
        '- Do not attempt shell commands, external tools, or file access outside memory/.',
        '',
        '<conversation_segment>',
        boundedTranscript,
        '</conversation_segment>',
      ].join('\n');

      const isolationPolicy: IsolationPolicy = {
        workspaceRoot: workspace.rootPath,
        appInternalRoot: this.appInternalRoot,
        botHomeDir: memoryDirReal,
        botPrivateDir: path.join(workspace.rootPath, 'bots', bot.slug, 'private'),
        otherBotHomes: [],
        otherBotPrivateDirs: [],
        sharedDir: '',
        extraReadWritePaths: [],
      };
      const isolator =
        this.explicitIsolator ??
        createExecutionIsolator(Boolean(workspace.isolationGlobalEnabled && bot.isolationEnabled));
      const providerEnv = await this.resolveProviderEnv(workspaceId, profile);
      const distillTurnId = `distill_${crypto.randomUUID()}`;

      let handle: AcpSessionHandle | null = null;
      let driverTerminal: DriverTerminalState = null;
      let timedOut = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

      try {
        const timeoutPromise = new Promise<'timeout'>((resolve) => {
          timeoutTimer = setTimeout(() => {
            timedOut = true;
            resolve('timeout');
          }, this.distillationTimeoutMs);
          timeoutTimer.unref?.();
        });

        const workPromise = (async (): Promise<'done'> => {
          const spawned = await this.sessionPool.spawnEphemeral({
            driver,
            spawnParams: {
              profile,
              botId: bot.id,
              cwd: memoryDirReal,
              mcpServers: [],
              model:
                (profile.id === bot.defaultProviderProfileId ? bot.defaultModel : null) ??
                profile.defaultModel ??
                undefined,
              reasoningLevel:
                (profile.id === bot.defaultProviderProfileId
                  ? (bot.defaultReasoningLevel ?? null)
                  : null) ??
                profile.defaultReasoningLevel ??
                undefined,
              isolator,
              isolationPolicy,
              env: providerEnv,
              onEvent: (event) => {
                if (event.type === 'turn.completed') {
                  driverTerminal = { kind: 'completed' };
                } else if (event.type === 'turn.interrupted') {
                  driverTerminal = { kind: 'interrupted', reason: event.reason };
                } else if (event.type === 'turn.failed') {
                  driverTerminal = { kind: 'failed', error: this.redactText(event.error) };
                }
              },
              onPermissionRequest: async (request) => {
                const allowed = isMemoryOnlyPermissionAllowed(
                  request,
                  memoryDirReal,
                  memoryDirReal,
                );
                return { decision: allowed ? 'approve_once' : 'deny' };
              },
            },
          });

          if (timedOut) {
            await spawned.close().catch(() => undefined);
            return 'done';
          }

          handle = spawned;
          await handle.prompt(distillationPrompt, distillTurnId);
          return 'done';
        })();

        const raceResult = await Promise.race([workPromise, timeoutPromise]);
        if (raceResult === 'timeout' || timedOut) {
          console.warn(
            `[orchestrator] Distillation timed out after ${this.distillationTimeoutMs}ms for @${bot.slug} in ${conversation.id}; failing open.`,
          );
          const activeHandle = handle as AcpSessionHandle | null;
          try {
            await activeHandle?.cancel();
          } catch {
            // Ignore cancel error on timeout
          }
          try {
            await activeHandle?.close();
          } catch {
            // Ignore close error on timeout
          }
          handle = null;
          // Prevent unhandled rejection from workPromise after timeout
          void workPromise.catch(() => undefined);
          return { distilled: false, skippedReason: 'timeout' };
        }

        const terminal = driverTerminal as DriverTerminalState;
        if (terminal?.kind === 'failed' || terminal?.kind === 'interrupted') {
          console.warn(
            `[orchestrator] Distillation ended with ${terminal.kind} for @${bot.slug} in ${conversation.id}; failing open.`,
          );
          return { distilled: false, skippedReason: 'failed' };
        }

        return { distilled: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[orchestrator] Distillation failed for @${bot.slug} in ${conversation.id} (${msg}); failing open.`,
        );
        return { distilled: false, skippedReason: 'failed' };
      } finally {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (handle) {
          await (handle as AcpSessionHandle).close().catch(() => undefined);
        }
      }
    } finally {
      this.decrementEphemeralBotOp(bot.id);
    }
  }

  public async resumeTurn(params: {
    workspaceId: string;
    conversation: Conversation;
    bot: Bot;
    profile: ProviderProfile;
    driver: ProviderDriver;
    interruptedMessage: Message;
    model?: string;
    reasoningLevel?: string;
    mode?: 'resume' | 'retry';
  }): Promise<{ assistantMessage: Message; turnId: string }> {
    const mode = params.mode ?? 'resume';
    const effectiveModel =
      params.model ??
      (params.profile.id === params.bot.defaultProviderProfileId
        ? params.bot.defaultModel
        : null) ??
      params.profile.defaultModel ??
      null;
    const effectiveReasoningLevel =
      params.reasoningLevel ??
      (params.profile.id === params.bot.defaultProviderProfileId
        ? (params.bot.defaultReasoningLevel ?? null)
        : null) ??
      params.profile.defaultReasoningLevel ??
      null;
    const sessionKey = makeSessionKey(
      params.workspaceId,
      params.bot.id,
      params.conversation.kind,
      params.conversation.id,
    );

    const turnId = `turn_${crypto.randomUUID()}`;
    const now = new Date().toISOString();

    let assistantMessage: Message;
    let promptText: string;
    let triggeringUserMessageId: string | undefined;
    let handoffReason: 'provider_switch' | 'rehydrate' | 'resume';

    if (mode === 'retry') {
      const recent = await this.options.storage.repos.messages.listByConversation(
        params.conversation.id,
        { limit: 100 },
      );
      const targetIdx = recent.findIndex((m) => m.id === params.interruptedMessage.id);
      const preceding = targetIdx >= 0 ? recent.slice(0, targetIdx) : recent;
      const triggeringMsg =
        (params.interruptedMessage.parentDelegationId
          ? [...preceding]
              .reverse()
              .find(
                (m) =>
                  m.parentDelegationId === params.interruptedMessage.parentDelegationId &&
                  m.id !== params.interruptedMessage.id &&
                  m.contentMd.trim().length > 0,
              )
          : undefined) ??
        [...preceding]
          .reverse()
          .find(
            (m) =>
              (m.actor.kind !== 'bot' || m.actor.id !== params.bot.id) &&
              m.contentMd.trim().length > 0,
          );

      triggeringUserMessageId = triggeringMsg?.id;
      promptText = triggeringMsg?.contentMd.trim() || 'Please retry your previous response.';
      handoffReason =
        params.interruptedMessage.providerProfileId &&
        params.interruptedMessage.providerProfileId !== params.profile.id
          ? 'provider_switch'
          : 'rehydrate';

      assistantMessage = {
        ...params.interruptedMessage,
        turnId,
        providerProfileId: params.profile.id,
        model: effectiveModel,
        reasoningLevel: effectiveReasoningLevel,
        status: 'streaming',
        contentMd: '',
        blocks: [],
        updatedAt: now,
      };
    } else {
      let preservedContent = params.interruptedMessage.contentMd;
      const preservedBlocks = stripTrailingErrorBlocks(params.interruptedMessage.blocks);
      if (params.interruptedMessage.status === 'failed') {
        preservedContent = preservedContent.replace(/(?:\n\n|^)Error: [^\n]*$/, '').trimEnd();
      }

      const trimmedPartial = preservedContent.trim();
      if (trimmedPartial.length > 0) {
        const excerpt =
          trimmedPartial.length > 4000 ? `…${trimmedPartial.slice(-4000)}` : trimmedPartial;
        promptText = [
          'Your previous turn was interrupted. The partial output already shown to the user is below:',
          '<partial_output>',
          excerpt,
          '</partial_output>',
          'Continue directly from where you left off without repeating the partial output above.',
        ].join('\n');
      } else {
        promptText =
          'Your previous turn was interrupted before producing output. Continue from where you left off and complete the response.';
      }
      handoffReason = 'resume';

      assistantMessage = {
        ...params.interruptedMessage,
        turnId,
        providerProfileId: params.profile.id,
        model: effectiveModel,
        reasoningLevel: effectiveReasoningLevel,
        status: 'streaming',
        contentMd: preservedContent,
        blocks: preservedBlocks,
        updatedAt: now,
      };
    }

    await this.options.storage.repos.messages.upsert(assistantMessage);

    const activeTurn = createActiveTurn({
      turnId,
      sessionKey,
      conversationId: params.conversation.id,
      workspaceId: params.workspaceId,
      botId: params.bot.id,
      messageId: assistantMessage.id,
      traceId: assistantMessage.traceId,
      hopCount: assistantMessage.hopCount,
    });
    this.activeTurns.set(turnId, activeTurn);
    this.activeTurnByMessage.set(assistantMessage.id, activeTurn);

    const job: QueuedTurnJob = {
      activeTurn,
      workspaceId: params.workspaceId,
      conversation: params.conversation,
      bot: params.bot,
      profile: params.profile,
      driver: params.driver,
      model: effectiveModel ?? undefined,
      reasoningLevel: effectiveReasoningLevel ?? undefined,
      promptText,
      assistantMessage,
      triggeringUserMessageId,
      handoffReason,
      forceFreshSession: mode === 'retry',
    };

    if (this.activeTurnBySession.has(sessionKey)) {
      const queue = this.queuedTurnsBySession.get(sessionKey) ?? [];
      queue.push(job);
      this.queuedTurnsBySession.set(sessionKey, queue);
      this.broadcastQueuedTurn(job, queue.length);
      return { assistantMessage, turnId };
    }

    this.activeTurnBySession.set(sessionKey, activeTurn);
    void this.executeTurn(job);

    return { assistantMessage, turnId };
  }

  /**
   * Promotes an already-queued turn to run next by interrupting the currently active
   * turn on the same (Bot, ConversationContext) session.
   */
  public async steerQueuedTurn(conversationId: string, turnId: string): Promise<boolean> {
    for (const [sessionKey, queue] of this.queuedTurnsBySession.entries()) {
      const idx = queue.findIndex(
        (job) => job.activeTurn.turnId === turnId && job.conversation.id === conversationId,
      );
      if (idx < 0) continue;

      if (idx > 0) {
        const [job] = queue.splice(idx, 1);
        if (job) {
          queue.unshift(job);
        }
      }

      const running = this.activeTurnBySession.get(sessionKey);
      if (running) {
        await this.cancelTurn(running.turnId);
      }
      return true;
    }
    return false;
  }

  public async cancelTurn(turnId: string, expectedConversationId?: string): Promise<boolean> {
    const active = this.activeTurns.get(turnId);
    if (!active) return false;
    if (expectedConversationId && active.conversationId !== expectedConversationId) {
      return false;
    }
    if (active.cancelled) {
      return true;
    }

    active.cancelled = true;

    const queue = this.queuedTurnsBySession.get(active.sessionKey);
    if (queue) {
      const idx = queue.findIndex((job) => job.activeTurn.turnId === turnId);
      if (idx >= 0) {
        const [removed] = queue.splice(idx, 1);
        if (queue.length === 0) {
          this.queuedTurnsBySession.delete(active.sessionKey);
        }
        if (removed) {
          await this.finalizeInterrupted(active, removed.assistantMessage);
          this.activeTurns.delete(turnId);
          this.activeTurnByMessage.delete(active.messageId);
          active.resolveSettled();
        }
        return true;
      }
    }

    await this.options.approvalGate.cancelForTurn(turnId, 'Turn cancelled');

    // Also cancel any in-flight delegations spawned by this turn
    for (const del of this.activeDelegations.values()) {
      if (del.parentTurnId === turnId) {
        await this.cancelDelegation(del.delegationId);
      }
    }

    try {
      await active.sessionHandle?.cancel();
    } catch {
      // Ignore cancel errors on closing handles
    }

    return true;
  }

  private async cancelDelegation(delegationId: string): Promise<void> {
    const del = this.activeDelegations.get(delegationId);
    if (!del || del.cancelled) return;
    del.cancelled = true;
    if (del.isDispatchedTurn) {
      await this.cancelTurn(del.delegationTurnId);
      return;
    }
    await this.options.approvalGate.cancelForTurn(del.delegationTurnId, 'Delegation cancelled');
    try {
      await del.handle?.cancel();
    } catch {
      // Ignore cancel errors
    }
    try {
      await del.handle?.close();
    } catch {
      // Ignore close errors
    }
  }

  /**
   * Extends the hop budget for a paused traceId and resumes all paused triggers
   * matching the target conversationId (including cross-channel ping_bot triggers).
   */
  public async continueTrace(
    conversationId: string,
    traceId: string,
    additionalHops?: number,
  ): Promise<{ newMaxHops: number; resumedCount: number } | null> {
    const budget = this.traceBudgets.get(traceId);
    if (!budget) {
      return null;
    }

    const matchingIndices: number[] = [];
    budget.pausedTriggers.forEach((t, idx) => {
      if (t.conversationId === conversationId) matchingIndices.push(idx);
    });
    if (budget.conversationId !== conversationId && matchingIndices.length === 0) {
      return null;
    }

    const ws = await this.resolveWorkspace(budget.workspaceId);
    const increment = additionalHops ?? ws?.maxAutonomousHops ?? 6;
    budget.maxHops += increment;

    const pending: PausedTraceTrigger[] = [];
    const remaining: PausedTraceTrigger[] = [];
    for (const trigger of budget.pausedTriggers) {
      if (trigger.conversationId === conversationId) {
        pending.push(trigger);
      } else {
        remaining.push(trigger);
      }
    }
    budget.pausedTriggers = remaining;

    this.options.wsHub.broadcast(budget.workspaceId, 'trace.continued', {
      conversationId,
      traceId,
      newMaxHops: budget.maxHops,
    });

    let resumedCount = 0;
    for (const trigger of pending) {
      if (trigger.kind === 'delegation') {
        void this.handleHarnessDelegateToBot({
          session: {
            workspaceId: trigger.workspaceId,
            botId: trigger.fromBotId,
            botSlug: trigger.fromBotSlug,
            conversationId: trigger.conversationId,
            messageId: trigger.parentMessageId ?? null,
            traceId: trigger.traceId,
            hopCount: Math.max(0, trigger.hopCount - 1),
          },
          targetBotSlug: trigger.targetBotSlug,
          task: trigger.task ?? trigger.promptText,
          providerProfileId: trigger.providerProfileId,
        });
        resumedCount += 1;
        continue;
      }

      const conv = await this.options.storage.repos.conversations.getById(trigger.conversationId);
      const targetBot = await this.options.storage.repos.bots.getById(trigger.targetBotId);
      if (!conv || !targetBot || targetBot.archivedAt) continue;

      const profileId = trigger.providerProfileId ?? targetBot.defaultProviderProfileId;
      const profile = await this.options.storage.repos.providerProfiles.getById(profileId);
      if (!profile) continue;
      const driver = this.options.runtime.getDriver(profile.driverId);
      if (!driver) continue;

      budget.hopsUsed = Math.max(budget.hopsUsed, trigger.hopCount);
      await this.dispatchBotTurn({
        workspaceId: trigger.workspaceId,
        conversation: conv,
        bot: targetBot,
        profile,
        driver,
        promptText: trigger.promptText,
        traceId: trigger.traceId,
        hopCount: trigger.hopCount,
        mode: 'queue',
      });
      resumedCount += 1;
    }

    return { newMaxHops: budget.maxHops, resumedCount };
  }

  public stopTrace(conversationId: string, traceId: string): boolean {
    const budget = this.traceBudgets.get(traceId);
    if (!budget) return false;
    const hasMatch =
      budget.conversationId === conversationId ||
      budget.pausedTriggers.some((t) => t.conversationId === conversationId);
    if (!hasMatch) return false;
    budget.pausedTriggers = budget.pausedTriggers.filter(
      (t) => t.conversationId !== conversationId,
    );
    this.options.wsHub.broadcast(budget.workspaceId, 'trace.continued', {
      conversationId,
      traceId,
      newMaxHops: budget.maxHops,
    });
    return true;
  }

  public async stopAll(): Promise<number> {
    const turns = Array.from(this.activeTurns.values());
    const delegations = Array.from(this.activeDelegations.values());
    const standaloneDelegations = delegations.filter((del) => !del.isDispatchedTurn);
    this.traceBudgets.clear();
    await this.options.approvalGate.cancelAll('Stopped all active turns');
    await Promise.all([
      ...turns.map((turn) => this.cancelTurn(turn.turnId)),
      ...delegations.map((del) => this.cancelDelegation(del.delegationId)),
    ]);
    return turns.length + standaloneDelegations.length;
  }

  public async closeSessionsForDeletedChannel(
    workspaceId: string,
    conversationIds: string[],
  ): Promise<void> {
    const ids = new Set(conversationIds);
    for (const [traceId, budget] of this.traceBudgets) {
      if (budget.workspaceId !== workspaceId) continue;
      if (ids.has(budget.conversationId)) {
        this.traceBudgets.delete(traceId);
      } else {
        budget.pausedTriggers = budget.pausedTriggers.filter(
          (trigger) => !ids.has(trigger.conversationId),
        );
      }
    }
    await Promise.all(
      this.sessionPool.listEntries().map(async (entry) => {
        if (
          entry.workspaceId !== workspaceId ||
          !ids.has(entry.contextId) ||
          (entry.contextType !== 'channel' && entry.contextType !== 'thread')
        )
          return;
        this.revokeHarnessToken(entry.key);
        this.sessionSpawnEpoch.delete(entry.key);
        await this.sessionPool.evict(entry.key);
      }),
    );
  }

  public async closeSessionsForBot(botId: string): Promise<void> {
    for (const turn of this.activeTurns.values()) {
      if (turn.botId === botId) {
        await this.cancelTurn(turn.turnId);
      }
    }
    for (const del of this.activeDelegations.values()) {
      if (del.targetBotId === botId) {
        await this.cancelDelegation(del.delegationId);
      }
    }
    for (const entry of this.sessionPool.listEntries()) {
      if (entry.botId === botId) {
        this.revokeHarnessToken(entry.key);
        this.sessionSpawnEpoch.delete(entry.key);
      }
    }
    await this.sessionPool.evictByBot(botId);
  }

  public async closeAllSessions(): Promise<void> {
    const inFlightTurns = Array.from(this.activeTurns.values());
    const inFlightDelegations = Array.from(this.activeDelegations.values());
    await this.stopAll();
    if (inFlightTurns.length > 0 || inFlightDelegations.length > 0) {
      await Promise.allSettled([
        ...inFlightTurns.map((turn) => turn.settledPromise),
        ...inFlightDelegations.map((del) => del.settledPromise),
      ]);
    }
    await this.sessionPool.closeAll();
    for (const token of this.harnessTokensBySession.values()) {
      this.options.harnessMcp?.revokeToken(token);
    }
    this.harnessTokensBySession.clear();
    this.sessionSpawnEpoch.clear();
  }

  /**
   * Executes a single read-only Bot consult triggered by `@bot` inside a Code Session.
   * The Bot runs strictly inside its own Bot sandbox (`~/Singularity/bots/<slug>/` + `shared/`),
   * keeping its instructions, memory, Skills, MCP servers, and Autonomy Policy intact while
   * never receiving write access to any git Worktree.
   */
  public async runBotCodeSessionConsult(params: BotConsultRunParams): Promise<BotConsultRunResult> {
    const { workspaceId, codeSessionId, bot, consultPrompt, messageId, turnId } = params;
    const profile = await this.options.storage.repos.providerProfiles.getById(
      bot.defaultProviderProfileId,
    );
    if (!profile || profile.workspaceId !== workspaceId) {
      return {
        status: 'failed',
        contentMd: '',
        blocks: [],
        error: `Provider profile not found for @${bot.slug}`,
      };
    }

    const driver = this.options.runtime.getDriver(profile.driverId);
    if (!driver) {
      return {
        status: 'failed',
        contentMd: '',
        blocks: [],
        error: `Driver not found: ${profile.driverId}`,
      };
    }

    const ws = await this.resolveWorkspace(workspaceId);
    const directChat = await this.ensureDirectChat(workspaceId, bot);
    const allBots = await this.options.storage.repos.bots.list(workspaceId);
    const botHomeDir = ws?.rootPath ? path.join(ws.rootPath, 'bots', bot.slug) : process.cwd();
    const cwd = params.primaryWorktreePath ?? botHomeDir;
    const consultAttachmentReadPaths =
      ws?.rootPath && params.attachments && params.attachments.length > 0
        ? params.attachments.map((att) => path.join(ws.rootPath, att.relativePath))
        : [];
    const providerEnv = await this.resolveProviderEnv(workspaceId, profile);
    const providerReadWritePaths = resolveEffectiveProviderDirs(driver, profile, providerEnv);
    const isolationPolicy = await this.buildIsolationPolicy(ws, workspaceId, bot, {
      writableWorktreePaths: params.writableWorktreePaths,
      readOnlyWorktreePaths: params.readOnlyWorktreePaths,
      providerReadWritePaths,
      ...(consultAttachmentReadPaths.length > 0
        ? { extraConversationReadPaths: consultAttachmentReadPaths }
        : {}),
      conversation: directChat,
    });
    const isolator =
      this.explicitIsolator ??
      createExecutionIsolator(Boolean(ws?.isolationGlobalEnabled && bot.isolationEnabled));
    const promptCtx = await this.buildPromptContext(ws, workspaceId, bot);
    const [registeredProjects, allProviderProfiles] = await Promise.all([
      this.options.storage.repos.projects.list(workspaceId),
      this.options.storage.repos.providerProfiles.list(workspaceId),
    ]);
    const providerProfiles = allProviderProfiles.map((p) => ({
      id: p.id,
      name: p.name,
      driverId: p.driverId,
      defaultModel: p.defaultModel,
      childDefaultModel: p.childDefaultModel,
      defaultReasoningLevel: p.defaultReasoningLevel ?? null,
      childDefaultReasoningLevel: p.childDefaultReasoningLevel ?? null,
      models: (p.modelCatalog?.models ?? []).map((m) => m.id),
      reasoningLevels: (p.modelCatalog?.reasoningLevels ?? []).map((r) => r.id),
    }));
    const systemPromptParts = composeSystemPromptParts({
      workspace: ws,
      bot,
      conversation: directChat,
      peerBots: allBots,
      enabledSkills: promptCtx.enabledSkills,
      registeredProjects,
      providerProfiles,
      memoryFiles: promptCtx.memoryFiles,
      memoryIndexContent: promptCtx.memoryIndexContent,
      memoryBudgetPressure: promptCtx.memoryBudgetPressure,
      userRules: promptCtx.userRules,
      workspaceRules: promptCtx.workspaceRules,
      botRules: promptCtx.botRules,
    });

    const harnessToken = this.options.harnessMcp?.issueToken({
      workspaceId,
      botId: bot.id,
      botSlug: bot.slug,
      conversationId: directChat.id,
      messageId,
      traceId: null,
      hopCount: 0,
      ...(params.writableWorktreePaths.length > 0
        ? { writableWorktreePaths: params.writableWorktreePaths }
        : {}),
      ...(params.readOnlyWorktreePaths.length > 0
        ? { readOnlyWorktreePaths: params.readOnlyWorktreePaths }
        : {}),
    });

    const mcpServers = await this.buildEffectiveMcpServers(workspaceId, bot, profile, harnessToken);

    let cancelled = false;
    let handle: AcpSessionHandle | null = null;
    let driverTerminal: DriverTerminalState = null;
    let contentMd = '';
    let blocks: MessageBlock[] = [];
    let consultUsage: import('@singularity/contracts').TurnUsage | undefined;

    params.onCancelHandle(async () => {
      cancelled = true;
      try {
        await handle?.cancel();
      } catch {
        // Ignore cancel errors
      }
    });

    try {
      this.options.wsHub.broadcast(workspaceId, 'bot.status_changed', {
        botId: bot.id,
        conversationId: directChat.id,
        status: 'thinking',
      });

      const isAutoMode =
        params.codeAutonomyPolicy === 'code_loose' || bot.autonomyPolicy.mode === 'full_auto';

      handle = await driver.spawnSession({
        profile,
        botId: bot.id,
        cwd,
        mcpServers,
        model: bot.defaultModel ?? profile.defaultModel ?? undefined,
        reasoningLevel: bot.defaultReasoningLevel ?? profile.defaultReasoningLevel ?? undefined,
        permissionMode: isAutoMode ? 'auto' : 'supervised',
        systemPrompt: systemPromptParts.fullText
          ? {
              mode: bot.overrideBasePrompt ? 'override' : 'append',
              text: systemPromptParts.fullText,
              stableText: systemPromptParts.stableText,
            }
          : undefined,
        isolator,
        isolationPolicy,
        env: providerEnv,
        onEvent: (event) => {
          if (cancelled) return;
          persistContextFromEvent({
            storage: this.options.storage,
            workspaceId,
            providerProfileId: profile.id,
            event,
          });
          if (event.type === 'turn.completed' && event.usage) {
            consultUsage = event.usage;
          }
          if (event.type === 'message.delta' && event.delta) {
            const safeDelta = this.redactText(event.delta);
            contentMd = appendDeltaToContentMd(contentMd, blocks, safeDelta);
            blocks = appendTextBlock(blocks, safeDelta);
            params.onDelta(safeDelta);
            return;
          }

          const blockSnapshot = this.applyBlockEvent(blocks, event);
          if (blockSnapshot) {
            params.onBlock(blockSnapshot);
          }

          if (event.type === 'turn.completed') {
            driverTerminal = { kind: 'completed' };
          } else if (event.type === 'turn.interrupted') {
            driverTerminal = { kind: 'interrupted', reason: event.reason };
          } else if (event.type === 'turn.failed') {
            driverTerminal = { kind: 'failed', error: this.redactText(event.error) };
          }
        },
        onPermissionRequest: async (request) => {
          const payload: Record<string, unknown> = { ...request.payload };
          const checkMode = payload.readOnly === true ? 'read' : 'write';
          if (
            (request.category === 'file_write' || payload.readOnly === true) &&
            typeof payload.outsideWorkspace !== 'boolean'
          ) {
            const { path: targetPath } = extractApprovalFields(
              request.category,
              payload,
              request.title,
            );
            if (isolationPolicy && targetPath) {
              try {
                const access = checkPathAccess(targetPath, checkMode, isolationPolicy, cwd);
                payload.outsideWorkspace = !access.allowed;
              } catch {
                payload.outsideWorkspace = true;
              }
            }
          }
          const hookGate = await this.evaluateBeforeToolHook({
            workspaceId,
            conversationId: directChat.id,
            bot,
            category: request.category,
            title: request.title,
            payload,
          });
          if (hookGate.action === 'deny') {
            return { decision: 'deny' };
          }
          // When the Code Session is in Auto mode (`code_loose`), honor Auto mode for
          // the consulted Bot as well: auto-allow verified in-Worktree/Workspace file
          // writes, safe shell commands, and MCP tools while still blocking destructive
          // escapes (force-push to default branch, writes outside Worktree/Workspace).
          if (
            params.codeAutonomyPolicy === 'code_loose' &&
            hookGate.action !== 'escalate' &&
            payload.outsideWorkspace !== true
          ) {
            if (request.category === 'shell') {
              const { command } = extractApprovalFields('shell', payload, request.title);
              if (command) {
                const shellCheck = inspectCodeLooseShellCommand(command, {
                  cwd,
                  defaultBranchesByWorktree: params.defaultBranchesByWorktree,
                  currentBranchesByWorktree: params.currentBranchesByWorktree,
                  writableWorktreePaths: params.writableWorktreePaths,
                  readOnlyWorktreePaths: params.readOnlyWorktreePaths,
                });
                if (shellCheck.allowed) {
                  return { decision: 'approve_once' };
                }
              }
            } else if (String(payload.kind ?? '').toLowerCase() !== 'fetch') {
              return { decision: 'approve_once' };
            }
          }
          const decision = await this.options.approvalGate.requestPermission({
            workspaceId,
            bot,
            conversationId: directChat.id,
            codeSessionId,
            messageId,
            turnId,
            category: request.category,
            title: request.title,
            payload,
            isolationPolicy,
            cwd,
            forceAsk: hookGate.action === 'escalate',
            onWaitStateChange: params.onApprovalWaitChange,
          });
          return { decision };
        },
      });

      if (cancelled) {
        return {
          status: 'interrupted',
          contentMd,
          blocks: finalizeInFlightBlocks(blocks, 'cancelled'),
        };
      }

      if (params.attachments && params.attachments.length > 0 && ws?.rootPath) {
        const attachmentBlocks = await buildAttachmentPromptBlocks({
          attachments: params.attachments,
          workspaceRoot: ws.rootPath,
          profile,
          imageProcessor: this.imageProcessor,
        });
        await handle.prompt([{ type: 'text', text: consultPrompt }, ...attachmentBlocks], turnId);
      } else {
        await handle.prompt(consultPrompt, turnId);
      }

      const terminal = driverTerminal as DriverTerminalState;
      if (cancelled || terminal?.kind === 'interrupted') {
        return {
          status: 'interrupted',
          contentMd,
          blocks: finalizeInFlightBlocks(blocks, 'cancelled'),
          ...(consultUsage ? { usage: consultUsage } : {}),
        };
      }
      if (terminal?.kind === 'failed') {
        return {
          status: 'failed',
          contentMd,
          blocks: finalizeInFlightBlocks(blocks, 'failed'),
          error: terminal.error,
          ...(consultUsage ? { usage: consultUsage } : {}),
        };
      }
      return {
        status: 'completed',
        contentMd,
        blocks: finalizeInFlightBlocks(blocks, 'cancelled'),
        ...(consultUsage ? { usage: consultUsage } : {}),
      };
    } catch (err) {
      if (cancelled) {
        return {
          status: 'interrupted',
          contentMd,
          blocks: finalizeInFlightBlocks(blocks, 'cancelled'),
        };
      }
      return {
        status: 'failed',
        contentMd,
        blocks: finalizeInFlightBlocks(blocks, 'failed'),
        error: this.redactText(err instanceof Error ? err.message : String(err)),
      };
    } finally {
      if (harnessToken) {
        this.options.harnessMcp?.revokeToken(harnessToken);
      }
      if (handle) {
        await handle.close().catch(() => undefined);
      }
      this.broadcastBotIdleIfUnbusy(workspaceId, bot.id, directChat.id);
    }
  }

  private ensureTraceBudget(
    traceId: string,
    workspaceId: string,
    conversationId: string,
    defaultMaxHops: number,
  ): TraceBudgetState {
    let budget = this.traceBudgets.get(traceId);
    if (!budget) {
      // Bound trace map size to prevent unbounded memory growth
      if (this.traceBudgets.size >= MAX_TRACKED_TRACES) {
        const oldestKey = this.traceBudgets.keys().next().value;
        if (oldestKey) {
          this.traceBudgets.delete(oldestKey);
        }
      }
      budget = {
        workspaceId,
        conversationId,
        hopsUsed: 0,
        maxHops: defaultMaxHops,
        pausedTriggers: [],
      };
      this.traceBudgets.set(traceId, budget);
    }
    return budget;
  }

  private async resolveChannelMemberBots(
    workspaceId: string,
    conversation: Conversation,
  ): Promise<Bot[]> {
    const [members, allBots] = await Promise.all([
      this.options.storage.repos.conversations.listMembers(conversation.id),
      this.options.storage.repos.bots.list(workspaceId),
    ]);
    const botById = new Map(allBots.map((b) => [b.id, b]));
    const memberBots: Bot[] = [];
    for (const m of members) {
      if (m.actorKind !== 'bot') continue;
      const bot = botById.get(m.actorId);
      if (bot && !memberBots.some((b) => b.id === bot.id)) {
        memberBots.push(bot);
      }
    }
    return memberBots;
  }

  private async resolveThreadMemberBots(workspaceId: string, thread: Conversation): Promise<Bot[]> {
    const directMembers = await this.resolveChannelMemberBots(workspaceId, thread);
    if (directMembers.length > 0) return directMembers;

    if (thread.parentConversationId) {
      const parent = await this.options.storage.repos.conversations.getById(
        thread.parentConversationId,
      );
      if (parent) {
        return this.resolveChannelMemberBots(workspaceId, parent);
      }
    }
    return [];
  }

  private async resolveAddressedBots(
    workspaceId: string,
    conversation: Conversation,
    contentMd: string,
  ): Promise<Bot[]> {
    if (conversation.kind === 'direct_chat') {
      const botId = conversation.defaultResponderBotId;
      if (!botId) {
        const err = new Error('No responder Bot configured for conversation');
        (err as unknown as { status: number }).status = 400;
        throw err;
      }
      const bot = await this.options.storage.repos.bots.getById(botId);
      if (!bot || bot.workspaceId !== workspaceId) {
        const err = new Error('Responder Bot not found');
        (err as unknown as { status: number }).status = 404;
        throw err;
      }
      return [bot];
    }

    const parsed = parseBotMentions(contentMd);

    if (conversation.kind === 'channel') {
      const memberBots = await this.resolveChannelMemberBots(workspaceId, conversation);
      if (parsed.hasAll) {
        return memberBots;
      }
      if (parsed.mentions.length > 0) {
        const bySlug = new Map(memberBots.map((b) => [b.slug, b]));
        const matched: Bot[] = [];
        for (const slug of parsed.mentions) {
          const found = bySlug.get(slug);
          if (found && !matched.some((b) => b.id === found.id)) {
            matched.push(found);
          }
        }
        return matched;
      }
      if (conversation.defaultResponderBotId) {
        const defaultBot = await this.options.storage.repos.bots.getById(
          conversation.defaultResponderBotId,
        );
        if (defaultBot && defaultBot.workspaceId === workspaceId && !defaultBot.archivedAt) {
          return [defaultBot];
        }
      }
      return [];
    }

    // Thread addressing rules
    const threadMembers = await this.resolveThreadMemberBots(workspaceId, conversation);
    if (parsed.hasAll) {
      return threadMembers;
    }
    if (parsed.mentions.length > 0) {
      const bySlug = new Map(threadMembers.map((b) => [b.slug, b]));
      const matched: Bot[] = [];
      for (const slug of parsed.mentions) {
        const found = bySlug.get(slug);
        if (found && !matched.some((b) => b.id === found.id)) {
          matched.push(found);
        }
      }
      return matched;
    }

    // No explicit mention in Thread: address last active Bot in this Thread
    const recentThreadMsgs = await this.options.storage.repos.messages.listByConversation(
      conversation.id,
      { limit: 25 },
    );
    const lastBotMsg = [...recentThreadMsgs].reverse().find((m) => m.actor.kind === 'bot');
    if (lastBotMsg) {
      const lastBot = await this.options.storage.repos.bots.getById(lastBotMsg.actor.id);
      if (lastBot && lastBot.workspaceId === workspaceId && !lastBot.archivedAt) {
        return [lastBot];
      }
    }

    if (conversation.defaultResponderBotId) {
      const defaultBot = await this.options.storage.repos.bots.getById(
        conversation.defaultResponderBotId,
      );
      if (defaultBot && defaultBot.workspaceId === workspaceId && !defaultBot.archivedAt) {
        return [defaultBot];
      }
    }

    if (conversation.parentMessageId) {
      const parentMsg = await this.options.storage.repos.messages.getById(
        conversation.parentMessageId,
      );
      if (parentMsg && parentMsg.actor.kind === 'bot') {
        const parentBot = await this.options.storage.repos.bots.getById(parentMsg.actor.id);
        if (parentBot && parentBot.workspaceId === workspaceId && !parentBot.archivedAt) {
          return [parentBot];
        }
      }
    }

    if (conversation.parentConversationId) {
      const parentConv = await this.options.storage.repos.conversations.getById(
        conversation.parentConversationId,
      );
      if (parentConv?.defaultResponderBotId) {
        const fallbackBot = await this.options.storage.repos.bots.getById(
          parentConv.defaultResponderBotId,
        );
        if (fallbackBot && fallbackBot.workspaceId === workspaceId && !fallbackBot.archivedAt) {
          return [fallbackBot];
        }
      }
    }

    return [];
  }

  private async dispatchBotTurn(params: {
    workspaceId: string;
    conversation: Conversation;
    bot: Bot;
    profile: ProviderProfile;
    driver: ProviderDriver;
    model?: string;
    reasoningLevel?: string;
    promptText: string;
    traceId: string;
    hopCount: number;
    mode: 'queue' | 'steer';
    turnId?: string;
    parentDelegationId?: string | null;
    triggeringUserMessageId?: string;
    createdAtMs?: number;
    suppressAutoMentions?: boolean;
    readOnlyWorktreePaths?: string[];
    extraConversationReadPaths?: string[];
    extraAttachments?: StoredAttachment[];
    routineContext?: RoutineTurnContext;
    onTurnEvent?: (event: AcpTurnEvent) => void;
  }): Promise<{
    assistantMessage: Message;
    turnId: string;
    queued: boolean;
    settledPromise: Promise<void>;
  }> {
    const sessionKey = makeSessionKey(
      params.workspaceId,
      params.bot.id,
      params.conversation.kind,
      params.conversation.id,
    );
    const turnId = params.turnId ?? `turn_${crypto.randomUUID()}`;
    const ts = new Date(params.createdAtMs ?? Date.now()).toISOString();
    const isBotDefaultProfile = params.profile.id === params.bot.defaultProviderProfileId;
    const effectiveModel =
      params.model ??
      (isBotDefaultProfile ? params.bot.defaultModel : null) ??
      params.profile.defaultModel ??
      null;
    const effectiveReasoningLevel =
      params.reasoningLevel ??
      (isBotDefaultProfile ? (params.bot.defaultReasoningLevel ?? null) : null) ??
      params.profile.defaultReasoningLevel ??
      null;

    const assistantMessage: Message = {
      id: `msg_${crypto.randomUUID()}`,
      workspaceId: params.workspaceId,
      conversationId: params.conversation.id,
      actor: { kind: 'bot', id: params.bot.id, displayName: params.bot.name },
      turnId,
      providerProfileId: params.profile.id,
      model: effectiveModel,
      reasoningLevel: effectiveReasoningLevel,
      status: 'streaming',
      contentMd: '',
      blocks: [],
      traceId: params.traceId,
      hopCount: params.hopCount,
      parentDelegationId: params.parentDelegationId ?? null,
      createdAt: ts,
      updatedAt: ts,
    };

    await this.options.storage.repos.messages.upsert(assistantMessage);

    const activeTurn = createActiveTurn({
      turnId,
      sessionKey,
      conversationId: params.conversation.id,
      workspaceId: params.workspaceId,
      botId: params.bot.id,
      messageId: assistantMessage.id,
      traceId: params.traceId,
      hopCount: params.hopCount,
    });
    this.activeTurns.set(turnId, activeTurn);
    this.activeTurnByMessage.set(assistantMessage.id, activeTurn);

    const job: QueuedTurnJob = {
      activeTurn,
      workspaceId: params.workspaceId,
      conversation: params.conversation,
      bot: params.bot,
      profile: params.profile,
      driver: params.driver,
      model: effectiveModel ?? undefined,
      reasoningLevel: effectiveReasoningLevel ?? undefined,
      promptText: params.promptText,
      assistantMessage,
      triggeringUserMessageId: params.triggeringUserMessageId,
      suppressAutoMentions: params.suppressAutoMentions,
      readOnlyWorktreePaths: params.readOnlyWorktreePaths,
      extraConversationReadPaths: params.extraConversationReadPaths,
      extraAttachments: params.extraAttachments,
      routineContext: params.routineContext,
      onTurnEvent: params.onTurnEvent,
    };

    const existingActive = this.activeTurnBySession.get(sessionKey);
    if (existingActive) {
      if (params.mode === 'steer') {
        // Place steered job at the front of the queue BEFORE cancelling the active turn
        // so executeTurn's finally block drains THIS job next rather than older queued jobs.
        const queue = this.queuedTurnsBySession.get(sessionKey) ?? [];
        queue.unshift(job);
        this.queuedTurnsBySession.set(sessionKey, queue);
        await this.cancelTurn(existingActive.turnId);
        await existingActive.settledPromise;
        return {
          assistantMessage,
          turnId,
          queued: false,
          settledPromise: activeTurn.settledPromise,
        };
      }
      const queue = this.queuedTurnsBySession.get(sessionKey) ?? [];
      queue.push(job);
      this.queuedTurnsBySession.set(sessionKey, queue);
      this.broadcastQueuedTurn(job, queue.length);
      return {
        assistantMessage,
        turnId,
        queued: true,
        settledPromise: activeTurn.settledPromise,
      };
    }

    if (this.activeTurnBySession.has(sessionKey)) {
      const queue = this.queuedTurnsBySession.get(sessionKey) ?? [];
      queue.unshift(job);
      this.queuedTurnsBySession.set(sessionKey, queue);
      this.broadcastQueuedTurn(job, 1);
      return {
        assistantMessage,
        turnId,
        queued: true,
        settledPromise: activeTurn.settledPromise,
      };
    }

    this.activeTurnBySession.set(sessionKey, activeTurn);
    void this.executeTurn(job);
    return {
      assistantMessage,
      turnId,
      queued: false,
      settledPromise: activeTurn.settledPromise,
    };
  }

  private broadcastQueuedTurn(job: QueuedTurnJob, position: number): void {
    this.options.wsHub.broadcast(job.workspaceId, 'turn.queued', {
      conversationId: job.conversation.id,
      messageId: job.assistantMessage.id,
      turnId: job.activeTurn.turnId,
      botId: job.bot.id,
      promptPreview: summarizePromptPreview(job.promptText),
      position,
    });
  }

  private async handlePostTurnMentions(
    ws: Workspace | null,
    conversation: Conversation,
    sourceBot: Bot,
    completedMessage: Message,
  ): Promise<void> {
    if (conversation.kind === 'direct_chat') return;
    if (!completedMessage.contentMd.trim()) return;

    const parsed = parseBotMentions(completedMessage.contentMd);
    if (!parsed.hasAll && parsed.mentions.length === 0) return;

    const memberBots =
      conversation.kind === 'channel'
        ? await this.resolveChannelMemberBots(conversation.workspaceId, conversation)
        : await this.resolveThreadMemberBots(conversation.workspaceId, conversation);

    const eligiblePeers = memberBots.filter((b) => b.id !== sourceBot.id && !b.archivedAt);
    if (eligiblePeers.length === 0) return;

    let targets: Bot[];
    if (parsed.hasAll) {
      targets = eligiblePeers;
    } else {
      const bySlug = new Map(eligiblePeers.map((b) => [b.slug, b]));
      targets = [];
      for (const slug of parsed.mentions) {
        const found = bySlug.get(slug);
        if (found && !targets.some((b) => b.id === found.id)) {
          targets.push(found);
        }
      }
    }
    if (targets.length === 0) return;

    const traceId = completedMessage.traceId ?? `trace_${crypto.randomUUID()}`;
    const budget = this.ensureTraceBudget(
      traceId,
      conversation.workspaceId,
      conversation.id,
      ws?.maxAutonomousHops ?? 6,
    );

    for (const targetBot of targets) {
      const nextHopCount = budget.hopsUsed + 1;
      const basePromptText = `Message from @${sourceBot.slug} in ${conversation.kind === 'channel' ? `#${conversation.title}` : conversation.title}:\n\n${completedMessage.contentMd}`;
      const promptText = formatParallelMentionPrompt(
        conversation,
        targetBot,
        targets,
        basePromptText,
      );

      if (nextHopCount >= budget.maxHops) {
        budget.pausedTriggers.push({
          kind: 'mention',
          conversationId: conversation.id,
          workspaceId: conversation.workspaceId,
          traceId,
          hopCount: nextHopCount,
          fromBotId: sourceBot.id,
          fromBotSlug: sourceBot.slug,
          targetBotId: targetBot.id,
          targetBotSlug: targetBot.slug,
          promptText,
        });
        this.options.wsHub.broadcast(conversation.workspaceId, 'trace.hop_limit_reached', {
          conversationId: conversation.id,
          traceId,
          hopCount: nextHopCount,
          maxHops: budget.maxHops,
          fromBotId: sourceBot.id,
          fromBotSlug: sourceBot.slug,
          targetBotId: targetBot.id,
          targetBotSlug: targetBot.slug,
          kind: 'mention',
        });
        continue;
      }

      budget.hopsUsed = nextHopCount;
      const profile = await this.options.storage.repos.providerProfiles.getById(
        targetBot.defaultProviderProfileId,
      );
      if (!profile) continue;
      const driver = this.options.runtime.getDriver(profile.driverId);
      if (!driver) continue;

      await this.dispatchBotTurn({
        workspaceId: conversation.workspaceId,
        conversation,
        bot: targetBot,
        profile,
        driver,
        promptText,
        traceId,
        hopCount: nextHopCount,
        mode: 'queue',
      });
    }
  }

  private async handleHarnessPingBot(params: {
    session: HarnessSessionContext;
    targetBotSlug: string;
    message: string;
    channelId?: string;
    threadId?: string;
  }): Promise<HarnessPingResult> {
    const { session, targetBotSlug, message } = params;
    const targetBot = await this.options.storage.repos.bots.getBySlug(
      session.workspaceId,
      targetBotSlug,
    );
    if (!targetBot || targetBot.archivedAt) {
      throw new Error(`Bot "@${targetBotSlug}" not found in workspace`);
    }
    if (targetBot.id === session.botId) {
      throw new Error('A Bot cannot ping itself');
    }

    const targetConvId = params.threadId ?? params.channelId ?? session.conversationId;
    const conv = await this.options.storage.repos.conversations.getById(targetConvId);
    if (!conv || conv.workspaceId !== session.workspaceId) {
      throw new Error(`Target conversation "${targetConvId}" not found`);
    }
    if (conv.kind === 'direct_chat') {
      throw new Error(
        'Cannot use ping_bot on a Direct Chat; use delegate_to_bot for subtasks or ping inside a Channel/Thread',
      );
    }

    // Verify calling Bot belongs to the target Channel/Thread
    const callerMembers =
      conv.kind === 'channel'
        ? await this.resolveChannelMemberBots(session.workspaceId, conv)
        : await this.resolveThreadMemberBots(session.workspaceId, conv);
    if (!callerMembers.some((b) => b.id === session.botId)) {
      throw new Error(
        `Bot "@${session.botSlug}" is not a member of target conversation "${conv.id}"`,
      );
    }

    const ws = await this.resolveWorkspace(session.workspaceId);
    const traceId = session.traceId ?? `trace_${crypto.randomUUID()}`;
    const budget = this.ensureTraceBudget(
      traceId,
      session.workspaceId,
      conv.id,
      ws?.maxAutonomousHops ?? 6,
    );
    const nextHopCount = budget.hopsUsed + 1;

    const promptText = `Handoff ping from @${session.botSlug}:\n\n${message}`;

    if (nextHopCount >= budget.maxHops) {
      budget.pausedTriggers.push({
        kind: 'ping',
        conversationId: conv.id,
        workspaceId: session.workspaceId,
        traceId,
        hopCount: nextHopCount,
        fromBotId: session.botId,
        fromBotSlug: session.botSlug,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        promptText,
      });
      this.options.wsHub.broadcast(session.workspaceId, 'trace.hop_limit_reached', {
        conversationId: conv.id,
        traceId,
        hopCount: nextHopCount,
        maxHops: budget.maxHops,
        fromBotId: session.botId,
        fromBotSlug: session.botSlug,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        kind: 'ping',
      });
      return {
        status: 'paused_hop_limit',
        conversationId: conv.id,
        targetBotSlug: targetBot.slug,
        traceId,
        hopCount: nextHopCount,
        maxHops: budget.maxHops,
      };
    }

    budget.hopsUsed = nextHopCount;

    // Ensure target Bot is a member of the Channel/Thread when explicitly pinged
    if (conv.kind === 'channel' || conv.kind === 'thread') {
      await this.options.storage.repos.conversations.addMember({
        conversationId: conv.id,
        actorKind: 'bot',
        actorId: targetBot.id,
        role: 'member',
        joinedAt: new Date().toISOString(),
      });
    }

    const profile = await this.options.storage.repos.providerProfiles.getById(
      targetBot.defaultProviderProfileId,
    );
    if (!profile) {
      throw new Error(`Provider profile not found for @${targetBot.slug}`);
    }
    const driver = this.options.runtime.getDriver(profile.driverId);
    if (!driver) {
      throw new Error(`Driver not found: ${profile.driverId}`);
    }

    const dispatched = await this.dispatchBotTurn({
      workspaceId: session.workspaceId,
      conversation: conv,
      bot: targetBot,
      profile,
      driver,
      promptText,
      traceId,
      hopCount: nextHopCount,
      mode: 'queue',
    });

    return {
      status: 'triggered',
      conversationId: conv.id,
      targetBotSlug: targetBot.slug,
      turnId: dispatched.turnId,
      messageId: dispatched.assistantMessage.id,
      traceId,
      hopCount: nextHopCount,
    };
  }

  private async ensureDirectChat(workspaceId: string, bot: Bot): Promise<Conversation> {
    const key = `${workspaceId}:${bot.id}`;
    const existingFlight = this.inFlightDirectChats.get(key);
    if (existingFlight) {
      return existingFlight;
    }

    const task = (async (): Promise<Conversation> => {
      const existing = await this.options.storage.repos.conversations.findDirectChat(
        workspaceId,
        bot.id,
      );
      if (existing) {
        return existing;
      }

      const now = new Date().toISOString();
      const created = await this.options.storage.repos.conversations.upsert({
        id: `conv_${crypto.randomUUID()}`,
        workspaceId,
        kind: 'direct_chat',
        title: bot.name,
        topic: '',
        parentConversationId: null,
        parentMessageId: null,
        defaultResponderBotId: bot.id,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      });
      await this.options.storage.repos.conversations.addMember({
        conversationId: created.id,
        actorKind: 'bot',
        actorId: bot.id,
        role: 'member',
        joinedAt: now,
      });
      return created;
    })();

    this.inFlightDirectChats.set(key, task);
    try {
      return await task;
    } finally {
      if (this.inFlightDirectChats.get(key) === task) {
        this.inFlightDirectChats.delete(key);
      }
    }
  }

  private isSessionOccupiedByAncestorTurn(
    targetSessionKey: string,
    startTurnId: string | null,
  ): boolean {
    const occupying = this.activeTurnBySession.get(targetSessionKey);
    if (!occupying || !startTurnId) {
      return false;
    }
    const visited = new Set<string>();
    let cursor: string | null = startTurnId;
    while (cursor && !visited.has(cursor)) {
      if (cursor === occupying.turnId) {
        return true;
      }
      visited.add(cursor);
      let parent: string | null = null;
      for (const del of this.activeDelegations.values()) {
        if (del.delegationTurnId === cursor) {
          parent = del.parentTurnId;
          break;
        }
      }
      cursor = parent;
    }
    return false;
  }

  private async handleHarnessDelegateToBot(params: {
    session: HarnessSessionContext;
    targetBotSlug: string;
    task: string;
    providerProfileId?: string;
  }): Promise<HarnessDelegationResult> {
    const { session, targetBotSlug, task, providerProfileId } = params;
    const targetBot = await this.options.storage.repos.bots.getBySlug(
      session.workspaceId,
      targetBotSlug,
    );
    if (!targetBot || targetBot.archivedAt) {
      throw new Error(`Bot "@${targetBotSlug}" not found in workspace`);
    }
    if (targetBot.id === session.botId) {
      throw new Error('A Bot cannot delegate to itself');
    }

    const ws = await this.resolveWorkspace(session.workspaceId);
    const traceId = session.traceId ?? `trace_${crypto.randomUUID()}`;
    const budget = this.ensureTraceBudget(
      traceId,
      session.workspaceId,
      session.conversationId,
      ws?.maxAutonomousHops ?? 6,
    );
    const nextHopCount = budget.hopsUsed + 1;

    const delegationId = `del_${crypto.randomUUID()}`;

    if (nextHopCount >= budget.maxHops) {
      budget.pausedTriggers.push({
        kind: 'delegation',
        conversationId: session.conversationId,
        workspaceId: session.workspaceId,
        traceId,
        hopCount: nextHopCount,
        fromBotId: session.botId,
        fromBotSlug: session.botSlug,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        promptText: `Delegated task from @${session.botSlug}:\n\n${task}`,
        task,
        providerProfileId,
        parentMessageId: session.messageId,
      });
      this.options.wsHub.broadcast(session.workspaceId, 'trace.hop_limit_reached', {
        conversationId: session.conversationId,
        traceId,
        hopCount: nextHopCount,
        maxHops: budget.maxHops,
        fromBotId: session.botId,
        fromBotSlug: session.botSlug,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        kind: 'delegation',
      });
      return {
        status: 'paused_hop_limit',
        delegationId,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        traceId,
        hopCount: nextHopCount,
        maxHops: budget.maxHops,
      };
    }

    budget.hopsUsed = nextHopCount;

    const profileId = providerProfileId ?? targetBot.defaultProviderProfileId;
    const profile = await this.options.storage.repos.providerProfiles.getById(profileId);
    if (!profile || profile.workspaceId !== session.workspaceId) {
      throw new Error(`Provider profile not found: ${profileId}`);
    }
    const driver = this.options.runtime.getDriver(profile.driverId);
    if (!driver) {
      throw new Error(`Driver not found: ${profile.driverId}`);
    }

    const [targetDirectChat, sourceBot] = await Promise.all([
      this.ensureDirectChat(session.workspaceId, targetBot),
      this.options.storage.repos.bots.getById(session.botId),
    ]);

    const nowMs = Date.now();
    const requestMessage: Message = {
      id: `msg_${crypto.randomUUID()}`,
      workspaceId: session.workspaceId,
      conversationId: targetDirectChat.id,
      actor: {
        kind: 'bot',
        id: session.botId,
        displayName: sourceBot?.name ?? session.botSlug,
      },
      turnId: null,
      providerProfileId: null,
      status: 'completed',
      contentMd: task,
      blocks: [],
      traceId,
      hopCount: nextHopCount,
      parentDelegationId: delegationId,
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };
    await this.options.storage.repos.messages.upsert(requestMessage);
    this.options.wsHub.broadcast(session.workspaceId, 'message.created', {
      conversationId: targetDirectChat.id,
      message: requestMessage,
    });
    void this.options.pluginManager
      ?.runHooks(
        session.workspaceId,
        'on_message',
        {
          workspaceId: session.workspaceId,
          conversationId: targetDirectChat.id,
          messageId: requestMessage.id,
          actor: requestMessage.actor,
          contentMd: requestMessage.contentMd,
        },
        { target: targetDirectChat.title },
      )
      .catch(() => undefined);

    const delegationToolCalls: Array<{
      callId: string;
      name: string;
      status: 'running' | 'completed' | 'failed' | 'denied';
      output?: string;
    }> = [];
    let targetMessageId: string | undefined;

    const emitParentDelegationBlock = async (
      status: 'running' | 'completed' | 'failed',
      summary?: string,
    ): Promise<void> => {
      const block: MessageBlock = {
        kind: 'delegation',
        delegationId,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        task,
        status,
        targetConversationId: targetDirectChat.id,
        ...(targetMessageId ? { targetMessageId } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(delegationToolCalls.length > 0
          ? { toolCalls: delegationToolCalls.map((tc) => ({ ...tc })) }
          : {}),
      };
      if (session.messageId) {
        const parentTurn = this.activeTurnByMessage.get(session.messageId);
        if (parentTurn?.applyLiveBlock) {
          parentTurn.applyLiveBlock(block);
          return;
        }
        // Fallback if parent turn already settled: patch persisted message directly
        const parentMsg = await this.options.storage.repos.messages.getById(session.messageId);
        if (parentMsg) {
          const idx = parentMsg.blocks.findIndex(
            (b) => b.kind === 'delegation' && b.delegationId === delegationId,
          );
          const nextBlocks =
            idx >= 0
              ? parentMsg.blocks.map((b, i) => (i === idx ? block : b))
              : [...parentMsg.blocks, block];
          await this.options.storage.repos.messages.upsert({
            ...parentMsg,
            blocks: nextBlocks,
            updatedAt: new Date().toISOString(),
          });
          this.options.wsHub.broadcast(session.workspaceId, 'turn.block', {
            conversationId: session.conversationId,
            messageId: parentMsg.id,
            turnId: parentMsg.turnId ?? delegationId,
            block,
          });
        }
      }
    };

    const delegationTurnId = `turn_${crypto.randomUUID()}`;
    const parentTurnId = session.messageId
      ? (this.activeTurnByMessage.get(session.messageId)?.turnId ?? null)
      : null;
    const targetSessionKey = makeSessionKey(
      session.workspaceId,
      targetBot.id,
      targetDirectChat.kind,
      targetDirectChat.id,
    );
    const isCyclicDeadlock = this.isSessionOccupiedByAncestorTurn(targetSessionKey, parentTurnId);

    let resolveDelegationSettled = () => {};
    const settledPromise = new Promise<void>((resolve) => {
      resolveDelegationSettled = resolve;
    });
    const activeDelegation: ActiveDelegation = {
      delegationId,
      delegationTurnId,
      parentTurnId,
      targetBotId: targetBot.id,
      isDispatchedTurn: !isCyclicDeadlock,
      handle: null,
      cancelled: false,
      settledPromise,
      resolveSettled: resolveDelegationSettled,
    };
    this.activeDelegations.set(delegationId, activeDelegation);

    const delegationPrompt = `Delegated task from @${session.botSlug} (id: ${delegationId}):\n\n${task}`;
    const delegated = await this.collectDelegatedAttachments(session);

    // Primary path: run inside the target Bot's Direct Chat session so messages,
    // streaming blocks, approvals, and cross-turn memory stay unified in that Bot's chat.
    if (!isCyclicDeadlock) {
      let capturedFailureError: string | null = null;
      try {
        const dispatched = await this.dispatchBotTurn({
          workspaceId: session.workspaceId,
          conversation: targetDirectChat,
          bot: targetBot,
          profile,
          driver,
          promptText: delegationPrompt,
          traceId,
          hopCount: nextHopCount,
          mode: 'queue',
          turnId: delegationTurnId,
          parentDelegationId: delegationId,
          triggeringUserMessageId: requestMessage.id,
          createdAtMs: nowMs + 1,
          suppressAutoMentions: true,
          extraAttachments: delegated.attachments,
          extraConversationReadPaths: delegated.readPaths,
          onTurnEvent: (event) => {
            if (activeDelegation.cancelled) return;
            if (event.type === 'tool.started' && event.callId && event.name) {
              delegationToolCalls.push({
                callId: event.callId,
                name: event.name,
                status: 'running',
              });
              void emitParentDelegationBlock('running');
            } else if (event.type === 'tool.completed' && event.callId && event.status) {
              const existing = delegationToolCalls.find((t) => t.callId === event.callId);
              if (existing) {
                existing.status = event.status;
                if (event.output !== undefined) {
                  existing.output = this.redactText(event.output).slice(0, 240);
                }
                void emitParentDelegationBlock('running');
              }
            } else if (event.type === 'turn.failed' && event.error) {
              capturedFailureError = this.redactText(event.error);
            }
          },
        });

        targetMessageId = dispatched.assistantMessage.id;
        await emitParentDelegationBlock('running');

        if (activeDelegation.cancelled) {
          await this.cancelTurn(dispatched.turnId);
        }

        await dispatched.settledPromise;

        const finalMsg = await this.options.storage.repos.messages.getById(targetMessageId);

        if (activeDelegation.cancelled || finalMsg?.status === 'interrupted') {
          const errorMessage = 'Delegation cancelled';
          await emitParentDelegationBlock('failed', `Error: ${errorMessage}`);
          this.activeDelegations.delete(delegationId);
          this.broadcastBotIdleIfUnbusy(session.workspaceId, targetBot.id, targetDirectChat.id);
          return {
            status: 'failed',
            delegationId,
            targetBotId: targetBot.id,
            targetBotSlug: targetBot.slug,
            targetConversationId: targetDirectChat.id,
            targetMessageId,
            error: errorMessage,
            traceId,
            hopCount: nextHopCount,
          };
        }

        if (finalMsg?.status === 'failed') {
          const errorBlockMessage = [...finalMsg.blocks]
            .reverse()
            .find((b): b is Extract<MessageBlock, { kind: 'error' }> => b.kind === 'error')
            ?.message?.trim();
          const strippedError = finalMsg.contentMd.match(/(?:^|\n\n)Error: ([^\n]+)$/)?.[1]?.trim();
          const errorMessage =
            capturedFailureError ||
            errorBlockMessage ||
            strippedError ||
            finalMsg.contentMd.trim() ||
            'Delegated Bot turn failed';
          await emitParentDelegationBlock('failed', `Error: ${errorMessage}`);
          this.activeDelegations.delete(delegationId);
          return {
            status: 'failed',
            delegationId,
            targetBotId: targetBot.id,
            targetBotSlug: targetBot.slug,
            targetConversationId: targetDirectChat.id,
            targetMessageId,
            error: errorMessage,
            traceId,
            hopCount: nextHopCount,
          };
        }

        const summary = finalMsg?.contentMd.trim() || '(Delegated Bot returned no text output)';
        await emitParentDelegationBlock('completed', summary);
        this.activeDelegations.delete(delegationId);
        this.broadcastBotIdleIfUnbusy(session.workspaceId, targetBot.id, targetDirectChat.id);

        return {
          status: 'completed',
          delegationId,
          targetBotId: targetBot.id,
          targetBotSlug: targetBot.slug,
          targetConversationId: targetDirectChat.id,
          targetMessageId,
          summary,
          traceId,
          hopCount: nextHopCount,
        };
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        const safeErr = this.redactText(errorMessage);
        await emitParentDelegationBlock('failed', `Error: ${safeErr}`);
        this.activeDelegations.delete(delegationId);
        this.broadcastBotIdleIfUnbusy(session.workspaceId, targetBot.id, targetDirectChat.id);
        return {
          status: 'failed',
          delegationId,
          targetBotId: targetBot.id,
          targetBotSlug: targetBot.slug,
          targetConversationId: targetDirectChat.id,
          targetMessageId,
          error: safeErr,
          traceId,
          hopCount: nextHopCount,
        };
      } finally {
        this.activeDelegations.delete(delegationId);
        activeDelegation.resolveSettled();
      }
    }

    // Cyclic-delegation fallback: an ancestor turn in this exact delegation chain is
    // currently holding targetDirectChat's session slot, so queueing on it would deadlock.
    // Run an isolated ACP handle while still persisting and streaming messages to targetDirectChat.
    const isTargetDefaultProfile = profile.id === targetBot.defaultProviderProfileId;
    const effectiveModel =
      (isTargetDefaultProfile ? targetBot.defaultModel : null) ?? profile.defaultModel ?? null;
    const effectiveReasoningLevel =
      (isTargetDefaultProfile ? (targetBot.defaultReasoningLevel ?? null) : null) ??
      profile.defaultReasoningLevel ??
      null;
    const replyTs = new Date(nowMs + 1).toISOString();
    let mutableMessage: Message = {
      id: `msg_${crypto.randomUUID()}`,
      workspaceId: session.workspaceId,
      conversationId: targetDirectChat.id,
      actor: { kind: 'bot', id: targetBot.id, displayName: targetBot.name },
      turnId: delegationTurnId,
      providerProfileId: profile.id,
      model: effectiveModel,
      reasoningLevel: effectiveReasoningLevel,
      status: 'streaming',
      contentMd: '',
      blocks: [],
      traceId,
      hopCount: nextHopCount,
      parentDelegationId: delegationId,
      createdAt: replyTs,
      updatedAt: replyTs,
    };
    await this.options.storage.repos.messages.upsert(mutableMessage);
    targetMessageId = mutableMessage.id;
    await emitParentDelegationBlock('running');

    const allBots = await this.options.storage.repos.bots.list(session.workspaceId);
    const cwd = ws?.rootPath ? path.join(ws.rootPath, 'bots', targetBot.slug) : process.cwd();
    const providerEnv = await this.resolveProviderEnv(session.workspaceId, profile);
    const providerReadWritePaths = resolveEffectiveProviderDirs(driver, profile, providerEnv);
    const isolationPolicy = await this.buildIsolationPolicy(ws, session.workspaceId, targetBot, {
      extraConversationReadPaths: delegated.readPaths,
      providerReadWritePaths,
      conversation: targetDirectChat,
    });
    const isolator =
      this.explicitIsolator ??
      createExecutionIsolator(Boolean(ws?.isolationGlobalEnabled && targetBot.isolationEnabled));
    const [promptCtx, registeredProjects, allProviderProfiles] = await Promise.all([
      this.buildPromptContext(ws, session.workspaceId, targetBot),
      this.options.storage.repos.projects.list(session.workspaceId),
      this.options.storage.repos.providerProfiles.list(session.workspaceId),
    ]);
    const providerProfiles = allProviderProfiles.map((p) => ({
      id: p.id,
      name: p.name,
      driverId: p.driverId,
      defaultModel: p.defaultModel,
      childDefaultModel: p.childDefaultModel,
      defaultReasoningLevel: p.defaultReasoningLevel ?? null,
      childDefaultReasoningLevel: p.childDefaultReasoningLevel ?? null,
      models: (p.modelCatalog?.models ?? []).map((m) => m.id),
      reasoningLevels: (p.modelCatalog?.reasoningLevels ?? []).map((r) => r.id),
    }));
    const systemPromptParts = composeSystemPromptParts({
      workspace: ws,
      bot: targetBot,
      conversation: targetDirectChat,
      peerBots: allBots,
      enabledSkills: promptCtx.enabledSkills,
      registeredProjects,
      providerProfiles,
      memoryFiles: promptCtx.memoryFiles,
      memoryIndexContent: promptCtx.memoryIndexContent,
      memoryBudgetPressure: promptCtx.memoryBudgetPressure,
      userRules: promptCtx.userRules,
      workspaceRules: promptCtx.workspaceRules,
      botRules: promptCtx.botRules,
    });

    const delegationHarnessToken = this.options.harnessMcp?.issueToken({
      workspaceId: session.workspaceId,
      botId: targetBot.id,
      botSlug: targetBot.slug,
      conversationId: targetDirectChat.id,
      messageId: mutableMessage.id,
      traceId,
      hopCount: nextHopCount,
    });

    const mcpServers = await this.buildEffectiveMcpServers(
      session.workspaceId,
      targetBot,
      profile,
      delegationHarnessToken,
    );

    let driverTerminal: DriverTerminalState = null;
    let handle: AcpSessionHandle | null = null;
    let delegationChecklistChain: Promise<void> = Promise.resolve();
    let closedForDelegationChecklist = false;
    const enqueueDelegationChecklistUpdate = (steps: readonly ChecklistItem[]): void => {
      if (closedForDelegationChecklist) return;
      delegationChecklistChain = delegationChecklistChain
        .then(async () => {
          await this.updateConversationChecklistFromPlan({
            workspaceId: session.workspaceId,
            conversationId: targetDirectChat.id,
            bot: targetBot,
            turnId: delegationTurnId,
            steps,
          });
        })
        .catch(() => {
          // Best-effort checklist persistence
        });
    };
    const flushAndStopDelegationChecklist = async (): Promise<void> => {
      closedForDelegationChecklist = true;
      await delegationChecklistChain;
    };
    try {
      await this.clearResolvedConversationChecklistIfNeeded(
        session.workspaceId,
        targetDirectChat.id,
      );
      this.options.wsHub.broadcast(session.workspaceId, 'bot.status_changed', {
        botId: targetBot.id,
        conversationId: targetDirectChat.id,
        status: 'thinking',
      });
      this.options.wsHub.broadcast(session.workspaceId, 'turn.started', {
        conversationId: targetDirectChat.id,
        messageId: mutableMessage.id,
        turnId: delegationTurnId,
        botId: targetBot.id,
        providerProfileId: profile.id,
        ...(mutableMessage.model ? { model: mutableMessage.model } : {}),
        ...(mutableMessage.reasoningLevel ? { reasoningLevel: mutableMessage.reasoningLevel } : {}),
        parentDelegationId: delegationId,
      });

      handle = await driver.spawnSession({
        profile,
        botId: targetBot.id,
        cwd,
        mcpServers,
        model: effectiveModel ?? undefined,
        reasoningLevel: effectiveReasoningLevel ?? undefined,
        systemPrompt: systemPromptParts.fullText
          ? {
              mode: targetBot.overrideBasePrompt ? 'override' : 'append',
              text: systemPromptParts.fullText,
              stableText: systemPromptParts.stableText,
            }
          : undefined,
        isolator,
        isolationPolicy,
        env: providerEnv,
        onEvent: (event) => {
          if (activeDelegation.cancelled) return;
          persistContextFromEvent({
            storage: this.options.storage,
            workspaceId: session.workspaceId,
            providerProfileId: profile.id,
            event,
          });
          mutableMessage = applyTurnUsage(mutableMessage, event);
          if (event.type === 'message.delta' && event.delta) {
            const safeDelta = this.redactText(event.delta);
            const nextContentMd = appendDeltaToContentMd(
              mutableMessage.contentMd,
              mutableMessage.blocks,
              safeDelta,
            );
            mutableMessage = {
              ...mutableMessage,
              contentMd: nextContentMd,
              blocks: appendTextBlock(mutableMessage.blocks, safeDelta),
              updatedAt: new Date().toISOString(),
            };
            this.options.wsHub.broadcast(session.workspaceId, 'turn.delta', {
              conversationId: targetDirectChat.id,
              messageId: mutableMessage.id,
              turnId: delegationTurnId,
              delta: safeDelta,
            });
            return;
          }

          const blockSnapshot = this.applyBlockEvent(mutableMessage.blocks, event);
          if (blockSnapshot) {
            if (event.type === 'plan.updated' && event.steps) {
              enqueueDelegationChecklistUpdate(event.steps);
            }
            mutableMessage = {
              ...mutableMessage,
              updatedAt: new Date().toISOString(),
            };
            this.options.wsHub.broadcast(session.workspaceId, 'turn.block', {
              conversationId: targetDirectChat.id,
              messageId: mutableMessage.id,
              turnId: delegationTurnId,
              block: blockSnapshot,
            });
          }

          if (event.type === 'tool.started' && event.callId && event.name) {
            delegationToolCalls.push({
              callId: event.callId,
              name: event.name,
              status: 'running',
            });
            void emitParentDelegationBlock('running');
          } else if (event.type === 'tool.completed' && event.callId && event.status) {
            const existing = delegationToolCalls.find((t) => t.callId === event.callId);
            if (existing) {
              existing.status = event.status;
              if (event.output !== undefined) {
                existing.output = this.redactText(event.output).slice(0, 240);
              }
              void emitParentDelegationBlock('running');
            }
          } else if (event.type === 'turn.completed') {
            driverTerminal = { kind: 'completed' };
          } else if (event.type === 'turn.interrupted') {
            driverTerminal = { kind: 'interrupted', reason: event.reason };
          } else if (event.type === 'turn.failed') {
            driverTerminal = { kind: 'failed', error: this.redactText(event.error) };
          }
        },
        onPermissionRequest: async (request) => {
          const payload: Record<string, unknown> = { ...request.payload };
          const checkMode = payload.readOnly === true ? 'read' : 'write';
          if (
            (request.category === 'file_write' || payload.readOnly === true) &&
            typeof payload.outsideWorkspace !== 'boolean'
          ) {
            const { path: targetPath } = extractApprovalFields(
              request.category,
              payload,
              request.title,
            );
            if (isolationPolicy && targetPath) {
              try {
                const access = checkPathAccess(targetPath, checkMode, isolationPolicy, cwd);
                payload.outsideWorkspace = !access.allowed;
              } catch {
                payload.outsideWorkspace = true;
              }
            }
          }
          const hookGate = await this.evaluateBeforeToolHook({
            workspaceId: session.workspaceId,
            conversationId: targetDirectChat.id,
            bot: targetBot,
            category: request.category,
            title: request.title,
            payload,
          });
          if (hookGate.action === 'deny') {
            return { decision: 'deny' };
          }
          const decision = await this.options.approvalGate.requestPermission({
            workspaceId: session.workspaceId,
            bot: targetBot,
            conversationId: targetDirectChat.id,
            messageId: mutableMessage.id,
            turnId: delegationTurnId,
            category: request.category,
            title: request.title,
            payload,
            isolationPolicy,
            cwd,
            forceAsk: hookGate.action === 'escalate',
          });
          return { decision };
        },
      });
      activeDelegation.handle = handle;

      if (activeDelegation.cancelled) {
        throw new Error('Delegation cancelled');
      }

      const cyclicDelivery = ws?.rootPath
        ? await buildAttachmentDeliveryPlan({
            storage: this.options.storage,
            imageProcessor: this.imageProcessor,
            workspaceRoot: ws.rootPath,
            botId: targetBot.id,
            conversation: targetDirectChat,
            profile,
            extraAttachments: delegated.attachments,
            extraReadPaths: delegated.readPaths,
          })
        : { attachments: [], promptBlocks: [] as PromptContentBlock[], conversationReadPaths: [] };
      await handle.prompt(
        cyclicDelivery.promptBlocks.length > 0
          ? [{ type: 'text', text: delegationPrompt }, ...cyclicDelivery.promptBlocks]
          : delegationPrompt,
        delegationTurnId,
      );
      await flushAndStopDelegationChecklist();

      const terminal = driverTerminal as DriverTerminalState;
      if (activeDelegation.cancelled || terminal?.kind === 'interrupted') {
        throw new Error('Delegation cancelled');
      }
      if (terminal?.kind === 'failed') {
        throw new Error(terminal.error);
      }

      await this.finalizeConversationChecklistForTurn(
        session.workspaceId,
        targetDirectChat.id,
        delegationTurnId,
        'pending',
      );

      const completed: Message = {
        ...mutableMessage,
        blocks: finalizeInFlightBlocks(mutableMessage.blocks, 'cancelled'),
        status: 'completed',
        updatedAt: new Date().toISOString(),
      };
      await this.options.storage.repos.messages.upsert(completed);
      if (cyclicDelivery.attachments.length > 0) {
        await this.options.storage.repos.attachments.markDelivered({
          workspaceId: session.workspaceId,
          botId: targetBot.id,
          conversationId: targetDirectChat.id,
          attachmentIds: cyclicDelivery.attachments.map((attachment) => attachment.id),
          deliveredAt: new Date().toISOString(),
        });
      }
      this.options.wsHub.broadcast(session.workspaceId, 'turn.completed', {
        conversationId: targetDirectChat.id,
        messageId: completed.id,
        turnId: delegationTurnId,
        message: completed,
      });

      const summary = completed.contentMd.trim() || '(Delegated Bot returned no text output)';
      await emitParentDelegationBlock('completed', summary);
      this.activeDelegations.delete(delegationId);
      this.broadcastBotIdleIfUnbusy(session.workspaceId, targetBot.id, targetDirectChat.id);

      return {
        status: 'completed',
        delegationId,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        targetConversationId: targetDirectChat.id,
        targetMessageId: completed.id,
        summary,
        traceId,
        hopCount: nextHopCount,
      };
    } catch (err) {
      await flushAndStopDelegationChecklist();
      const errorMessage = err instanceof Error ? err.message : String(err);
      const safeErr = this.redactText(errorMessage);
      const wasInterrupted =
        activeDelegation.cancelled ||
        (driverTerminal as DriverTerminalState)?.kind === 'interrupted';
      await this.finalizeConversationChecklistForTurn(
        session.workspaceId,
        targetDirectChat.id,
        delegationTurnId,
        wasInterrupted ? 'pending' : 'failed',
      );
      if (activeDelegation.cancelled) {
        const interrupted: Message = {
          ...mutableMessage,
          blocks: finalizeInFlightBlocks(mutableMessage.blocks, 'cancelled'),
          status: 'interrupted',
          updatedAt: new Date().toISOString(),
        };
        await this.options.storage.repos.messages.upsert(interrupted);
        this.options.wsHub.broadcast(session.workspaceId, 'turn.interrupted', {
          conversationId: targetDirectChat.id,
          messageId: interrupted.id,
          turnId: delegationTurnId,
          reason: 'cancelled',
          message: interrupted,
        });
      } else {
        const failed: Message = {
          ...mutableMessage,
          status: 'failed',
          blocks: [
            ...finalizeInFlightBlocks(mutableMessage.blocks, 'failed'),
            { kind: 'error', message: safeErr },
          ],
          updatedAt: new Date().toISOString(),
        };
        await this.options.storage.repos.messages.upsert(failed);
        this.options.wsHub.broadcast(session.workspaceId, 'turn.failed', {
          conversationId: targetDirectChat.id,
          messageId: failed.id,
          turnId: delegationTurnId,
          error: safeErr,
          message: failed,
        });
      }
      await emitParentDelegationBlock('failed', `Error: ${safeErr}`);
      this.activeDelegations.delete(delegationId);
      if (activeDelegation.cancelled) {
        this.broadcastBotIdleIfUnbusy(session.workspaceId, targetBot.id, targetDirectChat.id);
      } else {
        this.options.wsHub.broadcast(session.workspaceId, 'bot.status_changed', {
          botId: targetBot.id,
          conversationId: targetDirectChat.id,
          status: 'error',
        });
      }
      return {
        status: 'failed',
        delegationId,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        targetConversationId: targetDirectChat.id,
        targetMessageId: mutableMessage.id,
        error: safeErr,
        traceId,
        hopCount: nextHopCount,
      };
    } finally {
      await flushAndStopDelegationChecklist();
      this.activeDelegations.delete(delegationId);
      if (delegationHarnessToken) {
        this.options.harnessMcp?.revokeToken(delegationHarnessToken);
      }
      if (handle) {
        try {
          await handle.close();
        } catch {
          // Ignore close errors
        }
      }
      activeDelegation.resolveSettled();
    }
  }

  private buildHarnessMcpServers(token: string | undefined): McpServerConfig[] {
    if (!token || !this.daemonBaseUrl) {
      return [];
    }
    return [
      {
        id: 'singularity-harness',
        name: 'singularity-harness',
        transport: 'http',
        url: `${this.daemonBaseUrl}/internal/mcp/harness`,
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    ];
  }

  private revokeHarnessToken(sessionKey: string): void {
    const token = this.harnessTokensBySession.get(sessionKey);
    if (token) {
      this.harnessTokensBySession.delete(sessionKey);
      this.options.harnessMcp?.revokeToken(token);
    }
  }

  private async executeTurn(job: QueuedTurnJob): Promise<void> {
    const {
      activeTurn,
      workspaceId,
      conversation,
      bot,
      profile,
      driver,
      promptText,
      assistantMessage,
      triggeringUserMessageId,
      handoffReason,
    } = job;

    const ws = await this.resolveWorkspace(workspaceId);
    const contextType: SessionContextType = conversation.kind;
    const sessionKey = activeTurn.sessionKey;

    await this.clearResolvedConversationChecklistIfNeeded(workspaceId, conversation.id);

    this.options.wsHub.broadcast(workspaceId, 'bot.status_changed', {
      botId: bot.id,
      conversationId: conversation.id,
      status: 'thinking',
    });

    this.options.wsHub.broadcast(workspaceId, 'turn.started', {
      conversationId: conversation.id,
      messageId: assistantMessage.id,
      turnId: activeTurn.turnId,
      botId: bot.id,
      providerProfileId: profile.id,
      ...(assistantMessage.model ? { model: assistantMessage.model } : {}),
      ...(assistantMessage.reasoningLevel
        ? { reasoningLevel: assistantMessage.reasoningLevel }
        : {}),
      ...(assistantMessage.parentDelegationId
        ? { parentDelegationId: assistantMessage.parentDelegationId }
        : {}),
    });

    let mutableMessage: Message = {
      ...assistantMessage,
      blocks: [...assistantMessage.blocks],
    };
    let driverTerminal: DriverTerminalState = null;

    let checkpointChain: Promise<void> = Promise.resolve();
    let checklistChain: Promise<void> = Promise.resolve();
    let checkpointTimer: ReturnType<typeof setTimeout> | null = null;
    let dirtyDelta = false;
    let closedForCheckpoints = false;

    const enqueueChecklistUpdate = (steps: readonly ChecklistItem[]): void => {
      if (closedForCheckpoints) return;
      checklistChain = checklistChain
        .then(async () => {
          await this.updateConversationChecklistFromPlan({
            workspaceId,
            conversationId: conversation.id,
            bot,
            turnId: activeTurn.turnId,
            steps,
          });
        })
        .catch(() => {
          // Best-effort checklist persistence
        });
    };

    const enqueueCheckpoint = (snapshot: Message): void => {
      if (closedForCheckpoints) return;
      checkpointChain = checkpointChain
        .then(async () => {
          if (closedForCheckpoints) return;
          await this.options.storage.repos.messages.upsert(snapshot);
        })
        .catch(() => {
          // Best-effort intermediate checkpoint
        });
    };

    const scheduleDeltaCheckpoint = (): void => {
      dirtyDelta = true;
      if (checkpointTimer || closedForCheckpoints) return;
      checkpointTimer = setTimeout(() => {
        checkpointTimer = null;
        if (!dirtyDelta || closedForCheckpoints) return;
        dirtyDelta = false;
        enqueueCheckpoint({
          ...mutableMessage,
          blocks: mutableMessage.blocks.map((b) => ({ ...b })),
        });
      }, DELTA_CHECKPOINT_INTERVAL_MS);
    };

    const flushAndStopCheckpoints = async (): Promise<void> => {
      closedForCheckpoints = true;
      if (checkpointTimer) {
        clearTimeout(checkpointTimer);
        checkpointTimer = null;
      }
      await Promise.all([checkpointChain, checklistChain]);
    };

    activeTurn.applyLiveBlock = (block: MessageBlock) => {
      if (block.kind === 'delegation') {
        const idx = mutableMessage.blocks.findIndex(
          (b) => b.kind === 'delegation' && b.delegationId === block.delegationId,
        );
        if (idx >= 0) {
          mutableMessage.blocks[idx] = block;
        } else {
          mutableMessage.blocks.push(block);
        }
      } else {
        mutableMessage.blocks.push(block);
      }
      mutableMessage = {
        ...mutableMessage,
        updatedAt: new Date().toISOString(),
      };
      this.options.wsHub.broadcast(workspaceId, 'turn.block', {
        conversationId: conversation.id,
        messageId: mutableMessage.id,
        turnId: activeTurn.turnId,
        block: { ...block },
      });
      enqueueCheckpoint({
        ...mutableMessage,
        blocks: mutableMessage.blocks.map((b) => ({ ...b })),
      });
    };

    const handleEvent = (event: AcpTurnEvent): void => {
      if (activeTurn.cancelled) return;
      job.onTurnEvent?.(event);
      persistContextFromEvent({
        storage: this.options.storage,
        workspaceId,
        providerProfileId: profile.id,
        event,
      });
      mutableMessage = applyTurnUsage(mutableMessage, event);

      if (event.type === 'message.delta' && event.delta) {
        const safeDelta = this.redactText(event.delta);
        const nextContentMd = appendDeltaToContentMd(
          mutableMessage.contentMd,
          mutableMessage.blocks,
          safeDelta,
        );
        mutableMessage = {
          ...mutableMessage,
          contentMd: nextContentMd,
          blocks: appendTextBlock(mutableMessage.blocks, safeDelta),
          updatedAt: new Date().toISOString(),
        };
        this.options.wsHub.broadcast(workspaceId, 'turn.delta', {
          conversationId: conversation.id,
          messageId: mutableMessage.id,
          turnId: activeTurn.turnId,
          delta: safeDelta,
        });
        scheduleDeltaCheckpoint();
        return;
      }

      const blockSnapshot = this.applyBlockEvent(mutableMessage.blocks, event);
      if (blockSnapshot) {
        if (event.type === 'plan.updated' && event.steps) {
          enqueueChecklistUpdate(event.steps);
        }
        mutableMessage = {
          ...mutableMessage,
          updatedAt: new Date().toISOString(),
        };
        this.options.wsHub.broadcast(workspaceId, 'turn.block', {
          conversationId: conversation.id,
          messageId: mutableMessage.id,
          turnId: activeTurn.turnId,
          block: blockSnapshot,
        });
        enqueueCheckpoint({
          ...mutableMessage,
          blocks: mutableMessage.blocks.map((b) => ({ ...b })),
        });
        if (event.type === 'tool.completed' && this.options.pluginManager) {
          const toolName = blockSnapshot.kind === 'tool_call' ? blockSnapshot.name : event.callId;
          void this.options.pluginManager
            .runHooks(
              workspaceId,
              'after_tool',
              {
                workspaceId,
                conversationId: conversation.id,
                botId: bot.id,
                botSlug: bot.slug,
                turnId: activeTurn.turnId,
                callId: event.callId,
                toolName,
                status: event.status,
                durationMs: event.durationMs,
              },
              { target: toolName },
            )
            .catch(() => undefined);
        }
        return;
      }

      if (event.type === 'config.updated') {
        void this.persistProfileCatalogUpdate(profile, undefined, event.modelCatalog);
        return;
      }

      if (event.type === 'turn.completed') {
        driverTerminal = { kind: 'completed' };
      } else if (event.type === 'turn.interrupted') {
        driverTerminal = { kind: 'interrupted', reason: event.reason };
      } else if (event.type === 'turn.failed') {
        driverTerminal = { kind: 'failed', error: this.redactText(event.error) };
      }
    };

    let slotReleased = false;
    const releaseSessionSlot = (): void => {
      if (slotReleased) return;
      slotReleased = true;
      this.sessionPool.markIdle(sessionKey);
      this.activeTurns.delete(activeTurn.turnId);
      this.activeTurnByMessage.delete(activeTurn.messageId);
      if (this.activeTurnBySession.get(sessionKey)?.turnId === activeTurn.turnId) {
        this.activeTurnBySession.delete(sessionKey);
      }
      activeTurn.resolveSettled();
    };

    let completedForMentions: Message | null = null;

    try {
      let effectiveHandoffReason: HandoffReason | undefined = handoffReason;
      let rotationHandoffMaxMessages: number | undefined;
      let rotationArchivePath: string | undefined;

      // Automatic Session Rotation check before acquiring the persistent session
      const preWakePointer = await this.options.storage.repos.sessions.getByKey(
        workspaceId,
        bot.id,
        contextType,
        conversation.id,
      );
      const rotationPolicy = resolveSessionRotationPolicy(ws, bot);
      const autoRotateReason = shouldRotateSession({
        pointer: preWakePointer,
        conversationKind: conversation.kind,
        policy: rotationPolicy,
      });

      if (autoRotateReason) {
        const rotationOutcome = await this.performSessionRotation({
          workspace: ws,
          workspaceId,
          conversation,
          bot,
          profile,
          driver,
          reason: autoRotateReason,
          existingPointer: preWakePointer,
          policy: rotationPolicy,
          excludeMessageIds: [
            mutableMessage.id,
            ...(triggeringUserMessageId ? [triggeringUserMessageId] : []),
          ],
          allowBusySelf: true,
        });
        mutableMessage.blocks.push(rotationOutcome.rotationBlock);
        this.options.wsHub.broadcast(workspaceId, 'turn.block', {
          conversationId: conversation.id,
          messageId: mutableMessage.id,
          turnId: activeTurn.turnId,
          block: { ...rotationOutcome.rotationBlock },
        });
        effectiveHandoffReason = 'session_rotation';
        rotationHandoffMaxMessages = rotationPolicy.handoffTailMessages;
        rotationArchivePath = rotationOutcome.summary.archivePath;
      }

      const { handle, handoffFromProfileId, handoffPromptPrefix } =
        await this.acquireSessionForTurn({
          sessionKey,
          workspace: ws,
          workspaceId,
          conversation,
          bot,
          profile,
          driver,
          model: job.model,
          reasoningLevel: job.reasoningLevel,
          contextType,
          contextId: conversation.id,
          messageId: mutableMessage.id,
          traceId: activeTurn.traceId,
          hopCount: activeTurn.hopCount,
          excludeMessageIds: [
            mutableMessage.id,
            ...(triggeringUserMessageId ? [triggeringUserMessageId] : []),
          ],
          handoffReason: effectiveHandoffReason,
          rotationHandoffMaxMessages,
          rotationArchivePath,
          forceFreshSession: job.forceFreshSession,
          readOnlyWorktreePaths: job.readOnlyWorktreePaths,
          extraConversationReadPaths: job.extraConversationReadPaths,
          routineTriggerPayload: job.routineContext?.routineTriggerPayload,
          onEvent: handleEvent,
          onPermissionRequest: async (request) => {
            const payload: Record<string, unknown> = { ...request.payload };
            const cwd = ws?.rootPath ? path.join(ws.rootPath, 'bots', bot.slug) : process.cwd();
            const providerEnvForPolicy = await this.resolveProviderEnv(workspaceId, profile);
            const providerReadWritePaths = resolveEffectiveProviderDirs(
              driver,
              profile,
              providerEnvForPolicy,
            );
            const policy = await this.buildIsolationPolicy(ws, workspaceId, bot, {
              readOnlyWorktreePaths: job.readOnlyWorktreePaths,
              extraConversationReadPaths: job.extraConversationReadPaths,
              providerReadWritePaths,
              conversation,
            });
            const checkMode = payload.readOnly === true ? 'read' : 'write';
            if (
              (request.category === 'file_write' || payload.readOnly === true) &&
              typeof payload.outsideWorkspace !== 'boolean'
            ) {
              const { path: targetPath } = extractApprovalFields(
                request.category,
                payload,
                request.title,
              );
              if (policy && targetPath) {
                try {
                  const access = checkPathAccess(targetPath, checkMode, policy, cwd);
                  payload.outsideWorkspace = !access.allowed;
                } catch {
                  payload.outsideWorkspace = true;
                }
              }
            }
            const hookGate = await this.evaluateBeforeToolHook({
              workspaceId,
              conversationId: conversation.id,
              bot,
              category: request.category,
              title: request.title,
              payload,
            });
            if (hookGate.action === 'deny') {
              return { decision: 'deny' };
            }
            const decision = await this.options.approvalGate.requestPermission({
              workspaceId,
              bot,
              conversationId: conversation.id,
              messageId: mutableMessage.id,
              routineRunId: job.routineContext?.routineRunId ?? null,
              turnId: activeTurn.turnId,
              category: request.category,
              title: request.title,
              payload,
              isolationPolicy: policy,
              cwd,
              forceAsk: hookGate.action === 'escalate',
              unattendedApprovalMode: job.routineContext?.unattendedApprovalMode,
              approvalTimeoutMs: job.routineContext?.approvalTimeoutMs,
              scopedAllowlist: job.routineContext?.scopedAllowlist,
              onWaitStateChange: job.routineContext?.onApprovalWaitChange,
            });
            return { decision };
          },
        });

      activeTurn.sessionHandle = handle;

      if (!mutableMessage.model && handle.activeModel) {
        mutableMessage = { ...mutableMessage, model: handle.activeModel };
      }
      if (!mutableMessage.reasoningLevel && handle.activeReasoningLevel) {
        mutableMessage = { ...mutableMessage, reasoningLevel: handle.activeReasoningLevel };
      }

      if (handoffFromProfileId !== undefined) {
        const handoffBlock: MessageBlock = {
          kind: 'handoff',
          fromProviderProfileId: handoffFromProfileId,
          toProviderProfileId: profile.id,
          toProviderProfileName: profile.name,
        };
        mutableMessage.blocks.push(handoffBlock);
        this.options.wsHub.broadcast(workspaceId, 'turn.block', {
          conversationId: conversation.id,
          messageId: mutableMessage.id,
          turnId: activeTurn.turnId,
          block: { ...handoffBlock },
        });
        this.options.wsHub.broadcast(workspaceId, 'session.handoff', {
          conversationId: conversation.id,
          botId: bot.id,
          fromProviderProfileId: handoffFromProfileId,
          toProviderProfileId: profile.id,
          toProviderProfileName: profile.name,
        });
      }

      if (activeTurn.cancelled) {
        await flushAndStopCheckpoints();
        await this.finalizeInterrupted(activeTurn, mutableMessage);
        return;
      }

      let effectivePrompt = handoffPromptPrefix
        ? `${handoffPromptPrefix}\n\n${promptText}`
        : promptText;

      if (this.options.pluginManager) {
        const beforeTurn = await this.options.pluginManager.runHooks(
          workspaceId,
          'before_turn',
          {
            workspaceId,
            conversationId: conversation.id,
            botId: bot.id,
            botSlug: bot.slug,
            turnId: activeTurn.turnId,
            prompt: effectivePrompt,
            attachments: attachmentHookMetadata(
              (
                await this.options.storage.repos.attachments.listUnseenForBot(
                  bot.id,
                  await collectConversationIdsForDelivery(this.options.storage, conversation),
                )
              ).map((item) => item),
            ),
          },
          { target: bot.slug },
        );
        if (beforeTurn.decision.action === 'deny') {
          await flushAndStopCheckpoints();
          await this.finalizeFailed(
            activeTurn,
            mutableMessage,
            beforeTurn.decision.reason ?? 'Turn blocked by before_turn hook',
            sessionKey,
          );
          return;
        }
        if (beforeTurn.decision.action === 'modify' && beforeTurn.decision.patch) {
          const patch = beforeTurn.decision.patch;
          if (typeof patch.prompt === 'string') {
            effectivePrompt = patch.prompt;
          }
          const note =
            typeof patch.note === 'string'
              ? patch.note
              : typeof patch.injectedNote === 'string'
                ? patch.injectedNote
                : undefined;
          if (note) {
            effectivePrompt = `[Context Note]: ${note}\n\n${effectivePrompt}`;
          }
        }
      }

      const delivery = ws?.rootPath
        ? await buildAttachmentDeliveryPlan({
            storage: this.options.storage,
            imageProcessor: this.imageProcessor,
            workspaceRoot: ws.rootPath,
            botId: bot.id,
            conversation,
            profile,
            extraAttachments: job.extraAttachments,
            extraReadPaths: job.extraConversationReadPaths,
          })
        : { attachments: [], promptBlocks: [] as PromptContentBlock[], conversationReadPaths: [] };
      const promptContent: string | PromptContentBlock[] =
        delivery.promptBlocks.length > 0
          ? [{ type: 'text', text: effectivePrompt }, ...delivery.promptBlocks]
          : effectivePrompt;
      await handle.prompt(promptContent, activeTurn.turnId);
      await flushAndStopCheckpoints();

      const terminal = driverTerminal as DriverTerminalState;
      if (activeTurn.cancelled || terminal?.kind === 'interrupted') {
        await this.finalizeInterrupted(
          activeTurn,
          mutableMessage,
          terminal?.kind === 'interrupted' ? terminal.reason : undefined,
        );
        return;
      }

      if (terminal?.kind === 'failed') {
        await this.finalizeFailed(activeTurn, mutableMessage, terminal.error, sessionKey);
        return;
      }

      await this.finalizeConversationChecklistForTurn(
        workspaceId,
        conversation.id,
        activeTurn.turnId,
        'pending',
      );

      const completed: Message = {
        ...mutableMessage,
        blocks: finalizeInFlightBlocks(mutableMessage.blocks, 'cancelled'),
        status: 'completed',
        updatedAt: new Date().toISOString(),
      };
      await this.options.storage.repos.messages.upsert(completed);
      if (delivery.attachments.length > 0) {
        await this.options.storage.repos.attachments.markDelivered({
          workspaceId,
          botId: bot.id,
          conversationId: conversation.id,
          attachmentIds: delivery.attachments.map((attachment) => attachment.id),
          deliveredAt: new Date().toISOString(),
        });
      }
      try {
        const currentPointer = await this.options.storage.repos.sessions.getByKey(
          workspaceId,
          bot.id,
          contextType,
          conversation.id,
        );
        if (currentPointer) {
          await this.options.storage.repos.sessions.upsert({
            ...currentPointer,
            turnCount: (currentPointer.turnCount ?? 0) + 1,
            lastActiveAt: completed.updatedAt,
          });
        }
      } catch {
        // Best-effort turnCount increment
      }
      completedForMentions = completed;
      releaseSessionSlot();
      this.options.wsHub.broadcast(workspaceId, 'turn.completed', {
        conversationId: conversation.id,
        messageId: completed.id,
        turnId: activeTurn.turnId,
        message: completed,
      });
      this.broadcastBotIdleIfUnbusy(workspaceId, bot.id, conversation.id);
      if (this.options.pluginManager) {
        void this.options.pluginManager
          .runHooks(
            workspaceId,
            'after_turn',
            {
              workspaceId,
              conversationId: conversation.id,
              botId: bot.id,
              botSlug: bot.slug,
              turnId: activeTurn.turnId,
              messageId: completed.id,
              status: completed.status,
              contentLength: completed.contentMd.length,
            },
            { target: bot.slug },
          )
          .catch(() => undefined);
        void this.options.pluginManager
          .runHooks(
            workspaceId,
            'on_message',
            {
              workspaceId,
              conversationId: conversation.id,
              messageId: completed.id,
              actor: completed.actor,
              contentMd: completed.contentMd,
            },
            { target: conversation.title },
          )
          .catch(() => undefined);
      }
    } catch (err) {
      await flushAndStopCheckpoints();

      if (activeTurn.cancelled) {
        await this.finalizeInterrupted(activeTurn, mutableMessage, 'cancelled');
        return;
      }

      const errorMessage = err instanceof Error ? err.message : String(err);
      const isUnexpectedProcessCrash =
        errorMessage.includes('ACP process exited unexpectedly') ||
        errorMessage.includes('broken pipe') ||
        errorMessage.includes('EPIPE');
      if (isUnexpectedProcessCrash) {
        this.revokeHarnessToken(sessionKey);
        this.sessionSpawnEpoch.delete(sessionKey);
        await this.sessionPool.evict(sessionKey);
        await this.finalizeInterrupted(activeTurn, mutableMessage, this.redactText(errorMessage));
        return;
      }

      await this.finalizeFailed(activeTurn, mutableMessage, errorMessage, sessionKey);
    } finally {
      await flushAndStopCheckpoints();
      releaseSessionSlot();

      const queue = this.queuedTurnsBySession.get(sessionKey);
      const nextJob = queue?.shift();
      if (queue && queue.length === 0) {
        this.queuedTurnsBySession.delete(sessionKey);
      }
      if (nextJob && !nextJob.activeTurn.cancelled) {
        this.activeTurnBySession.set(sessionKey, nextJob.activeTurn);
        void this.executeTurn(nextJob);
      } else if (this.botSdlcOrchestrator) {
        void this.botSdlcOrchestrator
          .deliverPendingWakes(workspaceId, bot.id, conversation.id)
          .catch(() => undefined);
      }

      if (completedForMentions && !job.suppressAutoMentions) {
        void this.handlePostTurnMentions(ws, conversation, bot, completedForMentions);
      }
    }
  }

  private async finalizeInterrupted(
    activeTurn: ActiveTurn,
    mutableMessage: Message,
    reason?: string,
  ): Promise<void> {
    await this.finalizeConversationChecklistForTurn(
      activeTurn.workspaceId,
      activeTurn.conversationId,
      activeTurn.turnId,
      'pending',
    );
    const interrupted: Message = {
      ...mutableMessage,
      blocks: finalizeInFlightBlocks(mutableMessage.blocks, 'cancelled'),
      status: 'interrupted',
      updatedAt: new Date().toISOString(),
    };
    await this.options.storage.repos.messages.upsert(interrupted);

    this.options.wsHub.broadcast(activeTurn.workspaceId, 'turn.interrupted', {
      conversationId: activeTurn.conversationId,
      messageId: interrupted.id,
      turnId: activeTurn.turnId,
      ...(reason ? { reason } : {}),
      message: interrupted,
    });
    this.broadcastBotIdleIfUnbusy(
      activeTurn.workspaceId,
      activeTurn.botId,
      activeTurn.conversationId,
    );
  }

  private async finalizeFailed(
    activeTurn: ActiveTurn,
    mutableMessage: Message,
    errorMessage: string,
    sessionKey: string,
  ): Promise<void> {
    this.revokeHarnessToken(sessionKey);
    this.sessionSpawnEpoch.delete(sessionKey);
    await this.sessionPool.evict(sessionKey);

    await this.finalizeConversationChecklistForTurn(
      activeTurn.workspaceId,
      activeTurn.conversationId,
      activeTurn.turnId,
      'failed',
    );

    const safeErrorMessage = this.redactText(errorMessage);
    const finalizedBlocks: MessageBlock[] = [
      ...finalizeInFlightBlocks(mutableMessage.blocks, 'failed'),
      { kind: 'error', message: safeErrorMessage },
    ];

    const failed: Message = {
      ...mutableMessage,
      status: 'failed',
      blocks: finalizedBlocks,
      updatedAt: new Date().toISOString(),
    };
    await this.options.storage.repos.messages.upsert(failed);

    this.options.wsHub.broadcast(activeTurn.workspaceId, 'turn.failed', {
      conversationId: activeTurn.conversationId,
      messageId: failed.id,
      turnId: activeTurn.turnId,
      error: safeErrorMessage,
      message: failed,
    });
    this.options.wsHub.broadcast(activeTurn.workspaceId, 'bot.status_changed', {
      botId: activeTurn.botId,
      conversationId: activeTurn.conversationId,
      status: 'error',
    });
  }

  private async persistProfileCatalogUpdate(
    profile: ProviderProfile,
    capabilities?: AcpSessionHandle['capabilities'],
    modelCatalog?: ProviderModelCatalog,
  ): Promise<void> {
    try {
      const latest =
        (await this.options.storage.repos.providerProfiles.getById(profile.id)) ?? profile;
      const mergedCapabilities = capabilities
        ? { ...latest.capabilities, ...capabilities }
        : latest.capabilities;
      const existingCatalog = ProviderModelCatalogSchema.parse(latest.modelCatalog ?? {});
      const nextCatalog = modelCatalog
        ? ProviderModelCatalogSchema.parse({
            ...existingCatalog,
            ...modelCatalog,
            models: modelCatalog.models.length > 0 ? modelCatalog.models : existingCatalog.models,
            reasoningLevels:
              modelCatalog.reasoningLevels.length > 0
                ? modelCatalog.reasoningLevels
                : existingCatalog.reasoningLevels,
          })
        : existingCatalog;

      if (nextCatalog.models.length > 0) {
        mergedCapabilities.supportsModelSelection = true;
      }
      if (nextCatalog.reasoningLevels.length > 0) {
        mergedCapabilities.supportsReasoningSelection = true;
      }

      const capChanged = JSON.stringify(mergedCapabilities) !== JSON.stringify(latest.capabilities);
      const catalogChanged = JSON.stringify(nextCatalog) !== JSON.stringify(existingCatalog);
      if (!capChanged && !catalogChanged) return;

      const saved = await this.options.storage.repos.providerProfiles.upsert({
        ...latest,
        capabilities: mergedCapabilities,
        modelCatalog: nextCatalog,
        updatedAt: new Date().toISOString(),
      });
      this.options.wsHub.broadcast(saved.workspaceId, 'provider.updated', {
        profile: saved,
      });
    } catch {
      // Best-effort metadata persistence
    }
  }

  private async acquireSessionForTurn(params: {
    sessionKey: string;
    workspace: Workspace | null;
    workspaceId: string;
    conversation: Conversation;
    bot: Bot;
    profile: ProviderProfile;
    driver: ProviderDriver;
    model?: string;
    reasoningLevel?: string;
    contextType: SessionContextType;
    contextId: string;
    messageId: string;
    traceId: string | null;
    hopCount: number;
    excludeMessageIds: string[];
    handoffReason?: HandoffReason;
    rotationHandoffMaxMessages?: number;
    rotationArchivePath?: string;
    forceFreshSession?: boolean;
    readOnlyWorktreePaths?: string[];
    extraConversationReadPaths?: string[];
    routineTriggerPayload?: unknown;
    onEvent: (event: AcpTurnEvent) => void;
    onPermissionRequest: (request: PermissionRequest) => Promise<PermissionResolution>;
  }): Promise<{
    handle: AcpSessionHandle;
    handoffFromProfileId?: string | null;
    handoffPromptPrefix?: string;
  }> {
    const requiredEpoch = this.getRequiredEpoch(params.bot.id);
    const warmEntry = this.sessionPool.get(params.sessionKey);
    const warmEpochStale =
      Boolean(warmEntry) && this.sessionSpawnEpoch.get(params.sessionKey) !== requiredEpoch;
    const automaticRepoRoPaths = await this.collectBotReadOnlyRepoPaths(
      params.workspaceId,
      params.bot.id,
    );
    const requestedRoPaths = Array.from(
      new Set([...(params.readOnlyWorktreePaths ?? []), ...automaticRepoRoPaths].filter(Boolean)),
    ).sort();
    const userLayerRoPaths = this.options.pluginManager
      ? await this.options.pluginManager.getReadOnlyUserLayerPaths(params.workspaceId)
      : [];
    const providerEnv = await this.resolveProviderEnv(params.workspaceId, params.profile);
    const providerReadWritePaths = resolveEffectiveProviderDirs(
      params.driver,
      params.profile,
      providerEnv,
    );
    const requestedRoFingerprint = JSON.stringify({
      worktrees: requestedRoPaths,
      userLayer: Array.from(new Set(userLayerRoPaths.filter(Boolean))).sort(),
      conversation: Array.from(
        new Set((params.extraConversationReadPaths ?? []).filter(Boolean)),
      ).sort(),
      providerDirs: Array.from(new Set(providerReadWritePaths.filter(Boolean))).sort(),
    });
    const prevRoFingerprint = this.sessionReadOnlyFingerprint.get(params.sessionKey) ?? '';
    const readOnlyPathsChanged = Boolean(warmEntry) && requestedRoFingerprint !== prevRoFingerprint;
    if (warmEntry && (params.forceFreshSession || warmEpochStale || readOnlyPathsChanged)) {
      this.revokeHarnessToken(params.sessionKey);
      this.sessionSpawnEpoch.delete(params.sessionKey);
      this.sessionReadOnlyFingerprint.delete(params.sessionKey);
      await this.sessionPool.evict(params.sessionKey);
    }

    const existingPointer = await this.options.storage.repos.sessions.getByKey(
      params.workspaceId,
      params.bot.id,
      params.contextType,
      params.contextId,
    );
    const shouldForceFresh = Boolean(
      params.forceFreshSession || warmEpochStale || readOnlyPathsChanged,
    );
    const acquirePointer =
      shouldForceFresh && existingPointer
        ? { ...existingPointer, acpSessionId: null }
        : existingPointer;

    const allBots = await this.options.storage.repos.bots.list(params.workspaceId);
    const cwd = params.workspace?.rootPath
      ? path.join(params.workspace.rootPath, 'bots', params.bot.slug)
      : process.cwd();
    const isolationPolicy = await this.buildIsolationPolicy(
      params.workspace,
      params.workspaceId,
      params.bot,
      {
        readOnlyWorktreePaths: requestedRoPaths,
        extraConversationReadPaths: params.extraConversationReadPaths,
        providerReadWritePaths,
        conversation: params.conversation,
      },
    );
    const isolator =
      this.explicitIsolator ??
      createExecutionIsolator(
        Boolean(params.workspace?.isolationGlobalEnabled && params.bot.isolationEnabled),
      );
    const [
      promptCtx,
      effectiveMcpServers,
      channelMemberBots,
      registeredProjects,
      allProviderProfiles,
    ] = await Promise.all([
      this.buildPromptContext(params.workspace, params.workspaceId, params.bot),
      this.buildEffectiveMcpServers(params.workspaceId, params.bot, params.profile),
      params.conversation.kind === 'channel'
        ? this.resolveChannelMemberBots(params.workspaceId, params.conversation)
        : params.conversation.kind === 'thread'
          ? this.resolveThreadMemberBots(params.workspaceId, params.conversation)
          : Promise.resolve(undefined),
      this.options.storage.repos.projects.list(params.workspaceId),
      this.options.storage.repos.providerProfiles.list(params.workspaceId),
    ]);
    const providerProfiles = allProviderProfiles.map((p) => ({
      id: p.id,
      name: p.name,
      driverId: p.driverId,
      defaultModel: p.defaultModel,
      childDefaultModel: p.childDefaultModel,
      defaultReasoningLevel: p.defaultReasoningLevel ?? null,
      childDefaultReasoningLevel: p.childDefaultReasoningLevel ?? null,
      models: (p.modelCatalog?.models ?? []).map((m) => m.id),
      reasoningLevels: (p.modelCatalog?.reasoningLevels ?? []).map((r) => r.id),
    }));
    const systemPromptParts = composeSystemPromptParts({
      workspace: params.workspace,
      bot: params.bot,
      conversation: params.conversation,
      peerBots: allBots,
      channelMemberBots,
      enabledSkills: promptCtx.enabledSkills,
      registeredProjects,
      providerProfiles,
      memoryFiles: promptCtx.memoryFiles,
      memoryIndexContent: promptCtx.memoryIndexContent,
      memoryBudgetPressure: promptCtx.memoryBudgetPressure,
      userRules: promptCtx.userRules,
      workspaceRules: promptCtx.workspaceRules,
      botRules: promptCtx.botRules,
      routineTriggerPayload: params.routineTriggerPayload,
    });

    const buildSpawnParams = (sinks: {
      onEvent: (event: AcpTurnEvent) => void;
      onPermissionRequest: (request: PermissionRequest) => Promise<PermissionResolution>;
    }): SpawnSessionParams => {
      this.revokeHarnessToken(params.sessionKey);
      const token = this.options.harnessMcp?.issueToken({
        workspaceId: params.workspaceId,
        botId: params.bot.id,
        botSlug: params.bot.slug,
        conversationId: params.conversation.id,
        messageId: params.messageId,
        traceId: params.traceId,
        hopCount: params.hopCount,
        ...(requestedRoPaths.length > 0 ? { readOnlyWorktreePaths: requestedRoPaths } : {}),
      });
      if (token) {
        this.harnessTokensBySession.set(params.sessionKey, token);
      }
      this.sessionReadOnlyFingerprint.set(params.sessionKey, requestedRoFingerprint);

      return {
        profile: params.profile,
        botId: params.bot.id,
        cwd,
        mcpServers: [...this.buildHarnessMcpServers(token), ...effectiveMcpServers],
        ...(params.model ? { model: params.model } : {}),
        ...(params.reasoningLevel ? { reasoningLevel: params.reasoningLevel } : {}),
        ...(params.bot.autonomyPolicy.mode === 'full_auto'
          ? { permissionMode: 'auto' as const }
          : {}),
        systemPrompt: systemPromptParts.fullText
          ? {
              mode: params.bot.overrideBasePrompt ? 'override' : 'append',
              text: systemPromptParts.fullText,
              stableText: systemPromptParts.stableText,
            }
          : undefined,
        isolator,
        isolationPolicy,
        env: providerEnv,
        onEvent: sinks.onEvent,
        onPermissionRequest: sinks.onPermissionRequest,
      };
    };

    let acquireResult = await this.sessionPool.acquire({
      workspaceId: params.workspaceId,
      botId: params.bot.id,
      contextType: params.contextType,
      contextId: params.contextId,
      profile: params.profile,
      driver: params.driver,
      existingPointer: acquirePointer,
      onEvent: params.onEvent,
      onPermissionRequest: params.onPermissionRequest,
      buildSpawnParams,
    });

    // If reusing a warm session on the same provider profile but the requested model
    // or reasoning level changed, apply live via ACP configOptions/set_model; if live
    // switching is unsupported, cleanly re-spawn with deterministic handoff context.
    if (acquireResult.reused) {
      let needsRespawn = false;
      const requestedModel = params.model?.trim() || null;
      const requestedReasoning = params.reasoningLevel?.trim() || null;

      if (
        requestedModel &&
        acquireResult.handle.activeModel &&
        requestedModel !== acquireResult.handle.activeModel
      ) {
        const applied = acquireResult.handle.setModel
          ? await acquireResult.handle.setModel(requestedModel).catch(() => false)
          : false;
        if (!applied) {
          needsRespawn = true;
        }
      }

      if (
        !needsRespawn &&
        requestedReasoning &&
        acquireResult.handle.activeReasoningLevel &&
        requestedReasoning !== acquireResult.handle.activeReasoningLevel
      ) {
        const applied = acquireResult.handle.setReasoningLevel
          ? await acquireResult.handle.setReasoningLevel(requestedReasoning).catch(() => false)
          : false;
        if (!applied && (acquireResult.handle.modelCatalog?.reasoningLevels.length ?? 0) > 0) {
          needsRespawn = true;
        }
      }

      if (needsRespawn) {
        this.revokeHarnessToken(params.sessionKey);
        this.sessionSpawnEpoch.delete(params.sessionKey);
        await this.sessionPool.evict(params.sessionKey);
        acquireResult = await this.sessionPool.acquire({
          workspaceId: params.workspaceId,
          botId: params.bot.id,
          contextType: params.contextType,
          contextId: params.contextId,
          profile: params.profile,
          driver: params.driver,
          existingPointer: existingPointer ? { ...existingPointer, acpSessionId: null } : null,
          onEvent: params.onEvent,
          onPermissionRequest: params.onPermissionRequest,
          buildSpawnParams,
        });
      }
    }

    this.sessionPool.markBusy(params.sessionKey);
    if (!acquireResult.reused) {
      this.sessionSpawnEpoch.set(params.sessionKey, requiredEpoch);
      void this.persistProfileCatalogUpdate(
        params.profile,
        acquireResult.handle.capabilities,
        acquireResult.handle.modelCatalog,
      );
    }

    // Update live harness turn context for warm reused sessions too
    const existingToken = this.harnessTokensBySession.get(params.sessionKey);
    if (existingToken) {
      this.options.harnessMcp?.updateTurnContext(existingToken, {
        conversationId: params.conversation.id,
        messageId: params.messageId,
        traceId: params.traceId,
        hopCount: params.hopCount,
      });
    }

    const now = new Date().toISOString();
    const pointer: SessionPointer = {
      id: existingPointer?.id ?? `sess_${crypto.randomUUID()}`,
      workspaceId: params.workspaceId,
      botId: params.bot.id,
      contextType: params.contextType,
      contextId: params.contextId,
      providerProfileId: params.profile.id,
      acpSessionId: acquireResult.handle.acpSessionId,
      state: 'warm',
      turnCount: existingPointer?.turnCount ?? 0,
      rotatedAt: existingPointer?.rotatedAt ?? null,
      lastRotatedMessageId: existingPointer?.lastRotatedMessageId ?? null,
      lastActiveAt: now,
      createdAt: existingPointer?.createdAt ?? now,
    };
    await this.options.storage.repos.sessions.upsert(pointer);

    let handoffPromptPrefix: string | undefined;
    if (acquireResult.needsHandoffContext) {
      const fromProfileName =
        acquireResult.handoffFromProfileName ??
        (acquireResult.handoffFromProfileId
          ? ((
              await this.options.storage.repos.providerProfiles.getById(
                acquireResult.handoffFromProfileId,
              )
            )?.name ?? null)
          : null);

      const isPostRotation =
        params.handoffReason === 'session_rotation' ||
        Boolean(
          existingPointer?.rotatedAt &&
          !existingPointer.acpSessionId &&
          (existingPointer.turnCount ?? 0) === 0,
        );
      const rotationPolicy = isPostRotation
        ? resolveSessionRotationPolicy(params.workspace, params.bot)
        : null;

      handoffPromptPrefix = await this.buildHandoffPrefix({
        workspace: params.workspace,
        conversation: params.conversation,
        bot: params.bot,
        fromProviderProfileName: fromProfileName,
        toProviderProfileName: params.profile.name,
        reason:
          params.handoffReason ??
          (isPostRotation
            ? 'session_rotation'
            : acquireResult.handoffFromProfileId
              ? 'provider_switch'
              : 'rehydrate'),
        excludeMessageIds: params.excludeMessageIds,
        allBots,
        maxMessages: isPostRotation
          ? (params.rotationHandoffMaxMessages ?? rotationPolicy?.handoffTailMessages ?? 6)
          : undefined,
        maxChars: isPostRotation ? DEFAULT_ROTATION_HANDOFF_MAX_CHARS : undefined,
        archiveFilePathOverride: params.rotationArchivePath,
      });
    }

    return {
      handle: acquireResult.handle,
      handoffFromProfileId: acquireResult.handoffFromProfileId,
      handoffPromptPrefix,
    };
  }

  private async buildHandoffPrefix(params: {
    workspace: Workspace | null;
    conversation: Conversation;
    bot: Bot;
    fromProviderProfileName: string | null;
    toProviderProfileName: string;
    reason: HandoffReason;
    excludeMessageIds: string[];
    allBots: Bot[];
    maxMessages?: number;
    maxChars?: number;
    archiveFilePathOverride?: string;
  }): Promise<string | undefined> {
    const freshConversation =
      (await this.options.storage.repos.conversations.getById(params.conversation.id)) ??
      params.conversation;
    const checklist = freshConversation.checklist ?? null;

    const history = await this.options.storage.repos.messages.listByConversation(
      params.conversation.id,
      { limit: 200 },
    );

    const botSlugById: Record<string, string> = {};
    for (const b of params.allBots) {
      botSlugById[b.id] = b.slug;
    }

    const excludeSet = new Set(params.excludeMessageIds);
    const eligible = history.filter(
      (m) =>
        !excludeSet.has(m.id) &&
        (m.contentMd.trim().length > 0 || m.blocks.length > 0 || (m.attachments?.length ?? 0) > 0),
    );
    if (eligible.length === 0 && (!checklist || isChecklistResolved(checklist))) {
      return undefined;
    }

    const effectiveMaxMessages = params.maxMessages ?? DEFAULT_HANDOFF_MAX_MESSAGES;
    const effectiveMaxChars = params.maxChars ?? DEFAULT_HANDOFF_MAX_CHARS;

    let archiveFilePath: string | undefined = params.archiveFilePathOverride;
    if (
      !archiveFilePath &&
      params.reason !== 'session_rotation' &&
      eligible.length > effectiveMaxMessages &&
      params.workspace?.rootPath
    ) {
      const relArchive = `bots/${params.bot.slug}/memory/handoff-${params.conversation.id}.md`;
      const absArchive = path.join(params.workspace.rootPath, relArchive);
      const policy = await this.buildIsolationPolicy(
        params.workspace,
        params.conversation.workspaceId,
        params.bot,
        { conversation: params.conversation },
      );
      const writeCheck = policy
        ? checkPathAccess(absArchive, 'write', policy, params.workspace.rootPath)
        : { allowed: true, resolvedPath: absArchive };
      if (writeCheck.allowed) {
        try {
          await fs.mkdir(path.dirname(writeCheck.resolvedPath), { recursive: true });
          await fs.writeFile(
            writeCheck.resolvedPath,
            formatArchivedTranscript(params.conversation.title, eligible, botSlugById),
            'utf8',
          );
          archiveFilePath = relArchive;
        } catch {
          // Best-effort transcript archive
        }
      }
    }

    const messagesForPack = effectiveMaxMessages === 0 ? [] : eligible;

    const pack = buildHandoffContextPack({
      botSlug: params.bot.slug,
      botName: params.bot.name,
      conversationKind: params.conversation.kind,
      conversationTitle: params.conversation.title,
      conversationTopic: params.conversation.topic,
      fromProviderProfileName: params.fromProviderProfileName,
      toProviderProfileName: params.toProviderProfileName,
      reason: params.reason,
      messages: messagesForPack,
      botSlugById,
      archiveFilePath,
      checklist,
      maxMessages: Math.max(1, effectiveMaxMessages),
      maxChars: effectiveMaxChars,
    });

    return pack?.promptPrefix;
  }

  private async buildIsolationPolicy(
    workspace: Workspace | null,
    workspaceId: string,
    bot: Bot,
    worktreeAccess?: {
      writableWorktreePaths?: string[];
      readOnlyWorktreePaths?: string[];
      extraConversationReadPaths?: string[];
      providerReadWritePaths?: string[];
      conversation?: Conversation;
    },
  ): Promise<IsolationPolicy | undefined> {
    if (!workspace?.rootPath) return undefined;
    const allBots = await this.options.storage.repos.bots.list(workspaceId, {
      includeArchived: true,
    });
    const otherBots = allBots.filter((b) => b.id !== bot.id);
    const botHomeDir = path.join(workspace.rootPath, 'bots', bot.slug);
    const writableWorktreePaths = worktreeAccess?.writableWorktreePaths ?? [];
    const writableSet = new Set(writableWorktreePaths);
    const automaticRepoRoPaths = await this.collectBotReadOnlyRepoPaths(workspaceId, bot.id);
    const readOnlyWorktreePaths = Array.from(
      new Set([...(worktreeAccess?.readOnlyWorktreePaths ?? []), ...automaticRepoRoPaths]),
    ).filter((p) => p && !writableSet.has(p));
    const readOnlyExtraPaths = this.options.pluginManager
      ? await this.options.pluginManager.getReadOnlyUserLayerPaths(workspaceId)
      : [];
    const conversationReadPaths = Array.from(
      new Set([
        ...(await listMemberConversationReadPaths(
          this.options.storage,
          workspace.rootPath,
          workspaceId,
          bot.id,
          worktreeAccess?.conversation,
        )),
        ...(worktreeAccess?.extraConversationReadPaths ?? []),
      ]),
    );
    return {
      workspaceRoot: workspace.rootPath,
      appInternalRoot: this.appInternalRoot,
      botHomeDir,
      botPrivateDir: path.join(botHomeDir, 'private'),
      otherBotHomes: otherBots.map((b) => path.join(workspace.rootPath, 'bots', b.slug)),
      otherBotPrivateDirs: otherBots.map((b) =>
        path.join(workspace.rootPath, 'bots', b.slug, 'private'),
      ),
      sharedDir: path.join(workspace.rootPath, 'shared'),
      extraReadWritePaths: [],
      ...(writableWorktreePaths.length > 0 ? { writableWorktreePaths } : {}),
      ...(readOnlyWorktreePaths.length > 0 ? { readOnlyWorktreePaths } : {}),
      ...(readOnlyExtraPaths.length > 0 ? { readOnlyExtraPaths } : {}),
      ...(worktreeAccess?.providerReadWritePaths && worktreeAccess.providerReadWritePaths.length > 0
        ? { providerReadWritePaths: worktreeAccess.providerReadWritePaths }
        : {}),
      ...(conversationReadPaths.length > 0 ? { conversationReadPaths } : {}),
    };
  }

  private redactText(text: string): string {
    return this.options.pluginManager ? this.options.pluginManager.redactText(text) : text;
  }

  private redactUnknown<T>(value: T): T {
    return this.options.pluginManager ? this.options.pluginManager.redactUnknown(value) : value;
  }

  public async buildBotMemoryContext(
    workspace: Workspace | null,
    bot: Bot,
  ): Promise<{
    memoryFiles: string[];
    memoryIndexContent: string | null;
    memoryBudgetPressure: string | null;
    indexChars: number;
    totalActiveFiles: number;
  }> {
    if (!workspace?.rootPath) {
      return {
        memoryFiles: [],
        memoryIndexContent: null,
        memoryBudgetPressure: null,
        indexChars: 0,
        totalActiveFiles: 0,
      };
    }
    const rawBotHome = path.join(workspace.rootPath, 'bots', bot.slug);
    const rawMemoryDir = path.join(rawBotHome, 'memory');
    let realMemoryDir: string;
    try {
      const [realWsRoot, realBotHome, resolvedMemDir] = await Promise.all([
        fs.realpath(workspace.rootPath),
        fs.realpath(rawBotHome),
        fs.realpath(rawMemoryDir),
      ]);
      const wsPrefix = realWsRoot.endsWith(path.sep) ? realWsRoot : `${realWsRoot}${path.sep}`;
      if (
        !realBotHome.startsWith(wsPrefix) ||
        resolvedMemDir !== path.join(realBotHome, 'memory')
      ) {
        return {
          memoryFiles: [],
          memoryIndexContent: null,
          memoryBudgetPressure: null,
          indexChars: 0,
          totalActiveFiles: 0,
        };
      }
      const stat = await fs.stat(resolvedMemDir);
      if (!stat.isDirectory()) {
        return {
          memoryFiles: [],
          memoryIndexContent: null,
          memoryBudgetPressure: null,
          indexChars: 0,
          totalActiveFiles: 0,
        };
      }
      realMemoryDir = resolvedMemDir;
    } catch {
      return {
        memoryFiles: [],
        memoryIndexContent: null,
        memoryBudgetPressure: null,
        indexChars: 0,
        totalActiveFiles: 0,
      };
    }

    const prefix = realMemoryDir.endsWith(path.sep) ? realMemoryDir : `${realMemoryDir}${path.sep}`;
    const allActiveFiles: string[] = [];

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 2 || allActiveFiles.length >= MAX_ACTIVE_MEMORY_SCAN_CEILING) return;
      let dirents;
      try {
        dirents = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const dirent of dirents) {
        if (allActiveFiles.length >= MAX_ACTIVE_MEMORY_SCAN_CEILING) break;
        if (dirent.name.startsWith('.')) continue;
        // Exclude Cold archive subdirectory at the root of memory/
        if (depth === 1 && dirent.isDirectory() && dirent.name === 'archive') {
          continue;
        }
        const candidate = path.join(dir, dirent.name);
        let realCandidate: string;
        try {
          realCandidate = await fs.realpath(candidate);
        } catch {
          continue;
        }
        if (!realCandidate.startsWith(prefix)) continue;

        let stat;
        try {
          stat = await fs.stat(realCandidate);
        } catch {
          continue;
        }
        if (stat.isDirectory()) {
          if (depth === 1 && dirent.name === 'archive') continue;
          await walk(realCandidate, depth + 1);
        } else if (stat.isFile()) {
          if (HANDOFF_ARCHIVE_FILE_RE.test(dirent.name)) continue;
          const rel = path.relative(realMemoryDir, realCandidate).split(path.sep).join('/');
          if (rel && !allActiveFiles.includes(rel)) {
            allActiveFiles.push(rel);
          }
        }
      }
    };

    await walk(realMemoryDir, 1);
    allActiveFiles.sort((a, b) => a.localeCompare(b));
    const totalActiveFiles = allActiveFiles.length;
    const files = allActiveFiles.slice(0, MAX_MEMORY_INDEX_FILES);

    let memoryIndexContent: string | null = null;
    let indexChars = 0;
    try {
      const indexReal = await fs.realpath(path.join(realMemoryDir, 'MEMORY.md'));
      if (indexReal.startsWith(prefix)) {
        const indexStat = await fs.stat(indexReal);
        if (indexStat.isFile()) {
          const fh = await fs.open(indexReal, 'r');
          try {
            const buf = Buffer.alloc(MAX_MEMORY_INDEX_READ_BYTES);
            const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
            const rawText = buf.subarray(0, bytesRead).toString('utf8').trim();
            indexChars = rawText.length;
            if (rawText.length > 0) {
              const truncated =
                rawText.length > MAX_MEMORY_INDEX_CHARS || indexStat.size > bytesRead;
              memoryIndexContent = truncated
                ? `${rawText.slice(0, MAX_MEMORY_INDEX_CHARS).trimEnd()}\n… (truncated; read memory/MEMORY.md for full contents)`
                : rawText;
            }
          } finally {
            await fh.close();
          }
        }
      }
    } catch {
      // Best-effort memory index load (MEMORY.md is optional)
    }

    const indexBudgetThreshold = Math.floor(MAX_MEMORY_INDEX_CHARS * 0.8);
    const pressureReasons: string[] = [];
    if (indexChars > indexBudgetThreshold) {
      pressureReasons.push(`MEMORY.md is ${indexChars}/${MAX_MEMORY_INDEX_CHARS} chars (>80% cap)`);
    }
    if (totalActiveFiles > MAX_MEMORY_INDEX_FILES) {
      pressureReasons.push(
        `${totalActiveFiles} active memory files exceed the ${MAX_MEMORY_INDEX_FILES}-file cap`,
      );
    }
    const memoryBudgetPressure =
      pressureReasons.length > 0
        ? `Memory budget pressure (${pressureReasons.join('; ')}): consolidate MEMORY.md in place, classify Warm notes into semantic/, procedural/, or episodic/, and move stale notes to memory/archive/.`
        : null;

    return {
      memoryFiles: files,
      memoryIndexContent,
      memoryBudgetPressure,
      indexChars,
      totalActiveFiles,
    };
  }

  private async buildPromptContext(
    workspace: Workspace | null,
    workspaceId: string,
    bot: Bot,
  ): Promise<{
    enabledSkills: SkillContextSummary[];
    userRules: string | null;
    workspaceRules: string | null;
    botRules: string | null;
    memoryFiles: string[];
    memoryIndexContent: string | null;
    memoryBudgetPressure: string | null;
  }> {
    const memoryPromise = this.buildBotMemoryContext(workspace, bot);
    if (!this.options.pluginManager) {
      const memory = await memoryPromise;
      return {
        enabledSkills: [],
        userRules: null,
        workspaceRules: null,
        botRules: null,
        memoryFiles: memory.memoryFiles,
        memoryIndexContent: memory.memoryIndexContent,
        memoryBudgetPressure: memory.memoryBudgetPressure,
      };
    }
    const [skills, userRules, wsRules, botRules, memory] = await Promise.all([
      this.options.pluginManager.listSkills(workspaceId, { botId: bot.id }),
      this.options.pluginManager.getRules(workspaceId, { scope: 'user' }),
      this.options.pluginManager.getRules(workspaceId),
      this.options.pluginManager.getRules(workspaceId, { botId: bot.id }),
      memoryPromise,
    ]);
    return {
      enabledSkills: skills
        .filter((s) => s.enabled)
        .map((s) => ({ name: s.name, description: s.description, path: s.path })),
      userRules: userRules?.exists ? userRules.content : null,
      workspaceRules: wsRules?.exists ? wsRules.content : null,
      botRules: botRules?.exists ? botRules.content : null,
      memoryFiles: memory.memoryFiles,
      memoryIndexContent: memory.memoryIndexContent,
      memoryBudgetPressure: memory.memoryBudgetPressure,
    };
  }

  private async buildEffectiveMcpServers(
    workspaceId: string,
    bot: Bot,
    profile: ProviderProfile,
    harnessToken?: string,
  ): Promise<McpServerConfig[]> {
    const harnessServers = harnessToken ? this.buildHarnessMcpServers(harnessToken) : [];
    if (!this.options.pluginManager) {
      return harnessServers;
    }
    const resolved = await this.options.pluginManager.resolveMcpServersForBot(
      workspaceId,
      bot,
      profile.capabilities.supportsMcpHttp,
    );
    return [...harnessServers, ...resolved];
  }

  private async resolveProviderEnv(
    workspaceId: string,
    profile: ProviderProfile,
  ): Promise<Record<string, string>> {
    if (!this.options.pluginManager) {
      return {};
    }
    return this.options.pluginManager.resolveProviderProfileEnv(workspaceId, profile);
  }

  private async evaluateBeforeToolHook(params: {
    workspaceId: string;
    conversationId: string;
    bot: Bot;
    category: PermissionRequest['category'];
    title: string;
    payload: Record<string, unknown>;
  }): Promise<{ action: 'allow' | 'deny' | 'escalate'; reason?: string }> {
    if (!this.options.pluginManager) {
      return { action: 'allow' };
    }
    const extracted = extractApprovalFields(params.category, params.payload, params.title);
    const target = extracted.toolName ?? extracted.command ?? extracted.targetText ?? params.title;
    const outcome = await this.options.pluginManager.runHooks(
      params.workspaceId,
      'before_tool',
      {
        workspaceId: params.workspaceId,
        conversationId: params.conversationId,
        botId: params.bot.id,
        botSlug: params.bot.slug,
        category: params.category,
        title: params.title,
        payload: params.payload,
      },
      { target },
    );

    if (outcome.decision.action === 'deny') {
      await this.options.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: params.workspaceId,
        actor: { kind: 'bot', id: params.bot.id, displayName: params.bot.name },
        action: 'hook.before_tool.denied',
        targetType: 'tool',
        targetId: target || params.title,
        detail: { reason: outcome.decision.reason ?? null },
        createdAt: new Date().toISOString(),
      });
      return { action: 'deny', reason: outcome.decision.reason };
    }
    if (outcome.decision.action === 'escalate') {
      return { action: 'escalate', reason: outcome.decision.reason };
    }
    return { action: 'allow' };
  }

  private applyBlockEvent(blocks: MessageBlock[], event: AcpTurnEvent): MessageBlock | null {
    if (event.type === 'thought.delta' && event.delta) {
      const safeDelta = this.redactText(event.delta);
      const last = blocks[blocks.length - 1];
      if (last && last.kind === 'thought') {
        last.text += safeDelta;
        return { ...last };
      }
      const block: MessageBlock = { kind: 'thought', text: safeDelta };
      blocks.push(block);
      return { ...block };
    }

    if (event.type === 'plan.updated' && event.steps) {
      const existingIdx = blocks.findIndex((b) => b.kind === 'plan');
      const block: MessageBlock = {
        kind: 'plan',
        steps: event.steps.map((s) => ({ ...s, title: this.redactText(s.title) })),
      };
      if (existingIdx >= 0) {
        blocks[existingIdx] = block;
      } else {
        blocks.push(block);
      }
      return { kind: 'plan', steps: block.steps.map((s) => ({ ...s })) };
    }

    if (event.type === 'tool.started' && event.callId && event.name) {
      const block: MessageBlock = {
        kind: 'tool_call',
        callId: event.callId,
        name: event.name,
        input: this.redactUnknown(event.input),
        status: 'running',
      };
      blocks.push(block);
      return { ...block };
    }

    if (event.type === 'tool.output' && event.callId && event.output !== undefined) {
      const existing = blocks.find(
        (b): b is Extract<MessageBlock, { kind: 'tool_call' }> =>
          b.kind === 'tool_call' && b.callId === event.callId,
      );
      if (existing) {
        existing.output = (existing.output ?? '') + this.redactText(event.output);
        return { ...existing };
      }
      return null;
    }

    if (event.type === 'tool.completed' && event.callId && event.status) {
      const existing = blocks.find(
        (b): b is Extract<MessageBlock, { kind: 'tool_call' }> =>
          b.kind === 'tool_call' && b.callId === event.callId,
      );
      if (existing) {
        existing.status = event.status;
        if (event.output !== undefined) existing.output = this.redactText(event.output);
        if (event.durationMs !== undefined) existing.durationMs = event.durationMs;
        return { ...existing };
      }
      return null;
    }

    if (event.type === 'diff.proposed' && event.path && event.unifiedDiff) {
      const block: MessageBlock = {
        kind: 'diff',
        path: event.path,
        unifiedDiff: this.redactText(event.unifiedDiff),
      };
      blocks.push(block);
      return { ...block };
    }

    if (
      event.type === 'compaction.started' ||
      event.type === 'compaction.completed' ||
      event.type === 'compaction.failed' ||
      event.type === 'compaction.cancelled'
    ) {
      const previous = [...blocks]
        .reverse()
        .find(
          (block): block is Extract<MessageBlock, { kind: 'compaction' }> =>
            block.kind === 'compaction',
        );
      return upsertCompactionBlock(blocks, {
        kind: 'compaction',
        status:
          event.type === 'compaction.started'
            ? 'running'
            : event.type === 'compaction.completed'
              ? 'completed'
              : event.type === 'compaction.failed'
                ? 'failed'
                : 'cancelled',
        ...(event.type === 'compaction.completed' && event.summary
          ? { summary: this.redactText(event.summary) }
          : previous?.summary
            ? { summary: previous.summary }
            : {}),
        ...(event.type === 'compaction.failed' && event.error
          ? { error: this.redactText(event.error) }
          : previous?.error
            ? { error: previous.error }
            : {}),
      });
    }

    return null;
  }
}
