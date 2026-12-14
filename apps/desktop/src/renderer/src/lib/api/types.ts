import type {
  AddConversationMemberInput,
  ApprovalCreatedPayload,
  ApprovalResolvedPayload,
  BotRuntimeStatus,
  BotStatusChangedPayload,
  CapabilityReview,
  CapabilityReviewMcpCommand,
  CapabilityReviewSecret,
  ContinueTraceInput,
  ContinueTraceResponse,
  ConversationKind,
  ConversationMember,
  ConversationMembersResponse,
  CreateConversationInput,
  CreateMcpServerInput,
  DiscoveredSkill,
  FetchPluginCatalogInput,
  FileTreeEntry,
  FileTreeResponse,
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
  ProviderProfile,
  PutSecretInput,
  QueuedTurnSummary,
  ReadFileResponse,
  RulesDocument,
  RulesScope,
  SecretMetadata,
  SecretUsage,
  SendMessageResponse,
  SkillSourceLayer,
  SteerTurnResponse,
  TraceContinuedPayload,
  TraceHopLimitReachedPayload,
  TriggeredTurnSummary,
  TurnBlockPayload,
  TurnCompletedPayload,
  TurnDeltaPayload,
  TurnFailedPayload,
  TurnInterruptedPayload,
  TurnQueuedPayload,
  TurnStartedPayload,
  UpdateConversationInput,
  UpdateMcpServerInput,
  UpdatePluginInput,
  UpdateRulesDocumentInput,
  UpdateWorkspaceSettingsInput,
  WorkspaceSettings,
  WriteFileInput,
  WriteFileResponse,
} from '@singularity/contracts';

export type {
  AddConversationMemberInput,
  ApprovalCreatedPayload,
  ApprovalResolvedPayload,
  BotRuntimeStatus,
  BotStatusChangedPayload,
  CapabilityReview,
  CapabilityReviewMcpCommand,
  CapabilityReviewSecret,
  ContinueTraceInput,
  ContinueTraceResponse,
  ConversationKind,
  ConversationMember,
  ConversationMembersResponse,
  CreateConversationInput,
  CreateMcpServerInput,
  DiscoveredSkill,
  FetchPluginCatalogInput,
  FileTreeEntry,
  FileTreeResponse,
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
  PutSecretInput,
  QueuedTurnSummary,
  ReadFileResponse,
  RulesDocument,
  RulesScope,
  SecretMetadata,
  SecretUsage,
  SendMessageResponse,
  SkillSourceLayer,
  SteerTurnResponse,
  TraceContinuedPayload,
  TraceHopLimitReachedPayload,
  TriggeredTurnSummary,
  TurnBlockPayload,
  TurnCompletedPayload,
  TurnDeltaPayload,
  TurnFailedPayload,
  TurnInterruptedPayload,
  TurnQueuedPayload,
  TurnStartedPayload,
  UpdateConversationInput,
  UpdateMcpServerInput,
  UpdatePluginInput,
  UpdateRulesDocumentInput,
  UpdateWorkspaceSettingsInput,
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
