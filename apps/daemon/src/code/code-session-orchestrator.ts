import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendTextBlock,
  finalizeChecklistInFlight,
  finalizeInFlightBlocks,
  isChecklistResolved,
  upsertCompactionBlock,
  type ActorKind,
  type AddCodeSessionMountInput,
  AddCodeSessionMountResponse,
  type Approval,
  ArchiveCodeSessionResponse,
  Bot,
  type Checklist,
  type ChecklistItem,
  CodeAutonomyPolicy,
  type BuildCodeSessionInput,
  type BuildCodeSessionResponse,
  type CodeBrief,
  CodeMessage,
  isPlanBuildEligible,
  stripPlanTitleSuffix,
  type CodeMode,
  CodeSession,
  CodeSessionMount,
  CodeSessionMountDetail,
  CodeSessionPrStatusResponse,
  CodeSessionPullRequestsResponse,
  CodeSessionRuntimeState,
  CodeSessionStatus,
  CodeSessionSummary,
  CodeSessionTreeNode,
  type CodeSessionTurnInitiator,
  CreateCodeSessionInput,
  CreateCodeSessionResponse,
  DeleteCodeSessionResponse,
  DirtyWorktreeInfo,
  GetCodeSessionResponse,
  GetCodeSessionTreeResponse,
  McpServerConfig,
  MessageBlock,
  OpenPullRequestInput,
  OpenPullRequestResponse,
  Project,
  ProviderProfile,
  PullRequestBinding,
  PullRequestBindingOrigin,
  PullRequestIdentity,
  PullRequestIdentityInput,
  PullRequestStatus,
  PushWorktreeBranchResponse,
  ReopenCodeSessionResponse,
  RemoveCodeSessionMountResponse,
  selectParentPrimaryPullRequest,
  selectPrimaryPullRequest,
  SendCodeMessageInput,
  SendCodeMessageResponse,
  StopCodeSessionResponse,
  summarizeChecklistProgress,
  UpdateCodeSessionInput,
  UpdateCodeSessionResponse,
  Worktree,
  WorktreeDiffResponse,
  WorktreeFileEntry,
} from '@singularity/contracts';
import { applyTurnUsage, persistContextFromEvent } from '../provider-usage.js';
import {
  buildCodeSessionIsolationPolicy,
  checkSandboxRootSafety,
  createExecutionIsolator,
  DEFAULT_HANDOFF_MAX_CHARS,
  DEFAULT_HANDOFF_MAX_MESSAGES,
  DEFAULT_SESSION_IDLE_TTL_MS,
  formatChecklistForHandoff,
  makeSessionKey,
  resolveEffectiveProviderDirs,
  resolveRealPathSafe,
  SessionPool,
  type AcpPermissionMode,
  type AcpSessionHandle,
  type AcpTurnEvent,
  type ExecutionIsolator,
  type PermissionRequest,
  type PermissionResolution,
  type PromptContentBlock,
} from '@singularity/acp';
import { resolveHttpMcpProxyPath } from '@singularity/plugins';
import {
  resolveCodeSessionAttachmentPath,
  type StorageProvider,
  type StoredAttachment,
} from '@singularity/storage';
import { extractApprovalFields, type ApprovalGate } from '../approval-gate.js';
import {
  buildAttachmentPromptBlocks,
  listMemberConversationReadPaths,
} from '../attachments/delivery.js';
import {
  createDefaultImageProcessor,
  type ImageProcessor,
} from '../attachments/image-processor.js';
import type {
  BotSdlcOrchestrator,
  LaunchedDispatchedSession,
  MessageManagerResult,
} from '../bot-sdlc-orchestrator.js';
import { parseBotMentions } from '../mentions.js';
import type { PluginManager } from '../plugin-manager.js';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import { PROVIDER_MEMORY_DENY_RULE } from '../system-prompt.js';
import type { WsHub } from '../ws-hub.js';
import { CODE_GIT_MCP_SERVER_NAME, type CodeGitMcpServer } from './code-git-mcp.js';
import { CODE_SESSION_MCP_SERVER_NAME, type CodeSessionMcpServer } from './code-session-mcp.js';
import { CodeSessionError } from './code-session-error.js';
import { CodeTreeOrchestrator } from './code-tree-orchestrator.js';
import {
  assertValidGitBranchName,
  deriveCodeSessionSlug,
  GitWorktreeError,
  type BranchCommitSummary,
  type FetchWorktreeResponse,
  type GitWorktreeService,
  type PullWorktreeBranchResponse,
} from './git-worktree.js';
import {
  formatBriefOpeningContext,
  ORCHESTRATION_PROTOCOL,
  parseStoredBrief,
} from './orchestration-protocol.js';
import {
  deriveImplementationBrief,
  extractRecommendedOption,
  formatPlanBuildContinueMessage,
  readAllowedPlanArtifact,
  resolvePlanArtifactPathFromSession,
} from './plan-build.js';
import {
  createConcurrencyLimiter,
  normalizePullRequestIdentity,
  parsePullRequestIdentityFromUrl,
  parsePullRequestRef,
  pullRequestIdentitiesEqual,
  selectDefaultWorktree,
  toPullRequestBinding,
  toPullRequestSnapshotPatch,
} from './pull-request-bindings.js';

const CODE_SESSION_POOL_BOT_ID = '__code_session__';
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
const REPO_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'] as const;
const MAX_INSTRUCTION_FILE_BYTES = 64 * 1024;
const PR_TRIGGER_COMMAND_RE =
  /\bgit\s+(?:-\S+\s+)*push\b|\bgh\s+pr\s+(?:create|edit|ready|reopen|close|merge)\b/i;

function autonomyPolicyToAcpPermissionMode(
  policy: CodeSession['autonomyPolicy'],
): AcpPermissionMode {
  return policy === 'code_loose' ? 'auto' : 'supervised';
}

function isWriterMountUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; message?: unknown };
  const code = typeof rec.code === 'string' ? rec.code : '';
  const msg = typeof rec.message === 'string' ? rec.message : String(err);
  const isUnique =
    code.startsWith('SQLITE_CONSTRAINT_UNIQUE') || /UNIQUE constraint failed/i.test(msg);
  if (!isUnique) return false;
  return /code_session_mounts/i.test(msg) || /uq_code_session_mounts_single_writer/i.test(msg);
}

function isPathInsideAnyRoot(candidate: string, roots: readonly string[]): boolean {
  let realCandidate: string;
  try {
    realCandidate = resolveRealPathSafe(candidate);
  } catch {
    return false;
  }
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
  const norm = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  const normCandidate = norm(realCandidate);
  for (const root of roots) {
    let realRoot: string;
    try {
      realRoot = resolveRealPathSafe(root);
    } catch {
      continue;
    }
    const normRoot = norm(realRoot);
    if (normCandidate === normRoot) return true;
    const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
    if (normCandidate.startsWith(prefix)) return true;
  }
  return false;
}

export interface CodeSessionTurnLifecycleListener {
  onApprovalWaitStateChange?(event: {
    workspaceId: string;
    codeSessionId: string;
    turnId: string;
    state: 'waiting_approval' | 'running';
    approval?: Approval;
  }): void | Promise<void>;
  onTurnSettled?(event: {
    workspaceId: string;
    codeSessionId: string;
    turnId: string;
    outcome: 'completed' | 'failed' | 'interrupted';
    cancelled: boolean;
    reason?: string;
    error?: string | null;
    message: CodeMessage;
  }): void | Promise<void>;
}

export { CodeSessionError };

export interface CodeSessionOrchestratorOptions {
  storage: StorageProvider;
  wsHub: WsHub;
  approvalGate: ApprovalGate;
  runtime: ProviderRuntimeAdapter;
  pluginManager?: PluginManager;
  gitWorktree: GitWorktreeService;
  codeGitMcp?: CodeGitMcpServer;
  codeSessionMcp?: CodeSessionMcpServer;
  isolator?: ExecutionIsolator;
  imageProcessor?: ImageProcessor;
  appInternalRoot?: string;
  sessionIdleTtlMs?: number;
  sessionReapIntervalMs?: number;
}

export interface CodeSessionDiffSummary {
  branch: string | null;
  filesChanged: number;
  insertions: number;
  deletions: number;
  changedFiles: string[];
}

export interface CodeSessionContextSnapshot {
  codeSession: CodeSession;
  mounts: CodeSessionMountDetail[];
  runtimeState: CodeSessionRuntimeState;
  pendingApprovalCount: number;
  worktrees: Array<{
    id: string;
    projectName?: string;
    path: string;
    branch: string | null;
    origin: 'mounted' | 'managed';
    role: 'writer' | 'reader';
    prStatus: PullRequestStatus | null;
    diffSummary: CodeSessionDiffSummary | null;
    branchCommitSummary?: BranchCommitSummary | null;
  }>;
  pullRequestBindings: PullRequestBinding[];
  pinnedPullRequest: PullRequestIdentity | null;
  primaryPullRequest: PullRequestBinding | null;
  readOnlyPaths: string[];
  lastMessageSummary: string | null;
  recentMessages: Array<{
    authorKind: CodeMessage['authorKind'];
    authorId: string | null;
    contentMd: string;
    createdAt: string;
  }>;
}

export interface BotConsultRunParams {
  workspaceId: string;
  codeSessionId: string;
  bot: Bot;
  consultPrompt: string;
  attachments?: StoredAttachment[];
  writableWorktreePaths: string[];
  readOnlyWorktreePaths: string[];
  primaryWorktreePath: string | null;
  codeAutonomyPolicy: CodeAutonomyPolicy;
  defaultBranchesByWorktree: Map<string, string>;
  currentBranchesByWorktree: Map<string, string | null>;
  messageId: string;
  turnId: string;
  onCancelHandle: (cancelFn: () => Promise<void>) => void;
  onDelta: (delta: string) => void;
  onBlock: (block: MessageBlock) => void;
  onApprovalWaitChange: (state: 'waiting_approval' | 'running') => void | Promise<void>;
}

export interface BotConsultRunResult {
  status: 'completed' | 'interrupted' | 'failed';
  contentMd: string;
  blocks: MessageBlock[];
  error?: string;
  usage?: import('@singularity/contracts').TurnUsage;
}

export type BotConsultRunner = (params: BotConsultRunParams) => Promise<BotConsultRunResult>;

interface ActiveCodeTurn {
  turnId: string;
  codeSessionId: string;
  workspaceId: string;
  messageId: string;
  sessionKey: string;
  handle: AcpSessionHandle | null;
  cancelHandlers?: Array<() => Promise<void>>;
  approvalTimeoutMs?: number | null;
  interruptedReason?: string;
  cancelled: boolean;
  sawPrTriggerCommand: boolean;
  settledPromise: Promise<void>;
  resolveSettled: () => void;
}

interface PendingHandoffMeta {
  fromProviderProfileId: string;
  fromProviderProfileName: string | null;
  alreadyBroadcast: boolean;
}

type DriverTerminalState =
  | { kind: 'completed' }
  | { kind: 'interrupted'; reason?: string }
  | { kind: 'failed'; error: string }
  | null;

function deriveTitleFromPrompt(prompt: string, fallbackFilename?: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const raw = firstLine ?? fallbackFilename ?? 'Code Session';
  if (raw.length <= 80) return raw;
  return raw.slice(0, 80).trimEnd();
}

function truncateLine(text: string, maxLen: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function capSummaryPreservingTail(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const headChars = Math.min(450, Math.floor(maxChars * 0.25));
  const tailChars = Math.max(0, maxChars - headChars - 5);
  return `${trimmed.slice(0, headChars).trimEnd()}\n…\n${trimmed.slice(trimmed.length - tailChars).trimStart()}`;
}

/**
 * Extracts the high-signal final assistant prose from a settled turn:
 * takes the trailing text blocks after the last tool_call/diff/plan block so
 * opening narration does not crowd out final verification output and PR URLs.
 */
export function extractFinalTurnSummary(
  message: Pick<CodeMessage, 'contentMd' | 'blocks'>,
  maxChars = 1800,
): string {
  const blocks = message.blocks ?? [];
  if (blocks.length > 0) {
    let lastNonTextIdx = -1;
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const kind = blocks[i]?.kind;
      if (kind && kind !== 'text' && kind !== 'thought') {
        lastNonTextIdx = i;
        break;
      }
    }
    const trailingText = blocks
      .slice(lastNonTextIdx + 1)
      .filter((b): b is Extract<MessageBlock, { kind: 'text' }> => b.kind === 'text')
      .map((b) => b.text.trim())
      .filter(Boolean)
      .join('\n\n')
      .trim();
    if (trailingText.length > 0) {
      return capSummaryPreservingTail(trailingText, maxChars);
    }
  }
  const fallback = message.contentMd.trim();
  if (!fallback) return '';
  return capSummaryPreservingTail(fallback, maxChars);
}

function formatCodeMessageEntry(msg: CodeMessage): string | null {
  const label =
    msg.authorKind === 'human'
      ? '[Human]'
      : msg.authorKind === 'bot'
        ? `[Bot:${msg.authorId ?? 'bot'}]`
        : msg.authorKind === 'bot_reply'
          ? `[BotReply:${msg.authorId ?? 'bot'}]`
          : msg.authorKind === 'system'
            ? '[System]'
            : '[Provider]';
  const content = msg.contentMd.trim();
  const blockNotes: string[] = [];
  const editedFiles = new Set<string>();

  for (const block of msg.blocks) {
    if (block.kind === 'diff') {
      editedFiles.add(block.path);
    } else if (block.kind === 'tool_call') {
      const outputSnippet = block.output ? ` — ${truncateLine(block.output, 100)}` : '';
      blockNotes.push(`tool ${block.name} (${block.status})${outputSnippet}`);
    }
  }
  if (editedFiles.size > 0) {
    blockNotes.unshift(`edited files: ${Array.from(editedFiles).join(', ')}`);
  }

  const attachments = msg.attachments ?? [];
  if (!content && blockNotes.length === 0 && attachments.length === 0) return null;
  const parts = [content ? `${label}: ${content}` : `${label}: (no prose)`];
  if (blockNotes.length > 0) {
    parts.push(`  [actions: ${blockNotes.join('; ')}]`);
  }
  if (attachments.length > 0) {
    const listed = attachments
      .map(
        (attachment) =>
          `${attachment.filename} (${attachment.mimeType}) at code-sessions/${msg.codeSessionId}/attachments/${attachment.id}/${attachment.filename}`,
      )
      .join('; ');
    parts.push(`  [attachments: ${listed}]`);
  }
  return parts.join('\n');
}

export function buildCodeSessionHandoffContext(params: {
  codeSession: CodeSession;
  fromProviderProfileName?: string | null;
  toProviderProfileName: string;
  messages: CodeMessage[];
  excludeMessageIds: string[];
  checklist?: Checklist | null;
}): string | null {
  const excludeSet = new Set(params.excludeMessageIds);
  const checklistBlock = formatChecklistForHandoff(params.checklist);
  const eligible = params.messages.filter(
    (msg) =>
      !excludeSet.has(msg.id) &&
      (msg.contentMd.trim().length > 0 ||
        msg.blocks.length > 0 ||
        (msg.attachments?.length ?? 0) > 0),
  );
  if (eligible.length === 0 && !checklistBlock) return null;

  const candidateRecent = eligible.slice(-DEFAULT_HANDOFF_MAX_MESSAGES);
  const candidateOlder = eligible.slice(0, Math.max(0, eligible.length - candidateRecent.length));

  const selectedReversed: string[] = [];
  let charBudgetUsed = 0;
  let overflowCount = 0;

  for (let i = candidateRecent.length - 1; i >= 0; i--) {
    const msg = candidateRecent[i];
    if (!msg) continue;
    const formatted = formatCodeMessageEntry(msg);
    if (!formatted) continue;

    if (
      selectedReversed.length > 0 &&
      charBudgetUsed + formatted.length > DEFAULT_HANDOFF_MAX_CHARS
    ) {
      overflowCount = i + 1;
      break;
    }

    const bounded =
      formatted.length > DEFAULT_HANDOFF_MAX_CHARS
        ? `${formatted.slice(0, Math.max(0, DEFAULT_HANDOFF_MAX_CHARS - 16)).trimEnd()}… [truncated]`
        : formatted;
    selectedReversed.push(bounded);
    charBudgetUsed += bounded.length;
  }

  if (selectedReversed.length === 0 && !checklistBlock) return null;

  const reason = params.fromProviderProfileName ? 'provider_switch' : 'rehydrate';
  const headerAttrs = [
    `code_session="${params.codeSession.id}"`,
    `title="${params.codeSession.title.replace(/"/g, "'")}"`,
    ...(params.fromProviderProfileName
      ? [`from_provider="${params.fromProviderProfileName.replace(/"/g, "'")}"`]
      : []),
    `to_provider="${params.toProviderProfileName.replace(/"/g, "'")}"`,
    `reason="${reason}"`,
  ].join(' ');

  const lines: string[] = [`<session_handoff ${headerAttrs}>`];
  if (reason === 'provider_switch' && params.fromProviderProfileName) {
    lines.push(
      `Control was handed off from "${params.fromProviderProfileName}" to "${params.toProviderProfileName}". Continue the Code Session "${params.codeSession.title}".`,
    );
  } else {
    lines.push(
      `Code Session rehydrated from canonical history using "${params.toProviderProfileName}". Continue "${params.codeSession.title}".`,
    );
  }

  if (checklistBlock) {
    lines.push(checklistBlock);
  }

  const olderCount = candidateOlder.length + overflowCount;
  if (olderCount > 0) {
    lines.push(
      `(${olderCount} earlier message${olderCount === 1 ? '' : 's'} omitted for brevity.)`,
    );
  }

  if (selectedReversed.length > 0) {
    lines.push('Recent session history (oldest to newest):');
    lines.push(...selectedReversed.reverse());
  }
  lines.push('</session_handoff>');

  return lines.join('\n');
}

const MAX_DIFF_SUMMARY_FILES = 25;

function buildInterveningBotConsultContext(params: {
  messages: CodeMessage[];
  botLabelById: Map<string, string>;
  excludeMessageIds: string[];
}): string | null {
  const exclude = new Set(params.excludeMessageIds);
  const filtered = params.messages.filter((m) => !exclude.has(m.id));
  if (filtered.length === 0) return null;

  let lastProviderIdx = -1;
  for (let i = filtered.length - 1; i >= 0; i--) {
    if (filtered[i]?.authorKind === 'provider') {
      lastProviderIdx = i;
      break;
    }
  }

  const tail = filtered.slice(lastProviderIdx + 1);
  const hasBotReply = tail.some(
    (m) => m.authorKind === 'bot_reply' && m.contentMd.trim().length > 0,
  );
  if (!hasBotReply) return null;

  const lines: string[] = [
    '<bot_consult>',
    'Since your last turn, the human consulted Workspace Bot(s) in this Code Session:',
  ];
  for (const msg of tail) {
    const content = msg.contentMd.trim();
    if (!content) continue;
    if (msg.authorKind === 'bot_reply') {
      const botLabel = (msg.authorId && params.botLabelById.get(msg.authorId)) || 'Bot';
      lines.push(`[${botLabel}]: ${truncateLine(content, 1200)}`);
    } else if (msg.authorKind === 'human') {
      lines.push(`[Human]: ${truncateLine(content, 600)}`);
    }
  }
  lines.push('</bot_consult>');
  return lines.join('\n');
}

export class CodeSessionOrchestrator {
  private readonly activeTurns = new Map<string, ActiveCodeTurn>();
  private readonly startingTurns = new Set<string>();
  private readonly buildingPlanSessions = new Set<string>();
  private readonly sessionMountFingerprint = new Map<string, string>();
  private readonly runtimeStates = new Map<string, CodeSessionRuntimeState>();
  private readonly pendingHandoffs = new Map<string, PendingHandoffMeta>();
  private readonly checklistQueues = new Map<string, Promise<void>>();
  private readonly sessionPool: SessionPool;
  private readonly explicitIsolator?: ExecutionIsolator;
  private readonly imageProcessor: ImageProcessor;
  private readonly appInternalRoot: string;
  private onPullRequestsRefreshed?: (workspaceId: string, codeSessionId: string) => Promise<void>;
  private readonly codeGitTokensBySession = new Map<string, string>();
  private readonly codeSessionTokensBySession = new Map<string, string>();
  private daemonBaseUrl: string | null = null;
  private botConsultRunner?: BotConsultRunner;
  private botSdlcOrchestrator?: BotSdlcOrchestrator;
  private turnLifecycleListener?: CodeSessionTurnLifecycleListener;
  private readonly tree: CodeTreeOrchestrator;

  constructor(private readonly options: CodeSessionOrchestratorOptions) {
    this.explicitIsolator = options.isolator;
    this.imageProcessor = options.imageProcessor ?? createDefaultImageProcessor();
    this.appInternalRoot =
      options.appInternalRoot ??
      process.env.SINGULARITY_HOME ??
      path.join(os.homedir(), '.singularity');

    this.sessionPool = new SessionPool({
      idleTtlMs: options.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS,
      reapIntervalMs: options.sessionReapIntervalMs,
      onPark: async (entry) => {
        const existing = await this.options.storage.repos.sessions.getByKey(
          entry.workspaceId,
          null,
          'code_session',
          entry.contextId,
        );
        if (existing) {
          await this.options.storage.repos.sessions.upsert({
            ...existing,
            state: 'parked',
          });
        }
      },
    });
    this.sessionPool.startReaper();
    this.tree = new CodeTreeOrchestrator({
      storage: options.storage,
      gitWorktree: options.gitWorktree,
      approvalGate: options.approvalGate,
      wsHub: options.wsHub,
      appInternalRoot: this.appInternalRoot,
      hasDriver: (driverId) => this.hasDriver(driverId),
      getRuntimeState: (codeSessionId) => this.getRuntimeState(codeSessionId),
      isTurnActive: (codeSessionId) =>
        this.activeTurns.has(codeSessionId) || this.startingTurns.has(codeSessionId),
      hydrateMounts: (codeSessionId) => this.hydrateMounts(codeSessionId),
      startTurnWithExistingMessage: (workspaceId, codeSessionId, message, opts) =>
        this.startTurnWithExistingMessage(workspaceId, codeSessionId, message, opts),
      validateBriefSkills: (workspaceId, skillNames) =>
        this.resolveBriefSkills(workspaceId, skillNames),
      stopTurn: (workspaceId, codeSessionId) => this.stopTurn(workspaceId, codeSessionId),
      archiveSingleSession: (workspaceId, codeSession, opts) =>
        this.archiveSingleSession(workspaceId, codeSession, opts),
      deleteSingleSession: (workspaceId, codeSession, opts) =>
        this.deleteSingleSession(workspaceId, codeSession, opts),
      inspectRemovableManagedWorktrees: (workspaceId, codeSessionId, forceDirty) =>
        this.inspectRemovableManagedWorktrees(workspaceId, codeSessionId, forceDirty),
    });
  }

  public get treeOrchestrator(): CodeTreeOrchestrator {
    return this.tree;
  }

  private redactText(text: string): string {
    return this.options.pluginManager ? this.options.pluginManager.redactText(text) : text;
  }

  private redactUnknown<T>(value: T): T {
    return this.options.pluginManager ? this.options.pluginManager.redactUnknown(value) : value;
  }

  public getAppInternalRoot(): string {
    return this.appInternalRoot;
  }

  public getRuntimeState(codeSessionId: string): CodeSessionRuntimeState {
    return this.runtimeStates.get(codeSessionId) ?? 'idle';
  }

  private async throwWorktreeLockedForWorktrees(worktreeIds: readonly string[]): Promise<never> {
    for (const worktreeId of worktreeIds) {
      const existingMounts =
        await this.options.storage.repos.codeSessions.listMountsByWorktree(worktreeId);
      const writerMount = existingMounts.find((m) => m.role === 'writer');
      if (writerMount) {
        const locker = await this.options.storage.repos.codeSessions.getById(
          writerMount.codeSessionId,
        );
        const lockerTitle = locker?.title ?? writerMount.codeSessionId;
        throw new CodeSessionError(
          409,
          'WORKTREE_LOCKED',
          `Worktree is currently locked for writing by "${lockerTitle}"`,
          {
            worktreeId,
            lockedByCodeSessionId: writerMount.codeSessionId,
            lockingCodeSessionId: writerMount.codeSessionId,
            lockedByTitle: lockerTitle,
          },
        );
      }
    }
    const fallbackWorktreeId = worktreeIds[0];
    throw new CodeSessionError(
      409,
      'WORKTREE_LOCKED',
      'Worktree is currently locked for writing by another Code Session',
      {
        ...(fallbackWorktreeId ? { worktreeId: fallbackWorktreeId } : {}),
        lockedByCodeSessionId: 'unknown',
        lockingCodeSessionId: 'unknown',
        lockedByTitle: 'unknown',
      },
    );
  }

  public isTurnActive(codeSessionId: string): boolean {
    return this.activeTurns.has(codeSessionId) || this.startingTurns.has(codeSessionId);
  }

  public setTurnLifecycleListener(listener: CodeSessionTurnLifecycleListener): void {
    this.turnLifecycleListener = listener;
  }

  public setBotConsultRunner(runner: BotConsultRunner): void {
    this.botConsultRunner = runner;
  }

  public setBotSdlcOrchestrator(orchestrator: BotSdlcOrchestrator): void {
    this.botSdlcOrchestrator = orchestrator;
  }

  public setOnPullRequestsRefreshed(
    handler: (workspaceId: string, codeSessionId: string) => Promise<void>,
  ): void {
    this.onPullRequestsRefreshed = handler;
  }

  public hasDriver(driverId: string): boolean {
    return Boolean(this.options.runtime.getDriver(driverId));
  }

  public async resolveBriefSkills(
    workspaceId: string,
    skillNames: readonly string[],
  ): Promise<Array<{ name: string; path: string }>> {
    const unique = Array.from(new Set(skillNames.map((s) => s.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const discovered = this.options.pluginManager
      ? await this.options.pluginManager.listSkills(workspaceId)
      : [];
    const enabledByName = new Map<string, { name: string; path: string }>();
    for (const skill of discovered) {
      if (!skill.enabled || skill.shadowedBy) continue;
      if (!enabledByName.has(skill.name)) {
        enabledByName.set(skill.name, { name: skill.name, path: skill.path });
      }
    }
    const resolved: Array<{ name: string; path: string }> = [];
    for (const name of unique) {
      const match = enabledByName.get(name);
      if (!match) {
        throw new CodeSessionError(
          400,
          'INVALID_SKILL',
          `Unknown or disabled Skill in Brief: "${name}"`,
        );
      }
      resolved.push(match);
    }
    return resolved;
  }

  public async messageManager(
    workspaceId: string,
    codeSessionId: string,
    contentMd: string,
    kind: 'escalation' | 'update' = 'escalation',
  ): Promise<MessageManagerResult> {
    if (!this.botSdlcOrchestrator) {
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
      throw new CodeSessionError(500, 'INTERNAL', 'BotSdlcOrchestrator is not configured');
    }
    return this.botSdlcOrchestrator.handleMessageManager(
      workspaceId,
      codeSessionId,
      contentMd,
      kind,
    );
  }

  private getAgentScratchDir(codeSessionId: string): string {
    return path.join(this.appInternalRoot, 'agent-scratch', codeSessionId);
  }

  private async collectLinkedBotReadOnlyRepoPaths(
    workspaceId: string,
    botId: string,
  ): Promise<string[]> {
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

  private async resolveLinkedBotIsolation(
    workspaceId: string,
    workspaceRoot: string,
    linkedBotId: string,
  ): Promise<{
    botHomeDir: string;
    botPrivateDir: string;
    sharedDir: string;
    otherBotHomes: string[];
    otherBotPrivateDirs: string[];
    readOnlyRepoPaths: string[];
    conversationReadPaths: string[];
  } | null> {
    const bot = await this.options.storage.repos.bots.getById(linkedBotId);
    if (!bot || bot.workspaceId !== workspaceId) return null;
    const allBots = await this.options.storage.repos.bots.list(workspaceId, {
      includeArchived: true,
    });
    const otherBots = allBots.filter((candidate) => candidate.id !== bot.id);
    const botHomeDir = path.join(workspaceRoot, 'bots', bot.slug);
    return {
      botHomeDir,
      botPrivateDir: path.join(botHomeDir, 'private'),
      sharedDir: path.join(workspaceRoot, 'shared'),
      otherBotHomes: otherBots.map((candidate) => path.join(workspaceRoot, 'bots', candidate.slug)),
      otherBotPrivateDirs: otherBots.map((candidate) =>
        path.join(workspaceRoot, 'bots', candidate.slug, 'private'),
      ),
      readOnlyRepoPaths: await this.collectLinkedBotReadOnlyRepoPaths(workspaceId, bot.id),
      conversationReadPaths: await listMemberConversationReadPaths(
        this.options.storage,
        workspaceRoot,
        workspaceId,
        bot.id,
      ),
    };
  }

  public async createDispatchedRootSession(
    workspaceId: string,
    params: {
      title: string;
      projectId?: string;
      baseBranch?: string;
      branch?: string;
      providerProfileId: string;
      model: string | null;
      effort: string | null;
      brief: CodeBrief;
      linkedBotId: string | null;
      linkedConversationId: string | null;
    },
  ): Promise<LaunchedDispatchedSession> {
    const project = params.projectId
      ? await this.options.storage.repos.projects.getById(params.projectId)
      : null;
    if (params.projectId && (!project || project.workspaceId !== workspaceId)) {
      throw new CodeSessionError(
        400,
        'INVALID_STATE',
        `Project is not registered: ${params.projectId}`,
      );
    }
    const profile = await this.options.storage.repos.providerProfiles.getById(
      params.providerProfileId,
    );
    if (!profile || profile.workspaceId !== workspaceId) {
      throw new CodeSessionError(
        400,
        'INVALID_STATE',
        `Provider profile not found: ${params.providerProfileId}`,
      );
    }
    const driver = this.options.runtime.getDriver(profile.driverId);
    if (!driver) {
      throw new CodeSessionError(400, 'INVALID_STATE', `Driver not found: ${profile.driverId}`);
    }

    const resolvedSkills =
      params.brief.skills && params.brief.skills.length > 0
        ? await this.resolveBriefSkills(workspaceId, params.brief.skills)
        : [];

    const slug = deriveCodeSessionSlug(params.title);
    const now = new Date().toISOString();
    const codeSessionId = `cs_${crypto.randomUUID()}`;
    let createdWorktree: { path: string; branch: string | null } | null = null;

    if (project) {
      const existingWorktrees = await this.options.gitWorktree.listGitWorktrees(project.rootPath);
      if (params.branch?.trim()) {
        const checkedOut = existingWorktrees.find((wt) => wt.branch === params.branch!.trim());
        if (checkedOut) {
          throw new CodeSessionError(
            409,
            'BRANCH_CHECKED_OUT',
            `Branch ${params.branch.trim()} is already checked out in another Worktree`,
          );
        }
      }

      const created = await this.options.gitWorktree.createManagedWorktree({
        project,
        appInternalRoot: this.appInternalRoot,
        slug,
        baseBranch: params.baseBranch,
        explicitBranch: params.branch?.trim() || undefined,
      });
      if (created.reusedExisting) {
        throw new CodeSessionError(
          409,
          'BRANCH_CHECKED_OUT',
          `Branch ${created.branch} is already checked out in another Worktree`,
        );
      }
      const reusedCheckout = existingWorktrees.find(
        (wt) => wt.branch === created.branch || wt.path === created.path,
      );
      if (reusedCheckout) {
        throw new CodeSessionError(
          409,
          'BRANCH_CHECKED_OUT',
          `Branch ${created.branch} is already checked out in another Worktree`,
        );
      }
      createdWorktree = { path: created.path, branch: created.branch };
    } else {
      await fs.promises.mkdir(this.getAgentScratchDir(codeSessionId), { recursive: true });
    }

    const initialCodeMode: CodeMode = profile.capabilities.supportsCodeMode ? 'off' : 'unsupported';

    const codeSession: CodeSession = {
      id: codeSessionId,
      workspaceId,
      parentCodeSessionId: null,
      title: params.title,
      slug,
      lifecycle: 'collaborative',
      providerProfileId: profile.id,
      model: params.model,
      effort: params.effort,
      autonomyPolicy: 'code_loose',
      codeMode: initialCodeMode,
      status: 'active',
      briefJson: JSON.stringify(params.brief),
      linkedConversationId: params.linkedConversationId,
      linkedBotId: params.linkedBotId,
      approvalRules: [],
      createdByActorKind: params.linkedBotId ? 'bot' : 'human',
      createdByActorId: params.linkedBotId,
      externalCwd: null,
      lastTurnInitiator: params.linkedBotId ? 'bot' : 'human',
      unattendedSpawnCount: 0,
      childCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.options.storage.repos.codeSessions.upsert(codeSession);

    let worktree: Worktree | null = null;
    if (project && createdWorktree) {
      worktree = await this.options.storage.repos.worktrees.upsert({
        id: `wt_${crypto.randomUUID()}`,
        workspaceId,
        projectId: project.id,
        origin: 'managed',
        path: createdWorktree.path,
        branch: createdWorktree.branch,
        createdByCodeSessionId: codeSession.id,
        createdAt: now,
      });
      await this.options.storage.repos.codeSessions.upsertMount({
        workspaceId,
        codeSessionId: codeSession.id,
        worktreeId: worktree.id,
        role: 'reader',
        mountedAt: now,
      });
    }

    const mounts = await this.hydrateMounts(codeSession.id);
    this.options.wsHub.broadcast(workspaceId, 'code_session.created', {
      codeSession,
      mounts,
    });

    const sent = await this.sendMessage(
      workspaceId,
      codeSession.id,
      {
        contentMd: formatBriefOpeningContext(params.brief, resolvedSkills),
        writeWorktreeIds: worktree ? [worktree.id] : [],
      },
      params.linkedBotId
        ? {
            authorKind: 'bot',
            authorId: params.linkedBotId,
          }
        : {
            authorKind: 'human',
            authorId: null,
          },
    );

    return {
      id: codeSession.id,
      title: codeSession.title,
      projectId: project?.id ?? null,
      branch: worktree?.branch ?? null,
      worktreeId: worktree?.id ?? null,
      turnId: sent.turnId,
    };
  }

  public async buildFromPlan(
    workspaceId: string,
    codeSessionId: string,
    input: BuildCodeSessionInput,
  ): Promise<BuildCodeSessionResponse> {
    if (this.buildingPlanSessions.has(codeSessionId)) {
      throw new CodeSessionError(409, 'INVALID_STATE', 'Build is already starting for this Agent');
    }
    this.buildingPlanSessions.add(codeSessionId);
    try {
      const detail = await this.getCodeSession(workspaceId, codeSessionId);
      if (!detail) {
        throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
      }
      if (detail.codeSession.status === 'archived') {
        throw new CodeSessionError(
          409,
          'ARCHIVED',
          'Cannot Build from an archived Agent. Reopen it first.',
        );
      }
      if (detail.runtimeState === 'running' || this.activeTurns.has(codeSessionId)) {
        throw new CodeSessionError(409, 'TURN_RUNNING', 'A turn is already running for this Agent');
      }

      const bindings =
        await this.options.storage.repos.pullRequestBindings.listByCodeSession(codeSessionId);
      if (
        !isPlanBuildEligible({
          status: detail.codeSession.status,
          runtimeState: detail.runtimeState,
          pendingApprovalCount: detail.pendingApprovals.length,
          lastTurnStatus: detail.lastTurnStatus,
          briefJson: detail.codeSession.briefJson,
          implementationStartedAt: detail.codeSession.implementationStartedAt ?? null,
          parentCodeSessionId: detail.codeSession.parentCodeSessionId,
          pullRequestBindings: bindings,
        })
      ) {
        throw new CodeSessionError(
          409,
          'INVALID_STATE',
          'This Agent is not an idle completed plan Agent',
        );
      }

      const planBrief = parseStoredBrief(detail.codeSession.briefJson);
      if (!planBrief || planBrief.delivery !== 'none') {
        throw new CodeSessionError(
          409,
          'INVALID_STATE',
          'This Agent is not an idle completed plan Agent',
        );
      }

      const lastProviderMessage = await this.getLastProviderMessageText(codeSessionId);
      const artifactPath = resolvePlanArtifactPathFromSession({
        briefJson: detail.codeSession.briefJson,
        lastProviderMessage,
      });
      const workspace = await this.options.storage.repos.workspaces.getDefault();
      const artifact = await readAllowedPlanArtifact({
        artifactPath,
        workspaceRoot: workspace?.rootPath ?? null,
      });
      const skillEnabled = await this.isSkillEnabled(workspaceId, 'implement-spec');
      const recommendedOption =
        (input.note && extractRecommendedOption(input.note)) ||
        (artifact?.content ? extractRecommendedOption(artifact.content) : null);
      const mountProjectId = detail.mounts[0]?.worktree.projectId;
      const projectId = input.projectId ?? mountProjectId ?? planBrief.projectId;
      const baseBranch = input.baseBranch ?? planBrief.baseBranch;
      const implementationBrief = deriveImplementationBrief({
        planBrief,
        title: input.title?.trim() || detail.codeSession.title,
        delivery: input.delivery,
        artifactPath: artifact?.path ?? artifactPath,
        artifactText: artifact?.content ?? null,
        note: input.note,
        skillEnabled,
        projectId,
        baseBranch,
        planAgentTitle: input.mode === 'spawn' ? detail.codeSession.title : undefined,
      });

      if (input.mode === 'continue') {
        return await this.continuePlanBuild({
          workspaceId,
          detail,
          input,
          implementationBrief,
          artifactPath: artifact?.path ?? artifactPath,
          recommendedOption,
        });
      }

      return await this.spawnPlanBuild({
        workspaceId,
        detail,
        input,
        implementationBrief,
        projectId,
        baseBranch,
      });
    } finally {
      this.buildingPlanSessions.delete(codeSessionId);
    }
  }

  private async continuePlanBuild(params: {
    workspaceId: string;
    detail: GetCodeSessionResponse;
    input: BuildCodeSessionInput;
    implementationBrief: CodeBrief;
    artifactPath: string | null;
    recommendedOption: string | null;
  }): Promise<BuildCodeSessionResponse> {
    const { workspaceId, detail, input, implementationBrief } = params;
    const nextTitle =
      input.title?.trim() ||
      stripPlanTitleSuffix(detail.codeSession.title) ||
      detail.codeSession.title;
    const patch: UpdateCodeSessionInput = { title: nextTitle };
    if (input.providerProfileId) patch.providerProfileId = input.providerProfileId;
    if (input.model !== undefined) patch.model = input.model;
    if (input.effort !== undefined) patch.effort = input.effort;
    if (
      patch.title !== detail.codeSession.title ||
      patch.providerProfileId ||
      patch.model !== undefined ||
      patch.effort !== undefined
    ) {
      await this.updateCodeSession(workspaceId, detail.codeSession.id, patch);
    }

    const current = await this.options.storage.repos.codeSessions.getById(detail.codeSession.id);
    if (!current) {
      throw new CodeSessionError(
        404,
        'NOT_FOUND',
        `Code Session not found: ${detail.codeSession.id}`,
      );
    }
    const now = new Date().toISOString();
    const rewritten: CodeSession = {
      ...current,
      title: nextTitle,
      briefJson: JSON.stringify(implementationBrief),
      implementationStartedAt: now,
      implementationCodeSessionId: current.id,
      updatedAt: now,
    };
    await this.options.storage.repos.codeSessions.upsert(rewritten);

    const resolvedSkills =
      implementationBrief.skills && implementationBrief.skills.length > 0
        ? await this.resolveBriefSkills(workspaceId, implementationBrief.skills)
        : [];
    const sent = await this.sendMessage(
      workspaceId,
      current.id,
      {
        contentMd: formatPlanBuildContinueMessage({
          brief: implementationBrief,
          resolvedSkills,
          artifactPath: params.artifactPath,
          recommendedOption: params.recommendedOption,
          note: input.note,
        }),
      },
      {
        authorKind: 'human',
        authorId: null,
        initiator: current.linkedBotId ? 'bot' : 'human',
      },
    );
    const latest = (await this.options.storage.repos.codeSessions.getById(current.id)) ?? rewritten;
    await this.broadcastUpdated(workspaceId, latest, { includeMounts: true });
    const mounts = await this.hydrateMounts(current.id);
    return {
      mode: 'continue',
      planCodeSession: latest,
      codeSession: latest,
      mounts,
      turnId: sent.turnId,
    };
  }

  private async spawnPlanBuild(params: {
    workspaceId: string;
    detail: GetCodeSessionResponse;
    input: BuildCodeSessionInput;
    implementationBrief: CodeBrief;
    projectId?: string;
    baseBranch?: string;
  }): Promise<BuildCodeSessionResponse> {
    const { workspaceId, detail, input, implementationBrief } = params;
    const needsRepo = detail.mounts.length > 0 || Boolean(params.projectId);
    if (needsRepo && !params.projectId) {
      throw new CodeSessionError(
        400,
        'INVALID_STATE',
        'A registered Project is required to Build a new Agent',
      );
    }
    if (params.projectId) {
      const project = await this.options.storage.repos.projects.getById(params.projectId);
      if (!project || project.workspaceId !== workspaceId) {
        throw new CodeSessionError(
          400,
          'INVALID_STATE',
          `Project is not registered: ${params.projectId}`,
        );
      }
    }

    const title =
      input.title?.trim() ||
      stripPlanTitleSuffix(detail.codeSession.title) ||
      detail.codeSession.title;
    const launched = await this.createDispatchedRootSession(workspaceId, {
      title,
      projectId: params.projectId,
      baseBranch: params.baseBranch,
      providerProfileId: input.providerProfileId ?? detail.codeSession.providerProfileId,
      model: input.model !== undefined ? input.model : detail.codeSession.model,
      effort: input.effort !== undefined ? input.effort : detail.codeSession.effort,
      brief: implementationBrief,
      linkedBotId: detail.codeSession.linkedBotId,
      linkedConversationId: detail.codeSession.linkedConversationId,
    });

    const now = new Date().toISOString();
    const planSession = await this.options.storage.repos.codeSessions.getById(
      detail.codeSession.id,
    );
    if (!planSession) {
      throw new CodeSessionError(
        404,
        'NOT_FOUND',
        `Code Session not found: ${detail.codeSession.id}`,
      );
    }
    const marked: CodeSession = {
      ...planSession,
      implementationStartedAt: now,
      implementationCodeSessionId: launched.id,
      updatedAt: now,
    };
    await this.options.storage.repos.codeSessions.upsert(marked);
    await this.broadcastUpdated(workspaceId, marked, { includeMounts: true });

    const spawned = await this.getCodeSession(workspaceId, launched.id);
    if (!spawned) {
      throw new CodeSessionError(500, 'INVALID_STATE', 'Spawned Agent was not created');
    }
    return {
      mode: 'spawn',
      planCodeSession: marked,
      codeSession: spawned.codeSession,
      mounts: spawned.mounts,
      turnId: launched.turnId,
    };
  }

  private async getLastProviderMessageText(codeSessionId: string): Promise<string | null> {
    const listed = await this.options.storage.repos.codeMessages.listByCodeSession(codeSessionId, {
      limit: 200,
    });
    for (let i = listed.messages.length - 1; i >= 0; i -= 1) {
      const message = listed.messages[i];
      if (message?.authorKind === 'provider' && message.contentMd.trim()) {
        return message.contentMd;
      }
    }
    return null;
  }

  private async isSkillEnabled(workspaceId: string, skillName: string): Promise<boolean> {
    if (!this.options.pluginManager) return false;
    try {
      const skills = await this.options.pluginManager.listSkills(workspaceId);
      return skills.some((skill) => skill.name === skillName && skill.enabled && !skill.shadowedBy);
    } catch {
      return false;
    }
  }

  public setDaemonBaseUrl(url: string): void {
    this.daemonBaseUrl = url.replace(/\/+$/, '');
  }

  private getOrIssueCodeGitToken(workspaceId: string, codeSessionId: string): string | undefined {
    if (!this.options.codeGitMcp || !this.daemonBaseUrl) {
      return undefined;
    }
    const existing = this.codeGitTokensBySession.get(codeSessionId);
    if (existing) {
      return existing;
    }
    const token = this.options.codeGitMcp.issueToken({ workspaceId, codeSessionId });
    this.codeGitTokensBySession.set(codeSessionId, token);
    return token;
  }

  private revokeCodeGitToken(codeSessionId: string): void {
    const token = this.codeGitTokensBySession.get(codeSessionId);
    if (!token) return;
    this.codeGitTokensBySession.delete(codeSessionId);
    this.options.codeGitMcp?.revokeToken(token);
  }

  private getOrIssueCodeSessionToken(
    workspaceId: string,
    codeSessionId: string,
  ): string | undefined {
    if (!this.options.codeSessionMcp || !this.daemonBaseUrl) {
      return undefined;
    }
    const existing = this.codeSessionTokensBySession.get(codeSessionId);
    if (existing) {
      return existing;
    }
    const token = this.options.codeSessionMcp.issueToken({ workspaceId, codeSessionId });
    this.codeSessionTokensBySession.set(codeSessionId, token);
    return token;
  }

  private revokeCodeSessionToken(codeSessionId: string): void {
    const token = this.codeSessionTokensBySession.get(codeSessionId);
    if (!token) return;
    this.codeSessionTokensBySession.delete(codeSessionId);
    this.options.codeSessionMcp?.revokeToken(token);
  }

  private buildCodeSessionMcpServers(
    token: string | undefined,
    profile: ProviderProfile,
  ): McpServerConfig[] {
    if (!token || !this.daemonBaseUrl) {
      return [];
    }
    const url = `${this.daemonBaseUrl}/internal/mcp/code-session`;
    const headers = { Authorization: `Bearer ${token}` };
    if (profile.capabilities.supportsMcpHttp) {
      return [
        {
          id: CODE_SESSION_MCP_SERVER_NAME,
          name: CODE_SESSION_MCP_SERVER_NAME,
          transport: 'http',
          url,
          headers,
        },
      ];
    }
    return [
      {
        id: CODE_SESSION_MCP_SERVER_NAME,
        name: CODE_SESSION_MCP_SERVER_NAME,
        transport: 'stdio',
        command: process.execPath,
        args: [resolveHttpMcpProxyPath()],
        env: {
          SINGULARITY_MCP_HTTP_URL: url,
          SINGULARITY_MCP_HTTP_HEADERS_JSON: JSON.stringify(headers),
        },
      },
    ];
  }

  private buildCodeGitMcpServers(
    token: string | undefined,
    profile: ProviderProfile,
  ): McpServerConfig[] {
    if (!token || !this.daemonBaseUrl) {
      return [];
    }
    const url = `${this.daemonBaseUrl}/internal/mcp/code-git`;
    const headers = { Authorization: `Bearer ${token}` };
    if (profile.capabilities.supportsMcpHttp) {
      return [
        {
          id: CODE_GIT_MCP_SERVER_NAME,
          name: CODE_GIT_MCP_SERVER_NAME,
          transport: 'http',
          url,
          headers,
        },
      ];
    }
    return [
      {
        id: CODE_GIT_MCP_SERVER_NAME,
        name: CODE_GIT_MCP_SERVER_NAME,
        transport: 'stdio',
        command: process.execPath,
        args: [resolveHttpMcpProxyPath()],
        env: {
          SINGULARITY_MCP_HTTP_URL: url,
          SINGULARITY_MCP_HTTP_HEADERS_JSON: JSON.stringify(headers),
        },
      },
    ];
  }

  public async buildCodeSessionContextSnapshot(
    workspaceId: string,
    codeSessionId: string,
  ): Promise<CodeSessionContextSnapshot | null> {
    const detail = await this.getCodeSession(workspaceId, codeSessionId);
    if (!detail) return null;

    let prMap: Record<string, PullRequestStatus | null> = {};
    try {
      const prRes = await this.getPrStatus(workspaceId, codeSessionId, { refresh: false });
      prMap = prRes.worktrees;
    } catch {
      prMap = {};
    }

    const storedBrief = parseStoredBrief(detail.codeSession.briefJson);
    const worktrees = await Promise.all(
      detail.mounts.map(async (mount) => {
        let diffSummary: CodeSessionDiffSummary | null;
        let branchCommitSummary: BranchCommitSummary | null;
        try {
          const diff = await this.options.gitWorktree.getWorktreeDiffSummary(mount.worktree.path);
          diffSummary = {
            branch: diff.branch,
            filesChanged: diff.summary.filesChanged,
            insertions: diff.summary.insertions,
            deletions: diff.summary.deletions,
            changedFiles: diff.changedFiles.slice(0, MAX_DIFF_SUMMARY_FILES),
          };
        } catch {
          diffSummary = null;
        }
        try {
          const proj = await this.options.storage.repos.projects.getById(mount.worktree.projectId);
          const baseRef = storedBrief?.baseBranch ?? proj?.defaultBranch ?? 'main';
          branchCommitSummary = await this.options.gitWorktree.getBranchCommitSummary(
            mount.worktree.path,
            baseRef,
          );
        } catch {
          branchCommitSummary = null;
        }

        return {
          id: mount.worktree.id,
          ...(mount.projectName ? { projectName: mount.projectName } : {}),
          path: mount.worktree.path,
          branch: mount.worktree.branch,
          origin: mount.worktree.origin,
          role: mount.role,
          prStatus: prMap[mount.worktree.id] ?? null,
          diffSummary,
          branchCommitSummary,
        };
      }),
    );

    const readOnlyPathSet = new Set<string>();
    for (const mount of detail.mounts) {
      if (mount.worktree.path) readOnlyPathSet.add(mount.worktree.path);
      const proj = await this.options.storage.repos.projects.getById(mount.worktree.projectId);
      if (proj?.rootPath) readOnlyPathSet.add(proj.rootPath);
    }

    const { messages } = await this.options.storage.repos.codeMessages.listByCodeSession(
      codeSessionId,
      { limit: 20 },
    );
    const nonEmpty = messages.filter((m) => m.contentMd.trim().length > 0);
    const recentMessages = nonEmpty.slice(-5).map((m) => ({
      authorKind: m.authorKind,
      authorId: m.authorId,
      contentMd: truncateLine(m.contentMd, 1200),
      createdAt: m.createdAt,
    }));

    const latest = nonEmpty[nonEmpty.length - 1];
    const lastMessageSummary = latest ? extractFinalTurnSummary(latest, 2000) || null : null;

    return {
      codeSession: detail.codeSession,
      mounts: detail.mounts,
      runtimeState: detail.runtimeState,
      pendingApprovalCount: detail.pendingApprovals.length,
      worktrees,
      pullRequestBindings: detail.pullRequestBindings,
      pinnedPullRequest: detail.pinnedPullRequest,
      primaryPullRequest: detail.primaryPullRequest,
      readOnlyPaths: Array.from(readOnlyPathSet),
      lastMessageSummary,
      recentMessages,
    };
  }

  public formatSnapshotForBot(snapshot: CodeSessionContextSnapshot): string {
    const cs = snapshot.codeSession;
    const lines: string[] = [
      `<code_session id="${cs.id}" title="${cs.title.replace(/"/g, "'")}" status="${cs.status}" runtime_state="${snapshot.runtimeState}">`,
    ];

    if (snapshot.worktrees.length > 0) {
      lines.push('Mounted Worktrees:');
      for (const wt of snapshot.worktrees) {
        const parts = [
          `- ${wt.projectName ? `${wt.projectName} ` : ''}(branch: ${wt.branch ?? 'HEAD'}, origin: ${wt.origin}, role: ${wt.role}, path: ${wt.path})`,
        ];
        if (wt.prStatus) {
          parts.push(
            `PR #${wt.prStatus.number} [${wt.prStatus.isDraft ? 'Draft' : wt.prStatus.state}] ${wt.prStatus.url}`,
          );
        }
        if (wt.diffSummary) {
          const d = wt.diffSummary;
          if (d.filesChanged > 0) {
            const fileSample =
              d.changedFiles.length > 0 ? ` — files: ${d.changedFiles.join(', ')}` : '';
            parts.push(
              `diff: ${d.filesChanged} files (+${d.insertions}/-${d.deletions})${fileSample}`,
            );
          } else {
            parts.push('diff: clean');
          }
        }
        lines.push(parts.join(' | '));
      }
    }

    if (snapshot.pendingApprovalCount > 0) {
      lines.push(`Pending Approvals: ${snapshot.pendingApprovalCount}`);
    }

    if (snapshot.recentMessages.length > 0) {
      lines.push('Recent messages (oldest to newest):');
      for (const msg of snapshot.recentMessages) {
        const who =
          msg.authorKind === 'human'
            ? 'Human'
            : msg.authorKind === 'provider'
              ? 'Coding Provider'
              : msg.authorKind === 'bot_reply'
                ? `Bot(${msg.authorId ?? 'bot'})`
                : msg.authorKind === 'system'
                  ? 'System'
                  : `BotPrompt(${msg.authorId ?? 'bot'})`;
        lines.push(`  [${who}]: ${msg.contentMd}`);
      }
    }

    lines.push('</code_session>');
    return lines.join('\n');
  }

  private makePoolKey(workspaceId: string, codeSessionId: string): string {
    return makeSessionKey(workspaceId, CODE_SESSION_POOL_BOT_ID, 'code_session', codeSessionId);
  }

  private computeMountFingerprint(
    writablePaths: string[],
    readOnlyPaths: string[],
    readOnlyExtraPaths: string[] = [],
    providerReadWritePaths: string[] = [],
  ): string {
    const safeReal = (p: string): string => {
      try {
        return resolveRealPathSafe(p);
      } catch {
        return path.resolve(p);
      }
    };
    const writable = writablePaths.map((p) => safeReal(p)).sort();
    const readOnly = readOnlyPaths.map((p) => safeReal(p)).sort();
    const extraReadOnly = readOnlyExtraPaths.map((p) => safeReal(p)).sort();
    const providerDirs = providerReadWritePaths.map((p) => safeReal(p)).sort();
    return JSON.stringify({
      epoch: this.warmSessionEpoch,
      writable,
      readOnly,
      extraReadOnly,
      providerDirs,
    });
  }

  private warmSessionEpoch = 0;

  public async invalidateWarmSessions(): Promise<void> {
    this.warmSessionEpoch += 1;
    const entries = this.sessionPool.listEntries();
    for (const entry of entries) {
      if (this.activeTurns.has(entry.contextId)) {
        continue;
      }
      await this.sessionPool.evict(entry.key);
      this.sessionMountFingerprint.delete(entry.contextId);
    }
  }

  private async resolveIsolator(workspaceId: string): Promise<ExecutionIsolator> {
    if (this.explicitIsolator) {
      return this.explicitIsolator;
    }
    const ws =
      (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
      (await this.options.storage.repos.workspaces.getDefault());
    return createExecutionIsolator(ws?.isolationGlobalEnabled ?? true);
  }

  private async hydrateMounts(codeSessionId: string): Promise<CodeSessionMountDetail[]> {
    const mounts = await this.options.storage.repos.codeSessions.listMounts(codeSessionId);
    const details: CodeSessionMountDetail[] = [];
    for (const mount of mounts) {
      const worktree = await this.options.storage.repos.worktrees.getById(mount.worktreeId);
      if (!worktree) continue;
      const project = await this.options.storage.repos.projects.getById(worktree.projectId);
      details.push({
        ...mount,
        worktree,
        ...(project ? { projectName: project.name } : {}),
      });
    }
    return details;
  }

  private async getPendingApprovalCount(
    workspaceId: string,
    codeSessionId: string,
  ): Promise<number> {
    const pending = await this.options.storage.repos.approvals.list(workspaceId, {
      status: 'pending',
      codeSessionId,
    });
    return pending.length;
  }

  private async broadcastUpdated(
    workspaceId: string,
    codeSession: CodeSession,
    opts?: { includeMounts?: boolean },
  ): Promise<void> {
    const [mounts, pendingApprovalCount, lastTurnStatus] = await Promise.all([
      opts?.includeMounts ? this.hydrateMounts(codeSession.id) : Promise.resolve(undefined),
      this.getPendingApprovalCount(workspaceId, codeSession.id),
      this.options.storage.repos.codeMessages.getLatestProviderStatus(codeSession.id),
    ]);
    this.options.wsHub.broadcast(workspaceId, 'code_session.updated', {
      codeSession,
      ...(mounts ? { mounts } : {}),
      runtimeState: this.getRuntimeState(codeSession.id),
      lastTurnStatus,
      pendingApprovalCount,
    });
  }

  private async getDefaultHeadRefName(
    mounts: readonly CodeSessionMountDetail[],
  ): Promise<string | null> {
    const defaultWorktree = selectDefaultWorktree(mounts);
    if (!defaultWorktree || !fs.existsSync(defaultWorktree.path)) {
      return null;
    }
    return this.options.gitWorktree.getCurrentBranch(defaultWorktree.path);
  }

  private async resolveDefaultHostForMounts(
    mounts: readonly CodeSessionMountDetail[],
  ): Promise<string> {
    const defaultWorktree = selectDefaultWorktree(mounts);
    if (!defaultWorktree || !fs.existsSync(defaultWorktree.path)) {
      return 'github.com';
    }
    const repoIdentity = await this.options.gitWorktree.resolveRepoIdentity(defaultWorktree.path);
    return repoIdentity?.host ?? 'github.com';
  }

  private async buildPullRequestAssociations(
    codeSessionId: string,
    mounts?: readonly CodeSessionMountDetail[],
  ): Promise<CodeSessionPullRequestsResponse> {
    const resolvedMounts = mounts ?? (await this.hydrateMounts(codeSessionId));
    const [records, pinnedPullRequest, defaultHeadRefName] = await Promise.all([
      this.options.storage.repos.pullRequestBindings.listByCodeSession(codeSessionId),
      this.options.storage.repos.pullRequestBindings.getPin(codeSessionId),
      this.getDefaultHeadRefName(resolvedMounts),
    ]);
    const pullRequestBindings = records.map(toPullRequestBinding);
    const primaryPullRequest = selectPrimaryPullRequest(
      pullRequestBindings,
      pinnedPullRequest,
      defaultHeadRefName,
    );
    return {
      pullRequestBindings,
      pinnedPullRequest,
      primaryPullRequest,
    };
  }

  private broadcastPullRequestsUpdated(
    workspaceId: string,
    codeSessionId: string,
    associations: CodeSessionPullRequestsResponse,
  ): void {
    this.options.wsHub.broadcast(workspaceId, 'code_session.pull_requests_updated', {
      codeSessionId,
      pullRequestBindings: associations.pullRequestBindings,
      pinnedPullRequest: associations.pinnedPullRequest,
      primaryPullRequest: associations.primaryPullRequest,
    });
  }

  private async recordPullRequestBinding(params: {
    workspaceId: string;
    codeSessionId: string;
    identity: PullRequestIdentity;
    prStatus: PullRequestStatus;
    origin: PullRequestBindingOrigin;
    clearUnbind: boolean;
    respectUnbind?: boolean;
  }): Promise<{ inserted: boolean; updated: boolean; skipped: boolean }> {
    const identity = normalizePullRequestIdentity(params.identity);
    const now = new Date().toISOString();
    const snapshot = toPullRequestSnapshotPatch(params.prStatus, now);

    return this.options.storage.transaction(async (repos) => {
      const repo = repos.pullRequestBindings;

      if (params.clearUnbind) {
        await repo.deleteUnbind(params.codeSessionId, identity);
      } else if (params.respectUnbind && (await repo.isUnbound(params.codeSessionId, identity))) {
        return { inserted: false, updated: false, skipped: true };
      }

      const existing = await repo.getByIdentity(params.codeSessionId, identity);
      if (existing) {
        await repo.updateSnapshot(params.codeSessionId, identity, snapshot);
        return { inserted: false, updated: true, skipped: false };
      }

      const insertRes = await repo.insertIfAbsent({
        id: `cspr_${crypto.randomUUID()}`,
        workspaceId: params.workspaceId,
        codeSessionId: params.codeSessionId,
        host: identity.host,
        owner: identity.owner,
        repo: identity.repo,
        number: identity.number,
        ...snapshot,
        origin: params.origin,
        createdAt: now,
      });
      if (!insertRes.inserted) {
        await repo.updateSnapshot(params.codeSessionId, identity, snapshot);
        return { inserted: false, updated: true, skipped: false };
      }
      return { inserted: true, updated: false, skipped: false };
    });
  }

  public async listCodeSessions(
    workspaceId: string,
    opts?: {
      status?: CodeSessionStatus | 'all';
      projectId?: string;
      linkedBotId?: string;
      createdByActorKind?: ActorKind;
    },
  ): Promise<CodeSessionSummary[]> {
    const [sessions, allWorkspaceSessions, allBindings, allPins, latestProviderStatuses] =
      await Promise.all([
        this.options.storage.repos.codeSessions.list(workspaceId, {
          status: opts?.status,
          projectId: opts?.projectId,
          linkedBotId: opts?.linkedBotId,
          createdByActorKind: opts?.createdByActorKind,
        }),
        this.options.storage.repos.codeSessions.list(workspaceId, { status: 'all' }),
        this.options.storage.repos.pullRequestBindings.listByWorkspace(workspaceId),
        this.options.storage.repos.pullRequestBindings.listPinsByWorkspace(workspaceId),
        this.options.storage.repos.codeMessages.getLatestProviderStatusesByWorkspace(workspaceId),
      ]);

    const bindingsBySession = new Map<string, PullRequestBinding[]>();
    for (const record of allBindings) {
      const list = bindingsBySession.get(record.codeSessionId) ?? [];
      list.push(toPullRequestBinding(record));
      bindingsBySession.set(record.codeSessionId, list);
    }

    const childrenByParent = new Map<string, string[]>();
    for (const s of allWorkspaceSessions) {
      if (!s.parentCodeSessionId) continue;
      const list = childrenByParent.get(s.parentCodeSessionId) ?? [];
      list.push(s.id);
      childrenByParent.set(s.parentCodeSessionId, list);
    }
    const collectDescendantBindings = (sessionId: string): PullRequestBinding[] => {
      const out: PullRequestBinding[] = [];
      const stack = [...(childrenByParent.get(sessionId) ?? [])];
      const visited = new Set<string>([sessionId]);
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        const bindings = bindingsBySession.get(cur);
        if (bindings && bindings.length > 0) {
          out.push(...bindings);
        }
        const kids = childrenByParent.get(cur);
        if (kids) {
          for (const k of kids) stack.push(k);
        }
      }
      return out;
    };

    return Promise.all(
      sessions.map(async (session) => {
        const [mounts, pendingApprovalCount] = await Promise.all([
          this.hydrateMounts(session.id),
          this.getPendingApprovalCount(workspaceId, session.id),
        ]);
        const defaultHeadRefName = await this.getDefaultHeadRefName(mounts);
        const pullRequestBindings = bindingsBySession.get(session.id) ?? [];
        const pinnedPullRequest = allPins[session.id] ?? null;
        const descendantBindings = collectDescendantBindings(session.id);
        const primaryPullRequest =
          descendantBindings.length > 0
            ? selectParentPrimaryPullRequest(
                pullRequestBindings,
                pinnedPullRequest,
                defaultHeadRefName,
                descendantBindings,
              )
            : selectPrimaryPullRequest(pullRequestBindings, pinnedPullRequest, defaultHeadRefName);
        return {
          ...session,
          mounts,
          runtimeState: this.getRuntimeState(session.id),
          lastTurnStatus: latestProviderStatuses[session.id] ?? null,
          pendingApprovalCount,
          pullRequestBindings,
          pinnedPullRequest,
          primaryPullRequest,
        };
      }),
    );
  }

  public async getCodeSession(
    workspaceId: string,
    codeSessionId: string,
  ): Promise<GetCodeSessionResponse | null> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      return null;
    }
    const [mounts, pendingApprovals, lastTurnStatus, subtree] = await Promise.all([
      this.hydrateMounts(codeSession.id),
      this.options.storage.repos.approvals.list(workspaceId, {
        status: 'pending',
        codeSessionId: codeSession.id,
      }),
      this.options.storage.repos.codeMessages.getLatestProviderStatus(codeSession.id),
      this.options.storage.repos.codeSessions.listSubtree(codeSession.id, {
        includeArchived: true,
      }),
    ]);
    const associations = await this.buildPullRequestAssociations(codeSession.id, mounts);
    let primaryPullRequest = associations.primaryPullRequest;
    const descendants = subtree.filter((s) => s.id !== codeSession.id);
    if (descendants.length > 0) {
      const descBindingLists = await Promise.all(
        descendants.map((d) =>
          this.options.storage.repos.pullRequestBindings.listByCodeSession(d.id),
        ),
      );
      const descendantBindings = descBindingLists.flat().map(toPullRequestBinding);
      if (descendantBindings.length > 0) {
        const defaultHeadRefName = await this.getDefaultHeadRefName(mounts);
        primaryPullRequest = selectParentPrimaryPullRequest(
          associations.pullRequestBindings,
          associations.pinnedPullRequest,
          defaultHeadRefName,
          descendantBindings,
        );
      }
    }
    return {
      codeSession,
      mounts,
      runtimeState: this.getRuntimeState(codeSession.id),
      lastTurnStatus,
      pendingApprovals,
      ...associations,
      primaryPullRequest,
    };
  }

  public async getCodeSessionTree(
    workspaceId: string,
    codeSessionId: string,
    opts?: { includeArchived?: boolean },
  ): Promise<GetCodeSessionTreeResponse | null> {
    const session = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!session || session.workspaceId !== workspaceId) {
      return null;
    }
    const rootSession =
      (await this.options.storage.repos.codeSessions.getRoot(session.id)) ?? session;
    const subtree = await this.options.storage.repos.codeSessions.listSubtree(rootSession.id, {
      includeArchived: Boolean(opts?.includeArchived),
    });
    const summaries = await this.listCodeSessions(workspaceId, {
      status: opts?.includeArchived ? 'all' : 'active',
    });
    const summaryById = new Map(summaries.map((item) => [item.id, item]));
    const bindingsBySession = new Map<string, PullRequestBinding[]>();
    for (const summary of summaries) {
      bindingsBySession.set(summary.id, summary.pullRequestBindings);
    }

    const buildNode = (nodeSession: CodeSession): CodeSessionTreeNode => {
      const summary = summaryById.get(nodeSession.id);
      const children = subtree
        .filter((candidate) => candidate.parentCodeSessionId === nodeSession.id)
        .map((child) => buildNode(child));
      const descendantPullRequestBindings = children.flatMap((child) => [
        ...child.pullRequestBindings,
        ...child.descendantPullRequestBindings,
      ]);
      const base: CodeSessionSummary = summary ?? {
        ...nodeSession,
        mounts: [],
        runtimeState: this.getRuntimeState(nodeSession.id),
        lastTurnStatus: null,
        pendingApprovalCount: 0,
        pullRequestBindings: bindingsBySession.get(nodeSession.id) ?? [],
        pinnedPullRequest: null,
        primaryPullRequest: null,
      };
      const primaryPullRequest =
        children.length > 0
          ? selectParentPrimaryPullRequest(
              base.pullRequestBindings,
              base.pinnedPullRequest,
              base.mounts.find((mount) => mount.worktree.origin === 'managed')?.worktree.branch ??
                null,
              descendantPullRequestBindings,
            )
          : base.primaryPullRequest;
      return {
        ...base,
        primaryPullRequest,
        children,
        descendantPullRequestBindings,
      };
    };

    return { root: buildNode(rootSession) };
  }

  private async ensurePrimaryWorktreeForProject(
    workspaceId: string,
    project: Project,
  ): Promise<Worktree> {
    if (project.primaryWorktreeId) {
      const primary = await this.options.storage.repos.worktrees.getById(project.primaryWorktreeId);
      if (primary && primary.workspaceId === workspaceId) {
        return primary;
      }
    }
    const existingList = await this.options.storage.repos.worktrees.listByProject(project.id);
    const byPath = existingList.find((wt) => wt.path === project.rootPath);
    if (byPath) return byPath;
    if (existingList[0]) return existingList[0];

    const created = await this.options.storage.repos.worktrees.upsert({
      id: `wt_${crypto.randomUUID()}`,
      workspaceId,
      projectId: project.id,
      origin: 'mounted',
      path: project.rootPath,
      branch: project.defaultBranch,
      createdByCodeSessionId: null,
      createdAt: new Date().toISOString(),
    });
    return created;
  }

  public async createCodeSession(
    workspaceId: string,
    input: CreateCodeSessionInput,
    opts?: {
      actorKind?: 'human' | 'bot' | 'harness';
      actorId?: string | null;
      linkedBotId?: string | null;
      linkedConversationId?: string | null;
      externalCwd?: string | null;
      externalCwdSubdir?: string | null;
      mountRole?: 'writer' | 'reader';
      readOnly?: boolean;
      allowCodeLooseForHarness?: boolean;
      approvalTimeoutMs?: number | null;
      failFastOnWriterLockConflict?: boolean;
      beforeLaunchTurn?: (info: {
        codeSessionId: string;
        turnId: string;
        messageId: string;
      }) => void | Promise<void>;
    },
  ): Promise<CreateCodeSessionResponse> {
    const project = input.projectId
      ? await this.options.storage.repos.projects.getById(input.projectId)
      : null;
    if (input.projectId && (!project || project.workspaceId !== workspaceId)) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Project not found: ${input.projectId}`);
    }
    if (!project && !input.worktreeId && (input.baseBranch || input.branch)) {
      throw new CodeSessionError(400, 'INVALID_STATE', 'baseBranch and branch require a projectId');
    }

    const requestedLinkedConvId =
      opts?.linkedConversationId !== undefined
        ? opts.linkedConversationId
        : (input.linkedConversationId ?? null);
    if (requestedLinkedConvId) {
      const linkedConv =
        await this.options.storage.repos.conversations.getById(requestedLinkedConvId);
      if (!linkedConv || linkedConv.workspaceId !== workspaceId) {
        throw new CodeSessionError(
          404,
          'NOT_FOUND',
          `Conversation not found: ${requestedLinkedConvId}`,
        );
      }
    }

    let profile: ProviderProfile | null;
    if (input.providerProfileId) {
      profile = await this.options.storage.repos.providerProfiles.getById(input.providerProfileId);
      if (!profile || profile.workspaceId !== workspaceId) {
        throw new CodeSessionError(
          404,
          'NOT_FOUND',
          `Provider profile not found: ${input.providerProfileId}`,
        );
      }
    } else {
      const profiles = await this.options.storage.repos.providerProfiles.list(workspaceId);
      profile = profiles[0] ?? null;
      if (!profile) {
        throw new CodeSessionError(404, 'NOT_FOUND', 'No Provider Profile configured');
      }
    }

    const driver = this.options.runtime.getDriver(profile.driverId);
    if (!driver) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Driver not found: ${profile.driverId}`);
    }

    const actorKind = opts?.actorKind ?? 'human';
    if (
      input.autonomyPolicy === 'code_loose' &&
      actorKind !== 'human' &&
      !(actorKind === 'harness' && opts?.allowCodeLooseForHarness)
    ) {
      throw new CodeSessionError(
        403,
        'FORBIDDEN',
        'Only human actors may enable code_loose Autonomy Policy',
      );
    }
    if (input.codeMode === 'on' && !profile.capabilities.supportsCodeMode) {
      throw new CodeSessionError(
        400,
        'UNSUPPORTED_CODE_MODE',
        `Provider profile "${profile.name}" does not support Code Mode`,
      );
    }
    const initialCodeMode = profile.capabilities.supportsCodeMode
      ? (input.codeMode ?? 'off')
      : 'unsupported';

    const requestedAttachmentIds = input.attachmentIds ?? [];
    const now = new Date().toISOString();
    let validatedDraftAttachments: StoredAttachment[] = [];
    if (requestedAttachmentIds.length > 0) {
      if (!input.attachmentDraftId) {
        throw new CodeSessionError(
          400,
          'INVALID_ATTACHMENT',
          'attachmentDraftId is required when creating a Code Session with Attachments',
        );
      }
      const validation = await this.options.storage.repos.attachments.validateStagedForCodeSession({
        workspaceId,
        draftKey: input.attachmentDraftId,
        attachmentIds: requestedAttachmentIds,
        nowIso: now,
      });
      if (!validation.ok) {
        throw new CodeSessionError(validation.status, 'INVALID_ATTACHMENT', validation.error);
      }
      validatedDraftAttachments = validation.attachments;
    }

    const title =
      input.title?.trim() ||
      deriveTitleFromPrompt(input.prompt, validatedDraftAttachments[0]?.filename);
    const slug = deriveCodeSessionSlug(title);
    const codeSessionId = `cs_${crypto.randomUUID()}`;

    let initialWorktree: Worktree | null = null;
    if (input.worktreeId) {
      const wt = await this.options.storage.repos.worktrees.getById(input.worktreeId);
      if (!wt || wt.workspaceId !== workspaceId) {
        throw new CodeSessionError(404, 'NOT_FOUND', `Worktree not found: ${input.worktreeId}`);
      }
      initialWorktree = wt;
    } else if (project && input.createWorktree === false) {
      initialWorktree = await this.ensurePrimaryWorktreeForProject(workspaceId, project);
    } else if (project) {
      const requestedBranch = input.branch?.trim();
      const existingWorktrees = requestedBranch
        ? await this.options.gitWorktree.listGitWorktrees(project.rootPath)
        : [];
      if (requestedBranch) {
        const checkedOut = existingWorktrees.find((wt) => wt.branch === requestedBranch);
        if (checkedOut) {
          throw new CodeSessionError(
            409,
            'BRANCH_CHECKED_OUT',
            `Branch ${requestedBranch} is already checked out in another Worktree`,
          );
        }
      }

      const created = await this.options.gitWorktree.createManagedWorktree({
        project,
        appInternalRoot: this.appInternalRoot,
        baseBranch: input.baseBranch,
        explicitBranch: input.branch,
      });
      if (created.reusedExisting) {
        throw new CodeSessionError(
          409,
          'BRANCH_CHECKED_OUT',
          `Branch ${created.branch} is already checked out in another Worktree`,
        );
      }
      const reusedCheckout = existingWorktrees.find(
        (wt) => wt.branch === created.branch || wt.path === created.path,
      );
      if (reusedCheckout) {
        throw new CodeSessionError(
          409,
          'BRANCH_CHECKED_OUT',
          `Branch ${created.branch} is already checked out in another Worktree`,
        );
      }
      const existingByPath = await this.options.storage.repos.worktrees.getByPath(
        workspaceId,
        created.path,
      );
      // Persist session row first only when setting FK createdByCodeSessionId
      initialWorktree =
        existingByPath ??
        ({
          id: `wt_${crypto.randomUUID()}`,
          workspaceId,
          projectId: project.id,
          origin: 'managed',
          path: created.path,
          branch: created.branch,
          createdByCodeSessionId: codeSessionId,
          createdAt: now,
        } satisfies Worktree);
    } else if (!opts?.externalCwd) {
      await fs.promises.mkdir(this.getAgentScratchDir(codeSessionId), { recursive: true });
    }

    let resolvedExternalCwd: string | null = opts?.externalCwd ?? null;
    if (opts?.externalCwdSubdir && initialWorktree) {
      const candidateSubdir = path.join(initialWorktree.path, opts.externalCwdSubdir);
      try {
        const subStat = await fs.promises.stat(candidateSubdir);
        if (subStat.isDirectory()) {
          resolvedExternalCwd = await fs.promises.realpath(candidateSubdir);
        }
      } catch {
        resolvedExternalCwd = null;
      }
    }

    const wsForSafety =
      (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
      (await this.options.storage.repos.workspaces.getDefault());
    const safetyOpts = {
      appInternalRoot: this.appInternalRoot,
      workspaceRoot: wsForSafety?.rootPath,
    };
    if (resolvedExternalCwd) {
      const cwdCheck = checkSandboxRootSafety(resolvedExternalCwd, {
        ...safetyOpts,
        allowManagedAppInternalSubdirs: Boolean(initialWorktree),
      });
      if (!cwdCheck.safe) {
        throw new CodeSessionError(400, 'INVALID_CWD', cwdCheck.reason);
      }
    }
    if (initialWorktree) {
      const wtCheck = checkSandboxRootSafety(initialWorktree.path, {
        ...safetyOpts,
        allowManagedAppInternalSubdirs: true,
      });
      if (!wtCheck.safe) {
        throw new CodeSessionError(400, 'INVALID_CWD', wtCheck.reason);
      }
    }

    const desiredMountRole = opts?.mountRole ?? 'writer';
    const isReadOnly = opts?.readOnly ?? desiredMountRole === 'reader';

    const codeSession: CodeSession = {
      id: codeSessionId,
      workspaceId,
      parentCodeSessionId: null,
      title,
      slug,
      lifecycle: 'collaborative',
      providerProfileId: profile.id,
      model: input.model !== undefined ? input.model : (profile.defaultModel ?? null),
      effort: input.effort !== undefined ? input.effort : (profile.defaultReasoningLevel ?? null),
      autonomyPolicy: input.autonomyPolicy ?? 'code_default',
      codeMode: initialCodeMode,
      status: 'active',
      briefJson: null,
      linkedConversationId: requestedLinkedConvId,
      linkedBotId: opts?.linkedBotId ?? null,
      approvalRules: [],
      createdByActorKind: actorKind,
      createdByActorId: opts?.actorId ?? null,
      externalCwd: resolvedExternalCwd,
      readOnly: isReadOnly,
      createdAt: now,
      updatedAt: now,
    };

    if (opts?.failFastOnWriterLockConflict && initialWorktree && desiredMountRole === 'writer') {
      try {
        await this.options.storage.transaction(async (repos) => {
          const persistedWt = await repos.worktrees.getById(initialWorktree!.id);
          if (persistedWt) {
            const existingMounts = await repos.codeSessions.listMountsByWorktree(
              initialWorktree!.id,
            );
            const writerMount = existingMounts.find((m) => m.role === 'writer');
            if (writerMount) {
              const locker = await repos.codeSessions.getById(writerMount.codeSessionId);
              throw new CodeSessionError(
                409,
                'WORKTREE_LOCKED',
                `Worktree is currently locked for writing by "${locker?.title ?? writerMount.codeSessionId}"`,
                {
                  worktreeId: initialWorktree!.id,
                  lockedByCodeSessionId: writerMount.codeSessionId,
                  lockingCodeSessionId: writerMount.codeSessionId,
                  lockedByTitle: locker?.title ?? writerMount.codeSessionId,
                },
              );
            }
          }
          await repos.codeSessions.upsert(codeSession);
          if (!persistedWt) {
            initialWorktree = await repos.worktrees.upsert(initialWorktree!);
          }
          await repos.codeSessions.upsertMount({
            workspaceId,
            codeSessionId: codeSession.id,
            worktreeId: initialWorktree!.id,
            role: 'writer',
            mountedAt: now,
          });
        });
      } catch (err) {
        if (isWriterMountUniqueConstraintError(err)) {
          await this.throwWorktreeLockedForWorktrees([initialWorktree.id]);
        }
        throw err;
      }
    } else {
      await this.options.storage.repos.codeSessions.upsert(codeSession);

      if (initialWorktree) {
        // Ensure managed worktree row exists (upsert after codeSession row for FK safety)
        const persistedWt = await this.options.storage.repos.worktrees.getById(initialWorktree.id);
        if (!persistedWt) {
          initialWorktree = await this.options.storage.repos.worktrees.upsert(initialWorktree);
        }

        const mount: CodeSessionMount = {
          workspaceId,
          codeSessionId: codeSession.id,
          worktreeId: initialWorktree.id,
          role: 'reader',
          mountedAt: now,
        };
        await this.options.storage.repos.codeSessions.upsertMount(mount);
      }
    }

    const mounts = await this.hydrateMounts(codeSession.id);
    this.options.wsHub.broadcast(workspaceId, 'code_session.created', {
      codeSession,
      mounts,
    });

    const attachmentRelativePathsById: Record<string, string> = {};
    if (validatedDraftAttachments.length > 0) {
      const ws =
        (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
        (await this.options.storage.repos.workspaces.getDefault());
      if (ws?.rootPath) {
        for (const att of validatedDraftAttachments) {
          const sourceAbs = path.resolve(ws.rootPath, att.relativePath);
          const target = resolveCodeSessionAttachmentPath(
            ws.rootPath,
            codeSession.id,
            att.id,
            att.filename,
          );
          await fs.promises.mkdir(path.dirname(target.absolutePath), { recursive: true });
          try {
            await fs.promises.rename(sourceAbs, target.absolutePath);
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === 'EXDEV') {
              await fs.promises.copyFile(sourceAbs, target.absolutePath);
              await fs.promises.unlink(sourceAbs).catch(() => undefined);
            } else {
              throw err;
            }
          }
          await fs.promises
            .rm(path.dirname(sourceAbs), { recursive: true, force: true })
            .catch(() => undefined);
          attachmentRelativePathsById[att.id] = target.relativePath;
        }
      }
    }

    // Trigger opening turn; if locked by another session, throws 409 leaving session created with 'reader' mount.
    const openingWriteWorktreeIds =
      initialWorktree && desiredMountRole === 'writer' ? [initialWorktree.id] : [];
    const openingAuthorKind: 'human' | 'bot' = actorKind === 'bot' ? 'bot' : 'human';
    const openingInitiator: CodeSessionTurnInitiator =
      actorKind === 'harness' ? 'harness' : actorKind === 'bot' ? 'bot' : 'human';
    const sent = await this.sendMessage(
      workspaceId,
      codeSession.id,
      {
        contentMd: input.prompt,
        attachmentIds: requestedAttachmentIds,
        writeWorktreeIds: openingWriteWorktreeIds,
      },
      {
        authorKind: openingAuthorKind,
        authorId: opts?.actorId ?? null,
        initiator: openingInitiator,
        ...(opts?.approvalTimeoutMs !== undefined
          ? { approvalTimeoutMs: opts.approvalTimeoutMs }
          : {}),
        ...(opts?.beforeLaunchTurn ? { beforeLaunchTurn: opts.beforeLaunchTurn } : {}),
        ...(input.attachmentDraftId ? { draftKey: input.attachmentDraftId } : {}),
        ...(Object.keys(attachmentRelativePathsById).length > 0
          ? { attachmentRelativePathsById }
          : {}),
      },
    );

    return {
      codeSession,
      mounts,
      userMessage: sent.message,
      turnId: sent.turnId,
      ...(sent.botReplyMessages ? { botReplyMessages: sent.botReplyMessages } : {}),
    };
  }

  public async updateCodeSession(
    workspaceId: string,
    codeSessionId: string,
    patch: UpdateCodeSessionInput,
  ): Promise<UpdateCodeSessionResponse> {
    const existing = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!existing || existing.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }

    const nextProfileId = patch.providerProfileId ?? existing.providerProfileId;
    const profileChanged = nextProfileId !== existing.providerProfileId;

    const targetProfile = await this.options.storage.repos.providerProfiles.getById(nextProfileId);
    if (!targetProfile || targetProfile.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Provider profile not found: ${nextProfileId}`);
    }

    let nextCodeMode = patch.codeMode ?? existing.codeMode;
    if (patch.codeMode === 'on' && !targetProfile.capabilities.supportsCodeMode) {
      throw new CodeSessionError(
        400,
        'UNSUPPORTED_CODE_MODE',
        `Provider profile "${targetProfile.name}" does not support Code Mode`,
      );
    }
    if (profileChanged) {
      if (!targetProfile.capabilities.supportsCodeMode) {
        nextCodeMode = 'unsupported';
      } else if (nextCodeMode === 'unsupported') {
        nextCodeMode = 'off';
      }
    }

    const nextModel =
      patch.model !== undefined
        ? patch.model
        : profileChanged
          ? (targetProfile.defaultModel ?? null)
          : existing.model;
    const nextEffort =
      patch.effort !== undefined
        ? patch.effort
        : profileChanged
          ? (targetProfile.defaultReasoningLevel ?? null)
          : existing.effort;

    const nextTitle = patch.title?.trim() || existing.title;
    const nextAutonomyPolicy = patch.autonomyPolicy ?? existing.autonomyPolicy;
    const nextLinkedConversationId =
      patch.linkedConversationId === null ? null : existing.linkedConversationId;

    const nonUnlinkChanged =
      nextTitle !== existing.title ||
      nextProfileId !== existing.providerProfileId ||
      nextModel !== existing.model ||
      nextEffort !== existing.effort ||
      nextAutonomyPolicy !== existing.autonomyPolicy ||
      nextCodeMode !== existing.codeMode;
    const unlinkChanged = nextLinkedConversationId !== existing.linkedConversationId;

    const updated: CodeSession = {
      ...existing,
      title: nextTitle,
      providerProfileId: nextProfileId,
      model: nextModel,
      effort: nextEffort,
      autonomyPolicy: nextAutonomyPolicy,
      codeMode: nextCodeMode,
      linkedConversationId: nextLinkedConversationId,
      updatedAt: nonUnlinkChanged ? new Date().toISOString() : existing.updatedAt,
    };

    const saved =
      nonUnlinkChanged || unlinkChanged
        ? await this.options.storage.repos.codeSessions.upsert(updated)
        : existing;
    let handoffTriggered = false;

    if (profileChanged) {
      handoffTriggered = true;
      const fromProfile = await this.options.storage.repos.providerProfiles.getById(
        existing.providerProfileId,
      );
      if (!this.activeTurns.has(codeSessionId)) {
        const poolKey = this.makePoolKey(workspaceId, codeSessionId);
        await this.sessionPool.evict(poolKey);
        this.sessionMountFingerprint.delete(codeSessionId);
      }

      const pointer = await this.options.storage.repos.sessions.getByKey(
        workspaceId,
        null,
        'code_session',
        codeSessionId,
      );
      if (pointer) {
        await this.options.storage.repos.sessions.upsert({
          ...pointer,
          acpSessionId: null,
          state: 'parked',
        });
      }

      this.pendingHandoffs.set(codeSessionId, {
        fromProviderProfileId: existing.providerProfileId,
        fromProviderProfileName: fromProfile?.name ?? null,
        alreadyBroadcast: true,
      });

      this.options.wsHub.broadcast(workspaceId, 'code_session.handoff', {
        codeSessionId,
        fromProviderProfileId: existing.providerProfileId,
        toProviderProfileId: targetProfile.id,
        toProviderProfileName: targetProfile.name,
      });
    } else if (!this.activeTurns.has(codeSessionId)) {
      const poolKey = this.makePoolKey(workspaceId, codeSessionId);
      const warmEntry = this.sessionPool.get(poolKey);
      if (warmEntry && !warmEntry.busy) {
        if (patch.model !== undefined && patch.model && warmEntry.handle.setModel) {
          await warmEntry.handle.setModel(patch.model).catch(() => false);
        }
        if (patch.effort !== undefined && patch.effort && warmEntry.handle.setReasoningLevel) {
          await warmEntry.handle.setReasoningLevel(patch.effort).catch(() => false);
        }
        if (
          patch.autonomyPolicy !== undefined &&
          patch.autonomyPolicy !== existing.autonomyPolicy &&
          warmEntry.handle.setPermissionMode
        ) {
          await warmEntry.handle
            .setPermissionMode(autonomyPolicyToAcpPermissionMode(saved.autonomyPolicy))
            .catch(() => false);
        }
      }
    }

    await this.broadcastUpdated(workspaceId, saved);
    return { codeSession: saved, handoffTriggered };
  }

  public async sendMessage(
    workspaceId: string,
    codeSessionId: string,
    input: SendCodeMessageInput,
    opts?: {
      authorKind?: 'human' | 'bot';
      authorId?: string | null;
      initiator?: CodeSessionTurnInitiator;
      approvalTimeoutMs?: number | null;
      sessionPatch?: Pick<UpdateCodeSessionInput, 'model' | 'effort' | 'autonomyPolicy'>;
      beforeLaunchTurn?: (info: {
        codeSessionId: string;
        turnId: string;
        messageId: string;
      }) => void | Promise<void>;
      draftKey?: string;
      attachmentRelativePathsById?: Record<string, string>;
    },
  ): Promise<SendCodeMessageResponse> {
    if (this.activeTurns.has(codeSessionId) || this.startingTurns.has(codeSessionId)) {
      throw new CodeSessionError(
        409,
        'TURN_RUNNING',
        'A turn is already running for this Code Session',
      );
    }
    this.startingTurns.add(codeSessionId);

    try {
      const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
      if (!codeSession || codeSession.workspaceId !== workspaceId) {
        throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
      }
      if (codeSession.status === 'archived') {
        throw new CodeSessionError(
          409,
          'ARCHIVED',
          'Cannot send a message to an archived Code Session. Reopen it first.',
        );
      }
      if (this.activeTurns.has(codeSessionId)) {
        throw new CodeSessionError(
          409,
          'TURN_RUNNING',
          'A turn is already running for this Code Session',
        );
      }

      const attachmentIds = input.attachmentIds ?? [];
      if (attachmentIds.length > 0) {
        const validation =
          await this.options.storage.repos.attachments.validateStagedForCodeSession({
            workspaceId,
            codeSessionId: opts?.draftKey ? null : codeSessionId,
            draftKey: opts?.draftKey ?? null,
            attachmentIds,
            nowIso: new Date().toISOString(),
          });
        if (!validation.ok) {
          throw new CodeSessionError(validation.status, 'INVALID_ATTACHMENT', validation.error);
        }
      }

      // Human @bot mentions inside an active Code Session route to mentioned Workspace Bot(s)
      // in their own Bot sandboxes without locking Worktrees or waking the coding provider.
      const effectiveAuthorKind = opts?.authorKind ?? 'human';
      const effectiveInitiator: CodeSessionTurnInitiator =
        opts?.initiator ?? (effectiveAuthorKind === 'bot' ? 'bot' : 'human');
      if (effectiveInitiator === 'human') {
        await this.tree.resetUnattendedCount(codeSessionId);
        const refreshed = await this.options.storage.repos.codeSessions.getById(codeSessionId);
        if (refreshed) {
          Object.assign(codeSession, refreshed);
        }
      }
      if (effectiveInitiator === 'human' && this.botConsultRunner) {
        const parsedMentions = parseBotMentions(input.contentMd);
        if (parsedMentions.mentions.length > 0) {
          const allBots = await this.options.storage.repos.bots.list(workspaceId);
          const bySlug = new Map(allBots.map((b) => [b.slug.toLowerCase(), b]));
          const matchedBots: Bot[] = [];
          for (const slug of parsedMentions.mentions) {
            const found = bySlug.get(slug.toLowerCase());
            if (found) matchedBots.push(found);
          }
          if (matchedBots.length > 0) {
            return this.launchBotConsultTurn({
              workspaceId,
              codeSession,
              contentMd: input.contentMd,
              attachmentIds,
              draftKey: opts?.draftKey,
              attachmentRelativePathsById: opts?.attachmentRelativePathsById,
              authorId: opts?.authorId ?? null,
              bots: matchedBots,
            });
          }
        }
      }

      const mounts = await this.options.storage.repos.codeSessions.listMounts(codeSessionId);
      const mountedIds = new Set(mounts.map((m) => m.worktreeId));

      let targetWriteIds: string[];
      if (input.writeWorktreeIds !== undefined) {
        for (const wtId of input.writeWorktreeIds) {
          if (!mountedIds.has(wtId)) {
            throw new CodeSessionError(
              400,
              'INVALID_MOUNT',
              `Worktree "${wtId}" is not mounted on Code Session "${codeSessionId}"`,
            );
          }
        }
        targetWriteIds = [...new Set(input.writeWorktreeIds)];
      } else if (codeSession.readOnly) {
        targetWriteIds = [];
      } else {
        targetWriteIds = mounts.map((m) => m.worktreeId);
      }

      let lockResult;
      try {
        lockResult = await this.options.storage.repos.codeSessions.claimWriterLocks(
          codeSessionId,
          targetWriteIds,
        );
      } catch (err) {
        if (isWriterMountUniqueConstraintError(err)) {
          await this.throwWorktreeLockedForWorktrees(targetWriteIds);
        }
        throw err;
      }
      if (!lockResult.ok) {
        throw new CodeSessionError(
          409,
          'WORKTREE_LOCKED',
          `Worktree is currently locked for writing by "${lockResult.conflict.lockedByTitle}"`,
          {
            worktreeId: lockResult.conflict.worktreeId,
            lockedByCodeSessionId: lockResult.conflict.lockedByCodeSessionId,
            lockingCodeSessionId: lockResult.conflict.lockedByCodeSessionId,
            lockedByTitle: lockResult.conflict.lockedByTitle,
          },
        );
      }

      let turnLaunched = false;
      try {
        if (
          opts?.sessionPatch &&
          (opts.sessionPatch.model !== undefined ||
            opts.sessionPatch.effort !== undefined ||
            (opts.sessionPatch.autonomyPolicy !== undefined &&
              opts.sessionPatch.autonomyPolicy !== codeSession.autonomyPolicy))
        ) {
          const updatedPatch = await this.updateCodeSession(
            workspaceId,
            codeSessionId,
            opts.sessionPatch,
          );
          Object.assign(codeSession, updatedPatch.codeSession);
        }

        const initiator: CodeSessionTurnInitiator = effectiveInitiator;
        await this.options.storage.repos.codeSessions.setLastTurnInitiator(
          codeSessionId,
          initiator,
        );
        codeSession.lastTurnInitiator = initiator;
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        let userMessage: CodeMessage = {
          id: `cmsg_${crypto.randomUUID()}`,
          workspaceId,
          codeSessionId,
          counterpartCodeSessionId: null,
          authorKind: opts?.authorKind ?? 'human',
          authorId: opts?.authorId ?? null,
          turnId: null,
          status: 'completed',
          contentMd: input.contentMd,
          blocks: [],
          attachments: [],
          createdAt: nowIso,
        };
        await this.options.storage.repos.codeMessages.upsert(userMessage);
        if (attachmentIds.length > 0) {
          const bound = await this.options.storage.repos.attachments.bindToCodeMessage({
            workspaceId,
            codeSessionId,
            codeMessageId: userMessage.id,
            attachmentIds,
            nowIso,
            draftKey: opts?.draftKey ?? null,
            relativePathsById: opts?.attachmentRelativePathsById,
          });
          if (!bound.ok) {
            throw new CodeSessionError(bound.status, 'INVALID_ATTACHMENT', bound.error);
          }
          userMessage = { ...userMessage, attachments: bound.attachments };
        }
        this.options.wsHub.broadcast(workspaceId, 'code_session.message_created', {
          codeSessionId,
          message: userMessage,
        });

        const turnId = `cturn_${crypto.randomUUID()}`;
        const providerMessage: CodeMessage = {
          id: `cmsg_${crypto.randomUUID()}`,
          workspaceId,
          codeSessionId,
          counterpartCodeSessionId: null,
          authorKind: 'provider',
          authorId: null,
          turnId,
          status: 'streaming',
          contentMd: '',
          blocks: [],
          createdAt: new Date(nowMs + 1).toISOString(),
        };
        await this.options.storage.repos.codeMessages.upsert(providerMessage);

        let resolveSettled = () => {};
        const settledPromise = new Promise<void>((resolve) => {
          resolveSettled = resolve;
        });

        const activeTurn: ActiveCodeTurn = {
          turnId,
          codeSessionId,
          workspaceId,
          messageId: providerMessage.id,
          sessionKey: this.makePoolKey(workspaceId, codeSessionId),
          handle: null,
          approvalTimeoutMs: opts?.approvalTimeoutMs ?? null,
          cancelled: false,
          sawPrTriggerCommand: false,
          settledPromise,
          resolveSettled,
        };

        this.activeTurns.set(codeSessionId, activeTurn);
        this.runtimeStates.set(codeSessionId, 'running');

        const updatedSession = await this.options.storage.repos.codeSessions.upsert({
          ...codeSession,
          updatedAt: new Date(nowMs + 1).toISOString(),
        });
        await this.broadcastUpdated(workspaceId, updatedSession, { includeMounts: true });

        if (opts?.beforeLaunchTurn) {
          await opts.beforeLaunchTurn({
            codeSessionId,
            turnId,
            messageId: providerMessage.id,
          });
        }

        turnLaunched = true;
        void this.runTurnInBackground({
          activeTurn,
          codeSession: updatedSession,
          userMessage,
          providerMessage,
          writeWorktreeIdSet: new Set(targetWriteIds),
        });

        return {
          message: { ...userMessage, attachments: userMessage.attachments ?? [] },
          turnId,
        };
      } catch (err) {
        if (!turnLaunched) {
          this.activeTurns.delete(codeSessionId);
          this.runtimeStates.set(codeSessionId, 'idle');
          await this.options.storage.repos.codeSessions
            .releaseWriterLocks(codeSessionId)
            .catch(() => undefined);
        }
        throw err;
      }
    } finally {
      this.startingTurns.delete(codeSessionId);
    }
  }

  public async startTurnWithExistingMessage(
    workspaceId: string,
    codeSessionId: string,
    message: CodeMessage,
    opts?: { initiator?: CodeSessionTurnInitiator; preserveInitiator?: boolean },
  ): Promise<{ turnId: string }> {
    if (this.activeTurns.has(codeSessionId) || this.startingTurns.has(codeSessionId)) {
      throw new CodeSessionError(
        409,
        'TURN_RUNNING',
        'A turn is already running for this Code Session',
      );
    }
    this.startingTurns.add(codeSessionId);
    try {
      const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
      if (!codeSession || codeSession.workspaceId !== workspaceId) {
        throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
      }
      if (codeSession.status === 'archived') {
        throw new CodeSessionError(
          409,
          'ARCHIVED',
          'Cannot send a message to an archived Code Session. Reopen it first.',
        );
      }

      const existing = await this.options.storage.repos.codeMessages.getById(message.id);
      if (!existing) {
        await this.options.storage.repos.codeMessages.upsert(message);
      }

      const mounts = await this.options.storage.repos.codeSessions.listMounts(codeSessionId);
      const targetWriteIds = codeSession.readOnly ? [] : mounts.map((m) => m.worktreeId);
      let lockResult;
      try {
        lockResult = await this.options.storage.repos.codeSessions.claimWriterLocks(
          codeSessionId,
          targetWriteIds,
        );
      } catch (err) {
        if (isWriterMountUniqueConstraintError(err)) {
          await this.throwWorktreeLockedForWorktrees(targetWriteIds);
        }
        throw err;
      }
      if (!lockResult.ok) {
        throw new CodeSessionError(
          409,
          'WORKTREE_LOCKED',
          `Worktree is currently locked for writing by "${lockResult.conflict.lockedByTitle}"`,
          {
            worktreeId: lockResult.conflict.worktreeId,
            lockedByCodeSessionId: lockResult.conflict.lockedByCodeSessionId,
            lockingCodeSessionId: lockResult.conflict.lockedByCodeSessionId,
            lockedByTitle: lockResult.conflict.lockedByTitle,
          },
        );
      }

      let turnLaunched = false;
      try {
        if (!opts?.preserveInitiator) {
          const initiator = opts?.initiator ?? 'parent';
          await this.options.storage.repos.codeSessions.setLastTurnInitiator(
            codeSessionId,
            initiator,
          );
          codeSession.lastTurnInitiator = initiator;
        }
        const nowMs = Date.now();
        const turnId = `cturn_${crypto.randomUUID()}`;
        const providerMessage: CodeMessage = {
          id: `cmsg_${crypto.randomUUID()}`,
          workspaceId,
          codeSessionId,
          counterpartCodeSessionId: null,
          authorKind: 'provider',
          authorId: null,
          turnId,
          status: 'streaming',
          contentMd: '',
          blocks: [],
          createdAt: new Date(nowMs + 1).toISOString(),
        };
        await this.options.storage.repos.codeMessages.upsert(providerMessage);
        this.options.wsHub.broadcast(workspaceId, 'code_session.message_created', {
          codeSessionId,
          message: existing ?? message,
        });
        this.options.wsHub.broadcast(workspaceId, 'code_session.message_created', {
          codeSessionId,
          message: providerMessage,
        });

        let resolveSettled = () => {};
        const settledPromise = new Promise<void>((resolve) => {
          resolveSettled = resolve;
        });
        const activeTurn: ActiveCodeTurn = {
          turnId,
          codeSessionId,
          workspaceId,
          messageId: providerMessage.id,
          sessionKey: this.makePoolKey(workspaceId, codeSessionId),
          handle: null,
          cancelled: false,
          sawPrTriggerCommand: false,
          settledPromise,
          resolveSettled,
        };
        this.activeTurns.set(codeSessionId, activeTurn);
        this.runtimeStates.set(codeSessionId, 'running');
        const updatedSession = await this.options.storage.repos.codeSessions.upsert({
          ...codeSession,
          updatedAt: new Date(nowMs + 1).toISOString(),
        });
        await this.broadcastUpdated(workspaceId, updatedSession, { includeMounts: true });
        turnLaunched = true;
        void this.runTurnInBackground({
          activeTurn,
          codeSession: updatedSession,
          userMessage: existing ?? message,
          providerMessage,
          writeWorktreeIdSet: new Set(targetWriteIds),
        });
        return { turnId };
      } catch (err) {
        if (!turnLaunched) {
          this.activeTurns.delete(codeSessionId);
          this.runtimeStates.set(codeSessionId, 'idle');
          await this.options.storage.repos.codeSessions
            .releaseWriterLocks(codeSessionId)
            .catch(() => undefined);
        }
        throw err;
      }
    } finally {
      this.startingTurns.delete(codeSessionId);
    }
  }

  public async spawnChildren(
    workspaceId: string,
    parentCodeSessionId: string,
    input: unknown,
    opts: { caller: 'tool' | 'human'; autonomous: boolean },
  ) {
    return this.tree.spawnChildren(workspaceId, parentCodeSessionId, input, opts);
  }

  public async messageCodeSession(
    workspaceId: string,
    fromCodeSessionId: string,
    targetCodeSessionId: string,
    contentMd: string,
  ) {
    return this.tree.messageCodeSession(
      workspaceId,
      fromCodeSessionId,
      targetCodeSessionId,
      contentMd,
    );
  }

  public async stopChildren(workspaceId: string, codeSessionId: string) {
    return this.tree.stopChildren(workspaceId, codeSessionId);
  }

  public async listProviderProfilesForAgent(workspaceId: string): Promise<{
    profiles: Array<{
      id: string;
      name: string;
      driverId: string;
      authStatus: ProviderProfile['authStatus'];
      defaultModel: string | null;
      childDefaultModel: string | null;
      defaultReasoningLevel: string | null;
      childDefaultReasoningLevel: string | null;
      models: Array<{
        id: string;
        name: string;
        description?: string;
        supportsReasoning?: boolean;
        reasoningLevels?: string[];
      }>;
      reasoningLevels: string[];
    }>;
  }> {
    const profiles = await this.options.storage.repos.providerProfiles.list(workspaceId);
    return {
      profiles: profiles.map((p) => ({
        id: p.id,
        name: p.name,
        driverId: p.driverId,
        authStatus: p.authStatus,
        defaultModel: p.defaultModel,
        childDefaultModel: p.childDefaultModel,
        defaultReasoningLevel: p.defaultReasoningLevel ?? null,
        childDefaultReasoningLevel: p.childDefaultReasoningLevel ?? null,
        models: (p.modelCatalog?.models ?? []).map((m) => ({
          id: m.id,
          name: m.name,
          ...(m.description ? { description: m.description } : {}),
          ...(m.supportsReasoning !== undefined ? { supportsReasoning: m.supportsReasoning } : {}),
          ...(m.reasoningLevels && m.reasoningLevels.length > 0
            ? { reasoningLevels: m.reasoningLevels.map((r) => r.id) }
            : {}),
        })),
        reasoningLevels: (p.modelCatalog?.reasoningLevels ?? []).map((r) => r.id),
      })),
    };
  }

  public async listDirectChildrenForParent(
    workspaceId: string,
    parentCodeSessionId: string,
    opts?: { includeArchived?: boolean },
  ): Promise<{
    children: Array<{
      id: string;
      title: string;
      status: CodeSessionStatus;
      runtimeState: CodeSessionRuntimeState;
      lastTurnStatus: string | null;
      branch: string | null;
      commitSummary: BranchCommitSummary | null;
      checklistProgress: ReturnType<typeof summarizeChecklistProgress>;
      primaryPullRequest: PullRequestBinding | null;
      pullRequestBindings: PullRequestBinding[];
      pendingApprovalCount: number;
    }>;
  }> {
    const parent = await this.options.storage.repos.codeSessions.getById(parentCodeSessionId);
    if (!parent || parent.workspaceId !== workspaceId) {
      throw new CodeSessionError(
        404,
        'NOT_FOUND',
        `Code Session not found: ${parentCodeSessionId}`,
      );
    }
    const children = await this.options.storage.repos.codeSessions.listChildren(parent.id, {
      includeArchived: Boolean(opts?.includeArchived),
    });
    const results = await Promise.all(
      children.map(async (child) => {
        const detail = await this.getCodeSession(workspaceId, child.id);
        const defaultWt = detail ? selectDefaultWorktree(detail.mounts) : null;
        let commitSummary: BranchCommitSummary | null = null;
        if (defaultWt) {
          const brief = parseStoredBrief(child.briefJson);
          const proj = await this.options.storage.repos.projects.getById(defaultWt.projectId);
          const baseRef = brief?.baseBranch ?? proj?.defaultBranch ?? 'main';
          try {
            commitSummary = await this.options.gitWorktree.getBranchCommitSummary(
              defaultWt.path,
              baseRef,
            );
          } catch {
            commitSummary = null;
          }
        }
        return {
          id: child.id,
          title: child.title,
          status: child.status,
          runtimeState: this.getRuntimeState(child.id),
          lastTurnStatus: detail?.lastTurnStatus ?? null,
          branch: defaultWt?.branch ?? null,
          commitSummary,
          checklistProgress: summarizeChecklistProgress(child.checklist),
          primaryPullRequest: detail?.primaryPullRequest ?? null,
          pullRequestBindings: detail?.pullRequestBindings ?? [],
          pendingApprovalCount: detail?.pendingApprovals.length ?? 0,
        };
      }),
    );
    return { children: results };
  }

  public async readDirectChildForParent(
    workspaceId: string,
    parentCodeSessionId: string,
    targetCodeSessionId: string,
  ): Promise<{
    codeSessionId: string;
    title: string;
    status: CodeSessionStatus;
    runtimeState: CodeSessionRuntimeState;
    lastTurnStatus: string | null;
    checklistProgress: ReturnType<typeof summarizeChecklistProgress>;
    brief: CodeBrief | null;
    worktrees: CodeSessionContextSnapshot['worktrees'];
    pullRequestBindings: PullRequestBinding[];
    primaryPullRequest: PullRequestBinding | null;
    pendingApprovalCount: number;
    lastMessageSummary: string | null;
    recentMessages: CodeSessionContextSnapshot['recentMessages'];
  }> {
    const target = await this.options.storage.repos.codeSessions.getById(targetCodeSessionId);
    if (!target || target.workspaceId !== workspaceId) {
      throw new CodeSessionError(
        404,
        'NOT_FOUND',
        `Code Session not found: ${targetCodeSessionId}`,
      );
    }
    if (target.parentCodeSessionId !== parentCodeSessionId) {
      throw new CodeSessionError(
        403,
        'FORBIDDEN',
        `Not authorized to read Code Session "${targetCodeSessionId}": read_child_session is limited to direct child Agents.`,
      );
    }
    const [snapshot, detail] = await Promise.all([
      this.buildCodeSessionContextSnapshot(workspaceId, target.id),
      this.getCodeSession(workspaceId, target.id),
    ]);
    if (!snapshot) {
      throw new CodeSessionError(
        404,
        'NOT_FOUND',
        `Code Session not found: ${targetCodeSessionId}`,
      );
    }
    return {
      codeSessionId: snapshot.codeSession.id,
      title: snapshot.codeSession.title,
      status: snapshot.codeSession.status,
      runtimeState: snapshot.runtimeState,
      lastTurnStatus: detail?.lastTurnStatus ?? null,
      checklistProgress: summarizeChecklistProgress(snapshot.codeSession.checklist),
      brief: parseStoredBrief(snapshot.codeSession.briefJson),
      worktrees: snapshot.worktrees,
      pullRequestBindings: snapshot.pullRequestBindings,
      primaryPullRequest: snapshot.primaryPullRequest,
      pendingApprovalCount: snapshot.pendingApprovalCount,
      lastMessageSummary: snapshot.lastMessageSummary,
      recentMessages: snapshot.recentMessages,
    };
  }

  private async buildCodeSessionSystemPrompt(
    workspaceId: string,
    writableWorktrees: Worktree[],
    readOnlyWorktrees: Worktree[],
    codeSession?: CodeSession,
    repoLessContext?: {
      scratchDir: string;
      sharedDir: string | null;
      registeredProjects: Project[];
    },
  ): Promise<string | undefined> {
    const sections: string[] = [PROVIDER_MEMORY_DENY_RULE];

    // 0. Agent identity, role, provider/model, and mounted Project metadata
    if (codeSession) {
      const ctxLines: string[] = ['## Agent Context'];
      if (codeSession.parentCodeSessionId) {
        const parent = await this.options.storage.repos.codeSessions.getById(
          codeSession.parentCodeSessionId,
        );
        ctxLines.push(
          `Role: child Agent (parent: ${parent ? `"${parent.title}" (${parent.id})` : codeSession.parentCodeSessionId})`,
        );
      } else if (codeSession.linkedBotId) {
        const bot = await this.options.storage.repos.bots.getById(codeSession.linkedBotId);
        ctxLines.push(
          `Role: Bot-managed root Agent (manager: ${bot ? `@${bot.slug}` : codeSession.linkedBotId})`,
        );
      } else {
        ctxLines.push('Role: root Agent');
      }
      const activeProfile = await this.options.storage.repos.providerProfiles.getById(
        codeSession.providerProfileId,
      );
      if (activeProfile) {
        const modelLabel = codeSession.model ?? activeProfile.defaultModel ?? 'provider default';
        const effortLabel = codeSession.effort ?? activeProfile.defaultReasoningLevel ?? 'default';
        ctxLines.push(
          `Provider Profile: ${activeProfile.name} (id: ${activeProfile.id}, driver: ${activeProfile.driverId}, model: ${modelLabel}, effort: ${effortLabel})`,
        );
      }
      const allMounted = [...writableWorktrees, ...readOnlyWorktrees];
      if (allMounted.length > 0) {
        ctxLines.push('Mounted Projects:');
        const seenProjects = new Set<string>();
        for (const wt of allMounted) {
          if (seenProjects.has(wt.projectId)) continue;
          seenProjects.add(wt.projectId);
          const proj = await this.options.storage.repos.projects.getById(wt.projectId);
          if (proj) {
            ctxLines.push(
              `- ${proj.name} (projectId: ${proj.id}, defaultBranch: ${proj.defaultBranch}, currentBranch: ${wt.branch ?? 'detached'})`,
            );
          }
        }
      }
      sections.push(ctxLines.join('\n'));
    }

    // 1. Enabled Workspace, User Layer & Plugin Skills ONLY (NO botId!)
    if (this.options.pluginManager) {
      const [skills, userRules] = await Promise.all([
        this.options.pluginManager.listSkills(workspaceId),
        this.options.pluginManager.getRules(workspaceId, { scope: 'user' }),
      ]);
      const enabledSkills = skills.filter((s) => s.enabled);
      if (enabledSkills.length > 0) {
        const skillLines = enabledSkills.map((s) =>
          s.description
            ? `- **${s.name}**: ${s.description} (${s.path})`
            : `- **${s.name}** (${s.path})`,
        );
        sections.push(['## Available Skills', ...skillLines].join('\n'));
      }
      if (userRules?.exists && userRules.content.trim().length > 0) {
        sections.push(`## User Rules (AGENTS.md)\n${userRules.content.trim()}`);
      }
    }

    // 2. Mounted Worktree repo instruction files (AGENTS.md / CLAUDE.md / GEMINI.md)
    //    Ordered WRITABLE mounts FIRST, then read-only mounts.
    const orderedWorktrees: Array<{ worktree: Worktree; access: 'writable' | 'read-only' }> = [
      ...writableWorktrees.map((worktree) => ({ worktree, access: 'writable' as const })),
      ...readOnlyWorktrees.map((worktree) => ({ worktree, access: 'read-only' as const })),
    ];

    const norm = (p: string): string =>
      process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p;

    const repoSections: string[] = [];
    for (const item of orderedWorktrees) {
      const wt = item.worktree;
      let realRoot: string;
      try {
        realRoot = resolveRealPathSafe(wt.path);
      } catch {
        continue;
      }
      const normRoot = norm(realRoot);
      const rootPrefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;

      const foundFiles: string[] = [];
      for (const fileName of REPO_INSTRUCTION_FILES) {
        const candidate = path.join(wt.path, fileName);
        try {
          const lstat = await fs.promises.lstat(candidate);
          const realCandidate = resolveRealPathSafe(candidate);
          if (!norm(realCandidate).startsWith(rootPrefix)) {
            continue;
          }
          const stat = lstat.isSymbolicLink() ? await fs.promises.stat(realCandidate) : lstat;
          if (!stat.isFile()) continue;
          const fh = await fs.promises.open(realCandidate, 'r');
          try {
            const buf = Buffer.alloc(Math.min(stat.size, MAX_INSTRUCTION_FILE_BYTES));
            const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
            const text = buf.subarray(0, bytesRead).toString('utf8').trim();
            if (!text) continue;
            const truncated =
              stat.size > MAX_INSTRUCTION_FILE_BYTES ? `${text}\n… (truncated)` : text;
            foundFiles.push(`#### ${fileName}\n${truncated}`);
          } finally {
            await fh.close();
          }
        } catch {
          // File missing or unreadable; skip
        }
      }

      if (foundFiles.length > 0) {
        repoSections.push(
          `### Worktree (${item.access}): ${wt.path} [branch: ${wt.branch ?? 'detached'}]\n\n${foundFiles.join('\n\n')}`,
        );
      }
    }

    if (repoSections.length > 0) {
      sections.push(['## Repository Instructions', ...repoSections].join('\n\n'));
    } else if (repoLessContext) {
      const envLines = [
        '## Agent Environment',
        'You are running as a repo-less fresh-context Agent (no git Worktree mounted).',
        `- Scratch working directory (read-write): "${repoLessContext.scratchDir}"`,
      ];
      if (repoLessContext.sharedDir) {
        envLines.push(`- Workspace shared directory (read-write): "${repoLessContext.sharedDir}"`);
      }
      if (repoLessContext.registeredProjects.length > 0) {
        envLines.push('Registered Projects available read-only:');
        for (const project of repoLessContext.registeredProjects) {
          envLines.push(`- ${project.name}: "${project.rootPath}"`);
        }
      }
      sections.push(envLines.join('\n'));
    } else if (
      writableWorktrees.length === 0 &&
      readOnlyWorktrees.length === 0 &&
      codeSession?.externalCwd
    ) {
      sections.push(
        [
          '## Agent Environment',
          'You are running as a directory-scoped Agent (no git Worktree mounted).',
          `- Working directory (read-write): "${codeSession.externalCwd}"`,
        ].join('\n'),
      );
    }

    sections.push(ORCHESTRATION_PROTOCOL);

    if (this.options.codeGitMcp && this.daemonBaseUrl) {
      sections.push(
        [
          '## Git & Pull Requests',
          'Normal local git commands (`git status`, `git diff`, `git add`, `git commit`, `git checkout -b`, `git stash`, `git rebase`) work directly inside writable mounted worktrees (`.git/hooks` and `.git/config` remain write-protected).',
          'Host `~/.ssh` and `~/.config/gh` are intentionally inaccessible inside the sandbox. For remote git and GitHub operations, call the `fetch_worktree`, `pull_worktree_branch`, `push_worktree_branch`, and `open_pull_request` tools instead of probing credentials or cloning into `/tmp`.',
          'Use `fetch_worktree` to refresh `origin/*` refs before rebasing onto the latest base branch or resolving PR conflicts, and `pull_worktree_branch` to fast-forward pull (`--ff-only` by default, or `rebase: true` for `--rebase`) on a clean worktree.',
          'After a rebase, pass `force: true` to `push_worktree_branch` (or `pushFirst: true` with `forcePush: true` to `open_pull_request`) to run `git push --force-with-lease` through the host tool instead of probing credentials. Force-push always requires human approval, and pushing to the Project default branch or a detached HEAD remains refused.',
        ].join('\n'),
      );
    }

    const brief = parseStoredBrief(codeSession?.briefJson);
    if (brief) {
      let resolvedSkills: Array<{ name: string; path: string }> = [];
      if (brief.skills && brief.skills.length > 0 && this.options.pluginManager) {
        try {
          const discovered = await this.options.pluginManager.listSkills(workspaceId);
          const enabledByName = new Map<string, { name: string; path: string }>();
          for (const skill of discovered) {
            if (!skill.enabled || skill.shadowedBy) continue;
            if (!enabledByName.has(skill.name)) {
              enabledByName.set(skill.name, { name: skill.name, path: skill.path });
            }
          }
          resolvedSkills = brief.skills
            .map((name) => enabledByName.get(name))
            .filter((s): s is { name: string; path: string } => Boolean(s));
        } catch {
          resolvedSkills = [];
        }
      }
      sections.push(formatBriefOpeningContext(brief, resolvedSkills));
    }

    if (sections.length === 0) {
      return undefined;
    }
    return sections.join('\n\n');
  }

  private async resolveWorkspaceMcpServers(
    workspaceId: string,
    profile: ProviderProfile,
  ): Promise<McpServerConfig[]> {
    if (!this.options.pluginManager) {
      return [];
    }
    return this.options.pluginManager.resolveMcpServersForCodeSession(
      workspaceId,
      profile.capabilities.supportsMcpHttp,
    );
  }

  private async runTurnInBackground(params: {
    activeTurn: ActiveCodeTurn;
    codeSession: CodeSession;
    userMessage: CodeMessage;
    providerMessage: CodeMessage;
    writeWorktreeIdSet: Set<string>;
  }): Promise<void> {
    const { activeTurn, userMessage, writeWorktreeIdSet } = params;
    const { workspaceId, codeSessionId, turnId } = activeTurn;
    let mutableMessage: CodeMessage = { ...params.providerMessage, blocks: [] };
    let settledOutcome: 'completed' | 'failed' | 'interrupted' = 'completed';
    let failureError: string | null = null;
    let poolAcquired = false;
    let lastCheckpointMs = Date.now();
    let pendingFlush = false;
    let checkpointTimer: ReturnType<typeof setTimeout> | null = null;
    let driverTerminal: DriverTerminalState = null;
    let checklistChain: Promise<void> = Promise.resolve();
    let closedForChecklistUpdates = false;

    const enqueueChecklistUpdate = (steps: readonly ChecklistItem[]): void => {
      if (closedForChecklistUpdates) return;
      checklistChain = checklistChain
        .then(async () => {
          await this.updateCodeSessionChecklistFromPlan({
            workspaceId,
            codeSessionId,
            turnId,
            steps,
          });
        })
        .catch(() => {
          // Best-effort checklist persistence
        });
    };

    const flushChecklistUpdates = async (): Promise<void> => {
      closedForChecklistUpdates = true;
      await checklistChain;
    };

    const flushMessage = async () => {
      pendingFlush = false;
      lastCheckpointMs = Date.now();
      await this.options.storage.repos.codeMessages.upsert(mutableMessage);
    };

    const scheduleCheckpoint = () => {
      const elapsed = Date.now() - lastCheckpointMs;
      if (elapsed >= DELTA_CHECKPOINT_INTERVAL_MS) {
        void flushMessage().catch(() => undefined);
        return;
      }
      if (!pendingFlush) {
        pendingFlush = true;
        checkpointTimer = setTimeout(
          () => {
            checkpointTimer = null;
            void flushMessage().catch(() => undefined);
          },
          Math.max(10, DELTA_CHECKPOINT_INTERVAL_MS - elapsed),
        );
        checkpointTimer.unref?.();
      }
    };

    const clearCheckpointTimer = () => {
      if (checkpointTimer) {
        clearTimeout(checkpointTimer);
        checkpointTimer = null;
      }
    };

    try {
      let codeSession =
        (await this.options.storage.repos.codeSessions.getById(codeSessionId)) ??
        params.codeSession;

      if (await this.clearResolvedCodeSessionChecklistIfNeeded(workspaceId, codeSessionId)) {
        codeSession = { ...codeSession, checklist: null };
      }

      const profile = await this.options.storage.repos.providerProfiles.getById(
        codeSession.providerProfileId,
      );
      if (!profile || profile.workspaceId !== workspaceId) {
        throw new Error(`Provider profile not found: ${codeSession.providerProfileId}`);
      }
      const driver = this.options.runtime.getDriver(profile.driverId);
      if (!driver) {
        throw new Error(`Driver not found: ${profile.driverId}`);
      }

      const mountDetails = await this.hydrateMounts(codeSessionId);
      const writableWorktrees: Worktree[] = [];
      const readOnlyWorktrees: Worktree[] = [];
      const projectRootPaths = new Set<string>();
      const defaultBranchesByWorktree = new Map<string, string>();
      const currentBranchesByWorktree = new Map<string, string | null>();

      for (const detail of mountDetails) {
        const wt = detail.worktree;
        if (writeWorktreeIdSet.has(wt.id) || detail.role === 'writer') {
          writableWorktrees.push(wt);
        } else {
          readOnlyWorktrees.push(wt);
        }
        const project = await this.options.storage.repos.projects.getById(wt.projectId);
        defaultBranchesByWorktree.set(wt.path, project?.defaultBranch ?? 'main');
        currentBranchesByWorktree.set(wt.path, wt.branch);
        if (project?.rootPath) {
          projectRootPaths.add(project.rootPath);
        }
      }

      const writablePathSet = new Set(writableWorktrees.map((wt) => wt.path));
      const policyReadOnlyPathSet = new Set(readOnlyWorktrees.map((wt) => wt.path));
      for (const rootPath of projectRootPaths) {
        if (!writablePathSet.has(rootPath)) {
          policyReadOnlyPathSet.add(rootPath);
        }
      }
      const policyReadOnlyWorktreePaths = Array.from(policyReadOnlyPathSet);

      const ws =
        (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
        (await this.options.storage.repos.workspaces.getDefault());
      const sandboxSafetyOpts = {
        appInternalRoot: this.appInternalRoot,
        workspaceRoot: ws?.rootPath,
      };

      const isRepoLess = writableWorktrees.length === 0 && readOnlyWorktrees.length === 0;
      const trimmedExternalCwd = codeSession.externalCwd?.trim() || null;
      let primaryCwd: string;
      let effectiveWritablePaths: string[];
      let effectiveReadOnlyPaths: string[];
      let effectivePolicyReadOnlyPaths: string[];
      let repoLessContext:
        { scratchDir: string; sharedDir: string | null; registeredProjects: Project[] } | undefined;

      if (isRepoLess && trimmedExternalCwd) {
        const cwdCheck = checkSandboxRootSafety(trimmedExternalCwd, sandboxSafetyOpts);
        if (!cwdCheck.safe) {
          throw new CodeSessionError(400, 'INVALID_CWD', cwdCheck.reason);
        }
        // Non-git directory Agent: strictly confined to [externalCwd] (read-only when readOnly is set)
        primaryCwd = trimmedExternalCwd;
        if (codeSession.readOnly) {
          effectiveWritablePaths = [];
          effectiveReadOnlyPaths = [trimmedExternalCwd];
          effectivePolicyReadOnlyPaths = [trimmedExternalCwd];
        } else {
          effectiveWritablePaths = [trimmedExternalCwd];
          effectiveReadOnlyPaths = [];
          effectivePolicyReadOnlyPaths = [];
        }
      } else if (isRepoLess) {
        const scratchDir = this.getAgentScratchDir(codeSessionId);
        await fs.promises.mkdir(scratchDir, { recursive: true });
        let sharedDir: string | null = null;
        if (ws?.rootPath) {
          sharedDir = path.join(ws.rootPath, 'shared');
          await fs.promises.mkdir(sharedDir, { recursive: true });
        }
        const registeredProjects = await this.options.storage.repos.projects.list(workspaceId);
        primaryCwd = scratchDir;
        if (codeSession.readOnly) {
          effectiveWritablePaths = [];
          effectiveReadOnlyPaths = [
            scratchDir,
            ...(sharedDir ? [sharedDir] : []),
            ...registeredProjects.map((p) => p.rootPath),
          ];
        } else {
          effectiveWritablePaths = [scratchDir, ...(sharedDir ? [sharedDir] : [])];
          effectiveReadOnlyPaths = registeredProjects.map((p) => p.rootPath);
        }
        effectivePolicyReadOnlyPaths = effectiveReadOnlyPaths;
        repoLessContext = { scratchDir, sharedDir, registeredProjects };
      } else {
        for (const wt of [...writableWorktrees, ...readOnlyWorktrees]) {
          const wtCheck = checkSandboxRootSafety(wt.path, {
            ...sandboxSafetyOpts,
            allowManagedAppInternalSubdirs: true,
          });
          if (!wtCheck.safe) {
            throw new CodeSessionError(400, 'INVALID_CWD', wtCheck.reason);
          }
        }
        const fallbackMountCwd = (writableWorktrees[0]?.path ?? readOnlyWorktrees[0]?.path)!;
        effectiveWritablePaths = writableWorktrees.map((wt) => wt.path);
        effectiveReadOnlyPaths = readOnlyWorktrees.map((wt) => wt.path);
        effectivePolicyReadOnlyPaths = policyReadOnlyWorktreePaths;
        if (
          trimmedExternalCwd &&
          fs.existsSync(trimmedExternalCwd) &&
          checkSandboxRootSafety(trimmedExternalCwd, {
            ...sandboxSafetyOpts,
            allowManagedAppInternalSubdirs: true,
          }).safe &&
          isPathInsideAnyRoot(trimmedExternalCwd, [
            ...effectiveWritablePaths,
            ...effectiveReadOnlyPaths,
          ])
        ) {
          primaryCwd = trimmedExternalCwd;
        } else {
          primaryCwd = fallbackMountCwd;
        }
      }

      const linkedBotIsolation =
        codeSession.linkedBotId && ws?.rootPath
          ? await this.resolveLinkedBotIsolation(workspaceId, ws.rootPath, codeSession.linkedBotId)
          : null;
      if (linkedBotIsolation) {
        const writableSet = new Set(effectiveWritablePaths);
        const mergedReadOnly = Array.from(
          new Set([...effectiveReadOnlyPaths, ...linkedBotIsolation.readOnlyRepoPaths]),
        ).filter((candidate) => candidate && !writableSet.has(candidate));
        effectiveReadOnlyPaths = mergedReadOnly;
        effectivePolicyReadOnlyPaths = Array.from(
          new Set([...effectivePolicyReadOnlyPaths, ...linkedBotIsolation.readOnlyRepoPaths]),
        ).filter((candidate) => candidate && !writableSet.has(candidate));
        if (isRepoLess && !trimmedExternalCwd && !codeSession.readOnly) {
          const extraWritable = [
            linkedBotIsolation.botHomeDir,
            path.join(ws!.rootPath, 'services'),
          ];
          for (const extra of extraWritable) {
            if (extra && !writableSet.has(extra)) {
              effectiveWritablePaths.push(extra);
              writableSet.add(extra);
            }
          }
          effectiveReadOnlyPaths = effectiveReadOnlyPaths.filter(
            (candidate) => !writableSet.has(candidate),
          );
          effectivePolicyReadOnlyPaths = effectivePolicyReadOnlyPaths.filter(
            (candidate) => !writableSet.has(candidate),
          );
        }
      }

      const [
        systemPromptText,
        workspaceMcpServers,
        providerEnv,
        isolator,
        existingPointer,
        gitDirLists,
        userLayerReadOnlyPaths,
        workspaceSkillReadOnlyPaths,
      ] = await Promise.all([
        this.buildCodeSessionSystemPrompt(
          workspaceId,
          writableWorktrees,
          readOnlyWorktrees,
          codeSession,
          repoLessContext,
        ),
        this.resolveWorkspaceMcpServers(workspaceId, profile),
        this.options.pluginManager
          ? this.options.pluginManager.resolveProviderProfileEnv(workspaceId, profile)
          : Promise.resolve({}),
        this.resolveIsolator(workspaceId),
        this.options.storage.repos.sessions.getByKey(
          workspaceId,
          null,
          'code_session',
          codeSessionId,
        ),
        Promise.all(
          writableWorktrees.map((wt) => this.options.gitWorktree.resolveWorktreeGitDirs(wt.path)),
        ),
        this.options.pluginManager
          ? this.options.pluginManager.getReadOnlyUserLayerPaths(workspaceId)
          : Promise.resolve([]),
        this.options.pluginManager
          ? this.options.pluginManager.getReadOnlyWorkspaceSkillPaths(workspaceId)
          : Promise.resolve([]),
      ]);

      const readOnlyExtraPaths = Array.from(
        new Set([...userLayerReadOnlyPaths, ...workspaceSkillReadOnlyPaths]),
      ).sort();

      const gitMetadataWritePaths = Array.from(
        new Set(gitDirLists.flatMap((entry) => (entry ? [entry.gitDir, entry.gitCommonDir] : []))),
      );
      const codeSessionToken = this.getOrIssueCodeSessionToken(workspaceId, codeSessionId);
      const mcpServers = [
        ...(!isRepoLess
          ? this.buildCodeGitMcpServers(
              this.getOrIssueCodeGitToken(workspaceId, codeSessionId),
              profile,
            )
          : []),
        ...this.buildCodeSessionMcpServers(codeSessionToken, profile),
        ...workspaceMcpServers,
      ];

      const providerReadWritePaths = resolveEffectiveProviderDirs(driver, profile, providerEnv);
      const sessionAttachmentReadPaths = ws?.rootPath
        ? [path.join(ws.rootPath, 'code-sessions', codeSessionId, 'attachments')]
        : [];
      const conversationReadPaths = Array.from(
        new Set([
          ...sessionAttachmentReadPaths,
          ...(linkedBotIsolation?.conversationReadPaths ?? []),
        ]),
      );
      const isolationPolicy = buildCodeSessionIsolationPolicy({
        workspaceRoot: ws?.rootPath ?? '',
        appInternalRoot: this.appInternalRoot,
        writableWorktreePaths: effectiveWritablePaths,
        readOnlyWorktreePaths: effectiveReadOnlyPaths,
        gitMetadataWritePaths,
        ...(readOnlyExtraPaths.length > 0 ? { readOnlyExtraPaths } : {}),
        ...(providerReadWritePaths.length > 0 ? { providerReadWritePaths } : {}),
        ...(conversationReadPaths.length > 0 ? { conversationReadPaths } : {}),
        ...(linkedBotIsolation
          ? {
              botHomeDir: linkedBotIsolation.botHomeDir,
              botPrivateDir: linkedBotIsolation.botPrivateDir,
              sharedDir: linkedBotIsolation.sharedDir,
              otherBotHomes: linkedBotIsolation.otherBotHomes,
              otherBotPrivateDirs: linkedBotIsolation.otherBotPrivateDirs,
            }
          : {}),
      });

      const handleEvent = (event: AcpTurnEvent) => {
        if (activeTurn.cancelled && event.type !== 'turn.interrupted') {
          return;
        }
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
          };
          this.options.wsHub.broadcast(workspaceId, 'code_session.turn_delta', {
            codeSessionId,
            messageId: mutableMessage.id,
            turnId,
            delta: safeDelta,
            channel: 'content',
          });
          scheduleCheckpoint();
          return;
        }

        if (event.type === 'thought.delta' && event.delta) {
          const safeDelta = this.redactText(event.delta);
          const block = this.applyBlockEvent(mutableMessage.blocks, event);
          this.options.wsHub.broadcast(workspaceId, 'code_session.turn_delta', {
            codeSessionId,
            messageId: mutableMessage.id,
            turnId,
            delta: safeDelta,
            channel: 'thought',
          });
          if (block) {
            this.options.wsHub.broadcast(workspaceId, 'code_session.turn_block', {
              codeSessionId,
              messageId: mutableMessage.id,
              turnId,
              block,
            });
          }
          scheduleCheckpoint();
          return;
        }

        if (event.type === 'tool.started') {
          const cmd = this.extractCommandText(event.input);
          if (cmd && PR_TRIGGER_COMMAND_RE.test(cmd)) {
            activeTurn.sawPrTriggerCommand = true;
          }
        }

        const blockSnapshot = this.applyBlockEvent(mutableMessage.blocks, event);
        if (blockSnapshot) {
          if (event.type === 'plan.updated' && event.steps) {
            enqueueChecklistUpdate(event.steps);
          }
          this.options.wsHub.broadcast(workspaceId, 'code_session.turn_block', {
            codeSessionId,
            messageId: mutableMessage.id,
            turnId,
            block: blockSnapshot,
          });
          scheduleCheckpoint();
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

      const handlePermissionRequest = async (
        request: PermissionRequest,
      ): Promise<PermissionResolution> => {
        if (activeTurn.cancelled) {
          return { decision: 'deny' };
        }
        const extracted = extractApprovalFields(request.category, request.payload, request.title);
        if (
          request.category === 'shell' &&
          extracted.command &&
          PR_TRIGGER_COMMAND_RE.test(extracted.command)
        ) {
          activeTurn.sawPrTriggerCommand = true;
        }
        const latestSession =
          (await this.options.storage.repos.codeSessions.getById(codeSessionId)) ?? codeSession;
        const decision = await this.options.approvalGate.requestCodeSessionPermission({
          workspaceId,
          codeSessionId,
          messageId: mutableMessage.id,
          turnId,
          autonomyPolicy: latestSession.autonomyPolicy,
          category: request.category,
          title: request.title,
          payload: request.payload,
          cwd: primaryCwd,
          defaultBranchesByWorktree,
          currentBranchesByWorktree,
          writableWorktreePaths: effectiveWritablePaths,
          readOnlyWorktreePaths: effectivePolicyReadOnlyPaths,
          ...(readOnlyExtraPaths.length > 0 ? { readOnlyExtraPaths } : {}),
          ...(providerReadWritePaths.length > 0 ? { providerReadWritePaths } : {}),
          ...(conversationReadPaths.length > 0 ? { conversationReadPaths } : {}),
          workspaceRoot: ws?.rootPath ?? '',
          appInternalRoot: this.appInternalRoot,
          ...(linkedBotIsolation
            ? {
                botHomeDir: linkedBotIsolation.botHomeDir,
                botPrivateDir: linkedBotIsolation.botPrivateDir,
                sharedDir: linkedBotIsolation.sharedDir,
                otherBotHomes: linkedBotIsolation.otherBotHomes,
                otherBotPrivateDirs: linkedBotIsolation.otherBotPrivateDirs,
              }
            : {}),
          ...(activeTurn.approvalTimeoutMs
            ? { approvalTimeoutMs: activeTurn.approvalTimeoutMs }
            : {}),
          onWaitStateChange: async (state, approval) => {
            if (!this.activeTurns.has(codeSessionId) || activeTurn.cancelled) return;
            this.runtimeStates.set(codeSessionId, state);
            const currentSession =
              (await this.options.storage.repos.codeSessions.getById(codeSessionId)) ??
              latestSession;
            await this.broadcastUpdated(workspaceId, currentSession);
            await this.turnLifecycleListener?.onApprovalWaitStateChange?.({
              workspaceId,
              codeSessionId,
              turnId,
              state,
              approval,
            });
          },
        });
        return { decision };
      };

      this.options.wsHub.broadcast(workspaceId, 'code_session.turn_started', {
        codeSessionId,
        messageId: mutableMessage.id,
        turnId,
        providerProfileId: profile.id,
        model: codeSession.model ?? profile.defaultModel ?? null,
        effort: codeSession.effort ?? profile.defaultReasoningLevel ?? null,
      });

      const mountFingerprint = this.computeMountFingerprint(
        effectiveWritablePaths,
        effectiveReadOnlyPaths,
        readOnlyExtraPaths,
        providerReadWritePaths,
      );
      const previousFingerprint = this.sessionMountFingerprint.get(codeSessionId);
      if (previousFingerprint !== undefined && previousFingerprint !== mountFingerprint) {
        await this.sessionPool.evict(this.makePoolKey(workspaceId, codeSessionId));
        this.sessionMountFingerprint.delete(codeSessionId);
      }

      const acquired = await this.sessionPool.acquire({
        workspaceId,
        botId: CODE_SESSION_POOL_BOT_ID,
        contextType: 'code_session',
        contextId: codeSessionId,
        profile,
        driver,
        existingPointer,
        buildSpawnParams: (sinks) => ({
          profile,
          botId: null,
          cwd: primaryCwd,
          mcpServers,
          model: codeSession.model ?? undefined,
          reasoningLevel: codeSession.effort ?? undefined,
          codeMode: codeSession.codeMode === 'on' ? 'on' : 'off',
          permissionMode: autonomyPolicyToAcpPermissionMode(codeSession.autonomyPolicy),
          systemPrompt: systemPromptText
            ? {
                mode: 'append',
                text: systemPromptText,
                skipFallbackFile: true,
              }
            : undefined,
          isolator,
          isolationPolicy,
          env: providerEnv,
          onEvent: sinks.onEvent,
          onPermissionRequest: sinks.onPermissionRequest,
        }),
        onEvent: handleEvent,
        onPermissionRequest: handlePermissionRequest,
      });
      poolAcquired = true;
      this.sessionMountFingerprint.set(codeSessionId, mountFingerprint);
      activeTurn.handle = acquired.handle;
      if (acquired.reused && acquired.handle.setPermissionMode) {
        await acquired.handle
          .setPermissionMode(autonomyPolicyToAcpPermissionMode(codeSession.autonomyPolicy))
          .catch(() => false);
      }

      // Persist newly discovered model catalogs back onto the Provider Profile so
      // future list_providers calls and spawn validations have up-to-date catalog IDs.
      if (
        acquired.handle.modelCatalog &&
        acquired.handle.modelCatalog.models.length > 0 &&
        (!profile.modelCatalog || profile.modelCatalog.models.length === 0)
      ) {
        await this.options.storage.repos.providerProfiles
          .upsert({
            ...profile,
            modelCatalog: acquired.handle.modelCatalog,
            updatedAt: new Date().toISOString(),
          })
          .catch(() => undefined);
      }

      // Reconcile persisted model/effort when the driver had to fall back from
      // an unapplicable override so the Agent header reflects the actual active model.
      if (acquired.handle.optionWarnings && acquired.handle.optionWarnings.length > 0) {
        const nextModel = acquired.handle.activeModel ?? codeSession.model;
        const nextEffort = acquired.handle.activeReasoningLevel ?? codeSession.effort;
        if (nextModel !== codeSession.model || nextEffort !== codeSession.effort) {
          codeSession = await this.options.storage.repos.codeSessions.upsert({
            ...codeSession,
            model: nextModel,
            effort: nextEffort,
            updatedAt: new Date().toISOString(),
          });
          await this.broadcastUpdated(workspaceId, codeSession);
        }
      }

      await this.options.storage.repos.sessions.upsert({
        id: existingPointer?.id ?? `sess_${crypto.randomUUID()}`,
        workspaceId,
        botId: null,
        contextType: 'code_session',
        contextId: codeSessionId,
        providerProfileId: profile.id,
        acpSessionId: acquired.handle.acpSessionId,
        state: 'warm',
        lastActiveAt: new Date().toISOString(),
        createdAt: existingPointer?.createdAt ?? new Date().toISOString(),
      });

      if (activeTurn.cancelled) {
        await flushChecklistUpdates();
        settledOutcome = 'interrupted';
        activeTurn.interruptedReason = 'cancelled';
        mutableMessage = await this.finalizeTurnInterrupted(
          activeTurn,
          mutableMessage,
          'cancelled',
        );
        return;
      }

      const pendingHandoff = this.pendingHandoffs.get(codeSessionId);
      if (pendingHandoff) {
        this.pendingHandoffs.delete(codeSessionId);
      }

      const needsHandoff = Boolean(pendingHandoff) || acquired.needsHandoffContext;
      const fromProfileId =
        pendingHandoff?.fromProviderProfileId ?? acquired.handoffFromProfileId ?? null;
      let fromProfileName =
        pendingHandoff?.fromProviderProfileName ?? acquired.handoffFromProfileName ?? null;
      if (!fromProfileName && fromProfileId) {
        const prevProfile =
          await this.options.storage.repos.providerProfiles.getById(fromProfileId);
        fromProfileName = prevProfile?.name ?? null;
      }

      let promptText = userMessage.contentMd;
      if (needsHandoff) {
        const [{ messages }, freshSession] = await Promise.all([
          this.options.storage.repos.codeMessages.listByCodeSession(codeSessionId, { limit: 100 }),
          this.options.storage.repos.codeSessions.getById(codeSessionId),
        ]);
        const handoffSession = freshSession ?? codeSession;
        const handoffPrefix = buildCodeSessionHandoffContext({
          codeSession: handoffSession,
          fromProviderProfileName: fromProfileName,
          toProviderProfileName: profile.name,
          messages,
          excludeMessageIds: [userMessage.id, mutableMessage.id],
          checklist: handoffSession.checklist ?? null,
        });
        if (handoffPrefix) {
          promptText = `${handoffPrefix}\n\n${userMessage.contentMd}`;
        }
        if (fromProfileId && !pendingHandoff?.alreadyBroadcast) {
          this.options.wsHub.broadcast(workspaceId, 'code_session.handoff', {
            codeSessionId,
            fromProviderProfileId: fromProfileId,
            toProviderProfileId: profile.id,
            toProviderProfileName: profile.name,
          });
        }
      } else {
        const [{ messages }, allBots] = await Promise.all([
          this.options.storage.repos.codeMessages.listByCodeSession(codeSessionId, { limit: 40 }),
          this.options.storage.repos.bots.list(workspaceId),
        ]);
        const botLabelById = new Map(allBots.map((b) => [b.id, `@${b.slug} (${b.name})`]));
        const consultPrefix = buildInterveningBotConsultContext({
          messages,
          botLabelById,
          excludeMessageIds: [userMessage.id, mutableMessage.id],
        });
        if (consultPrefix) {
          promptText = `${consultPrefix}\n\n${userMessage.contentMd}`;
        }
      }

      const turnAttachments = await this.options.storage.repos.attachments.listByCodeMessageIds([
        userMessage.id,
      ]);
      if (turnAttachments.length > 0 && ws?.rootPath) {
        const attachmentBlocks = await buildAttachmentPromptBlocks({
          attachments: turnAttachments,
          workspaceRoot: ws.rootPath,
          profile,
          imageProcessor: this.imageProcessor,
        });
        const promptBlocks: PromptContentBlock[] = [
          ...(promptText.trim().length > 0 ? [{ type: 'text' as const, text: promptText }] : []),
          ...attachmentBlocks,
        ];
        await acquired.handle.prompt(promptBlocks, turnId);
      } else {
        await acquired.handle.prompt(promptText, turnId);
      }
      clearCheckpointTimer();
      await flushChecklistUpdates();

      const terminal = driverTerminal as DriverTerminalState;
      if (activeTurn.cancelled || terminal?.kind === 'interrupted') {
        settledOutcome = 'interrupted';
        const reason = terminal?.kind === 'interrupted' ? terminal.reason : 'cancelled';
        activeTurn.interruptedReason = reason;
        mutableMessage = await this.finalizeTurnInterrupted(activeTurn, mutableMessage, reason);
        return;
      }

      if (terminal?.kind === 'failed') {
        settledOutcome = 'failed';
        failureError = terminal.error;
        mutableMessage = await this.finalizeTurnFailed(activeTurn, mutableMessage, terminal.error);
        return;
      }

      await this.finalizeCodeSessionChecklistForTurn(workspaceId, codeSessionId, turnId, 'pending');

      const completed: CodeMessage = {
        ...mutableMessage,
        blocks: finalizeInFlightBlocks(mutableMessage.blocks, 'cancelled'),
        status: 'completed',
      };
      mutableMessage = completed;
      settledOutcome = 'completed';
      await this.options.storage.repos.codeMessages.upsert(completed);
      this.options.wsHub.broadcast(workspaceId, 'code_session.turn_completed', {
        codeSessionId,
        messageId: completed.id,
        turnId,
        status: 'completed',
        message: completed,
      });

      if (activeTurn.sawPrTriggerCommand) {
        void this.refreshPrStatusesAndBroadcast(
          workspaceId,
          codeSessionId,
          mountDetails.map((d) => d.worktree),
        ).catch(() => undefined);
        // Bound the lookup wait so shell-created PRs are persisted before wake payloads are assembled.
        await Promise.race([
          this.lookupAndBindPullRequestsForSession(workspaceId, codeSessionId, mountDetails).catch(
            () => undefined,
          ),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 3_000);
            timer.unref?.();
          }),
        ]);
      }
    } catch (err) {
      clearCheckpointTimer();
      await flushChecklistUpdates();
      if (activeTurn.cancelled) {
        settledOutcome = 'interrupted';
        activeTurn.interruptedReason = 'cancelled';
        mutableMessage = await this.finalizeTurnInterrupted(
          activeTurn,
          mutableMessage,
          'cancelled',
        );
      } else {
        const message = this.redactText(err instanceof Error ? err.message : String(err));
        settledOutcome = 'failed';
        failureError = message;
        mutableMessage = await this.finalizeTurnFailed(activeTurn, mutableMessage, message);
      }
    } finally {
      clearCheckpointTimer();
      await flushChecklistUpdates();
      if (poolAcquired) {
        this.sessionPool.markIdle(activeTurn.sessionKey);
      }
      await this.options.storage.repos.codeSessions.releaseWriterLocks(codeSessionId);

      const latest = await this.options.storage.repos.codeSessions.getById(codeSessionId);
      const outcome = activeTurn.cancelled ? 'interrupted' : settledOutcome;
      const summaryText =
        outcome === 'failed' && failureError
          ? failureError.slice(0, 1200)
          : extractFinalTurnSummary(mutableMessage, 1800) || outcome;

      // Phase A: Persist wake records BEFORE marking this Agent idle so parallel
      // sibling waves never race past an in-flight wake insertion.
      let parentCodeSessionId: string | null = latest?.parentCodeSessionId ?? null;
      try {
        const recorded = await this.tree.recordTurnSettledWake(
          workspaceId,
          codeSessionId,
          outcome,
          summaryText,
        );
        parentCodeSessionId = recorded.parentCodeSessionId;
      } catch {
        // Wake recording must not block turn settlement.
      }
      let botWakeTarget: { botId: string; conversationId: string } | null = null;
      if (
        latest &&
        !latest.parentCodeSessionId &&
        latest.linkedBotId &&
        latest.lastTurnInitiator === 'bot' &&
        (outcome === 'completed' || outcome === 'failed') &&
        this.botSdlcOrchestrator
      ) {
        try {
          botWakeTarget = await this.botSdlcOrchestrator.recordRootTurnSettledWake(
            workspaceId,
            latest,
            outcome,
            summaryText,
          );
        } catch {
          // Bot wake recording must not block turn settlement.
        }
      }

      // Phase B: Mark Agent idle and broadcast updated state.
      this.activeTurns.delete(codeSessionId);
      this.runtimeStates.set(codeSessionId, 'idle');
      if (latest) {
        await this.broadcastUpdated(workspaceId, latest, { includeMounts: true });
      }
      try {
        await this.turnLifecycleListener?.onTurnSettled?.({
          workspaceId,
          codeSessionId,
          turnId,
          outcome,
          cancelled: activeTurn.cancelled,
          ...(activeTurn.interruptedReason ? { reason: activeTurn.interruptedReason } : {}),
          error: failureError,
          message: mutableMessage,
        });
      } catch {
        // Run lifecycle listener must not block turn settlement.
      }

      // Phase C: Trigger wake delivery now that this Agent is idle and all its
      // wakes are durably persisted.
      try {
        await this.tree.deliverQueuedWakes(workspaceId, codeSessionId);
        if (parentCodeSessionId) {
          await this.tree.deliverQueuedWakes(workspaceId, parentCodeSessionId);
        }
      } catch {
        // Wake delivery must not block turn settlement.
      }
      if (botWakeTarget && this.botSdlcOrchestrator) {
        try {
          await this.botSdlcOrchestrator.deliverPendingWakes(
            workspaceId,
            botWakeTarget.botId,
            botWakeTarget.conversationId,
          );
        } catch {
          // Bot wake delivery must not block turn settlement.
        }
      } else if (
        latest &&
        !latest.parentCodeSessionId &&
        latest.linkedBotId &&
        latest.lastTurnInitiator === 'bot' &&
        outcome === 'interrupted' &&
        this.botSdlcOrchestrator
      ) {
        try {
          await this.botSdlcOrchestrator.onRootTurnInterrupted(workspaceId, latest);
        } catch {
          // Bot wake delivery must not block turn settlement.
        }
      }
      activeTurn.resolveSettled();
    }
  }

  private enqueueCodeSessionChecklistOp<T>(
    codeSessionId: string,
    op: () => Promise<T>,
  ): Promise<T> {
    const prev = this.checklistQueues.get(codeSessionId) ?? Promise.resolve();
    const result = prev.then(op, op);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.checklistQueues.set(codeSessionId, tail);
    void tail.finally(() => {
      if (this.checklistQueues.get(codeSessionId) === tail) {
        this.checklistQueues.delete(codeSessionId);
      }
    });
    return result;
  }

  private clearResolvedCodeSessionChecklistIfNeeded(
    workspaceId: string,
    codeSessionId: string,
  ): Promise<boolean> {
    return this.enqueueCodeSessionChecklistOp(codeSessionId, async () => {
      const latest = await this.options.storage.repos.codeSessions.getById(codeSessionId);
      if (!latest || !isChecklistResolved(latest.checklist)) {
        return false;
      }
      await this.options.storage.repos.codeSessions.setChecklist(codeSessionId, null);
      this.options.wsHub.broadcast(workspaceId, 'code_session.checklist_updated', {
        codeSessionId,
        checklist: null,
      });
      return true;
    });
  }

  public dismissChecklist(
    workspaceId: string,
    codeSessionId: string,
  ): Promise<{ codeSessionId: string; checklist: null }> {
    return this.enqueueCodeSessionChecklistOp(codeSessionId, async () => {
      const session = await this.options.storage.repos.codeSessions.getById(codeSessionId);
      if (!session || session.workspaceId !== workspaceId) {
        throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
      }
      if (this.activeTurns.has(codeSessionId) || this.startingTurns.has(codeSessionId)) {
        throw new CodeSessionError(
          409,
          'TURN_RUNNING',
          'Cannot dismiss checklist while a turn is running',
        );
      }
      await this.options.storage.repos.codeSessions.setChecklist(codeSessionId, null);
      this.options.wsHub.broadcast(workspaceId, 'code_session.checklist_updated', {
        codeSessionId,
        checklist: null,
      });
      return { codeSessionId, checklist: null };
    });
  }

  private updateCodeSessionChecklistFromPlan(params: {
    workspaceId: string;
    codeSessionId: string;
    turnId: string;
    steps: readonly ChecklistItem[];
  }): Promise<void> {
    return this.enqueueCodeSessionChecklistOp(params.codeSessionId, async () => {
      if (params.steps.length === 0) {
        await this.options.storage.repos.codeSessions.setChecklist(params.codeSessionId, null);
        this.options.wsHub.broadcast(params.workspaceId, 'code_session.checklist_updated', {
          codeSessionId: params.codeSessionId,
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
        actorBotId: null,
        actorBotSlug: null,
        turnId: params.turnId,
        updatedAt: new Date().toISOString(),
      };
      await this.options.storage.repos.codeSessions.setChecklist(params.codeSessionId, checklist);
      this.options.wsHub.broadcast(params.workspaceId, 'code_session.checklist_updated', {
        codeSessionId: params.codeSessionId,
        checklist,
      });
    });
  }

  private finalizeCodeSessionChecklistForTurn(
    workspaceId: string,
    codeSessionId: string,
    turnId: string,
    terminal: 'pending' | 'failed',
  ): Promise<void> {
    return this.enqueueCodeSessionChecklistOp(codeSessionId, async () => {
      const session = await this.options.storage.repos.codeSessions.getById(codeSessionId);
      if (!session?.checklist || session.checklist.turnId !== turnId) {
        return;
      }
      const next = finalizeChecklistInFlight(session.checklist, terminal, new Date().toISOString());
      if (!next) {
        return;
      }
      await this.options.storage.repos.codeSessions.setChecklist(codeSessionId, next);
      this.options.wsHub.broadcast(workspaceId, 'code_session.checklist_updated', {
        codeSessionId,
        checklist: next,
      });
    });
  }

  private async finalizeTurnInterrupted(
    activeTurn: ActiveCodeTurn,
    mutableMessage: CodeMessage,
    reason?: string,
  ): Promise<CodeMessage> {
    await this.finalizeCodeSessionChecklistForTurn(
      activeTurn.workspaceId,
      activeTurn.codeSessionId,
      activeTurn.turnId,
      'pending',
    );
    const interrupted: CodeMessage = {
      ...mutableMessage,
      blocks: finalizeInFlightBlocks(mutableMessage.blocks, 'cancelled'),
      status: 'interrupted',
    };
    await this.options.storage.repos.codeMessages.upsert(interrupted);
    this.options.wsHub.broadcast(activeTurn.workspaceId, 'code_session.turn_interrupted', {
      codeSessionId: activeTurn.codeSessionId,
      messageId: interrupted.id,
      turnId: activeTurn.turnId,
      ...(reason ? { reason } : {}),
      message: interrupted,
    });
    return interrupted;
  }

  private async finalizeTurnFailed(
    activeTurn: ActiveCodeTurn,
    mutableMessage: CodeMessage,
    error: string,
  ): Promise<CodeMessage> {
    await this.finalizeCodeSessionChecklistForTurn(
      activeTurn.workspaceId,
      activeTurn.codeSessionId,
      activeTurn.turnId,
      'failed',
    );
    const safeError = this.redactText(error);
    const failed: CodeMessage = {
      ...mutableMessage,
      status: 'failed',
      blocks: [
        ...finalizeInFlightBlocks(mutableMessage.blocks, 'failed'),
        { kind: 'error', message: safeError },
      ],
    };
    await this.options.storage.repos.codeMessages.upsert(failed);
    this.options.wsHub.broadcast(activeTurn.workspaceId, 'code_session.turn_failed', {
      codeSessionId: activeTurn.codeSessionId,
      messageId: failed.id,
      turnId: activeTurn.turnId,
      error: safeError,
      message: failed,
    });
    return failed;
  }

  private async refreshPrStatusesAndBroadcast(
    workspaceId: string,
    codeSessionId: string,
    worktrees: Worktree[],
  ): Promise<void> {
    for (const wt of worktrees) {
      try {
        const res = await this.options.gitWorktree.getPullRequestStatus(wt.path, {
          refresh: true,
        });
        this.options.wsHub.broadcast(workspaceId, 'code_session.pr_updated', {
          codeSessionId,
          worktreeId: wt.id,
          prStatus: res.prStatus,
        });
      } catch {
        // Best-effort PR refresh
      }
    }
  }

  private extractCommandText(input: unknown): string | null {
    if (!input || typeof input !== 'object') return null;
    const rec = input as Record<string, unknown>;
    const raw = rec.command ?? rec.cmd ?? rec.script;
    return typeof raw === 'string' && raw.trim().length > 0 ? raw : null;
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

  public async stopTurn(
    workspaceId: string,
    codeSessionId: string,
  ): Promise<StopCodeSessionResponse> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }

    const active = this.activeTurns.get(codeSessionId);
    if (!active) {
      return { stopped: false, turnId: null };
    }

    active.cancelled = true;
    await this.options.approvalGate.cancelForCodeSession(codeSessionId, 'Code Session stopped');
    try {
      await active.handle?.cancel();
    } catch {
      // Ignore cancel errors on closing handles
    }
    if (active.cancelHandlers && active.cancelHandlers.length > 0) {
      await Promise.all(active.cancelHandlers.map((fn) => fn().catch(() => undefined)));
    }
    await active.settledPromise;
    return { stopped: true, turnId: active.turnId };
  }

  private async launchBotConsultTurn(params: {
    workspaceId: string;
    codeSession: CodeSession;
    contentMd: string;
    attachmentIds?: string[];
    draftKey?: string;
    attachmentRelativePathsById?: Record<string, string>;
    authorId: string | null;
    bots: Bot[];
  }): Promise<SendCodeMessageResponse> {
    const { workspaceId, codeSession, contentMd, authorId, bots } = params;
    const codeSessionId = codeSession.id;
    const runner = this.botConsultRunner!;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    let userMessage: CodeMessage = {
      id: `cmsg_${crypto.randomUUID()}`,
      workspaceId,
      codeSessionId,
      counterpartCodeSessionId: null,
      authorKind: 'human',
      authorId,
      turnId: null,
      status: 'completed',
      contentMd,
      blocks: [],
      attachments: [],
      createdAt: nowIso,
    };
    await this.options.storage.repos.codeMessages.upsert(userMessage);
    let storedAttachments: StoredAttachment[] = [];
    if (params.attachmentIds && params.attachmentIds.length > 0) {
      const bound = await this.options.storage.repos.attachments.bindToCodeMessage({
        workspaceId,
        codeSessionId,
        codeMessageId: userMessage.id,
        attachmentIds: params.attachmentIds,
        nowIso,
        draftKey: params.draftKey ?? null,
        relativePathsById: params.attachmentRelativePathsById,
      });
      if (!bound.ok) {
        throw new CodeSessionError(bound.status, 'INVALID_ATTACHMENT', bound.error);
      }
      userMessage = { ...userMessage, attachments: bound.attachments };
      storedAttachments = await this.options.storage.repos.attachments.listByCodeMessageIds([
        userMessage.id,
      ]);
    }
    this.options.wsHub.broadcast(workspaceId, 'code_session.message_created', {
      codeSessionId,
      message: userMessage,
    });

    const snapshot = await this.buildCodeSessionContextSnapshot(workspaceId, codeSessionId);
    const contextBlock = snapshot ? this.formatSnapshotForBot(snapshot) : '';
    const mounts = snapshot?.mounts ?? [];

    const defaultBranchesByWorktree = new Map<string, string>();
    const currentBranchesByWorktree = new Map<string, string | null>();
    for (const mount of mounts) {
      const proj = await this.options.storage.repos.projects.getById(mount.worktree.projectId);
      defaultBranchesByWorktree.set(mount.worktree.path, proj?.defaultBranch ?? 'main');
      currentBranchesByWorktree.set(mount.worktree.path, mount.worktree.branch ?? null);
    }

    // Single @bot mention gets full read-write access to the Code Session's mounted Worktree(s)
    // (acquiring the writer lock cleanly and releasing it on completion) so it can both advise
    // and directly implement changes. Parallel multi-Bot mentions stay read-only to avoid races.
    let acquiredWriterLock = false;
    let writableWorktreePaths: string[] = [];
    let readOnlyWorktreePaths: string[] = snapshot?.readOnlyPaths ?? [];
    let primaryWorktreePath: string | null = null;

    if (bots.length === 1 && mounts.length > 0) {
      const targetWriteIds = mounts.map((m) => m.worktreeId);
      const lockRes = await this.options.storage.repos.codeSessions.claimWriterLocks(
        codeSessionId,
        targetWriteIds,
      );
      if (lockRes.ok) {
        acquiredWriterLock = true;
        writableWorktreePaths = mounts.map((m) => m.worktree.path);
        const writableSet = new Set(writableWorktreePaths);
        readOnlyWorktreePaths = (snapshot?.readOnlyPaths ?? []).filter((p) => !writableSet.has(p));
        primaryWorktreePath = writableWorktreePaths[0] ?? null;
      }
    }

    const botEntries = bots.map((bot, idx) => {
      const turnId = `cbot_${crypto.randomUUID()}`;
      const replyMessage: CodeMessage = {
        id: `cmsg_${crypto.randomUUID()}`,
        workspaceId,
        codeSessionId,
        counterpartCodeSessionId: null,
        authorKind: 'bot_reply',
        authorId: bot.id,
        turnId,
        status: 'streaming',
        contentMd: '',
        blocks: [],
        createdAt: new Date(nowMs + 1 + idx).toISOString(),
      };
      return { bot, turnId, replyMessage };
    });

    for (const entry of botEntries) {
      await this.options.storage.repos.codeMessages.upsert(entry.replyMessage);
      this.options.wsHub.broadcast(workspaceId, 'code_session.message_created', {
        codeSessionId,
        message: entry.replyMessage,
      });
    }

    let resolveSettled = () => {};
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    const cancelHandlers: Array<() => Promise<void>> = [];
    const activeTurn: ActiveCodeTurn = {
      turnId: botEntries[0]!.turnId,
      codeSessionId,
      workspaceId,
      messageId: botEntries[0]!.replyMessage.id,
      sessionKey: this.makePoolKey(workspaceId, codeSessionId),
      handle: null,
      cancelHandlers,
      cancelled: false,
      sawPrTriggerCommand: false,
      settledPromise,
      resolveSettled,
    };

    this.activeTurns.set(codeSessionId, activeTurn);
    this.runtimeStates.set(codeSessionId, 'running');

    const updatedSession = await this.options.storage.repos.codeSessions.upsert({
      ...codeSession,
      updatedAt: new Date(nowMs + 1).toISOString(),
    });
    await this.broadcastUpdated(workspaceId, updatedSession, { includeMounts: true });

    const peerHandles = bots.map((b) => `@${b.slug}`);

    void (async () => {
      let waitingApprovalCount = 0;
      try {
        await Promise.allSettled(
          botEntries.map(async (entry) => {
            let mutableMessage: CodeMessage = { ...entry.replyMessage, blocks: [] };
            let checkpointTimer: ReturnType<typeof setTimeout> | null = null;
            const scheduleCheckpoint = () => {
              if (checkpointTimer) return;
              checkpointTimer = setTimeout(() => {
                checkpointTimer = null;
                void this.options.storage.repos.codeMessages.upsert(mutableMessage).catch(() => {});
              }, DELTA_CHECKPOINT_INTERVAL_MS);
            };
            const clearCheckpoint = () => {
              if (checkpointTimer) {
                clearTimeout(checkpointTimer);
                checkpointTimer = null;
              }
            };

            const otherPeers = peerHandles.filter((h) => h !== `@${entry.bot.slug}`);
            const accessDesc =
              writableWorktreePaths.length > 0
                ? 'You have full read-write access to the mounted Worktree path(s) listed below as well as your Bot Workspace — you can both advise and directly inspect, edit files, or run checks in the Worktree.'
                : 'You are running in your own Bot sandbox with read-only filesystem access to the mounted Worktree path(s) listed below (you cannot write to git Worktrees). You may inspect and search files directly under those path(s) using read/search tools or read_text_file.';
            const promptSections = [
              `[Singularity Code Session Consult: You were @mentioned by the human inside Code Session "${codeSession.title}" (ID: ${codeSession.id}). ${accessDesc} Answer concisely using your instructions, memory, Workspace files, and tools.${otherPeers.length > 0 ? ` Other Bots also mentioned in parallel: ${otherPeers.join(', ')}. Answer only the part addressed to @${entry.bot.slug}.` : ''}]`,
              ...(contextBlock ? [contextBlock] : []),
              `Human message:\n${contentMd}`,
            ];

            this.options.wsHub.broadcast(workspaceId, 'code_session.turn_started', {
              codeSessionId,
              messageId: mutableMessage.id,
              turnId: entry.turnId,
              providerProfileId: entry.bot.defaultProviderProfileId,
              model: entry.bot.defaultModel ?? null,
              effort: entry.bot.defaultReasoningLevel ?? null,
            });

            try {
              const result = await runner({
                workspaceId,
                codeSessionId,
                bot: entry.bot,
                consultPrompt: promptSections.join('\n\n'),
                ...(storedAttachments.length > 0 ? { attachments: storedAttachments } : {}),
                writableWorktreePaths,
                readOnlyWorktreePaths,
                primaryWorktreePath,
                codeAutonomyPolicy: codeSession.autonomyPolicy,
                defaultBranchesByWorktree,
                currentBranchesByWorktree,
                messageId: mutableMessage.id,
                turnId: entry.turnId,
                onCancelHandle: (fn) => {
                  cancelHandlers.push(fn);
                },
                onDelta: (delta) => {
                  if (activeTurn.cancelled) return;
                  const safeDelta = this.redactText(delta);
                  const nextContentMd = appendDeltaToContentMd(
                    mutableMessage.contentMd,
                    mutableMessage.blocks,
                    safeDelta,
                  );
                  mutableMessage = {
                    ...mutableMessage,
                    contentMd: nextContentMd,
                    blocks: appendTextBlock(mutableMessage.blocks, safeDelta),
                  };
                  this.options.wsHub.broadcast(workspaceId, 'code_session.turn_delta', {
                    codeSessionId,
                    messageId: mutableMessage.id,
                    turnId: entry.turnId,
                    delta: safeDelta,
                  });
                  scheduleCheckpoint();
                },
                onBlock: (block) => {
                  if (activeTurn.cancelled) return;
                  if (block.kind === 'tool_call') {
                    const idx = mutableMessage.blocks.findIndex(
                      (b) => b.kind === 'tool_call' && b.callId === block.callId,
                    );
                    if (idx >= 0) {
                      mutableMessage.blocks[idx] = block;
                    } else {
                      mutableMessage.blocks.push(block);
                    }
                  } else if (block.kind === 'plan') {
                    const idx = mutableMessage.blocks.findIndex((b) => b.kind === 'plan');
                    if (idx >= 0) {
                      mutableMessage.blocks[idx] = block;
                    } else {
                      mutableMessage.blocks.push(block);
                    }
                  } else if (block.kind === 'thought') {
                    const last = mutableMessage.blocks[mutableMessage.blocks.length - 1];
                    if (last && last.kind === 'thought') {
                      mutableMessage.blocks[mutableMessage.blocks.length - 1] = block;
                    } else {
                      mutableMessage.blocks.push(block);
                    }
                  } else if (block.kind === 'compaction') {
                    upsertCompactionBlock(mutableMessage.blocks, block);
                  } else {
                    mutableMessage.blocks.push(block);
                  }
                  this.options.wsHub.broadcast(workspaceId, 'code_session.turn_block', {
                    codeSessionId,
                    messageId: mutableMessage.id,
                    turnId: entry.turnId,
                    block,
                  });
                  scheduleCheckpoint();
                },
                onApprovalWaitChange: async (state) => {
                  if (!this.activeTurns.has(codeSessionId)) return;
                  waitingApprovalCount = Math.max(
                    0,
                    waitingApprovalCount + (state === 'waiting_approval' ? 1 : -1),
                  );
                  this.runtimeStates.set(
                    codeSessionId,
                    waitingApprovalCount > 0 ? 'waiting_approval' : 'running',
                  );
                  const latestCs =
                    (await this.options.storage.repos.codeSessions.getById(codeSessionId)) ??
                    updatedSession;
                  await this.broadcastUpdated(workspaceId, latestCs);
                },
              });

              clearCheckpoint();

              if (activeTurn.cancelled || result.status === 'interrupted') {
                const baseBlocks = result.blocks.length > 0 ? result.blocks : mutableMessage.blocks;
                const interrupted: CodeMessage = {
                  ...mutableMessage,
                  contentMd: result.contentMd || mutableMessage.contentMd,
                  blocks: finalizeInFlightBlocks(baseBlocks, 'cancelled'),
                  status: 'interrupted',
                };
                await this.options.storage.repos.codeMessages.upsert(interrupted);
                this.options.wsHub.broadcast(workspaceId, 'code_session.turn_interrupted', {
                  codeSessionId,
                  messageId: interrupted.id,
                  turnId: entry.turnId,
                  reason: 'cancelled',
                  message: interrupted,
                });
              } else if (result.status === 'failed') {
                const errText = this.redactText(result.error ?? 'Bot consult failed');
                const baseBlocks = result.blocks.length > 0 ? result.blocks : mutableMessage.blocks;
                const failed: CodeMessage = {
                  ...mutableMessage,
                  contentMd: result.contentMd || mutableMessage.contentMd,
                  blocks: [
                    ...finalizeInFlightBlocks(baseBlocks, 'failed'),
                    { kind: 'error', message: errText },
                  ],
                  status: 'failed',
                };
                await this.options.storage.repos.codeMessages.upsert(failed);
                this.options.wsHub.broadcast(workspaceId, 'code_session.turn_failed', {
                  codeSessionId,
                  messageId: failed.id,
                  turnId: entry.turnId,
                  error: errText,
                  message: failed,
                });
              } else {
                const baseBlocks = result.blocks.length > 0 ? result.blocks : mutableMessage.blocks;
                const completed: CodeMessage = {
                  ...mutableMessage,
                  contentMd: result.contentMd || mutableMessage.contentMd,
                  blocks: finalizeInFlightBlocks(baseBlocks, 'cancelled'),
                  status: 'completed',
                  ...(result.usage ? { usage: result.usage } : {}),
                };
                await this.options.storage.repos.codeMessages.upsert(completed);
                this.options.wsHub.broadcast(workspaceId, 'code_session.turn_completed', {
                  codeSessionId,
                  messageId: completed.id,
                  turnId: entry.turnId,
                  status: 'completed',
                  message: completed,
                });
              }
            } catch (err) {
              clearCheckpoint();
              const errText = this.redactText(err instanceof Error ? err.message : String(err));
              const failed: CodeMessage = {
                ...mutableMessage,
                blocks: [
                  ...finalizeInFlightBlocks(mutableMessage.blocks, 'failed'),
                  { kind: 'error', message: errText },
                ],
                status: 'failed',
              };
              await this.options.storage.repos.codeMessages.upsert(failed);
              this.options.wsHub.broadcast(workspaceId, 'code_session.turn_failed', {
                codeSessionId,
                messageId: failed.id,
                turnId: entry.turnId,
                error: errText,
                message: failed,
              });
            }
          }),
        );
      } finally {
        this.activeTurns.delete(codeSessionId);
        this.runtimeStates.set(codeSessionId, 'idle');
        if (acquiredWriterLock) {
          await this.options.storage.repos.codeSessions
            .releaseWriterLocks(codeSessionId)
            .catch(() => undefined);
        }
        const latest = await this.options.storage.repos.codeSessions.getById(codeSessionId);
        if (latest) {
          await this.broadcastUpdated(workspaceId, latest, { includeMounts: true });
        }
        activeTurn.resolveSettled();
      }
    })();

    return {
      message: { ...userMessage, attachments: userMessage.attachments ?? [] },
      turnId: botEntries[0]!.turnId,
      botReplyMessages: botEntries.map((e) => ({
        ...e.replyMessage,
        attachments: e.replyMessage.attachments ?? [],
      })),
    };
  }

  public async stopAll(): Promise<number> {
    let stopped = 0;
    for (let round = 0; round < 32; round += 1) {
      const activeList = Array.from(this.activeTurns.values());
      if (activeList.length === 0) break;
      for (const turn of activeList) {
        turn.cancelled = true;
      }
      await Promise.all(
        activeList.map((turn) =>
          this.options.approvalGate.cancelForCodeSession(
            turn.codeSessionId,
            'Stopped all active turns',
          ),
        ),
      );
      await Promise.all(
        activeList.map(async (turn) => {
          try {
            await turn.handle?.cancel();
          } catch {
            // Ignore cancel errors
          }
          if (turn.cancelHandlers && turn.cancelHandlers.length > 0) {
            await Promise.all(turn.cancelHandlers.map((fn) => fn().catch(() => undefined)));
          }
        }),
      );
      await Promise.all(activeList.map((turn) => turn.settledPromise));
      for (const turn of activeList) {
        await this.options.storage.repos.codeSessions.releaseWriterLocks(turn.codeSessionId);
      }
      stopped += activeList.length;
    }
    return stopped;
  }

  public async addMount(
    workspaceId: string,
    codeSessionId: string,
    input: AddCodeSessionMountInput,
  ): Promise<AddCodeSessionMountResponse> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }
    if (codeSession.status === 'archived') {
      throw new CodeSessionError(
        409,
        'ARCHIVED',
        'Cannot mount a worktree on an archived Code Session',
      );
    }

    const project = await this.options.storage.repos.projects.getById(input.projectId);
    if (!project || project.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Project not found: ${input.projectId}`);
    }

    const now = new Date().toISOString();
    let worktree: Worktree;
    if (input.worktreeId) {
      const wt = await this.options.storage.repos.worktrees.getById(input.worktreeId);
      if (!wt || wt.workspaceId !== workspaceId) {
        throw new CodeSessionError(404, 'NOT_FOUND', `Worktree not found: ${input.worktreeId}`);
      }
      worktree = wt;
    } else if (input.createWorktree) {
      const requestedBranch = input.branch?.trim();
      const existingWorktrees = requestedBranch
        ? await this.options.gitWorktree.listGitWorktrees(project.rootPath)
        : [];
      if (requestedBranch) {
        const checkedOut = existingWorktrees.find((wt) => wt.branch === requestedBranch);
        if (checkedOut) {
          throw new CodeSessionError(
            409,
            'BRANCH_CHECKED_OUT',
            `Branch ${requestedBranch} is already checked out in another Worktree`,
          );
        }
      }

      const created = await this.options.gitWorktree.createManagedWorktree({
        project,
        appInternalRoot: this.appInternalRoot,
        baseBranch: input.baseBranch,
        explicitBranch: input.branch,
      });
      if (created.reusedExisting) {
        throw new CodeSessionError(
          409,
          'BRANCH_CHECKED_OUT',
          `Branch ${created.branch} is already checked out in another Worktree`,
        );
      }
      const reusedCheckout = existingWorktrees.find(
        (wt) => wt.branch === created.branch || wt.path === created.path,
      );
      if (reusedCheckout) {
        throw new CodeSessionError(
          409,
          'BRANCH_CHECKED_OUT',
          `Branch ${created.branch} is already checked out in another Worktree`,
        );
      }
      const existingByPath = await this.options.storage.repos.worktrees.getByPath(
        workspaceId,
        created.path,
      );
      if (existingByPath) {
        worktree = existingByPath;
      } else {
        worktree = await this.options.storage.repos.worktrees.upsert({
          id: `wt_${crypto.randomUUID()}`,
          workspaceId,
          projectId: project.id,
          origin: 'managed',
          path: created.path,
          branch: created.branch,
          createdByCodeSessionId: codeSession.id,
          createdAt: now,
        });
      }
    } else {
      worktree = await this.ensurePrimaryWorktreeForProject(workspaceId, project);
    }

    const existingMounts = await this.options.storage.repos.codeSessions.listMounts(codeSessionId);
    if (existingMounts.some((m) => m.worktreeId === worktree.id)) {
      throw new CodeSessionError(
        409,
        'DUPLICATE_MOUNT',
        `Worktree "${worktree.id}" is already mounted on this Code Session`,
      );
    }

    const mount = await this.options.storage.repos.codeSessions.upsertMount({
      workspaceId,
      codeSessionId,
      worktreeId: worktree.id,
      role: 'reader',
      mountedAt: now,
    });

    if (!this.activeTurns.has(codeSessionId)) {
      await this.sessionPool.evict(this.makePoolKey(workspaceId, codeSessionId));
      this.sessionMountFingerprint.delete(codeSessionId);
    }

    const detail: CodeSessionMountDetail = {
      ...mount,
      worktree,
      projectName: project.name,
    };

    const updated = await this.options.storage.repos.codeSessions.upsert({
      ...codeSession,
      updatedAt: now,
    });
    await this.broadcastUpdated(workspaceId, updated, { includeMounts: true });

    void this.hydrateMounts(codeSessionId)
      .then((allMounts) =>
        this.lookupAndBindPullRequestsForSession(workspaceId, codeSessionId, allMounts),
      )
      .catch(() => undefined);

    return { mount: detail, worktree };
  }

  public async removeMount(
    workspaceId: string,
    codeSessionId: string,
    worktreeId: string,
  ): Promise<RemoveCodeSessionMountResponse> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }
    if (this.activeTurns.has(codeSessionId)) {
      throw new CodeSessionError(
        409,
        'TURN_RUNNING',
        'Cannot unmount a worktree while a turn is running',
      );
    }

    const existingMounts = await this.options.storage.repos.codeSessions.listMounts(codeSessionId);
    if (!existingMounts.some((m) => m.worktreeId === worktreeId)) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Mount not found for worktree: ${worktreeId}`);
    }

    await this.options.storage.repos.codeSessions.removeMount(codeSessionId, worktreeId);
    await this.sessionPool.evict(this.makePoolKey(workspaceId, codeSessionId));
    this.sessionMountFingerprint.delete(codeSessionId);
    const updated = await this.options.storage.repos.codeSessions.upsert({
      ...codeSession,
      updatedAt: new Date().toISOString(),
    });
    await this.broadcastUpdated(workspaceId, updated, { includeMounts: true });
    return { unmounted: true };
  }

  private async inspectRemovableManagedWorktrees(
    workspaceId: string,
    codeSessionId: string,
    forceDirty: boolean,
  ): Promise<Array<{ worktree: Worktree; project: Project }>> {
    const mounts = await this.options.storage.repos.codeSessions.listMounts(codeSessionId);
    const removable: Array<{ worktree: Worktree; project: Project }> = [];

    for (const mount of mounts) {
      const wt = await this.options.storage.repos.worktrees.getById(mount.worktreeId);
      if (!wt) continue;
      const allMounts = await this.options.storage.repos.codeSessions.listMountsByWorktree(wt.id);

      let sharedWithActive = false;
      for (const otherMount of allMounts) {
        if (otherMount.codeSessionId === codeSessionId) continue;
        const otherSession = await this.options.storage.repos.codeSessions.getById(
          otherMount.codeSessionId,
        );
        if (!otherSession) continue;
        if (otherMount.role === 'writer') {
          throw new CodeSessionError(
            409,
            'WORKTREE_IN_USE',
            `Worktree is currently locked for writing by "${otherSession.title}"`,
            {
              worktreeId: wt.id,
              lockedByCodeSessionId: otherSession.id,
              lockedByTitle: otherSession.title,
            },
          );
        }
        if (otherSession.status === 'active') {
          sharedWithActive = true;
        }
      }

      if (wt.origin !== 'managed' || sharedWithActive) {
        continue;
      }

      const project = await this.options.storage.repos.projects.getById(wt.projectId);
      if (!project) continue;
      removable.push({ worktree: wt, project });
    }

    if (!forceDirty) {
      const dirtyWorktrees: DirtyWorktreeInfo[] = [];
      for (const entry of removable) {
        const dirty = await this.options.gitWorktree.inspectDirtyWorktree(
          entry.worktree,
          entry.project.name,
        );
        if (dirty) {
          dirtyWorktrees.push(dirty);
        }
      }
      if (dirtyWorktrees.length > 0) {
        throw new CodeSessionError(
          409,
          'DIRTY_WORKTREES',
          'One or more managed worktrees have uncommitted changes',
          { dirtyWorktrees },
        );
      }
    }

    return removable;
  }

  private async archiveSingleSession(
    workspaceId: string,
    codeSession: CodeSession,
    opts?: { forceDirty?: boolean },
  ): Promise<ArchiveCodeSessionResponse> {
    const forceDirty = Boolean(opts?.forceDirty);
    const removable = await this.inspectRemovableManagedWorktrees(
      workspaceId,
      codeSession.id,
      forceDirty,
    );

    if (this.activeTurns.has(codeSession.id)) {
      await this.stopTurn(workspaceId, codeSession.id);
    }
    await this.options.approvalGate.cancelForCodeSession(codeSession.id, 'Code Session archived');
    await this.sessionPool.evict(this.makePoolKey(workspaceId, codeSession.id));
    this.sessionMountFingerprint.delete(codeSession.id);
    this.revokeCodeGitToken(codeSession.id);
    this.revokeCodeSessionToken(codeSession.id);

    const pointer = await this.options.storage.repos.sessions.getByKey(
      workspaceId,
      null,
      'code_session',
      codeSession.id,
    );
    if (pointer) {
      await this.options.storage.repos.sessions.upsert({
        ...pointer,
        state: 'parked',
      });
    }

    const removedWorktreeIds: string[] = [];
    for (const entry of removable) {
      const existedOnDisk = fs.existsSync(entry.worktree.path);
      await this.options.gitWorktree.removeManagedWorktree({
        repoRoot: entry.project.rootPath,
        appInternalRoot: this.appInternalRoot,
        worktreePath: entry.worktree.path,
        force: forceDirty,
      });
      if (existedOnDisk) {
        removedWorktreeIds.push(entry.worktree.id);
      }
    }

    await this.options.storage.repos.codeSessions.releaseWriterLocks(codeSession.id);
    const freshSession =
      (await this.options.storage.repos.codeSessions.getById(codeSession.id)) ?? codeSession;
    const archived = await this.options.storage.repos.codeSessions.upsert({
      ...freshSession,
      status: 'archived',
      updatedAt: new Date().toISOString(),
    });
    this.runtimeStates.delete(codeSession.id);
    this.pendingHandoffs.delete(codeSession.id);

    this.options.wsHub.broadcast(workspaceId, 'code_session.archived', {
      codeSession: archived,
      removedWorktreeIds,
    });

    return { codeSession: archived, removedWorktreeIds };
  }

  public async archiveCodeSession(
    workspaceId: string,
    codeSessionId: string,
    opts?: { forceDirty?: boolean },
  ): Promise<ArchiveCodeSessionResponse> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }
    return this.tree.archiveSubtree(workspaceId, codeSessionId, opts);
  }

  /**
   * Archives a finished, idle, clean direct child Agent on behalf of its parent Agent.
   * Refuses if the target is not a direct child, is running/waiting approval, has dirty
   * managed Worktrees, has an OPEN Pull Request, or has unpushed/unmerged local commits.
   */
  public async archiveChildCodeSession(
    workspaceId: string,
    parentCodeSessionId: string,
    targetCodeSessionId: string,
  ): Promise<ArchiveCodeSessionResponse & { alreadyArchived?: boolean }> {
    const target = await this.options.storage.repos.codeSessions.getById(targetCodeSessionId);
    if (!target || target.workspaceId !== workspaceId) {
      throw new CodeSessionError(
        404,
        'NOT_FOUND',
        `Code Session not found: ${targetCodeSessionId}`,
      );
    }
    if (target.parentCodeSessionId !== parentCodeSessionId) {
      throw new CodeSessionError(
        403,
        'FORBIDDEN',
        `Not authorized to archive Code Session "${targetCodeSessionId}": archive_code_session is limited to direct child Agents.`,
      );
    }
    if (target.status === 'archived') {
      return { codeSession: target, removedWorktreeIds: [], alreadyArchived: true };
    }
    await this.assertSubtreeSafeForAutonomousArchive(workspaceId, target.id);
    return this.tree.archiveSubtree(workspaceId, target.id, { forceDirty: false });
  }

  /**
   * Enforces lifecycle safety guards for autonomous (Bot or parent Agent) archiving:
   * subtree must be idle with no pending Approvals, have no OPEN Pull Requests,
   * and have no unpushed/unmerged local commits on removable managed Worktrees.
   */
  public async assertSubtreeSafeForAutonomousArchive(
    workspaceId: string,
    codeSessionId: string,
  ): Promise<void> {
    await this.assertSubtreeIdleForArchive(workspaceId, codeSessionId);

    const subtree = await this.options.storage.repos.codeSessions.listSubtree(codeSessionId, {
      includeArchived: true,
    });
    const rootSession = subtree.find((s) => s.id === codeSessionId);
    let parentBranchByProject: Map<string, string> | null = null;
    if (rootSession?.parentCodeSessionId) {
      const parentMounts = await this.hydrateMounts(rootSession.parentCodeSessionId);
      parentBranchByProject = new Map();
      for (const m of parentMounts) {
        const live = await this.options.gitWorktree.getCurrentBranch(m.worktree.path);
        const branch = live ?? m.worktree.branch;
        if (branch) {
          parentBranchByProject.set(m.worktree.projectId, branch);
        }
      }
    }

    for (const member of subtree) {
      if (member.status !== 'active') continue;

      // 1. Refuse archiving while any Pull Request on the subtree is still OPEN.
      const bindings = await this.options.storage.repos.pullRequestBindings.listByCodeSession(
        member.id,
      );
      const openPr = bindings.find((b) => b.state === 'OPEN');
      if (openPr) {
        throw new CodeSessionError(
          409,
          'OPEN_PULL_REQUEST',
          `Cannot archive Agent "${member.title}" while Pull Request #${openPr.number} (${openPr.url}) is still OPEN. Singularity will automatically vacuum it once the Pull Request is merged or closed.`,
          {
            codeSessionId: member.id,
            pullRequestNumber: openPr.number,
            pullRequestUrl: openPr.url,
          },
        );
      }

      // 2. Refuse archiving if a removable managed Worktree has local commits not
      // pushed to origin and not merged into the Project default branch (or parent branch).
      const removable = await this.inspectRemovableManagedWorktrees(workspaceId, member.id, true);
      for (const entry of removable) {
        const liveBranch =
          (await this.options.gitWorktree.getCurrentBranch(entry.worktree.path)) ??
          entry.worktree.branch;
        const candidateRefs: string[] = [
          entry.project.defaultBranch,
          `refs/remotes/origin/${entry.project.defaultBranch}`,
        ];
        if (liveBranch) {
          candidateRefs.push(`refs/remotes/origin/${liveBranch}`);
        }
        const parentBranch = parentBranchByProject?.get(entry.project.id);
        if (parentBranch) {
          candidateRefs.push(parentBranch);
        }
        const unintegrated = await this.options.gitWorktree.countUnintegratedCommits(
          entry.worktree.path,
          candidateRefs,
        );
        if (unintegrated > 0) {
          throw new CodeSessionError(
            409,
            'UNINTEGRATED_COMMITS',
            `Cannot archive Agent "${member.title}": branch "${liveBranch ?? 'HEAD'}" has ${unintegrated} local commit${unintegrated === 1 ? '' : 's'} not pushed to origin or merged into "${entry.project.defaultBranch}". Push/open a Pull Request or merge the branch first.`,
            {
              codeSessionId: member.id,
              worktreeId: entry.worktree.id,
              branch: liveBranch,
              unintegratedCommits: unintegrated,
            },
          );
        }
      }
    }
  }

  /**
   * Ensures every active member of a session subtree is idle and has no pending Approvals
   * before an autonomous (Bot or parent Agent) archive proceeds.
   */
  public async assertSubtreeIdleForArchive(
    workspaceId: string,
    codeSessionId: string,
  ): Promise<void> {
    const subtree = await this.options.storage.repos.codeSessions.listSubtree(codeSessionId, {
      includeArchived: true,
    });
    for (const member of subtree) {
      if (member.status !== 'active') continue;
      const runtimeState = this.getRuntimeState(member.id);
      if (runtimeState !== 'idle') {
        throw new CodeSessionError(
          409,
          'INVALID_STATE',
          `Cannot archive Code Session "${codeSessionId}" while "${member.title}" is ${runtimeState}.`,
        );
      }
      const pendingApprovals = await this.options.storage.repos.approvals.list(workspaceId, {
        status: 'pending',
        codeSessionId: member.id,
      });
      if (pendingApprovals.length > 0) {
        throw new CodeSessionError(
          409,
          'INVALID_STATE',
          `Cannot archive Code Session "${codeSessionId}" while "${member.title}" has pending Approvals.`,
        );
      }
    }
  }

  public async reopenCodeSession(
    workspaceId: string,
    codeSessionId: string,
  ): Promise<ReopenCodeSessionResponse> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }

    if (codeSession.status !== 'archived') {
      const mounts = await this.hydrateMounts(codeSessionId);
      return { codeSession, mounts, warnings: [] };
    }

    const rawMounts = await this.options.storage.repos.codeSessions.listMounts(codeSessionId);
    const warnings: string[] = [];
    const activeMounts: CodeSessionMountDetail[] = [];

    for (const mount of rawMounts) {
      const wt = await this.options.storage.repos.worktrees.getById(mount.worktreeId);
      if (!wt) {
        await this.options.storage.repos.codeSessions.removeMount(codeSessionId, mount.worktreeId);
        continue;
      }
      const project = await this.options.storage.repos.projects.getById(wt.projectId);
      if (!project) {
        warnings.push(`Project for worktree "${wt.path}" no longer exists`);
        await this.options.storage.repos.codeSessions.removeMount(codeSessionId, wt.id);
        continue;
      }

      if (wt.origin === 'managed') {
        if (fs.existsSync(wt.path)) {
          activeMounts.push({ ...mount, worktree: wt, projectName: project.name });
          continue;
        }
        const recreated = await this.options.gitWorktree.recreateManagedWorktree({
          project,
          worktreePath: wt.path,
          branch: wt.branch,
        });
        if (recreated.kind === 'recreated') {
          warnings.push(...recreated.warnings);
          const updatedWt =
            recreated.path !== wt.path
              ? await this.options.storage.repos.worktrees.upsert({ ...wt, path: recreated.path })
              : wt;
          activeMounts.push({ ...mount, worktree: updatedWt, projectName: project.name });
        } else if (recreated.kind === 'mounted_existing') {
          const existingAtPath = await this.options.storage.repos.worktrees.getByPath(
            workspaceId,
            recreated.path,
          );
          if (existingAtPath && existingAtPath.id !== wt.id) {
            await this.options.storage.repos.codeSessions.removeMount(codeSessionId, wt.id);
            const newMount = await this.options.storage.repos.codeSessions.upsertMount({
              workspaceId,
              codeSessionId,
              worktreeId: existingAtPath.id,
              role: 'reader',
              mountedAt: mount.mountedAt,
            });
            activeMounts.push({
              ...newMount,
              worktree: existingAtPath,
              projectName: project.name,
            });
          } else {
            const newMountedWt = await this.options.storage.repos.worktrees.upsert({
              id: `wt_${crypto.randomUUID()}`,
              workspaceId,
              projectId: project.id,
              origin: 'mounted',
              path: recreated.path,
              branch: wt.branch,
              createdByCodeSessionId: null,
              createdAt: new Date().toISOString(),
            });
            await this.options.storage.repos.codeSessions.removeMount(codeSessionId, wt.id);
            const newMount = await this.options.storage.repos.codeSessions.upsertMount({
              workspaceId,
              codeSessionId,
              worktreeId: newMountedWt.id,
              role: 'reader',
              mountedAt: mount.mountedAt,
            });
            activeMounts.push({
              ...newMount,
              worktree: newMountedWt,
              projectName: project.name,
            });
          }
        } else {
          warnings.push(recreated.warning);
          await this.options.storage.repos.codeSessions.removeMount(codeSessionId, wt.id);
        }
      } else {
        if (fs.existsSync(wt.path)) {
          activeMounts.push({ ...mount, worktree: wt, projectName: project.name });
        } else {
          warnings.push(`Mounted worktree path no longer exists: ${wt.path}`);
          await this.options.storage.repos.codeSessions.removeMount(codeSessionId, wt.id);
        }
      }
    }

    const reopened = await this.options.storage.repos.codeSessions.upsert({
      ...codeSession,
      status: 'active',
      updatedAt: new Date().toISOString(),
    });
    this.runtimeStates.set(codeSessionId, 'idle');

    this.options.wsHub.broadcast(workspaceId, 'code_session.reopened', {
      codeSession: reopened,
      mounts: activeMounts,
      warnings,
    });

    return {
      codeSession: reopened,
      mounts: activeMounts,
      warnings,
    };
  }

  private async deleteSingleSession(
    workspaceId: string,
    codeSession: CodeSession,
    opts?: { forceDirty?: boolean },
  ): Promise<DeleteCodeSessionResponse> {
    const forceDirty = Boolean(opts?.forceDirty);
    const removable = await this.inspectRemovableManagedWorktrees(
      workspaceId,
      codeSession.id,
      forceDirty,
    );

    if (this.activeTurns.has(codeSession.id)) {
      await this.stopTurn(workspaceId, codeSession.id);
    }
    await this.options.approvalGate.cancelForCodeSession(codeSession.id, 'Code Session deleted');
    await this.sessionPool.evict(this.makePoolKey(workspaceId, codeSession.id));
    this.sessionMountFingerprint.delete(codeSession.id);
    this.revokeCodeGitToken(codeSession.id);
    this.revokeCodeSessionToken(codeSession.id);

    const removedWorktreeIds: string[] = [];
    for (const entry of removable) {
      const existedOnDisk = fs.existsSync(entry.worktree.path);
      await this.options.gitWorktree.removeManagedWorktree({
        repoRoot: entry.project.rootPath,
        appInternalRoot: this.appInternalRoot,
        worktreePath: entry.worktree.path,
        force: forceDirty,
      });
      if (existedOnDisk) {
        removedWorktreeIds.push(entry.worktree.id);
      }
    }

    const pointer = await this.options.storage.repos.sessions.getByKey(
      workspaceId,
      null,
      'code_session',
      codeSession.id,
    );
    if (pointer) {
      await this.options.storage.repos.sessions.delete(pointer.id);
    }

    await this.options.storage.repos.codeSessions.delete(codeSession.id);

    for (const entry of removable) {
      const remainingMounts = await this.options.storage.repos.codeSessions.listMountsByWorktree(
        entry.worktree.id,
      );
      if (remainingMounts.length === 0) {
        await this.options.storage.repos.worktrees.delete(entry.worktree.id);
      }
    }

    await fs.promises
      .rm(this.getAgentScratchDir(codeSession.id), { recursive: true, force: true })
      .catch(() => undefined);

    const ws =
      (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
      (await this.options.storage.repos.workspaces.getDefault());
    if (ws?.rootPath) {
      await fs.promises
        .rm(path.join(ws.rootPath, 'code-sessions', codeSession.id), {
          recursive: true,
          force: true,
        })
        .catch(() => undefined);
    }

    this.runtimeStates.delete(codeSession.id);
    this.pendingHandoffs.delete(codeSession.id);

    this.options.wsHub.broadcast(workspaceId, 'code_session.deleted', {
      codeSessionId: codeSession.id,
      removedWorktreeIds,
    });

    return {
      deleted: true,
      removedWorktreeIds,
    };
  }

  public async deleteCodeSession(
    workspaceId: string,
    codeSessionId: string,
    opts?: { forceDirty?: boolean },
  ): Promise<DeleteCodeSessionResponse> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }
    return this.tree.deleteSubtree(workspaceId, codeSessionId, opts);
  }

  private async resolveMountedWorktree(
    workspaceId: string,
    codeSessionId: string,
    worktreeId: string,
  ): Promise<Worktree> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }
    const mounts = await this.options.storage.repos.codeSessions.listMounts(codeSessionId);
    if (!mounts.some((m) => m.worktreeId === worktreeId)) {
      throw new CodeSessionError(
        404,
        'NOT_FOUND',
        `Worktree "${worktreeId}" is not mounted on Code Session "${codeSessionId}"`,
      );
    }
    const worktree = await this.options.storage.repos.worktrees.getById(worktreeId);
    if (!worktree || worktree.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Worktree not found: ${worktreeId}`);
    }
    return worktree;
  }

  public async listWorktreeFiles(
    workspaceId: string,
    codeSessionId: string,
    worktreeId: string,
    relPath?: string,
  ): Promise<WorktreeFileEntry[]> {
    const wt = await this.resolveMountedWorktree(workspaceId, codeSessionId, worktreeId);
    return this.options.gitWorktree.listWorktreeFiles(wt.path, relPath);
  }

  public async getWorktreeDiff(
    workspaceId: string,
    codeSessionId: string,
    worktreeId: string,
  ): Promise<WorktreeDiffResponse> {
    const wt = await this.resolveMountedWorktree(workspaceId, codeSessionId, worktreeId);
    return this.options.gitWorktree.getWorktreeDiff(wt.path);
  }

  public async bindPullRequest(
    workspaceId: string,
    codeSessionId: string,
    ref: string,
  ): Promise<CodeSessionPullRequestsResponse> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }

    const mounts = await this.hydrateMounts(codeSessionId);
    // Only resolve the repo host when parsing a short ref (owner/repo#N).
    let parsed = parsePullRequestRef(ref);
    if (parsed && !/^https?:\/\//i.test(ref.trim())) {
      const defaultHost = await this.resolveDefaultHostForMounts(mounts);
      parsed = parsePullRequestRef(ref, defaultHost);
    }
    if (!parsed) {
      throw new CodeSessionError(
        400,
        'INVALID_PR_REF',
        `Invalid Pull Request reference: "${ref}". Expected owner/repo#number or a GitHub Pull Request URL.`,
      );
    }

    const lookup = await this.options.gitWorktree.getPullRequestByIdentity(parsed, {
      refresh: true,
    });
    if (!lookup.ghAvailable) {
      throw new CodeSessionError(
        502,
        'GH_UNAVAILABLE',
        'GitHub CLI (gh) is unavailable or failed to confirm the Pull Request.',
      );
    }
    if (lookup.notFound || !lookup.prStatus) {
      throw new CodeSessionError(
        404,
        'PR_NOT_FOUND',
        `Pull Request not found: ${parsed.owner}/${parsed.repo}#${parsed.number}`,
      );
    }

    const canonicalIdentity = normalizePullRequestIdentity(
      parsePullRequestIdentityFromUrl(lookup.prStatus.url) ?? parsed,
    );
    const repo = this.options.storage.repos.pullRequestBindings;
    const existing = await repo.getByIdentity(codeSessionId, canonicalIdentity);
    if (existing) {
      // Duplicate bind is a 200 no-op preserving the existing origin.
      return this.buildPullRequestAssociations(codeSessionId, mounts);
    }

    await this.recordPullRequestBinding({
      workspaceId,
      codeSessionId,
      identity: canonicalIdentity,
      prStatus: lookup.prStatus,
      origin: 'manual',
      clearUnbind: true,
    });

    const associations = await this.buildPullRequestAssociations(codeSessionId, mounts);
    this.broadcastPullRequestsUpdated(workspaceId, codeSessionId, associations);
    return associations;
  }

  public async unbindPullRequest(
    workspaceId: string,
    codeSessionId: string,
    identityInput: PullRequestIdentityInput,
  ): Promise<CodeSessionPullRequestsResponse> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }

    const mounts = await this.hydrateMounts(codeSessionId);
    const host = identityInput.host?.trim()
      ? identityInput.host.trim().toLowerCase()
      : await this.resolveDefaultHostForMounts(mounts);
    const identity = normalizePullRequestIdentity({
      host,
      owner: identityInput.owner,
      repo: identityInput.repo,
      number: identityInput.number,
    });

    const repo = this.options.storage.repos.pullRequestBindings;
    const existing = await repo.getByIdentity(codeSessionId, identity);
    if (!existing) {
      throw new CodeSessionError(
        404,
        'PR_BINDING_NOT_FOUND',
        `Pull Request is not bound to this Code Session: ${identity.owner}/${identity.repo}#${identity.number}`,
      );
    }

    await repo.deleteByIdentity(codeSessionId, identity);
    await repo.upsertUnbind({
      workspaceId,
      codeSessionId,
      host: identity.host,
      owner: identity.owner,
      repo: identity.repo,
      number: identity.number,
      unboundAt: new Date().toISOString(),
    });

    const currentPin = await repo.getPin(codeSessionId);
    if (currentPin && pullRequestIdentitiesEqual(currentPin, identity)) {
      await repo.setPin(codeSessionId, null);
    }

    const associations = await this.buildPullRequestAssociations(codeSessionId, mounts);
    this.broadcastPullRequestsUpdated(workspaceId, codeSessionId, associations);
    return associations;
  }

  public async pinPullRequest(
    workspaceId: string,
    codeSessionId: string,
    identityInput: PullRequestIdentityInput,
  ): Promise<CodeSessionPullRequestsResponse> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }

    const mounts = await this.hydrateMounts(codeSessionId);
    const host = identityInput.host?.trim()
      ? identityInput.host.trim().toLowerCase()
      : await this.resolveDefaultHostForMounts(mounts);
    const identity = normalizePullRequestIdentity({
      host,
      owner: identityInput.owner,
      repo: identityInput.repo,
      number: identityInput.number,
    });

    const repo = this.options.storage.repos.pullRequestBindings;
    const existing = await repo.getByIdentity(codeSessionId, identity);
    if (!existing) {
      throw new CodeSessionError(
        404,
        'PR_BINDING_NOT_FOUND',
        `Cannot pin an unbound Pull Request: ${identity.owner}/${identity.repo}#${identity.number}`,
      );
    }

    await repo.setPin(codeSessionId, identity);
    const associations = await this.buildPullRequestAssociations(codeSessionId, mounts);
    this.broadcastPullRequestsUpdated(workspaceId, codeSessionId, associations);
    return associations;
  }

  public async unpinPullRequest(
    workspaceId: string,
    codeSessionId: string,
  ): Promise<CodeSessionPullRequestsResponse> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }

    const repo = this.options.storage.repos.pullRequestBindings;
    await repo.setPin(codeSessionId, null);
    const associations = await this.buildPullRequestAssociations(codeSessionId);
    this.broadcastPullRequestsUpdated(workspaceId, codeSessionId, associations);
    return associations;
  }

  public async lookupAndBindPullRequestsForSession(
    workspaceId: string,
    codeSessionId: string,
    mounts: readonly CodeSessionMountDetail[],
  ): Promise<CodeSessionPullRequestsResponse> {
    let changed = false;

    for (const mount of mounts) {
      if (!fs.existsSync(mount.worktree.path)) continue;
      const headBranch = await this.options.gitWorktree.getCurrentBranch(mount.worktree.path);
      if (!headBranch) continue;

      const listRes = await this.options.gitWorktree.listPullRequestsForHead(
        mount.worktree.path,
        headBranch,
      );
      if (!listRes.ghAvailable) continue;

      for (const prStatus of listRes.pullRequests) {
        const identity = parsePullRequestIdentityFromUrl(prStatus.url);
        if (!identity) continue;
        const normalized = normalizePullRequestIdentity(identity);

        const res = await this.recordPullRequestBinding({
          workspaceId,
          codeSessionId,
          identity: normalized,
          prStatus,
          origin: 'lookup',
          clearUnbind: false,
          respectUnbind: true,
        });
        if (!res.skipped) {
          changed = true;
        }
      }
    }

    const associations = await this.buildPullRequestAssociations(codeSessionId, mounts);
    if (changed) {
      this.broadcastPullRequestsUpdated(workspaceId, codeSessionId, associations);
    }
    return associations;
  }

  public async refreshPullRequestsForAllSessions(
    workspaceId: string,
    opts?: {
      refresh?: boolean;
      status?: 'active' | 'archived' | 'all';
      skipVacuumHook?: boolean;
    },
  ): Promise<void> {
    const sessions = await this.options.storage.repos.codeSessions.list(workspaceId, {
      status: opts?.status ?? 'active',
    });
    const repo = this.options.storage.repos.pullRequestBindings;
    const limiter = createConcurrencyLimiter(4);

    await Promise.all(
      sessions.map((session) =>
        limiter(async () => {
          const mounts = await this.hydrateMounts(session.id);

          // 1. Refresh existing bindings by identity (never auto-unbind on 404 or gh failure).
          const existingBindings = await repo.listByCodeSession(session.id);
          for (const binding of existingBindings) {
            const lookup = await this.options.gitWorktree.getPullRequestByIdentity(
              {
                host: binding.host,
                owner: binding.owner,
                repo: binding.repo,
                number: binding.number,
              },
              { refresh: opts?.refresh },
            );
            if (lookup.prStatus) {
              const now = new Date().toISOString();
              await repo.updateSnapshot(
                session.id,
                {
                  host: binding.host,
                  owner: binding.owner,
                  repo: binding.repo,
                  number: binding.number,
                },
                toPullRequestSnapshotPatch(lookup.prStatus, now),
              );
            }
          }

          // 2. Discover PRs by live HEAD branch on every mount whose path exists on disk.
          for (const mount of mounts) {
            if (!fs.existsSync(mount.worktree.path)) continue;
            const headBranch = await this.options.gitWorktree.getCurrentBranch(mount.worktree.path);
            if (!headBranch) continue;

            const listRes = await this.options.gitWorktree.listPullRequestsForHead(
              mount.worktree.path,
              headBranch,
            );
            if (!listRes.ghAvailable) continue;

            for (const prStatus of listRes.pullRequests) {
              const identity = parsePullRequestIdentityFromUrl(prStatus.url);
              if (!identity) continue;
              const normalized = normalizePullRequestIdentity(identity);

              await this.recordPullRequestBinding({
                workspaceId,
                codeSessionId: session.id,
                identity: normalized,
                prStatus,
                origin: 'lookup',
                clearUnbind: false,
                respectUnbind: true,
              });
            }
          }

          const associations = await this.buildPullRequestAssociations(session.id, mounts);
          this.broadcastPullRequestsUpdated(workspaceId, session.id, associations);
        }),
      ),
    );

    if (!opts?.skipVacuumHook && this.onPullRequestsRefreshed) {
      for (const session of sessions) {
        if (session.status !== 'active') continue;
        try {
          await this.onPullRequestsRefreshed(workspaceId, session.id);
        } catch {
          // Best-effort vacuum hook; never fail PR refresh.
        }
      }
    }
  }

  public async getPrStatus(
    workspaceId: string,
    codeSessionId: string,
    opts?: { refresh?: boolean },
  ): Promise<CodeSessionPrStatusResponse> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }

    const mounts = await this.hydrateMounts(codeSessionId);
    const worktrees: CodeSessionPrStatusResponse['worktrees'] = {};
    let ghAvailable = true;

    for (const detail of mounts) {
      const res = await this.options.gitWorktree.getPullRequestStatus(detail.worktree.path, opts);
      worktrees[detail.worktree.id] = res.prStatus;
      if (!res.ghAvailable) {
        ghAvailable = false;
      }
    }

    return { worktrees, ghAvailable };
  }

  public async resolveWritableWorktreeIdForSession(
    workspaceId: string,
    codeSessionId: string,
    requestedWorktreeId?: string,
  ): Promise<string> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }
    const mounts = await this.hydrateMounts(codeSessionId);
    if (requestedWorktreeId) {
      const mount = mounts.find((m) => m.worktreeId === requestedWorktreeId);
      if (!mount) {
        throw new CodeSessionError(
          404,
          'NOT_FOUND',
          `Worktree ${requestedWorktreeId} is not mounted on Code Session ${codeSessionId}`,
        );
      }
      if (mount.role !== 'writer') {
        throw new CodeSessionError(
          403,
          'FORBIDDEN',
          `Worktree ${requestedWorktreeId} is mounted read-only`,
        );
      }
      return mount.worktreeId;
    }
    const writer = mounts.find((m) => m.role === 'writer');
    if (writer) return writer.worktreeId;
    if (mounts.length === 0) {
      throw new CodeSessionError(400, 'INVALID_STATE', 'Code Session has no mounted worktrees');
    }
    throw new CodeSessionError(403, 'FORBIDDEN', 'Code Session has no writable mounted Worktree');
  }

  public async fetchWorktree(
    workspaceId: string,
    codeSessionId: string,
    worktreeId: string,
    input?: { branch?: string; prune?: boolean },
    opts?: { actorKind?: 'human' | 'provider' },
  ): Promise<FetchWorktreeResponse> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }
    const mounts = await this.hydrateMounts(codeSessionId);
    const mount = mounts.find((m) => m.worktreeId === worktreeId);
    if (!mount) {
      throw new CodeSessionError(
        404,
        'NOT_FOUND',
        `Worktree ${worktreeId} is not mounted on Code Session ${codeSessionId}`,
      );
    }
    const actorKind = opts?.actorKind ?? 'human';
    if (actorKind === 'provider' && mount.role !== 'writer') {
      throw new CodeSessionError(403, 'FORBIDDEN', 'Cannot fetch a read-only mounted Worktree');
    }

    const branch = input?.branch !== undefined ? assertValidGitBranchName(input.branch) : undefined;

    return this.options.gitWorktree.fetchWorktree({
      worktreePath: mount.worktree.path,
      ...(branch ? { branch } : {}),
      ...(input?.prune ? { prune: true } : {}),
    });
  }

  public async pullWorktreeBranch(
    workspaceId: string,
    codeSessionId: string,
    worktreeId: string,
    input?: { branch?: string; rebase?: boolean },
    opts?: { actorKind?: 'human' | 'provider' },
  ): Promise<PullWorktreeBranchResponse> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }
    const mounts = await this.hydrateMounts(codeSessionId);
    const mount = mounts.find((m) => m.worktreeId === worktreeId);
    if (!mount) {
      throw new CodeSessionError(
        404,
        'NOT_FOUND',
        `Worktree ${worktreeId} is not mounted on Code Session ${codeSessionId}`,
      );
    }
    const actorKind = opts?.actorKind ?? 'human';
    if (actorKind === 'provider' && mount.role !== 'writer') {
      throw new CodeSessionError(403, 'FORBIDDEN', 'Cannot pull into a read-only mounted Worktree');
    }

    const project = await this.options.storage.repos.projects.getById(mount.worktree.projectId);
    const defaultBranch = project?.defaultBranch ?? 'main';
    const liveBranch = await this.options.gitWorktree.getCurrentBranch(mount.worktree.path);
    if (!liveBranch) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        'Cannot pull into a detached HEAD. Checkout a branch first.',
        400,
      );
    }
    assertValidGitBranchName(liveBranch);
    const remoteBranch =
      input?.branch !== undefined ? assertValidGitBranchName(input.branch) : liveBranch;

    await this.options.gitWorktree.assertCleanWorktree(mount.worktree.path);

    const rebase = Boolean(input?.rebase);
    if (actorKind === 'provider' && codeSession.autonomyPolicy === 'code_default') {
      const ws =
        (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
        (await this.options.storage.repos.workspaces.getDefault());
      const activeTurn = this.activeTurns.get(codeSessionId);
      const command = rebase
        ? `git pull --rebase origin ${remoteBranch}`
        : `git pull --ff-only origin ${remoteBranch}`;
      const modeLabel = rebase ? '--rebase' : '--ff-only';
      const title =
        remoteBranch === liveBranch
          ? `Pull branch "${liveBranch}" from origin (${modeLabel})`
          : `Pull branch "${remoteBranch}" from origin into "${liveBranch}" (${modeLabel})`;
      const decision = await this.options.approvalGate.requestCodeSessionPermission({
        workspaceId,
        codeSessionId,
        messageId: activeTurn?.messageId ?? null,
        turnId: activeTurn?.turnId,
        autonomyPolicy: codeSession.autonomyPolicy,
        category: 'shell',
        title,
        payload: {
          command,
          action: 'pull_worktree_branch',
          worktreeId,
          remoteBranch,
          ...(rebase ? { rebase: true } : {}),
        },
        cwd: mount.worktree.path,
        defaultBranchesByWorktree: new Map([[mount.worktree.path, defaultBranch]]),
        currentBranchesByWorktree: new Map([[mount.worktree.path, liveBranch]]),
        writableWorktreePaths: mounts
          .filter((m) => m.role === 'writer')
          .map((m) => m.worktree.path),
        readOnlyWorktreePaths: mounts
          .filter((m) => m.role !== 'writer')
          .map((m) => m.worktree.path),
        workspaceRoot: ws?.rootPath ?? '',
        appInternalRoot: this.appInternalRoot,
        onWaitStateChange: async (state) => {
          if (!this.activeTurns.has(codeSessionId)) return;
          this.runtimeStates.set(codeSessionId, state);
          const latestSession =
            (await this.options.storage.repos.codeSessions.getById(codeSessionId)) ?? codeSession;
          await this.broadcastUpdated(workspaceId, latestSession);
        },
      });
      if (decision === 'deny') {
        throw new CodeSessionError(403, 'FORBIDDEN', 'Pull denied by human approval');
      }
    }

    const result = await this.options.gitWorktree.pullWorktreeBranch({
      worktreePath: mount.worktree.path,
      branch: remoteBranch,
      ...(rebase ? { rebase: true } : {}),
    });
    void this.refreshPrStatusesAndBroadcast(
      workspaceId,
      codeSessionId,
      mounts.map((m) => m.worktree),
    ).catch(() => undefined);
    return result;
  }

  public async pushWorktreeBranch(
    workspaceId: string,
    codeSessionId: string,
    worktreeId: string,
    opts?: { actorKind?: 'human' | 'provider'; force?: boolean },
  ): Promise<PushWorktreeBranchResponse> {
    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }
    const mounts = await this.hydrateMounts(codeSessionId);
    const mount = mounts.find((m) => m.worktreeId === worktreeId);
    if (!mount) {
      throw new CodeSessionError(
        404,
        'NOT_FOUND',
        `Worktree ${worktreeId} is not mounted on Code Session ${codeSessionId}`,
      );
    }
    const actorKind = opts?.actorKind ?? 'human';
    if (actorKind === 'provider' && mount.role !== 'writer') {
      throw new CodeSessionError(403, 'FORBIDDEN', 'Cannot push a read-only mounted Worktree');
    }

    const project = await this.options.storage.repos.projects.getById(mount.worktree.projectId);
    const defaultBranch = project?.defaultBranch ?? 'main';
    const liveBranch = await this.options.gitWorktree.getCurrentBranch(mount.worktree.path);
    if (!liveBranch) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        'Cannot push from a detached HEAD. Checkout a feature branch first.',
        400,
      );
    }
    if (liveBranch === defaultBranch) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        `Refusing to push directly to default branch "${defaultBranch}" from Code Session.`,
        400,
      );
    }
    assertValidGitBranchName(liveBranch);

    const force = Boolean(opts?.force);
    if (actorKind === 'provider' && (codeSession.autonomyPolicy === 'code_default' || force)) {
      const ws =
        (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
        (await this.options.storage.repos.workspaces.getDefault());
      const activeTurn = this.activeTurns.get(codeSessionId);
      const command = force
        ? `git push --force-with-lease -u origin ${liveBranch}`
        : `git push -u origin ${liveBranch}`;
      const title = force
        ? `Force-push branch "${liveBranch}" to origin (--force-with-lease)`
        : `Push branch "${liveBranch}" to origin`;
      const decision = await this.options.approvalGate.requestCodeSessionPermission({
        workspaceId,
        codeSessionId,
        messageId: activeTurn?.messageId ?? null,
        turnId: activeTurn?.turnId,
        autonomyPolicy: codeSession.autonomyPolicy,
        category: 'shell',
        title,
        payload: {
          command,
          action: 'push_worktree_branch',
          worktreeId,
          ...(force ? { force: true } : {}),
        },
        cwd: mount.worktree.path,
        defaultBranchesByWorktree: new Map([[mount.worktree.path, defaultBranch]]),
        currentBranchesByWorktree: new Map([[mount.worktree.path, liveBranch]]),
        writableWorktreePaths: mounts
          .filter((m) => m.role === 'writer')
          .map((m) => m.worktree.path),
        readOnlyWorktreePaths: mounts
          .filter((m) => m.role !== 'writer')
          .map((m) => m.worktree.path),
        workspaceRoot: ws?.rootPath ?? '',
        appInternalRoot: this.appInternalRoot,
        ...(activeTurn?.approvalTimeoutMs
          ? { approvalTimeoutMs: activeTurn.approvalTimeoutMs }
          : {}),
        onWaitStateChange: async (state, approval) => {
          if (!this.activeTurns.has(codeSessionId) || activeTurn?.cancelled) return;
          this.runtimeStates.set(codeSessionId, state);
          const latestSession =
            (await this.options.storage.repos.codeSessions.getById(codeSessionId)) ?? codeSession;
          await this.broadcastUpdated(workspaceId, latestSession);
          if (activeTurn) {
            await this.turnLifecycleListener?.onApprovalWaitStateChange?.({
              workspaceId,
              codeSessionId,
              turnId: activeTurn.turnId,
              state,
              approval,
            });
          }
        },
      });
      if (decision === 'deny') {
        throw new CodeSessionError(403, 'FORBIDDEN', 'Push denied by human approval');
      }
    }

    const result = await this.options.gitWorktree.pushWorktreeBranch({
      worktreePath: mount.worktree.path,
      defaultBranch,
      ...(force ? { force: true } : {}),
    });
    void this.refreshPrStatusesAndBroadcast(
      workspaceId,
      codeSessionId,
      mounts.map((m) => m.worktree),
    ).catch(() => undefined);
    return result;
  }

  public async openOrEditPullRequest(
    workspaceId: string,
    codeSessionId: string,
    worktreeId: string,
    input: OpenPullRequestInput,
    opts?: { actorKind?: 'human' | 'provider' },
  ): Promise<OpenPullRequestResponse> {
    if (input.forcePush && !input.pushFirst) {
      throw new GitWorktreeError('WORKTREE_ERROR', 'forcePush requires pushFirst: true.', 400);
    }

    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }
    const mounts = await this.hydrateMounts(codeSessionId);
    const mount = mounts.find((m) => m.worktreeId === worktreeId);
    if (!mount) {
      throw new CodeSessionError(
        404,
        'NOT_FOUND',
        `Worktree ${worktreeId} is not mounted on Code Session ${codeSessionId}`,
      );
    }
    const actorKind = opts?.actorKind ?? 'human';
    if (actorKind === 'provider' && mount.role !== 'writer') {
      throw new CodeSessionError(
        403,
        'FORBIDDEN',
        'Cannot open a PR for a read-only mounted Worktree',
      );
    }

    const project = await this.options.storage.repos.projects.getById(mount.worktree.projectId);
    const defaultBranch = project?.defaultBranch ?? 'main';
    const liveBranch = await this.options.gitWorktree.getCurrentBranch(mount.worktree.path);
    if (!liveBranch) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        'Cannot open a pull request from a detached HEAD.',
        400,
      );
    }
    if (liveBranch === defaultBranch) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        `Refusing to open a pull request from default branch "${defaultBranch}".`,
        400,
      );
    }
    assertValidGitBranchName(liveBranch);
    if (input.base !== undefined) {
      assertValidGitBranchName(input.base, 'base branch');
    }

    const shouldForcePush = Boolean(input.pushFirst && input.forcePush);
    if (
      actorKind === 'provider' &&
      (codeSession.autonomyPolicy === 'code_default' || shouldForcePush)
    ) {
      const ws =
        (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
        (await this.options.storage.repos.workspaces.getDefault());
      const activeTurn = this.activeTurns.get(codeSessionId);
      const command = shouldForcePush
        ? `git push --force-with-lease -u origin ${liveBranch}`
        : `gh pr create --title "${input.title}"`;
      const title = shouldForcePush
        ? `Force-push branch "${liveBranch}" (--force-with-lease) and open pull request "${input.title}"`
        : `Open pull request "${input.title}"`;
      const decision = await this.options.approvalGate.requestCodeSessionPermission({
        workspaceId,
        codeSessionId,
        messageId: activeTurn?.messageId ?? null,
        turnId: activeTurn?.turnId,
        autonomyPolicy: codeSession.autonomyPolicy,
        category: 'shell',
        title,
        payload: {
          command,
          action: 'open_pull_request',
          worktreeId,
          pushFirst: Boolean(input.pushFirst),
          ...(shouldForcePush ? { forcePush: true, prTitle: input.title } : {}),
        },
        cwd: mount.worktree.path,
        defaultBranchesByWorktree: new Map([[mount.worktree.path, defaultBranch]]),
        currentBranchesByWorktree: new Map([[mount.worktree.path, liveBranch]]),
        writableWorktreePaths: mounts
          .filter((m) => m.role === 'writer')
          .map((m) => m.worktree.path),
        readOnlyWorktreePaths: mounts
          .filter((m) => m.role !== 'writer')
          .map((m) => m.worktree.path),
        workspaceRoot: ws?.rootPath ?? '',
        appInternalRoot: this.appInternalRoot,
        ...(activeTurn?.approvalTimeoutMs
          ? { approvalTimeoutMs: activeTurn.approvalTimeoutMs }
          : {}),
        onWaitStateChange: async (state, approval) => {
          if (!this.activeTurns.has(codeSessionId) || activeTurn?.cancelled) return;
          this.runtimeStates.set(codeSessionId, state);
          const latestSession =
            (await this.options.storage.repos.codeSessions.getById(codeSessionId)) ?? codeSession;
          await this.broadcastUpdated(workspaceId, latestSession);
          if (activeTurn) {
            await this.turnLifecycleListener?.onApprovalWaitStateChange?.({
              workspaceId,
              codeSessionId,
              turnId: activeTurn.turnId,
              state,
              approval,
            });
          }
        },
      });
      if (decision === 'deny') {
        throw new CodeSessionError(
          403,
          'FORBIDDEN',
          'Pull request creation denied by human approval',
        );
      }
    }

    const result = await this.options.gitWorktree.openOrEditPullRequest({
      worktreePath: mount.worktree.path,
      defaultBranch,
      title: input.title,
      body: input.body,
      draft: input.draft,
      base: input.base,
      pushFirst: input.pushFirst,
      ...(shouldForcePush ? { forcePush: true } : {}),
    });

    const prIdentity = parsePullRequestIdentityFromUrl(result.prStatus.url);
    if (prIdentity) {
      await this.recordPullRequestBinding({
        workspaceId,
        codeSessionId,
        identity: prIdentity,
        prStatus: result.prStatus,
        origin: 'session_action',
        clearUnbind: true,
      });
      const associations = await this.buildPullRequestAssociations(codeSessionId, mounts);
      this.broadcastPullRequestsUpdated(workspaceId, codeSessionId, associations);
    }

    void this.refreshPrStatusesAndBroadcast(
      workspaceId,
      codeSessionId,
      mounts.map((m) => m.worktree),
    ).catch(() => undefined);
    return result;
  }

  public async closeAllSessions(): Promise<void> {
    await this.stopAll();
    for (const codeSessionId of Array.from(this.codeGitTokensBySession.keys())) {
      this.revokeCodeGitToken(codeSessionId);
    }
    for (const codeSessionId of Array.from(this.codeSessionTokensBySession.keys())) {
      this.revokeCodeSessionToken(codeSessionId);
    }
    await this.sessionPool.closeAll();
  }
}

export { GitWorktreeError };
