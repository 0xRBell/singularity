import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NoopIsolator,
  type AcpSessionHandle,
  type ProviderDriver,
  type SpawnSessionParams,
} from '@singularity/acp';
import type { CodeBrief, ProviderModelCatalog, ProviderProfile } from '@singularity/contracts';
import { InMemorySecretStore } from '@singularity/plugins';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { LocalTokenAuthStrategy } from '../auth.js';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import { startDaemonServer, type RunningDaemon } from '../server.js';
import { extractFinalTurnSummary } from './code-session-orchestrator.js';

const execFileAsync = promisify(nodeExecFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const res = await execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return res.stdout.trim();
}

async function initTempGitRepo(parentDir: string, name: string): Promise<string> {
  const repoDir = path.join(parentDir, name);
  await fs.promises.mkdir(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.email', 'test@singularity.local']);
  await git(repoDir, ['config', 'user.name', 'Singularity Test']);
  await fs.promises.writeFile(path.join(repoDir, 'README.md'), `# ${name}\n`, 'utf8');
  await git(repoDir, ['add', 'README.md']);
  await git(repoDir, ['commit', '-m', 'Initial commit']);
  return await fs.promises.realpath(repoDir);
}

async function waitFor<T>(
  fn: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return await fn();
}

async function waitIdle(daemon: RunningDaemon, codeSessionId: string): Promise<void> {
  await waitFor(
    () => daemon.codeSessionOrchestrator.getRuntimeState(codeSessionId),
    (state) => state === 'idle',
  );
}

async function callMcp(
  url: string,
  token: string,
  method: string,
  params?: Record<string, unknown>,
): Promise<{
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structured?: Record<string, unknown>;
    tools?: Array<{ name: string }>;
  };
}> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });
  return (await res.json()) as {
    result?: {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
      structured?: Record<string, unknown>;
      tools?: Array<{ name: string }>;
    };
  };
}

function makeBrief(overrides: Partial<CodeBrief> = {}): CodeBrief {
  return {
    goal: 'Implement assigned slice cleanly',
    owns: ['src/slice.ts'],
    constraints: ['Stay in scope'],
    acceptanceCheck: 'Tests pass',
    sharedDecisions: ['Keep branches independent'],
    ...overrides,
  };
}

const catalogWithModels: ProviderModelCatalog = {
  modelConfigId: 'model',
  currentModelId: 'claude-sonnet-4-6',
  models: [
    {
      id: 'claude-sonnet-4-6',
      name: 'Claude Sonnet 4.6',
      supportsReasoning: true,
      reasoningLevels: [
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High' },
      ],
    },
    {
      id: 'claude-opus-4-6',
      name: 'Claude Opus 4.6',
    },
  ],
  reasoningConfigId: 'thought_level',
  reasoningLabel: 'Effort',
  currentReasoningLevel: 'low',
  reasoningLevels: [
    { id: 'low', name: 'Low' },
    { id: 'high', name: 'High' },
  ],
  probedAt: '2026-01-01T00:00:00.000Z',
};

describe('Orchestration behavior improvements', () => {
  let tmpDir: string;
  let storage: StorageProvider;
  let daemon: RunningDaemon | null = null;
  let capturedSpawns: SpawnSessionParams[] = [];

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'singularity-orch-imp-'));
    capturedSpawns = [];
    storage = createSqliteStorageProvider({ dbPath: path.join(tmpDir, 'test.db') });
    await storage.migrate();
    const wsRoot = path.join(tmpDir, 'workspace');
    await fs.promises.mkdir(wsRoot, { recursive: true });
    const now = new Date().toISOString();
    const existingWs = await storage.repos.workspaces.getDefault();
    await storage.repos.workspaces.upsert({
      id: existingWs?.id ?? 'ws_default',
      name: existingWs?.name ?? 'Test Workspace',
      rootPath: wsRoot,
      baseSystemPrompt: existingWs?.baseSystemPrompt ?? '',
      maxAutonomousHops: existingWs?.maxAutonomousHops ?? 6,
      isolationGlobalEnabled: false,
      settings: existingWs?.settings ?? {
        keepDaemonOnQuit: true,
        launchAtLogin: false,
        webhookPort: 43020,
        tunnelProvider: 'none',
        tunnelConfig: {},
        userAgentsEnabled: false,
        codeSpawnPause: 8,
        botAutonomousCycleLimit: 6,
        autoVacuumMergedPullRequests: true,
        agentIdleVacuumHours: 24,
      },
      initialized: true,
      createdAt: existingWs?.createdAt ?? now,
      updatedAt: now,
    });
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = null;
    }
    await storage.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  async function boot(
    onPrompt?: (params: SpawnSessionParams, text: string, turnId?: string) => Promise<void>,
  ): Promise<RunningDaemon> {
    const mockDriver: ProviderDriver = {
      id: 'mock-orch',
      displayName: 'Mock Orchestration Driver',
      transport: 'custom',
      detectInstallation: async () => ({ driverId: 'mock-orch', installed: true }),
      checkAuth: async () => 'authenticated',
      buildAuthFlow: () => ({ kind: 'acp-authenticate' }),
      spawnSession: async (params: SpawnSessionParams): Promise<AcpSessionHandle> => {
        capturedSpawns.push(params);
        let closed = false;
        return {
          acpSessionId: `acp_${Math.random().toString(36).slice(2)}`,
          capabilities: {
            supportsLoadSession: false,
            supportsSystemPrompt: 'append',
            supportsMcpStdio: true,
            supportsMcpHttp: true,
            supportsMultimodal: false,
            supportsModelSelection: true,
            supportsReasoningSelection: true,
            supportsCodeMode: false,
            supportsPermissionRequests: true,
          },
          activeModel: params.model ?? params.profile.defaultModel ?? null,
          activeReasoningLevel:
            params.reasoningLevel ?? params.profile.defaultReasoningLevel ?? null,
          isAlive: () => !closed,
          prompt: async (content, turnId) => {
            const text =
              typeof content === 'string'
                ? content
                : content
                    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
                    .map((b) => b.text)
                    .join('\n');
            if (onPrompt) {
              await onPrompt(params, text, turnId);
              return;
            }
            params.onEvent?.({
              type: 'message.delta',
              turnId: turnId ?? 't1',
              delta: `OK: ${text.slice(0, 40)}`,
            });
            params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
          },
          cancel: async () => {},
          close: async () => {
            closed = true;
          },
        };
      },
      resumeSession: async () => {
        throw new Error('unsupported');
      },
    };
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [mockDriver],
      getDriver: (id) => (id === mockDriver.id ? mockDriver : undefined),
    };
    daemon = await startDaemonServer({
      port: 0,
      startWebhookListener: false,
      storage,
      auth: new LocalTokenAuthStrategy('orch-imp-token', 'ws_default'),
      runtime,
      isolator: new NoopIsolator(),
      secretStore: new InMemorySecretStore(),
      appInternalRoot: path.join(tmpDir, 'internal'),
    });
    return daemon;
  }

  async function createProfileWithCatalog(): Promise<ProviderProfile> {
    const now = new Date().toISOString();
    return storage.repos.providerProfiles.upsert({
      id: 'prof_catalog',
      workspaceId: 'ws_default',
      driverId: 'mock-orch',
      name: 'Claude Code',
      commandOverride: null,
      args: [],
      defaultModel: 'claude-sonnet-4-6',
      defaultReasoningLevel: 'low',
      childDefaultModel: 'claude-sonnet-4-6',
      childDefaultReasoningLevel: 'low',
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: false,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: true,
        supportsMultimodal: false,
        supportsModelSelection: true,
        supportsReasoningSelection: true,
        supportsCodeMode: false,
        supportsPermissionRequests: true,
      },
      modelCatalog: catalogWithModels,
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });
  }

  function getSessionMcpToken(spawn: SpawnSessionParams): string {
    const srv = spawn.mcpServers.find((s) => s.name === 'singularity-code-session');
    if (!srv || srv.transport !== 'http') throw new Error('missing code-session mcp');
    return (srv.headers.Authorization ?? '').replace(/^Bearer\s+/i, '');
  }

  it('extractFinalTurnSummary prioritizes the final text block after tool calls over opening narration', () => {
    const longOpening = `Let me inspect the repository first. ${'x'.repeat(800)}`;
    const finalSummary =
      'Implemented the fix.\nVerification: `pnpm test` passed (42/42).\nPull Request: https://github.com/acme/repo/pull/99';
    const summary = extractFinalTurnSummary({
      contentMd: `${longOpening}\n\n${finalSummary}`,
      blocks: [
        { kind: 'text', text: longOpening },
        {
          kind: 'tool_call',
          callId: 'tc_1',
          name: 'run_command',
          status: 'completed',
          output: 'ok',
        },
        { kind: 'text', text: finalSummary },
      ],
    });
    expect(summary).toBe(finalSummary);
    expect(summary).not.toContain('Let me inspect');
    expect(summary).toContain('https://github.com/acme/repo/pull/99');
  });

  it('defaults child baseBranch to project.defaultBranch (not parent HEAD), supports explicit baseBranch, and injects Agent Context', async () => {
    const d = await boot();
    const profile = await createProfileWithCatalog();
    const repoPath = await initTempGitRepo(tmpDir, 'branch-repo');
    const regRes = await fetch(`${d.url}/api/v1/projects`, {
      method: 'POST',
      headers: { Authorization: 'Bearer orch-imp-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoPath, name: 'Branch Repo' }),
    });
    const { project } = (await regRes.json()) as { project: { id: string; defaultBranch: string } };

    const parent = await d.codeSessionOrchestrator.createCodeSession('ws_default', {
      projectId: project.id,
      prompt: 'Coordinate independent tasks',
      providerProfileId: profile.id,
      autonomyPolicy: 'code_loose',
      createWorktree: true,
    });
    await waitIdle(d, parent.codeSession.id);

    // Check Agent Context in system prompt
    const parentSpawn = capturedSpawns.find((s) => s.cwd === parent.mounts[0]!.worktree.path)!;
    expect(parentSpawn.systemPrompt?.text).toContain('## Agent Context');
    expect(parentSpawn.systemPrompt?.text).toContain(`projectId: ${project.id}`);
    expect(parentSpawn.systemPrompt?.text).toContain('defaultBranch: main');

    // Make a commit on the parent's own branch that an independent child must NOT inherit
    const parentWt = parent.mounts[0]!.worktree.path;
    const parentBranch = parent.mounts[0]!.worktree.branch!;
    await fs.promises.writeFile(path.join(parentWt, 'parent-only.txt'), 'parent work\n', 'utf8');
    await git(parentWt, ['add', 'parent-only.txt']);
    await git(parentWt, ['commit', '-m', 'Parent-only commit']);
    const mainSha = await git(repoPath, ['rev-parse', 'main']);
    const parentSha = await git(parentWt, ['rev-parse', 'HEAD']);
    expect(parentSha).not.toBe(mainSha);

    // Spawn child without baseBranch -> should branch cleanly from main (NOT parent HEAD)
    const independentSpawn = await d.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      { children: [{ title: 'independent-task', brief: makeBrief({ delivery: 'open_pr' }) }] },
      { caller: 'tool', autonomous: true },
    );
    const indepId = independentSpawn.children[0]!.id;
    await waitIdle(d, indepId);
    const indepDetail = await d.codeSessionOrchestrator.getCodeSession('ws_default', indepId);
    const indepWt = indepDetail!.mounts[0]!.worktree.path;
    expect(await git(indepWt, ['rev-parse', 'HEAD'])).toBe(mainSha);
    expect(fs.existsSync(path.join(indepWt, 'parent-only.txt'))).toBe(false);

    // Spawn child WITH explicit baseBranch: parentBranch -> SHOULD inherit parent commit
    const waveSpawn = await d.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      {
        children: [
          {
            title: 'wave-task',
            baseBranch: parentBranch,
            brief: makeBrief({ baseBranch: parentBranch, delivery: 'branch_only' }),
          },
        ],
      },
      { caller: 'tool', autonomous: true },
    );
    const waveId = waveSpawn.children[0]!.id;
    await waitIdle(d, waveId);
    const waveDetail = await d.codeSessionOrchestrator.getCodeSession('ws_default', waveId);
    const waveWt = waveDetail!.mounts[0]!.worktree.path;
    expect(await git(waveWt, ['rev-parse', 'HEAD'])).toBe(parentSha);
    expect(fs.existsSync(path.join(waveWt, 'parent-only.txt'))).toBe(true);

    // Invalid explicit baseBranch fails fast with 400
    await expect(
      d.codeSessionOrchestrator.spawnChildren(
        'ws_default',
        parent.codeSession.id,
        {
          children: [{ title: 'bad-base', baseBranch: 'nonexistent-ref', brief: makeBrief() }],
        },
        { caller: 'tool', autonomous: true },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_STATE' });

    // Removed combine-pr route returns 404
    const combineRes = await fetch(
      `${d.url}/api/v1/code-sessions/${parent.codeSession.id}/combine-pr`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer orch-imp-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ childSessionIds: [indepId] }),
      },
    );
    expect(combineRes.status).toBe(404);
  });

  it('exposes list_providers on code-session MCP, normalizes model names, and hard-rejects unknown models/efforts', async () => {
    const d = await boot();
    const profile = await createProfileWithCatalog();
    const repoPath = await initTempGitRepo(tmpDir, 'model-repo');
    const regRes = await fetch(`${d.url}/api/v1/projects`, {
      method: 'POST',
      headers: { Authorization: 'Bearer orch-imp-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoPath, name: 'Model Repo' }),
    });
    const { project } = (await regRes.json()) as { project: { id: string } };

    const parent = await d.codeSessionOrchestrator.createCodeSession('ws_default', {
      projectId: project.id,
      prompt: 'Parent session',
      providerProfileId: profile.id,
      autonomyPolicy: 'code_loose',
      createWorktree: true,
    });
    await waitIdle(d, parent.codeSession.id);

    const token = getSessionMcpToken(capturedSpawns[0]!);
    const providersRes = await callMcp(`${d.url}/internal/mcp/code-session`, token, 'tools/call', {
      name: 'list_providers',
      arguments: {},
    });
    expect(providersRes.result?.isError).toBeFalsy();
    const profiles = (
      providersRes.result?.structured as {
        profiles: Array<{ id: string; models: Array<{ id: string }> }>;
      }
    ).profiles;
    expect(profiles[0]?.id).toBe('prof_catalog');
    expect(profiles[0]?.models.map((m) => m.id)).toEqual(['claude-sonnet-4-6', 'claude-opus-4-6']);

    // Unknown model hard-rejects with valid model list
    const badModel = await callMcp(`${d.url}/internal/mcp/code-session`, token, 'tools/call', {
      name: 'spawn_code_session',
      arguments: {
        children: [{ title: 'bad-model-child', model: 'totally-fake-model', brief: makeBrief() }],
      },
    });
    expect(badModel.result?.isError).toBe(true);
    expect(badModel.result?.content?.[0]?.text).toContain('claude-sonnet-4-6');

    // Display name normalizes to canonical ID
    const normRes = await callMcp(`${d.url}/internal/mcp/code-session`, token, 'tools/call', {
      name: 'spawn_code_session',
      arguments: {
        children: [
          {
            title: 'normalized-child',
            model: 'Claude Sonnet 4.6',
            effort: 'HIGH',
            brief: makeBrief(),
          },
        ],
      },
    });
    expect(normRes.result?.isError).toBeFalsy();
    const childId = (normRes.result?.structured as { children: Array<{ id: string }> }).children[0]!
      .id;
    await waitIdle(d, childId);
    const childSession = await storage.repos.codeSessions.getById(childId);
    expect(childSession?.model).toBe('claude-sonnet-4-6');
    expect(childSession?.effort).toBe('high');
  });

  it('refuses autonomous archive_code_session on unpushed/unmerged commits or OPEN Pull Requests and allows after merge', async () => {
    const d = await boot();
    const profile = await createProfileWithCatalog();
    const repoPath = await initTempGitRepo(tmpDir, 'archive-guard-repo');
    const regRes = await fetch(`${d.url}/api/v1/projects`, {
      method: 'POST',
      headers: { Authorization: 'Bearer orch-imp-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoPath, name: 'Archive Guard Repo' }),
    });
    const { project } = (await regRes.json()) as { project: { id: string } };

    const parent = await d.codeSessionOrchestrator.createCodeSession('ws_default', {
      projectId: project.id,
      prompt: 'Guard archive test',
      providerProfileId: profile.id,
      autonomyPolicy: 'code_loose',
      createWorktree: true,
    });
    await waitIdle(d, parent.codeSession.id);
    const token = getSessionMcpToken(capturedSpawns[0]!);

    const spawned = await d.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      { children: [{ title: 'worker-child', brief: makeBrief() }] },
      { caller: 'tool', autonomous: true },
    );
    const childId = spawned.children[0]!.id;
    await waitIdle(d, childId);
    const childDetail = await d.codeSessionOrchestrator.getCodeSession('ws_default', childId);
    const childWt = childDetail!.mounts[0]!.worktree.path;
    const childBranch = childDetail!.mounts[0]!.worktree.branch!;

    // 1. Local unpushed/unmerged commit -> archive_code_session refuses with UNINTEGRATED_COMMITS
    await fs.promises.writeFile(path.join(childWt, 'feature.ts'), 'export const x = 1;\n', 'utf8');
    await git(childWt, ['add', 'feature.ts']);
    await git(childWt, ['commit', '-m', 'Unpushed feature commit']);

    const unintegratedRes = await callMcp(
      `${d.url}/internal/mcp/code-session`,
      token,
      'tools/call',
      { name: 'archive_code_session', arguments: { targetCodeSessionId: childId } },
    );
    expect(unintegratedRes.result?.isError).toBe(true);
    expect(unintegratedRes.result?.content?.[0]?.text).toContain('not pushed to origin or merged');

    // 2. Merge branch into main, then bind an OPEN PR -> archive_code_session refuses with OPEN_PULL_REQUEST
    await git(repoPath, ['merge', '--ff-only', childBranch]);
    const now = new Date().toISOString();
    await storage.repos.pullRequestBindings.insertIfAbsent({
      id: 'cspr_open_1',
      workspaceId: 'ws_default',
      codeSessionId: childId,
      host: 'github.com',
      owner: 'acme',
      repo: 'archive-guard-repo',
      number: 77,
      url: 'https://github.com/acme/archive-guard-repo/pull/77',
      title: 'Feature PR',
      state: 'OPEN',
      isDraft: false,
      reviewDecision: null,
      checksStatus: 'passing',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      headRefName: childBranch,
      baseRefName: 'main',
      githubUpdatedAt: now,
      origin: 'session_action',
      fetchedAt: now,
      createdAt: now,
    });

    const openPrRes = await callMcp(`${d.url}/internal/mcp/code-session`, token, 'tools/call', {
      name: 'archive_code_session',
      arguments: { targetCodeSessionId: childId },
    });
    expect(openPrRes.result?.isError).toBe(true);
    expect(openPrRes.result?.content?.[0]?.text).toContain('still OPEN');

    // 3. Mark PR MERGED -> archive_code_session succeeds cleanly
    await storage.repos.pullRequestBindings.updateSnapshot(
      childId,
      { host: 'github.com', owner: 'acme', repo: 'archive-guard-repo', number: 77 },
      {
        url: 'https://github.com/acme/archive-guard-repo/pull/77',
        title: 'Feature PR',
        state: 'MERGED',
        isDraft: false,
        reviewDecision: 'APPROVED',
        checksStatus: 'passing',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        headRefName: childBranch,
        baseRefName: 'main',
        githubUpdatedAt: now,
        fetchedAt: now,
      },
    );

    const okRes = await callMcp(`${d.url}/internal/mcp/code-session`, token, 'tools/call', {
      name: 'archive_code_session',
      arguments: { targetCodeSessionId: childId },
    });
    expect(okRes.result?.isError).toBeFalsy();
    expect(okRes.result?.structured?.status).toBe('archived');
  });

  it('coalesces parallel child waves into one rich wake with PR URLs, exposes list_children/read_child_session, and rolls up descendant PRs', async () => {
    let releaseChildB!: () => void;
    const childBGate = new Promise<void>((resolve) => {
      releaseChildB = resolve;
    });
    const parentPrompts: string[] = [];

    const d = await boot(async (params, text, turnId) => {
      if (path.basename(params.cwd) === 'wave-b') {
        await childBGate;
      }
      if (text.includes('Queued Agent Wakes')) {
        parentPrompts.push(text);
      }
      params.onEvent?.({
        type: 'message.delta',
        turnId: turnId ?? 't1',
        delta: `Opening narration ${'z'.repeat(500)}`,
      });
      params.onEvent?.({
        type: 'tool.started',
        turnId: turnId ?? 't1',
        callId: 'call_1',
        name: 'run_command',
        input: { command: 'pnpm test' },
      });
      params.onEvent?.({
        type: 'tool.completed',
        turnId: turnId ?? 't1',
        callId: 'call_1',
        status: 'completed',
        output: 'all tests passed',
      });
      params.onEvent?.({
        type: 'message.delta',
        turnId: turnId ?? 't1',
        delta: `Final verdict for ${path.basename(params.cwd)}: tests green!`,
      });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
    });

    const profile = await createProfileWithCatalog();
    const repoPath = await initTempGitRepo(tmpDir, 'wave-repo');
    const regRes = await fetch(`${d.url}/api/v1/projects`, {
      method: 'POST',
      headers: { Authorization: 'Bearer orch-imp-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoPath, name: 'Wave Repo' }),
    });
    const { project } = (await regRes.json()) as { project: { id: string } };

    const parent = await d.codeSessionOrchestrator.createCodeSession('ws_default', {
      projectId: project.id,
      prompt: 'Run a 2-child wave',
      providerProfileId: profile.id,
      autonomyPolicy: 'code_loose',
      createWorktree: true,
    });
    await waitIdle(d, parent.codeSession.id);
    const parentToken = getSessionMcpToken(capturedSpawns[0]!);

    const spawned = await d.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      {
        children: [
          { title: 'wave-a', brief: makeBrief({ owns: ['src/a.ts'] }) },
          { title: 'wave-b', brief: makeBrief({ owns: ['src/b.ts'] }) },
        ],
      },
      { caller: 'tool', autonomous: true },
    );
    const childAId = spawned.children[0]!.id;
    const childBId = spawned.children[1]!.id;

    // Wait for child A to finish while child B is still blocked
    await waitIdle(d, childAId);
    await new Promise((r) => setTimeout(r, 120));

    // Parent must NOT have been woken yet because sibling wave-b is still running!
    expect(parentPrompts).toHaveLength(0);
    const pendingWhileBRuns = await storage.repos.codeSessionPendingWakes.listByTarget(
      parent.codeSession.id,
    );
    expect(pendingWhileBRuns).toHaveLength(1);

    // Bind a PR to child B before it settles so the wake includes it
    const now = new Date().toISOString();
    await storage.repos.pullRequestBindings.insertIfAbsent({
      id: 'cspr_wave_b',
      workspaceId: 'ws_default',
      codeSessionId: childBId,
      host: 'github.com',
      owner: 'acme',
      repo: 'wave-repo',
      number: 123,
      url: 'https://github.com/acme/wave-repo/pull/123',
      title: 'Wave B PR',
      state: 'OPEN',
      isDraft: false,
      reviewDecision: null,
      checksStatus: 'passing',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      headRefName: 'singularity/wave-b',
      baseRefName: 'main',
      githubUpdatedAt: now,
      origin: 'session_action',
      fetchedAt: now,
      createdAt: now,
    });

    // Release child B -> both wakes coalesce into ONE single parent wake turn
    releaseChildB();
    await waitIdle(d, childBId);
    await waitFor(
      () => parentPrompts.length,
      (len) => len >= 1,
    );
    await waitIdle(d, parent.codeSession.id);

    expect(parentPrompts).toHaveLength(1);
    const wakeText = parentPrompts[0]!;
    expect(wakeText).toContain('wave-a');
    expect(wakeText).toContain('wave-b');
    expect(wakeText).toContain('https://github.com/acme/wave-repo/pull/123');
    expect(wakeText).toContain('Final verdict for wave-a: tests green!');
    expect(wakeText).toContain('Final verdict for wave-b: tests green!');
    expect(wakeText).not.toContain('Opening narration');

    // list_children and read_child_session work for direct children
    const listedChildren = await callMcp(
      `${d.url}/internal/mcp/code-session`,
      parentToken,
      'tools/call',
      { name: 'list_children', arguments: {} },
    );
    expect(listedChildren.result?.isError).toBeFalsy();
    const childrenArr = (
      listedChildren.result?.structured as {
        children: Array<{ id: string; primaryPullRequest: { number: number } | null }>;
      }
    ).children;
    expect(childrenArr).toHaveLength(2);
    expect(childrenArr.find((c) => c.id === childBId)?.primaryPullRequest?.number).toBe(123);

    const readChild = await callMcp(
      `${d.url}/internal/mcp/code-session`,
      parentToken,
      'tools/call',
      { name: 'read_child_session', arguments: { targetCodeSessionId: childBId } },
    );
    expect(readChild.result?.isError).toBeFalsy();
    expect(readChild.result?.structured?.lastMessageSummary).toContain('Final verdict for wave-b');

    // Descendant PR rolls up into listCodeSessions and getCodeSession on the parent!
    const listedAll = await d.codeSessionOrchestrator.listCodeSessions('ws_default');
    const parentSummary = listedAll.find((s) => s.id === parent.codeSession.id);
    expect(parentSummary?.primaryPullRequest?.number).toBe(123);
    const parentDetail = await d.codeSessionOrchestrator.getCodeSession(
      'ws_default',
      parent.codeSession.id,
    );
    expect(parentDetail?.primaryPullRequest?.number).toBe(123);
  });
});
