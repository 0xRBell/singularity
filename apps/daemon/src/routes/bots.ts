import crypto from 'node:crypto';
import { Hono } from 'hono';
import type { ExecutionIsolator } from '@singularity/acp';
import {
  AutonomyPolicySchema,
  CreateBotInputSchema,
  GenerateBotAvatarInputSchema,
  UpdateBotInputSchema,
  type Bot,
  type ProviderProfile,
} from '@singularity/contracts';
import type { SecretStore } from '@singularity/plugins';
import { initBotHomeDirectory, type StorageProvider } from '@singularity/storage';
import { generateBotAvatar } from '../avatar-generator.js';
import type { WsHub } from '../ws-hub.js';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';
import type { ProviderRuntimeAdapter } from './providers.js';

export interface BotRoutesOptions {
  storage: StorageProvider;
  runtime?: ProviderRuntimeAdapter;
  isolator?: ExecutionIsolator;
  appInternalRoot?: string;
  fetchImpl?: typeof fetch;
  getSecretStore?: (workspaceId: string) => SecretStore;
  resolveProfileEnv?: (
    workspaceId: string,
    profile: ProviderProfile,
  ) => Promise<Record<string, string>>;
  wsHub?: WsHub;
  onBotCreated?: (botId: string) => Promise<void>;
  onBotUpdated?: (botId: string) => Promise<void>;
  onBotDeleted?: (botId: string) => Promise<void>;
}

export function createBotRoutes(options: BotRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  const resolveWorkspace = async (ctxWorkspaceId: string) => {
    const ws = await options.storage.repos.workspaces.getDefault();
    return { ws, workspaceId: ws?.id ?? ctxWorkspaceId };
  };

  router.get('/', async (c) => {
    const { workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const includeArchived = c.req.query('includeArchived') === 'true';
    const bots = await options.storage.repos.bots.list(workspaceId, { includeArchived });
    return c.json({ bots });
  });

  router.post('/generate-avatar', async (c) => {
    const { workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const body = await parseJsonBody(c, GenerateBotAvatarInputSchema);
    if (!body.ok) return body.response;

    const result = await generateBotAvatar(workspaceId, body.data, {
      storage: options.storage,
      runtime: options.runtime,
      isolator: options.isolator,
      appInternalRoot: options.appInternalRoot,
      fetchImpl: options.fetchImpl,
      getSecretStore: options.getSecretStore,
      resolveProfileEnv: options.resolveProfileEnv,
    });
    return c.json(result);
  });

  router.get('/:id', async (c) => {
    const { workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const bot = await options.storage.repos.bots.getById(c.req.param('id'));
    if (!bot || bot.workspaceId !== workspaceId) {
      return c.json({ error: 'Bot not found' }, 404);
    }
    return c.json(bot);
  });

  router.post('/', async (c) => {
    const body = await parseJsonBody(c, CreateBotInputSchema);
    if (!body.ok) return body.response;

    const { ws, workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);

    const existingSlug = await options.storage.repos.bots.getBySlug(
      workspaceId,
      body.data.slug,
    );
    if (existingSlug) {
      return c.json({ error: `Bot with slug "@${body.data.slug}" already exists` }, 409);
    }

    const profile = await options.storage.repos.providerProfiles.getById(
      body.data.defaultProviderProfileId,
    );
    if (!profile || profile.workspaceId !== workspaceId) {
      return c.json({ error: 'Default provider profile not found' }, 400);
    }
    if (body.data.defaultCodeProviderProfileId) {
      const codeProfile = await options.storage.repos.providerProfiles.getById(
        body.data.defaultCodeProviderProfileId,
      );
      if (!codeProfile || codeProfile.workspaceId !== workspaceId) {
        return c.json({ error: 'Default Code Session provider profile not found' }, 400);
      }
    }

    const now = new Date().toISOString();
    const bot: Bot = {
      id: `bot_${crypto.randomUUID()}`,
      workspaceId,
      slug: body.data.slug,
      name: body.data.name,
      description: body.data.description ?? '',
      avatar: body.data.avatar,
      defaultProviderProfileId: body.data.defaultProviderProfileId,
      defaultModel: body.data.defaultModel ?? null,
      defaultReasoningLevel: body.data.defaultReasoningLevel ?? null,
      defaultCodeProviderProfileId: body.data.defaultCodeProviderProfileId ?? null,
      defaultCodeModel: body.data.defaultCodeModel ?? null,
      defaultCodeReasoningLevel: body.data.defaultCodeReasoningLevel ?? null,
      instructions: body.data.instructions ?? '',
      overrideBasePrompt: body.data.overrideBasePrompt ?? false,
      autonomyPolicy: body.data.autonomyPolicy ?? AutonomyPolicySchema.parse({}),
      isolationEnabled: body.data.isolationEnabled ?? true,
      mcpOverrides: body.data.mcpOverrides ?? {},
      skillOverrides: body.data.skillOverrides ?? {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    if (ws?.rootPath) {
      await initBotHomeDirectory(ws.rootPath, bot.slug);
    }

    const saved = await options.storage.repos.bots.upsert(bot);
    if (options.onBotCreated) {
      await options.onBotCreated(saved.id);
    }
    options.wsHub?.broadcast(workspaceId, 'bot.upserted', { bot: saved });
    return c.json(saved, 201);
  });

  router.patch('/:id', async (c) => {
    const { ws, workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const existing = await options.storage.repos.bots.getById(c.req.param('id'));
    if (!existing || existing.workspaceId !== workspaceId) {
      return c.json({ error: 'Bot not found' }, 404);
    }

    const body = await parseJsonBody(c, UpdateBotInputSchema);
    if (!body.ok) return body.response;

    if (body.data.slug && body.data.slug !== existing.slug) {
      const conflict = await options.storage.repos.bots.getBySlug(
        existing.workspaceId,
        body.data.slug,
      );
      if (conflict && conflict.id !== existing.id) {
        return c.json({ error: `Bot with slug "@${body.data.slug}" already exists` }, 409);
      }
    }

    if (body.data.defaultProviderProfileId) {
      const profile = await options.storage.repos.providerProfiles.getById(
        body.data.defaultProviderProfileId,
      );
      if (!profile || profile.workspaceId !== existing.workspaceId) {
        return c.json({ error: 'Default provider profile not found' }, 400);
      }
    }
    if (body.data.defaultCodeProviderProfileId) {
      const codeProfile = await options.storage.repos.providerProfiles.getById(
        body.data.defaultCodeProviderProfileId,
      );
      if (!codeProfile || codeProfile.workspaceId !== existing.workspaceId) {
        return c.json({ error: 'Default Code Session provider profile not found' }, 400);
      }
    }

    const updated: Bot = {
      ...existing,
      slug: body.data.slug ?? existing.slug,
      name: body.data.name ?? existing.name,
      description: body.data.description ?? existing.description,
      avatar: body.data.avatar ?? existing.avatar,
      defaultProviderProfileId:
        body.data.defaultProviderProfileId ?? existing.defaultProviderProfileId,
      defaultModel:
        body.data.defaultModel !== undefined
          ? body.data.defaultModel
          : existing.defaultModel,
      defaultReasoningLevel:
        body.data.defaultReasoningLevel !== undefined
          ? body.data.defaultReasoningLevel
          : (existing.defaultReasoningLevel ?? null),
      defaultCodeProviderProfileId:
        body.data.defaultCodeProviderProfileId !== undefined
          ? body.data.defaultCodeProviderProfileId
          : (existing.defaultCodeProviderProfileId ?? null),
      defaultCodeModel:
        body.data.defaultCodeModel !== undefined
          ? body.data.defaultCodeModel
          : (existing.defaultCodeModel ?? null),
      defaultCodeReasoningLevel:
        body.data.defaultCodeReasoningLevel !== undefined
          ? body.data.defaultCodeReasoningLevel
          : (existing.defaultCodeReasoningLevel ?? null),
      instructions: body.data.instructions ?? existing.instructions,
      overrideBasePrompt: body.data.overrideBasePrompt ?? existing.overrideBasePrompt,
      autonomyPolicy: body.data.autonomyPolicy ?? existing.autonomyPolicy,
      isolationEnabled: body.data.isolationEnabled ?? existing.isolationEnabled,
      mcpOverrides: body.data.mcpOverrides ?? existing.mcpOverrides,
      skillOverrides: body.data.skillOverrides ?? existing.skillOverrides,
      updatedAt: new Date().toISOString(),
    };

    if (ws?.rootPath && updated.slug !== existing.slug) {
      await initBotHomeDirectory(ws.rootPath, updated.slug);
    }

    const saved = await options.storage.repos.bots.upsert(updated);
    if (saved.name !== existing.name) {
      const directChat = await options.storage.repos.conversations.findDirectChat(
        saved.workspaceId,
        saved.id,
      );
      if (directChat) {
        await options.storage.repos.conversations.upsert({
          ...directChat,
          title: saved.name,
          updatedAt: new Date().toISOString(),
        });
      }
    }
    if (options.onBotUpdated) {
      await options.onBotUpdated(saved.id);
    }
    options.wsHub?.broadcast(workspaceId, 'bot.upserted', { bot: saved });
    return c.json(saved);
  });

  router.delete('/:id', async (c) => {
    const { workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const id = c.req.param('id');
    const existing = await options.storage.repos.bots.getById(id);
    if (!existing || existing.workspaceId !== workspaceId) {
      return c.json({ error: 'Bot not found' }, 404);
    }

    if (options.onBotDeleted) {
      await options.onBotDeleted(id);
    }

    if (c.req.query('archive') === 'true') {
      const now = new Date().toISOString();
      const archived = await options.storage.repos.bots.upsert({
        ...existing,
        archivedAt: now,
        updatedAt: now,
      });
      options.wsHub?.broadcast(workspaceId, 'bot.upserted', { bot: archived });
      return c.json({ ok: true, id, bot: archived });
    }

    await options.storage.repos.bots.delete(id);
    options.wsHub?.broadcast(workspaceId, 'bot.deleted', { botId: id });
    return c.json({ ok: true, id });
  });

  return router;
}
