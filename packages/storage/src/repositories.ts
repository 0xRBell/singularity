import type {
  ProviderContextSnapshot,
  ProviderUsagePoint,
  ActorKind,
  ActorRef,
  AgentRun,
  AgentRunStatus,
  Approval,
  ApprovalStatus,
  Attachment,
  AuditLog,
  Bot,
  Checklist,
  CodeMessage,
  CodeSession,
  CodeSessionLastTurnStatus,
  CodeSessionMount,
  CodeSessionStatus,
  CodeSessionTurnInitiator,
  Conversation,
  ConversationKind,
  ConversationMember,
  McpServerRecord,
  MemoryGardenRun,
  Message,
  MessageStatus,
  PluginRecord,
  PolicyRule,
  Project,
  ProviderProfile,
  PullRequestBindingOrigin,
  PullRequestIdentity,
  Routine,
  RoutineRun,
  ServiceRecord,
  SessionContextType,
  SessionPointer,
  UserLayerItemRecord,
  Workspace,
  Worktree,
} from '@singularity/contracts';

export interface WorkspaceRepository {
  getById(id: string): Promise<Workspace | null>;
  getDefault(): Promise<Workspace | null>;
  upsert(workspace: Workspace): Promise<Workspace>;
}

export type ProviderProfileWrite = Omit<
  ProviderProfile,
  'childDefaultModel' | 'childDefaultReasoningLevel'
> & {
  childDefaultModel?: string | null;
  childDefaultReasoningLevel?: string | null;
};

export interface ProviderProfileRepository {
  list(workspaceId: string): Promise<ProviderProfile[]>;
  getById(id: string): Promise<ProviderProfile | null>;
  upsert(profile: ProviderProfileWrite): Promise<ProviderProfile>;
  delete(id: string): Promise<void>;
}

export interface BotRepository {
  list(workspaceId: string, opts?: { includeArchived?: boolean }): Promise<Bot[]>;
  getById(id: string): Promise<Bot | null>;
  getBySlug(workspaceId: string, slug: string): Promise<Bot | null>;
  upsert(bot: Bot): Promise<Bot>;
  delete(id: string): Promise<void>;
}

export type DeleteChannelResult =
  | { status: 'deleted'; conversationIds: string[] }
  | { status: 'not_found' }
  | { status: 'not_channel' }
  | { status: 'busy' };

export interface ConversationRepository {
  list(
    workspaceId: string,
    opts?: {
      kind?: ConversationKind;
      parentConversationId?: string;
      parentMessageId?: string;
      includeArchived?: boolean;
    },
  ): Promise<Conversation[]>;
  getById(id: string): Promise<Conversation | null>;
  findDirectChat(workspaceId: string, botId: string): Promise<Conversation | null>;
  upsert(conversation: Conversation): Promise<Conversation>;
  setChecklist(conversationId: string, checklist: Checklist | null): Promise<void>;
  finalizeInFlightChecklists(workspaceId: string, nowIso: string): Promise<number>;
  deleteChannel(workspaceId: string, id: string): Promise<DeleteChannelResult>;
  listMembers(conversationId: string): Promise<ConversationMember[]>;
  addMember(member: ConversationMember): Promise<void>;
  removeMember(conversationId: string, actor: ActorRef): Promise<void>;
}

export interface MessageSearchHit {
  messageId: string;
  conversationId: string;
  conversationTitle: string;
  conversationKind: ConversationKind;
  actor: ActorRef;
  snippet: string;
  createdAt: string;
}

export interface MessageRepository {
  listByConversation(
    conversationId: string,
    opts?: { limit?: number; beforeCreatedAt?: string; beforeId?: string },
  ): Promise<Message[]>;
  getById(id: string): Promise<Message | null>;
  getByTurnId(conversationId: string, turnId: string): Promise<Message | null>;
  upsert(
    message: Omit<Message, 'attachments'> & { attachments?: Message['attachments'] },
  ): Promise<Message>;
  deleteById(id: string): Promise<void>;
  markInFlightInterrupted(workspaceId: string): Promise<number>;
  updateStatus(id: string, status: MessageStatus): Promise<void>;
  search(
    workspaceId: string,
    query: string,
    limit?: number,
    opts?: { conversationIds?: string[] },
  ): Promise<MessageSearchHit[]>;
}

export interface StoredAttachment extends Attachment {
  relativePath: string;
  draftKey?: string | null;
}

export type BindAttachmentsResult =
  { ok: true; attachments: Attachment[] } | { ok: false; status: 400 | 409 | 422; error: string };

export interface AttachmentRepository {
  getById(id: string): Promise<StoredAttachment | null>;
  listByMessageIds(messageIds: string[]): Promise<StoredAttachment[]>;
  listByCodeMessageIds(codeMessageIds: string[]): Promise<StoredAttachment[]>;
  listBoundByConversation(conversationId: string): Promise<StoredAttachment[]>;
  listStagedByConversation(conversationId: string): Promise<StoredAttachment[]>;
  listStagedByCodeSession(codeSessionId: string): Promise<StoredAttachment[]>;
  listStagedByDraft(draftKey: string): Promise<StoredAttachment[]>;
  listExpiredStaged(nowIso: string): Promise<StoredAttachment[]>;
  insertStaged(attachment: StoredAttachment): Promise<StoredAttachment>;
  insertStagedForCodeSession(attachment: StoredAttachment): Promise<StoredAttachment>;
  deleteById(id: string): Promise<StoredAttachment | null>;
  bindToMessage(params: {
    workspaceId: string;
    conversationId: string;
    messageId: string;
    attachmentIds: string[];
    nowIso: string;
  }): Promise<BindAttachmentsResult>;
  validateStagedForCodeSession(params: {
    workspaceId: string;
    codeSessionId?: string | null;
    draftKey?: string | null;
    attachmentIds: string[];
    nowIso: string;
  }): Promise<
    | { ok: true; attachments: StoredAttachment[] }
    | { ok: false; status: 400 | 409 | 422; error: string }
  >;
  bindToCodeMessage(params: {
    workspaceId: string;
    codeSessionId: string;
    codeMessageId: string;
    attachmentIds: string[];
    nowIso: string;
    draftKey?: string | null;
    relativePathsById?: Record<string, string>;
  }): Promise<BindAttachmentsResult>;
  listUnseenForBot(botId: string, conversationIds: string[]): Promise<StoredAttachment[]>;
  markDelivered(params: {
    workspaceId: string;
    botId: string;
    conversationId: string;
    attachmentIds: string[];
    deliveredAt: string;
  }): Promise<void>;
}

export interface SessionRepository {
  getByKey(
    workspaceId: string,
    botId: string | null,
    contextType: SessionContextType,
    contextId: string,
  ): Promise<SessionPointer | null>;
  listByBot(botId: string): Promise<SessionPointer[]>;
  listByConversation(workspaceId: string, contextId: string): Promise<SessionPointer[]>;
  upsert(session: SessionPointer): Promise<SessionPointer>;
  markAllParked(workspaceId: string): Promise<number>;
  markCodeSessionsParked(workspaceId: string): Promise<number>;
  clearAcpSessionIds(workspaceId: string, botId?: string): Promise<number>;
  delete(id: string): Promise<void>;
}

export interface PluginRepository {
  listPlugins(workspaceId: string): Promise<PluginRecord[]>;
  getPluginById(id: string): Promise<PluginRecord | null>;
  getPluginByPluginId(workspaceId: string, pluginId: string): Promise<PluginRecord | null>;
  upsertPlugin(plugin: PluginRecord): Promise<PluginRecord>;
  deletePlugin(id: string): Promise<void>;
  listMcpServers(workspaceId: string): Promise<McpServerRecord[]>;
  getMcpServerById(id: string): Promise<McpServerRecord | null>;
  upsertMcpServer(server: McpServerRecord): Promise<McpServerRecord>;
  deleteMcpServer(id: string): Promise<void>;
  deleteMcpServersByPluginId(workspaceId: string, pluginId: string): Promise<void>;
  listUserLayerItems(workspaceId: string): Promise<UserLayerItemRecord[]>;
  getUserLayerItem(workspaceId: string, itemKey: string): Promise<UserLayerItemRecord | null>;
  upsertUserLayerItem(item: UserLayerItemRecord): Promise<UserLayerItemRecord>;
  deleteUserLayerItem(workspaceId: string, itemKey: string): Promise<void>;
}

export interface RoutineRepository {
  list(workspaceId: string): Promise<Routine[]>;
  getById(id: string): Promise<Routine | null>;
  upsert(routine: Routine): Promise<Routine>;
  delete(id: string): Promise<void>;
  listRuns(routineId: string, limit?: number): Promise<RoutineRun[]>;
  getRunById(id: string): Promise<RoutineRun | null>;
  upsertRun(run: RoutineRun): Promise<RoutineRun>;
  markRunningRunsInterrupted(workspaceId: string): Promise<number>;
}

export interface ServiceRepository {
  list(workspaceId: string): Promise<ServiceRecord[]>;
  getById(id: string): Promise<ServiceRecord | null>;
  getBySlug(workspaceId: string, slug: string): Promise<ServiceRecord | null>;
  upsert(service: ServiceRecord): Promise<ServiceRecord>;
  delete(id: string): Promise<void>;
  resetRuntimeStatusesOnBoot(workspaceId: string): Promise<number>;
}

export interface ApprovalRepository {
  list(
    workspaceId: string,
    opts?: {
      status?: ApprovalStatus;
      conversationId?: string;
      botId?: string;
      codeSessionId?: string;
    },
  ): Promise<Approval[]>;
  getById(id: string): Promise<Approval | null>;
  upsert(approval: Approval): Promise<Approval>;
  expirePendingByCodeSessions(workspaceId: string): Promise<number>;
}

export interface ProjectRepository {
  list(workspaceId: string): Promise<Project[]>;
  getById(id: string): Promise<Project | null>;
  getByRootPath(workspaceId: string, rootPath: string): Promise<Project | null>;
  upsert(project: Project): Promise<Project>;
  delete(id: string): Promise<void>;
}

export interface WorktreeRepository {
  listByProject(projectId: string): Promise<Worktree[]>;
  listByWorkspace(workspaceId: string): Promise<Worktree[]>;
  getById(id: string): Promise<Worktree | null>;
  getByPath(workspaceId: string, wtPath: string): Promise<Worktree | null>;
  upsert(worktree: Worktree): Promise<Worktree>;
  delete(id: string): Promise<void>;
}

export type ClaimWriterLocksResult =
  | { ok: true }
  | {
      ok: false;
      conflict: {
        worktreeId: string;
        lockedByCodeSessionId: string;
        lockedByTitle: string;
      };
    };

export type CodeSessionWrite = Omit<
  CodeSession,
  | 'unattendedSpawnCount'
  | 'childCount'
  | 'createdByActorKind'
  | 'createdByActorId'
  | 'externalCwd'
  | 'readOnly'
  | 'approvalRules'
> & {
  unattendedSpawnCount?: number;
  childCount?: number;
  createdByActorKind?: ActorKind;
  createdByActorId?: string | null;
  externalCwd?: string | null;
  readOnly?: boolean;
  approvalRules?: PolicyRule[];
};

export interface CodeSessionRepository {
  list(
    workspaceId: string,
    opts?: {
      status?: CodeSessionStatus | 'all';
      projectId?: string;
      linkedBotId?: string;
      linkedConversationId?: string;
      createdByActorKind?: ActorKind;
    },
  ): Promise<CodeSession[]>;
  getById(id: string): Promise<CodeSession | null>;
  upsert(session: CodeSessionWrite): Promise<CodeSession>;
  setChecklist(codeSessionId: string, checklist: Checklist | null): Promise<void>;
  setApprovalRules(codeSessionId: string, rules: PolicyRule[]): Promise<void>;
  setLastTurnInitiator(
    codeSessionId: string,
    initiator: CodeSessionTurnInitiator | null,
  ): Promise<void>;
  finalizeInFlightChecklists(workspaceId: string, nowIso: string): Promise<number>;
  delete(id: string): Promise<void>;
  listMounts(codeSessionId: string): Promise<CodeSessionMount[]>;
  listMountsByWorktree(worktreeId: string): Promise<CodeSessionMount[]>;
  listMountsByWorkspace(workspaceId: string): Promise<CodeSessionMount[]>;
  upsertMount(mount: CodeSessionMount): Promise<CodeSessionMount>;
  removeMount(codeSessionId: string, worktreeId: string): Promise<void>;
  removeAllMounts(codeSessionId: string): Promise<void>;
  claimWriterLocks(codeSessionId: string, worktreeIds: string[]): Promise<ClaimWriterLocksResult>;
  releaseWriterLocks(codeSessionId: string): Promise<number>;
  releaseAllWriterLocks(workspaceId: string): Promise<number>;
  listChildren(
    parentCodeSessionId: string,
    opts?: { includeArchived?: boolean },
  ): Promise<CodeSession[]>;
  listSubtree(
    rootCodeSessionId: string,
    opts?: { includeArchived?: boolean },
  ): Promise<CodeSession[]>;
  getRoot(codeSessionId: string): Promise<CodeSession | null>;
  countChildren(parentCodeSessionId: string): Promise<number>;
  incrementUnattendedSpawnCount(rootCodeSessionId: string, by: number): Promise<number>;
  resetUnattendedSpawnCount(rootCodeSessionId: string): Promise<void>;
}

export type CodeSessionPendingWakeKind = 'message' | 'child_completed' | 'child_failed';

export interface CodeSessionPendingWake {
  id: string;
  workspaceId: string;
  targetCodeSessionId: string;
  sourceCodeSessionId: string;
  kind: CodeSessionPendingWakeKind;
  codeMessageId: string | null;
  payloadJson: string;
  createdAt: string;
}

export interface CodeSessionPendingWakeRepository {
  insert(wake: CodeSessionPendingWake): Promise<CodeSessionPendingWake>;
  listByTarget(targetCodeSessionId: string): Promise<CodeSessionPendingWake[]>;
  listByWorkspace(workspaceId: string): Promise<CodeSessionPendingWake[]>;
  deleteByIds(ids: string[]): Promise<number>;
  deleteByTarget(targetCodeSessionId: string): Promise<number>;
}

export type BotPendingWakeKind = 'completed' | 'failed' | 'escalation';

export interface BotPendingWake {
  id: string;
  workspaceId: string;
  botId: string;
  conversationId: string;
  sourceCodeSessionId: string;
  kind: BotPendingWakeKind;
  payloadJson: string;
  createdAt: string;
}

export interface BotPendingWakeRepository {
  insert(wake: BotPendingWake): Promise<BotPendingWake>;
  listByTarget(botId: string, conversationId: string): Promise<BotPendingWake[]>;
  listByWorkspace(workspaceId: string): Promise<BotPendingWake[]>;
  deleteByIds(ids: string[]): Promise<number>;
  deleteByTarget(botId: string, conversationId: string): Promise<number>;
}

export interface BotAutonomousState {
  workspaceId: string;
  botId: string;
  conversationId: string;
  cycleCount: number;
  cyclePaused: boolean;
  unattendedDispatchCount: number;
  updatedAt: string;
}

export interface BotAutonomousStateRepository {
  get(botId: string, conversationId: string): Promise<BotAutonomousState | null>;
  listPausedByConversation(
    workspaceId: string,
    conversationId: string,
  ): Promise<BotAutonomousState[]>;
  listPausedByWorkspace(workspaceId: string): Promise<BotAutonomousState[]>;
  incrementCycleCount(
    workspaceId: string,
    botId: string,
    conversationId: string,
  ): Promise<BotAutonomousState>;
  setCyclePaused(
    workspaceId: string,
    botId: string,
    conversationId: string,
    paused: boolean,
  ): Promise<BotAutonomousState>;
  incrementUnattendedDispatchCount(
    workspaceId: string,
    botId: string,
    conversationId: string,
    by: number,
  ): Promise<BotAutonomousState>;
  reset(botId: string, conversationId: string): Promise<void>;
  resetForConversation(workspaceId: string, conversationId: string): Promise<number>;
}

export interface PullRequestBindingRecord {
  id: string;
  workspaceId: string;
  codeSessionId: string;
  host: string;
  owner: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  reviewDecision: string | null;
  checksStatus: 'passing' | 'failing' | 'pending' | 'unknown' | null;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
  mergeStateStatus: string | null;
  headRefName: string | null;
  baseRefName: string | null;
  githubUpdatedAt: string | null;
  origin: PullRequestBindingOrigin;
  fetchedAt: string;
  createdAt: string;
}

export interface PullRequestUnbindRecord {
  workspaceId: string;
  codeSessionId: string;
  host: string;
  owner: string;
  repo: string;
  number: number;
  unboundAt: string;
}

export interface PullRequestBindingSnapshotPatch {
  url: string;
  title: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  reviewDecision: string | null;
  checksStatus: 'passing' | 'failing' | 'pending' | 'unknown' | null;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
  mergeStateStatus: string | null;
  headRefName: string | null;
  baseRefName: string | null;
  githubUpdatedAt: string | null;
  fetchedAt: string;
}

export interface PullRequestBindingRepository {
  listByCodeSession(codeSessionId: string): Promise<PullRequestBindingRecord[]>;
  listByWorkspace(workspaceId: string): Promise<PullRequestBindingRecord[]>;
  getByIdentity(
    codeSessionId: string,
    identity: PullRequestIdentity,
  ): Promise<PullRequestBindingRecord | null>;
  insertIfAbsent(
    record: PullRequestBindingRecord,
  ): Promise<{ inserted: boolean; record: PullRequestBindingRecord }>;
  updateSnapshot(
    codeSessionId: string,
    identity: PullRequestIdentity,
    snapshot: PullRequestBindingSnapshotPatch,
  ): Promise<PullRequestBindingRecord | null>;
  deleteByIdentity(codeSessionId: string, identity: PullRequestIdentity): Promise<boolean>;
  listUnbindsByCodeSession(codeSessionId: string): Promise<PullRequestUnbindRecord[]>;
  isUnbound(codeSessionId: string, identity: PullRequestIdentity): Promise<boolean>;
  upsertUnbind(record: PullRequestUnbindRecord): Promise<void>;
  deleteUnbind(codeSessionId: string, identity: PullRequestIdentity): Promise<boolean>;
  getPin(codeSessionId: string): Promise<PullRequestIdentity | null>;
  listPinsByWorkspace(workspaceId: string): Promise<Record<string, PullRequestIdentity>>;
  setPin(codeSessionId: string, identity: PullRequestIdentity | null): Promise<void>;
}

export interface CodeMessageRepository {
  listByCodeSession(
    codeSessionId: string,
    opts?: { limit?: number; beforeCreatedAt?: string; beforeId?: string },
  ): Promise<{ messages: CodeMessage[]; hasMore: boolean }>;
  getById(id: string): Promise<CodeMessage | null>;
  getByTurnId(codeSessionId: string, turnId: string): Promise<CodeMessage | null>;
  upsert(message: CodeMessage): Promise<CodeMessage>;
  markInFlightInterrupted(workspaceId: string): Promise<number>;
  updateStatus(id: string, status: MessageStatus): Promise<void>;
  getLatestProviderStatus(codeSessionId: string): Promise<CodeSessionLastTurnStatus | null>;
  getLatestProviderStatusesByWorkspace(
    workspaceId: string,
  ): Promise<Record<string, CodeSessionLastTurnStatus>>;
}

export interface ProviderUsageRepository {
  listTurnUsage(
    workspaceId: string,
    opts?: { providerProfileId?: string; limit?: number },
  ): Promise<ProviderUsagePoint[]>;
  upsertContext(snapshot: ProviderContextSnapshot): Promise<ProviderContextSnapshot>;
  listContext(workspaceId: string): Promise<ProviderContextSnapshot[]>;
}

export interface AuditLogRepository {
  append(entry: AuditLog): Promise<void>;
  listRecent(workspaceId: string, limit?: number): Promise<AuditLog[]>;
}

export interface MemoryGardenRunRepository {
  listByBot(workspaceId: string, botId: string, limit?: number): Promise<MemoryGardenRun[]>;
  getById(id: string): Promise<MemoryGardenRun | null>;
  getRunningByBot(workspaceId: string, botId: string): Promise<MemoryGardenRun | null>;
  upsert(run: MemoryGardenRun): Promise<MemoryGardenRun>;
  markRunningFailedOnBoot(workspaceId: string): Promise<number>;
}

export interface AgentRunRepository {
  create(run: AgentRun): Promise<AgentRun>;
  getById(id: string): Promise<AgentRun | null>;
  getByTurnId(codeSessionId: string, turnId: string): Promise<AgentRun | null>;
  getActiveByCodeSession(codeSessionId: string): Promise<AgentRun | null>;
  listByCodeSession(codeSessionId: string, limit?: number): Promise<AgentRun[]>;
  listByWorkspace(
    workspaceId: string,
    opts?: { status?: AgentRunStatus; limit?: number },
  ): Promise<AgentRun[]>;
  update(
    id: string,
    patch: Partial<
      Pick<
        AgentRun,
        | 'status'
        | 'output'
        | 'stopReason'
        | 'error'
        | 'durationMs'
        | 'toolCallCount'
        | 'completedAt'
        | 'updatedAt'
      >
    >,
  ): Promise<AgentRun | null>;
  markActiveInterruptedOnBoot(workspaceId: string, nowIso: string): Promise<number>;
}

export interface StorageRepositories {
  workspaces: WorkspaceRepository;
  providerProfiles: ProviderProfileRepository;
  bots: BotRepository;
  conversations: ConversationRepository;
  messages: MessageRepository;
  attachments: AttachmentRepository;
  sessions: SessionRepository;
  memoryGardenRuns: MemoryGardenRunRepository;
  plugins: PluginRepository;
  routines: RoutineRepository;
  services: ServiceRepository;
  approvals: ApprovalRepository;
  auditLogs: AuditLogRepository;
  projects: ProjectRepository;
  worktrees: WorktreeRepository;
  codeSessions: CodeSessionRepository;
  agentRuns: AgentRunRepository;
  pullRequestBindings: PullRequestBindingRepository;
  codeMessages: CodeMessageRepository;
  providerUsage: ProviderUsageRepository;
  codeSessionPendingWakes: CodeSessionPendingWakeRepository;
  botPendingWakes: BotPendingWakeRepository;
  botAutonomousState: BotAutonomousStateRepository;
}

export interface StorageProvider {
  readonly kind: string;
  migrate(): Promise<void>;
  close(): Promise<void>;
  transaction<T>(fn: (repos: StorageRepositories) => Promise<T>): Promise<T>;
  readonly repos: StorageRepositories;
}
