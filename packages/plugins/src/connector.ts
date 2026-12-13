import type { Approval } from '@singularity/contracts';

export interface ConnectorChannelBinding {
  connectorId: string;
  externalChannelId: string;
  singularityConversationId: string;
}

export interface ConnectorOutboundMessage {
  contentMd: string;
  botName: string;
  threadId?: string;
}

export interface ConnectorRuntimeContext {
  workspaceId: string;
  emitInboundMessage(params: {
    externalChannelId: string;
    externalSenderId: string;
    externalSenderName?: string;
    contentMd: string;
  }): Promise<void>;
}

export interface ConnectorAdapter {
  readonly id: string;
  start(ctx: ConnectorRuntimeContext): Promise<void>;
  stop(): Promise<void>;
  sendOutboundMessage(
    binding: ConnectorChannelBinding,
    message: ConnectorOutboundMessage,
  ): Promise<void>;
  sendApprovalCard?(binding: ConnectorChannelBinding, approval: Approval): Promise<void>;
  healthCheck(): Promise<{ ok: boolean; detail?: string }>;
}
