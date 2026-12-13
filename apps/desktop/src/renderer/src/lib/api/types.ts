import type {
  AddConversationMemberInput,
  ApprovalCreatedPayload,
  ApprovalResolvedPayload,
  BotRuntimeStatus,
  BotStatusChangedPayload,
  ContinueTraceInput,
  ContinueTraceResponse,
  ConversationKind,
  ConversationMember,
  ConversationMembersResponse,
  CreateConversationInput,
  FileTreeEntry,
  FileTreeResponse,
  InitializeWorkspaceInput,
  Message,
  MessageCreatedPayload,
  ProviderProfile,
  QueuedTurnSummary,
  ReadFileResponse,
  SendMessageResponse,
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
  ContinueTraceInput,
  ContinueTraceResponse,
  ConversationKind,
  ConversationMember,
  ConversationMembersResponse,
  CreateConversationInput,
  FileTreeEntry,
  FileTreeResponse,
  InitializeWorkspaceInput,
  MessageCreatedPayload,
  QueuedTurnSummary,
  ReadFileResponse,
  SendMessageResponse,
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
