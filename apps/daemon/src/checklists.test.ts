import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type {
  ArchiveCodeSessionResponse,
  Bot,
  Checklist,
  CodeMessage,
  CodeSession,
  CodeSessionSummary,
  Conversation,
  CreateCodeSessionResponse,
  GetCodeSessionResponse,
  ProviderProfile,
  RegisterProjectResponse,
  ReopenCodeSessionResponse,
  SendCodeMessageResponse,
  UpdateCodeSessionResponse,
  Workspace,
  WsEventEnvelope,
} from '@singularity/contracts';
import {
  NoopIsolator,
  type AcpSessionHandle,
  type DetectionResult,
  type ProviderDriver,
  type SpawnSessionParams,
} from '@singularity/acp';
import { InMemorySecretStore } from '@singularity/plugins';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import type { AuthStrategy, RequestContext } from './auth.js';
import { buildCodeSessionHandoffContext } from './code/code-session-orchestrator.js';
import { GitWorktreeService } from './code/git-worktree.js';
import { runBootCrashRecovery } from './recovery.js';
import type { ProviderRuntimeAdapter } from './routes/providers.js';
import { startDaemonServer, type RunningDaemon } from './server.js';

const execFileAsync = promisify(nodeExecFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const res = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return res.stdout.trim();
}

async function initTempGitRepo(baseDir: string, name: string): Promise<string> {
  const repoDir = path.join(baseDir, name);
  await fs.promises.mkdir(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.email', 'test@singularity.local']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await fs.promises.writeFile(path.join(repoDir, 'README.md'), `# ${name}\n`, 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'initial commit']);
  return fs.promises.realpath(repoDir);
}

interface CancelSignal {
  cancelled: boolean;
  onCancel: (cb: () => void) => void;
}

type ScriptedPromptFn = (
  text: string,
  params: SpawnSessionParams,
  turnId: string | undefined,
  cancelSignal: CancelSignal,
) => Promise<void>;

function createScriptedDriver(id: string, getHandler: () => ScriptedPromptFn): ProviderDriver {
  let seq = 0;
  return {
    id,
    displayName: `Scripted ${id}`,
    transport: 'acp-stdio',
    async detectInstallation(): Promise<DetectionResult> {
      return {
        driverId: id,
        installed: true,
        binaryPath: `/usr/local/bin/${id}`,
        version: '1.0.0',
      };
    },
    async checkAuth() {
      return 'authenticated';
    },
    buildAuthFlow() {
      return { kind: 'acp-authenticate' };
    },
    async testConnection() {
      return {
        ok: true,
        authStatus: 'authenticated',
        authMethods: [],
        models: ['mock-model'],
        latencyMs: 5,
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'append',
          supportsMcpStdio: true,
          supportsMcpHttp: false,
          supportsMultimodal: false,
          supportsModelSelection: false,
          supportsPermissionRequests: true,
        },
      };
    },
    async spawnSession(params: SpawnSessionParams): Promise<AcpSessionHandle> {
      let cancelCallbacks: Array<() => void> = [];
      const cancelSignal: CancelSignal = {
        cancelled: false,
        onCancel: (cb) => {
          cancelCallbacks.push(cb);
        },
      };
      seq += 1;
      return {
        acpSessionId: `acp_${id}_${seq}`,
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'append',
          supportsMcpStdio: true,
          supportsMcpHttp: false,
          supportsMultimodal: false,
          supportsModelSelection: false,
          supportsPermissionRequests: true,
        },
        async prompt(text: string, turnId?: string) {
          cancelSignal.cancelled = false;
          cancelCallbacks = [];
          await getHandler()(text, params, turnId, cancelSignal);
        },
        async cancel() {
          cancelSignal.cancelled = true;
          for (const cb of cancelCallbacks) cb();
        },
        async close() {},
      };
    },
    async resumeSession(params) {
      return this.spawnSession(params);
    },
  };
}

class MultiActorAuthStrategy implements AuthStrategy {
  constructor(
    private readonly humanToken: string,
    private readonly botToken: string,
    private readonly defaultWorkspaceId: () => Promise<string>,
  ) {}

  async authenticate(token: string | null): Promise<RequestContext | null> {
    if (!token) return null;
    const workspaceId = await this.defaultWorkspaceId();
    if (token === this.humanToken) {
      return {
        workspaceId,
        actor: { kind: 'human', id: 'local-owner' },
        scopes: ['*'],
      };
    }
    if (token === this.botToken) {
      return {
        workspaceId,
        actor: { kind: 'bot', id: 'bot_nonhuman' } as unknown as RequestContext['actor'],
        scopes: ['*'],
      };
    }
    return null;
  }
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
          new Error(`Timed out waiting for WS event; got: ${events.map((e) => e.type).join(', ')}`),
        );
      }
    }, 15);
  });
}

async function connectWs(
  baseUrl: string,
  token: string,
): Promise<{ ws: WebSocket; events: WsEventEnvelope[] }> {
  const events: WsEventEnvelope[] = [];
  const ws = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/api/v1/ws`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (data) => {
    const parsed = JSON.parse(String(data)) as WsEventEnvelope | { type: string };
    if ('seq' in parsed) {
      events.push(parsed as WsEventEnvelope);
    }
  });
  return { ws, events };
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('Milestone 3 — Live Agent Checklists (Daemon Orchestration, Recovery & Dismiss REST)', () => {
  let tmpDir: string;
  let storage: StorageProvider;
  let daemon: RunningDaemon;
  let baseUrl: string;
  let wsConn: { ws: WebSocket; events: WsEventEnvelope[] } | null = null;
  const humanToken = 'human-token-0123456789abcdef0123456789abcdef';
  const botToken = 'bot-token-0123456789abcdef0123456789abcdef00';

  let driverAHandler: ScriptedPromptFn;
  let driverBHandler: ScriptedPromptFn;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'singularity-m3-checklists-'));
    storage = createSqliteStorageProvider({ dbPath: path.join(tmpDir, 'singularity.db') });
    await storage.migrate();

    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'ok-a' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    driverBHandler = async (_text, params, turnId) => {
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'ok-b' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };

    const driverA = createScriptedDriver('mock-a', () => driverAHandler);
    const driverB = createScriptedDriver('mock-b', () => driverBHandler);
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [driverA, driverB],
      getDriver: (id) => (id === driverA.id ? driverA : id === driverB.id ? driverB : undefined),
    };

    const secretStore = new InMemorySecretStore();
    const auth = new MultiActorAuthStrategy(humanToken, botToken, async () => {
      const ws = await storage.repos.workspaces.getDefault();
      return ws?.id ?? 'default';
    });

    daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      storage,
      auth,
      runtime,
      secretStore,
      isolator: new NoopIsolator(),
      appInternalRoot: path.join(tmpDir, 'internal'),
      gitWorktree: new GitWorktreeService(),
    });
    baseUrl = `http://127.0.0.1:${daemon.port}`;
  });

  afterEach(async () => {
    wsConn?.ws.close();
    wsConn = null;
    await daemon.close();
    await storage.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  async function apiRaw(
    method: string,
    route: string,
    opts?: { body?: unknown; token?: string },
  ): Promise<{ status: number; json: unknown }> {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${opts?.token ?? humanToken}`,
        ...(opts?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
    }
    return { status: res.status, json };
  }

  async function api<T>(method: string, route: string, body?: unknown): Promise<T> {
    const res = await apiRaw(method, route, { body });
    if (res.status >= 400) {
      throw new Error(`${method} ${route} -> ${res.status}: ${JSON.stringify(res.json)}`);
    }
    return res.json as T;
  }

  async function bootstrapWorkspace(): Promise<{
    workspace: Workspace;
    profileA: ProviderProfile;
    profileB: ProviderProfile;
    alphaBot: Bot;
    betaBot: Bot;
    dm: Conversation;
    repoDir: string;
    project: RegisterProjectResponse['project'];
  }> {
    const wsRoot = path.join(tmpDir, 'workspace');
    await fs.promises.mkdir(wsRoot, { recursive: true });
    const workspace = await api<Workspace>('POST', '/api/v1/system/initialize', {
      name: 'Checklist WS',
      rootPath: wsRoot,
    });

    await api('PUT', '/api/v1/secrets/API_KEY', { value: 'sk-super-secret-value-999' });

    const profileA = await api<ProviderProfile>('POST', '/api/v1/providers/profiles', {
      driverId: 'mock-a',
      name: 'Mock Provider A',
    });
    const profileB = await api<ProviderProfile>('POST', '/api/v1/providers/profiles', {
      driverId: 'mock-b',
      name: 'Mock Provider B',
    });

    const alphaBot = await api<Bot>('POST', '/api/v1/bots', {
      name: 'Alpha',
      slug: 'alpha',
      avatar: { kind: 'emoji', value: '🤖' },
      defaultProviderProfileId: profileA.id,
      autonomyPolicy: { mode: 'ask', rules: [] },
    });
    const betaBot = await api<Bot>('POST', '/api/v1/bots', {
      name: 'Beta',
      slug: 'beta',
      avatar: { kind: 'emoji', value: '🧪' },
      defaultProviderProfileId: profileA.id,
      autonomyPolicy: { mode: 'ask', rules: [] },
    });

    const dm = await api<Conversation>('POST', '/api/v1/conversations', {
      kind: 'direct_chat',
      title: 'Alpha',
      defaultResponderBotId: alphaBot.id,
    });

    const repoDir = await initTempGitRepo(tmpDir, 'sample-repo');
    const reg = await api<RegisterProjectResponse>('POST', '/api/v1/projects', {
      path: repoDir,
      name: 'sample-repo',
    });

    return {
      workspace,
      profileA,
      profileB,
      alphaBot,
      betaBot,
      dm,
      repoDir,
      project: reg.project,
    };
  }

  it('redacts secrets in incoming checklist titles before SQLite persistence and WS broadcast', async () => {
    const { dm, profileA, project } = await bootstrapWorkspace();
    wsConn = await connectWs(baseUrl, humanToken);

    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [
          { title: 'Use key sk-super-secret-value-999 to authenticate', status: 'completed' },
          { title: '   ', status: 'pending' },
          { title: 'Deploy build', status: 'pending' },
        ],
      });
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'Done' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };

    const sendRes = await api<{ turnId: string }>(
      'POST',
      `/api/v1/conversations/${dm.id}/messages`,
      {
        contentMd: 'Authenticate and deploy',
      },
    );

    const convChecklistEvent = await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'conversation.checklist_updated' &&
        (e.payload as { conversationId: string }).conversationId === dm.id,
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === sendRes.turnId,
    );

    const convPayload = convChecklistEvent.payload as {
      conversationId: string;
      checklist: Checklist | null;
    };
    expect(convPayload.checklist).not.toBeNull();
    expect(convPayload.checklist!.items).toHaveLength(2);
    expect(convPayload.checklist!.items[0]!.title).not.toContain('sk-super-secret-value-999');
    expect(convPayload.checklist!.items[1]!.title).toBe('Deploy build');
    expect(convPayload.checklist!.actorBotSlug).toBe('alpha');
    expect(convPayload.checklist!.turnId).toBe(sendRes.turnId);

    const fetchedConv = await api<Conversation>('GET', `/api/v1/conversations/${dm.id}`);
    expect(fetchedConv.checklist?.items).toHaveLength(2);
    expect(fetchedConv.checklist?.items[0]!.title).not.toContain('sk-super-secret-value-999');

    // Now verify Code Session redaction as well
    const created = await api<CreateCodeSessionResponse>('POST', '/api/v1/code-sessions', {
      projectId: project.id,
      providerProfileId: profileA.id,
      prompt: 'Run secret check',
      createWorktree: false,
    });
    const csId = created.codeSession.id;

    const csChecklistEvent = await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.checklist_updated' &&
        (e.payload as { codeSessionId: string }).codeSessionId === csId,
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { codeSessionId: string }).codeSessionId === csId,
    );

    const csPayload = csChecklistEvent.payload as {
      codeSessionId: string;
      checklist: Checklist | null;
    };
    expect(csPayload.checklist).not.toBeNull();
    expect(csPayload.checklist!.items).toHaveLength(2);
    expect(csPayload.checklist!.items[0]!.title).not.toContain('sk-super-secret-value-999');
    expect(csPayload.checklist!.actorBotId).toBeNull();
    expect(csPayload.checklist!.actorBotSlug).toBeNull();

    const detail = await api<GetCodeSessionResponse>('GET', `/api/v1/code-sessions/${csId}`);
    expect(detail.codeSession.checklist?.items[0]!.title).not.toContain(
      'sk-super-secret-value-999',
    );

    const listed = await api<{ codeSessions: CodeSessionSummary[] }>(
      'GET',
      '/api/v1/code-sessions',
    );
    const summary = listed.codeSessions.find((s) => s.id === csId);
    expect(summary?.checklist?.items).toHaveLength(2);
    expect(summary?.checklist?.items[0]!.title).not.toContain('sk-super-secret-value-999');
  });

  it('persists open checklists across subsequent turns and clears on empty steps: []', async () => {
    const { dm, profileA, project } = await bootstrapWorkspace();
    wsConn = await connectWs(baseUrl, humanToken);

    // Conversation Turn 1: emit open checklist
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [
          { title: 'Read files', status: 'completed' },
          { title: 'Write tests', status: 'pending' },
        ],
      });
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'Step 1 done' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const t1 = await api<{ turnId: string }>('POST', `/api/v1/conversations/${dm.id}/messages`, {
      contentMd: 'Start',
    });
    await waitForWsEvent(
      wsConn.events,
      (e) => e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === t1.turnId,
    );

    // Conversation Turn 2: no plan.updated -> open checklist must survive!
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'Still working' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const t2 = await api<{ turnId: string }>('POST', `/api/v1/conversations/${dm.id}/messages`, {
      contentMd: 'Continue',
    });
    await waitForWsEvent(
      wsConn.events,
      (e) => e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === t2.turnId,
    );

    const afterT2 = await api<Conversation>('GET', `/api/v1/conversations/${dm.id}`);
    expect(afterT2.checklist?.items).toEqual([
      { title: 'Read files', status: 'completed' },
      { title: 'Write tests', status: 'pending' },
    ]);

    // Conversation Turn 3: steps: [] -> clears to null and broadcasts
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({ type: 'plan.updated', turnId: turnId ?? 't', steps: [] });
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'Cleared' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const t3 = await api<{ turnId: string }>('POST', `/api/v1/conversations/${dm.id}/messages`, {
      contentMd: 'Clear plan',
    });
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'conversation.checklist_updated' &&
        (e.payload as { conversationId: string; checklist: Checklist | null }).conversationId ===
          dm.id &&
        (e.payload as { checklist: Checklist | null }).checklist === null,
    );
    await waitForWsEvent(
      wsConn.events,
      (e) => e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === t3.turnId,
    );
    const afterT3 = await api<Conversation>('GET', `/api/v1/conversations/${dm.id}`);
    expect(afterT3.checklist).toBeNull();

    // Code Session: open persists across turn 2, clears on steps: []
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [
          { title: 'Inspect repo', status: 'completed' },
          { title: 'Patch bug', status: 'pending' },
        ],
      });
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'CS turn 1' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const created = await api<CreateCodeSessionResponse>('POST', '/api/v1/code-sessions', {
      projectId: project.id,
      providerProfileId: profileA.id,
      prompt: 'Fix issue',
      createWorktree: false,
    });
    const csId = created.codeSession.id;
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === created.turnId,
    );

    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'CS turn 2' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const csT2 = await api<SendCodeMessageResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/messages`,
      {
        contentMd: 'Status?',
      },
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === csT2.turnId,
    );
    const csAfterT2 = await api<GetCodeSessionResponse>('GET', `/api/v1/code-sessions/${csId}`);
    expect(csAfterT2.codeSession.checklist?.items).toEqual([
      { title: 'Inspect repo', status: 'completed' },
      { title: 'Patch bug', status: 'pending' },
    ]);

    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({ type: 'plan.updated', turnId: turnId ?? 't', steps: [] });
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'Cleared' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const csT3 = await api<SendCodeMessageResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/messages`,
      {
        contentMd: 'Clear checklist',
      },
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.checklist_updated' &&
        (e.payload as { codeSessionId: string; checklist: Checklist | null }).codeSessionId ===
          csId &&
        (e.payload as { checklist: Checklist | null }).checklist === null,
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === csT3.turnId,
    );
    const csAfterT3 = await api<GetCodeSessionResponse>('GET', `/api/v1/code-sessions/${csId}`);
    expect(csAfterT3.codeSession.checklist).toBeNull();
  });

  it('auto-clears resolved checklists (100% completed/skipped) at the start of the next turn before prompting ACP', async () => {
    const { dm, profileA, project } = await bootstrapWorkspace();
    wsConn = await connectWs(baseUrl, humanToken);

    // Conversation Turn 1: emit 100% resolved checklist
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [
          { title: 'Task 1', status: 'completed' },
          { title: 'Task 2', status: 'skipped' },
        ],
      });
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'All done' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const t1 = await api<{ turnId: string }>('POST', `/api/v1/conversations/${dm.id}/messages`, {
      contentMd: 'Do all tasks',
    });
    await waitForWsEvent(
      wsConn.events,
      (e) => e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === t1.turnId,
    );
    expect((await storage.repos.conversations.getById(dm.id))?.checklist?.items).toHaveLength(2);

    // Conversation Turn 2: verify checklist is ALREADY null before prompt runs!
    let checklistAtPromptStart: Checklist | null | undefined = undefined;
    driverAHandler = async (_text, params, turnId) => {
      checklistAtPromptStart = (await storage.repos.conversations.getById(dm.id))?.checklist;
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'Fresh turn' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const t2 = await api<{ turnId: string }>('POST', `/api/v1/conversations/${dm.id}/messages`, {
      contentMd: 'Next task',
    });
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'conversation.checklist_updated' &&
        (e.payload as { conversationId: string; checklist: Checklist | null }).conversationId ===
          dm.id &&
        (e.payload as { checklist: Checklist | null }).checklist === null,
    );
    await waitForWsEvent(
      wsConn.events,
      (e) => e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === t2.turnId,
    );
    expect(checklistAtPromptStart).toBeNull();
    expect((await storage.repos.conversations.getById(dm.id))?.checklist).toBeNull();

    // Code Session: same auto-clear behavior
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [
          { title: 'Edit code', status: 'completed' },
          { title: 'Optional docs', status: 'skipped' },
        ],
      });
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'Done' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const created = await api<CreateCodeSessionResponse>('POST', '/api/v1/code-sessions', {
      projectId: project.id,
      providerProfileId: profileA.id,
      prompt: 'Finish work',
      createWorktree: false,
    });
    const csId = created.codeSession.id;
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === created.turnId,
    );
    expect((await storage.repos.codeSessions.getById(csId))?.checklist?.items).toHaveLength(2);

    let csChecklistAtPromptStart: Checklist | null | undefined = undefined;
    driverAHandler = async (_text, params, turnId) => {
      csChecklistAtPromptStart = (await storage.repos.codeSessions.getById(csId))?.checklist;
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'Fresh CS turn' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const csT2 = await api<SendCodeMessageResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/messages`,
      {
        contentMd: 'New task',
      },
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.checklist_updated' &&
        (e.payload as { codeSessionId: string; checklist: Checklist | null }).codeSessionId ===
          csId &&
        (e.payload as { checklist: Checklist | null }).checklist === null,
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === csT2.turnId,
    );
    expect(csChecklistAtPromptStart).toBeNull();
    expect((await storage.repos.codeSessions.getById(csId))?.checklist).toBeNull();
  });

  it('finalizes in_progress items on completion (pending), interruption (pending), and failure (failed), with multi-bot Channel concurrency safety', async () => {
    const { dm, alphaBot, betaBot, profileA, project } = await bootstrapWorkspace();
    wsConn = await connectWs(baseUrl, humanToken);

    // 1. Conversation completion: in_progress -> pending (never completed!)
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [
          { title: 'Done step', status: 'completed' },
          { title: 'Running step', status: 'in_progress' },
        ],
      });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const compTurn = await api<{ turnId: string }>(
      'POST',
      `/api/v1/conversations/${dm.id}/messages`,
      {
        contentMd: 'Complete with in_progress',
      },
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === compTurn.turnId,
    );
    expect((await storage.repos.conversations.getById(dm.id))?.checklist?.items).toEqual([
      { title: 'Done step', status: 'completed' },
      { title: 'Running step', status: 'pending' },
    ]);

    // 2. Conversation failure: in_progress -> failed
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [{ title: 'Failing step', status: 'in_progress' }],
      });
      params.onEvent?.({ type: 'turn.failed', turnId: turnId ?? 't', error: 'Boom' });
    };
    const failTurn = await api<{ turnId: string }>(
      'POST',
      `/api/v1/conversations/${dm.id}/messages`,
      {
        contentMd: 'Fail with in_progress',
      },
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'turn.failed' && (e.payload as { turnId: string }).turnId === failTurn.turnId,
    );
    expect((await storage.repos.conversations.getById(dm.id))?.checklist?.items).toEqual([
      { title: 'Failing step', status: 'failed' },
    ]);

    // 3. Conversation interruption: in_progress -> pending
    const enteredInterruptTurn = createDeferred();
    driverAHandler = async (_text, params, turnId, cancelSignal) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [{ title: 'Interrupted step', status: 'in_progress' }],
      });
      enteredInterruptTurn.resolve();
      await new Promise<void>((resolve) => {
        if (cancelSignal.cancelled) return resolve();
        cancelSignal.onCancel(resolve);
      });
      params.onEvent?.({ type: 'turn.interrupted', turnId: turnId ?? 't', reason: 'cancelled' });
    };
    const intTurn = await api<{ turnId: string }>(
      'POST',
      `/api/v1/conversations/${dm.id}/messages`,
      {
        contentMd: 'Cancel me',
      },
    );
    await enteredInterruptTurn.promise;
    await api('POST', `/api/v1/conversations/${dm.id}/turns/${intTurn.turnId}/cancel`);
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'turn.interrupted' &&
        (e.payload as { turnId: string }).turnId === intTurn.turnId,
    );
    expect((await storage.repos.conversations.getById(dm.id))?.checklist?.items).toEqual([
      { title: 'Interrupted step', status: 'pending' },
    ]);

    // 4. Multi-bot Channel concurrency safety: Bot A failing/finishing MUST NOT finalize Bot B's newer checklist!
    const channel = await api<Conversation>('POST', '/api/v1/conversations', {
      kind: 'channel',
      title: 'Engineering',
      memberBotIds: [alphaBot.id, betaBot.id],
    });

    const alphaPostedPlan = createDeferred();
    const betaPostedPlan = createDeferred();
    const allowAlphaFail = createDeferred();
    const allowBetaFinish = createDeferred();

    driverAHandler = async (_text, params, turnId) => {
      if (params.botId === alphaBot.id) {
        params.onEvent?.({
          type: 'plan.updated',
          turnId: turnId ?? 'ta',
          steps: [{ title: 'Alpha work', status: 'in_progress' }],
        });
        alphaPostedPlan.resolve();
        await allowAlphaFail.promise;
        params.onEvent?.({ type: 'turn.failed', turnId: turnId ?? 'ta', error: 'Alpha failed' });
        return;
      }
      if (params.botId === betaBot.id) {
        await alphaPostedPlan.promise;
        // Wait briefly so Alpha's setChecklist lands first, then Beta overwrites the Channel slot
        await waitForWsEvent(
          wsConn!.events,
          (e) =>
            e.type === 'conversation.checklist_updated' &&
            (e.payload as { conversationId: string; checklist: Checklist | null })
              .conversationId === channel.id &&
            (e.payload as { checklist: Checklist | null }).checklist?.actorBotId === alphaBot.id,
        );
        params.onEvent?.({
          type: 'plan.updated',
          turnId: turnId ?? 'tb',
          steps: [{ title: 'Beta work', status: 'in_progress' }],
        });
        betaPostedPlan.resolve();
        await allowBetaFinish.promise;
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 'tb' });
      }
    };

    const chanRes = await api<{ turns: Array<{ turnId: string; botId: string }> }>(
      'POST',
      `/api/v1/conversations/${channel.id}/messages`,
      { contentMd: '@alpha @beta work in parallel' },
    );
    const alphaTurn = chanRes.turns.find((t) => t.botId === alphaBot.id)!;
    const betaTurn = chanRes.turns.find((t) => t.botId === betaBot.id)!;

    await betaPostedPlan.promise;
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'conversation.checklist_updated' &&
        (e.payload as { conversationId: string; checklist: Checklist | null }).conversationId ===
          channel.id &&
        (e.payload as { checklist: Checklist | null }).checklist?.turnId === betaTurn.turnId,
    );

    // Let Alpha fail while Beta is still running
    allowAlphaFail.resolve();
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'turn.failed' && (e.payload as { turnId: string }).turnId === alphaTurn.turnId,
    );

    // Beta's checklist MUST STILL be in_progress (not flipped to failed by Alpha!)
    const duringBeta = await storage.repos.conversations.getById(channel.id);
    expect(duringBeta?.checklist?.turnId).toBe(betaTurn.turnId);
    expect(duringBeta?.checklist?.actorBotSlug).toBe('beta');
    expect(duringBeta?.checklist?.items).toEqual([{ title: 'Beta work', status: 'in_progress' }]);

    // Now let Beta finish -> Beta's item transitions to pending
    allowBetaFinish.resolve();
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === betaTurn.turnId,
    );
    const afterBeta = await storage.repos.conversations.getById(channel.id);
    expect(afterBeta?.checklist?.items).toEqual([{ title: 'Beta work', status: 'pending' }]);

    // 5. Code Session completion, failure, and interruption finalization
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [{ title: 'CS complete step', status: 'in_progress' }],
      });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const cs = await api<CreateCodeSessionResponse>('POST', '/api/v1/code-sessions', {
      projectId: project.id,
      providerProfileId: profileA.id,
      prompt: 'CS completion test',
      createWorktree: false,
    });
    const csId = cs.codeSession.id;
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === cs.turnId,
    );
    expect((await storage.repos.codeSessions.getById(csId))?.checklist?.items).toEqual([
      { title: 'CS complete step', status: 'pending' },
    ]);

    // Code Session failure
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [{ title: 'CS fail step', status: 'in_progress' }],
      });
      params.onEvent?.({ type: 'turn.failed', turnId: turnId ?? 't', error: 'CS boom' });
    };
    const csFail = await api<SendCodeMessageResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/messages`,
      {
        contentMd: 'Fail now',
      },
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_failed' &&
        (e.payload as { turnId: string }).turnId === csFail.turnId,
    );
    expect((await storage.repos.codeSessions.getById(csId))?.checklist?.items).toEqual([
      { title: 'CS fail step', status: 'failed' },
    ]);

    // Code Session stop / interruption
    const csEntered = createDeferred();
    driverAHandler = async (_text, params, turnId, cancelSignal) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [{ title: 'CS stop step', status: 'in_progress' }],
      });
      csEntered.resolve();
      await new Promise<void>((resolve) => {
        if (cancelSignal.cancelled) return resolve();
        cancelSignal.onCancel(resolve);
      });
      params.onEvent?.({ type: 'turn.interrupted', turnId: turnId ?? 't', reason: 'cancelled' });
    };
    const csStopTurn = await api<SendCodeMessageResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/messages`,
      {
        contentMd: 'Stop me',
      },
    );
    await csEntered.promise;
    await api('POST', `/api/v1/code-sessions/${csId}/stop`);
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_interrupted' &&
        (e.payload as { turnId: string }).turnId === csStopTurn.turnId,
    );
    expect((await storage.repos.codeSessions.getById(csId))?.checklist?.items).toEqual([
      { title: 'CS stop step', status: 'pending' },
    ]);
  });

  it('isolates @bot consults inside a Code Session from code_sessions.checklist_json and conversations.checklist_json', async () => {
    const { dm, alphaBot, profileA, project } = await bootstrapWorkspace();
    wsConn = await connectWs(baseUrl, humanToken);

    // First, Code Session provider establishes a checklist
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [
          { title: 'Provider task 1', status: 'completed' },
          { title: 'Provider task 2', status: 'pending' },
        ],
      });
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'Provider ready' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const created = await api<CreateCodeSessionResponse>('POST', '/api/v1/code-sessions', {
      projectId: project.id,
      providerProfileId: profileA.id,
      prompt: 'Set up provider plan',
      createWorktree: false,
    });
    const csId = created.codeSession.id;
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === created.turnId,
    );

    const beforeConsult = (await storage.repos.codeSessions.getById(csId))?.checklist;
    expect(beforeConsult?.items).toEqual([
      { title: 'Provider task 1', status: 'completed' },
      { title: 'Provider task 2', status: 'pending' },
    ]);

    const checklistEventsBefore = wsConn.events.filter(
      (e) =>
        e.type === 'code_session.checklist_updated' || e.type === 'conversation.checklist_updated',
    ).length;

    // Now human @mentions @alpha inside the Code Session, and @alpha emits plan.updated AND steps: []
    driverAHandler = async (_text, params, turnId) => {
      expect(params.botId).toBe(alphaBot.id);
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [{ title: 'Consult bot private step', status: 'in_progress' }],
      });
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [],
      });
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'Consult reply' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };

    const consultRes = await api<SendCodeMessageResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/messages`,
      { contentMd: '@alpha please review this' },
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === consultRes.turnId,
    );

    // Code Session checklist must be 100% untouched
    const afterConsult = (await storage.repos.codeSessions.getById(csId))?.checklist;
    expect(afterConsult).toEqual(beforeConsult);

    // Bot's Direct Chat checklist must also remain untouched (null)
    const dmAfterConsult = await storage.repos.conversations.getById(dm.id);
    expect(dmAfterConsult?.checklist).toBeNull();

    // ZERO checklist_updated WS events emitted during consult
    const checklistEventsAfter = wsConn.events.filter(
      (e) =>
        e.type === 'code_session.checklist_updated' || e.type === 'conversation.checklist_updated',
    ).length;
    expect(checklistEventsAfter).toBe(checklistEventsBefore);
  });

  it('injects open checklists into Session Handoff context and omits resolved/null checklists', async () => {
    const { dm, profileA, profileB, project } = await bootstrapWorkspace();
    wsConn = await connectWs(baseUrl, humanToken);

    // 1. Direct unit check of buildCodeSessionHandoffContext
    const now = new Date().toISOString();
    const fakeSession: CodeSession = {
      id: 'cs_handoff_unit',
      workspaceId: 'ws_1',
      parentCodeSessionId: null,
      title: 'Refactor auth',
      slug: 'refactor-auth',
      lifecycle: 'collaborative',
      providerProfileId: profileA.id,
      model: null,
      effort: null,
      autonomyPolicy: 'code_default',
      codeMode: 'off',
      status: 'active',
      briefJson: null,
      linkedConversationId: null,
      linkedBotId: null,
      approvalRules: [],
      checklist: null,
      createdAt: now,
      updatedAt: now,
    };
    const fakeMsgs: CodeMessage[] = [
      {
        id: 'cm_1',
        workspaceId: 'ws_1',
        codeSessionId: fakeSession.id,
        counterpartCodeSessionId: null,
        authorKind: 'human',
        authorId: 'local-owner',
        turnId: null,
        status: 'completed',
        contentMd: 'Please refactor auth',
        blocks: [],
        createdAt: now,
      },
    ];
    const openChecklist: Checklist = {
      items: [
        { title: 'Audit middleware', status: 'completed' },
        { title: 'Update token parser', status: 'pending' },
      ],
      actorBotId: null,
      actorBotSlug: null,
      turnId: 't_1',
      updatedAt: now,
    };
    const resolvedChecklist: Checklist = {
      items: [
        { title: 'Audit middleware', status: 'completed' },
        { title: 'Update token parser', status: 'skipped' },
      ],
      actorBotId: null,
      actorBotSlug: null,
      turnId: 't_1',
      updatedAt: now,
    };

    const withOpen = buildCodeSessionHandoffContext({
      codeSession: fakeSession,
      fromProviderProfileName: 'Provider A',
      toProviderProfileName: 'Provider B',
      messages: fakeMsgs,
      excludeMessageIds: [],
      checklist: openChecklist,
    });
    expect(withOpen).not.toBeNull();
    expect(withOpen).toContain('Current open checklist (1/2 resolved):');
    expect(withOpen).toContain('- [x] Audit middleware');
    expect(withOpen).toContain('- [ ] Update token parser');

    const withResolved = buildCodeSessionHandoffContext({
      codeSession: fakeSession,
      fromProviderProfileName: 'Provider A',
      toProviderProfileName: 'Provider B',
      messages: fakeMsgs,
      excludeMessageIds: [],
      checklist: resolvedChecklist,
    });
    expect(withResolved).not.toBeNull();
    expect(withResolved).not.toContain('Current open checklist');

    const withNull = buildCodeSessionHandoffContext({
      codeSession: fakeSession,
      fromProviderProfileName: 'Provider A',
      toProviderProfileName: 'Provider B',
      messages: fakeMsgs,
      excludeMessageIds: [],
      checklist: null,
    });
    expect(withNull).not.toBeNull();
    expect(withNull).not.toContain('Current open checklist');

    // 2. End-to-end Conversation provider-switch handoff carries open checklist
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [
          { title: 'Gather requirements', status: 'completed' },
          { title: 'Draft architecture', status: 'pending' },
        ],
      });
      params.onEvent?.({
        type: 'message.delta',
        turnId: turnId ?? 't',
        delta: 'Requirements gathered.',
      });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const convT1 = await api<{ turnId: string }>(
      'POST',
      `/api/v1/conversations/${dm.id}/messages`,
      {
        contentMd: 'Start planning',
        providerProfileId: profileA.id,
      },
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === convT1.turnId,
    );

    let receivedConvHandoffPrompt = '';
    driverBHandler = async (text, params, turnId) => {
      receivedConvHandoffPrompt = text;
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'Continuing on B' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const convT2 = await api<{ turnId: string }>(
      'POST',
      `/api/v1/conversations/${dm.id}/messages`,
      {
        contentMd: 'Continue on provider B',
        providerProfileId: profileB.id,
      },
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === convT2.turnId,
    );
    expect(receivedConvHandoffPrompt).toContain('<session_handoff');
    expect(receivedConvHandoffPrompt).toContain('Current open checklist (1/2 resolved):');
    expect(receivedConvHandoffPrompt).toContain('- [ ] Draft architecture');

    // 3. End-to-end Code Session provider-switch handoff carries open checklist
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [
          { title: 'Clone branch', status: 'completed' },
          { title: 'Implement fix', status: 'pending' },
        ],
      });
      params.onEvent?.({
        type: 'message.delta',
        turnId: turnId ?? 't',
        delta: 'Ready to implement',
      });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const cs = await api<CreateCodeSessionResponse>('POST', '/api/v1/code-sessions', {
      projectId: project.id,
      providerProfileId: profileA.id,
      prompt: 'Fix auth bug',
      createWorktree: false,
    });
    const csId = cs.codeSession.id;
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === cs.turnId,
    );

    await api('PATCH', `/api/v1/code-sessions/${csId}`, {
      providerProfileId: profileB.id,
    });

    let receivedCsHandoffPrompt = '';
    driverBHandler = async (text, params, turnId) => {
      receivedCsHandoffPrompt = text;
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'Continued on B' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const csT2 = await api<SendCodeMessageResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/messages`,
      {
        contentMd: 'Finish the fix',
      },
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === csT2.turnId,
    );
    expect(receivedCsHandoffPrompt).toContain('<session_handoff');
    expect(receivedCsHandoffPrompt).toContain('Current open checklist (1/2 resolved):');
    expect(receivedCsHandoffPrompt).toContain('- [ ] Implement fix');
  });

  it('recovers persisted in_progress checklists to pending on boot crash recovery (scoped by workspaceId)', async () => {
    const { workspace, dm, profileA, project } = await bootstrapWorkspace();
    wsConn = await connectWs(baseUrl, humanToken);

    const cs = await api<CreateCodeSessionResponse>('POST', '/api/v1/code-sessions', {
      projectId: project.id,
      providerProfileId: profileA.id,
      prompt: 'Boot recovery session',
      createWorktree: false,
    });
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === cs.turnId,
    );

    const now = new Date().toISOString();
    const inFlightChecklist: Checklist = {
      items: [
        { title: 'Done step', status: 'completed' },
        { title: 'Stuck step', status: 'in_progress' },
        { title: 'Skipped step', status: 'skipped' },
      ],
      actorBotId: null,
      actorBotSlug: null,
      turnId: 'turn_crashed',
      updatedAt: now,
    };

    await storage.repos.conversations.setChecklist(dm.id, inFlightChecklist);
    await storage.repos.codeSessions.setChecklist(cs.codeSession.id, inFlightChecklist);

    // Seed a second workspace with its own in_progress checklist to verify tenant scoping
    const otherWs: Workspace = {
      ...workspace,
      id: 'ws_other_recovery',
      name: 'Other Workspace',
      rootPath: path.join(tmpDir, 'other-ws'),
      createdAt: now,
      updatedAt: now,
    };
    await storage.repos.workspaces.upsert(otherWs);
    await storage.repos.conversations.upsert({
      id: 'conv_other_recovery',
      workspaceId: otherWs.id,
      kind: 'channel',
      title: 'Other',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      checklist: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.conversations.setChecklist('conv_other_recovery', inFlightChecklist);

    const summary = await runBootCrashRecovery({
      storage,
      workspaceId: workspace.id,
    });
    expect(summary.recoveredChecklists).toBe(2);

    const recoveredConv = await storage.repos.conversations.getById(dm.id);
    expect(recoveredConv?.checklist?.items).toEqual([
      { title: 'Done step', status: 'completed' },
      { title: 'Stuck step', status: 'pending' },
      { title: 'Skipped step', status: 'skipped' },
    ]);

    const recoveredCs = await storage.repos.codeSessions.getById(cs.codeSession.id);
    expect(recoveredCs?.checklist?.items).toEqual([
      { title: 'Done step', status: 'completed' },
      { title: 'Stuck step', status: 'pending' },
      { title: 'Skipped step', status: 'skipped' },
    ]);

    // Other workspace untouched
    const otherConv = await storage.repos.conversations.getById('conv_other_recovery');
    expect(otherConv?.checklist?.items[1]!.status).toBe('in_progress');

    // Audit log records recoveredChecklists
    const audits = await storage.repos.auditLogs.listRecent(workspace.id, 20);
    const recoveryAudit = audits.find((a) => a.action === 'daemon.boot_recovery');
    expect(recoveryAudit?.detail).toMatchObject({ recoveredChecklists: 2 });
  });

  it('enforces 403 (non-human), 404 (missing/wrong workspace), 409 (running turn), and idempotent 200 + WS broadcast on DELETE .../checklist', async () => {
    const { workspace, dm, profileA, project } = await bootstrapWorkspace();
    wsConn = await connectWs(baseUrl, humanToken);

    const now = new Date().toISOString();
    const sampleChecklist: Checklist = {
      items: [{ title: 'Active task', status: 'pending' }],
      actorBotId: null,
      actorBotSlug: null,
      turnId: 'turn_1',
      updatedAt: now,
    };

    // Create a Code Session and wait for initial turn to finish
    const cs = await api<CreateCodeSessionResponse>('POST', '/api/v1/code-sessions', {
      projectId: project.id,
      providerProfileId: profileA.id,
      prompt: 'Init session',
      createWorktree: false,
    });
    const csId = cs.codeSession.id;
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === cs.turnId,
    );

    await storage.repos.conversations.setChecklist(dm.id, sampleChecklist);
    await storage.repos.codeSessions.setChecklist(csId, sampleChecklist);

    // Seed another workspace's Conversation and Code Session for 404 cross-workspace checks
    const otherWs: Workspace = {
      ...workspace,
      id: 'ws_foreign',
      name: 'Foreign WS',
      rootPath: path.join(tmpDir, 'foreign-ws'),
      createdAt: now,
      updatedAt: now,
    };
    await storage.repos.workspaces.upsert(otherWs);
    await storage.repos.providerProfiles.upsert({
      ...profileA,
      id: 'pp_foreign',
      workspaceId: otherWs.id,
    });
    await storage.repos.conversations.upsert({
      id: 'conv_foreign',
      workspaceId: otherWs.id,
      kind: 'channel',
      title: 'Foreign',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      checklist: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.codeSessions.upsert({
      id: 'cs_foreign',
      workspaceId: otherWs.id,
      parentCodeSessionId: null,
      title: 'Foreign CS',
      slug: 'foreign-cs',
      lifecycle: 'collaborative',
      providerProfileId: 'pp_foreign',
      model: null,
      effort: null,
      autonomyPolicy: 'code_default',
      codeMode: 'off',
      status: 'active',
      briefJson: null,
      linkedConversationId: null,
      linkedBotId: null,
      checklist: null,
      createdAt: now,
      updatedAt: now,
    });

    // 1. Non-human actor -> 403 FORBIDDEN
    const botConvRes = await apiRaw('DELETE', `/api/v1/conversations/${dm.id}/checklist`, {
      token: botToken,
    });
    expect(botConvRes.status).toBe(403);
    expect(botConvRes.json).toMatchObject({ code: 'FORBIDDEN' });

    const botCsRes = await apiRaw('DELETE', `/api/v1/code-sessions/${csId}/checklist`, {
      token: botToken,
    });
    expect(botCsRes.status).toBe(403);
    expect(botCsRes.json).toMatchObject({ code: 'FORBIDDEN' });

    // Checklists untouched after 403
    expect((await storage.repos.conversations.getById(dm.id))?.checklist).not.toBeNull();
    expect((await storage.repos.codeSessions.getById(csId))?.checklist).not.toBeNull();

    // 2. Missing ID & wrong workspace -> 404 NOT_FOUND
    for (const url of [
      '/api/v1/conversations/conv_missing/checklist',
      '/api/v1/conversations/conv_foreign/checklist',
      '/api/v1/code-sessions/cs_missing/checklist',
      '/api/v1/code-sessions/cs_foreign/checklist',
    ]) {
      const res = await apiRaw('DELETE', url);
      expect(res.status).toBe(404);
      expect(res.json).toMatchObject({ code: 'NOT_FOUND' });
    }

    // 3. Running turn -> 409 TURN_RUNNING (Conversation)
    const convEntered = createDeferred();
    const convRelease = createDeferred();
    driverAHandler = async (_text, params, turnId) => {
      convEntered.resolve();
      await convRelease.promise;
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const runningConvTurn = await api<{ turnId: string }>(
      'POST',
      `/api/v1/conversations/${dm.id}/messages`,
      { contentMd: 'Hold open' },
    );
    await convEntered.promise;

    const busyConvRes = await apiRaw('DELETE', `/api/v1/conversations/${dm.id}/checklist`);
    expect(busyConvRes.status).toBe(409);
    expect(busyConvRes.json).toMatchObject({ code: 'TURN_RUNNING' });
    expect((await storage.repos.conversations.getById(dm.id))?.checklist).not.toBeNull();

    convRelease.resolve();
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId: string }).turnId === runningConvTurn.turnId,
    );

    // 4. Running turn -> 409 TURN_RUNNING (Code Session)
    const csEntered = createDeferred();
    const csRelease = createDeferred();
    driverAHandler = async (_text, params, turnId) => {
      csEntered.resolve();
      await csRelease.promise;
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const runningCsTurn = await api<SendCodeMessageResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/messages`,
      { contentMd: 'Hold CS open' },
    );
    await csEntered.promise;

    const busyCsRes = await apiRaw('DELETE', `/api/v1/code-sessions/${csId}/checklist`);
    expect(busyCsRes.status).toBe(409);
    expect(busyCsRes.json).toMatchObject({ code: 'TURN_RUNNING' });
    expect((await storage.repos.codeSessions.getById(csId))?.checklist).not.toBeNull();

    csRelease.resolve();
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === runningCsTurn.turnId,
    );

    // 5. Idle -> 200 + persisted null + WS broadcast (Conversation)
    const convDismissRes = await apiRaw('DELETE', `/api/v1/conversations/${dm.id}/checklist`);
    expect(convDismissRes.status).toBe(200);
    expect(convDismissRes.json).toEqual({ conversationId: dm.id, checklist: null });
    expect((await storage.repos.conversations.getById(dm.id))?.checklist).toBeNull();
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'conversation.checklist_updated' &&
        (e.payload as { conversationId: string; checklist: Checklist | null }).conversationId ===
          dm.id &&
        (e.payload as { checklist: Checklist | null }).checklist === null,
    );

    // Idempotent repeat when already null
    const convDismissAgain = await apiRaw('DELETE', `/api/v1/conversations/${dm.id}/checklist`);
    expect(convDismissAgain.status).toBe(200);
    expect(convDismissAgain.json).toEqual({ conversationId: dm.id, checklist: null });

    // 6. Idle -> 200 + persisted null + WS broadcast (Code Session)
    const csDismissRes = await apiRaw('DELETE', `/api/v1/code-sessions/${csId}/checklist`);
    expect(csDismissRes.status).toBe(200);
    expect(csDismissRes.json).toEqual({ codeSessionId: csId, checklist: null });
    expect((await storage.repos.codeSessions.getById(csId))?.checklist).toBeNull();
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.checklist_updated' &&
        (e.payload as { codeSessionId: string; checklist: Checklist | null }).codeSessionId ===
          csId &&
        (e.payload as { checklist: Checklist | null }).checklist === null,
    );

    // Idempotent repeat when already null
    const csDismissAgain = await apiRaw('DELETE', `/api/v1/code-sessions/${csId}/checklist`);
    expect(csDismissAgain.status).toBe(200);
    expect(csDismissAgain.json).toEqual({ codeSessionId: csId, checklist: null });
  });

  it('ignores late plan.updated events emitted after turn completion, interruption, or dismissal', async () => {
    const { dm, profileA, project } = await bootstrapWorkspace();
    wsConn = await connectWs(baseUrl, humanToken);

    // 1. Conversation: late plan.updated after turn completion & after dismissal
    let capturedConvOnEvent: SpawnSessionParams['onEvent'];
    driverAHandler = async (_text, params, turnId) => {
      capturedConvOnEvent = params.onEvent;
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [
          { title: 'Step A', status: 'completed' },
          { title: 'Step B', status: 'in_progress' },
        ],
      });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const convTurn = await api<{ turnId: string }>(
      'POST',
      `/api/v1/conversations/${dm.id}/messages`,
      { contentMd: 'Complete with late event' },
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === convTurn.turnId,
    );
    expect((await storage.repos.conversations.getById(dm.id))?.checklist?.items).toEqual([
      { title: 'Step A', status: 'completed' },
      { title: 'Step B', status: 'pending' },
    ]);

    const convEventsAfterComplete = wsConn.events.filter(
      (e) =>
        e.type === 'conversation.checklist_updated' &&
        (e.payload as { conversationId: string }).conversationId === dm.id,
    ).length;

    // Emit late plan.updated AFTER turn completion
    capturedConvOnEvent?.({
      type: 'plan.updated',
      turnId: convTurn.turnId,
      steps: [{ title: 'Late zombie step', status: 'in_progress' }],
    });
    await new Promise((r) => setTimeout(r, 50));

    expect((await storage.repos.conversations.getById(dm.id))?.checklist?.items).toEqual([
      { title: 'Step A', status: 'completed' },
      { title: 'Step B', status: 'pending' },
    ]);
    expect(
      wsConn.events.filter(
        (e) =>
          e.type === 'conversation.checklist_updated' &&
          (e.payload as { conversationId: string }).conversationId === dm.id,
      ).length,
    ).toBe(convEventsAfterComplete);

    // Dismiss checklist, then emit another late plan.updated -> must stay null
    await api('DELETE', `/api/v1/conversations/${dm.id}/checklist`);
    expect((await storage.repos.conversations.getById(dm.id))?.checklist).toBeNull();

    capturedConvOnEvent?.({
      type: 'plan.updated',
      turnId: convTurn.turnId,
      steps: [{ title: 'Post-dismiss zombie step', status: 'in_progress' }],
    });
    await new Promise((r) => setTimeout(r, 50));
    expect((await storage.repos.conversations.getById(dm.id))?.checklist).toBeNull();

    // 2. Conversation: late plan.updated after turn interruption
    const convIntEntered = createDeferred();
    let capturedConvIntOnEvent: SpawnSessionParams['onEvent'];
    driverAHandler = async (_text, params, turnId, cancelSignal) => {
      capturedConvIntOnEvent = params.onEvent;
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [{ title: 'Interruptible step', status: 'in_progress' }],
      });
      convIntEntered.resolve();
      await new Promise<void>((resolve) => {
        if (cancelSignal.cancelled) return resolve();
        cancelSignal.onCancel(resolve);
      });
      params.onEvent?.({ type: 'turn.interrupted', turnId: turnId ?? 't', reason: 'cancelled' });
    };
    const convIntTurn = await api<{ turnId: string }>(
      'POST',
      `/api/v1/conversations/${dm.id}/messages`,
      { contentMd: 'Interrupt with late event' },
    );
    await convIntEntered.promise;
    await api('POST', `/api/v1/conversations/${dm.id}/turns/${convIntTurn.turnId}/cancel`);
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'turn.interrupted' &&
        (e.payload as { turnId: string }).turnId === convIntTurn.turnId,
    );
    expect((await storage.repos.conversations.getById(dm.id))?.checklist?.items).toEqual([
      { title: 'Interruptible step', status: 'pending' },
    ]);

    capturedConvIntOnEvent?.({
      type: 'plan.updated',
      turnId: convIntTurn.turnId,
      steps: [{ title: 'Post-interrupt zombie', status: 'in_progress' }],
    });
    await new Promise((r) => setTimeout(r, 50));
    expect((await storage.repos.conversations.getById(dm.id))?.checklist?.items).toEqual([
      { title: 'Interruptible step', status: 'pending' },
    ]);

    // 3. Code Session: late plan.updated after completion, dismissal, and interruption
    let capturedCsOnEvent: SpawnSessionParams['onEvent'];
    driverAHandler = async (_text, params, turnId) => {
      capturedCsOnEvent = params.onEvent;
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [{ title: 'CS step', status: 'in_progress' }],
      });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const cs = await api<CreateCodeSessionResponse>('POST', '/api/v1/code-sessions', {
      projectId: project.id,
      providerProfileId: profileA.id,
      prompt: 'CS late plan test',
      createWorktree: false,
    });
    const csId = cs.codeSession.id;
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === cs.turnId,
    );
    expect((await storage.repos.codeSessions.getById(csId))?.checklist?.items).toEqual([
      { title: 'CS step', status: 'pending' },
    ]);

    capturedCsOnEvent?.({
      type: 'plan.updated',
      turnId: cs.turnId,
      steps: [{ title: 'CS late zombie', status: 'in_progress' }],
    });
    await new Promise((r) => setTimeout(r, 50));
    expect((await storage.repos.codeSessions.getById(csId))?.checklist?.items).toEqual([
      { title: 'CS step', status: 'pending' },
    ]);

    await api('DELETE', `/api/v1/code-sessions/${csId}/checklist`);
    expect((await storage.repos.codeSessions.getById(csId))?.checklist).toBeNull();

    capturedCsOnEvent?.({
      type: 'plan.updated',
      turnId: cs.turnId,
      steps: [{ title: 'CS post-dismiss zombie', status: 'in_progress' }],
    });
    await new Promise((r) => setTimeout(r, 50));
    expect((await storage.repos.codeSessions.getById(csId))?.checklist).toBeNull();

    // Code Session interruption + late plan.updated
    const csIntEntered = createDeferred();
    let capturedCsIntOnEvent: SpawnSessionParams['onEvent'];
    driverAHandler = async (_text, params, turnId, cancelSignal) => {
      capturedCsIntOnEvent = params.onEvent;
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [{ title: 'CS interrupt step', status: 'in_progress' }],
      });
      csIntEntered.resolve();
      await new Promise<void>((resolve) => {
        if (cancelSignal.cancelled) return resolve();
        cancelSignal.onCancel(resolve);
      });
      params.onEvent?.({ type: 'turn.interrupted', turnId: turnId ?? 't', reason: 'cancelled' });
    };
    const csIntTurn = await api<SendCodeMessageResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/messages`,
      { contentMd: 'Interrupt CS turn' },
    );
    await csIntEntered.promise;
    await api('POST', `/api/v1/code-sessions/${csId}/stop`);
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_interrupted' &&
        (e.payload as { turnId: string }).turnId === csIntTurn.turnId,
    );
    expect((await storage.repos.codeSessions.getById(csId))?.checklist?.items).toEqual([
      { title: 'CS interrupt step', status: 'pending' },
    ]);

    capturedCsIntOnEvent?.({
      type: 'plan.updated',
      turnId: csIntTurn.turnId,
      steps: [{ title: 'CS post-interrupt zombie', status: 'in_progress' }],
    });
    await new Promise((r) => setTimeout(r, 50));
    expect((await storage.repos.codeSessions.getById(csId))?.checklist?.items).toEqual([
      { title: 'CS interrupt step', status: 'pending' },
    ]);
  });

  it('preserves live checklists in both SQLite and response payloads on PATCH conversations and code-sessions', async () => {
    const { dm, profileA, project } = await bootstrapWorkspace();
    wsConn = await connectWs(baseUrl, humanToken);

    // 1. Conversation PATCH preserves live checklist
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [
          { title: 'Design schema', status: 'completed' },
          { title: 'Ship endpoint', status: 'pending' },
        ],
      });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const convTurn = await api<{ turnId: string }>(
      'POST',
      `/api/v1/conversations/${dm.id}/messages`,
      { contentMd: 'Plan conversation work' },
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === convTurn.turnId,
    );

    const patchedConv = await api<Conversation>('PATCH', `/api/v1/conversations/${dm.id}`, {
      title: 'Renamed Alpha DM',
      topic: 'Updated topic',
    });
    expect(patchedConv.title).toBe('Renamed Alpha DM');
    expect(patchedConv.topic).toBe('Updated topic');
    expect(patchedConv.checklist?.items).toEqual([
      { title: 'Design schema', status: 'completed' },
      { title: 'Ship endpoint', status: 'pending' },
    ]);

    const storedConv = await storage.repos.conversations.getById(dm.id);
    expect(storedConv?.checklist).toEqual(patchedConv.checklist);

    // 2. Code Session PATCH preserves live checklist
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [
          { title: 'Inspect tests', status: 'completed' },
          { title: 'Apply patch', status: 'pending' },
        ],
      });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const cs = await api<CreateCodeSessionResponse>('POST', '/api/v1/code-sessions', {
      projectId: project.id,
      providerProfileId: profileA.id,
      prompt: 'Plan code work',
      createWorktree: false,
    });
    const csId = cs.codeSession.id;
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === cs.turnId,
    );

    const patchedCs = await api<UpdateCodeSessionResponse>(
      'PATCH',
      `/api/v1/code-sessions/${csId}`,
      {
        title: 'Renamed Code Session',
      },
    );
    expect(patchedCs.codeSession.title).toBe('Renamed Code Session');
    expect(patchedCs.codeSession.checklist?.items).toEqual([
      { title: 'Inspect tests', status: 'completed' },
      { title: 'Apply patch', status: 'pending' },
    ]);

    const storedCs = await storage.repos.codeSessions.getById(csId);
    expect(storedCs?.checklist).toEqual(patchedCs.codeSession.checklist);
  });

  it('preserves checklist on idle and mid-turn Code Session archive (finalizing in_progress -> pending) and restores on reopen', async () => {
    const { profileA, project } = await bootstrapWorkspace();
    wsConn = await connectWs(baseUrl, humanToken);

    // 1. Idle archive & reopen preserves open checklist
    driverAHandler = async (_text, params, turnId) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [
          { title: 'Audit logs', status: 'completed' },
          { title: 'Write summary', status: 'pending' },
        ],
      });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };
    const cs = await api<CreateCodeSessionResponse>('POST', '/api/v1/code-sessions', {
      projectId: project.id,
      providerProfileId: profileA.id,
      prompt: 'Idle archive test',
      createWorktree: false,
    });
    const csId = cs.codeSession.id;
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === cs.turnId,
    );

    const archivedIdle = await api<ArchiveCodeSessionResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/archive`,
      {},
    );
    expect(archivedIdle.codeSession.status).toBe('archived');
    expect(archivedIdle.codeSession.checklist?.items).toEqual([
      { title: 'Audit logs', status: 'completed' },
      { title: 'Write summary', status: 'pending' },
    ]);
    expect((await storage.repos.codeSessions.getById(csId))?.checklist?.items).toEqual([
      { title: 'Audit logs', status: 'completed' },
      { title: 'Write summary', status: 'pending' },
    ]);

    const reopenedIdle = await api<ReopenCodeSessionResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/reopen`,
    );
    expect(reopenedIdle.codeSession.status).toBe('active');
    expect(reopenedIdle.codeSession.checklist?.items).toEqual([
      { title: 'Audit logs', status: 'completed' },
      { title: 'Write summary', status: 'pending' },
    ]);

    // 2. Mid-turn archive finalizes in_progress -> pending in response, WS broadcast, SQLite, and reopen
    const enteredMidTurn = createDeferred();
    driverAHandler = async (_text, params, turnId, cancelSignal) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [
          { title: 'Prep build', status: 'completed' },
          { title: 'Compile bundle', status: 'in_progress' },
        ],
      });
      enteredMidTurn.resolve();
      await new Promise<void>((resolve) => {
        if (cancelSignal.cancelled) return resolve();
        cancelSignal.onCancel(resolve);
      });
      params.onEvent?.({ type: 'turn.interrupted', turnId: turnId ?? 't', reason: 'cancelled' });
    };

    const midTurn = await api<SendCodeMessageResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/messages`,
      { contentMd: 'Start long build' },
    );
    await enteredMidTurn.promise;
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.checklist_updated' &&
        (e.payload as { codeSessionId: string; checklist: Checklist | null }).codeSessionId ===
          csId &&
        (e.payload as { checklist: Checklist | null }).checklist?.turnId === midTurn.turnId,
    );

    const archivedMid = await api<ArchiveCodeSessionResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/archive`,
      {},
    );
    expect(archivedMid.codeSession.status).toBe('archived');
    expect(archivedMid.codeSession.checklist?.items).toEqual([
      { title: 'Prep build', status: 'completed' },
      { title: 'Compile bundle', status: 'pending' },
    ]);

    const archivedWs = await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.archived' &&
        (e.payload as { codeSession: CodeSession }).codeSession.id === csId &&
        (e.payload as { codeSession: CodeSession }).codeSession.checklist?.turnId ===
          midTurn.turnId,
    );
    expect(
      (archivedWs.payload as { codeSession: CodeSession }).codeSession.checklist?.items,
    ).toEqual([
      { title: 'Prep build', status: 'completed' },
      { title: 'Compile bundle', status: 'pending' },
    ]);

    expect((await storage.repos.codeSessions.getById(csId))?.checklist?.items).toEqual([
      { title: 'Prep build', status: 'completed' },
      { title: 'Compile bundle', status: 'pending' },
    ]);

    const reopenedMid = await api<ReopenCodeSessionResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/reopen`,
    );
    expect(reopenedMid.codeSession.status).toBe('active');
    expect(reopenedMid.codeSession.checklist?.items).toEqual([
      { title: 'Prep build', status: 'completed' },
      { title: 'Compile bundle', status: 'pending' },
    ]);
    const fetchedAfterReopen = await api<GetCodeSessionResponse>(
      'GET',
      `/api/v1/code-sessions/${csId}`,
    );
    expect(fetchedAfterReopen.codeSession.checklist?.items).toEqual([
      { title: 'Prep build', status: 'completed' },
      { title: 'Compile bundle', status: 'pending' },
    ]);
  });

  it('returns 409 TURN_RUNNING on DELETE /conversations/:id/checklist while a turn is cancelling before finalization completes', async () => {
    const { dm } = await bootstrapWorkspace();
    wsConn = await connectWs(baseUrl, humanToken);

    const planEmitted = createDeferred();
    const cancelObserved = createDeferred();
    const releaseCancelFinish = createDeferred();

    driverAHandler = async (_text, params, turnId, cancelSignal) => {
      params.onEvent?.({
        type: 'plan.updated',
        turnId: turnId ?? 't',
        steps: [{ title: 'Cancelling work', status: 'in_progress' }],
      });
      planEmitted.resolve();
      await new Promise<void>((resolve) => {
        if (cancelSignal.cancelled) return resolve();
        cancelSignal.onCancel(resolve);
      });
      cancelObserved.resolve();
      // Hold prompt open after cancellation has been requested, before finalization runs
      await releaseCancelFinish.promise;
      params.onEvent?.({ type: 'turn.interrupted', turnId: turnId ?? 't', reason: 'cancelled' });
    };

    const sendRes = await api<{ turnId: string }>(
      'POST',
      `/api/v1/conversations/${dm.id}/messages`,
      { contentMd: 'Run cancellable task' },
    );
    await planEmitted.promise;
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'conversation.checklist_updated' &&
        (e.payload as { conversationId: string; checklist: Checklist | null }).conversationId ===
          dm.id &&
        (e.payload as { checklist: Checklist | null }).checklist?.turnId === sendRes.turnId,
    );

    // Request cancellation — turn.cancelled becomes true while prompt/finalization is still winding down
    await api('POST', `/api/v1/conversations/${dm.id}/turns/${sendRes.turnId}/cancel`);
    await cancelObserved.promise;

    // Dismissing while cancelling MUST fail with 409 TURN_RUNNING and MUST NOT race with finalization
    const dismissDuringCancel = await apiRaw('DELETE', `/api/v1/conversations/${dm.id}/checklist`);
    expect(dismissDuringCancel.status).toBe(409);
    expect(dismissDuringCancel.json).toMatchObject({ code: 'TURN_RUNNING' });
    expect((await storage.repos.conversations.getById(dm.id))?.checklist?.items).toEqual([
      { title: 'Cancelling work', status: 'in_progress' },
    ]);

    // Allow turn finalization to complete
    releaseCancelFinish.resolve();
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'turn.interrupted' &&
        (e.payload as { turnId: string }).turnId === sendRes.turnId,
    );
    expect((await storage.repos.conversations.getById(dm.id))?.checklist?.items).toEqual([
      { title: 'Cancelling work', status: 'pending' },
    ]);

    // Once finalized and removed from activeTurns, dismiss succeeds cleanly
    const dismissAfterCancel = await apiRaw('DELETE', `/api/v1/conversations/${dm.id}/checklist`);
    expect(dismissAfterCancel.status).toBe(200);
    expect(dismissAfterCancel.json).toEqual({ conversationId: dm.id, checklist: null });
    expect((await storage.repos.conversations.getById(dm.id))?.checklist).toBeNull();
  });

  it('drains back-to-back in-turn plan.updated events emitted right before turn.completed', async () => {
    const { dm, profileA, project } = await bootstrapWorkspace();
    wsConn = await connectWs(baseUrl, humanToken);

    // 1. Conversation: emit two back-to-back plan updates immediately before turn.completed
    driverAHandler = async (_text, params, turnId) => {
      const tid = turnId ?? 't';
      params.onEvent?.({
        type: 'plan.updated',
        turnId: tid,
        steps: [
          { title: 'Step A', status: 'completed' },
          { title: 'Step B', status: 'in_progress' },
        ],
      });
      params.onEvent?.({
        type: 'plan.updated',
        turnId: tid,
        steps: [
          { title: 'Step A', status: 'completed' },
          { title: 'Step B', status: 'completed' },
        ],
      });
      params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'All done.' });
      params.onEvent?.({ type: 'turn.completed', turnId: tid });
    };

    const convRes = await api<{ turnId: string }>(
      'POST',
      `/api/v1/conversations/${dm.id}/messages`,
      { contentMd: 'Finish both steps', providerProfileId: profileA.id },
    );
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === convRes.turnId,
    );
    expect((await storage.repos.conversations.getById(dm.id))?.checklist?.items).toEqual([
      { title: 'Step A', status: 'completed' },
      { title: 'Step B', status: 'completed' },
    ]);

    // 2. Code Session: emit two back-to-back plan updates immediately before turn.completed
    driverAHandler = async (_text, params, turnId) => {
      const tid = turnId ?? 't';
      params.onEvent?.({
        type: 'plan.updated',
        turnId: tid,
        steps: [
          { title: 'CS Step 1', status: 'completed' },
          { title: 'CS Step 2', status: 'in_progress' },
        ],
      });
      params.onEvent?.({
        type: 'plan.updated',
        turnId: tid,
        steps: [
          { title: 'CS Step 1', status: 'completed' },
          { title: 'CS Step 2', status: 'completed' },
        ],
      });
      params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Code done.' });
      params.onEvent?.({ type: 'turn.completed', turnId: tid });
    };

    const created = await api<CreateCodeSessionResponse>('POST', '/api/v1/code-sessions', {
      projectId: project.id,
      providerProfileId: profileA.id,
      prompt: 'Finish both CS steps',
      createWorktree: false,
    });
    await waitForWsEvent(
      wsConn.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === created.turnId,
    );
    expect(
      (await storage.repos.codeSessions.getById(created.codeSession.id))?.checklist?.items,
    ).toEqual([
      { title: 'CS Step 1', status: 'completed' },
      { title: 'CS Step 2', status: 'completed' },
    ]);
  });
});
