import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import {
  BotMemorySettingsSchema,
  ChecklistSchema,
  PolicyRuleSchema,
  finalizeChecklistInFlight,
  finalizeInFlightBlocks,
  ProviderModelCatalogSchema,
  RoutineTargetSchema,
  TurnUsageSchema,
  WorkspaceSettingsSchema,
  ATTACHMENT_MAX_MESSAGE_BYTES,
  ATTACHMENT_MAX_PER_MESSAGE,
  type ActorKind,
  type AgentRun,
  type AgentRunStatus,
  type Approval,
  type Attachment,
  type AttachmentKind,
  type ApprovalCategory,
  type ApprovalStatus,
  type AuditLog,
  type AuthStatus,
  type AutonomyPolicy,
  type Bot,
  type BotAvatar,
  type BotMemorySettings,
  type Checklist,
  type CodeAutonomyPolicy,
  type CodeMessage,
  type CodeMessageAuthorKind,
  type CodeMode,
  type CodeSession,
  type CodeSessionLastTurnStatus,
  type CodeSessionLifecycle,
  type CodeSessionMount,
  type CodeSessionMountRole,
  type CodeSessionStatus,
  type CodeSessionTurnInitiator,
  type Conversation,
  type ConversationKind,
  type ConversationMember,
  type DriverCapabilities,
  type McpServerConfig,
  type McpServerRecord,
  type MemoryGardenRun,
  type MemoryGardenRunStatus,
  type MemoryGardenRunTrigger,
  type Message,
  type MessageBlock,
  type MessageStatus,
  type PluginManifest,
  type PluginRecord,
  type UserLayerItemKind,
  type UserLayerItemRecord,
  type PolicyRule,
  type Project,
  type ProviderContextSnapshot,
  type ProviderModelCatalog,
  type ProviderProfile,
  type ProviderUsagePoint,
  type TurnUsage,
  type PullRequestBindingOrigin,
  type PullRequestIdentity,
  type Routine,
  type RoutineOverlapPolicy,
  type RoutinePreCheck,
  type RoutinePreCheckOutput,
  type RoutineRetryPolicy,
  type RoutineRun,
  type RoutineRunStatus,
  type RoutineTrigger,
  type ServiceRecord,
  type ServiceRuntime,
  type ServiceRuntimeStatus,
  type SessionContextType,
  type SessionPointer,
  type SessionState,
  type Workspace,
  type Worktree,
  type WorktreeOrigin,
} from '@singularity/contracts';
import type {
  BotAutonomousState,
  BotPendingWake,
  BotPendingWakeKind,
  ClaimWriterLocksResult,
  CodeSessionPendingWake,
  CodeSessionPendingWakeKind,
  BindAttachmentsResult,
  DeleteChannelResult,
  MessageSearchHit,
  StoredAttachment,
  PullRequestBindingRecord,
  PullRequestUnbindRecord,
  StorageProvider,
  StorageRepositories,
} from '../repositories.js';
import { configureSqlitePragmas, runSqliteMigrations } from './migrations.js';
import * as schema from './schema.js';

export interface SqliteStorageOptions {
  /** File path or ':memory:' for ephemeral/test databases. */
  dbPath: string;
}

function parseJson<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

function parseNullableJson<T>(raw: string | null): T | null {
  return raw === null ? null : (JSON.parse(raw) as T);
}

function parseTurnUsageJson(raw: string | null | undefined): TurnUsage | null {
  if (!raw) return null;
  try {
    const parsed = TurnUsageSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function resolveUsageJson(
  incoming: TurnUsage | null | undefined,
  existing: string | null | undefined,
): string | null {
  if (incoming === undefined) return existing ?? null;
  if (incoming === null) return null;
  return JSON.stringify(incoming);
}

function parseChecklistJson(raw: string | null | undefined): Checklist | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    const result = ChecklistSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function parseApprovalRulesJson(raw: string | null | undefined): PolicyRule[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    const result = PolicyRuleSchema.array().safeParse(parsed);
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

function finalizeInFlightBlocksJson(rawBlocksJson: string): string {
  if (!rawBlocksJson) return rawBlocksJson;
  try {
    const parsed = JSON.parse(rawBlocksJson) as unknown;
    if (!Array.isArray(parsed)) return rawBlocksJson;
    const finalized = finalizeInFlightBlocks(parsed as MessageBlock[], 'cancelled');
    return JSON.stringify(finalized);
  } catch {
    return rawBlocksJson;
  }
}

/**
 * Escapes raw user search input into safe FTS5 quoted literal terms so punctuation
 * (hyphens, colons, quotes, parentheses, operators) cannot trigger FTS5 syntax errors.
 * Pure word tokens receive a trailing `*` prefix wildcard for responsive incremental
 * search (e.g. `Cmd+K` typing "pricin" matches "pricing").
 */
export function sanitizeFts5Query(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0 && /[\p{L}\p{N}]/u.test(token));
  if (tokens.length === 0) {
    return null;
  }
  return tokens
    .map((token) => {
      const escaped = token.replace(/"/g, '""');
      if (/^[\p{L}\p{N}_]+$/u.test(token)) {
        return `"${escaped}"*`;
      }
      return `"${escaped}"`;
    })
    .join(' ');
}

function toWorkspace(row: typeof schema.workspacesTable.$inferSelect): Workspace {
  return {
    id: row.id,
    name: row.name,
    rootPath: row.rootPath,
    baseSystemPrompt: row.baseSystemPrompt,
    maxAutonomousHops: row.maxAutonomousHops,
    isolationGlobalEnabled: row.isolationGlobalEnabled,
    settings: WorkspaceSettingsSchema.parse(parseJson<unknown>(row.settingsJson)),
    initialized: row.initialized,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function parseModelCatalog(raw: string | null | undefined): ProviderModelCatalog {
  if (!raw) {
    return ProviderModelCatalogSchema.parse({});
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return ProviderModelCatalogSchema.parse(parsed ?? {});
  } catch {
    return ProviderModelCatalogSchema.parse({});
  }
}

function parseProviderDirs(raw: string | null | undefined): string[] | null {
  if (raw == null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    if (!parsed.every((entry): entry is string => typeof entry === 'string')) {
      return null;
    }
    return parsed.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  } catch {
    return null;
  }
}

function toProviderProfile(row: typeof schema.providerProfilesTable.$inferSelect): ProviderProfile {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    driverId: row.driverId,
    name: row.name,
    commandOverride: row.commandOverride,
    args: parseJson<string[]>(row.argsJson),
    defaultModel: row.defaultModel,
    defaultReasoningLevel: row.defaultReasoningLevel ?? null,
    childDefaultModel: row.childDefaultModel ?? null,
    childDefaultReasoningLevel: row.childDefaultReasoningLevel ?? null,
    providerDirs: parseProviderDirs(row.providerDirsJson),
    envSecretRefs: parseJson<Record<string, string>>(row.envSecretRefsJson),
    capabilities: parseJson<DriverCapabilities>(row.capabilitiesJson),
    modelCatalog: parseModelCatalog(row.modelCatalogJson),
    authStatus: row.authStatus as AuthStatus,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function parseBotMemorySettings(raw: string | null | undefined): BotMemorySettings {
  if (!raw) {
    return BotMemorySettingsSchema.parse({});
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return BotMemorySettingsSchema.parse(parsed ?? {});
  } catch {
    return BotMemorySettingsSchema.parse({});
  }
}

function toBot(row: typeof schema.botsTable.$inferSelect): Bot {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    slug: row.slug,
    name: row.name,
    description: row.description,
    avatar: parseJson<BotAvatar>(row.avatarJson),
    defaultProviderProfileId: row.defaultProviderProfileId,
    defaultModel: row.defaultModel,
    defaultReasoningLevel: row.defaultReasoningLevel ?? null,
    defaultCodeProviderProfileId: row.defaultCodeProviderProfileId ?? null,
    defaultCodeModel: row.defaultCodeModel ?? null,
    defaultCodeReasoningLevel: row.defaultCodeReasoningLevel ?? null,
    instructions: row.instructions,
    overrideBasePrompt: row.overrideBasePrompt,
    autonomyPolicy: parseJson<AutonomyPolicy>(row.autonomyPolicyJson),
    isolationEnabled: row.isolationEnabled,
    mcpOverrides: parseJson<Record<string, boolean>>(row.mcpOverridesJson),
    skillOverrides: parseJson<Record<string, boolean>>(row.skillOverridesJson),
    memorySettings: parseBotMemorySettings(row.memorySettingsJson),
    lastGardenedAt: row.lastGardenedAt ?? null,
    lastGardenSummary: row.lastGardenSummary ?? null,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toConversation(row: typeof schema.conversationsTable.$inferSelect): Conversation {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    kind: row.kind as ConversationKind,
    title: row.title,
    topic: row.topic,
    parentConversationId: row.parentConversationId,
    parentMessageId: row.parentMessageId,
    defaultResponderBotId: row.defaultResponderBotId,
    selectedProviderProfileId: row.selectedProviderProfileId,
    selectedModelId: row.selectedModelId,
    selectedReasoningLevel: row.selectedReasoningLevel,
    checklist: parseChecklistJson(row.checklistJson),
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toPublicAttachment(attachment: StoredAttachment): Attachment {
  return {
    id: attachment.id,
    workspaceId: attachment.workspaceId,
    conversationId: attachment.conversationId,
    ...(attachment.codeSessionId !== undefined ? { codeSessionId: attachment.codeSessionId } : {}),
    messageId: attachment.messageId,
    filename: attachment.filename,
    mimeType: attachment.mimeType,
    kind: attachment.kind,
    byteSize: attachment.byteSize,
    createdAt: attachment.createdAt,
    expiresAt: attachment.expiresAt,
  };
}

function toStoredAttachment(row: typeof schema.attachmentsTable.$inferSelect): StoredAttachment {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    conversationId: row.conversationId,
    messageId: row.messageId,
    filename: row.filename,
    mimeType: row.mimeType,
    kind: row.kind as AttachmentKind,
    byteSize: row.byteSize,
    relativePath: row.relativePath,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

function toStoredCodeSessionAttachment(
  row: typeof schema.codeSessionAttachmentsTable.$inferSelect,
): StoredAttachment {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    conversationId: null,
    codeSessionId: row.codeSessionId,
    messageId: row.codeMessageId,
    filename: row.filename,
    mimeType: row.mimeType,
    kind: row.kind as AttachmentKind,
    byteSize: row.byteSize,
    relativePath: row.relativePath,
    draftKey: row.draftKey,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

function toMessage(
  row: typeof schema.messagesTable.$inferSelect,
  attachments: Attachment[] = [],
): Message {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    conversationId: row.conversationId,
    actor: {
      kind: row.actorKind as ActorKind,
      id: row.actorId,
      ...(row.actorDisplayName ? { displayName: row.actorDisplayName } : {}),
    },
    turnId: row.turnId,
    providerProfileId: row.providerProfileId,
    model: row.model ?? null,
    reasoningLevel: row.reasoningLevel ?? null,
    status: row.status as MessageStatus,
    contentMd: row.contentMd,
    blocks: parseJson<MessageBlock[]>(row.blocksJson),
    attachments,
    traceId: row.traceId,
    hopCount: row.hopCount,
    parentDelegationId: row.parentDelegationId,
    usage: parseTurnUsageJson(row.usageJson),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function attachmentNamesFrom(attachments: Attachment[] | undefined): string {
  return (attachments ?? []).map((attachment) => attachment.filename).join(' ');
}

async function hydrateMessages(
  db: BetterSQLite3Database<typeof schema>,
  rows: Array<typeof schema.messagesTable.$inferSelect>,
): Promise<Message[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const attachmentRows =
    ids.length === 0
      ? []
      : db
          .select()
          .from(schema.attachmentsTable)
          .where(inArray(schema.attachmentsTable.messageId, ids))
          .all();
  const byMessage = new Map<string, Attachment[]>();
  for (const row of attachmentRows) {
    if (!row.messageId) continue;
    const list = byMessage.get(row.messageId) ?? [];
    list.push(toPublicAttachment(toStoredAttachment(row)));
    byMessage.set(row.messageId, list);
  }
  return rows.map((row) => toMessage(row, byMessage.get(row.id) ?? []));
}

function toSession(row: typeof schema.sessionsTable.$inferSelect): SessionPointer {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    botId: row.botId,
    contextType: row.contextType as SessionContextType,
    contextId: row.contextId,
    providerProfileId: row.providerProfileId,
    acpSessionId: row.acpSessionId,
    state: row.state as SessionState,
    turnCount: row.turnCount ?? 0,
    rotatedAt: row.rotatedAt ?? null,
    lastRotatedMessageId: row.lastRotatedMessageId ?? null,
    lastActiveAt: row.lastActiveAt,
    createdAt: row.createdAt,
  };
}

function toMemoryGardenRun(row: typeof schema.memoryGardenRunsTable.$inferSelect): MemoryGardenRun {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    botId: row.botId,
    trigger: row.trigger as MemoryGardenRunTrigger,
    status: row.status as MemoryGardenRunStatus,
    summary: row.summary,
    filesUpdated: row.filesUpdated,
    filesArchived: row.filesArchived,
    contradictionsFlagged: row.contradictionsFlagged,
    error: row.error ?? null,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt ?? null,
  };
}

function toPlugin(row: typeof schema.pluginsTable.$inferSelect): PluginRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    pluginId: row.pluginId,
    sourceKind: row.sourceKind as PluginRecord['sourceKind'],
    sourceUri: row.sourceUri,
    version: row.version,
    enabled: row.enabled,
    manifest: parseJson<PluginManifest>(row.manifestJson),
    installPath: row.installPath,
    installedAt: row.installedAt,
  };
}

function toMcpServer(row: typeof schema.mcpServersTable.$inferSelect): McpServerRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    pluginId: row.pluginId,
    name: row.name,
    config: parseJson<McpServerConfig>(row.configJson),
    enabled: row.enabled,
    lastHealth: parseNullableJson<McpServerRecord['lastHealth']>(row.lastHealthJson),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toRoutine(row: typeof schema.routinesTable.$inferSelect): Routine {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    enabled: row.enabled,
    trigger: parseJson<RoutineTrigger>(row.triggerJson),
    preCheck: parseNullableJson<RoutinePreCheck>(row.precheckJson),
    target: RoutineTargetSchema.parse(parseJson<unknown>(row.targetJson)),
    overlapPolicy: (row.overlapPolicy as RoutineOverlapPolicy) ?? 'skip',
    retryPolicy: parseJson<RoutineRetryPolicy>(row.retryPolicyJson),
    unattendedApprovalMode: row.unattendedApprovalMode as Routine['unattendedApprovalMode'],
    approvalTimeoutMs: row.approvalTimeoutMs,
    scopedAllowlist: parseJson<PolicyRule[]>(row.scopedAllowlistJson),
    lastRunAt: row.lastRunAt,
    nextRunAt: row.nextRunAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toRoutineRun(row: typeof schema.routineRunsTable.$inferSelect): RoutineRun {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    routineId: row.routineId,
    status: row.status as RoutineRunStatus,
    triggerPayload: parseNullableJson<unknown>(row.triggerPayloadJson) ?? undefined,
    preCheckOutput: parseNullableJson<RoutinePreCheckOutput>(row.precheckOutputJson) ?? undefined,
    resultConversationId: row.resultConversationId,
    resultMessageId: row.resultMessageId,
    error: row.error,
    attempt: row.attempt,
    durationMs: row.durationMs,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

function toService(row: typeof schema.servicesTable.$inferSelect): ServiceRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    slug: row.slug,
    name: row.name,
    description: row.description,
    runtime: (row.runtime as ServiceRuntime) ?? 'node',
    manifestPath: row.manifestPath,
    autostart: row.autostart,
    assignedPort: row.assignedPort,
    desiredState: row.desiredState as ServiceRecord['desiredState'],
    runtimeStatus: row.runtimeStatus as ServiceRuntimeStatus,
    pid: row.pid,
    lastHealthAt: row.lastHealthAt,
    restartCount: row.restartCount,
    lastError: row.lastError,
    createdBy: {
      kind: row.createdByActorKind as ActorKind,
      id: row.createdByActorId,
    },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toApproval(row: typeof schema.approvalsTable.$inferSelect): Approval {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    botId: row.botId,
    codeSessionId: row.codeSessionId,
    conversationId: row.conversationId,
    messageId: row.messageId,
    routineRunId: row.routineRunId,
    category: row.category as ApprovalCategory,
    title: row.title,
    payload: parseJson<Record<string, unknown>>(row.payloadJson),
    status: row.status as ApprovalStatus,
    resolvedByActorId: row.resolvedByActorId,
    resolutionNote: row.resolutionNote,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  };
}

function toProject(row: typeof schema.projectsTable.$inferSelect): Project {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    rootPath: row.rootPath,
    primaryWorktreeId: row.primaryWorktreeId,
    defaultBranch: row.defaultBranch,
    createdAt: row.createdAt,
  };
}

function toWorktree(row: typeof schema.worktreesTable.$inferSelect): Worktree {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    origin: row.origin as WorktreeOrigin,
    path: row.path,
    branch: row.branch,
    createdByCodeSessionId: row.createdByCodeSessionId,
    createdAt: row.createdAt,
  };
}

function toCodeSession(row: typeof schema.codeSessionsTable.$inferSelect): CodeSession {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    parentCodeSessionId: row.parentCodeSessionId,
    title: row.title,
    slug: row.slug,
    lifecycle: row.lifecycle as CodeSessionLifecycle,
    providerProfileId: row.providerProfileId,
    model: row.model,
    effort: row.effort,
    autonomyPolicy: row.autonomyPolicy as CodeAutonomyPolicy,
    approvalRules: parseApprovalRulesJson(row.approvalRulesJson),
    codeMode: row.codeMode as CodeMode,
    status: row.status as CodeSessionStatus,
    briefJson: row.briefJson,
    linkedConversationId: row.linkedConversationId,
    linkedBotId: row.linkedBotId,
    checklist: parseChecklistJson(row.checklistJson),
    lastTurnInitiator: (row.lastTurnInitiator as CodeSessionTurnInitiator | null) ?? null,
    implementationStartedAt: row.implementationStartedAt ?? null,
    implementationCodeSessionId: row.implementationCodeSessionId ?? null,
    unattendedSpawnCount: row.unattendedSpawnCount ?? 0,
    childCount: 0,
    createdByActorKind: (row.createdByActorKind as ActorKind) ?? 'human',
    createdByActorId: row.createdByActorId ?? null,
    externalCwd: row.externalCwd ?? null,
    readOnly: Boolean(row.readOnly),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toAgentRun(row: typeof schema.agentRunsTable.$inferSelect): AgentRun {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    codeSessionId: row.codeSessionId,
    turnId: row.turnId,
    initiatorKind: row.initiatorKind as ActorKind,
    initiatorId: row.initiatorId ?? null,
    status: row.status as AgentRunStatus,
    output: row.output ?? null,
    stopReason: row.stopReason ?? null,
    error: row.error ?? null,
    durationMs: row.durationMs,
    toolCallCount: row.toolCallCount,
    startedAt: row.startedAt,
    completedAt: row.completedAt ?? null,
    updatedAt: row.updatedAt,
  };
}

function toBotPendingWake(row: typeof schema.botPendingWakesTable.$inferSelect): BotPendingWake {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    botId: row.botId,
    conversationId: row.conversationId,
    sourceCodeSessionId: row.sourceCodeSessionId,
    kind: row.kind as BotPendingWakeKind,
    payloadJson: row.payloadJson,
    createdAt: row.createdAt,
  };
}

function toBotAutonomousState(
  row: typeof schema.botAutonomousStateTable.$inferSelect,
): BotAutonomousState {
  return {
    workspaceId: row.workspaceId,
    botId: row.botId,
    conversationId: row.conversationId,
    cycleCount: row.cycleCount,
    cyclePaused: Boolean(row.cyclePaused),
    unattendedDispatchCount: row.unattendedDispatchCount,
    updatedAt: row.updatedAt,
  };
}

function toPendingWake(
  row: typeof schema.codeSessionPendingWakesTable.$inferSelect,
): CodeSessionPendingWake {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    targetCodeSessionId: row.targetCodeSessionId,
    sourceCodeSessionId: row.sourceCodeSessionId,
    kind: row.kind as CodeSessionPendingWakeKind,
    codeMessageId: row.codeMessageId,
    payloadJson: row.payloadJson,
    createdAt: row.createdAt,
  };
}

function toCodeSessionMount(
  row: typeof schema.codeSessionMountsTable.$inferSelect,
): CodeSessionMount {
  return {
    workspaceId: row.workspaceId,
    codeSessionId: row.codeSessionId,
    worktreeId: row.worktreeId,
    role: row.role as CodeSessionMountRole,
    mountedAt: row.mountedAt,
  };
}

function toCodeMessage(
  row: typeof schema.codeMessagesTable.$inferSelect,
  attachments: Attachment[] = [],
): CodeMessage {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    codeSessionId: row.codeSessionId,
    counterpartCodeSessionId: row.counterpartCodeSessionId,
    authorKind: row.authorKind as CodeMessageAuthorKind,
    authorId: row.authorId,
    turnId: row.turnId,
    status: row.status as MessageStatus,
    contentMd: row.contentMd,
    blocks: parseJson<MessageBlock[]>(row.blocksJson),
    attachments,
    usage: parseTurnUsageJson(row.usageJson),
    createdAt: row.createdAt,
  };
}

function hydrateCodeMessages(
  db: BetterSQLite3Database<typeof schema>,
  rows: Array<typeof schema.codeMessagesTable.$inferSelect>,
): CodeMessage[] {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const attachmentRows = db
    .select()
    .from(schema.codeSessionAttachmentsTable)
    .where(inArray(schema.codeSessionAttachmentsTable.codeMessageId, ids))
    .orderBy(asc(schema.codeSessionAttachmentsTable.createdAt))
    .all();
  const byMessage = new Map<string, Attachment[]>();
  for (const row of attachmentRows) {
    if (!row.codeMessageId) continue;
    const list = byMessage.get(row.codeMessageId) ?? [];
    list.push(toPublicAttachment(toStoredCodeSessionAttachment(row)));
    byMessage.set(row.codeMessageId, list);
  }
  return rows.map((row) => toCodeMessage(row, byMessage.get(row.id) ?? []));
}

function normalizePrIdentity(identity: PullRequestIdentity): PullRequestIdentity {
  return {
    host: identity.host.trim().toLowerCase(),
    owner: identity.owner.trim().toLowerCase(),
    repo: identity.repo.trim().toLowerCase(),
    number: identity.number,
  };
}

function toPullRequestBinding(
  row: typeof schema.codeSessionPullRequestsTable.$inferSelect,
): PullRequestBindingRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    codeSessionId: row.codeSessionId,
    host: row.host,
    owner: row.owner,
    repo: row.repo,
    number: row.number,
    url: row.url,
    title: row.title,
    state: row.state as PullRequestBindingRecord['state'],
    isDraft: row.isDraft,
    reviewDecision: row.reviewDecision ?? null,
    checksStatus: (row.checksStatus as PullRequestBindingRecord['checksStatus']) ?? null,
    mergeable: (row.mergeable as PullRequestBindingRecord['mergeable']) ?? null,
    mergeStateStatus: row.mergeStateStatus ?? null,
    headRefName: row.headRefName ?? null,
    baseRefName: row.baseRefName ?? null,
    githubUpdatedAt: row.githubUpdatedAt ?? null,
    origin: row.origin as PullRequestBindingOrigin,
    fetchedAt: row.fetchedAt,
    createdAt: row.createdAt,
  };
}

function toPullRequestUnbind(
  row: typeof schema.codeSessionPullRequestUnbindsTable.$inferSelect,
): PullRequestUnbindRecord {
  return {
    workspaceId: row.workspaceId,
    codeSessionId: row.codeSessionId,
    host: row.host,
    owner: row.owner,
    repo: row.repo,
    number: row.number,
    unboundAt: row.unboundAt,
  };
}

function toAuditLog(row: typeof schema.auditLogsTable.$inferSelect): AuditLog {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    actor: {
      kind: row.actorKind as ActorKind,
      id: row.actorId,
    },
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    detail: parseJson<Record<string, unknown>>(row.detailJson),
    createdAt: row.createdAt,
  };
}

function buildRepositories(
  sqlite: Database.Database,
  db: BetterSQLite3Database<typeof schema>,
): StorageRepositories {
  const withChildCount = (
    session: Omit<CodeSession, 'childCount'> & { childCount?: number },
  ): CodeSession => {
    const row = sqlite
      .prepare('SELECT COUNT(*) AS count FROM code_sessions WHERE parent_code_session_id = ?')
      .get(session.id) as { count: number };
    return { ...session, childCount: row.count };
  };

  const withChildCounts = (
    sessions: Array<Omit<CodeSession, 'childCount'> & { childCount?: number }>,
  ): CodeSession[] => {
    if (sessions.length === 0) return [];
    const counts = new Map<string, number>();
    for (const session of sessions) counts.set(session.id, 0);
    const ids = sessions.map((session) => session.id);
    const chunkSize = 400;
    for (let offset = 0; offset < ids.length; offset += chunkSize) {
      const chunk = ids.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = sqlite
        .prepare(
          `SELECT parent_code_session_id AS parentId, COUNT(*) AS count
           FROM code_sessions
           WHERE parent_code_session_id IN (${placeholders})
           GROUP BY parent_code_session_id`,
        )
        .all(...chunk) as Array<{ parentId: string; count: number }>;
      for (const row of rows) counts.set(row.parentId, row.count);
    }
    return sessions.map((session) => ({ ...session, childCount: counts.get(session.id) ?? 0 }));
  };

  return {
    workspaces: {
      async getById(id) {
        const row = db
          .select()
          .from(schema.workspacesTable)
          .where(eq(schema.workspacesTable.id, id))
          .get();
        return row ? toWorkspace(row) : null;
      },
      async getDefault() {
        const row = db
          .select()
          .from(schema.workspacesTable)
          .orderBy(asc(schema.workspacesTable.createdAt))
          .limit(1)
          .get();
        return row ? toWorkspace(row) : null;
      },
      async upsert(workspace) {
        const values = {
          id: workspace.id,
          name: workspace.name,
          rootPath: workspace.rootPath,
          baseSystemPrompt: workspace.baseSystemPrompt,
          maxAutonomousHops: workspace.maxAutonomousHops,
          isolationGlobalEnabled: workspace.isolationGlobalEnabled,
          settingsJson: JSON.stringify(workspace.settings),
          initialized: workspace.initialized,
          createdAt: workspace.createdAt,
          updatedAt: workspace.updatedAt,
        };
        db.insert(schema.workspacesTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.workspacesTable.id,
            set: {
              name: values.name,
              rootPath: values.rootPath,
              baseSystemPrompt: values.baseSystemPrompt,
              maxAutonomousHops: values.maxAutonomousHops,
              isolationGlobalEnabled: values.isolationGlobalEnabled,
              settingsJson: values.settingsJson,
              initialized: values.initialized,
              updatedAt: values.updatedAt,
            },
          })
          .run();
        return workspace;
      },
    },

    providerProfiles: {
      async list(workspaceId) {
        return db
          .select()
          .from(schema.providerProfilesTable)
          .where(eq(schema.providerProfilesTable.workspaceId, workspaceId))
          .orderBy(asc(schema.providerProfilesTable.createdAt))
          .all()
          .map(toProviderProfile);
      },
      async getById(id) {
        const row = db
          .select()
          .from(schema.providerProfilesTable)
          .where(eq(schema.providerProfilesTable.id, id))
          .get();
        return row ? toProviderProfile(row) : null;
      },
      async upsert(profile) {
        const normalizedCatalog = ProviderModelCatalogSchema.parse(profile.modelCatalog ?? {});
        const values = {
          id: profile.id,
          workspaceId: profile.workspaceId,
          driverId: profile.driverId,
          name: profile.name,
          commandOverride: profile.commandOverride,
          argsJson: JSON.stringify(profile.args),
          defaultModel: profile.defaultModel,
          defaultReasoningLevel: profile.defaultReasoningLevel ?? null,
          childDefaultModel: profile.childDefaultModel ?? null,
          childDefaultReasoningLevel: profile.childDefaultReasoningLevel ?? null,
          providerDirsJson:
            profile.providerDirs !== undefined && profile.providerDirs !== null
              ? JSON.stringify(profile.providerDirs)
              : null,
          envSecretRefsJson: JSON.stringify(profile.envSecretRefs),
          capabilitiesJson: JSON.stringify(profile.capabilities),
          modelCatalogJson: JSON.stringify(normalizedCatalog),
          authStatus: profile.authStatus,
          createdAt: profile.createdAt,
          updatedAt: profile.updatedAt,
        };
        db.insert(schema.providerProfilesTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.providerProfilesTable.id,
            set: {
              driverId: values.driverId,
              name: values.name,
              commandOverride: values.commandOverride,
              argsJson: values.argsJson,
              defaultModel: values.defaultModel,
              defaultReasoningLevel: values.defaultReasoningLevel,
              childDefaultModel: values.childDefaultModel,
              childDefaultReasoningLevel: values.childDefaultReasoningLevel,
              providerDirsJson: values.providerDirsJson,
              envSecretRefsJson: values.envSecretRefsJson,
              capabilitiesJson: values.capabilitiesJson,
              modelCatalogJson: values.modelCatalogJson,
              authStatus: values.authStatus,
              updatedAt: values.updatedAt,
            },
          })
          .run();
        return {
          ...profile,
          defaultReasoningLevel: values.defaultReasoningLevel,
          childDefaultModel: values.childDefaultModel,
          childDefaultReasoningLevel: values.childDefaultReasoningLevel,
          providerDirs: profile.providerDirs ?? null,
          modelCatalog: normalizedCatalog,
        };
      },
      async delete(id) {
        db.delete(schema.providerProfilesTable)
          .where(eq(schema.providerProfilesTable.id, id))
          .run();
      },
    },

    bots: {
      async list(workspaceId, opts) {
        const conds = [eq(schema.botsTable.workspaceId, workspaceId)];
        if (!opts?.includeArchived) {
          conds.push(isNull(schema.botsTable.archivedAt));
        }
        return db
          .select()
          .from(schema.botsTable)
          .where(and(...conds))
          .orderBy(asc(schema.botsTable.createdAt))
          .all()
          .map(toBot);
      },
      async getById(id) {
        const row = db.select().from(schema.botsTable).where(eq(schema.botsTable.id, id)).get();
        return row ? toBot(row) : null;
      },
      async getBySlug(workspaceId, slug) {
        const row = db
          .select()
          .from(schema.botsTable)
          .where(
            and(eq(schema.botsTable.workspaceId, workspaceId), eq(schema.botsTable.slug, slug)),
          )
          .get();
        return row ? toBot(row) : null;
      },
      async upsert(bot) {
        const needsExisting =
          bot.memorySettings === undefined ||
          bot.lastGardenedAt === undefined ||
          bot.lastGardenSummary === undefined;
        const existing = needsExisting
          ? db
              .select({
                memorySettingsJson: schema.botsTable.memorySettingsJson,
                lastGardenedAt: schema.botsTable.lastGardenedAt,
                lastGardenSummary: schema.botsTable.lastGardenSummary,
              })
              .from(schema.botsTable)
              .where(eq(schema.botsTable.id, bot.id))
              .get()
          : undefined;
        const normalizedMemorySettings =
          bot.memorySettings !== undefined
            ? BotMemorySettingsSchema.parse(bot.memorySettings)
            : existing
              ? parseBotMemorySettings(existing.memorySettingsJson)
              : BotMemorySettingsSchema.parse({});
        const lastGardenedAt =
          bot.lastGardenedAt !== undefined
            ? bot.lastGardenedAt
            : (existing?.lastGardenedAt ?? null);
        const lastGardenSummary =
          bot.lastGardenSummary !== undefined
            ? bot.lastGardenSummary
            : (existing?.lastGardenSummary ?? null);

        const values = {
          id: bot.id,
          workspaceId: bot.workspaceId,
          slug: bot.slug,
          name: bot.name,
          description: bot.description,
          avatarJson: JSON.stringify(bot.avatar),
          defaultProviderProfileId: bot.defaultProviderProfileId,
          defaultModel: bot.defaultModel,
          defaultReasoningLevel: bot.defaultReasoningLevel ?? null,
          defaultCodeProviderProfileId: bot.defaultCodeProviderProfileId ?? null,
          defaultCodeModel: bot.defaultCodeModel ?? null,
          defaultCodeReasoningLevel: bot.defaultCodeReasoningLevel ?? null,
          instructions: bot.instructions,
          overrideBasePrompt: bot.overrideBasePrompt,
          autonomyPolicyJson: JSON.stringify(bot.autonomyPolicy),
          isolationEnabled: bot.isolationEnabled,
          mcpOverridesJson: JSON.stringify(bot.mcpOverrides),
          skillOverridesJson: JSON.stringify(bot.skillOverrides),
          memorySettingsJson: JSON.stringify(normalizedMemorySettings),
          lastGardenedAt,
          lastGardenSummary,
          archivedAt: bot.archivedAt,
          createdAt: bot.createdAt,
          updatedAt: bot.updatedAt,
        };
        db.insert(schema.botsTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.botsTable.id,
            set: {
              slug: values.slug,
              name: values.name,
              description: values.description,
              avatarJson: values.avatarJson,
              defaultProviderProfileId: values.defaultProviderProfileId,
              defaultModel: values.defaultModel,
              defaultReasoningLevel: values.defaultReasoningLevel,
              defaultCodeProviderProfileId: values.defaultCodeProviderProfileId,
              defaultCodeModel: values.defaultCodeModel,
              defaultCodeReasoningLevel: values.defaultCodeReasoningLevel,
              instructions: values.instructions,
              overrideBasePrompt: values.overrideBasePrompt,
              autonomyPolicyJson: values.autonomyPolicyJson,
              isolationEnabled: values.isolationEnabled,
              mcpOverridesJson: values.mcpOverridesJson,
              skillOverridesJson: values.skillOverridesJson,
              memorySettingsJson: values.memorySettingsJson,
              lastGardenedAt: values.lastGardenedAt,
              lastGardenSummary: values.lastGardenSummary,
              archivedAt: values.archivedAt,
              updatedAt: values.updatedAt,
            },
          })
          .run();
        return {
          ...bot,
          memorySettings: normalizedMemorySettings,
          lastGardenedAt,
          lastGardenSummary,
        };
      },
      async delete(id) {
        db.delete(schema.botsTable).where(eq(schema.botsTable.id, id)).run();
      },
    },

    conversations: {
      async list(workspaceId, opts) {
        const conds = [eq(schema.conversationsTable.workspaceId, workspaceId)];
        if (opts?.kind) {
          conds.push(eq(schema.conversationsTable.kind, opts.kind));
        }
        if (opts?.parentConversationId) {
          conds.push(eq(schema.conversationsTable.parentConversationId, opts.parentConversationId));
        }
        if (opts?.parentMessageId) {
          conds.push(eq(schema.conversationsTable.parentMessageId, opts.parentMessageId));
        }
        if (!opts?.includeArchived) {
          conds.push(isNull(schema.conversationsTable.archivedAt));
        }
        return db
          .select()
          .from(schema.conversationsTable)
          .where(and(...conds))
          .orderBy(asc(schema.conversationsTable.createdAt))
          .all()
          .map(toConversation);
      },
      async getById(id) {
        const row = db
          .select()
          .from(schema.conversationsTable)
          .where(eq(schema.conversationsTable.id, id))
          .get();
        return row ? toConversation(row) : null;
      },
      async findDirectChat(workspaceId, botId) {
        const directRow = db
          .select()
          .from(schema.conversationsTable)
          .where(
            and(
              eq(schema.conversationsTable.workspaceId, workspaceId),
              eq(schema.conversationsTable.kind, 'direct_chat'),
              eq(schema.conversationsTable.defaultResponderBotId, botId),
              isNull(schema.conversationsTable.archivedAt),
            ),
          )
          .orderBy(asc(schema.conversationsTable.createdAt))
          .limit(1)
          .get();
        if (directRow) {
          return toConversation(directRow);
        }

        const memberRow = db
          .select({ conversation: schema.conversationsTable })
          .from(schema.conversationsTable)
          .innerJoin(
            schema.conversationMembersTable,
            eq(schema.conversationMembersTable.conversationId, schema.conversationsTable.id),
          )
          .where(
            and(
              eq(schema.conversationsTable.workspaceId, workspaceId),
              eq(schema.conversationsTable.kind, 'direct_chat'),
              isNull(schema.conversationsTable.archivedAt),
              eq(schema.conversationMembersTable.actorKind, 'bot'),
              eq(schema.conversationMembersTable.actorId, botId),
            ),
          )
          .orderBy(asc(schema.conversationsTable.createdAt))
          .limit(1)
          .get();
        return memberRow ? toConversation(memberRow.conversation) : null;
      },
      async upsert(conversation) {
        const values = {
          id: conversation.id,
          workspaceId: conversation.workspaceId,
          kind: conversation.kind,
          title: conversation.title,
          topic: conversation.topic,
          parentConversationId: conversation.parentConversationId,
          parentMessageId: conversation.parentMessageId,
          defaultResponderBotId: conversation.defaultResponderBotId,
          selectedProviderProfileId: conversation.selectedProviderProfileId ?? null,
          selectedModelId: conversation.selectedModelId ?? null,
          selectedReasoningLevel: conversation.selectedReasoningLevel ?? null,
          checklistJson:
            conversation.checklist && conversation.checklist.items.length > 0
              ? JSON.stringify(conversation.checklist)
              : null,
          archivedAt: conversation.archivedAt,
          createdAt: conversation.createdAt,
          updatedAt: conversation.updatedAt,
        };
        db.insert(schema.conversationsTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.conversationsTable.id,
            set: {
              title: values.title,
              topic: values.topic,
              defaultResponderBotId: values.defaultResponderBotId,
              selectedProviderProfileId: values.selectedProviderProfileId,
              selectedModelId: values.selectedModelId,
              selectedReasoningLevel: values.selectedReasoningLevel,
              archivedAt: values.archivedAt,
              updatedAt: values.updatedAt,
            },
          })
          .run();
        const persisted = db
          .select({ checklistJson: schema.conversationsTable.checklistJson })
          .from(schema.conversationsTable)
          .where(eq(schema.conversationsTable.id, conversation.id))
          .get();
        return {
          ...conversation,
          checklist: parseChecklistJson(persisted?.checklistJson),
        };
      },
      async setChecklist(conversationId, checklist) {
        db.update(schema.conversationsTable)
          .set({
            checklistJson:
              checklist && checklist.items.length > 0 ? JSON.stringify(checklist) : null,
          })
          .where(eq(schema.conversationsTable.id, conversationId))
          .run();
      },
      async finalizeInFlightChecklists(workspaceId, nowIso) {
        return sqlite.transaction(() => {
          const rows = db
            .select({
              id: schema.conversationsTable.id,
              checklistJson: schema.conversationsTable.checklistJson,
            })
            .from(schema.conversationsTable)
            .where(
              and(
                eq(schema.conversationsTable.workspaceId, workspaceId),
                isNotNull(schema.conversationsTable.checklistJson),
              ),
            )
            .all();
          let updated = 0;
          for (const row of rows) {
            const parsed = parseChecklistJson(row.checklistJson);
            if (!parsed) continue;
            const finalized = finalizeChecklistInFlight(parsed, 'pending', nowIso);
            if (!finalized) continue;
            db.update(schema.conversationsTable)
              .set({ checklistJson: JSON.stringify(finalized) })
              .where(eq(schema.conversationsTable.id, row.id))
              .run();
            updated += 1;
          }
          return updated;
        })();
      },
      async deleteChannel(workspaceId, id) {
        const result = sqlite.transaction((): DeleteChannelResult => {
          const channel = db
            .select({ kind: schema.conversationsTable.kind })
            .from(schema.conversationsTable)
            .where(
              and(
                eq(schema.conversationsTable.id, id),
                eq(schema.conversationsTable.workspaceId, workspaceId),
              ),
            )
            .get();
          if (!channel) return { status: 'not_found' };
          if (channel.kind !== 'channel') return { status: 'not_channel' };

          // Threads have no parent foreign key (including in existing databases).
          const descendants = sqlite
            .prepare(
              `
            WITH RECURSIVE tree(id) AS (
              SELECT @id
              UNION
              SELECT c.id FROM conversations c JOIN tree ON c.parent_conversation_id = tree.id
              WHERE c.workspace_id = @workspaceId AND c.kind = 'thread'
            )
            SELECT id FROM tree
          `,
            )
            .all({ id, workspaceId }) as { id: string }[];
          const conversationIds = descendants.map((row) => row.id);
          const ids = sql`(SELECT value FROM json_each(${JSON.stringify(conversationIds)}))`;
          const streaming = db
            .select({ id: schema.messagesTable.id })
            .from(schema.messagesTable)
            .where(
              and(
                sql`${schema.messagesTable.conversationId} IN ${ids}`,
                eq(schema.messagesTable.status, 'streaming'),
              ),
            )
            .get();
          if (streaming) return { status: 'busy' };

          db.delete(schema.sessionsTable)
            .where(
              and(
                eq(schema.sessionsTable.workspaceId, workspaceId),
                inArray(schema.sessionsTable.contextType, ['channel', 'thread']),
                sql`${schema.sessionsTable.contextId} IN ${ids}`,
              ),
            )
            .run();
          // Keep the approval history, but detach it from deleted messages.
          db.update(schema.approvalsTable)
            .set({ conversationId: null, messageId: null })
            .where(
              and(
                eq(schema.approvalsTable.workspaceId, workspaceId),
                sql`${schema.approvalsTable.conversationId} IN ${ids}`,
              ),
            )
            .run();
          // Foreign keys cascade to messages and members; the message trigger cleans up FTS.
          db.delete(schema.conversationsTable)
            .where(
              and(
                eq(schema.conversationsTable.workspaceId, workspaceId),
                sql`${schema.conversationsTable.id} IN ${ids}`,
              ),
            )
            .run();
          return { status: 'deleted', conversationIds };
        })();
        if (result.status === 'deleted') {
          const workspace = db
            .select({ rootPath: schema.workspacesTable.rootPath })
            .from(schema.workspacesTable)
            .where(eq(schema.workspacesTable.id, workspaceId))
            .get();
          if (workspace?.rootPath) {
            for (const conversationId of result.conversationIds) {
              const dir = path.join(workspace.rootPath, 'conversations', conversationId);
              fs.rmSync(dir, { recursive: true, force: true });
            }
          }
        }
        return result;
      },
      async listMembers(conversationId) {
        return db
          .select()
          .from(schema.conversationMembersTable)
          .where(eq(schema.conversationMembersTable.conversationId, conversationId))
          .all()
          .map((row): ConversationMember => ({
            conversationId: row.conversationId,
            actorKind: row.actorKind as ActorKind,
            actorId: row.actorId,
            role: row.role as ConversationMember['role'],
            joinedAt: row.joinedAt,
          }));
      },
      async addMember(member) {
        db.insert(schema.conversationMembersTable).values(member).onConflictDoNothing().run();
      },
      async removeMember(conversationId, actor) {
        db.delete(schema.conversationMembersTable)
          .where(
            and(
              eq(schema.conversationMembersTable.conversationId, conversationId),
              eq(schema.conversationMembersTable.actorKind, actor.kind),
              eq(schema.conversationMembersTable.actorId, actor.id),
            ),
          )
          .run();
      },
    },

    messages: {
      async listByConversation(conversationId, opts) {
        const limit = opts?.limit ?? 100;
        if (limit <= 0) {
          return [];
        }

        const conds = [eq(schema.messagesTable.conversationId, conversationId)];

        if (opts?.beforeId) {
          const anchor = sqlite
            .prepare(
              'SELECT created_at AS createdAt, rowid FROM messages WHERE id = ? AND conversation_id = ?',
            )
            .get(opts.beforeId, conversationId) as { createdAt: string; rowid: number } | undefined;
          if (!anchor) {
            return [];
          }
          conds.push(
            sql`(${schema.messagesTable.createdAt} < ${anchor.createdAt} OR (${schema.messagesTable.createdAt} = ${anchor.createdAt} AND rowid < ${anchor.rowid}))`,
          );
        } else if (opts?.beforeCreatedAt) {
          conds.push(lt(schema.messagesTable.createdAt, opts.beforeCreatedAt));
        }

        const rows = db
          .select()
          .from(schema.messagesTable)
          .where(and(...conds))
          .orderBy(desc(schema.messagesTable.createdAt), sql`rowid DESC`)
          .limit(limit)
          .all()
          .reverse();
        return hydrateMessages(db, rows);
      },
      async getById(id) {
        const row = db
          .select()
          .from(schema.messagesTable)
          .where(eq(schema.messagesTable.id, id))
          .get();
        if (!row) return null;
        const [message] = await hydrateMessages(db, [row]);
        return message ?? null;
      },
      async getByTurnId(conversationId, turnId) {
        const row = db
          .select()
          .from(schema.messagesTable)
          .where(
            and(
              eq(schema.messagesTable.conversationId, conversationId),
              eq(schema.messagesTable.turnId, turnId),
            ),
          )
          .orderBy(desc(schema.messagesTable.createdAt), sql`rowid DESC`)
          .limit(1)
          .get();
        if (!row) return null;
        const [message] = await hydrateMessages(db, [row]);
        return message ?? null;
      },
      async upsert(message) {
        const existing = db
          .select({ usageJson: schema.messagesTable.usageJson })
          .from(schema.messagesTable)
          .where(eq(schema.messagesTable.id, message.id))
          .get();
        const values = {
          id: message.id,
          workspaceId: message.workspaceId,
          conversationId: message.conversationId,
          actorKind: message.actor.kind,
          actorId: message.actor.id,
          actorDisplayName: message.actor.displayName ?? null,
          turnId: message.turnId,
          providerProfileId: message.providerProfileId,
          model: message.model ?? null,
          reasoningLevel: message.reasoningLevel ?? null,
          status: message.status,
          contentMd: message.contentMd,
          attachmentNames: attachmentNamesFrom(message.attachments ?? []),
          blocksJson: JSON.stringify(message.blocks),
          traceId: message.traceId,
          hopCount: message.hopCount,
          parentDelegationId: message.parentDelegationId,
          usageJson: resolveUsageJson(message.usage, existing?.usageJson),
          createdAt: message.createdAt,
          updatedAt: message.updatedAt,
        };
        db.insert(schema.messagesTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.messagesTable.id,
            set: {
              turnId: values.turnId,
              status: values.status,
              contentMd: values.contentMd,
              attachmentNames: values.attachmentNames,
              blocksJson: values.blocksJson,
              providerProfileId: values.providerProfileId,
              model: values.model,
              reasoningLevel: values.reasoningLevel,
              usageJson: values.usageJson,
              updatedAt: values.updatedAt,
            },
          })
          .run();
        const [hydrated] = await hydrateMessages(
          db,
          db
            .select()
            .from(schema.messagesTable)
            .where(eq(schema.messagesTable.id, message.id))
            .all(),
        );
        return hydrated ?? { ...message, attachments: message.attachments ?? [] };
      },
      async deleteById(id) {
        db.delete(schema.messagesTable).where(eq(schema.messagesTable.id, id)).run();
      },
      async markInFlightInterrupted(workspaceId) {
        return sqlite.transaction(() => {
          const rows = db
            .select({
              id: schema.messagesTable.id,
              blocksJson: schema.messagesTable.blocksJson,
            })
            .from(schema.messagesTable)
            .where(
              and(
                eq(schema.messagesTable.workspaceId, workspaceId),
                eq(schema.messagesTable.status, 'streaming'),
              ),
            )
            .all();
          if (rows.length === 0) return 0;
          const now = new Date().toISOString();
          for (const row of rows) {
            db.update(schema.messagesTable)
              .set({
                status: 'interrupted',
                blocksJson: finalizeInFlightBlocksJson(row.blocksJson),
                updatedAt: now,
              })
              .where(eq(schema.messagesTable.id, row.id))
              .run();
          }
          return rows.length;
        })();
      },
      async updateStatus(id, status) {
        db.update(schema.messagesTable)
          .set({ status, updatedAt: new Date().toISOString() })
          .where(eq(schema.messagesTable.id, id))
          .run();
      },
      async search(workspaceId, query, limit = 25, opts) {
        const ftsQuery = sanitizeFts5Query(query);
        if (!ftsQuery || limit <= 0) {
          return [];
        }
        if (opts?.conversationIds !== undefined && opts.conversationIds.length === 0) {
          return [];
        }
        const conversationFilterSql =
          opts?.conversationIds !== undefined
            ? 'AND f.conversation_id IN (SELECT value FROM json_each(?))'
            : '';
        const params: unknown[] = [workspaceId, ftsQuery];
        if (opts?.conversationIds !== undefined) {
          params.push(JSON.stringify(opts.conversationIds));
        }
        params.push(limit);

        const rows = sqlite
          .prepare(
            `
            SELECT
              f.message_id AS messageId,
              f.conversation_id AS conversationId,
              c.title AS conversationTitle,
              c.kind AS conversationKind,
              m.actor_kind AS actorKind,
              m.actor_id AS actorId,
              m.actor_display_name AS actorDisplayName,
              snippet(messages_fts, 3, '[[', ']]', '…', 18) AS snippet,
              m.created_at AS createdAt
            FROM messages_fts f
            JOIN messages m ON m.id = f.message_id
            JOIN conversations c ON c.id = m.conversation_id
            WHERE f.workspace_id = ?
              AND c.archived_at IS NULL
              AND messages_fts MATCH ?
              ${conversationFilterSql}
            ORDER BY rank, m.created_at DESC
            LIMIT ?
          `,
          )
          .all(...params) as Array<{
          messageId: string;
          conversationId: string;
          conversationTitle: string;
          conversationKind: ConversationKind;
          actorKind: ActorKind;
          actorId: string;
          actorDisplayName: string | null;
          snippet: string;
          createdAt: string;
        }>;
        return rows.map((row): MessageSearchHit => ({
          messageId: row.messageId,
          conversationId: row.conversationId,
          conversationTitle: row.conversationTitle,
          conversationKind: row.conversationKind,
          actor: {
            kind: row.actorKind,
            id: row.actorId,
            ...(row.actorDisplayName ? { displayName: row.actorDisplayName } : {}),
          },
          snippet: row.snippet,
          createdAt: row.createdAt,
        }));
      },
    },

    attachments: {
      async getById(id) {
        const row = db
          .select()
          .from(schema.attachmentsTable)
          .where(eq(schema.attachmentsTable.id, id))
          .get();
        if (row) return toStoredAttachment(row);
        const codeRow = db
          .select()
          .from(schema.codeSessionAttachmentsTable)
          .where(eq(schema.codeSessionAttachmentsTable.id, id))
          .get();
        return codeRow ? toStoredCodeSessionAttachment(codeRow) : null;
      },
      async listByMessageIds(messageIds) {
        if (messageIds.length === 0) return [];
        return db
          .select()
          .from(schema.attachmentsTable)
          .where(inArray(schema.attachmentsTable.messageId, messageIds))
          .all()
          .map(toStoredAttachment);
      },
      async listByCodeMessageIds(codeMessageIds) {
        if (codeMessageIds.length === 0) return [];
        return db
          .select()
          .from(schema.codeSessionAttachmentsTable)
          .where(inArray(schema.codeSessionAttachmentsTable.codeMessageId, codeMessageIds))
          .orderBy(asc(schema.codeSessionAttachmentsTable.createdAt))
          .all()
          .map(toStoredCodeSessionAttachment);
      },
      async listBoundByConversation(conversationId) {
        return db
          .select()
          .from(schema.attachmentsTable)
          .where(
            and(
              eq(schema.attachmentsTable.conversationId, conversationId),
              isNotNull(schema.attachmentsTable.messageId),
            ),
          )
          .orderBy(asc(schema.attachmentsTable.createdAt))
          .all()
          .map(toStoredAttachment);
      },
      async listStagedByConversation(conversationId) {
        return db
          .select()
          .from(schema.attachmentsTable)
          .where(
            and(
              eq(schema.attachmentsTable.conversationId, conversationId),
              isNull(schema.attachmentsTable.messageId),
            ),
          )
          .orderBy(asc(schema.attachmentsTable.createdAt))
          .all()
          .map(toStoredAttachment);
      },
      async listStagedByCodeSession(codeSessionId) {
        return db
          .select()
          .from(schema.codeSessionAttachmentsTable)
          .where(
            and(
              eq(schema.codeSessionAttachmentsTable.codeSessionId, codeSessionId),
              isNull(schema.codeSessionAttachmentsTable.codeMessageId),
            ),
          )
          .orderBy(asc(schema.codeSessionAttachmentsTable.createdAt))
          .all()
          .map(toStoredCodeSessionAttachment);
      },
      async listStagedByDraft(draftKey) {
        return db
          .select()
          .from(schema.codeSessionAttachmentsTable)
          .where(
            and(
              eq(schema.codeSessionAttachmentsTable.draftKey, draftKey),
              isNull(schema.codeSessionAttachmentsTable.codeMessageId),
            ),
          )
          .orderBy(asc(schema.codeSessionAttachmentsTable.createdAt))
          .all()
          .map(toStoredCodeSessionAttachment);
      },
      async listExpiredStaged(nowIso) {
        const convExpired = db
          .select()
          .from(schema.attachmentsTable)
          .where(
            and(
              isNull(schema.attachmentsTable.messageId),
              isNotNull(schema.attachmentsTable.expiresAt),
              lte(schema.attachmentsTable.expiresAt, nowIso),
            ),
          )
          .all()
          .map(toStoredAttachment);
        const codeExpired = db
          .select()
          .from(schema.codeSessionAttachmentsTable)
          .where(
            and(
              isNull(schema.codeSessionAttachmentsTable.codeMessageId),
              isNotNull(schema.codeSessionAttachmentsTable.expiresAt),
              lte(schema.codeSessionAttachmentsTable.expiresAt, nowIso),
            ),
          )
          .all()
          .map(toStoredCodeSessionAttachment);
        return [...convExpired, ...codeExpired];
      },
      async insertStaged(attachment) {
        if (!attachment.conversationId) {
          throw new Error('Conversation ID is required for conversation attachments');
        }
        db.insert(schema.attachmentsTable)
          .values({
            id: attachment.id,
            workspaceId: attachment.workspaceId,
            conversationId: attachment.conversationId,
            messageId: null,
            filename: attachment.filename,
            mimeType: attachment.mimeType,
            kind: attachment.kind,
            byteSize: attachment.byteSize,
            relativePath: attachment.relativePath,
            createdAt: attachment.createdAt,
            expiresAt: attachment.expiresAt,
          })
          .run();
        return attachment;
      },
      async insertStagedForCodeSession(attachment) {
        db.insert(schema.codeSessionAttachmentsTable)
          .values({
            id: attachment.id,
            workspaceId: attachment.workspaceId,
            codeSessionId: attachment.codeSessionId ?? null,
            codeMessageId: null,
            draftKey: attachment.draftKey ?? null,
            filename: attachment.filename,
            mimeType: attachment.mimeType,
            kind: attachment.kind,
            byteSize: attachment.byteSize,
            relativePath: attachment.relativePath,
            createdAt: attachment.createdAt,
            expiresAt: attachment.expiresAt,
          })
          .run();
        return attachment;
      },
      async deleteById(id) {
        const existing = db
          .select()
          .from(schema.attachmentsTable)
          .where(eq(schema.attachmentsTable.id, id))
          .get();
        if (existing) {
          db.delete(schema.attachmentsTable).where(eq(schema.attachmentsTable.id, id)).run();
          return toStoredAttachment(existing);
        }
        const existingCode = db
          .select()
          .from(schema.codeSessionAttachmentsTable)
          .where(eq(schema.codeSessionAttachmentsTable.id, id))
          .get();
        if (!existingCode) return null;
        db.delete(schema.codeSessionAttachmentsTable)
          .where(eq(schema.codeSessionAttachmentsTable.id, id))
          .run();
        return toStoredCodeSessionAttachment(existingCode);
      },
      async bindToMessage(params) {
        return sqlite.transaction((): BindAttachmentsResult => {
          if (params.attachmentIds.length === 0) {
            return { ok: true, attachments: [] };
          }
          if (params.attachmentIds.length > ATTACHMENT_MAX_PER_MESSAGE) {
            return { ok: false, status: 422, error: 'A message can include at most 8 Attachments' };
          }
          const uniqueIds = Array.from(new Set(params.attachmentIds));
          if (uniqueIds.length !== params.attachmentIds.length) {
            return { ok: false, status: 400, error: 'Duplicate Attachment IDs are not allowed' };
          }

          const rows = db
            .select()
            .from(schema.attachmentsTable)
            .where(inArray(schema.attachmentsTable.id, uniqueIds))
            .all();
          if (rows.length !== uniqueIds.length) {
            return { ok: false, status: 400, error: 'One or more Attachments were not found' };
          }

          let totalBytes = 0;
          for (const row of rows) {
            if (
              row.workspaceId !== params.workspaceId ||
              row.conversationId !== params.conversationId
            ) {
              return {
                ok: false,
                status: 400,
                error: 'Attachment does not belong to this conversation',
              };
            }
            if (row.messageId) {
              return { ok: false, status: 409, error: 'Attachment is already bound to a message' };
            }
            if (row.expiresAt && row.expiresAt <= params.nowIso) {
              return { ok: false, status: 409, error: 'Attachment has expired' };
            }
            totalBytes += row.byteSize;
          }
          if (totalBytes > ATTACHMENT_MAX_MESSAGE_BYTES) {
            return {
              ok: false,
              status: 422,
              error: 'Attachments exceed the 25 MB per-message limit',
            };
          }

          const ordered = uniqueIds.map((id) => rows.find((row) => row.id === id)!);
          for (const row of ordered) {
            db.update(schema.attachmentsTable)
              .set({ messageId: params.messageId, expiresAt: null })
              .where(eq(schema.attachmentsTable.id, row.id))
              .run();
          }
          db.update(schema.messagesTable)
            .set({
              attachmentNames: ordered.map((row) => row.filename).join(' '),
            })
            .where(eq(schema.messagesTable.id, params.messageId))
            .run();

          return {
            ok: true,
            attachments: ordered.map((row) =>
              toPublicAttachment({
                ...toStoredAttachment(row),
                messageId: params.messageId,
                expiresAt: null,
              }),
            ),
          };
        })();
      },
      async validateStagedForCodeSession(params) {
        if (params.attachmentIds.length === 0) {
          return { ok: true, attachments: [] };
        }
        if (params.attachmentIds.length > ATTACHMENT_MAX_PER_MESSAGE) {
          return { ok: false, status: 422, error: 'A message can include at most 8 Attachments' };
        }
        const uniqueIds = Array.from(new Set(params.attachmentIds));
        if (uniqueIds.length !== params.attachmentIds.length) {
          return { ok: false, status: 400, error: 'Duplicate Attachment IDs are not allowed' };
        }

        const rows = db
          .select()
          .from(schema.codeSessionAttachmentsTable)
          .where(inArray(schema.codeSessionAttachmentsTable.id, uniqueIds))
          .all();
        if (rows.length !== uniqueIds.length) {
          return { ok: false, status: 400, error: 'One or more Attachments were not found' };
        }

        let totalBytes = 0;
        for (const row of rows) {
          if (row.workspaceId !== params.workspaceId) {
            return {
              ok: false,
              status: 400,
              error: 'Attachment does not belong to this workspace',
            };
          }
          if (params.draftKey) {
            if (row.draftKey !== params.draftKey) {
              return {
                ok: false,
                status: 400,
                error: 'Attachment does not belong to this Code Session draft',
              };
            }
          } else if (params.codeSessionId) {
            if (row.codeSessionId !== params.codeSessionId) {
              return {
                ok: false,
                status: 400,
                error: 'Attachment does not belong to this Code Session',
              };
            }
          } else {
            return {
              ok: false,
              status: 400,
              error: 'Missing Code Session or draft scope for Attachments',
            };
          }
          if (row.codeMessageId) {
            return { ok: false, status: 409, error: 'Attachment is already bound to a message' };
          }
          if (row.expiresAt && row.expiresAt <= params.nowIso) {
            return { ok: false, status: 409, error: 'Attachment has expired' };
          }
          totalBytes += row.byteSize;
        }
        if (totalBytes > ATTACHMENT_MAX_MESSAGE_BYTES) {
          return {
            ok: false,
            status: 422,
            error: 'Attachments exceed the 25 MB per-message limit',
          };
        }

        const ordered = uniqueIds.map((id) => rows.find((row) => row.id === id)!);
        return {
          ok: true,
          attachments: ordered.map(toStoredCodeSessionAttachment),
        };
      },
      async bindToCodeMessage(params) {
        return sqlite.transaction((): BindAttachmentsResult => {
          if (params.attachmentIds.length === 0) {
            return { ok: true, attachments: [] };
          }
          if (params.attachmentIds.length > ATTACHMENT_MAX_PER_MESSAGE) {
            return { ok: false, status: 422, error: 'A message can include at most 8 Attachments' };
          }
          const uniqueIds = Array.from(new Set(params.attachmentIds));
          if (uniqueIds.length !== params.attachmentIds.length) {
            return { ok: false, status: 400, error: 'Duplicate Attachment IDs are not allowed' };
          }

          const rows = db
            .select()
            .from(schema.codeSessionAttachmentsTable)
            .where(inArray(schema.codeSessionAttachmentsTable.id, uniqueIds))
            .all();
          if (rows.length !== uniqueIds.length) {
            return { ok: false, status: 400, error: 'One or more Attachments were not found' };
          }

          let totalBytes = 0;
          for (const row of rows) {
            if (row.workspaceId !== params.workspaceId) {
              return {
                ok: false,
                status: 400,
                error: 'Attachment does not belong to this workspace',
              };
            }
            if (params.draftKey) {
              if (row.draftKey !== params.draftKey) {
                return {
                  ok: false,
                  status: 400,
                  error: 'Attachment does not belong to this Code Session draft',
                };
              }
            } else if (row.codeSessionId !== params.codeSessionId) {
              return {
                ok: false,
                status: 400,
                error: 'Attachment does not belong to this Code Session',
              };
            }
            if (row.codeMessageId) {
              return { ok: false, status: 409, error: 'Attachment is already bound to a message' };
            }
            if (row.expiresAt && row.expiresAt <= params.nowIso) {
              return { ok: false, status: 409, error: 'Attachment has expired' };
            }
            totalBytes += row.byteSize;
          }
          if (totalBytes > ATTACHMENT_MAX_MESSAGE_BYTES) {
            return {
              ok: false,
              status: 422,
              error: 'Attachments exceed the 25 MB per-message limit',
            };
          }

          const ordered = uniqueIds.map((id) => rows.find((row) => row.id === id)!);
          for (const row of ordered) {
            const nextRelativePath = params.relativePathsById?.[row.id] ?? row.relativePath;
            db.update(schema.codeSessionAttachmentsTable)
              .set({
                codeSessionId: params.codeSessionId,
                codeMessageId: params.codeMessageId,
                draftKey: null,
                relativePath: nextRelativePath,
                expiresAt: null,
              })
              .where(eq(schema.codeSessionAttachmentsTable.id, row.id))
              .run();
          }

          return {
            ok: true,
            attachments: ordered.map((row) =>
              toPublicAttachment({
                ...toStoredCodeSessionAttachment(row),
                codeSessionId: params.codeSessionId,
                messageId: params.codeMessageId,
                draftKey: null,
                relativePath: params.relativePathsById?.[row.id] ?? row.relativePath,
                expiresAt: null,
              }),
            ),
          };
        })();
      },
      async listUnseenForBot(botId, conversationIds) {
        if (conversationIds.length === 0) return [];
        const bound = db
          .select()
          .from(schema.attachmentsTable)
          .where(
            and(
              inArray(schema.attachmentsTable.conversationId, conversationIds),
              isNotNull(schema.attachmentsTable.messageId),
            ),
          )
          .orderBy(asc(schema.attachmentsTable.createdAt))
          .all();
        if (bound.length === 0) return [];
        const delivered = new Set(
          db
            .select({ attachmentId: schema.attachmentDeliveriesTable.attachmentId })
            .from(schema.attachmentDeliveriesTable)
            .where(
              and(
                eq(schema.attachmentDeliveriesTable.botId, botId),
                inArray(
                  schema.attachmentDeliveriesTable.attachmentId,
                  bound.map((row) => row.id),
                ),
              ),
            )
            .all()
            .map((row) => row.attachmentId),
        );
        return bound.filter((row) => !delivered.has(row.id)).map(toStoredAttachment);
      },
      async markDelivered(params) {
        if (params.attachmentIds.length === 0) return;
        for (const attachmentId of params.attachmentIds) {
          db.insert(schema.attachmentDeliveriesTable)
            .values({
              workspaceId: params.workspaceId,
              attachmentId,
              botId: params.botId,
              conversationId: params.conversationId,
              deliveredAt: params.deliveredAt,
            })
            .onConflictDoNothing()
            .run();
        }
      },
    },

    sessions: {
      async getByKey(workspaceId, botId, contextType, contextId) {
        const botCond =
          botId === null
            ? isNull(schema.sessionsTable.botId)
            : eq(schema.sessionsTable.botId, botId);
        const row = db
          .select()
          .from(schema.sessionsTable)
          .where(
            and(
              eq(schema.sessionsTable.workspaceId, workspaceId),
              botCond,
              eq(schema.sessionsTable.contextType, contextType),
              eq(schema.sessionsTable.contextId, contextId),
            ),
          )
          .get();
        return row ? toSession(row) : null;
      },
      async listByBot(botId) {
        return db
          .select()
          .from(schema.sessionsTable)
          .where(eq(schema.sessionsTable.botId, botId))
          .orderBy(desc(schema.sessionsTable.lastActiveAt))
          .all()
          .map(toSession);
      },
      async listByConversation(workspaceId, contextId) {
        return db
          .select()
          .from(schema.sessionsTable)
          .where(
            and(
              eq(schema.sessionsTable.workspaceId, workspaceId),
              eq(schema.sessionsTable.contextId, contextId),
              inArray(schema.sessionsTable.contextType, ['direct_chat', 'channel', 'thread']),
            ),
          )
          .orderBy(desc(schema.sessionsTable.lastActiveAt))
          .all()
          .map(toSession);
      },
      async upsert(session) {
        const botCond =
          session.botId === null
            ? isNull(schema.sessionsTable.botId)
            : eq(schema.sessionsTable.botId, session.botId);
        const existingByContext = db
          .select()
          .from(schema.sessionsTable)
          .where(
            and(
              eq(schema.sessionsTable.workspaceId, session.workspaceId),
              botCond,
              eq(schema.sessionsTable.contextType, session.contextType),
              eq(schema.sessionsTable.contextId, session.contextId),
            ),
          )
          .get();

        const existingById =
          existingByContext ??
          (session.turnCount === undefined ||
          session.rotatedAt === undefined ||
          session.lastRotatedMessageId === undefined
            ? db
                .select()
                .from(schema.sessionsTable)
                .where(eq(schema.sessionsTable.id, session.id))
                .get()
            : undefined);

        const turnCount = session.turnCount ?? existingById?.turnCount ?? 0;
        const rotatedAt =
          session.rotatedAt !== undefined ? session.rotatedAt : (existingById?.rotatedAt ?? null);
        const lastRotatedMessageId =
          session.lastRotatedMessageId !== undefined
            ? session.lastRotatedMessageId
            : (existingById?.lastRotatedMessageId ?? null);

        if (existingByContext && existingByContext.id !== session.id) {
          db.update(schema.sessionsTable)
            .set({
              providerProfileId: session.providerProfileId,
              acpSessionId: session.acpSessionId,
              state: session.state,
              turnCount,
              rotatedAt,
              lastRotatedMessageId,
              lastActiveAt: session.lastActiveAt,
            })
            .where(eq(schema.sessionsTable.id, existingByContext.id))
            .run();
          return {
            ...session,
            id: existingByContext.id,
            createdAt: existingByContext.createdAt,
            turnCount,
            rotatedAt,
            lastRotatedMessageId,
          };
        }

        const values = {
          ...session,
          turnCount,
          rotatedAt,
          lastRotatedMessageId,
        };
        db.insert(schema.sessionsTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.sessionsTable.id,
            set: {
              providerProfileId: values.providerProfileId,
              acpSessionId: values.acpSessionId,
              state: values.state,
              turnCount: values.turnCount,
              rotatedAt: values.rotatedAt,
              lastRotatedMessageId: values.lastRotatedMessageId,
              lastActiveAt: values.lastActiveAt,
            },
          })
          .run();
        return values;
      },
      async markAllParked(workspaceId) {
        const res = db
          .update(schema.sessionsTable)
          .set({ state: 'parked' })
          .where(
            and(
              eq(schema.sessionsTable.workspaceId, workspaceId),
              eq(schema.sessionsTable.state, 'warm'),
            ),
          )
          .run();
        return res.changes;
      },
      async markCodeSessionsParked(workspaceId) {
        const res = db
          .update(schema.sessionsTable)
          .set({ state: 'parked' })
          .where(
            and(
              eq(schema.sessionsTable.workspaceId, workspaceId),
              eq(schema.sessionsTable.contextType, 'code_session'),
              eq(schema.sessionsTable.state, 'warm'),
            ),
          )
          .run();
        return res.changes;
      },
      async clearAcpSessionIds(workspaceId, botId) {
        const conds = [eq(schema.sessionsTable.workspaceId, workspaceId)];
        if (botId) {
          conds.push(eq(schema.sessionsTable.botId, botId));
        }
        const res = db
          .update(schema.sessionsTable)
          .set({ acpSessionId: null, state: 'parked' })
          .where(and(...conds))
          .run();
        return res.changes;
      },
      async delete(id) {
        db.delete(schema.sessionsTable).where(eq(schema.sessionsTable.id, id)).run();
      },
    },

    memoryGardenRuns: {
      async listByBot(workspaceId, botId, limit = 20) {
        if (limit <= 0) {
          return [];
        }
        return db
          .select()
          .from(schema.memoryGardenRunsTable)
          .where(
            and(
              eq(schema.memoryGardenRunsTable.workspaceId, workspaceId),
              eq(schema.memoryGardenRunsTable.botId, botId),
            ),
          )
          .orderBy(
            desc(schema.memoryGardenRunsTable.startedAt),
            desc(schema.memoryGardenRunsTable.id),
          )
          .limit(limit)
          .all()
          .map(toMemoryGardenRun);
      },
      async getById(id) {
        const row = db
          .select()
          .from(schema.memoryGardenRunsTable)
          .where(eq(schema.memoryGardenRunsTable.id, id))
          .get();
        return row ? toMemoryGardenRun(row) : null;
      },
      async getRunningByBot(workspaceId, botId) {
        const row = db
          .select()
          .from(schema.memoryGardenRunsTable)
          .where(
            and(
              eq(schema.memoryGardenRunsTable.workspaceId, workspaceId),
              eq(schema.memoryGardenRunsTable.botId, botId),
              eq(schema.memoryGardenRunsTable.status, 'running'),
            ),
          )
          .orderBy(
            desc(schema.memoryGardenRunsTable.startedAt),
            desc(schema.memoryGardenRunsTable.id),
          )
          .limit(1)
          .get();
        return row ? toMemoryGardenRun(row) : null;
      },
      async upsert(run) {
        const values = {
          id: run.id,
          workspaceId: run.workspaceId,
          botId: run.botId,
          trigger: run.trigger,
          status: run.status,
          summary: run.summary,
          filesUpdated: run.filesUpdated,
          filesArchived: run.filesArchived,
          contradictionsFlagged: run.contradictionsFlagged,
          error: run.error,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
        };
        db.insert(schema.memoryGardenRunsTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.memoryGardenRunsTable.id,
            set: {
              status: values.status,
              summary: values.summary,
              filesUpdated: values.filesUpdated,
              filesArchived: values.filesArchived,
              contradictionsFlagged: values.contradictionsFlagged,
              error: values.error,
              finishedAt: values.finishedAt,
            },
          })
          .run();
        return run;
      },
      async markRunningFailedOnBoot(workspaceId) {
        const now = new Date().toISOString();
        const res = db
          .update(schema.memoryGardenRunsTable)
          .set({
            status: 'failed',
            error: 'Interrupted by daemon restart',
            finishedAt: now,
          })
          .where(
            and(
              eq(schema.memoryGardenRunsTable.workspaceId, workspaceId),
              eq(schema.memoryGardenRunsTable.status, 'running'),
            ),
          )
          .run();
        return res.changes;
      },
    },

    plugins: {
      async listPlugins(workspaceId) {
        return db
          .select()
          .from(schema.pluginsTable)
          .where(eq(schema.pluginsTable.workspaceId, workspaceId))
          .orderBy(asc(schema.pluginsTable.installedAt))
          .all()
          .map(toPlugin);
      },
      async getPluginById(id) {
        const row = db
          .select()
          .from(schema.pluginsTable)
          .where(eq(schema.pluginsTable.id, id))
          .get();
        return row ? toPlugin(row) : null;
      },
      async getPluginByPluginId(workspaceId, pluginId) {
        const row = db
          .select()
          .from(schema.pluginsTable)
          .where(
            and(
              eq(schema.pluginsTable.workspaceId, workspaceId),
              eq(schema.pluginsTable.pluginId, pluginId),
            ),
          )
          .get();
        return row ? toPlugin(row) : null;
      },
      async upsertPlugin(plugin) {
        const values = {
          id: plugin.id,
          workspaceId: plugin.workspaceId,
          pluginId: plugin.pluginId,
          sourceKind: plugin.sourceKind,
          sourceUri: plugin.sourceUri,
          version: plugin.version,
          enabled: plugin.enabled,
          manifestJson: JSON.stringify(plugin.manifest),
          installPath: plugin.installPath,
          installedAt: plugin.installedAt,
        };
        const existingByPluginId = db
          .select()
          .from(schema.pluginsTable)
          .where(
            and(
              eq(schema.pluginsTable.workspaceId, plugin.workspaceId),
              eq(schema.pluginsTable.pluginId, plugin.pluginId),
            ),
          )
          .get();
        if (existingByPluginId && existingByPluginId.id !== plugin.id) {
          db.update(schema.pluginsTable)
            .set({
              sourceKind: values.sourceKind,
              sourceUri: values.sourceUri,
              version: values.version,
              enabled: values.enabled,
              manifestJson: values.manifestJson,
              installPath: values.installPath,
            })
            .where(eq(schema.pluginsTable.id, existingByPluginId.id))
            .run();
          return {
            ...plugin,
            id: existingByPluginId.id,
            installedAt: existingByPluginId.installedAt,
          };
        }
        db.insert(schema.pluginsTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.pluginsTable.id,
            set: {
              sourceKind: values.sourceKind,
              sourceUri: values.sourceUri,
              version: values.version,
              enabled: values.enabled,
              manifestJson: values.manifestJson,
              installPath: values.installPath,
            },
          })
          .run();
        return plugin;
      },
      async deletePlugin(id) {
        db.delete(schema.pluginsTable).where(eq(schema.pluginsTable.id, id)).run();
      },
      async listMcpServers(workspaceId) {
        return db
          .select()
          .from(schema.mcpServersTable)
          .where(eq(schema.mcpServersTable.workspaceId, workspaceId))
          .orderBy(asc(schema.mcpServersTable.createdAt))
          .all()
          .map(toMcpServer);
      },
      async getMcpServerById(id) {
        const row = db
          .select()
          .from(schema.mcpServersTable)
          .where(eq(schema.mcpServersTable.id, id))
          .get();
        return row ? toMcpServer(row) : null;
      },
      async upsertMcpServer(server) {
        const values = {
          id: server.id,
          workspaceId: server.workspaceId,
          pluginId: server.pluginId,
          name: server.name,
          configJson: JSON.stringify(server.config),
          enabled: server.enabled,
          lastHealthJson: server.lastHealth ? JSON.stringify(server.lastHealth) : null,
          createdAt: server.createdAt,
          updatedAt: server.updatedAt,
        };
        db.insert(schema.mcpServersTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.mcpServersTable.id,
            set: {
              name: values.name,
              configJson: values.configJson,
              enabled: values.enabled,
              lastHealthJson: values.lastHealthJson,
              updatedAt: values.updatedAt,
            },
          })
          .run();
        return server;
      },
      async deleteMcpServer(id) {
        db.delete(schema.mcpServersTable).where(eq(schema.mcpServersTable.id, id)).run();
      },
      async deleteMcpServersByPluginId(workspaceId, pluginId) {
        db.delete(schema.mcpServersTable)
          .where(
            and(
              eq(schema.mcpServersTable.workspaceId, workspaceId),
              eq(schema.mcpServersTable.pluginId, pluginId),
            ),
          )
          .run();
      },
      async listUserLayerItems(workspaceId) {
        return db
          .select()
          .from(schema.userLayerItemsTable)
          .where(eq(schema.userLayerItemsTable.workspaceId, workspaceId))
          .orderBy(asc(schema.userLayerItemsTable.itemKey))
          .all()
          .map((row): UserLayerItemRecord => ({
            id: row.id,
            workspaceId: row.workspaceId,
            itemKey: row.itemKey,
            kind: row.kind as UserLayerItemKind,
            enabled: Boolean(row.enabled),
            approvedDigest: row.approvedDigest ?? null,
            approvedAt: row.approvedAt ?? null,
            updatedAt: row.updatedAt,
          }));
      },
      async getUserLayerItem(workspaceId, itemKey) {
        const row = db
          .select()
          .from(schema.userLayerItemsTable)
          .where(
            and(
              eq(schema.userLayerItemsTable.workspaceId, workspaceId),
              eq(schema.userLayerItemsTable.itemKey, itemKey),
            ),
          )
          .get();
        if (!row) return null;
        return {
          id: row.id,
          workspaceId: row.workspaceId,
          itemKey: row.itemKey,
          kind: row.kind as UserLayerItemKind,
          enabled: Boolean(row.enabled),
          approvedDigest: row.approvedDigest ?? null,
          approvedAt: row.approvedAt ?? null,
          updatedAt: row.updatedAt,
        };
      },
      async upsertUserLayerItem(item) {
        const values = {
          id: item.id,
          workspaceId: item.workspaceId,
          itemKey: item.itemKey,
          kind: item.kind,
          enabled: item.enabled,
          approvedDigest: item.approvedDigest,
          approvedAt: item.approvedAt,
          updatedAt: item.updatedAt,
        };
        db.insert(schema.userLayerItemsTable)
          .values(values)
          .onConflictDoUpdate({
            target: [schema.userLayerItemsTable.workspaceId, schema.userLayerItemsTable.itemKey],
            set: {
              kind: values.kind,
              enabled: values.enabled,
              approvedDigest: values.approvedDigest,
              approvedAt: values.approvedAt,
              updatedAt: values.updatedAt,
            },
          })
          .run();
        const saved = await this.getUserLayerItem(item.workspaceId, item.itemKey);
        return saved ?? item;
      },
      async deleteUserLayerItem(workspaceId, itemKey) {
        db.delete(schema.userLayerItemsTable)
          .where(
            and(
              eq(schema.userLayerItemsTable.workspaceId, workspaceId),
              eq(schema.userLayerItemsTable.itemKey, itemKey),
            ),
          )
          .run();
      },
    },

    routines: {
      async list(workspaceId) {
        return db
          .select()
          .from(schema.routinesTable)
          .where(eq(schema.routinesTable.workspaceId, workspaceId))
          .orderBy(asc(schema.routinesTable.createdAt))
          .all()
          .map(toRoutine);
      },
      async getById(id) {
        const row = db
          .select()
          .from(schema.routinesTable)
          .where(eq(schema.routinesTable.id, id))
          .get();
        return row ? toRoutine(row) : null;
      },
      async upsert(routine) {
        const values = {
          id: routine.id,
          workspaceId: routine.workspaceId,
          name: routine.name,
          enabled: routine.enabled,
          triggerJson: JSON.stringify(routine.trigger),
          precheckJson: routine.preCheck ? JSON.stringify(routine.preCheck) : null,
          targetJson: JSON.stringify(routine.target),
          overlapPolicy: routine.overlapPolicy,
          retryPolicyJson: JSON.stringify(routine.retryPolicy),
          unattendedApprovalMode: routine.unattendedApprovalMode,
          approvalTimeoutMs: routine.approvalTimeoutMs,
          scopedAllowlistJson: JSON.stringify(routine.scopedAllowlist),
          lastRunAt: routine.lastRunAt,
          nextRunAt: routine.nextRunAt,
          createdAt: routine.createdAt,
          updatedAt: routine.updatedAt,
        };
        db.insert(schema.routinesTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.routinesTable.id,
            set: {
              name: values.name,
              enabled: values.enabled,
              triggerJson: values.triggerJson,
              precheckJson: values.precheckJson,
              targetJson: values.targetJson,
              overlapPolicy: values.overlapPolicy,
              retryPolicyJson: values.retryPolicyJson,
              unattendedApprovalMode: values.unattendedApprovalMode,
              approvalTimeoutMs: values.approvalTimeoutMs,
              scopedAllowlistJson: values.scopedAllowlistJson,
              lastRunAt: values.lastRunAt,
              nextRunAt: values.nextRunAt,
              updatedAt: values.updatedAt,
            },
          })
          .run();
        return routine;
      },
      async delete(id) {
        db.delete(schema.routinesTable).where(eq(schema.routinesTable.id, id)).run();
      },
      async listRuns(routineId, limit = 50) {
        return db
          .select()
          .from(schema.routineRunsTable)
          .where(eq(schema.routineRunsTable.routineId, routineId))
          .orderBy(desc(schema.routineRunsTable.startedAt), sql`rowid DESC`)
          .limit(limit)
          .all()
          .map(toRoutineRun);
      },
      async getRunById(id) {
        const row = db
          .select()
          .from(schema.routineRunsTable)
          .where(eq(schema.routineRunsTable.id, id))
          .get();
        return row ? toRoutineRun(row) : null;
      },
      async upsertRun(run) {
        const values = {
          id: run.id,
          workspaceId: run.workspaceId,
          routineId: run.routineId,
          status: run.status,
          triggerPayloadJson:
            run.triggerPayload !== undefined ? JSON.stringify(run.triggerPayload) : null,
          precheckOutputJson:
            run.preCheckOutput !== undefined && run.preCheckOutput !== null
              ? JSON.stringify(run.preCheckOutput)
              : null,
          resultConversationId: run.resultConversationId,
          resultMessageId: run.resultMessageId,
          error: run.error,
          attempt: run.attempt,
          durationMs: run.durationMs,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
        };
        db.insert(schema.routineRunsTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.routineRunsTable.id,
            set: {
              status: values.status,
              precheckOutputJson: values.precheckOutputJson,
              resultConversationId: values.resultConversationId,
              resultMessageId: values.resultMessageId,
              error: values.error,
              attempt: values.attempt,
              durationMs: values.durationMs,
              finishedAt: values.finishedAt,
            },
          })
          .run();
        return run;
      },
      async markRunningRunsInterrupted(workspaceId) {
        const now = new Date().toISOString();
        const res = db
          .update(schema.routineRunsTable)
          .set({
            status: 'interrupted',
            error: 'Interrupted by daemon restart',
            finishedAt: now,
          })
          .where(
            and(
              eq(schema.routineRunsTable.workspaceId, workspaceId),
              inArray(schema.routineRunsTable.status, ['running', 'waiting_approval']),
            ),
          )
          .run();
        return res.changes;
      },
    },

    services: {
      async list(workspaceId) {
        return db
          .select()
          .from(schema.servicesTable)
          .where(eq(schema.servicesTable.workspaceId, workspaceId))
          .orderBy(asc(schema.servicesTable.createdAt))
          .all()
          .map(toService);
      },
      async getById(id) {
        const row = db
          .select()
          .from(schema.servicesTable)
          .where(eq(schema.servicesTable.id, id))
          .get();
        return row ? toService(row) : null;
      },
      async getBySlug(workspaceId, slug) {
        const row = db
          .select()
          .from(schema.servicesTable)
          .where(
            and(
              eq(schema.servicesTable.workspaceId, workspaceId),
              eq(schema.servicesTable.slug, slug),
            ),
          )
          .get();
        return row ? toService(row) : null;
      },
      async upsert(service) {
        const values = {
          id: service.id,
          workspaceId: service.workspaceId,
          slug: service.slug,
          name: service.name,
          description: service.description,
          runtime: service.runtime,
          manifestPath: service.manifestPath,
          autostart: service.autostart,
          assignedPort: service.assignedPort,
          desiredState: service.desiredState,
          runtimeStatus: service.runtimeStatus,
          pid: service.pid,
          lastHealthAt: service.lastHealthAt,
          restartCount: service.restartCount,
          lastError: service.lastError,
          createdByActorKind: service.createdBy.kind,
          createdByActorId: service.createdBy.id,
          createdAt: service.createdAt,
          updatedAt: service.updatedAt,
        };
        db.insert(schema.servicesTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.servicesTable.id,
            set: {
              name: values.name,
              description: values.description,
              runtime: values.runtime,
              manifestPath: values.manifestPath,
              autostart: values.autostart,
              assignedPort: values.assignedPort,
              desiredState: values.desiredState,
              runtimeStatus: values.runtimeStatus,
              pid: values.pid,
              lastHealthAt: values.lastHealthAt,
              restartCount: values.restartCount,
              lastError: values.lastError,
              updatedAt: values.updatedAt,
            },
          })
          .run();
        return service;
      },
      async delete(id) {
        db.delete(schema.servicesTable).where(eq(schema.servicesTable.id, id)).run();
      },
      async resetRuntimeStatusesOnBoot(workspaceId) {
        const now = new Date().toISOString();
        const res = db
          .update(schema.servicesTable)
          .set({
            runtimeStatus: 'stopped',
            pid: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.servicesTable.workspaceId, workspaceId),
              inArray(schema.servicesTable.runtimeStatus, ['running', 'starting']),
            ),
          )
          .run();
        return res.changes;
      },
    },

    approvals: {
      async list(workspaceId, opts) {
        const conds = [eq(schema.approvalsTable.workspaceId, workspaceId)];
        if (opts?.status) {
          conds.push(eq(schema.approvalsTable.status, opts.status));
        }
        if (opts?.conversationId) {
          conds.push(eq(schema.approvalsTable.conversationId, opts.conversationId));
        }
        if (opts?.botId) {
          conds.push(eq(schema.approvalsTable.botId, opts.botId));
        }
        if (opts?.codeSessionId) {
          conds.push(eq(schema.approvalsTable.codeSessionId, opts.codeSessionId));
        }
        return db
          .select()
          .from(schema.approvalsTable)
          .where(and(...conds))
          .orderBy(asc(schema.approvalsTable.createdAt), sql`rowid ASC`)
          .all()
          .map(toApproval);
      },
      async getById(id) {
        const row = db
          .select()
          .from(schema.approvalsTable)
          .where(eq(schema.approvalsTable.id, id))
          .get();
        return row ? toApproval(row) : null;
      },
      async upsert(approval) {
        const values = {
          id: approval.id,
          workspaceId: approval.workspaceId,
          botId: approval.botId,
          codeSessionId: approval.codeSessionId ?? null,
          conversationId: approval.conversationId,
          messageId: approval.messageId,
          routineRunId: approval.routineRunId,
          category: approval.category,
          title: approval.title,
          payloadJson: JSON.stringify(approval.payload),
          status: approval.status,
          resolvedByActorId: approval.resolvedByActorId,
          resolutionNote: approval.resolutionNote,
          createdAt: approval.createdAt,
          resolvedAt: approval.resolvedAt,
        };
        db.insert(schema.approvalsTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.approvalsTable.id,
            set: {
              status: values.status,
              resolvedByActorId: values.resolvedByActorId,
              resolutionNote: values.resolutionNote,
              resolvedAt: values.resolvedAt,
            },
          })
          .run();
        return approval;
      },
      async expirePendingByCodeSessions(workspaceId) {
        const res = db
          .update(schema.approvalsTable)
          .set({ status: 'expired', resolvedAt: new Date().toISOString() })
          .where(
            and(
              eq(schema.approvalsTable.workspaceId, workspaceId),
              isNotNull(schema.approvalsTable.codeSessionId),
              eq(schema.approvalsTable.status, 'pending'),
            ),
          )
          .run();
        return res.changes;
      },
    },

    auditLogs: {
      async append(entry) {
        db.insert(schema.auditLogsTable)
          .values({
            id: entry.id,
            workspaceId: entry.workspaceId,
            actorKind: entry.actor.kind,
            actorId: entry.actor.id,
            action: entry.action,
            targetType: entry.targetType,
            targetId: entry.targetId,
            detailJson: JSON.stringify(entry.detail),
            createdAt: entry.createdAt,
          })
          .run();
      },
      async listRecent(workspaceId, limit = 100) {
        return db
          .select()
          .from(schema.auditLogsTable)
          .where(eq(schema.auditLogsTable.workspaceId, workspaceId))
          .orderBy(desc(schema.auditLogsTable.createdAt))
          .limit(limit)
          .all()
          .map(toAuditLog);
      },
    },

    projects: {
      async list(workspaceId) {
        return db
          .select()
          .from(schema.projectsTable)
          .where(eq(schema.projectsTable.workspaceId, workspaceId))
          .orderBy(asc(schema.projectsTable.createdAt), asc(schema.projectsTable.name))
          .all()
          .map(toProject);
      },
      async getById(id) {
        const row = db
          .select()
          .from(schema.projectsTable)
          .where(eq(schema.projectsTable.id, id))
          .get();
        return row ? toProject(row) : null;
      },
      async getByRootPath(workspaceId, rootPath) {
        const row = db
          .select()
          .from(schema.projectsTable)
          .where(
            and(
              eq(schema.projectsTable.workspaceId, workspaceId),
              eq(schema.projectsTable.rootPath, rootPath),
            ),
          )
          .get();
        return row ? toProject(row) : null;
      },
      async upsert(project) {
        const values = {
          id: project.id,
          workspaceId: project.workspaceId,
          name: project.name,
          rootPath: project.rootPath,
          primaryWorktreeId: project.primaryWorktreeId,
          defaultBranch: project.defaultBranch,
          createdAt: project.createdAt,
        };
        db.insert(schema.projectsTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.projectsTable.id,
            set: {
              name: values.name,
              rootPath: values.rootPath,
              primaryWorktreeId: values.primaryWorktreeId,
              defaultBranch: values.defaultBranch,
            },
          })
          .run();
        return project;
      },
      async delete(id) {
        db.delete(schema.projectsTable).where(eq(schema.projectsTable.id, id)).run();
      },
    },

    worktrees: {
      async listByProject(projectId) {
        return db
          .select()
          .from(schema.worktreesTable)
          .where(eq(schema.worktreesTable.projectId, projectId))
          .orderBy(asc(schema.worktreesTable.createdAt))
          .all()
          .map(toWorktree);
      },
      async listByWorkspace(workspaceId) {
        return db
          .select()
          .from(schema.worktreesTable)
          .where(eq(schema.worktreesTable.workspaceId, workspaceId))
          .orderBy(asc(schema.worktreesTable.createdAt))
          .all()
          .map(toWorktree);
      },
      async getById(id) {
        const row = db
          .select()
          .from(schema.worktreesTable)
          .where(eq(schema.worktreesTable.id, id))
          .get();
        return row ? toWorktree(row) : null;
      },
      async getByPath(workspaceId, wtPath) {
        const row = db
          .select()
          .from(schema.worktreesTable)
          .where(
            and(
              eq(schema.worktreesTable.workspaceId, workspaceId),
              eq(schema.worktreesTable.path, wtPath),
            ),
          )
          .get();
        return row ? toWorktree(row) : null;
      },
      async upsert(worktree) {
        const values = {
          id: worktree.id,
          workspaceId: worktree.workspaceId,
          projectId: worktree.projectId,
          origin: worktree.origin,
          path: worktree.path,
          branch: worktree.branch,
          createdByCodeSessionId: worktree.createdByCodeSessionId ?? null,
          createdAt: worktree.createdAt,
        };
        db.insert(schema.worktreesTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.worktreesTable.id,
            set: {
              origin: values.origin,
              path: values.path,
              branch: values.branch,
              createdByCodeSessionId: values.createdByCodeSessionId,
            },
          })
          .run();
        return worktree;
      },
      async delete(id) {
        db.delete(schema.worktreesTable).where(eq(schema.worktreesTable.id, id)).run();
      },
    },

    codeSessions: {
      async list(workspaceId, opts) {
        const conds = [eq(schema.codeSessionsTable.workspaceId, workspaceId)];
        if (opts?.status && opts.status !== 'all') {
          conds.push(eq(schema.codeSessionsTable.status, opts.status));
        }
        if (opts?.linkedBotId) {
          conds.push(eq(schema.codeSessionsTable.linkedBotId, opts.linkedBotId));
        }
        if (opts?.linkedConversationId) {
          conds.push(eq(schema.codeSessionsTable.linkedConversationId, opts.linkedConversationId));
        }
        if (opts?.createdByActorKind) {
          conds.push(eq(schema.codeSessionsTable.createdByActorKind, opts.createdByActorKind));
        }
        if (opts?.projectId) {
          conds.push(
            sql`EXISTS (
              SELECT 1
              FROM code_session_mounts m
              JOIN worktrees w ON w.id = m.worktree_id
              WHERE m.code_session_id = ${schema.codeSessionsTable.id}
                AND w.project_id = ${opts.projectId}
            )`,
          );
        }
        const sessions = db
          .select()
          .from(schema.codeSessionsTable)
          .where(and(...conds))
          .orderBy(
            desc(schema.codeSessionsTable.updatedAt),
            desc(schema.codeSessionsTable.createdAt),
          )
          .all()
          .map((row) => toCodeSession(row));
        return withChildCounts(sessions);
      },
      async getById(id) {
        const row = db
          .select()
          .from(schema.codeSessionsTable)
          .where(eq(schema.codeSessionsTable.id, id))
          .get();
        return row ? withChildCount(toCodeSession(row)) : null;
      },
      async upsert(session) {
        const values = {
          id: session.id,
          workspaceId: session.workspaceId,
          parentCodeSessionId: session.parentCodeSessionId ?? null,
          title: session.title,
          slug: session.slug,
          lifecycle: session.lifecycle,
          providerProfileId: session.providerProfileId,
          model: session.model ?? null,
          effort: session.effort ?? null,
          autonomyPolicy: session.autonomyPolicy,
          approvalRulesJson: JSON.stringify(session.approvalRules ?? []),
          codeMode: session.codeMode,
          status: session.status,
          briefJson: session.briefJson ?? null,
          linkedConversationId: session.linkedConversationId ?? null,
          linkedBotId: session.linkedBotId ?? null,
          checklistJson:
            session.checklist && session.checklist.items.length > 0
              ? JSON.stringify(session.checklist)
              : null,
          lastTurnInitiator: session.lastTurnInitiator ?? null,
          implementationStartedAt: session.implementationStartedAt ?? null,
          implementationCodeSessionId: session.implementationCodeSessionId ?? null,
          unattendedSpawnCount: session.unattendedSpawnCount ?? 0,
          createdByActorKind: session.createdByActorKind ?? 'human',
          createdByActorId: session.createdByActorId ?? null,
          externalCwd: session.externalCwd ?? null,
          readOnly: session.readOnly ?? false,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        };
        const updateSet: Record<string, unknown> = {
          parentCodeSessionId: values.parentCodeSessionId,
          title: values.title,
          slug: values.slug,
          lifecycle: values.lifecycle,
          providerProfileId: values.providerProfileId,
          model: values.model,
          effort: values.effort,
          autonomyPolicy: values.autonomyPolicy,
          codeMode: values.codeMode,
          status: values.status,
          briefJson: values.briefJson,
          linkedConversationId: values.linkedConversationId,
          linkedBotId: values.linkedBotId,
          implementationStartedAt: values.implementationStartedAt,
          implementationCodeSessionId: values.implementationCodeSessionId,
          updatedAt: values.updatedAt,
        };
        if (session.createdByActorKind !== undefined) {
          updateSet.createdByActorKind = session.createdByActorKind;
        }
        if (session.createdByActorId !== undefined) {
          updateSet.createdByActorId = session.createdByActorId;
        }
        if (session.externalCwd !== undefined) {
          updateSet.externalCwd = session.externalCwd;
        }
        if (session.readOnly !== undefined) {
          updateSet.readOnly = session.readOnly;
        }
        db.insert(schema.codeSessionsTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.codeSessionsTable.id,
            set: updateSet,
          })
          .run();
        const persisted = db
          .select({
            checklistJson: schema.codeSessionsTable.checklistJson,
            approvalRulesJson: schema.codeSessionsTable.approvalRulesJson,
            lastTurnInitiator: schema.codeSessionsTable.lastTurnInitiator,
            implementationStartedAt: schema.codeSessionsTable.implementationStartedAt,
            implementationCodeSessionId: schema.codeSessionsTable.implementationCodeSessionId,
            unattendedSpawnCount: schema.codeSessionsTable.unattendedSpawnCount,
            createdByActorKind: schema.codeSessionsTable.createdByActorKind,
            createdByActorId: schema.codeSessionsTable.createdByActorId,
            externalCwd: schema.codeSessionsTable.externalCwd,
            readOnly: schema.codeSessionsTable.readOnly,
          })
          .from(schema.codeSessionsTable)
          .where(eq(schema.codeSessionsTable.id, session.id))
          .get();
        return withChildCount({
          ...session,
          lastTurnInitiator:
            (persisted?.lastTurnInitiator as CodeSessionTurnInitiator | null) ??
            values.lastTurnInitiator,
          implementationStartedAt:
            persisted !== undefined
              ? (persisted.implementationStartedAt ?? null)
              : values.implementationStartedAt,
          implementationCodeSessionId:
            persisted !== undefined
              ? (persisted.implementationCodeSessionId ?? null)
              : values.implementationCodeSessionId,
          unattendedSpawnCount: persisted?.unattendedSpawnCount ?? values.unattendedSpawnCount,
          createdByActorKind:
            (persisted?.createdByActorKind as ActorKind | undefined) ?? values.createdByActorKind,
          createdByActorId:
            persisted !== undefined ? persisted.createdByActorId : values.createdByActorId,
          externalCwd: persisted !== undefined ? persisted.externalCwd : values.externalCwd,
          readOnly: persisted !== undefined ? Boolean(persisted.readOnly) : values.readOnly,
          childCount: session.childCount ?? 0,
          checklist: parseChecklistJson(persisted?.checklistJson),
          approvalRules: parseApprovalRulesJson(persisted?.approvalRulesJson),
        });
      },
      async setChecklist(codeSessionId, checklist) {
        db.update(schema.codeSessionsTable)
          .set({
            checklistJson:
              checklist && checklist.items.length > 0 ? JSON.stringify(checklist) : null,
          })
          .where(eq(schema.codeSessionsTable.id, codeSessionId))
          .run();
      },
      async setApprovalRules(codeSessionId, rules) {
        db.update(schema.codeSessionsTable)
          .set({
            approvalRulesJson: JSON.stringify(rules),
            updatedAt: new Date().toISOString(),
          })
          .where(eq(schema.codeSessionsTable.id, codeSessionId))
          .run();
      },
      async setLastTurnInitiator(codeSessionId, initiator) {
        db.update(schema.codeSessionsTable)
          .set({ lastTurnInitiator: initiator })
          .where(eq(schema.codeSessionsTable.id, codeSessionId))
          .run();
      },
      async finalizeInFlightChecklists(workspaceId, nowIso) {
        return sqlite.transaction(() => {
          const rows = db
            .select({
              id: schema.codeSessionsTable.id,
              checklistJson: schema.codeSessionsTable.checklistJson,
            })
            .from(schema.codeSessionsTable)
            .where(
              and(
                eq(schema.codeSessionsTable.workspaceId, workspaceId),
                isNotNull(schema.codeSessionsTable.checklistJson),
              ),
            )
            .all();
          let updated = 0;
          for (const row of rows) {
            const parsed = parseChecklistJson(row.checklistJson);
            if (!parsed) continue;
            const finalized = finalizeChecklistInFlight(parsed, 'pending', nowIso);
            if (!finalized) continue;
            db.update(schema.codeSessionsTable)
              .set({ checklistJson: JSON.stringify(finalized) })
              .where(eq(schema.codeSessionsTable.id, row.id))
              .run();
            updated += 1;
          }
          return updated;
        })();
      },
      async delete(id) {
        db.delete(schema.codeSessionsTable).where(eq(schema.codeSessionsTable.id, id)).run();
      },
      async listMounts(codeSessionId) {
        return db
          .select()
          .from(schema.codeSessionMountsTable)
          .where(eq(schema.codeSessionMountsTable.codeSessionId, codeSessionId))
          .orderBy(asc(schema.codeSessionMountsTable.mountedAt))
          .all()
          .map(toCodeSessionMount);
      },
      async listMountsByWorktree(worktreeId) {
        return db
          .select()
          .from(schema.codeSessionMountsTable)
          .where(eq(schema.codeSessionMountsTable.worktreeId, worktreeId))
          .orderBy(asc(schema.codeSessionMountsTable.mountedAt))
          .all()
          .map(toCodeSessionMount);
      },
      async listMountsByWorkspace(workspaceId) {
        return db
          .select()
          .from(schema.codeSessionMountsTable)
          .where(eq(schema.codeSessionMountsTable.workspaceId, workspaceId))
          .orderBy(asc(schema.codeSessionMountsTable.mountedAt))
          .all()
          .map(toCodeSessionMount);
      },
      async upsertMount(mount) {
        const values = {
          workspaceId: mount.workspaceId,
          codeSessionId: mount.codeSessionId,
          worktreeId: mount.worktreeId,
          role: mount.role,
          mountedAt: mount.mountedAt,
        };
        db.insert(schema.codeSessionMountsTable)
          .values(values)
          .onConflictDoUpdate({
            target: [
              schema.codeSessionMountsTable.codeSessionId,
              schema.codeSessionMountsTable.worktreeId,
            ],
            set: {
              role: values.role,
            },
          })
          .run();
        return mount;
      },
      async removeMount(codeSessionId, worktreeId) {
        db.delete(schema.codeSessionMountsTable)
          .where(
            and(
              eq(schema.codeSessionMountsTable.codeSessionId, codeSessionId),
              eq(schema.codeSessionMountsTable.worktreeId, worktreeId),
            ),
          )
          .run();
      },
      async removeAllMounts(codeSessionId) {
        db.delete(schema.codeSessionMountsTable)
          .where(eq(schema.codeSessionMountsTable.codeSessionId, codeSessionId))
          .run();
      },
      async claimWriterLocks(codeSessionId, worktreeIds) {
        const uniqueWorktreeIds = [...new Set(worktreeIds)];
        if (uniqueWorktreeIds.length === 0) {
          return { ok: true };
        }
        return sqlite
          .transaction((): ClaimWriterLocksResult => {
            const placeholders = uniqueWorktreeIds.map(() => '?').join(', ');
            const conflict = sqlite
              .prepare(
                `
              SELECT
                m.worktree_id AS worktreeId,
                m.code_session_id AS lockedByCodeSessionId,
                cs.title AS lockedByTitle
              FROM code_session_mounts m
              JOIN code_sessions cs ON cs.id = m.code_session_id
              WHERE m.worktree_id IN (${placeholders})
                AND m.role = 'writer'
                AND m.code_session_id != ?
              LIMIT 1
            `,
              )
              .get(...uniqueWorktreeIds, codeSessionId) as
              | {
                  worktreeId: string;
                  lockedByCodeSessionId: string;
                  lockedByTitle: string;
                }
              | undefined;

            if (conflict) {
              return { ok: false, conflict };
            }

            db.update(schema.codeSessionMountsTable)
              .set({ role: 'writer' })
              .where(
                and(
                  eq(schema.codeSessionMountsTable.codeSessionId, codeSessionId),
                  inArray(schema.codeSessionMountsTable.worktreeId, uniqueWorktreeIds),
                ),
              )
              .run();
            return { ok: true };
          })
          .immediate();
      },
      async releaseWriterLocks(codeSessionId) {
        const res = db
          .update(schema.codeSessionMountsTable)
          .set({ role: 'reader' })
          .where(
            and(
              eq(schema.codeSessionMountsTable.codeSessionId, codeSessionId),
              eq(schema.codeSessionMountsTable.role, 'writer'),
            ),
          )
          .run();
        return res.changes;
      },
      async releaseAllWriterLocks(workspaceId) {
        const res = db
          .update(schema.codeSessionMountsTable)
          .set({ role: 'reader' })
          .where(
            and(
              eq(schema.codeSessionMountsTable.workspaceId, workspaceId),
              eq(schema.codeSessionMountsTable.role, 'writer'),
            ),
          )
          .run();
        return res.changes;
      },
      async listChildren(parentCodeSessionId, opts) {
        const conds = [eq(schema.codeSessionsTable.parentCodeSessionId, parentCodeSessionId)];
        if (!opts?.includeArchived) {
          conds.push(eq(schema.codeSessionsTable.status, 'active'));
        }
        const sessions = db
          .select()
          .from(schema.codeSessionsTable)
          .where(and(...conds))
          .orderBy(asc(schema.codeSessionsTable.createdAt), asc(schema.codeSessionsTable.id))
          .all()
          .map((row) => toCodeSession(row));
        return withChildCounts(sessions);
      },
      async listSubtree(rootCodeSessionId, opts) {
        const root = db
          .select()
          .from(schema.codeSessionsTable)
          .where(eq(schema.codeSessionsTable.id, rootCodeSessionId))
          .get();
        if (!root) return [];
        const collected: Array<Omit<CodeSession, 'childCount'> & { childCount?: number }> = [];
        const queue = [rootCodeSessionId];
        const seen = new Set<string>();
        while (queue.length > 0) {
          const currentId = queue.shift();
          if (!currentId || seen.has(currentId)) continue;
          seen.add(currentId);
          const row = db
            .select()
            .from(schema.codeSessionsTable)
            .where(eq(schema.codeSessionsTable.id, currentId))
            .get();
          if (!row) continue;
          if (opts?.includeArchived || row.status === 'active' || row.id === rootCodeSessionId) {
            collected.push(toCodeSession(row));
          }
          const children = db
            .select({ id: schema.codeSessionsTable.id })
            .from(schema.codeSessionsTable)
            .where(eq(schema.codeSessionsTable.parentCodeSessionId, currentId))
            .orderBy(asc(schema.codeSessionsTable.createdAt), asc(schema.codeSessionsTable.id))
            .all();
          for (const child of children) {
            queue.push(child.id);
          }
        }
        return withChildCounts(collected);
      },
      async getRoot(codeSessionId) {
        let currentId: string | null = codeSessionId;
        const seen = new Set<string>();
        while (currentId) {
          if (seen.has(currentId)) return null;
          seen.add(currentId);
          const row = db
            .select()
            .from(schema.codeSessionsTable)
            .where(eq(schema.codeSessionsTable.id, currentId))
            .get();
          if (!row) return null;
          if (!row.parentCodeSessionId) {
            return withChildCount(toCodeSession(row));
          }
          currentId = row.parentCodeSessionId;
        }
        return null;
      },
      async countChildren(parentCodeSessionId) {
        const row = sqlite
          .prepare('SELECT COUNT(*) AS count FROM code_sessions WHERE parent_code_session_id = ?')
          .get(parentCodeSessionId) as { count: number };
        return row.count;
      },
      async incrementUnattendedSpawnCount(rootCodeSessionId, by) {
        sqlite
          .prepare(
            `UPDATE code_sessions
             SET unattended_spawn_count = unattended_spawn_count + ?
             WHERE id = ? AND parent_code_session_id IS NULL`,
          )
          .run(by, rootCodeSessionId);
        const row = db
          .select({ count: schema.codeSessionsTable.unattendedSpawnCount })
          .from(schema.codeSessionsTable)
          .where(eq(schema.codeSessionsTable.id, rootCodeSessionId))
          .get();
        return row?.count ?? 0;
      },
      async resetUnattendedSpawnCount(rootCodeSessionId) {
        db.update(schema.codeSessionsTable)
          .set({ unattendedSpawnCount: 0 })
          .where(eq(schema.codeSessionsTable.id, rootCodeSessionId))
          .run();
      },
    },

    agentRuns: {
      async create(run) {
        const values = {
          id: run.id,
          workspaceId: run.workspaceId,
          codeSessionId: run.codeSessionId,
          turnId: run.turnId,
          initiatorKind: run.initiatorKind,
          initiatorId: run.initiatorId ?? null,
          status: run.status,
          output: run.output ?? null,
          stopReason: run.stopReason ?? null,
          error: run.error ?? null,
          durationMs: run.durationMs,
          toolCallCount: run.toolCallCount,
          startedAt: run.startedAt,
          completedAt: run.completedAt ?? null,
          updatedAt: run.updatedAt,
        };
        db.insert(schema.agentRunsTable).values(values).run();
        return toAgentRun(values);
      },
      async getById(id) {
        const row = db
          .select()
          .from(schema.agentRunsTable)
          .where(eq(schema.agentRunsTable.id, id))
          .get();
        return row ? toAgentRun(row) : null;
      },
      async getByTurnId(codeSessionId, turnId) {
        const row = db
          .select()
          .from(schema.agentRunsTable)
          .where(
            and(
              eq(schema.agentRunsTable.codeSessionId, codeSessionId),
              eq(schema.agentRunsTable.turnId, turnId),
            ),
          )
          .orderBy(desc(schema.agentRunsTable.startedAt), sql`rowid DESC`)
          .limit(1)
          .get();
        return row ? toAgentRun(row) : null;
      },
      async getActiveByCodeSession(codeSessionId) {
        const row = db
          .select()
          .from(schema.agentRunsTable)
          .where(
            and(
              eq(schema.agentRunsTable.codeSessionId, codeSessionId),
              inArray(schema.agentRunsTable.status, ['running', 'waiting_approval']),
            ),
          )
          .orderBy(desc(schema.agentRunsTable.startedAt), sql`rowid DESC`)
          .limit(1)
          .get();
        return row ? toAgentRun(row) : null;
      },
      async listByCodeSession(codeSessionId, limit = 50) {
        if (limit <= 0) return [];
        return db
          .select()
          .from(schema.agentRunsTable)
          .where(eq(schema.agentRunsTable.codeSessionId, codeSessionId))
          .orderBy(desc(schema.agentRunsTable.startedAt), sql`rowid DESC`)
          .limit(limit)
          .all()
          .map(toAgentRun);
      },
      async listByWorkspace(workspaceId, opts) {
        const limit = opts?.limit ?? 50;
        if (limit <= 0) return [];
        const conds = [eq(schema.agentRunsTable.workspaceId, workspaceId)];
        if (opts?.status) {
          conds.push(eq(schema.agentRunsTable.status, opts.status));
        }
        return db
          .select()
          .from(schema.agentRunsTable)
          .where(and(...conds))
          .orderBy(desc(schema.agentRunsTable.startedAt), sql`rowid DESC`)
          .limit(limit)
          .all()
          .map(toAgentRun);
      },
      async update(id, patch) {
        const setValues: Partial<typeof schema.agentRunsTable.$inferInsert> = {};
        if (patch.status !== undefined) setValues.status = patch.status;
        if (patch.output !== undefined) setValues.output = patch.output;
        if (patch.stopReason !== undefined) setValues.stopReason = patch.stopReason;
        if (patch.error !== undefined) setValues.error = patch.error;
        if (patch.durationMs !== undefined) setValues.durationMs = patch.durationMs;
        if (patch.toolCallCount !== undefined) setValues.toolCallCount = patch.toolCallCount;
        if (patch.completedAt !== undefined) setValues.completedAt = patch.completedAt;
        if (patch.updatedAt !== undefined) setValues.updatedAt = patch.updatedAt;
        if (Object.keys(setValues).length === 0) {
          return this.getById(id);
        }
        const res = db
          .update(schema.agentRunsTable)
          .set(setValues)
          .where(eq(schema.agentRunsTable.id, id))
          .run();
        if (res.changes === 0) return null;
        return this.getById(id);
      },
      async markActiveInterruptedOnBoot(workspaceId, nowIso) {
        const res = db
          .update(schema.agentRunsTable)
          .set({
            status: 'interrupted',
            error: 'daemon_restarted',
            completedAt: nowIso,
            updatedAt: nowIso,
          })
          .where(
            and(
              eq(schema.agentRunsTable.workspaceId, workspaceId),
              inArray(schema.agentRunsTable.status, ['running', 'waiting_approval']),
            ),
          )
          .run();
        return res.changes;
      },
    },

    pullRequestBindings: {
      async listByCodeSession(codeSessionId) {
        return db
          .select()
          .from(schema.codeSessionPullRequestsTable)
          .where(eq(schema.codeSessionPullRequestsTable.codeSessionId, codeSessionId))
          .orderBy(
            desc(schema.codeSessionPullRequestsTable.githubUpdatedAt),
            desc(schema.codeSessionPullRequestsTable.number),
          )
          .all()
          .map(toPullRequestBinding);
      },
      async listByWorkspace(workspaceId) {
        return db
          .select()
          .from(schema.codeSessionPullRequestsTable)
          .where(eq(schema.codeSessionPullRequestsTable.workspaceId, workspaceId))
          .orderBy(
            desc(schema.codeSessionPullRequestsTable.githubUpdatedAt),
            desc(schema.codeSessionPullRequestsTable.number),
          )
          .all()
          .map(toPullRequestBinding);
      },
      async getByIdentity(codeSessionId, identity) {
        const norm = normalizePrIdentity(identity);
        const row = db
          .select()
          .from(schema.codeSessionPullRequestsTable)
          .where(
            and(
              eq(schema.codeSessionPullRequestsTable.codeSessionId, codeSessionId),
              eq(schema.codeSessionPullRequestsTable.host, norm.host),
              eq(schema.codeSessionPullRequestsTable.owner, norm.owner),
              eq(schema.codeSessionPullRequestsTable.repo, norm.repo),
              eq(schema.codeSessionPullRequestsTable.number, norm.number),
            ),
          )
          .get();
        return row ? toPullRequestBinding(row) : null;
      },
      async insertIfAbsent(record) {
        const norm = normalizePrIdentity(record);
        const values = {
          id: record.id,
          workspaceId: record.workspaceId,
          codeSessionId: record.codeSessionId,
          host: norm.host,
          owner: norm.owner,
          repo: norm.repo,
          number: norm.number,
          url: record.url,
          title: record.title,
          state: record.state,
          isDraft: record.isDraft,
          reviewDecision: record.reviewDecision ?? null,
          checksStatus: record.checksStatus ?? null,
          mergeable: record.mergeable ?? null,
          mergeStateStatus: record.mergeStateStatus ?? null,
          headRefName: record.headRefName ?? null,
          baseRefName: record.baseRefName ?? null,
          githubUpdatedAt: record.githubUpdatedAt ?? null,
          origin: record.origin,
          fetchedAt: record.fetchedAt,
          createdAt: record.createdAt,
        };
        const res = db
          .insert(schema.codeSessionPullRequestsTable)
          .values(values)
          .onConflictDoNothing({
            target: [
              schema.codeSessionPullRequestsTable.codeSessionId,
              schema.codeSessionPullRequestsTable.host,
              schema.codeSessionPullRequestsTable.owner,
              schema.codeSessionPullRequestsTable.repo,
              schema.codeSessionPullRequestsTable.number,
            ],
          })
          .run();
        if (res.changes > 0) {
          return {
            inserted: true,
            record: {
              ...record,
              host: norm.host,
              owner: norm.owner,
              repo: norm.repo,
            },
          };
        }
        const existing = db
          .select()
          .from(schema.codeSessionPullRequestsTable)
          .where(
            and(
              eq(schema.codeSessionPullRequestsTable.codeSessionId, record.codeSessionId),
              eq(schema.codeSessionPullRequestsTable.host, norm.host),
              eq(schema.codeSessionPullRequestsTable.owner, norm.owner),
              eq(schema.codeSessionPullRequestsTable.repo, norm.repo),
              eq(schema.codeSessionPullRequestsTable.number, norm.number),
            ),
          )
          .get();
        return {
          inserted: false,
          record: existing ? toPullRequestBinding(existing) : { ...record, ...norm },
        };
      },
      async updateSnapshot(codeSessionId, identity, snapshot) {
        const norm = normalizePrIdentity(identity);
        const res = db
          .update(schema.codeSessionPullRequestsTable)
          .set({
            url: snapshot.url,
            title: snapshot.title,
            state: snapshot.state,
            isDraft: snapshot.isDraft,
            reviewDecision: snapshot.reviewDecision ?? null,
            checksStatus: snapshot.checksStatus ?? null,
            mergeable: snapshot.mergeable ?? null,
            mergeStateStatus: snapshot.mergeStateStatus ?? null,
            headRefName: snapshot.headRefName ?? null,
            baseRefName: snapshot.baseRefName ?? null,
            githubUpdatedAt: snapshot.githubUpdatedAt ?? null,
            fetchedAt: snapshot.fetchedAt,
          })
          .where(
            and(
              eq(schema.codeSessionPullRequestsTable.codeSessionId, codeSessionId),
              eq(schema.codeSessionPullRequestsTable.host, norm.host),
              eq(schema.codeSessionPullRequestsTable.owner, norm.owner),
              eq(schema.codeSessionPullRequestsTable.repo, norm.repo),
              eq(schema.codeSessionPullRequestsTable.number, norm.number),
            ),
          )
          .run();
        if (res.changes === 0) return null;
        const row = db
          .select()
          .from(schema.codeSessionPullRequestsTable)
          .where(
            and(
              eq(schema.codeSessionPullRequestsTable.codeSessionId, codeSessionId),
              eq(schema.codeSessionPullRequestsTable.host, norm.host),
              eq(schema.codeSessionPullRequestsTable.owner, norm.owner),
              eq(schema.codeSessionPullRequestsTable.repo, norm.repo),
              eq(schema.codeSessionPullRequestsTable.number, norm.number),
            ),
          )
          .get();
        return row ? toPullRequestBinding(row) : null;
      },
      async deleteByIdentity(codeSessionId, identity) {
        const norm = normalizePrIdentity(identity);
        const res = db
          .delete(schema.codeSessionPullRequestsTable)
          .where(
            and(
              eq(schema.codeSessionPullRequestsTable.codeSessionId, codeSessionId),
              eq(schema.codeSessionPullRequestsTable.host, norm.host),
              eq(schema.codeSessionPullRequestsTable.owner, norm.owner),
              eq(schema.codeSessionPullRequestsTable.repo, norm.repo),
              eq(schema.codeSessionPullRequestsTable.number, norm.number),
            ),
          )
          .run();
        return res.changes > 0;
      },
      async listUnbindsByCodeSession(codeSessionId) {
        return db
          .select()
          .from(schema.codeSessionPullRequestUnbindsTable)
          .where(eq(schema.codeSessionPullRequestUnbindsTable.codeSessionId, codeSessionId))
          .all()
          .map(toPullRequestUnbind);
      },
      async isUnbound(codeSessionId, identity) {
        const norm = normalizePrIdentity(identity);
        const row = db
          .select({ number: schema.codeSessionPullRequestUnbindsTable.number })
          .from(schema.codeSessionPullRequestUnbindsTable)
          .where(
            and(
              eq(schema.codeSessionPullRequestUnbindsTable.codeSessionId, codeSessionId),
              eq(schema.codeSessionPullRequestUnbindsTable.host, norm.host),
              eq(schema.codeSessionPullRequestUnbindsTable.owner, norm.owner),
              eq(schema.codeSessionPullRequestUnbindsTable.repo, norm.repo),
              eq(schema.codeSessionPullRequestUnbindsTable.number, norm.number),
            ),
          )
          .get();
        return row !== undefined;
      },
      async upsertUnbind(record) {
        const norm = normalizePrIdentity(record);
        db.insert(schema.codeSessionPullRequestUnbindsTable)
          .values({
            workspaceId: record.workspaceId,
            codeSessionId: record.codeSessionId,
            host: norm.host,
            owner: norm.owner,
            repo: norm.repo,
            number: norm.number,
            unboundAt: record.unboundAt,
          })
          .onConflictDoUpdate({
            target: [
              schema.codeSessionPullRequestUnbindsTable.codeSessionId,
              schema.codeSessionPullRequestUnbindsTable.host,
              schema.codeSessionPullRequestUnbindsTable.owner,
              schema.codeSessionPullRequestUnbindsTable.repo,
              schema.codeSessionPullRequestUnbindsTable.number,
            ],
            set: { unboundAt: record.unboundAt },
          })
          .run();
      },
      async deleteUnbind(codeSessionId, identity) {
        const norm = normalizePrIdentity(identity);
        const res = db
          .delete(schema.codeSessionPullRequestUnbindsTable)
          .where(
            and(
              eq(schema.codeSessionPullRequestUnbindsTable.codeSessionId, codeSessionId),
              eq(schema.codeSessionPullRequestUnbindsTable.host, norm.host),
              eq(schema.codeSessionPullRequestUnbindsTable.owner, norm.owner),
              eq(schema.codeSessionPullRequestUnbindsTable.repo, norm.repo),
              eq(schema.codeSessionPullRequestUnbindsTable.number, norm.number),
            ),
          )
          .run();
        return res.changes > 0;
      },
      async getPin(codeSessionId) {
        const row = db
          .select({
            host: schema.codeSessionsTable.pinnedPrHost,
            owner: schema.codeSessionsTable.pinnedPrOwner,
            repo: schema.codeSessionsTable.pinnedPrRepo,
            number: schema.codeSessionsTable.pinnedPrNumber,
          })
          .from(schema.codeSessionsTable)
          .where(eq(schema.codeSessionsTable.id, codeSessionId))
          .get();
        if (!row || !row.host || !row.owner || !row.repo || !row.number) {
          return null;
        }
        return {
          host: row.host,
          owner: row.owner,
          repo: row.repo,
          number: row.number,
        };
      },
      async listPinsByWorkspace(workspaceId) {
        const rows = db
          .select({
            id: schema.codeSessionsTable.id,
            host: schema.codeSessionsTable.pinnedPrHost,
            owner: schema.codeSessionsTable.pinnedPrOwner,
            repo: schema.codeSessionsTable.pinnedPrRepo,
            number: schema.codeSessionsTable.pinnedPrNumber,
          })
          .from(schema.codeSessionsTable)
          .where(
            and(
              eq(schema.codeSessionsTable.workspaceId, workspaceId),
              isNotNull(schema.codeSessionsTable.pinnedPrHost),
              isNotNull(schema.codeSessionsTable.pinnedPrOwner),
              isNotNull(schema.codeSessionsTable.pinnedPrRepo),
              isNotNull(schema.codeSessionsTable.pinnedPrNumber),
            ),
          )
          .all();
        const result: Record<string, PullRequestIdentity> = {};
        for (const row of rows) {
          if (row.host && row.owner && row.repo && row.number) {
            result[row.id] = {
              host: row.host,
              owner: row.owner,
              repo: row.repo,
              number: row.number,
            };
          }
        }
        return result;
      },
      async setPin(codeSessionId, identity) {
        if (!identity) {
          db.update(schema.codeSessionsTable)
            .set({
              pinnedPrHost: null,
              pinnedPrOwner: null,
              pinnedPrRepo: null,
              pinnedPrNumber: null,
            })
            .where(eq(schema.codeSessionsTable.id, codeSessionId))
            .run();
          return;
        }
        const norm = normalizePrIdentity(identity);
        db.update(schema.codeSessionsTable)
          .set({
            pinnedPrHost: norm.host,
            pinnedPrOwner: norm.owner,
            pinnedPrRepo: norm.repo,
            pinnedPrNumber: norm.number,
          })
          .where(eq(schema.codeSessionsTable.id, codeSessionId))
          .run();
      },
    },

    codeMessages: {
      async listByCodeSession(codeSessionId, opts) {
        const limit = opts?.limit ?? 50;
        if (limit <= 0) {
          return { messages: [], hasMore: false };
        }

        const conds = [
          or(
            eq(schema.codeMessagesTable.codeSessionId, codeSessionId),
            eq(schema.codeMessagesTable.counterpartCodeSessionId, codeSessionId),
          )!,
        ];

        if (opts?.beforeId) {
          const anchor = sqlite
            .prepare(
              `SELECT created_at AS createdAt, rowid FROM code_messages
               WHERE id = ? AND (code_session_id = ? OR counterpart_code_session_id = ?)`,
            )
            .get(opts.beforeId, codeSessionId, codeSessionId) as
            { createdAt: string; rowid: number } | undefined;
          if (!anchor) {
            return { messages: [], hasMore: false };
          }
          conds.push(
            sql`(${schema.codeMessagesTable.createdAt} < ${anchor.createdAt} OR (${schema.codeMessagesTable.createdAt} = ${anchor.createdAt} AND rowid < ${anchor.rowid}))`,
          );
        } else if (opts?.beforeCreatedAt) {
          conds.push(lt(schema.codeMessagesTable.createdAt, opts.beforeCreatedAt));
        }

        const rows = db
          .select()
          .from(schema.codeMessagesTable)
          .where(and(...conds))
          .orderBy(desc(schema.codeMessagesTable.createdAt), sql`rowid DESC`)
          .limit(limit + 1)
          .all();

        const hasMore = rows.length > limit;
        const page = rows.slice(0, limit).reverse();
        return {
          messages: hydrateCodeMessages(db, page),
          hasMore,
        };
      },
      async getById(id) {
        const row = db
          .select()
          .from(schema.codeMessagesTable)
          .where(eq(schema.codeMessagesTable.id, id))
          .get();
        return row ? (hydrateCodeMessages(db, [row])[0] ?? null) : null;
      },
      async getByTurnId(codeSessionId, turnId) {
        const row = db
          .select()
          .from(schema.codeMessagesTable)
          .where(
            and(
              eq(schema.codeMessagesTable.codeSessionId, codeSessionId),
              eq(schema.codeMessagesTable.turnId, turnId),
            ),
          )
          .orderBy(desc(schema.codeMessagesTable.createdAt), sql`rowid DESC`)
          .limit(1)
          .get();
        return row ? (hydrateCodeMessages(db, [row])[0] ?? null) : null;
      },
      async upsert(message) {
        const existing = db
          .select({ usageJson: schema.codeMessagesTable.usageJson })
          .from(schema.codeMessagesTable)
          .where(eq(schema.codeMessagesTable.id, message.id))
          .get();
        const values = {
          id: message.id,
          workspaceId: message.workspaceId,
          codeSessionId: message.codeSessionId,
          counterpartCodeSessionId: message.counterpartCodeSessionId ?? null,
          authorKind: message.authorKind,
          authorId: message.authorId ?? null,
          turnId: message.turnId ?? null,
          status: message.status,
          contentMd: message.contentMd,
          blocksJson: JSON.stringify(message.blocks),
          usageJson: resolveUsageJson(message.usage, existing?.usageJson),
          createdAt: message.createdAt,
        };
        db.insert(schema.codeMessagesTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.codeMessagesTable.id,
            set: {
              counterpartCodeSessionId: values.counterpartCodeSessionId,
              turnId: values.turnId,
              status: values.status,
              contentMd: values.contentMd,
              blocksJson: values.blocksJson,
              usageJson: values.usageJson,
            },
          })
          .run();
        const saved = db
          .select()
          .from(schema.codeMessagesTable)
          .where(eq(schema.codeMessagesTable.id, message.id))
          .get();
        if (saved) {
          const hydrated = hydrateCodeMessages(db, [saved])[0];
          if (hydrated) return hydrated;
        }
        return { ...message, attachments: message.attachments ?? [] };
      },
      async markInFlightInterrupted(workspaceId) {
        return sqlite.transaction(() => {
          const rows = db
            .select({
              id: schema.codeMessagesTable.id,
              blocksJson: schema.codeMessagesTable.blocksJson,
            })
            .from(schema.codeMessagesTable)
            .where(
              and(
                eq(schema.codeMessagesTable.workspaceId, workspaceId),
                eq(schema.codeMessagesTable.status, 'streaming'),
              ),
            )
            .all();
          if (rows.length === 0) return 0;
          for (const row of rows) {
            db.update(schema.codeMessagesTable)
              .set({
                status: 'interrupted',
                blocksJson: finalizeInFlightBlocksJson(row.blocksJson),
              })
              .where(eq(schema.codeMessagesTable.id, row.id))
              .run();
          }
          return rows.length;
        })();
      },
      async updateStatus(id, status) {
        db.update(schema.codeMessagesTable)
          .set({ status })
          .where(eq(schema.codeMessagesTable.id, id))
          .run();
      },
      async getLatestProviderStatus(codeSessionId) {
        const row = db
          .select({ status: schema.codeMessagesTable.status })
          .from(schema.codeMessagesTable)
          .where(
            and(
              eq(schema.codeMessagesTable.codeSessionId, codeSessionId),
              eq(schema.codeMessagesTable.authorKind, 'provider'),
            ),
          )
          .orderBy(desc(schema.codeMessagesTable.createdAt), desc(schema.codeMessagesTable.id))
          .limit(1)
          .get();
        if (
          !row ||
          (row.status !== 'completed' && row.status !== 'interrupted' && row.status !== 'failed')
        ) {
          return null;
        }
        return row.status;
      },
      async getLatestProviderStatusesByWorkspace(workspaceId) {
        const rows = sqlite
          .prepare(
            `SELECT code_session_id AS codeSessionId, status
             FROM (
               SELECT
                 code_session_id,
                 status,
                 ROW_NUMBER() OVER (
                   PARTITION BY code_session_id
                   ORDER BY created_at DESC, id DESC
                 ) AS rn
               FROM code_messages
               WHERE workspace_id = ? AND author_kind = 'provider'
             )
             WHERE rn = 1 AND status IN ('completed', 'interrupted', 'failed')`,
          )
          .all(workspaceId) as Array<{ codeSessionId: string; status: CodeSessionLastTurnStatus }>;
        const result: Record<string, CodeSessionLastTurnStatus> = {};
        for (const row of rows) {
          result[row.codeSessionId] = row.status;
        }
        return result;
      },
    },

    codeSessionPendingWakes: {
      async insert(wake) {
        db.insert(schema.codeSessionPendingWakesTable)
          .values({
            id: wake.id,
            workspaceId: wake.workspaceId,
            targetCodeSessionId: wake.targetCodeSessionId,
            sourceCodeSessionId: wake.sourceCodeSessionId,
            kind: wake.kind,
            codeMessageId: wake.codeMessageId,
            payloadJson: wake.payloadJson,
            createdAt: wake.createdAt,
          })
          .run();
        return wake;
      },
      async listByTarget(targetCodeSessionId) {
        return db
          .select()
          .from(schema.codeSessionPendingWakesTable)
          .where(eq(schema.codeSessionPendingWakesTable.targetCodeSessionId, targetCodeSessionId))
          .orderBy(
            asc(schema.codeSessionPendingWakesTable.createdAt),
            asc(schema.codeSessionPendingWakesTable.id),
          )
          .all()
          .map(toPendingWake);
      },
      async listByWorkspace(workspaceId) {
        return db
          .select()
          .from(schema.codeSessionPendingWakesTable)
          .where(eq(schema.codeSessionPendingWakesTable.workspaceId, workspaceId))
          .orderBy(
            asc(schema.codeSessionPendingWakesTable.createdAt),
            asc(schema.codeSessionPendingWakesTable.id),
          )
          .all()
          .map(toPendingWake);
      },
      async deleteByIds(ids) {
        if (ids.length === 0) return 0;
        const res = db
          .delete(schema.codeSessionPendingWakesTable)
          .where(inArray(schema.codeSessionPendingWakesTable.id, ids))
          .run();
        return res.changes;
      },
      async deleteByTarget(targetCodeSessionId) {
        const res = db
          .delete(schema.codeSessionPendingWakesTable)
          .where(eq(schema.codeSessionPendingWakesTable.targetCodeSessionId, targetCodeSessionId))
          .run();
        return res.changes;
      },
    },

    botPendingWakes: {
      async insert(wake) {
        db.insert(schema.botPendingWakesTable)
          .values({
            id: wake.id,
            workspaceId: wake.workspaceId,
            botId: wake.botId,
            conversationId: wake.conversationId,
            sourceCodeSessionId: wake.sourceCodeSessionId,
            kind: wake.kind,
            payloadJson: wake.payloadJson,
            createdAt: wake.createdAt,
          })
          .run();
        return wake;
      },
      async listByTarget(botId, conversationId) {
        return db
          .select()
          .from(schema.botPendingWakesTable)
          .where(
            and(
              eq(schema.botPendingWakesTable.botId, botId),
              eq(schema.botPendingWakesTable.conversationId, conversationId),
            ),
          )
          .orderBy(asc(schema.botPendingWakesTable.createdAt), asc(schema.botPendingWakesTable.id))
          .all()
          .map(toBotPendingWake);
      },
      async listByWorkspace(workspaceId) {
        return db
          .select()
          .from(schema.botPendingWakesTable)
          .where(eq(schema.botPendingWakesTable.workspaceId, workspaceId))
          .orderBy(asc(schema.botPendingWakesTable.createdAt), asc(schema.botPendingWakesTable.id))
          .all()
          .map(toBotPendingWake);
      },
      async deleteByIds(ids) {
        if (ids.length === 0) return 0;
        const res = db
          .delete(schema.botPendingWakesTable)
          .where(inArray(schema.botPendingWakesTable.id, ids))
          .run();
        return res.changes;
      },
      async deleteByTarget(botId, conversationId) {
        const res = db
          .delete(schema.botPendingWakesTable)
          .where(
            and(
              eq(schema.botPendingWakesTable.botId, botId),
              eq(schema.botPendingWakesTable.conversationId, conversationId),
            ),
          )
          .run();
        return res.changes;
      },
    },

    botAutonomousState: {
      async get(botId, conversationId) {
        const row = db
          .select()
          .from(schema.botAutonomousStateTable)
          .where(
            and(
              eq(schema.botAutonomousStateTable.botId, botId),
              eq(schema.botAutonomousStateTable.conversationId, conversationId),
            ),
          )
          .get();
        return row ? toBotAutonomousState(row) : null;
      },
      async listPausedByConversation(workspaceId, conversationId) {
        return db
          .select()
          .from(schema.botAutonomousStateTable)
          .where(
            and(
              eq(schema.botAutonomousStateTable.workspaceId, workspaceId),
              eq(schema.botAutonomousStateTable.conversationId, conversationId),
              eq(schema.botAutonomousStateTable.cyclePaused, true),
            ),
          )
          .all()
          .map(toBotAutonomousState);
      },
      async listPausedByWorkspace(workspaceId) {
        return db
          .select()
          .from(schema.botAutonomousStateTable)
          .where(
            and(
              eq(schema.botAutonomousStateTable.workspaceId, workspaceId),
              eq(schema.botAutonomousStateTable.cyclePaused, true),
            ),
          )
          .all()
          .map(toBotAutonomousState);
      },
      async incrementCycleCount(workspaceId, botId, conversationId) {
        const now = new Date().toISOString();
        return sqlite.transaction(() => {
          db.insert(schema.botAutonomousStateTable)
            .values({
              workspaceId,
              botId,
              conversationId,
              cycleCount: 1,
              cyclePaused: false,
              unattendedDispatchCount: 0,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [
                schema.botAutonomousStateTable.botId,
                schema.botAutonomousStateTable.conversationId,
              ],
              set: {
                cycleCount: sql`${schema.botAutonomousStateTable.cycleCount} + 1`,
                updatedAt: now,
              },
            })
            .run();
          const row = db
            .select()
            .from(schema.botAutonomousStateTable)
            .where(
              and(
                eq(schema.botAutonomousStateTable.botId, botId),
                eq(schema.botAutonomousStateTable.conversationId, conversationId),
              ),
            )
            .get();
          return toBotAutonomousState(row!);
        })();
      },
      async setCyclePaused(workspaceId, botId, conversationId, paused) {
        const now = new Date().toISOString();
        return sqlite.transaction(() => {
          db.insert(schema.botAutonomousStateTable)
            .values({
              workspaceId,
              botId,
              conversationId,
              cycleCount: 0,
              cyclePaused: paused,
              unattendedDispatchCount: 0,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [
                schema.botAutonomousStateTable.botId,
                schema.botAutonomousStateTable.conversationId,
              ],
              set: {
                cyclePaused: paused,
                updatedAt: now,
              },
            })
            .run();
          const row = db
            .select()
            .from(schema.botAutonomousStateTable)
            .where(
              and(
                eq(schema.botAutonomousStateTable.botId, botId),
                eq(schema.botAutonomousStateTable.conversationId, conversationId),
              ),
            )
            .get();
          return toBotAutonomousState(row!);
        })();
      },
      async incrementUnattendedDispatchCount(workspaceId, botId, conversationId, by) {
        const delta = Math.max(0, Math.floor(by));
        const now = new Date().toISOString();
        return sqlite.transaction(() => {
          db.insert(schema.botAutonomousStateTable)
            .values({
              workspaceId,
              botId,
              conversationId,
              cycleCount: 0,
              cyclePaused: false,
              unattendedDispatchCount: delta,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [
                schema.botAutonomousStateTable.botId,
                schema.botAutonomousStateTable.conversationId,
              ],
              set: {
                unattendedDispatchCount: sql`${schema.botAutonomousStateTable.unattendedDispatchCount} + ${delta}`,
                updatedAt: now,
              },
            })
            .run();
          const row = db
            .select()
            .from(schema.botAutonomousStateTable)
            .where(
              and(
                eq(schema.botAutonomousStateTable.botId, botId),
                eq(schema.botAutonomousStateTable.conversationId, conversationId),
              ),
            )
            .get();
          return toBotAutonomousState(row!);
        })();
      },
      async reset(botId, conversationId) {
        const now = new Date().toISOString();
        db.update(schema.botAutonomousStateTable)
          .set({
            cycleCount: 0,
            cyclePaused: false,
            unattendedDispatchCount: 0,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.botAutonomousStateTable.botId, botId),
              eq(schema.botAutonomousStateTable.conversationId, conversationId),
            ),
          )
          .run();
      },
      async resetForConversation(workspaceId, conversationId) {
        const now = new Date().toISOString();
        const res = db
          .update(schema.botAutonomousStateTable)
          .set({
            cycleCount: 0,
            cyclePaused: false,
            unattendedDispatchCount: 0,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.botAutonomousStateTable.workspaceId, workspaceId),
              eq(schema.botAutonomousStateTable.conversationId, conversationId),
            ),
          )
          .run();
        return res.changes;
      },
    },

    providerUsage: {
      async listTurnUsage(workspaceId, opts) {
        const limit = opts?.limit ?? 500;
        if (limit <= 0) return [];

        const profileFilter = opts?.providerProfileId ? 'AND provider_profile_id = ?' : '';
        const codeProfileFilter = opts?.providerProfileId ? 'AND cs.provider_profile_id = ?' : '';
        const params: Array<string | number> = [workspaceId];
        if (opts?.providerProfileId) params.push(opts.providerProfileId);
        params.push(workspaceId);
        if (opts?.providerProfileId) params.push(opts.providerProfileId);
        params.push(limit);

        const rows = sqlite
          .prepare(
            `SELECT message_id AS messageId,
                    provider_profile_id AS providerProfileId,
                    recorded_at AS recordedAt,
                    usage_json AS usageJson,
                    source
             FROM (
               SELECT id AS message_id,
                      provider_profile_id,
                      created_at AS recorded_at,
                      usage_json,
                      'conversation' AS source
               FROM messages
               WHERE workspace_id = ?
                 AND usage_json IS NOT NULL
                 AND provider_profile_id IS NOT NULL
                 ${profileFilter}
               UNION ALL
               SELECT cm.id AS message_id,
                      cs.provider_profile_id,
                      cm.created_at AS recorded_at,
                      cm.usage_json,
                      'code_session' AS source
               FROM code_messages cm
               INNER JOIN code_sessions cs ON cm.code_session_id = cs.id
               WHERE cm.workspace_id = ?
                 AND cm.usage_json IS NOT NULL
                 ${codeProfileFilter}
             )
             ORDER BY recorded_at DESC, message_id DESC
             LIMIT ?`,
          )
          .all(...params) as Array<{
          messageId: string;
          providerProfileId: string | null;
          recordedAt: string;
          usageJson: string | null;
          source: 'conversation' | 'code_session';
        }>;

        const points: ProviderUsagePoint[] = [];
        for (const row of rows) {
          const usage = parseTurnUsageJson(row.usageJson);
          if (!usage || !row.providerProfileId) continue;
          points.push({
            messageId: row.messageId,
            providerProfileId: row.providerProfileId,
            source: row.source,
            recordedAt: row.recordedAt,
            usage,
          });
        }
        points.reverse();
        return points;
      },

      async upsertContext(snapshot) {
        const values = {
          providerProfileId: snapshot.providerProfileId,
          workspaceId: snapshot.workspaceId,
          used: snapshot.used,
          size: snapshot.size,
          costAmount: snapshot.cost ? String(snapshot.cost.amount) : null,
          costCurrency: snapshot.cost?.currency ?? null,
          updatedAt: snapshot.updatedAt,
        };
        db.insert(schema.providerContextUsageTable)
          .values(values)
          .onConflictDoUpdate({
            target: schema.providerContextUsageTable.providerProfileId,
            set: {
              workspaceId: values.workspaceId,
              used: values.used,
              size: values.size,
              costAmount: values.costAmount,
              costCurrency: values.costCurrency,
              updatedAt: values.updatedAt,
            },
          })
          .run();
        return snapshot;
      },

      async listContext(workspaceId) {
        const rows = db
          .select()
          .from(schema.providerContextUsageTable)
          .where(eq(schema.providerContextUsageTable.workspaceId, workspaceId))
          .all();
        return rows.map((row): ProviderContextSnapshot => {
          const amount = row.costAmount !== null ? Number(row.costAmount) : NaN;
          const cost =
            Number.isFinite(amount) && row.costCurrency
              ? { amount, currency: row.costCurrency }
              : null;
          return {
            providerProfileId: row.providerProfileId,
            workspaceId: row.workspaceId,
            used: row.used,
            size: row.size,
            cost,
            updatedAt: row.updatedAt,
          };
        });
      },
    },
  };
}

interface TxContextState {
  depth: number;
  root: { active: boolean };
}

function wrapRepositories(
  rawRepos: StorageRepositories,
  serialize: <T>(fn: () => Promise<T>) => Promise<T>,
): StorageRepositories {
  const wrapped: Record<string, unknown> = {};
  for (const [repoName, rawRepo] of Object.entries(rawRepos)) {
    const wrappedRepo: Record<string, unknown> = {};
    for (const [methodName, method] of Object.entries(rawRepo as Record<string, unknown>)) {
      if (typeof method === 'function') {
        wrappedRepo[methodName] = (...args: unknown[]) =>
          serialize(() => (method as (...a: unknown[]) => Promise<unknown>).apply(rawRepo, args));
      } else {
        wrappedRepo[methodName] = method;
      }
    }
    wrapped[repoName] = wrappedRepo;
  }
  return wrapped as unknown as StorageRepositories;
}

export class SqliteStorageProvider implements StorageProvider {
  public readonly kind = 'sqlite';
  private readonly sqlite: Database.Database;
  private readonly db: BetterSQLite3Database<typeof schema>;
  public readonly repos: StorageRepositories;
  private readonly txContext = new AsyncLocalStorage<TxContextState>();
  private txQueue: Promise<void> = Promise.resolve();
  private savepointSeq = 0;

  constructor(options: SqliteStorageOptions) {
    if (options.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(options.dbPath), { recursive: true });
    }
    this.sqlite = new Database(options.dbPath);
    configureSqlitePragmas(this.sqlite);
    this.db = drizzle(this.sqlite, { schema });
    const rawRepos = buildRepositories(this.sqlite, this.db);
    this.repos = wrapRepositories(rawRepos, (fn) => this.serializeTopLevelOp(fn));
  }

  private async serializeTopLevelOp<T>(fn: () => Promise<T>): Promise<T> {
    const active = this.txContext.getStore();
    if (active?.root.active) {
      return fn();
    }

    const previous = this.txQueue;
    let release!: () => void;
    this.txQueue = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async migrate(): Promise<void> {
    runSqliteMigrations(this.sqlite);
  }

  async close(): Promise<void> {
    this.sqlite.close();
  }

  async transaction<T>(fn: (repos: StorageRepositories) => Promise<T>): Promise<T> {
    const active = this.txContext.getStore();
    if (active?.root.active) {
      const spName = `sp_${++this.savepointSeq}`;
      this.sqlite.exec(`SAVEPOINT ${spName}`);
      try {
        const result = await this.txContext.run(
          { depth: active.depth + 1, root: active.root },
          () => fn(this.repos),
        );
        this.sqlite.exec(`RELEASE SAVEPOINT ${spName}`);
        return result;
      } catch (error) {
        this.sqlite.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        this.sqlite.exec(`RELEASE SAVEPOINT ${spName}`);
        throw error;
      }
    }

    const previous = this.txQueue;
    let release!: () => void;
    this.txQueue = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      const root = { active: true };
      this.sqlite.exec('BEGIN IMMEDIATE');
      try {
        const result = await this.txContext.run({ depth: 1, root }, () => fn(this.repos));
        this.sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        if (this.sqlite.inTransaction) {
          this.sqlite.exec('ROLLBACK');
        }
        throw error;
      } finally {
        root.active = false;
      }
    } finally {
      release();
    }
  }
}

export function createSqliteStorageProvider(options: SqliteStorageOptions): StorageProvider {
  return new SqliteStorageProvider(options);
}
