import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_MESSAGE_BYTES,
  ATTACHMENT_MAX_PER_MESSAGE,
  ATTACHMENT_STAGED_TTL_MS,
  type AttachmentKind,
} from '@singularity/contracts';
import {
  resolveCodeSessionAttachmentPath,
  resolveCodeSessionDraftAttachmentPath,
  resolveConversationAttachmentPath,
  type StorageProvider,
  type StoredAttachment,
} from '@singularity/storage';
import {
  createDefaultImageProcessor,
  type ImageProcessor,
} from '../attachments/image-processor.js';
import {
  AttachmentValidationError,
  sanitizeAttachmentFilename,
  validateAttachmentPayload,
} from '../attachments/payload-validator.js';
import type { DaemonAppEnv } from './helpers.js';

export interface AttachmentRoutesOptions {
  storage: StorageProvider;
  imageProcessor?: ImageProcessor;
}

const DRAFT_KEY_RE = /^[A-Za-z0-9_-]{4,128}$/;

async function resolveWorkspace(storage: StorageProvider, workspaceId: string) {
  const ws =
    (await storage.repos.workspaces.getDefault()) ??
    (await storage.repos.workspaces.getById(workspaceId));
  return ws;
}

function toPublicAttachmentJson(attachment: StoredAttachment) {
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

async function parseAndValidateUpload(
  c: Context<DaemonAppEnv>,
  imageProcessor: ImageProcessor,
): Promise<
  | {
      ok: true;
      storedBytes: Buffer;
      filename: string;
      mimeType: string;
      kind: AttachmentKind;
    }
  | { ok: false; response: Response }
> {
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return { ok: false, response: c.json({ error: 'Invalid multipart upload' }, 400) };
  }
  const file = form.get('file');
  if (!(file instanceof File)) {
    return { ok: false, response: c.json({ error: 'Missing file field' }, 400) };
  }
  if (file.size > ATTACHMENT_MAX_BYTES) {
    return { ok: false, response: c.json({ error: 'Attachment exceeds the 10 MB limit' }, 413) };
  }

  const original = Buffer.from(await file.arrayBuffer());
  if (original.length > ATTACHMENT_MAX_BYTES) {
    return { ok: false, response: c.json({ error: 'Attachment exceeds the 10 MB limit' }, 413) };
  }

  let validated;
  try {
    validated = validateAttachmentPayload(original, file.name || 'attachment');
  } catch (err) {
    if (err instanceof AttachmentValidationError) {
      return { ok: false, response: c.json({ error: err.message }, err.status) };
    }
    throw err;
  }

  let storedBytes = original;
  let filename = sanitizeAttachmentFilename(
    file.name || `attachment.${validated.extension}`,
    validated.extension,
  );
  let mimeType = validated.mimeType;
  if (validated.needsHeicConversion) {
    try {
      storedBytes = Buffer.from(await imageProcessor.convertHeicToJpeg(original));
    } catch (err) {
      return {
        ok: false,
        response: c.json(
          {
            error:
              err instanceof Error ? err.message : 'HEIC conversion is unavailable on this host',
          },
          415,
        ),
      };
    }
    if (storedBytes.length > ATTACHMENT_MAX_BYTES) {
      return { ok: false, response: c.json({ error: 'Attachment exceeds the 10 MB limit' }, 413) };
    }
    mimeType = 'image/jpeg';
    filename = sanitizeAttachmentFilename(filename.replace(/\.(heic|heif)$/i, '') + '.jpg', 'jpg');
  }

  return {
    ok: true,
    storedBytes,
    filename,
    mimeType,
    kind: validated.kind,
  };
}

export function createAttachmentRoutes(options: AttachmentRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();
  const imageProcessor = options.imageProcessor ?? createDefaultImageProcessor();

  router.post('/conversations/:id/attachments', async (c) => {
    if (c.get('requestContext').actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may upload Attachments' }, 403);
    }
    const workspace = await resolveWorkspace(options.storage, c.get('requestContext').workspaceId);
    if (!workspace) {
      return c.json({ error: 'Workspace not found' }, 404);
    }
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspace.id) {
      return c.json({ error: 'Conversation not found' }, 404);
    }

    const parsed = await parseAndValidateUpload(c, imageProcessor);
    if (!parsed.ok) return parsed.response;

    const staged = await options.storage.repos.attachments.listStagedByConversation(conv.id);
    const stagedBytes = staged.reduce((sum, item) => sum + item.byteSize, 0);
    if (
      staged.length + 1 > ATTACHMENT_MAX_PER_MESSAGE ||
      stagedBytes + parsed.storedBytes.length > ATTACHMENT_MAX_MESSAGE_BYTES
    ) {
      return c.json({ error: 'Staged Attachments exceed the conversation limit' }, 422);
    }

    const attachmentId = `att_${crypto.randomUUID()}`;
    const resolved = resolveConversationAttachmentPath(
      workspace.rootPath,
      conv.id,
      attachmentId,
      parsed.filename,
    );
    const now = new Date();
    try {
      await fs.mkdir(path.dirname(resolved.absolutePath), { recursive: true });
      await fs.writeFile(resolved.absolutePath, parsed.storedBytes);
      const attachment = await options.storage.repos.attachments.insertStaged({
        id: attachmentId,
        workspaceId: workspace.id,
        conversationId: conv.id,
        messageId: null,
        filename: parsed.filename,
        mimeType: parsed.mimeType,
        kind: parsed.kind,
        byteSize: parsed.storedBytes.length,
        relativePath: resolved.relativePath,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + ATTACHMENT_STAGED_TTL_MS).toISOString(),
      });
      return c.json({ attachment: toPublicAttachmentJson(attachment) }, 201);
    } catch (err) {
      await fs
        .rm(path.dirname(resolved.absolutePath), { recursive: true, force: true })
        .catch(() => undefined);
      throw err;
    }
  });

  router.delete('/conversations/:id/attachments/:attachmentId', async (c) => {
    if (c.get('requestContext').actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may delete staged Attachments' }, 403);
    }
    const workspace = await resolveWorkspace(options.storage, c.get('requestContext').workspaceId);
    if (!workspace) {
      return c.json({ error: 'Workspace not found' }, 404);
    }
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspace.id) {
      return c.json({ error: 'Conversation not found' }, 404);
    }
    const attachment = await options.storage.repos.attachments.getById(c.req.param('attachmentId'));
    if (
      !attachment ||
      attachment.conversationId !== conv.id ||
      attachment.workspaceId !== workspace.id
    ) {
      return c.json({ error: 'Attachment not found' }, 404);
    }
    if (attachment.messageId) {
      return c.json({ error: 'Attachment is already bound to a message' }, 409);
    }
    await options.storage.repos.attachments.deleteById(attachment.id);
    await fs.rm(
      path.join(workspace.rootPath, 'conversations', conv.id, 'attachments', attachment.id),
      { recursive: true, force: true },
    );
    return c.json({ deleted: true });
  });

  router.post('/code-sessions/drafts/:draftId/attachments', async (c) => {
    if (c.get('requestContext').actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may upload Attachments' }, 403);
    }
    const workspace = await resolveWorkspace(options.storage, c.get('requestContext').workspaceId);
    if (!workspace) {
      return c.json({ error: 'Workspace not found' }, 404);
    }
    const draftId = c.req.param('draftId');
    if (!DRAFT_KEY_RE.test(draftId)) {
      return c.json({ error: 'Invalid draft ID' }, 400);
    }

    const parsed = await parseAndValidateUpload(c, imageProcessor);
    if (!parsed.ok) return parsed.response;

    const staged = await options.storage.repos.attachments.listStagedByDraft(draftId);
    const stagedBytes = staged.reduce((sum, item) => sum + item.byteSize, 0);
    if (
      staged.length + 1 > ATTACHMENT_MAX_PER_MESSAGE ||
      stagedBytes + parsed.storedBytes.length > ATTACHMENT_MAX_MESSAGE_BYTES
    ) {
      return c.json({ error: 'Staged Attachments exceed the message limit' }, 422);
    }

    const attachmentId = `att_${crypto.randomUUID()}`;
    const resolved = resolveCodeSessionDraftAttachmentPath(
      workspace.rootPath,
      draftId,
      attachmentId,
      parsed.filename,
    );
    const now = new Date();
    try {
      await fs.mkdir(path.dirname(resolved.absolutePath), { recursive: true });
      await fs.writeFile(resolved.absolutePath, parsed.storedBytes);
      const attachment = await options.storage.repos.attachments.insertStagedForCodeSession({
        id: attachmentId,
        workspaceId: workspace.id,
        conversationId: null,
        codeSessionId: null,
        messageId: null,
        draftKey: draftId,
        filename: parsed.filename,
        mimeType: parsed.mimeType,
        kind: parsed.kind,
        byteSize: parsed.storedBytes.length,
        relativePath: resolved.relativePath,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + ATTACHMENT_STAGED_TTL_MS).toISOString(),
      });
      return c.json({ attachment: toPublicAttachmentJson(attachment) }, 201);
    } catch (err) {
      await fs
        .rm(path.dirname(resolved.absolutePath), { recursive: true, force: true })
        .catch(() => undefined);
      throw err;
    }
  });

  router.delete('/code-sessions/drafts/:draftId/attachments/:attachmentId', async (c) => {
    if (c.get('requestContext').actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may delete staged Attachments' }, 403);
    }
    const workspace = await resolveWorkspace(options.storage, c.get('requestContext').workspaceId);
    if (!workspace) {
      return c.json({ error: 'Workspace not found' }, 404);
    }
    const draftId = c.req.param('draftId');
    const attachment = await options.storage.repos.attachments.getById(c.req.param('attachmentId'));
    if (!attachment || attachment.draftKey !== draftId || attachment.workspaceId !== workspace.id) {
      return c.json({ error: 'Attachment not found' }, 404);
    }
    if (attachment.messageId) {
      return c.json({ error: 'Attachment is already bound to a message' }, 409);
    }
    await options.storage.repos.attachments.deleteById(attachment.id);
    const dir = path.dirname(path.resolve(workspace.rootPath, attachment.relativePath));
    const root = path.resolve(workspace.rootPath);
    if (dir.startsWith(`${root}${path.sep}`)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    return c.json({ deleted: true });
  });

  router.post('/code-sessions/:id/attachments', async (c) => {
    if (c.get('requestContext').actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may upload Attachments' }, 403);
    }
    const workspace = await resolveWorkspace(options.storage, c.get('requestContext').workspaceId);
    if (!workspace) {
      return c.json({ error: 'Workspace not found' }, 404);
    }
    const session = await options.storage.repos.codeSessions.getById(c.req.param('id'));
    if (!session || session.workspaceId !== workspace.id) {
      return c.json({ error: 'Code Session not found' }, 404);
    }
    if (session.status === 'archived') {
      return c.json({ error: 'Cannot upload Attachments to an archived Code Session' }, 409);
    }

    const parsed = await parseAndValidateUpload(c, imageProcessor);
    if (!parsed.ok) return parsed.response;

    const staged = await options.storage.repos.attachments.listStagedByCodeSession(session.id);
    const stagedBytes = staged.reduce((sum, item) => sum + item.byteSize, 0);
    if (
      staged.length + 1 > ATTACHMENT_MAX_PER_MESSAGE ||
      stagedBytes + parsed.storedBytes.length > ATTACHMENT_MAX_MESSAGE_BYTES
    ) {
      return c.json({ error: 'Staged Attachments exceed the Code Session limit' }, 422);
    }

    const attachmentId = `att_${crypto.randomUUID()}`;
    const resolved = resolveCodeSessionAttachmentPath(
      workspace.rootPath,
      session.id,
      attachmentId,
      parsed.filename,
    );
    const now = new Date();
    try {
      await fs.mkdir(path.dirname(resolved.absolutePath), { recursive: true });
      await fs.writeFile(resolved.absolutePath, parsed.storedBytes);
      const attachment = await options.storage.repos.attachments.insertStagedForCodeSession({
        id: attachmentId,
        workspaceId: workspace.id,
        conversationId: null,
        codeSessionId: session.id,
        messageId: null,
        draftKey: null,
        filename: parsed.filename,
        mimeType: parsed.mimeType,
        kind: parsed.kind,
        byteSize: parsed.storedBytes.length,
        relativePath: resolved.relativePath,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + ATTACHMENT_STAGED_TTL_MS).toISOString(),
      });
      return c.json({ attachment: toPublicAttachmentJson(attachment) }, 201);
    } catch (err) {
      await fs
        .rm(path.dirname(resolved.absolutePath), { recursive: true, force: true })
        .catch(() => undefined);
      throw err;
    }
  });

  router.delete('/code-sessions/:id/attachments/:attachmentId', async (c) => {
    if (c.get('requestContext').actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may delete staged Attachments' }, 403);
    }
    const workspace = await resolveWorkspace(options.storage, c.get('requestContext').workspaceId);
    if (!workspace) {
      return c.json({ error: 'Workspace not found' }, 404);
    }
    const session = await options.storage.repos.codeSessions.getById(c.req.param('id'));
    if (!session || session.workspaceId !== workspace.id) {
      return c.json({ error: 'Code Session not found' }, 404);
    }
    const attachment = await options.storage.repos.attachments.getById(c.req.param('attachmentId'));
    if (
      !attachment ||
      attachment.codeSessionId !== session.id ||
      attachment.workspaceId !== workspace.id
    ) {
      return c.json({ error: 'Attachment not found' }, 404);
    }
    if (attachment.messageId) {
      return c.json({ error: 'Attachment is already bound to a message' }, 409);
    }
    await options.storage.repos.attachments.deleteById(attachment.id);
    const dir = path.dirname(path.resolve(workspace.rootPath, attachment.relativePath));
    const root = path.resolve(workspace.rootPath);
    if (dir.startsWith(`${root}${path.sep}`)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    return c.json({ deleted: true });
  });

  router.get('/attachments/:id', async (c) => {
    const workspace = await resolveWorkspace(options.storage, c.get('requestContext').workspaceId);
    if (!workspace) {
      return c.json({ error: 'Workspace not found' }, 404);
    }
    const attachment = await options.storage.repos.attachments.getById(c.req.param('id'));
    if (!attachment || attachment.workspaceId !== workspace.id) {
      return c.json({ error: 'Attachment not found' }, 404);
    }
    if (
      !attachment.messageId &&
      attachment.expiresAt &&
      attachment.expiresAt <= new Date().toISOString()
    ) {
      return c.json({ error: 'Attachment not found' }, 404);
    }
    const absolutePath = path.resolve(workspace.rootPath, attachment.relativePath);
    const root = path.resolve(workspace.rootPath);
    if (absolutePath !== root && !absolutePath.startsWith(`${root}${path.sep}`)) {
      return c.json({ error: 'Attachment not found' }, 404);
    }
    try {
      const bytes = await fs.readFile(absolutePath);
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': attachment.mimeType,
          'Content-Disposition': `inline; filename="${attachment.filename.replace(/"/g, '')}"`,
          'Cache-Control': 'private, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch {
      return c.json({ error: 'Attachment not found' }, 404);
    }
  });

  return router;
}
