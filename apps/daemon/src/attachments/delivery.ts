import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ATTACHMENT_MAX_MESSAGE_BYTES,
  ATTACHMENT_MAX_PER_MESSAGE,
  type Attachment,
  type Conversation,
  type ProviderProfile,
} from '@singularity/contracts';
import type { PromptContentBlock } from '@singularity/acp';
import type { StorageProvider, StoredAttachment } from '@singularity/storage';
import type { ImageProcessor } from './image-processor.js';

export interface AttachmentDeliveryPlan {
  attachments: StoredAttachment[];
  promptBlocks: PromptContentBlock[];
  conversationReadPaths: string[];
}

function publicMeta(attachment: Attachment) {
  return {
    id: attachment.id,
    filename: attachment.filename,
    mimeType: attachment.mimeType,
    byteSize: attachment.byteSize,
  };
}

export function attachmentHookMetadata(attachments: Attachment[]) {
  return attachments.map(publicMeta);
}

export async function collectConversationIdsForDelivery(
  storage: StorageProvider,
  conversation: Conversation,
): Promise<string[]> {
  const ids = [conversation.id];
  if (conversation.kind === 'thread' && conversation.parentConversationId) {
    ids.push(conversation.parentConversationId);
  }
  return ids;
}

export async function listMemberConversationReadPaths(
  storage: StorageProvider,
  workspaceRoot: string,
  workspaceId: string,
  botId: string,
  conversation?: Conversation,
): Promise<string[]> {
  const conversations = conversation
    ? [conversation]
    : await storage.repos.conversations.list(workspaceId);
  if (conversation?.kind === 'thread' && conversation.parentConversationId) {
    const parent = await storage.repos.conversations.getById(conversation.parentConversationId);
    if (parent) conversations.push(parent);
  }
  const paths: string[] = [];
  for (const item of conversations) {
    const membershipConversationId =
      item.kind === 'thread' && item.parentConversationId
        ? item.parentConversationId
        : item.id;
    const members = await storage.repos.conversations.listMembers(membershipConversationId);
    if (members.some((member) => member.actorKind === 'bot' && member.actorId === botId)) {
      paths.push(path.join(workspaceRoot, 'conversations', item.id));
    }
  }
  return paths;
}

export async function buildAttachmentPromptBlocks(params: {
  attachments: StoredAttachment[];
  workspaceRoot: string;
  profile: ProviderProfile;
  imageProcessor: ImageProcessor;
}): Promise<PromptContentBlock[]> {
  const { attachments } = params;
  if (attachments.length === 0) return [];

  const lines = [
    'The human attached the following files. Read them from the Workspace paths below:',
    ...attachments.map((attachment) => {
      const abs = path.join(params.workspaceRoot, attachment.relativePath);
      return `- ${attachment.filename} (${attachment.mimeType}, ${attachment.byteSize} bytes) at ${abs}`;
    }),
  ];

  const promptBlocks: PromptContentBlock[] = [{ type: 'text', text: lines.join('\n') }];
  for (const attachment of attachments) {
    const abs = path.join(params.workspaceRoot, attachment.relativePath);
    promptBlocks.push({
      type: 'resource_link',
      uri: pathToFileURL(abs).href,
      name: attachment.filename,
      mimeType: attachment.mimeType,
    });
  }

  const supportsMultimodal = params.profile.capabilities?.supportsMultimodal === true;
  if (!supportsMultimodal && attachments.some((attachment) => attachment.kind === 'image')) {
    promptBlocks.push({
      type: 'text',
      text: 'Image pixels were omitted because this Provider Profile does not support multimodal input. Use the Workspace paths and resource links instead.',
    });
  }

  if (supportsMultimodal) {
    const newestFirst = [...attachments]
      .filter((attachment) => attachment.kind === 'image')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    let imageCount = 0;
    let imageBytes = 0;
    for (const attachment of newestFirst) {
      if (imageCount >= ATTACHMENT_MAX_PER_MESSAGE) break;
      const abs = path.join(params.workspaceRoot, attachment.relativePath);
      let bytes: Buffer;
      try {
        bytes = await fs.readFile(abs);
      } catch {
        continue;
      }
      const resized = await params.imageProcessor.resizeForDelivery(bytes, attachment.mimeType);
      if (imageBytes + resized.bytes.length > ATTACHMENT_MAX_MESSAGE_BYTES) {
        continue;
      }
      promptBlocks.push({
        type: 'image',
        mimeType: resized.mimeType,
        data: resized.bytes.toString('base64'),
      });
      imageCount += 1;
      imageBytes += resized.bytes.length;
    }
  }

  return promptBlocks;
}

export async function buildAttachmentDeliveryPlan(params: {
  storage: StorageProvider;
  imageProcessor: ImageProcessor;
  workspaceRoot: string;
  botId: string;
  conversation: Conversation;
  profile: ProviderProfile;
  extraAttachments?: StoredAttachment[];
  extraReadPaths?: string[];
}): Promise<AttachmentDeliveryPlan> {
  const conversationIds = await collectConversationIdsForDelivery(
    params.storage,
    params.conversation,
  );
  const unseen = await params.storage.repos.attachments.listUnseenForBot(
    params.botId,
    conversationIds,
  );
  const byId = new Map<string, StoredAttachment>();
  for (const attachment of [...(params.extraAttachments ?? []), ...unseen]) {
    byId.set(attachment.id, attachment);
  }

  let attachments = Array.from(byId.values());
  if (params.conversation.kind === 'thread' && params.conversation.parentMessageId) {
    const parentBound = await params.storage.repos.attachments.listByMessageIds([
      params.conversation.parentMessageId,
    ]);
    for (const attachment of parentBound) {
      byId.set(attachment.id, attachment);
    }
    attachments = Array.from(byId.values());
  }

  attachments.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (attachments.length === 0) {
    return {
      attachments: [],
      promptBlocks: [],
      conversationReadPaths: params.extraReadPaths ?? [],
    };
  }

  const promptBlocks = await buildAttachmentPromptBlocks({
    attachments,
    workspaceRoot: params.workspaceRoot,
    profile: params.profile,
    imageProcessor: params.imageProcessor,
  });

  const conversationReadPaths = [
    ...(params.extraReadPaths ?? []),
    ...attachments.map((attachment) => path.join(params.workspaceRoot, attachment.relativePath)),
  ];

  return { attachments, promptBlocks, conversationReadPaths };
}
