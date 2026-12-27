import crypto from 'node:crypto';
import { Hono } from 'hono';
import {
  AddConversationMemberInputSchema,
  ContinueTraceInputSchema,
  ConversationKindSchema,
  CreateConversationInputSchema,
  ResumeTurnInputSchema,
  RotateConversationSessionInputSchema,
  SendMessageInputSchema,
  UpdateConversationInputSchema,
  type Conversation,
} from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import type { BotSdlcOrchestrator } from '../bot-sdlc-orchestrator.js';
import type { TurnOrchestrator } from '../orchestrator.js';
import type { ProviderRuntimeAdapter } from './providers.js';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';

function normalizeSelectionId(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export interface ConversationRoutesOptions {
  storage: StorageProvider;
  runtime: ProviderRuntimeAdapter;
  orchestrator: TurnOrchestrator;
  botSdlcOrchestrator?: BotSdlcOrchestrator;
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

    const parentConversationId = c.req.query('parentConversationId') || undefined;
    const parentMessageId = c.req.query('parentMessageId') || undefined;
    const includeArchived = c.req.query('includeArchived') === 'true';

    const conversations = await options.storage.repos.conversations.list(workspaceId, {
      kind,
      parentConversationId,
      parentMessageId,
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

    let responderBotId =
      body.data.defaultResponderBotId !== undefined
        ? body.data.defaultResponderBotId
        : (body.data.botId ?? null);

    let title = body.data.title;
    const memberBotIdSet = new Set<string>(body.data.memberBotIds ?? []);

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
      memberBotIdSet.add(bot.id);
    } else if (body.data.kind === 'thread') {
      if (!body.data.parentConversationId) {
        return c.json({ error: 'parentConversationId is required for thread' }, 400);
      }
      const parentConv = await options.storage.repos.conversations.getById(
        body.data.parentConversationId,
      );
      if (!parentConv || parentConv.workspaceId !== workspaceId) {
        return c.json({ error: 'Parent conversation not found' }, 404);
      }

      if (body.data.parentMessageId) {
        const parentMsg = await options.storage.repos.messages.getById(
          body.data.parentMessageId,
        );
        if (!parentMsg || parentMsg.conversationId !== parentConv.id) {
          return c.json({ error: 'Parent message not found in parent conversation' }, 404);
        }

        // Reuse existing active thread for this parent message if one already exists
        const existingThreads = await options.storage.repos.conversations.list(workspaceId, {
          kind: 'thread',
          parentConversationId: parentConv.id,
          parentMessageId: parentMsg.id,
        });
        if (existingThreads[0]) {
          return c.json(existingThreads[0], 200);
        }

        if (!title) {
          const excerpt = parentMsg.contentMd.replace(/\s+/g, ' ').trim().slice(0, 60);
          title = excerpt || `Thread in ${parentConv.title}`;
        }
        if (!responderBotId && parentMsg.actor.kind === 'bot') {
          responderBotId = parentMsg.actor.id;
        }
      }

      if (!title) {
        title = `Thread in ${parentConv.title}`;
      }
      if (!responderBotId && parentConv.defaultResponderBotId) {
        responderBotId = parentConv.defaultResponderBotId;
      }

      // Inherit Bot members from parent conversation if none explicitly provided
      if (memberBotIdSet.size === 0) {
        const parentMembers = await options.storage.repos.conversations.listMembers(
          parentConv.id,
        );
        for (const m of parentMembers) {
          if (m.actorKind === 'bot') {
            memberBotIdSet.add(m.actorId);
          }
        }
      }
    } else if (!title) {
      return c.json({ error: 'title is required for channel' }, 400);
    }

    if (responderBotId) {
      const bot = await options.storage.repos.bots.getById(responderBotId);
      if (!bot || bot.workspaceId !== workspaceId) {
        return c.json({ error: 'Responder Bot not found' }, 400);
      }
      memberBotIdSet.add(responderBotId);
    }

    // Validate all requested member Bots exist in this workspace
    for (const botId of memberBotIdSet) {
      const bot = await options.storage.repos.bots.getById(botId);
      if (!bot || bot.workspaceId !== workspaceId) {
        return c.json({ error: `Member Bot not found: ${botId}` }, 400);
      }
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

    for (const botId of memberBotIdSet) {
      await options.storage.repos.conversations.addMember({
        conversationId: saved.id,
        actorKind: 'bot',
        actorId: botId,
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

    if (body.data.memberBotIds !== undefined) {
      const desiredIds = new Set(body.data.memberBotIds);
      const effectiveDefault =
        body.data.defaultResponderBotId !== undefined
          ? body.data.defaultResponderBotId
          : existing.defaultResponderBotId;
      if (effectiveDefault) {
        desiredIds.add(effectiveDefault);
      }

      for (const botId of desiredIds) {
        const bot = await options.storage.repos.bots.getById(botId);
        if (!bot || bot.workspaceId !== workspaceId) {
          return c.json({ error: `Member Bot not found: ${botId}` }, 400);
        }
      }

      const currentMembers = await options.storage.repos.conversations.listMembers(existing.id);
      const currentBotIds = new Set(
        currentMembers.filter((m) => m.actorKind === 'bot').map((m) => m.actorId),
      );
      const now = new Date().toISOString();

      for (const botId of desiredIds) {
        if (!currentBotIds.has(botId)) {
          await options.storage.repos.conversations.addMember({
            conversationId: existing.id,
            actorKind: 'bot',
            actorId: botId,
            role: 'member',
            joinedAt: now,
          });
        }
      }
      for (const botId of currentBotIds) {
        if (!desiredIds.has(botId)) {
          await options.storage.repos.conversations.removeMember(existing.id, {
            kind: 'bot',
            id: botId,
          });
        }
      }
    } else if (body.data.defaultResponderBotId) {
      await options.storage.repos.conversations.addMember({
        conversationId: existing.id,
        actorKind: 'bot',
        actorId: body.data.defaultResponderBotId,
        role: 'member',
        joinedAt: new Date().toISOString(),
      });
    }

    const updated: Conversation = {
      ...existing,
      title: body.data.title ?? existing.title,
      topic: body.data.topic ?? existing.topic,
      defaultResponderBotId:
        body.data.defaultResponderBotId !== undefined
          ? body.data.defaultResponderBotId
          : existing.defaultResponderBotId,
      selectedProviderProfileId:
        body.data.selectedProviderProfileId !== undefined
          ? normalizeSelectionId(body.data.selectedProviderProfileId)
          : (existing.selectedProviderProfileId ?? null),
      selectedModelId:
        body.data.selectedModelId !== undefined
          ? normalizeSelectionId(body.data.selectedModelId)
          : (existing.selectedModelId ?? null),
      selectedReasoningLevel:
        body.data.selectedReasoningLevel !== undefined
          ? normalizeSelectionId(body.data.selectedReasoningLevel)
          : (existing.selectedReasoningLevel ?? null),
      archivedAt:
        body.data.archivedAt !== undefined
          ? body.data.archivedAt
          : existing.archivedAt,
      updatedAt: new Date().toISOString(),
    };

    const saved = await options.storage.repos.conversations.upsert(updated);
    return c.json(saved);
  });

  router.delete('/:id/checklist', async (c) => {
    const ctx = c.get('requestContext');
    if ((ctx.actor.kind as string) !== 'human') {
      return c.json(
        { error: 'Only humans can dismiss a checklist', code: 'FORBIDDEN' },
        403,
      );
    }
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    const id = c.req.param('id');
    const result = await options.orchestrator.dismissChecklist(workspaceId, id);
    switch (result.status) {
      case 'not_found':
        return c.json({ error: 'Conversation not found', code: 'NOT_FOUND' }, 404);
      case 'turn_running':
        return c.json(
          {
            error: 'Cannot dismiss checklist while a turn is running',
            code: 'TURN_RUNNING',
          },
          409,
        );
      case 'ok':
        return c.json({ conversationId: id, checklist: null }, 200);
    }
  });

  router.delete('/:id', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const result = await options.storage.repos.conversations.deleteChannel(workspaceId, c.req.param('id'));
    switch (result.status) {
      case 'not_found':
        return c.json({ error: 'Channel not found' }, 404);
      case 'not_channel':
        return c.json({ error: 'Only Channels can be deleted here' }, 400);
      case 'busy':
        return c.json({ error: 'A Bot is still working in this Channel or one of its Threads. Stop or wait for the turn, then try again.' }, 409);
      case 'deleted':
        await options.orchestrator.closeSessionsForDeletedChannel(workspaceId, result.conversationIds);
        return c.json({ conversationIds: result.conversationIds });
    }
  });

  router.get('/:id/members', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }
    const members = await options.storage.repos.conversations.listMembers(conv.id);
    return c.json({ conversationId: conv.id, members });
  });

  router.post('/:id/members', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }

    const body = await parseJsonBody(c, AddConversationMemberInputSchema);
    if (!body.ok) return body.response;

    const bot = await options.storage.repos.bots.getById(body.data.botId);
    if (!bot || bot.workspaceId !== workspaceId) {
      return c.json({ error: 'Bot not found' }, 404);
    }

    await options.storage.repos.conversations.addMember({
      conversationId: conv.id,
      actorKind: 'bot',
      actorId: bot.id,
      role: body.data.role,
      joinedAt: new Date().toISOString(),
    });

    const members = await options.storage.repos.conversations.listMembers(conv.id);
    return c.json({ conversationId: conv.id, members }, 201);
  });

  router.delete('/:id/members/:botId', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }
    if (conv.kind === 'direct_chat') {
      return c.json({ error: 'Cannot remove Bot from Direct Chat' }, 400);
    }

    const botId = c.req.param('botId');
    await options.storage.repos.conversations.removeMember(conv.id, {
      kind: 'bot',
      id: botId,
    });

    if (conv.defaultResponderBotId === botId) {
      await options.storage.repos.conversations.upsert({
        ...conv,
        defaultResponderBotId: null,
        updatedAt: new Date().toISOString(),
      });
    }

    const members = await options.storage.repos.conversations.listMembers(conv.id);
    return c.json({ conversationId: conv.id, members });
  });

  router.get('/:id/queue', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }
    const queue = options.orchestrator.listQueuedTurns(conv.id);
    return c.json({ queue });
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

    const result = await options.orchestrator.sendHumanMessage({
      workspaceId: conv.workspaceId,
      actorId: ctx.actor.id,
      conversation: conv,
      contentMd: body.data.contentMd,
      providerProfileId: body.data.providerProfileId,
      model: body.data.model,
      reasoningLevel: body.data.reasoningLevel,
      mode: body.data.mode,
      referencedCodeSessionIds: body.data.referencedCodeSessionIds,
      attachmentIds: body.data.attachmentIds,
    });

    return c.json(result, 201);
  });

  router.post('/:id/rotate-session', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }

    let botId: string | undefined;
    let skipDistillation: boolean | undefined;
    const rawText = await c.req.text();
    if (rawText.trim().length > 0) {
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(rawText);
      } catch {
        return c.json({ error: 'Invalid JSON request body' }, 400);
      }
      const parsed = RotateConversationSessionInputSchema.safeParse(rawJson);
      if (!parsed.success) {
        return c.json({ error: 'Validation failed', details: parsed.error.issues }, 400);
      }
      botId = parsed.data.botId;
      skipDistillation = parsed.data.skipDistillation;
    }

    try {
      const result = await options.orchestrator.rotateConversationSession({
        workspaceId,
        conversation: conv,
        botId,
        skipDistillation,
      });
      return c.json(result, 200);
    } catch (err) {
      const statusCode =
        (err as { statusCode?: number; status?: number }).statusCode ??
        (err as { statusCode?: number; status?: number }).status;
      const message = err instanceof Error ? err.message : String(err);
      if (statusCode === 409) {
        return c.json({ error: message }, 409);
      }
      if (statusCode === 404) {
        return c.json({ error: message }, 404);
      }
      if (statusCode === 400) {
        return c.json({ error: message }, 400);
      }
      throw err;
    }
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

  router.post('/:id/turns/:turnId/steer', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }

    const turnId = c.req.param('turnId');
    const steered = await options.orchestrator.steerQueuedTurn(conv.id, turnId);
    if (!steered) {
      return c.json({ error: 'Queued turn not found' }, 404);
    }
    return c.json({ ok: true, turnId });
  });

  router.post('/:id/turns/:turnId/resume', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }

    let mode: 'resume' | 'retry' = 'resume';
    let requestedProfileId: string | undefined;
    let requestedModel: string | undefined;
    let requestedReasoningLevel: string | undefined;
    const rawText = await c.req.text();
    if (rawText.trim().length > 0) {
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(rawText);
      } catch {
        return c.json({ error: 'Invalid JSON request body' }, 400);
      }
      const parsed = ResumeTurnInputSchema.safeParse(rawJson);
      if (!parsed.success) {
        return c.json({ error: 'Validation failed', details: parsed.error.issues }, 400);
      }
      mode = parsed.data.mode;
      requestedProfileId = parsed.data.providerProfileId;
      requestedModel = parsed.data.model;
      requestedReasoningLevel = parsed.data.reasoningLevel;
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

    const profileId =
      requestedProfileId ?? target.providerProfileId ?? bot.defaultProviderProfileId;
    const profile = await options.storage.repos.providerProfiles.getById(profileId);
    if (!profile || profile.workspaceId !== workspaceId) {
      return c.json({ error: 'Provider Profile not found' }, 400);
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
      model: requestedModel ?? target.model ?? undefined,
      reasoningLevel: requestedReasoningLevel ?? target.reasoningLevel ?? undefined,
      mode,
    });

    return c.json({ ok: true, mode, ...resumed });
  });

  router.post('/:id/traces/:traceId/continue', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }

    let additionalHops: number | undefined;
    const rawText = await c.req.text();
    if (rawText.trim().length > 0) {
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(rawText);
      } catch {
        return c.json({ error: 'Invalid JSON request body' }, 400);
      }
      const parsed = ContinueTraceInputSchema.safeParse(rawJson);
      if (!parsed.success) {
        return c.json({ error: 'Validation failed', details: parsed.error.issues }, 400);
      }
      additionalHops = parsed.data.additionalHops;
    }

    const traceId = c.req.param('traceId');
    const result = await options.orchestrator.continueTrace(
      conv.id,
      traceId,
      additionalHops,
    );
    if (!result) {
      return c.json({ error: 'Paused trace not found for conversation' }, 404);
    }

    return c.json({
      ok: true,
      traceId,
      ...result,
    });
  });

  router.post('/:id/traces/:traceId/stop', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }

    const traceId = c.req.param('traceId');
    options.orchestrator.stopTrace(conv.id, traceId);
    return c.json({ ok: true, traceId });
  });

  router.get('/:id/bot-cycles', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }
    const pausedCycles = options.botSdlcOrchestrator
      ? await options.botSdlcOrchestrator.listPausedCycles(workspaceId, conv.id)
      : [];
    return c.json({ pausedCycles });
  });

  router.post('/:id/bot-cycles/:botId/continue', async (c) => {
    const ctx = c.get('requestContext');
    if (ctx.actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may resume autonomous Bot cycles' }, 403);
    }
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }
    const bot = await options.storage.repos.bots.getById(c.req.param('botId'));
    if (!bot || bot.workspaceId !== workspaceId) {
      return c.json({ error: 'Bot not found' }, 404);
    }
    if (!options.botSdlcOrchestrator) {
      return c.json({ ok: true, deliveredCount: 0 });
    }
    const result = await options.botSdlcOrchestrator.continueCycle(workspaceId, conv.id, bot.id);
    return c.json(result);
  });

  router.post('/:id/bot-cycles/:botId/dismiss', async (c) => {
    const ctx = c.get('requestContext');
    if (ctx.actor.kind !== 'human') {
      return c.json({ error: 'Only human actors may dismiss autonomous Bot cycles' }, 403);
    }
    const workspaceId = await resolveWorkspaceId(ctx.workspaceId);
    const conv = await options.storage.repos.conversations.getById(c.req.param('id'));
    if (!conv || conv.workspaceId !== workspaceId) {
      return c.json({ error: 'Conversation not found' }, 404);
    }
    const bot = await options.storage.repos.bots.getById(c.req.param('botId'));
    if (!bot || bot.workspaceId !== workspaceId) {
      return c.json({ error: 'Bot not found' }, 404);
    }
    if (!options.botSdlcOrchestrator) {
      return c.json({ ok: true, dismissedCount: 0 });
    }
    const result = await options.botSdlcOrchestrator.dismissCycle(workspaceId, conv.id, bot.id);
    return c.json(result);
  });

  return router;
}
