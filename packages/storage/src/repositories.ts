import type {
  ActorRef,
  Approval,
  ApprovalStatus,
  AuditLog,
  Bot,
  Conversation,
  ConversationKind,
  ConversationMember,
  McpServerRecord,
  Message,
  MessageStatus,
  PluginRecord,
  ProviderProfile,
  Routine,
  RoutineRun,
  ServiceRecord,
  SessionContextType,
  SessionPointer,
  Workspace,
} from '@singularity/contracts';

export interface WorkspaceRepository {
  getById(id: string): Promise<Workspace | null>;
  getDefault(): Promise<Workspace | null>;
  upsert(workspace: Workspace): Promise<Workspace>;
}

export interface ProviderProfileRepository {
  list(workspaceId: string): Promise<ProviderProfile[]>;
  getById(id: string): Promise<ProviderProfile | null>;
  upsert(profile: ProviderProfile): Promise<ProviderProfile>;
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
  upsert(message: Message): Promise<Message>;
  markInFlightInterrupted(workspaceId: string): Promise<number>;
  updateStatus(id: string, status: MessageStatus): Promise<void>;
  search(workspaceId: string, query: string, limit?: number): Promise<MessageSearchHit[]>;
}

export interface SessionRepository {
  getByKey(
    workspaceId: string,
    botId: string,
    contextType: SessionContextType,
    contextId: string,
  ): Promise<SessionPointer | null>;
  listByBot(botId: string): Promise<SessionPointer[]>;
  upsert(session: SessionPointer): Promise<SessionPointer>;
  markAllParked(workspaceId: string): Promise<number>;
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
    opts?: { status?: ApprovalStatus; conversationId?: string; botId?: string },
  ): Promise<Approval[]>;
  getById(id: string): Promise<Approval | null>;
  upsert(approval: Approval): Promise<Approval>;
}

export interface AuditLogRepository {
  append(entry: AuditLog): Promise<void>;
  listRecent(workspaceId: string, limit?: number): Promise<AuditLog[]>;
}

export interface StorageRepositories {
  workspaces: WorkspaceRepository;
  providerProfiles: ProviderProfileRepository;
  bots: BotRepository;
  conversations: ConversationRepository;
  messages: MessageRepository;
  sessions: SessionRepository;
  plugins: PluginRepository;
  routines: RoutineRepository;
  services: ServiceRepository;
  approvals: ApprovalRepository;
  auditLogs: AuditLogRepository;
}

export interface StorageProvider {
  readonly kind: string;
  migrate(): Promise<void>;
  close(): Promise<void>;
  transaction<T>(fn: (repos: StorageRepositories) => Promise<T>): Promise<T>;
  readonly repos: StorageRepositories;
}
