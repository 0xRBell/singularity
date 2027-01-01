import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkPathAccess,
  type AcpSessionHandle,
  type DetectionResult,
  type IsolationPolicy,
  type PermissionRequest,
  type PermissionResolution,
  type ProviderDriver,
  type SpawnSessionParams,
} from '@singularity/acp';
import {
  AutonomyPolicySchema,
  BotMemoryOverviewSchema,
  ProviderProfileSchema,
  WorkspaceSettingsSchema,
  type Bot,
  type ProviderProfile,
  type Workspace,
} from '@singularity/contracts';
import {
  createSqliteStorageProvider,
  initBotHomeDirectory,
  type StorageProvider,
} from '@singularity/storage';
import { LocalTokenAuthStrategy } from '../auth.js';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import { startDaemonServer, type RunningDaemon } from '../server.js';
import { WsHub } from '../ws-hub.js';
import {
  buildMemoryGardenPrompt,
  computeLastCronRunMs,
  MemoryGardenConflictError,
  MemoryGardener,
  parseContradictionsFromResponse,
} from './memory-gardener.js';

function createScriptedGardenDriver(opts: {
  id?: string;
  onPrompt: (ctx: {
    text: string;
    turnId: string;
    params: SpawnSessionParams;
    requestPermission: (req: PermissionRequest) => Promise<PermissionResolution>;
    emitDelta: (delta: string) => void;
    emitCompleted: () => void;
    emitFailed: (error: string) => void;
  }) => Promise<void>;
}): {
  driver: ProviderDriver;
  spawnedCount: () => number;
  closedCount: () => number;
} {
  const id = opts.id ?? 'mock-garden';
  let spawns = 0;
  let closes = 0;

  const driver: ProviderDriver = {
    id,
    displayName: 'Mock Garden Driver',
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
      spawns += 1;
      const acpSessionId = `acp_garden_${spawns}`;

      return {
        acpSessionId,
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'append',
          supportsMcpStdio: false,
          supportsMcpHttp: false,
          supportsMultimodal: false,
          supportsModelSelection: false,
          supportsPermissionRequests: true,
        },
        async prompt(text: string, turnId?: string) {
          const effectiveTurnId = turnId ?? 'garden_turn';
          await opts.onPrompt({
            text,
            turnId: effectiveTurnId,
            params,
            requestPermission: (req) =>
              params.onPermissionRequest
                ? params.onPermissionRequest(req)
                : Promise.resolve({ decision: 'deny' }),
            emitDelta: (delta) =>
              params.onEvent?.({ type: 'message.delta', turnId: effectiveTurnId, delta }),
            emitCompleted: () =>
              params.onEvent?.({ type: 'turn.completed', turnId: effectiveTurnId }),
            emitFailed: (error) =>
              params.onEvent?.({ type: 'turn.failed', turnId: effectiveTurnId, error }),
          });
        },
        async cancel() {
          // noop
        },
        async close() {
          closes += 1;
        },
      };
    },
    async resumeSession(params) {
      return this.spawnSession(params);
    },
  };

  return {
    driver,
    spawnedCount: () => spawns,
    closedCount: () => closes,
  };
}

describe('MemoryGardener & Bot Memory HTTP API', () => {
  let tmpDir: string;
  let workspaceRoot: string;
  let storage: StorageProvider;
  let wsHub: WsHub;
  let workspace: Workspace;
  let profile: ProviderProfile;
  let bot: Bot;
  let daemon: RunningDaemon | null = null;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-garden-test-'));
    workspaceRoot = path.join(tmpDir, 'workspace');
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(path.join(workspaceRoot, 'shared'), { recursive: true });

    storage = createSqliteStorageProvider({ dbPath: path.join(tmpDir, 'test.db') });
    await storage.migrate();
    wsHub = new WsHub();

    const now = new Date().toISOString();
    workspace = await storage.repos.workspaces.upsert({
      id: 'ws_default',
      name: 'Test Workspace',
      rootPath: workspaceRoot,
      baseSystemPrompt: '',
      maxAutonomousHops: 4,
      isolationGlobalEnabled: false,
      settings: WorkspaceSettingsSchema.parse({}),
      initialized: true,
      createdAt: now,
      updatedAt: now,
    });

    profile = await storage.repos.providerProfiles.upsert(
      ProviderProfileSchema.parse({
        id: 'prof_garden',
        workspaceId: workspace.id,
        name: 'Garden Provider',
        driverId: 'mock-garden',
        authStatus: 'authenticated',
        defaultModel: 'mock-model',
        defaultReasoningLevel: null,
        createdAt: now,
        updatedAt: now,
      }),
    );

    bot = await storage.repos.bots.upsert({
      id: 'bot_maya',
      workspaceId: workspace.id,
      slug: 'maya',
      name: 'Maya',
      description: 'Test Bot',
      avatar: { kind: 'emoji', value: '🌱' },
      defaultProviderProfileId: profile.id,
      defaultModel: null,
      defaultReasoningLevel: null,
      instructions: '',
      overrideBasePrompt: false,
      autonomyPolicy: AutonomyPolicySchema.parse({}),
      isolationEnabled: false,
      mcpOverrides: {},
      skillOverrides: {},
      memorySettings: {
        rotationOverride: null,
        gardening: {
          enabled: true,
          cron: '0 3 * * 0',
          notifyOnContradictions: true,
        },
      },
      lastGardenedAt: null,
      lastGardenSummary: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    await initBotHomeDirectory(workspaceRoot, bot.slug);
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = null;
    }
    wsHub.closeAll();
    await storage.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('0. gardening prompt classifies cognitive types, decays episodic notes, and forbids chat-summary residue', () => {
    const prompt = buildMemoryGardenPrompt({
      botSlug: 'maya',
      activeFiles: ['MEMORY.md', 'legacy.md', 'semantic/preferences.md'],
    });
    expect(prompt).toContain('Semantic Memory');
    expect(prompt).toContain('Procedural Memory');
    expect(prompt).toContain('Episodic Memory');
    expect(prompt).toContain('Working Memory');
    expect(prompt).toContain('semantic/preferences.md');
    expect(prompt).toContain('Unclassified Warm files');
    expect(prompt).toContain('older than 90 days');
    expect(prompt).toContain('Pull Request changelog');
    expect(prompt).toContain('CSS-token');
    expect(prompt).toContain('Salience gate');
    expect(prompt).toContain('CONTRADICTIONS:');
  });

  it('1. short-circuits with status skipped and zero driver spawns when memory/ has no active files', async () => {
    // Only an archive file and a handoff file exist — should still count as 0 active files
    const memDir = path.join(workspaceRoot, 'bots', bot.slug, 'memory');
    await fs.mkdir(path.join(memDir, 'archive'), { recursive: true });
    await fs.writeFile(path.join(memDir, 'archive', 'old.md'), 'archived', 'utf8');
    await fs.writeFile(path.join(memDir, 'handoff-conv1.md'), 'handoff', 'utf8');

    const scripted = createScriptedGardenDriver({
      onPrompt: async () => {
        throw new Error('Driver should not be spawned on empty memory/');
      },
    });
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [scripted.driver],
      getDriver: (id) => (id === scripted.driver.id ? scripted.driver : undefined),
    };

    const gardener = new MemoryGardener({ storage, runtime, wsHub });
    const run = await gardener.runGardenForBot(workspace.id, bot.id, 'manual');

    expect(run.status).toBe('skipped');
    expect(run.summary).toBe('No memory files to garden');
    expect(run.filesUpdated).toBe(0);
    expect(run.filesArchived).toBe(0);
    expect(scripted.spawnedCount()).toBe(0);

    const updatedBot = await storage.repos.bots.getById(bot.id);
    expect(updatedBot?.lastGardenedAt).toBe(run.finishedAt);
    expect(updatedBot?.lastGardenSummary).toBe('No memory files to garden');

    const storedRuns = await storage.repos.memoryGardenRuns.listByBot(workspace.id, bot.id, 5);
    expect(storedRuns).toHaveLength(1);
    expect(storedRuns[0]?.status).toBe('skipped');
  });

  it('2. runs sandboxed gardening pass, updates MEMORY.md, archives stale file, and denies shell/private/shared permissions', async () => {
    const memDir = path.join(workspaceRoot, 'bots', bot.slug, 'memory');
    const privateDir = path.join(workspaceRoot, 'bots', bot.slug, 'private');
    const sharedDir = path.join(workspaceRoot, 'shared');
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), '# Memory\n- Old fact\n', 'utf8');
    await fs.writeFile(path.join(memDir, 'stale-sprint.md'), '# Sprint 1 (completed)\n', 'utf8');
    await fs.writeFile(path.join(privateDir, 'secret.md'), 'TOP SECRET', 'utf8');
    await fs.writeFile(path.join(sharedDir, 'team.md'), 'SHARED DOC', 'utf8');

    const permissionResults: Record<string, PermissionResolution['decision']> = {};

    let gardenPrompt = '';
    const scripted = createScriptedGardenDriver({
      onPrompt: async ({ text, turnId, params, requestPermission, emitDelta, emitCompleted }) => {
        gardenPrompt = text;
        const makeReq = (
          id: string,
          category: PermissionRequest['category'],
          title: string,
          payload: Record<string, unknown>,
        ): PermissionRequest => ({
          requestId: id,
          turnId,
          acpSessionId: 'acp_garden_1',
          category,
          title,
          payload,
          options: [],
        });

        // Test allowed memory/ operations
        const allowWriteMem = await requestPermission(
          makeReq('req_1', 'file_write', 'Write MEMORY.md', {
            toolName: 'write_text_file',
            path: 'MEMORY.md',
          }),
        );
        permissionResults.writeMemory = allowWriteMem.decision;

        const allowBrowseMem = await requestPermission(
          makeReq('req_2', 'mcp_tool', 'Browse memory/', {
            toolName: 'workspace_browse',
            path: params.cwd,
          }),
        );
        permissionResults.browseMemory = allowBrowseMem.decision;

        // Test denied operations: shell, private/, shared/, external MCP tool
        const denyShell = await requestPermission(
          makeReq('req_3', 'shell', 'Run shell', { command: 'rm -rf /' }),
        );
        permissionResults.shell = denyShell.decision;

        const denyPrivate = await requestPermission(
          makeReq('req_4', 'file_write', 'Read private', {
            toolName: 'read_text_file',
            path: '../private/secret.md',
          }),
        );
        permissionResults.privateDir = denyPrivate.decision;

        const denyShared = await requestPermission(
          makeReq('req_5', 'file_write', 'Write shared', {
            toolName: 'write_text_file',
            path: path.join(sharedDir, 'team.md'),
          }),
        );
        permissionResults.sharedDir = denyShared.decision;

        const denyExternalMcp = await requestPermission(
          makeReq('req_6', 'mcp_tool', 'External MCP', {
            toolName: 'github__create_issue',
            path: 'MEMORY.md',
          }),
        );
        permissionResults.externalMcp = denyExternalMcp.decision;

        // Perform legitimate memory updates inside memory/
        await fs.writeFile(
          path.join(params.cwd, 'MEMORY.md'),
          '# Memory\n- Consolidated durable fact\n',
          'utf8',
        );
        await fs.mkdir(path.join(params.cwd, 'archive'), { recursive: true });
        await fs.rename(
          path.join(params.cwd, 'stale-sprint.md'),
          path.join(params.cwd, 'archive', 'stale-sprint.md'),
        );

        emitDelta('Consolidated MEMORY.md and archived completed sprint notes.');
        emitCompleted();
      },
    });

    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [scripted.driver],
      getDriver: (id) => (id === scripted.driver.id ? scripted.driver : undefined),
    };

    const gardener = new MemoryGardener({ storage, runtime, wsHub });
    const run = await gardener.runGardenForBot(workspace.id, bot.id, 'manual');

    expect(permissionResults).toEqual({
      writeMemory: 'approve_once',
      browseMemory: 'approve_once',
      shell: 'deny',
      privateDir: 'deny',
      sharedDir: 'deny',
      externalMcp: 'deny',
    });

    expect(gardenPrompt).toContain('Semantic Memory');
    expect(gardenPrompt).toContain('archive episodic notes older than 90 days');
    expect(run.status).toBe('completed');
    expect(run.filesUpdated).toBe(1);
    expect(run.filesArchived).toBe(1);
    expect(run.contradictionsFlagged).toBe(0);
    expect(run.summary).toContain('Consolidated MEMORY.md');
    expect(scripted.spawnedCount()).toBe(1);
    expect(scripted.closedCount()).toBe(1);

    const updatedBot = await storage.repos.bots.getById(bot.id);
    expect(updatedBot?.lastGardenedAt).toBe(run.finishedAt);
    expect(updatedBot?.lastGardenSummary).toBe(run.summary);

    // No Direct Chat notification when 0 contradictions
    const directChat = await storage.repos.conversations.findDirectChat(workspace.id, bot.id);
    expect(directChat).toBeNull();
  });

  it('3. notifies Direct Chat on contradictions when notifyOnContradictions is true, and stays silent when false', async () => {
    const memDir = path.join(workspaceRoot, 'bots', bot.slug, 'memory');
    await fs.writeFile(
      path.join(memDir, 'MEMORY.md'),
      '# Memory\n- Use tabs\n- Use spaces\n',
      'utf8',
    );

    const scripted = createScriptedGardenDriver({
      onPrompt: async ({ emitDelta, emitCompleted }) => {
        emitDelta(
          [
            'Reviewed MEMORY.md and spotted a standing style conflict.',
            '',
            'CONTRADICTIONS:',
            '- Formatting rule conflicts: "Use tabs" vs "Use spaces" in MEMORY.md',
            '- Deploy window conflicts: "Fridays allowed" vs "No Friday deploys"',
          ].join('\n'),
        );
        emitCompleted();
      },
    });
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [scripted.driver],
      getDriver: (id) => (id === scripted.driver.id ? scripted.driver : undefined),
    };

    const gardener = new MemoryGardener({ storage, runtime, wsHub });
    const run1 = await gardener.runGardenForBot(workspace.id, bot.id, 'scheduled');

    expect(run1.status).toBe('completed');
    expect(run1.contradictionsFlagged).toBe(2);

    const directChat = await storage.repos.conversations.findDirectChat(workspace.id, bot.id);
    expect(directChat).not.toBeNull();
    const msgsAfterFirst = await storage.repos.messages.listByConversation(directChat!.id);
    expect(msgsAfterFirst).toHaveLength(1);
    expect(msgsAfterFirst[0]?.actor.kind).toBe('bot');
    expect(msgsAfterFirst[0]?.contentMd).toContain('Use tabs');
    expect(msgsAfterFirst[0]?.contentMd).toContain('No Friday deploys');

    // Now disable notifyOnContradictions and run again — should NOT post another message
    await storage.repos.bots.upsert({
      ...(await storage.repos.bots.getById(bot.id))!,
      memorySettings: {
        rotationOverride: null,
        gardening: {
          enabled: true,
          cron: '0 3 * * 0',
          notifyOnContradictions: false,
        },
      },
    });

    const run2 = await gardener.runGardenForBot(workspace.id, bot.id, 'manual');
    expect(run2.status).toBe('completed');
    expect(run2.contradictionsFlagged).toBe(2);

    const msgsAfterSecond = await storage.repos.messages.listByConversation(directChat!.id);
    expect(msgsAfterSecond).toHaveLength(1);

    // Also verify JSON-format contradiction parser helper
    expect(
      parseContradictionsFromResponse(
        'Summary\n```json\n{"contradictions":["Rule A vs Rule B"]}\n```',
      ),
    ).toEqual(['Rule A vs Rule B']);
  });

  it('4. enforces concurrency guard and throws 409 Conflict when gardening is already running for that Bot', async () => {
    const memDir = path.join(workspaceRoot, 'bots', bot.slug, 'memory');
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), '# Memory\n', 'utf8');

    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let allowFinish!: () => void;
    const waitToFinish = new Promise<void>((resolve) => {
      allowFinish = resolve;
    });

    const scripted = createScriptedGardenDriver({
      onPrompt: async ({ emitDelta, emitCompleted }) => {
        releaseFirst();
        await waitToFinish;
        emitDelta('Done.');
        emitCompleted();
      },
    });
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [scripted.driver],
      getDriver: (id) => (id === scripted.driver.id ? scripted.driver : undefined),
    };

    const gardener = new MemoryGardener({ storage, runtime, wsHub });

    const firstRunPromise = gardener.runGardenForBot(workspace.id, bot.id, 'manual');
    await firstEntered;

    await expect(gardener.runGardenForBot(workspace.id, bot.id, 'manual')).rejects.toMatchObject({
      statusCode: 409,
      message: 'Memory Gardening is already running for this Bot',
    });
    await expect(gardener.runGardenForBot(workspace.id, bot.id, 'manual')).rejects.toBeInstanceOf(
      MemoryGardenConflictError,
    );

    allowFinish();
    const firstRun = await firstRunPromise;
    expect(firstRun.status).toBe('completed');
  });

  it('5. detects missed-schedule Bots on catch-up and runs gardening, and marks stale running rows failed on start', async () => {
    // Verify computeLastCronRunMs for Sunday 03:00 UTC when now is Wednesday 12:00 UTC
    const wedMs = Date.parse('2026-12-30T12:00:00.000Z'); // Wednesday
    const lastSunMs = computeLastCronRunMs('0 3 * * 0', wedMs, 'UTC');
    expect(lastSunMs).toBe(Date.parse('2026-12-27T03:00:00.000Z'));

    const memDir = path.join(workspaceRoot, 'bots', bot.slug, 'memory');
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), '# Memory\n- Stale item\n', 'utf8');

    // Insert a stale 'running' row from a prior crashed daemon
    await storage.repos.memoryGardenRuns.upsert({
      id: 'mg_stale_boot',
      workspaceId: workspace.id,
      botId: bot.id,
      trigger: 'scheduled',
      status: 'running',
      summary: '',
      filesUpdated: 0,
      filesArchived: 0,
      contradictionsFlagged: 0,
      error: null,
      startedAt: '2026-12-20T03:00:00.000Z',
      finishedAt: null,
    });

    // Set bot.lastGardenedAt to BEFORE the last Sunday 03:00 UTC
    await storage.repos.bots.upsert({
      ...bot,
      lastGardenedAt: '2026-12-20T03:05:00.000Z',
    });

    let resolveCatchUpDone!: () => void;
    const catchUpDone = new Promise<void>((resolve) => {
      resolveCatchUpDone = resolve;
    });

    const scripted = createScriptedGardenDriver({
      onPrompt: async ({ emitDelta, emitCompleted }) => {
        emitDelta('Catch-up garden completed.');
        emitCompleted();
        resolveCatchUpDone();
      },
    });
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [scripted.driver],
      getDriver: (id) => (id === scripted.driver.id ? scripted.driver : undefined),
    };

    const gardener = new MemoryGardener({
      storage,
      runtime,
      wsHub,
      timezone: 'UTC',
      now: () => wedMs,
      checkIntervalMs: 0,
      catchUpStaggerMs: 5,
    });

    await gardener.start();
    try {
      // Stale row should have been marked failed on boot
      const staleRow = await storage.repos.memoryGardenRuns.getById('mg_stale_boot');
      expect(staleRow?.status).toBe('failed');

      await catchUpDone;
      // Wait briefly for post-prompt persistence
      await new Promise((r) => setTimeout(r, 30));

      const runs = await storage.repos.memoryGardenRuns.listByBot(workspace.id, bot.id, 5);
      const completed = runs.find((r) => r.status === 'completed');
      expect(completed).toBeDefined();
      expect(completed?.trigger).toBe('scheduled');
      expect(scripted.spawnedCount()).toBe(1);
    } finally {
      gardener.stop();
    }
  });

  it('6. serves Bot Memory HTTP endpoints with strict path/symlink containment, archive move, manual garden, and PATCH memorySettings', async () => {
    const memDir = path.join(workspaceRoot, 'bots', bot.slug, 'memory');
    const privateDir = path.join(workspaceRoot, 'bots', bot.slug, 'private');
    await fs.writeFile(path.join(privateDir, 'secret.md'), 'PRIVATE_SECRET', 'utf8');
    // Create an escaping symlink inside memory/ pointing to ../private/secret.md
    await fs.symlink(path.join(privateDir, 'secret.md'), path.join(memDir, 'escape-link.md'));

    const scripted = createScriptedGardenDriver({
      onPrompt: async ({ emitDelta, emitCompleted }) => {
        emitDelta('HTTP triggered garden succeeded.');
        emitCompleted();
      },
    });
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [scripted.driver],
      getDriver: (id) => (id === scripted.driver.id ? scripted.driver : undefined),
    };

    const token = 'test-token-memory-api';
    daemon = await startDaemonServer({
      port: 0,
      startWebhookListener: false,
      startMemoryGardener: false,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime,
    });

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // PUT MEMORY.md and topic file
    const putIndex = await fetch(`${daemon.url}/api/v1/bots/${bot.id}/memory/file`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ path: 'MEMORY.md', content: '# Maya Memory\n- Prefers TypeScript\n' }),
    });
    expect(putIndex.status).toBe(200);
    const putIndexJson = (await putIndex.json()) as { path: string; byteSize: number };
    expect(putIndexJson.path).toBe('MEMORY.md');
    expect(putIndexJson.byteSize).toBeGreaterThan(0);

    const putTopic = await fetch(`${daemon.url}/api/v1/bots/${bot.id}/memory/file`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ path: 'topics/deploy.md', content: '# Deploy notes\n' }),
    });
    expect(putTopic.status).toBe(200);

    const putSemantic = await fetch(`${daemon.url}/api/v1/bots/${bot.id}/memory/file`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        path: 'semantic/preferences.md',
        content: '# Preferences\n- Prefers TypeScript\n',
      }),
    });
    expect(putSemantic.status).toBe(200);

    // PUT > 256 KB rejected with 413
    const putTooLarge = await fetch(`${daemon.url}/api/v1/bots/${bot.id}/memory/file`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ path: 'huge.md', content: 'x'.repeat(256 * 1024 + 1) }),
    });
    expect(putTooLarge.status).toBe(413);

    // GET /bots/:id/memory overview
    const getOverview = await fetch(`${daemon.url}/api/v1/bots/${bot.id}/memory`, { headers });
    expect(getOverview.status).toBe(200);
    const overview = BotMemoryOverviewSchema.parse(await getOverview.json());
    expect(overview.indexPath).toBe('MEMORY.md');
    expect(overview.indexContent).toContain('Prefers TypeScript');
    expect(overview.activeFiles).toEqual([
      'MEMORY.md',
      'semantic/preferences.md',
      'topics/deploy.md',
    ]);
    expect(overview.activeFiles).not.toContain('escape-link.md');
    expect(overview.budgetPressure).toBe(false);

    // GET /bots/:id/memory/file
    const getFile = await fetch(
      `${daemon.url}/api/v1/bots/${bot.id}/memory/file?path=topics/deploy.md`,
      { headers },
    );
    expect(getFile.status).toBe(200);
    const getFileJson = (await getFile.json()) as { path: string; content: string };
    expect(getFileJson.path).toBe('topics/deploy.md');
    expect(getFileJson.content).toBe('# Deploy notes\n');

    // Traversal & symlink escape checks -> 403
    const getTraversal = await fetch(
      `${daemon.url}/api/v1/bots/${bot.id}/memory/file?path=../private/secret.md`,
      { headers },
    );
    expect(getTraversal.status).toBe(403);

    const putTraversal = await fetch(`${daemon.url}/api/v1/bots/${bot.id}/memory/file`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ path: '../private/pwn.md', content: 'nope' }),
    });
    expect(putTraversal.status).toBe(403);

    const deleteTraversal = await fetch(
      `${daemon.url}/api/v1/bots/${bot.id}/memory/file?path=../private/secret.md`,
      { method: 'DELETE', headers },
    );
    expect(deleteTraversal.status).toBe(403);

    const getSymlink = await fetch(
      `${daemon.url}/api/v1/bots/${bot.id}/memory/file?path=escape-link.md`,
      { headers },
    );
    expect(getSymlink.status).toBe(403);

    // DELETE with archive=true moves file into archive/
    const archiveRes = await fetch(
      `${daemon.url}/api/v1/bots/${bot.id}/memory/file?path=topics/deploy.md&archive=true`,
      { method: 'DELETE', headers },
    );
    expect(archiveRes.status).toBe(200);
    const archiveJson = (await archiveRes.json()) as { ok: boolean; archivedPath?: string };
    expect(archiveJson.ok).toBe(true);
    expect(archiveJson.archivedPath).toMatch(/^archive\/.*-deploy\.md$/);

    // Verify archived file appears in overview when includeArchive=true, hidden when false
    const overviewWithArchive = BotMemoryOverviewSchema.parse(
      await (
        await fetch(`${daemon.url}/api/v1/bots/${bot.id}/memory?includeArchive=true`, { headers })
      ).json(),
    );
    expect(overviewWithArchive.archiveFiles).toContain(archiveJson.archivedPath);

    const overviewNoArchive = BotMemoryOverviewSchema.parse(
      await (
        await fetch(`${daemon.url}/api/v1/bots/${bot.id}/memory?includeArchive=false`, { headers })
      ).json(),
    );
    expect(overviewNoArchive.archiveFiles).toEqual([]);

    // POST /bots/:id/memory/garden triggers manual run
    const gardenRes = await fetch(`${daemon.url}/api/v1/bots/${bot.id}/memory/garden`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(gardenRes.status).toBe(200);
    const gardenJson = (await gardenRes.json()) as { run: { status: string; trigger: string } };
    expect(gardenJson.run.status).toBe('completed');
    expect(gardenJson.run.trigger).toBe('manual');

    // PATCH /bots/:id merges partial memorySettings cleanly
    const patchRes = await fetch(`${daemon.url}/api/v1/bots/${bot.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        memorySettings: {
          gardening: { enabled: false, cron: '30 4 * * 1' },
          rotationOverride: { maxTurnsPerSession: 25 },
        },
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchedBot = (await patchRes.json()) as Bot;
    expect(patchedBot.memorySettings?.gardening.enabled).toBe(false);
    expect(patchedBot.memorySettings?.gardening.cron).toBe('30 4 * * 1');
    expect(patchedBot.memorySettings?.gardening.notifyOnContradictions).toBe(true);
    expect(patchedBot.memorySettings?.rotationOverride?.maxTurnsPerSession).toBe(25);
  });

  it('7. rejects manual gardening with 409 when Bot is busy', async () => {
    const memDir = path.join(workspaceRoot, 'bots', bot.slug, 'memory');
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), '# Active memory\n', 'utf8');

    const scripted = createScriptedGardenDriver({
      onPrompt: async ({ emitCompleted }) => {
        emitCompleted();
      },
    });
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [scripted.driver],
      getDriver: (id) => (id === scripted.driver.id ? scripted.driver : undefined),
    };

    const gardener = new MemoryGardener({
      storage,
      runtime,
      wsHub: new WsHub(),
      isBotBusy: (botId) => botId === bot.id,
      checkIntervalMs: 0,
    });

    await expect(gardener.runGardenForBot(workspace.id, bot.id, 'manual')).rejects.toThrow(
      MemoryGardenConflictError,
    );
    expect(scripted.spawnedCount()).toBe(0);
  });

  it('8. GET /bots/:id/memory returns all >30 activeFiles with budgetPressure, and rejects symlinked memory root pointing to private/', async () => {
    const memDir = path.join(workspaceRoot, 'bots', bot.slug, 'memory');
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), '# Index\n', 'utf8');
    for (let i = 1; i <= 33; i += 1) {
      await fs.writeFile(
        path.join(memDir, `topic-${String(i).padStart(2, '0')}.md`),
        `Topic ${i}\n`,
        'utf8',
      );
    }

    const scripted = createScriptedGardenDriver({
      onPrompt: async ({ emitCompleted }) => {
        emitCompleted();
      },
    });
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [scripted.driver],
      getDriver: (id) => (id === scripted.driver.id ? scripted.driver : undefined),
    };

    const token = 'test-token-memory-overflow';
    daemon = await startDaemonServer({
      port: 0,
      startWebhookListener: false,
      startMemoryGardener: false,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime,
    });

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const overviewRes = await fetch(`${daemon.url}/api/v1/bots/${bot.id}/memory`, { headers });
    expect(overviewRes.status).toBe(200);
    const overview = BotMemoryOverviewSchema.parse(await overviewRes.json());
    expect(overview.activeFilesCap).toBe(30);
    expect(overview.activeFiles).toHaveLength(34);
    expect(overview.budgetPressure).toBe(true);

    // Replace bots/<slug>/memory with a symlink pointing to bots/<slug>/private -> 403
    const privateDir = path.join(workspaceRoot, 'bots', bot.slug, 'private');
    await fs.writeFile(path.join(privateDir, 'secret.md'), 'TOP_SECRET', 'utf8');
    await fs.rm(memDir, { recursive: true, force: true });
    await fs.symlink(privateDir, memDir);

    const symlinkFileRes = await fetch(
      `${daemon.url}/api/v1/bots/${bot.id}/memory/file?path=secret.md`,
      { headers },
    );
    expect(symlinkFileRes.status).toBe(403);
  });

  it('8. confines gardening isolation to the target Bot memory tree and denies peer private dirs', async () => {
    const memDir = path.join(workspaceRoot, 'bots', bot.slug, 'memory');
    const privateDir = path.join(workspaceRoot, 'bots', bot.slug, 'private');
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), '# Memory\n- Durable fact\n', 'utf8');
    await fs.writeFile(path.join(privateDir, 'secret.md'), 'OWN PRIVATE', 'utf8');

    const now = new Date().toISOString();
    const peer = await storage.repos.bots.upsert({
      id: 'bot_peer',
      workspaceId: workspace.id,
      slug: 'peer',
      name: 'Peer',
      description: 'Peer Bot',
      avatar: { kind: 'emoji', value: '🔒' },
      defaultProviderProfileId: profile.id,
      defaultModel: null,
      defaultReasoningLevel: null,
      instructions: '',
      overrideBasePrompt: false,
      autonomyPolicy: AutonomyPolicySchema.parse({}),
      isolationEnabled: false,
      mcpOverrides: {},
      skillOverrides: {},
      memorySettings: {
        rotationOverride: null,
        gardening: {
          enabled: true,
          cron: '0 3 * * 0',
          notifyOnContradictions: true,
        },
      },
      lastGardenedAt: null,
      lastGardenSummary: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await initBotHomeDirectory(workspaceRoot, peer.slug);
    const peerPrivateDir = path.join(workspaceRoot, 'bots', peer.slug, 'private');
    await fs.writeFile(path.join(peerPrivateDir, 'peer-secret.md'), 'PEER PRIVATE', 'utf8');

    const archivedPeer = await storage.repos.bots.upsert({
      id: 'bot_archived_peer',
      workspaceId: workspace.id,
      slug: 'archived-peer',
      name: 'Archived Peer',
      description: 'Archived Peer Bot',
      avatar: { kind: 'emoji', value: '📦' },
      defaultProviderProfileId: profile.id,
      defaultModel: null,
      defaultReasoningLevel: null,
      instructions: '',
      overrideBasePrompt: false,
      autonomyPolicy: AutonomyPolicySchema.parse({}),
      isolationEnabled: false,
      mcpOverrides: {},
      skillOverrides: {},
      memorySettings: {
        rotationOverride: null,
        gardening: {
          enabled: false,
          cron: '0 3 * * 0',
          notifyOnContradictions: true,
        },
      },
      lastGardenedAt: null,
      lastGardenSummary: null,
      archivedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    await initBotHomeDirectory(workspaceRoot, archivedPeer.slug);
    const archivedPeerPrivateDir = path.join(workspaceRoot, 'bots', archivedPeer.slug, 'private');
    await fs.writeFile(
      path.join(archivedPeerPrivateDir, 'archived-secret.md'),
      'ARCHIVED PEER PRIVATE',
      'utf8',
    );

    let capturedPolicy: IsolationPolicy | undefined;
    const scripted = createScriptedGardenDriver({
      onPrompt: async ({ params, emitDelta, emitCompleted }) => {
        capturedPolicy = params.isolationPolicy;
        emitDelta('Isolation policy captured.');
        emitCompleted();
      },
    });
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [scripted.driver],
      getDriver: (id) => (id === scripted.driver.id ? scripted.driver : undefined),
    };

    const gardener = new MemoryGardener({ storage, runtime, wsHub });
    const run = await gardener.runGardenForBot(workspace.id, bot.id, 'manual');
    expect(run.status).toBe('completed');
    expect(capturedPolicy).toBeDefined();

    const policy = capturedPolicy!;
    const realMemoryDir = await fs.realpath(memDir);
    expect(policy.botHomeDir).toBe(realMemoryDir);
    expect(policy.botPrivateDir).toBe('');
    expect(policy.otherBotPrivateDirs).toEqual(
      expect.arrayContaining([peerPrivateDir, archivedPeerPrivateDir]),
    );
    expect(policy.otherBotPrivateDirs).toHaveLength(2);
    expect(policy.otherBotPrivateDirs).not.toContain(privateDir);

    expect(checkPathAccess(path.join(memDir, 'MEMORY.md'), 'write', policy).allowed).toBe(true);
    expect(
      checkPathAccess(path.join(memDir, 'semantic', 'prefs.md'), 'write', policy).allowed,
    ).toBe(true);
    expect(checkPathAccess(path.join(privateDir, 'secret.md'), 'write', policy).allowed).toBe(
      false,
    );
    expect(
      checkPathAccess(path.join(peerPrivateDir, 'peer-secret.md'), 'read', policy).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(peerPrivateDir, 'peer-secret.md'), 'write', policy).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(archivedPeerPrivateDir, 'archived-secret.md'), 'read', policy)
        .allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(archivedPeerPrivateDir, 'archived-secret.md'), 'write', policy)
        .allowed,
    ).toBe(false);
  });
});
