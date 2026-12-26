import type {
  AddConversationMemberInput,
  ApprovalCreatedPayload,
  ApprovalResolvedPayload,
  ApproveUserLayerItemInput,
  BotCycleDismissedPayload,
  BotCycleLimitReachedPayload,
  BotCyclePausedState,
  BotCycleResumedPayload,
  BotDispatchInput,
  BotDispatchSessionSpec,
  BotRuntimeStatus,
  BotStatusChangedPayload,
  CapabilityReview,
  CapabilityReviewMcpCommand,
  CapabilityReviewSecret,
  Checklist,
  ChecklistItem,
  ChecklistItemStatus,
  ChecklistProgressSummary,
  ContinueBotCycleResponse,
  ContinueTraceInput,
  ContinueTraceResponse,
  ConversationChecklistUpdatedPayload,
  ConversationKind,
  ConversationMember,
  ConversationMembersResponse,
  CreateConversationInput,
  CreateMcpServerInput,
  CreateRoutineInput,
  CreateServiceInput,
  DiscoveredSkill,
  DismissBotCycleResponse,
  EditedSplitPayload,
  FetchPluginCatalogInput,
  FileTreeEntry,
  FileTreeResponse,
  GlobalSearchResponse,
  ImportMcpJsonInput,
  ImportMcpJsonServerEntry,
  InitializeWorkspaceInput,
  InstallPluginInput,
  McpHealthResult,
  McpServerConfig,
  McpServerRecord,
  Message,
  MessageCreatedPayload,
  PluginCatalog,
  PluginCatalogEntry,
  PluginFormat,
  PluginManifest,
  PluginPreviewInput,
  PluginRecord,
  PluginSourceKind,
  ProviderModelCatalog,
  ProviderModelOption,
  ProviderProfile,
  ProviderReasoningOption,
  ProviderUpdatedPayload,
  PutSecretInput,
  QueuedTurnSummary,
  ReadFileResponse,
  ResumeTurnInput,
  Routine,
  RoutineOverlapPolicy,
  RoutinePreCheck,
  RoutinePreCheckOutput,
  RoutineRetryPolicy,
  RoutineRun,
  RoutineRunStatus,
  RoutineDeletedPayload,
  RoutineRunUpdatedPayload,
  RoutineUpsertedPayload,
  RoutineTarget,
  RoutineTrigger,
  RulesDocument,
  RulesScope,
  RulesSource,
  SearchBotHit,
  SearchConversationHit,
  SearchFileHit,
  SearchMessageHit,
  SearchRoutineHit,
  SearchServiceHit,
  SecretMetadata,
  SecretUsage,
  SendMessageResponse,
  ServiceDetailResponse,
  ServiceHealthCheck,
  ServiceLogChunkPayload,
  ServiceLogEntry,
  ServiceLogsResponse,
  ServiceLogStream,
  ServiceManifest,
  ServiceRecord,
  ServiceRestartPolicy,
  ServiceRuntime,
  ServiceRuntimeStatus,
  ServiceStatusChangedPayload,
  SkillSourceLayer,
  SteerTurnResponse,
  TraceContinuedPayload,
  TraceHopLimitReachedPayload,
  TriggeredTurnSummary,
  TriggerRoutineInput,
  TurnBlockPayload,
  TurnCompletedPayload,
  TurnDeltaPayload,
  TurnFailedPayload,
  TurnInterruptedPayload,
  TurnQueuedPayload,
  TurnStartedPayload,
  UnattendedApprovalMode,
  UpdateConversationInput,
  UpdateMcpServerInput,
  UpdatePluginInput,
  UpdateRoutineInput,
  UpdateRulesDocumentInput,
  UpdateServiceInput,
  UpdateUserLayerItemInput,
  UpdateWorkspaceSettingsInput,
  UserLayerExecutableItem,
  UserLayerItemKind,
  UserLayerReviewStatus,
  UserLayerRulesSummary,
  UserLayerSummary,
  UserLayerUpdatedPayload,
  UserLayerWarning,
  UserLayerWarningCode,
  WebhookIngressStatus,
  WebhookProviderPreset,
  WorkspaceSettings,
  WriteFileInput,
  WriteFileResponse,
} from '@singularity/contracts';

export type {
  AddConversationMemberInput,
  ApprovalCreatedPayload,
  ApprovalResolvedPayload,
  ApproveUserLayerItemInput,
  BotCycleDismissedPayload,
  BotCycleLimitReachedPayload,
  BotCyclePausedState,
  BotCycleResumedPayload,
  BotDispatchInput,
  BotDispatchSessionSpec,
  BotRuntimeStatus,
  BotStatusChangedPayload,
  CapabilityReview,
  CapabilityReviewMcpCommand,
  CapabilityReviewSecret,
  Checklist,
  ChecklistItem,
  ChecklistItemStatus,
  ChecklistProgressSummary,
  ContinueBotCycleResponse,
  ContinueTraceInput,
  ContinueTraceResponse,
  ConversationChecklistUpdatedPayload,
  ConversationKind,
  ConversationMember,
  ConversationMembersResponse,
  CreateConversationInput,
  CreateMcpServerInput,
  CreateRoutineInput,
  CreateServiceInput,
  DiscoveredSkill,
  DismissBotCycleResponse,
  EditedSplitPayload,
  FetchPluginCatalogInput,
  FileTreeEntry,
  FileTreeResponse,
  GlobalSearchResponse,
  ImportMcpJsonInput,
  ImportMcpJsonServerEntry,
  InitializeWorkspaceInput,
  InstallPluginInput,
  McpHealthResult,
  McpServerConfig,
  McpServerRecord,
  MessageCreatedPayload,
  PluginCatalog,
  PluginCatalogEntry,
  PluginFormat,
  PluginManifest,
  PluginPreviewInput,
  PluginRecord,
  PluginSourceKind,
  ProviderModelCatalog,
  ProviderModelOption,
  ProviderReasoningOption,
  ProviderUpdatedPayload,
  PutSecretInput,
  QueuedTurnSummary,
  ReadFileResponse,
  ResumeTurnInput,
  Routine,
  RoutineOverlapPolicy,
  RoutinePreCheck,
  RoutinePreCheckOutput,
  RoutineRetryPolicy,
  RoutineRun,
  RoutineRunStatus,
  RoutineDeletedPayload,
  RoutineRunUpdatedPayload,
  RoutineUpsertedPayload,
  RoutineTarget,
  RoutineTrigger,
  RulesDocument,
  RulesScope,
  RulesSource,
  SearchBotHit,
  SearchConversationHit,
  SearchFileHit,
  SearchMessageHit,
  SearchRoutineHit,
  SearchServiceHit,
  SecretMetadata,
  SecretUsage,
  SendMessageResponse,
  ServiceDetailResponse,
  ServiceHealthCheck,
  ServiceLogChunkPayload,
  ServiceLogEntry,
  ServiceLogsResponse,
  ServiceLogStream,
  ServiceManifest,
  ServiceRecord,
  ServiceRestartPolicy,
  ServiceRuntime,
  ServiceRuntimeStatus,
  ServiceStatusChangedPayload,
  SkillSourceLayer,
  SteerTurnResponse,
  TraceContinuedPayload,
  TraceHopLimitReachedPayload,
  TriggeredTurnSummary,
  TriggerRoutineInput,
  TurnBlockPayload,
  TurnCompletedPayload,
  TurnDeltaPayload,
  TurnFailedPayload,
  TurnInterruptedPayload,
  TurnQueuedPayload,
  TurnStartedPayload,
  UnattendedApprovalMode,
  UpdateConversationInput,
  UpdateMcpServerInput,
  UpdatePluginInput,
  UpdateRoutineInput,
  UpdateRulesDocumentInput,
  UpdateServiceInput,
  UpdateUserLayerItemInput,
  UpdateWorkspaceSettingsInput,
  UserLayerExecutableItem,
  UserLayerItemKind,
  UserLayerReviewStatus,
  UserLayerRulesSummary,
  UserLayerSummary,
  UserLayerUpdatedPayload,
  UserLayerWarning,
  UserLayerWarningCode,
  WebhookIngressStatus,
  WebhookProviderPreset,
  WriteFileInput,
  WriteFileResponse,
};

export interface DriverDetectionInfo {
  driverId: string;
  installed: boolean;
  binaryPath?: string;
  version?: string;
  adapterAvailable?: boolean;
}

export interface DetectedDriver {
  id: string;
  displayName: string;
  transport: string;
  detection: DriverDetectionInfo;
}

export interface TestProviderProfileResult {
  ok: boolean;
  profile: ProviderProfile;
  models?: string[];
  modelCatalog?: ProviderModelCatalog;
  latencyMs?: number;
  error?: string;
}

export interface AuthFlowInfo {
  kind: 'acp-authenticate' | 'pty-command';
  command?: string;
  args?: string[];
  methodId?: string;
}

export interface StartProviderAuthResult {
  profileId: string;
  authFlow: AuthFlowInfo;
}

export interface ListMessagesResult {
  messages: Message[];
  nextCursor: string | null;
}

export interface ResumeTurnResult {
  ok: boolean;
  mode?: 'resume' | 'retry';
  assistantMessage?: Message;
  turnId?: string;
}

export interface SessionHandoffPayload {
  conversationId: string;
  botId: string;
  fromProviderProfileId: string | null;
  toProviderProfileId: string;
  toProviderProfileName: string;
}

export type DaemonSettingsResponse = WorkspaceSettings;

export interface InstallPluginResult {
  plugin: PluginRecord;
  review?: CapabilityReview;
}

export interface TestMcpServerResult {
  mcpServer: McpServerRecord;
  health: McpHealthResult;
}

export interface GetRulesResult {
  rules: RulesDocument;
  workspace?: RulesDocument;
  bot?: RulesDocument;
}

export interface UserLayerMutationResult {
  item: UserLayerExecutableItem;
  userLayer: UserLayerSummary;
}

export type {
  AddCodeSessionMountInput,
  AddCodeSessionMountResponse,
  ArchiveCodeSessionInput,
  ArchiveCodeSessionResponse,
  BindPullRequestInput,
  CodeAutonomyPolicy,
  CodeMessage,
  CodeMessageAuthorKind,
  CodeMode,
  CodeSession,
  CodeSessionArchivedPayload,
  CodeSessionChecklistUpdatedPayload,
  CodeSessionCreatedPayload,
  CodeSessionDeletedPayload,
  CodeSessionHandoffPayload,
  CodeSessionLifecycle,
  CodeSessionMessageCreatedPayload,
  CodeSessionMount,
  CodeSessionMountDetail,
  CodeSessionMountRole,
  CodeSessionPrStatusResponse,
  CodeSessionPullRequestsResponse,
  CodeSessionPullRequestsUpdatedPayload,
  CodeSessionReopenedPayload,
  CodeSessionRuntimeState,
  CodeSessionStatus,
  CodeSessionSummary,
  CodeSessionTurnBlockPayload,
  CodeSessionTurnCompletedPayload,
  CodeSessionTurnDeltaPayload,
  CodeSessionTurnFailedPayload,
  CodeSessionTurnInterruptedPayload,
  CodeSessionTurnInitiator,
  CodeSessionTurnStartedPayload,
  CodeSessionUpdatedPayload,
  CombinePullRequestInput,
  CombinePullRequestResponse,
  CreateCodeSessionInput,
  CreateCodeSessionResponse,
  DeleteCodeSessionInput,
  DeleteCodeSessionResponse,
  DeleteProjectResponse,
  DirtyWorktreeInfo,
  GetCodeSessionResponse,
  GetCodeSessionTreeResponse,
  ListBotCyclesResponse,
  ListCodeMessagesResponse,
  ListCodeSessionsResponse,
  ListProjectBranchesResponse,
  ListProjectsResponse,
  ListWorktreesResponse,
  OpenPullRequestInput,
  OpenPullRequestResponse,
  Project,
  ProjectCreatedPayload,
  ProjectDeletedPayload,
  ProjectWithWorktrees,
  PullRequestBinding,
  PullRequestBindingOrigin,
  PullRequestGlance,
  PullRequestIdentity,
  PullRequestIdentityInput,
  PullRequestStatus,
  PushWorktreeBranchResponse,
  RefreshCodeSessionPullRequestsInput,
  RegisterProjectInput,
  RegisterProjectResponse,
  RemoveCodeSessionMountResponse,
  ReopenCodeSessionResponse,
  SearchCodeSessionHit,
  SearchProjectHit,
  SendCodeMessageInput,
  SendCodeMessageResponse,
  SpawnChildSpec,
  StopCodeSessionResponse,
  UpdateCodeSessionInput,
  UpdateCodeSessionResponse,
  Worktree,
  WorktreeDiffResponse,
  WorktreeDiffSummary,
  WorktreeFileEntry,
  WorktreeFilesResponse,
  WorktreeOrigin,
} from '@singularity/contracts';
