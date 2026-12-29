import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type {
  Bot,
  Conversation,
  Message,
  ProviderProfile,
  WsEventEnvelope,
} from '@singularity/contracts';
import {
  promptContentToText,
  type AcpSessionHandle,
  type DetectionResult,
  type PromptContentBlock,
  type ProviderDriver,
  type SpawnSessionParams,
} from '@singularity/acp';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { LocalTokenAuthStrategy } from './auth.js';
import type { ProviderRuntimeAdapter } from './routes/providers.js';
import { startDaemonServer, type RunningDaemon } from './server.js';

function createScriptedDriver(opts: {
  id?: string;
  onSpawn?: (params: SpawnSessionParams) => void;
  onPrompt: (
    text: string,
    params: SpawnSessionParams,
    turnId: string,
    cancelSignal: { cancelled: boolean; onCancel: (cb: () => void) => void },
  ) => Promise<void>;
}): ProviderDriver {
  const id = opts.id ?? 'mock-collab';
  let sessionCounter = 0;

  return {
    id,
    displayName: 'Mock Collab Driver',
    transport: 'acp-stdio',
    async detectInstallation(): Promise<DetectionResult> {
      return { driverId: id, installed: true, binaryPath: '/bin/mock', version: '1.0.0' };
    },
    async checkAuth() {
      return 'authenticated';
    },
    buildAuthFlow() {
      return { kind: 'acp-authenticate' };
    },
    async spawnSession(params: SpawnSessionParams): Promise<AcpSessionHandle> {
      opts.onSpawn?.(params);
      sessionCounter += 1;
      const acpSessionId = `acp_${id}_${sessionCounter}`;
      let cancelCbs: Array<() => void> = [];
      const cancelSignal = {
        cancelled: false,
        onCancel(cb: () => void) {
          cancelCbs.push(cb);
        },
      };

      return {
        acpSessionId,
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'append',
          supportsMcpStdio: true,
          supportsMcpHttp: true,
          supportsMultimodal: false,
          supportsModelSelection: false,
          supportsPermissionRequests: true,
        },
        async prompt(content: string | PromptContentBlock[], turnId?: string) {
          cancelSignal.cancelled = false;
          cancelCbs = [];
          await opts.onPrompt(promptContentToText(content), params, turnId ?? 'turn', cancelSignal);
        },
        async cancel() {
          cancelSignal.cancelled = true;
          for (const cb of cancelCbs) cb();
        },
        async close() {},
      };
    },
    async resumeSession(params) {
      return this.spawnSession(params);
    },
  };
}

function createRuntime(...drivers: ProviderDriver[]): ProviderRuntimeAdapter {
  return {
    listDrivers: () => drivers,
    getDriver: (id) => drivers.find((d) => d.id === id),
  };
}

async function connectWs(
  url: string,
  token: string,
): Promise<{ ws: WebSocket; events: WsEventEnvelope[] }> {
  const events: WsEventEnvelope[] = [];
  const ws = new WebSocket(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  ws.on('message', (data) => {
    const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
    if (typeof parsed.seq === 'number') {
      events.push(parsed as unknown as WsEventEnvelope);
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, events };
}

function waitForWsEvent(
  events: WsEventEnvelope[],
  predicate: (e: WsEventEnvelope) => boolean,
  timeoutMs = 4000,
): Promise<WsEventEnvelope> {
  const existing = events.find(predicate);
  if (existing) return Promise.resolve(existing);

  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const match = events.find(predicate);
      if (match) {
        clearInterval(timer);
        resolve(match);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(
          new Error(
            `Timed out waiting for WS event; got: ${events.map((e) => e.type).join(', ')}`,
          ),
        );
      }
    }, 15);
  });
}

describe('Phase 2 Multi-Bot Collaboration, Harness MCP, Loop Guard & Workspace Files', () => {
  let storage: StorageProvider;
  let tempDir: string;
  let daemon: RunningDaemon | null = null;
  const token = 'phase2-test-token-0123456789abcdef0123456789abcdef';
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  beforeEach(async () => {
    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-p2-test-'));
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = null;
    }
    await storage.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function setupWorkspaceAndBots(
    driver: ProviderDriver,
    opts?: { maxAutonomousHops?: number },
  ): Promise<{
    wsRoot: string;
    profile: ProviderProfile;
    alpha: Bot;
    beta: Bot;
    gamma: Bot;
  }> {
    daemon = await startDaemonServer({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime: createRuntime(driver),
      appInternalRoot: path.join(tempDir, '.singularity'),
    });

    const wsRoot = path.join(tempDir, 'Singularity');
    await fetch(`${daemon.url}/api/v1/system/initialize`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Phase 2 WS', rootPath: wsRoot }),
    });

    if (opts?.maxAutonomousHops !== undefined) {
      await fetch(`${daemon.url}/api/v1/system/settings`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ maxAutonomousHops: opts.maxAutonomousHops }),
      });
    }

    const profile = (await (
      await fetch(`${daemon.url}/api/v1/providers/profiles`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ driverId: driver.id, name: 'Collab Profile' }),
      })
    ).json()) as ProviderProfile;

    const running = daemon;
    const createBot = async (slug: string, name: string, description: string) =>
      (await (
        await fetch(`${running.url}/api/v1/bots`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            slug,
            name,
            description,
            avatar: { kind: 'emoji', value: '🤖' },
            defaultProviderProfileId: profile.id,
          }),
        })
      ).json()) as Bot;

    const alpha = await createBot('alpha', 'Alpha', 'Research specialist');
    const beta = await createBot('beta', 'Beta', 'Code specialist');
    const gamma = await createBot('gamma', 'Gamma', 'External reviewer');

    return { wsRoot, profile, alpha, beta, gamma };
  }

  it('enforces Channel addressing rules, runs mentioned Bots in parallel, supports Threads, and allows queued-turn Steer', async () => {
    let concurrentActive = 0;
    let maxConcurrent = 0;
    const spawnedMcpServers: Array<SpawnSessionParams['mcpServers']> = [];

    const driver = createScriptedDriver({
      onSpawn(params) {
        spawnedMcpServers.push(params.mcpServers);
      },
      async onPrompt(text, params, turnId, cancelSignal) {
        concurrentActive += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrentActive);
        try {
          if (text.includes('HOLD_TURN')) {
            params.onEvent?.({ type: 'message.delta', turnId, delta: 'Working... ' });
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 600);
              cancelSignal.onCancel(() => {
                clearTimeout(timer);
                resolve();
              });
            });
            if (cancelSignal.cancelled) return;
          } else {
            await new Promise((r) => setTimeout(r, 60));
          }
          params.onEvent?.({
            type: 'message.delta',
            turnId,
            delta: `Reply from ${params.botId}: ${text.replace(/@/g, '')}`,
          });
        } finally {
          concurrentActive -= 1;
        }
      },
    });

    const { alpha, beta, gamma } = await setupWorkspaceAndBots(driver);
    const wsUrl = daemon!.url.replace('http://', 'ws://') + '/api/v1/ws';
    const { ws, events } = await connectWs(wsUrl, token);

    // 1. Create a multi-bot Channel with alpha and beta (gamma is NOT a member)
    const chanRes = await fetch(`${daemon!.url}/api/v1/conversations`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        kind: 'channel',
        title: 'launch',
        topic: 'Launch prep',
        memberBotIds: [alpha.id, beta.id],
      }),
    });
    expect(chanRes.status).toBe(201);
    const channel = (await chanRes.json()) as Conversation;

    // 2. Posting without a mention and without defaultResponderBotId wakes 0 Bots
    const noteRes = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${channel.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: 'Just taking notes here.' }),
      })
    ).json()) as { userMessage: Message; turns: unknown[] };
    expect(noteRes.turns).toHaveLength(0);

    // 3. Mentioning non-member @gamma wakes 0 Bots; mentioning `@alpha` in code block wakes 0 Bots
    const nonMemberRes = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${channel.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: 'Ping @gamma and `@alpha`' }),
      })
    ).json()) as { turns: unknown[] };
    expect(nonMemberRes.turns).toHaveLength(0);

    // 4. Mentioning @all wakes BOTH alpha and beta in parallel!
    const allRes = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${channel.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: '@all status check' }),
      })
    ).json()) as { turns: Array<{ turnId: string; botId: string }> };
    expect(allRes.turns).toHaveLength(2);

    for (const t of allRes.turns) {
      await waitForWsEvent(
        events,
        (e) =>
          e.type === 'turn.completed' &&
          (e.payload as { turnId: string }).turnId === t.turnId,
      );
    }
    expect(maxConcurrent).toBeGreaterThanOrEqual(2);
    // Verify built-in singularity-harness MCP server was injected into Bot sessions
    expect(
      spawnedMcpServers.some((list) =>
        list.some((s) => s.name === 'singularity-harness' && s.transport === 'http'),
      ),
    ).toBe(true);

    // 5. Same-Bot queueing + Steer/Interrupt on queued turn
    const holdRes = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${channel.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: '@alpha HOLD_TURN' }),
      })
    ).json()) as { turnId: string; queued: boolean };
    expect(holdRes.queued).toBe(false);

    const queuedRes = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${channel.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: '@alpha Urgent redirect!', mode: 'queue' }),
      })
    ).json()) as { turnId: string; queued: boolean };
    expect(queuedRes.queued).toBe(true);

    // Queue endpoint exposes the queued turn
    const queueList = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${channel.id}/queue`, {
        headers: authHeaders,
      })
    ).json()) as { queue: Array<{ turnId: string }> };
    expect(queueList.queue.some((q) => q.turnId === queuedRes.turnId)).toBe(true);

    // Steer the queued turn -> cancels HOLD_TURN and runs urgent redirect immediately
    const steerRes = await fetch(
      `${daemon!.url}/api/v1/conversations/${channel.id}/turns/${queuedRes.turnId}/steer`,
      { method: 'POST', headers: authHeaders },
    );
    expect(steerRes.status).toBe(200);

    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.interrupted' &&
        (e.payload as { turnId: string }).turnId === holdRes.turnId,
    );
    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId: string }).turnId === queuedRes.turnId,
    );

    // 6. Threads: branch off a message, inherit members, follow-up addresses last active Bot
    const threadRes = await fetch(`${daemon!.url}/api/v1/conversations`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        kind: 'thread',
        parentConversationId: channel.id,
        parentMessageId: noteRes.userMessage.id,
        title: 'Notes thread',
      }),
    });
    expect(threadRes.status).toBe(201);
    const thread = (await threadRes.json()) as Conversation;

    const t1 = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${thread.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: '@beta analyze this' }),
      })
    ).json()) as { turns: Array<{ turnId: string; botId: string }> };
    expect(t1.turns.map((t) => t.botId)).toEqual([beta.id]);
    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId: string }).turnId === t1.turns[0]!.turnId,
    );

    // Unmentioned follow-up in thread continues with last active Bot (@beta)
    const t2 = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${thread.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: 'Follow up without mention' }),
      })
    ).json()) as { turns: Array<{ turnId: string; botId: string }> };
    expect(t2.turns.map((t) => t.botId)).toEqual([beta.id]);
    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId: string }).turnId === t2.turns[0]!.turnId,
    );

    ws.close();
  });

  it('enforces traceId hop-budget loop guard on autonomous @botname chains and resumes via Continue', async () => {
    let pingPongCount = 0;

    const driver = createScriptedDriver({
      async onPrompt(_text, params, turnId) {
        pingPongCount += 1;
        // Alternate pinging each other up to 6 turns total so we can observe pause & resume
        const isAlpha = params.cwd.endsWith('/alpha');
        const reply =
          pingPongCount < 5
            ? isAlpha
              ? `Alpha hop ${pingPongCount} handing off to @beta`
              : `Beta hop ${pingPongCount} handing off to @alpha`
            : `Final done at ${pingPongCount}`;

        params.onEvent?.({
          type: 'message.delta',
          turnId,
          delta: reply,
        });
      },
    });

    // Set maxAutonomousHops = 2 so:
    // human -> alpha (hop 0) -> beta (hop 1) -> alpha (hop 2 >= 2 -> PAUSED!)
    const { alpha, beta } = await setupWorkspaceAndBots(driver, { maxAutonomousHops: 2 });

    const channel = (await (
      await fetch(`${daemon!.url}/api/v1/conversations`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          kind: 'channel',
          title: 'pingpong',
          memberBotIds: [alpha.id, beta.id],
        }),
      })
    ).json()) as Conversation;

    const wsUrl = daemon!.url.replace('http://', 'ws://') + '/api/v1/ws';
    const { ws, events } = await connectWs(wsUrl, token);

    const startRes = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${channel.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: '@alpha start loop test' }),
      })
    ).json()) as { traceId: string };

    const pauseEv = await waitForWsEvent(
      events,
      (e) => e.type === 'trace.hop_limit_reached',
    );
    const pausePayload = pauseEv.payload as {
      traceId: string;
      hopCount: number;
      maxHops: number;
      fromBotSlug: string;
      targetBotSlug: string;
    };
    expect(pausePayload.traceId).toBe(startRes.traceId);
    expect(pausePayload.hopCount).toBe(2);
    expect(pausePayload.maxHops).toBe(2);
    expect(pausePayload.fromBotSlug).toBe('beta');
    expect(pausePayload.targetBotSlug).toBe('alpha');
    expect(pingPongCount).toBe(2);

    // Continue (+2 hops) -> resumes chain and finishes cleanly
    const contRes = await fetch(
      `${daemon!.url}/api/v1/conversations/${channel.id}/traces/${startRes.traceId}/continue`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ additionalHops: 4 }),
      },
    );
    expect(contRes.status).toBe(200);
    const contBody = (await contRes.json()) as {
      ok: boolean;
      newMaxHops: number;
      resumedCount: number;
    };
    expect(contBody.ok).toBe(true);
    expect(contBody.newMaxHops).toBe(6);
    expect(contBody.resumedCount).toBe(1);

    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' &&
        Boolean((e.payload as { message?: Message }).message?.contentMd.includes('Final done')),
    );
    expect(pingPongCount).toBe(5);

    ws.close();
  });

  it('serves built-in singularity-harness MCP tools (list_bots, delegate_to_bot, workspace_browse) and Workspace File Explorer API', async () => {
    let betaSpawnCount = 0;
    const betaPrompts: string[] = [];

    const driver = createScriptedDriver({
      onSpawn(params) {
        if (params.cwd.endsWith('/beta')) {
          betaSpawnCount += 1;
        }
      },
      async onPrompt(text, params, turnId) {
        const harnessCfg = params.mcpServers.find((m) => m.name === 'singularity-harness');

        // When alpha runs in Direct Chat, invoke delegate_to_bot via real HTTP MCP JSON-RPC!
        if (
          params.cwd.endsWith('/alpha') &&
          text.includes('DELEGATE_TEST') &&
          harnessCfg?.transport === 'http'
        ) {
          const authHeader = harnessCfg.headers.Authorization;

          // 1. tools/list
          const listRes = (await (
            await fetch(harnessCfg.url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: authHeader!,
              },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
            })
          ).json()) as { result: { tools: Array<{ name: string }> } };
          expect(listRes.result.tools.map((t) => t.name)).toEqual(
            expect.arrayContaining([
              'list_bots',
              'ping_bot',
              'delegate_to_bot',
              'workspace_browse',
              'read_text_file',
              'write_text_file',
            ]),
          );

          // 2. workspace_browse must exclude beta's private/ file!
          const browseRes = (await (
            await fetch(harnessCfg.url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: authHeader!,
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: { name: 'workspace_browse', arguments: { scope: 'all' } },
              }),
            })
          ).json()) as { result: { content: Array<{ text: string }> } };
          const browseData = JSON.parse(browseRes.result.content[0]!.text) as {
            entries: Array<{ path: string }>;
          };
          expect(browseData.entries.some((e) => e.path === 'shared/team.md')).toBe(true);
          expect(browseData.entries.some((e) => e.path.includes('bots/beta/private'))).toBe(
            false,
          );

          // 3. delegate_to_bot -> runs beta inside beta's Direct Chat and attaches inline Delegation Card block
          const delRes = (await (
            await fetch(harnessCfg.url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: authHeader!,
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: {
                  name: 'delegate_to_bot',
                  arguments: { botSlug: 'beta', task: 'Compute 2+2' },
                },
              }),
            })
          ).json()) as { result: { content: Array<{ text: string }> } };
          const delData = JSON.parse(delRes.result.content[0]!.text) as {
            status: string;
            summary: string;
            targetConversationId?: string;
            targetMessageId?: string;
          };
          expect(delData.targetConversationId).toBeTruthy();
          expect(delData.targetMessageId).toBeTruthy();
          params.onEvent?.({
            type: 'message.delta',
            turnId,
            delta: `Alpha received delegation (${delData.status}): ${delData.summary}`,
          });
          return;
        }

        // Beta responding in its Direct Chat (delegated subtask or follow-up)
        betaPrompts.push(text);
        params.onEvent?.({
          type: 'tool.started',
          turnId,
          callId: `calc_${betaPrompts.length}`,
          name: 'calculator',
        });
        params.onEvent?.({
          type: 'tool.completed',
          turnId,
          callId: `calc_${betaPrompts.length}`,
          status: 'completed',
          output: '4',
        });
        params.onEvent?.({
          type: 'message.delta',
          turnId,
          delta: text.includes('FOLLOW_UP')
            ? 'Beta remembers computing 2+2=4'
            : 'Beta result: 4',
        });
      },
    });

    const { wsRoot, alpha, beta } = await setupWorkspaceAndBots(driver);

    // Seed workspace files via /api/v1/files/write and check /tree and /read
    const writeTeam = await fetch(`${daemon!.url}/api/v1/files/write`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ path: 'shared/team.md', content: '# Team Doc' }),
    });
    expect(writeTeam.status).toBe(200);

    await fetch(`${daemon!.url}/api/v1/files/write`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ path: 'bots/beta/private/secret.md', content: 'beta-only' }),
    });

    // Traversal attack rejected with 403
    const escapeRes = await fetch(
      `${daemon!.url}/api/v1/files/read?path=${encodeURIComponent('../../etc/passwd')}`,
      { headers: authHeaders },
    );
    expect(escapeRes.status).toBe(403);

    // Tree endpoint lists shared/team.md and flags bots/beta/private as private
    const treeRes = await fetch(`${daemon!.url}/api/v1/files/tree`, {
      headers: authHeaders,
    });
    expect(treeRes.status).toBe(200);
    const treeData = (await treeRes.json()) as {
      rootPath: string;
      entries: Array<{ path: string; badge?: string }>;
    };
    expect(treeData.rootPath).toBe(wsRoot);
    expect(treeData.entries.some((e) => e.path === 'shared' && e.badge === 'shared')).toBe(
      true,
    );

    // Human can read beta/private/secret.md via Explorer API (with isPrivate = true)
    const readPriv = await fetch(
      `${daemon!.url}/api/v1/files/read?path=${encodeURIComponent('bots/beta/private/secret.md')}`,
      { headers: authHeaders },
    );
    expect(readPriv.status).toBe(200);
    const readPrivBody = (await readPriv.json()) as { content: string; isPrivate: boolean };
    expect(readPrivBody.content).toBe('beta-only');
    expect(readPrivBody.isPrivate).toBe(true);

    // Now test Direct Chat delegation flow
    const dm = (await (
      await fetch(`${daemon!.url}/api/v1/conversations`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ kind: 'direct_chat', botId: alpha.id }),
      })
    ).json()) as Conversation;

    const wsUrl = daemon!.url.replace('http://', 'ws://') + '/api/v1/ws';
    const { ws, events } = await connectWs(wsUrl, token);

    const sendRes = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${dm.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: 'DELEGATE_TEST please ask beta' }),
      })
    ).json()) as { assistantMessage: Message; turnId: string };

    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId: string }).turnId === sendRes.turnId,
    );

    const savedMsg = await storage.repos.messages.getById(sendRes.assistantMessage.id);
    expect(savedMsg?.contentMd).toContain('Alpha received delegation (completed): Beta result: 4');
    const delegationBlock = savedMsg?.blocks.find((b) => b.kind === 'delegation');
    expect(delegationBlock).toMatchObject({
      kind: 'delegation',
      targetBotSlug: 'beta',
      task: 'Compute 2+2',
      status: 'completed',
      summary: 'Beta result: 4',
    });
    expect(delegationBlock?.kind === 'delegation' && delegationBlock.targetConversationId).toBeTruthy();
    expect(delegationBlock?.kind === 'delegation' && delegationBlock.targetMessageId).toBeTruthy();

    // Verify beta's Direct Chat was created and contains BOTH the delegated task and beta's reply
    const betaDm = await storage.repos.conversations.findDirectChat(dm.workspaceId, beta.id);
    expect(betaDm).not.toBeNull();
    if (delegationBlock?.kind === 'delegation') {
      expect(delegationBlock.targetConversationId).toBe(betaDm!.id);
    }

    const betaMessagesRes = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${betaDm!.id}/messages`, {
        headers: authHeaders,
      })
    ).json()) as { messages: Message[] };
    expect(betaMessagesRes.messages).toHaveLength(2);
    const [delegatedTaskMsg, delegatedReplyMsg] = betaMessagesRes.messages;
    expect(delegatedTaskMsg).toMatchObject({
      conversationId: betaDm!.id,
      actor: { kind: 'bot', id: alpha.id, displayName: alpha.name },
      turnId: null,
      status: 'completed',
      contentMd: 'Compute 2+2',
    });
    expect(delegatedTaskMsg!.parentDelegationId).toBeTruthy();

    expect(delegatedReplyMsg).toMatchObject({
      conversationId: betaDm!.id,
      actor: { kind: 'bot', id: beta.id, displayName: beta.name },
      status: 'completed',
      contentMd: 'Beta result: 4',
      parentDelegationId: delegatedTaskMsg!.parentDelegationId,
    });
    expect(delegatedReplyMsg!.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'tool_call', name: 'calculator', status: 'completed' }),
      ]),
    );
    if (delegationBlock?.kind === 'delegation') {
      expect(delegationBlock.targetMessageId).toBe(delegatedReplyMsg!.id);
    }

    // Verify live WS events were emitted for beta's Direct Chat as well
    expect(
      events.some(
        (e) =>
          e.type === 'message.created' &&
          (e.payload as { conversationId: string; message: Message }).conversationId ===
            betaDm!.id &&
          (e.payload as { message: Message }).message.id === delegatedTaskMsg!.id,
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === 'turn.started' &&
          (e.payload as { conversationId: string; parentDelegationId?: string }).conversationId ===
            betaDm!.id &&
          (e.payload as { parentDelegationId?: string }).parentDelegationId ===
            delegatedTaskMsg!.parentDelegationId,
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === 'turn.completed' &&
          (e.payload as { conversationId: string; messageId: string }).conversationId ===
            betaDm!.id &&
          (e.payload as { messageId: string }).messageId === delegatedReplyMsg!.id,
      ),
    ).toBe(true);

    // Follow-up human message directly in beta's Direct Chat reuses the SAME warm session
    expect(betaSpawnCount).toBe(1);
    const followUpRes = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${betaDm!.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: 'FOLLOW_UP where did that calculation come from?' }),
      })
    ).json()) as { turnId: string };
    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId: string }).turnId === followUpRes.turnId,
    );
    expect(betaSpawnCount).toBe(1);

    ws.close();
  });

  it('handles cyclic delegation (alpha -> beta -> alpha) without deadlock and records messages in both Direct Chats', async () => {
    const driver = createScriptedDriver({
      async onPrompt(text, params, turnId) {
        const harnessCfg = params.mcpServers.find((m) => m.name === 'singularity-harness');
        const callDelegate = async (botSlug: string, task: string) => {
          if (harnessCfg?.transport !== 'http') {
            throw new Error('Missing harness MCP server');
          }
          const res = (await (
            await fetch(harnessCfg.url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: harnessCfg.headers.Authorization!,
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: 'delegate_to_bot', arguments: { botSlug, task } },
              }),
            })
          ).json()) as { result: { content: Array<{ text: string }> } };
          return JSON.parse(res.result.content[0]!.text) as { status: string; summary: string };
        };

        if (params.cwd.endsWith('/alpha') && text.includes('START_CYCLE')) {
          const res = await callDelegate('beta', 'Ask alpha to confirm the secret code');
          params.onEvent?.({
            type: 'message.delta',
            turnId,
            delta: `Alpha finished cycle: ${res.summary}`,
          });
          return;
        }

        if (params.cwd.endsWith('/beta') && text.includes('Ask alpha to confirm')) {
          const res = await callDelegate('alpha', 'Confirm secret code');
          params.onEvent?.({
            type: 'message.delta',
            turnId,
            delta: `Beta got confirmation: ${res.summary}`,
          });
          return;
        }

        if (params.cwd.endsWith('/alpha') && text.includes('Confirm secret code')) {
          params.onEvent?.({
            type: 'message.delta',
            turnId,
            delta: 'CONFIRMED-99',
          });
        }
      },
    });

    const { alpha, beta } = await setupWorkspaceAndBots(driver);
    const alphaDm = (await (
      await fetch(`${daemon!.url}/api/v1/conversations`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ kind: 'direct_chat', botId: alpha.id }),
      })
    ).json()) as Conversation;

    const wsUrl = daemon!.url.replace('http://', 'ws://') + '/api/v1/ws';
    const { ws, events } = await connectWs(wsUrl, token);

    const sendRes = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${alphaDm.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: 'START_CYCLE' }),
      })
    ).json()) as { assistantMessage: Message; turnId: string };

    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId: string }).turnId === sendRes.turnId,
    );

    const alphaMsgs = await storage.repos.messages.listByConversation(alphaDm.id);
    expect(alphaMsgs.some((m) => m.contentMd.includes('Alpha finished cycle: Beta got confirmation: CONFIRMED-99'))).toBe(true);
    expect(
      alphaMsgs.some(
        (m) =>
          m.actor.kind === 'bot' &&
          m.actor.id === beta.id &&
          m.contentMd === 'Confirm secret code' &&
          Boolean(m.parentDelegationId),
      ),
    ).toBe(true);
    expect(
      alphaMsgs.some(
        (m) =>
          m.actor.kind === 'bot' &&
          m.actor.id === alpha.id &&
          m.contentMd === 'CONFIRMED-99' &&
          Boolean(m.parentDelegationId),
      ),
    ).toBe(true);

    const betaDm = await storage.repos.conversations.findDirectChat(alphaDm.workspaceId, beta.id);
    expect(betaDm).not.toBeNull();
    const betaMsgs = await storage.repos.messages.listByConversation(betaDm!.id);
    expect(
      betaMsgs.some(
        (m) =>
          m.actor.kind === 'bot' &&
          m.actor.id === alpha.id &&
          m.contentMd === 'Ask alpha to confirm the secret code' &&
          Boolean(m.parentDelegationId),
      ),
    ).toBe(true);
    expect(
      betaMsgs.some(
        (m) =>
          m.actor.kind === 'bot' &&
          m.actor.id === beta.id &&
          m.contentMd === 'Beta got confirmation: CONFIRMED-99' &&
          Boolean(m.parentDelegationId),
      ),
    ).toBe(true);

    ws.close();
  });

  it('cancels the delegated turn in the target Direct Chat when parent turn is cancelled and retries delegated task properly', async () => {
    let betaAttempt = 0;
    const retryPrompts: string[] = [];

    const driver = createScriptedDriver({
      async onPrompt(text, params, turnId, cancelSignal) {
        const harnessCfg = params.mcpServers.find((m) => m.name === 'singularity-harness');

        if (
          params.cwd.endsWith('/alpha') &&
          text.includes('DELEGATE_CANCEL') &&
          harnessCfg?.transport === 'http'
        ) {
          await fetch(harnessCfg.url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: harnessCfg.headers.Authorization!,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: {
                name: 'delegate_to_bot',
                arguments: { botSlug: 'beta', task: 'Run long audit task' },
              },
            }),
          });
          return;
        }

        if (params.cwd.endsWith('/beta')) {
          betaAttempt += 1;
          retryPrompts.push(text);
          if (betaAttempt === 1) {
            params.onEvent?.({ type: 'message.delta', turnId, delta: 'Starting audit... ' });
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 4000);
              cancelSignal.onCancel(() => {
                clearTimeout(timer);
                resolve();
              });
            });
            return;
          }
          params.onEvent?.({ type: 'message.delta', turnId, delta: 'Audit completed on retry' });
        }
      },
    });

    const { alpha, beta } = await setupWorkspaceAndBots(driver);
    const alphaDm = (await (
      await fetch(`${daemon!.url}/api/v1/conversations`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ kind: 'direct_chat', botId: alpha.id }),
      })
    ).json()) as Conversation;

    const wsUrl = daemon!.url.replace('http://', 'ws://') + '/api/v1/ws';
    const { ws, events } = await connectWs(wsUrl, token);

    const sendRes = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${alphaDm.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: 'DELEGATE_CANCEL' }),
      })
    ).json()) as { turnId: string; assistantMessage: Message };

    // Wait for beta's delegated turn to start streaming in beta's Direct Chat
    const betaStarted = await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.started' &&
        (e.payload as { botId: string }).botId === beta.id,
    );
    const betaStartedPayload = betaStarted.payload as {
      conversationId: string;
      messageId: string;
      turnId: string;
    };

    // Cancel alpha's parent turn -> should interrupt beta's delegated turn in beta's Direct Chat
    const cancelRes = await fetch(
      `${daemon!.url}/api/v1/conversations/${alphaDm.id}/turns/${sendRes.turnId}/cancel`,
      { method: 'POST', headers: authHeaders },
    );
    expect(cancelRes.status).toBe(200);

    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.interrupted' &&
        (e.payload as { turnId: string }).turnId === betaStartedPayload.turnId,
    );
    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.interrupted' &&
        (e.payload as { turnId: string }).turnId === sendRes.turnId,
    );

    const interruptedBetaMsg = await storage.repos.messages.getById(betaStartedPayload.messageId);
    expect(interruptedBetaMsg?.status).toBe('interrupted');

    // Retrying beta's interrupted delegated reply inside beta's Direct Chat should retry the delegated task text
    const retryRes = (await (
      await fetch(
        `${daemon!.url}/api/v1/conversations/${betaStartedPayload.conversationId}/turns/${betaStartedPayload.turnId}/resume`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ mode: 'retry' }),
        },
      )
    ).json()) as { ok: boolean; turnId: string };
    expect(retryRes.ok).toBe(true);

    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId: string }).turnId === retryRes.turnId,
    );

    expect(retryPrompts[1]).toContain('Run long audit task');
    const retriedMsg = await storage.repos.messages.getById(betaStartedPayload.messageId);
    expect(retriedMsg?.status).toBe('completed');
    expect(retriedMsg?.contentMd).toContain('Audit completed on retry');

    ws.close();
  });

  it('injects Channel roster, Bot memory index, stableText, updated MCP descriptions, and parallel-mention notes', async () => {
    const spawnsByBot = new Map<string, SpawnSessionParams>();
    const promptsByBot = new Map<string, string[]>();
    let delegateToolDesc = '';

    const driver = createScriptedDriver({
      onSpawn(params) {
        const slug = path.basename(params.cwd);
        spawnsByBot.set(slug, params);
      },
      async onPrompt(text, params, turnId) {
        const slug = path.basename(params.cwd);
        const list = promptsByBot.get(slug) ?? [];
        list.push(text);
        promptsByBot.set(slug, list);

        const harnessCfg = params.mcpServers.find((m) => m.name === 'singularity-harness');
        if (slug === 'alpha' && !delegateToolDesc && harnessCfg?.transport === 'http') {
          const listRes = (await (
            await fetch(harnessCfg.url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: harnessCfg.headers.Authorization!,
              },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
            })
          ).json()) as {
            result: { tools: Array<{ name: string; description: string }> };
          };
          delegateToolDesc =
            listRes.result.tools.find((t) => t.name === 'delegate_to_bot')?.description ?? '';
        }

        params.onEvent?.({
          type: 'message.delta',
          turnId,
          delta: `Handled by ${slug}`,
        });
      },
    });

    const { wsRoot, alpha, beta } = await setupWorkspaceAndBots(driver);

    // Seed alpha's memory/ directory with MEMORY.md, a topic note, and an excluded handoff archive
    fs.writeFileSync(
      path.join(wsRoot, 'bots', 'alpha', 'memory', 'MEMORY.md'),
      '# Alpha Standing Memory\n- Prefer concise answers.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(wsRoot, 'bots', 'alpha', 'memory', 'channel-multi-bot-pings.md'),
      '# Multi-bot rule\nOnly answer your own slice.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(wsRoot, 'bots', 'alpha', 'memory', 'handoff-conv_old.md'),
      '# Archived transcript\nShould not be indexed.\n',
      'utf8',
    );

    const channel = (await (
      await fetch(`${daemon!.url}/api/v1/conversations`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          kind: 'channel',
          title: 'super-secret',
          topic: 'Parallel checks',
          memberBotIds: [alpha.id, beta.id],
        }),
      })
    ).json()) as Conversation;

    const wsUrl = daemon!.url.replace('http://', 'ws://') + '/api/v1/ws';
    const { ws, events } = await connectWs(wsUrl, token);

    // 1. Multi-@-mention message wakes alpha & beta in parallel with per-turn parallel-mention notes
    const multiText = '@alpha check Gold Star hours and @beta check tomorrow weather';
    const multiRes = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${channel.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: multiText }),
      })
    ).json()) as { userMessage: Message; turns: Array<{ turnId: string; botId: string }> };
    expect(multiRes.turns).toHaveLength(2);
    // Persisted human message remains unmodified
    expect(multiRes.userMessage.contentMd).toBe(multiText);

    for (const t of multiRes.turns) {
      await waitForWsEvent(
        events,
        (e) =>
          e.type === 'turn.completed' &&
          (e.payload as { turnId: string }).turnId === t.turnId,
      );
    }

    const alphaSpawn = spawnsByBot.get('alpha');
    expect(alphaSpawn?.systemPrompt?.text).toContain('Peer Bots in this Channel:');
    expect(alphaSpawn?.systemPrompt?.text).toContain('- @beta (Beta)');
    expect(alphaSpawn?.systemPrompt?.text).toContain(
      'Other Peer Bots in Workspace (not in this Channel):',
    );
    expect(alphaSpawn?.systemPrompt?.text).toContain('- @gamma (Gamma)');
    expect(alphaSpawn?.systemPrompt?.text).toContain('Alpha Standing Memory');
    expect(alphaSpawn?.systemPrompt?.text).toContain('- memory/channel-multi-bot-pings.md');
    expect(alphaSpawn?.systemPrompt?.text).not.toContain('handoff-conv_old.md');
    expect(alphaSpawn?.systemPrompt?.stableText).toContain('## Singularity Harness');
    expect(alphaSpawn?.systemPrompt?.stableText).not.toContain('## Dynamic Context');

    expect(delegateToolDesc).toContain('in Channels or Threads, do NOT call this');

    const alphaMultiPrompt = promptsByBot.get('alpha')?.[0] ?? '';
    const betaMultiPrompt = promptsByBot.get('beta')?.[0] ?? '';
    expect(alphaMultiPrompt).toContain('[Singularity Channel Note:');
    expect(alphaMultiPrompt).toContain('@beta');
    expect(alphaMultiPrompt).toContain('Handle only the part addressed to @alpha');
    expect(alphaMultiPrompt).toContain(multiText);
    expect(betaMultiPrompt).toContain('[Singularity Channel Note:');
    expect(betaMultiPrompt).toContain('@alpha');
    expect(betaMultiPrompt).toContain('Handle only the part addressed to @beta');

    // 2. Single-@-mention message stays clean (no parallel-mention note)
    const singleText = '@alpha just one question for you';
    const singleRes = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${channel.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: singleText }),
      })
    ).json()) as { turns: Array<{ turnId: string }> };
    expect(singleRes.turns).toHaveLength(1);
    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId: string }).turnId === singleRes.turns[0]!.turnId,
    );

    expect(promptsByBot.get('alpha')?.[1]).toBe(singleText);

    ws.close();
  });
});
