import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  CodeMessage,
  Conversation,
  CreateCodeSessionResponse,
  Message,
  RegisterProjectResponse,
  SendMessageResponse,
} from '../packages/contracts/src/index.ts';
import { liveApi, type LiveDaemon } from './boot.ts';
import { initTempGitRepo } from './git.ts';
import {
  countToolCalls,
  oracleChannelMention,
  oracleCodeSessionEdit,
  oracleDirectChatRead,
  oracleDirectChatWrite,
  pickProviderMessage,
} from './oracles.ts';
import {
  BOT_SLUG,
  FACT_TOKEN,
  type OracleMessage,
  type ScorecardTaskId,
  type TaskScore,
} from './types.ts';
import { isTerminalTurnEvent, waitForWsEvent } from './ws.ts';

function toOracleMessage(message: Message | CodeMessage): OracleMessage {
  if ('authorKind' in message) {
    return {
      status: message.status,
      contentMd: message.contentMd,
      blocks: message.blocks,
      authorKind: message.authorKind,
    };
  }
  return {
    status: message.status,
    contentMd: message.contentMd,
    blocks: message.blocks,
    actorKind: message.actor.kind,
    providerProfileId: message.providerProfileId,
    model: message.model ?? null,
  };
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function waitForTurn(
  live: LiveDaemon,
  turnId: string,
  surface: 'conversation' | 'code_session',
  timeoutMs: number,
  cancel: () => Promise<void>,
): Promise<{ eventType: string; timedOut: boolean }> {
  try {
    const event = await waitForWsEvent(
      live.events,
      (candidate) => isTerminalTurnEvent(candidate, turnId, surface),
      timeoutMs,
    );
    return { eventType: event.type, timedOut: false };
  } catch (error) {
    await cancel();
    return {
      eventType: error instanceof Error ? error.message : 'timeout',
      timedOut: true,
    };
  }
}

function scoreFromMessage(input: {
  id: ScorecardTaskId;
  success: boolean;
  wallClockMs: number;
  live: LiveDaemon;
  message: OracleMessage | undefined;
  error?: string;
}): TaskScore {
  return {
    id: input.id,
    success: input.success,
    wallClockMs: input.wallClockMs,
    toolCallCount: countToolCalls(input.message?.blocks),
    driverId: input.live.profile.driverId,
    providerProfileId: input.message?.providerProfileId ?? input.live.profile.id,
    model: input.message?.model ?? input.live.profile.defaultModel,
    skipped: false,
    ...(input.error ? { error: input.error } : {}),
  };
}

export async function runDirectChatWrite(live: LiveDaemon, timeoutMs: number): Promise<TaskScore> {
  const outPath = path.join(live.workspaceRoot, 'bots', BOT_SLUG, 'scorecard-out.txt');
  await fs.rm(outPath, { force: true });
  const started = Date.now();
  const send = await liveApi<SendMessageResponse>(
    live,
    'POST',
    `/api/v1/conversations/${live.directChat.id}/messages`,
    {
      contentMd: `Write exactly scorecard-ok to scorecard-out.txt in your Bot home, then reply done.`,
    },
  );
  const turnId = send.data.turnId ?? send.data.turns?.[0]?.turnId;
  if (send.status !== 201 || !turnId) {
    return scoreFromMessage({
      id: 'direct-chat-write',
      success: false,
      wallClockMs: Date.now() - started,
      live,
      message: undefined,
      error: `Direct Chat write send failed (${send.status})`,
    });
  }

  const waited = await waitForTurn(live, turnId, 'conversation', timeoutMs, async () => {
    await liveApi(
      live,
      'POST',
      `/api/v1/conversations/${live.directChat.id}/turns/${turnId}/cancel`,
    );
  });
  const wallClockMs = Date.now() - started;
  const listed = await liveApi<{ messages: Message[] }>(
    live,
    'GET',
    `/api/v1/conversations/${live.directChat.id}/messages?limit=50`,
  );
  const provider = pickProviderMessage(listed.data.messages.map(toOracleMessage));
  const fileContents = await readOptionalFile(outPath);
  const success =
    !waited.timedOut &&
    waited.eventType === 'turn.completed' &&
    oracleDirectChatWrite({ fileContents, providerMessage: provider });
  return scoreFromMessage({
    id: 'direct-chat-write',
    success,
    wallClockMs,
    live,
    message: provider,
    ...(success ? {} : { error: waited.timedOut ? 'timeout' : 'oracle failed' }),
  });
}

export async function runDirectChatRead(live: LiveDaemon, timeoutMs: number): Promise<TaskScore> {
  const factPath = path.join(live.workspaceRoot, 'bots', BOT_SLUG, 'scorecard-fact.txt');
  await fs.writeFile(factPath, `FACT=${FACT_TOKEN}\n`, 'utf8');
  const started = Date.now();
  const send = await liveApi<SendMessageResponse>(
    live,
    'POST',
    `/api/v1/conversations/${live.directChat.id}/messages`,
    {
      contentMd: 'Read scorecard-fact.txt in your Bot home and reply with only the fact token.',
    },
  );
  const turnId = send.data.turnId ?? send.data.turns?.[0]?.turnId;
  if (send.status !== 201 || !turnId) {
    return scoreFromMessage({
      id: 'direct-chat-read',
      success: false,
      wallClockMs: Date.now() - started,
      live,
      message: undefined,
      error: `Direct Chat read send failed (${send.status})`,
    });
  }

  const waited = await waitForTurn(live, turnId, 'conversation', timeoutMs, async () => {
    await liveApi(
      live,
      'POST',
      `/api/v1/conversations/${live.directChat.id}/turns/${turnId}/cancel`,
    );
  });
  const wallClockMs = Date.now() - started;
  const listed = await liveApi<{ messages: Message[] }>(
    live,
    'GET',
    `/api/v1/conversations/${live.directChat.id}/messages?limit=50`,
  );
  const turnMessages = listed.data.messages.filter((message) => message.turnId === turnId);
  const provider = pickProviderMessage(turnMessages.map(toOracleMessage));
  const success =
    !waited.timedOut &&
    waited.eventType === 'turn.completed' &&
    oracleDirectChatRead({ providerMessage: provider });
  return scoreFromMessage({
    id: 'direct-chat-read',
    success,
    wallClockMs,
    live,
    message: provider,
    ...(success ? {} : { error: waited.timedOut ? 'timeout' : 'oracle failed' }),
  });
}

export async function runChannelMention(live: LiveDaemon, timeoutMs: number): Promise<TaskScore> {
  const channelRes = await liveApi<Conversation>(live, 'POST', '/api/v1/conversations', {
    kind: 'channel',
    title: 'scorecard',
    memberBotIds: [live.bot.id],
  });
  if (channelRes.status !== 201) {
    return scoreFromMessage({
      id: 'channel-mention',
      success: false,
      wallClockMs: 0,
      live,
      message: undefined,
      error: `Channel create failed (${channelRes.status})`,
    });
  }

  const started = Date.now();
  const send = await liveApi<SendMessageResponse>(
    live,
    'POST',
    `/api/v1/conversations/${channelRes.data.id}/messages`,
    { contentMd: `@${BOT_SLUG} reply with the single word pong` },
  );
  const turnId = send.data.turnId ?? send.data.turns?.[0]?.turnId;
  if (send.status !== 201 || !turnId) {
    return scoreFromMessage({
      id: 'channel-mention',
      success: false,
      wallClockMs: Date.now() - started,
      live,
      message: undefined,
      error: `Channel mention send failed (${send.status})`,
    });
  }

  const waited = await waitForTurn(live, turnId, 'conversation', timeoutMs, async () => {
    await liveApi(
      live,
      'POST',
      `/api/v1/conversations/${channelRes.data.id}/turns/${turnId}/cancel`,
    );
  });
  const wallClockMs = Date.now() - started;
  const listed = await liveApi<{ messages: Message[] }>(
    live,
    'GET',
    `/api/v1/conversations/${channelRes.data.id}/messages?limit=50`,
  );
  const messages = listed.data.messages.map(toOracleMessage);
  const provider = pickProviderMessage(messages);
  const success =
    !waited.timedOut && waited.eventType === 'turn.completed' && oracleChannelMention({ messages });
  return scoreFromMessage({
    id: 'channel-mention',
    success,
    wallClockMs,
    live,
    message: provider,
    ...(success ? {} : { error: waited.timedOut ? 'timeout' : 'oracle failed' }),
  });
}

export async function runCodeSessionEdit(live: LiveDaemon, timeoutMs: number): Promise<TaskScore> {
  const repoPath = await initTempGitRepo(live.tmpDir, 'scorecard-repo', {
    'answer.txt': 'wrong\n',
  });
  const project = await liveApi<RegisterProjectResponse>(live, 'POST', '/api/v1/projects', {
    path: repoPath,
    name: 'Scorecard Repo',
  });
  if (project.status !== 201) {
    return scoreFromMessage({
      id: 'code-session-edit',
      success: false,
      wallClockMs: 0,
      live,
      message: undefined,
      error: `Project register failed (${project.status})`,
    });
  }

  const started = Date.now();
  const created = await liveApi<CreateCodeSessionResponse>(live, 'POST', '/api/v1/code-sessions', {
    projectId: project.data.project.id,
    providerProfileId: live.profile.id,
    autonomyPolicy: 'code_loose',
    prompt: 'Make answer.txt contain exactly right. Change only that file.',
  });
  if (created.status !== 201) {
    return scoreFromMessage({
      id: 'code-session-edit',
      success: false,
      wallClockMs: Date.now() - started,
      live,
      message: undefined,
      error: `Code Session create failed (${created.status})`,
    });
  }

  const turnId = created.data.turnId;
  const sessionId = created.data.codeSession.id;
  const worktreePath = created.data.mounts[0]?.worktree.path;
  const waited = await waitForTurn(live, turnId, 'code_session', timeoutMs, async () => {
    await liveApi(live, 'POST', `/api/v1/code-sessions/${sessionId}/stop`);
  });
  const wallClockMs = Date.now() - started;
  const listed = await liveApi<{ messages: CodeMessage[] }>(
    live,
    'GET',
    `/api/v1/code-sessions/${sessionId}/messages?limit=50`,
  );
  const provider = pickProviderMessage(listed.data.messages.map(toOracleMessage));
  const fileContents = worktreePath
    ? await readOptionalFile(path.join(worktreePath, 'answer.txt'))
    : null;
  const success =
    !waited.timedOut &&
    waited.eventType === 'code_session.turn_completed' &&
    oracleCodeSessionEdit({ fileContents, providerMessage: provider });
  return scoreFromMessage({
    id: 'code-session-edit',
    success,
    wallClockMs,
    live,
    message: provider,
    ...(success ? {} : { error: waited.timedOut ? 'timeout' : 'oracle failed' }),
  });
}
