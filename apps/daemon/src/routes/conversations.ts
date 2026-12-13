import crypto from 'node:crypto';
import { Hono } from 'hono';
import {
  ConversationKindSchema,
  CreateConversationInputSchema,
  SendMessageInputSchema,
  UpdateConversationInputSchema,
  type Conversation,
} from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import type { TurnOrchestrator } from '../orchestrator.js';
import type { ProviderRuntimeAdapter } from './providers.js';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';

export interface ConversationRoutesOptions {
  storage: StorageProvider;
  runtime: ProviderRuntimeAdapter;
  orchestrator: TurnOrchestrator;
}

export function createConversationRoutes(
  options: ConversationRoutesOptions,
): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  const resolveWorkspaceId = async (ctxWorkspaceId: string): Promise<string> => {
    const ws = await options.storage.repos.workspaces.getDefault();
    return ws?.id ?? ctxWorkspaceId;
  };

  router.get('/', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);

    const kindParam = c.req.query('kind');
    let kind: 'direct_chat' | 'channel' | 'thread' | undefined;
    if (kindParam) {
      const parsed = ConversationKindSchema.safeParse(kindParam);
      if (!parsed.success) {
        return c.json({ error: 'Invalid conversation kind' }, 400);
      }
      kind = parsed.data;
    }

    const includeArchived = c.req.query('includeArchived') === 'true';
    const conversations = await options.storage.repos.conversations.list(workspaceId, {
      kind,
      includeArchived,
    });
    return c.json({ conversations });
  });

  router.post('/', async (c) => {
    const body = await parseJsonBody(c, CreateConversationInputSchema);
    if (!body.ok) return body.response;

    const ctx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    const now = new Date().toISOString();

    const responderBotId = body.data.botId ?? null;

    let title = body.data.title;
    if (body.data.kind === 'direct_chat') {
      if (!responderBotId) {
        return c.json({ error: 'botId is required for direct_chat' }, 400);
      }
      const existingDirect = await options.storage.repos.conversations.findDirectChat(
        workspaceId,
        responderBotId,
      );
      if (existingDirect) {
        return c.json(existingDirect, 200);
      }
      const bot = await options.storage.repos.bots.getById(responderBotId);
      if (!bot || bot.workspaceId !== workspaceId) {
        return c.json({ error: 'Bot not found' }, 404);
      }
      title = title ?? bot.name;
    } else if (!title) {
      return c.json({ error: 'title is required for channel or thread' }, 400);
    }

    const conversation: Conversation = {
      id: `conv_${crypto.randomUUID()}`,
      workspaceId,
      kind: body.data.kind,
      title,
      topic: body.data.topic ?? '',
      parentConversationId: body.data.parentConversationId ?? null,
      parentMessageId: body.data.parentMessageId ?? null,
      defaultResponderBotId: responderBotId,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const saved = await options.storage.repos.conversations.upsert(conversation);

    await options.storage.repos.conversations.addMember({
      conversationId: saved.id,
      actorKind: 'human',
      actorId: ctx.actor.id,
      role: 'owner',
      joinedAt: now,
    });

    if (responderBotId) {
      await options.storage.repos.conversations.addMember({
        conversationId: saved.id,
        actorKind: 'bot',
        actorId: responderBotId,
        role: 'member',
        joinedAt: now,
      });
    }

    return c.json(saved, 201);
  });

  router.get('/:id', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }
    return c.json(conv);
  });

  router.patch('/:id', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const existing = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!existing || existing.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }

    const body = await parseJsonBody(c, UpdateConversationInputSchema);
    if (!body.ok) return body.response;

    if (body.data.defaultResponderBotId) {
      const bot = await options.storage.repos.bots.getById(body.data.defaultResponderBotId);
      if (!bot || bot.workspaceId !== workspaceId) {
        return c.json({ error: 'Responder Bot not found' }, 400);
      }
    }

    const updated: Conversation = {
      ...existing,
      title: body.data.title ?? existing.title,
      topic: body.data.topic ?? existing.topic,
      defaultResponderBotId:
        body.data.defaultResponderBotId !== undefined
          ? body.data.defaultResponderBotId
          : existing.defaultResponderBotId,
      archivedAt:
        body.data.archivedAt !== undefined
          ? body.data.archivedAt
          : existing.archivedAt,
      updatedAt: new Date().toISOString(),
    };

    const saved = await options.storage.repos.conversations.upsert(updated);
    return c.json(saved);
  });

  router.get('/:id/messages', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }

    const limitRaw = c.req.query('limit');
    const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 200) : 50;
    const beforeId = c.req.query('cursor') ?? c.req.query('beforeId');
    const beforeCreatedAt = c.req.query('beforeCreatedAt');

    const fetched = await options.storage.repos.messages.listByConversation(conv.id, {
      limit: limit + 1,
      beforeId: beforeId || undefined,
      beforeCreatedAt: !beforeId && beforeCreatedAt ? beforeCreatedAt : undefined,
    });

    const hasMore = fetched.length > limit;
    const messages = hasMore ? fetched.slice(fetched.length - limit) : fetched;
    const nextCursor = hasMore ? (messages[0]?.id ?? null) : null;

    return c.json({ messages, nextCursor });
  });

  router.post('/:id/messages', async (c) => {
    const ctx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }

    const body = await parseJsonBody(c, SendMessageInputSchema);
    if (!body.ok) return body.response;

    const botId = conv.defaultResponderBotId;
    if (!botId) {
      return c.json({ error: 'No responder Bot configured for conversation' }, 400);
    }

    const bot = await options.storage.repos.bots.getById(botId);
    if (!bot || bot.workspaceId !== workspaceId) {
      return c.json({ error: 'Responder Bot not found' }, 404);
    }

    const profileId = body.data.providerProfileId ?? bot.defaultProviderProfileId;
    const profile = await options.storage.repos.providerProfiles.getById(profileId);
    if (!profile || profile.workspaceId !== workspaceId) {
      return c.json({ error: 'Provider profile not found' }, 400);
    }

    const driver = options.runtime.getDriver(profile.driverId);
    if (!driver) {
      return c.json({ error: `Driver not found: ${profile.driverId}` }, 400);
    }

    const result = await options.orchestrator.sendUserMessage({
      workspaceId: conv.workspaceId,
      actorId: ctx.actor.id,
      conversation: conv,
      bot,
      profile,
      driver,
      contentMd: body.data.contentMd,
      mode: body.data.mode,
    });

    return c.json(result, 201);
  });

  router.post('/:id/turns/:turnId/cancel', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }

    const turnId = c.req.param('turnId');
    const cancelled = await options.orchestrator.cancelTurn(turnId, conv.id);
    if (!cancelled) {
      return c.json({ error: 'Active turn not found' }, 404);
    }
    return c.json({ ok: true, turnId });
  });

  router.post('/:id/turns/:turnId/resume', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }

    const turnId = c.req.param('turnId');
    const target = await options.storage.repos.messages.getByTurnId(conv.id, turnId);
    if (!target) {
      return c.json({ error: 'Turn not found' }, 404);
    }
    if (target.status !== 'interrupted' && target.status !== 'failed') {
      return c.json(
        { error: `Turn cannot be resumed from status "${target.status}"` },
        409,
      );
    }

    const botId =
      target.actor.kind === 'bot' ? target.actor.id : conv.defaultResponderBotId;
    if (!botId) {
      return c.json({ error: 'No responder Bot configured for conversation' }, 400);
    }
    const bot = await options.storage.repos.bots.getById(botId);
    if (!bot || bot.workspaceId !== workspaceId) {
      return c.json({ error: 'Responder Bot not found' }, 404);
    }

    const profileId = target.providerProfileId ?? bot.defaultProviderProfileId;
    const profile = await options.storage.repos.providerProfiles.getById(profileId);
    if (!profile || profile.workspaceId !== workspaceId) {
      return c.json({ error: 'Provider profile not found' }, 400);
    }

    const driver = options.runtime.getDriver(profile.driverId);
    if (!driver) {
      return c.json({ error: `Driver not found: ${profile.driverId}` }, 400);
    }

    const resumed = await options.orchestrator.resumeTurn({
      workspaceId: conv.workspaceId,
      conversation: conv,
      bot,
      profile,
      driver,
      interruptedMessage: target,
    });

    return c.json({ ok: true, ...resumed });
  });

  return router;
}
