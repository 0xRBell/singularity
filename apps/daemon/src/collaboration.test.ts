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
import type {
  AcpSessionHandle,
  DetectionResult,
  ProviderDriver,
  SpawnSessionParams,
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
        async prompt(text: string, turnId?: string) {
          cancelSignal.cancelled = false;
          cancelCbs = [];
          await opts.onPrompt(text, params, turnId ?? 'turn', cancelSignal);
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

async function connectWs(url: string): Promise<{ ws: WebSocket; events: WsEventEnvelope[] }> {
  const events: WsEventEnvelope[] = [];
  const ws = new WebSocket(url);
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
    const wsUrl = daemon!.url.replace('http://', 'ws://') + `/api/v1/ws?token=${token}`;
    const { ws, events } = await connectWs(wsUrl);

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

    const wsUrl = daemon!.url.replace('http://', 'ws://') + `/api/v1/ws?token=${token}`;
    const { ws, events } = await connectWs(wsUrl);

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
    const driver = createScriptedDriver({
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

          // 3. delegate_to_bot -> runs beta and attaches inline Delegation Card block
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
          };
          params.onEvent?.({
            type: 'message.delta',
            turnId,
            delta: `Alpha received delegation (${delData.status}): ${delData.summary}`,
          });
          return;
        }

        // Beta responding to delegated subtask
        params.onEvent?.({
          type: 'message.delta',
          turnId,
          delta: 'Beta result: 4',
        });
      },
    });

    const { wsRoot, alpha } = await setupWorkspaceAndBots(driver);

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

    const wsUrl = daemon!.url.replace('http://', 'ws://') + `/api/v1/ws?token=${token}`;
    const { ws, events } = await connectWs(wsUrl);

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

    ws.close();
  });
});
