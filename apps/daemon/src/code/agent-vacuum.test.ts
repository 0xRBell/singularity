import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Bot, CodeSession, Project, ProviderProfile, Worktree } from '@singularity/contracts';
import { NoopIsolator, type DetectionResult, type ProviderDriver } from '@singularity/acp';
import { InMemorySecretStore } from '@singularity/plugins';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { ensureLocalDaemonToken, LocalTokenAuthStrategy } from '../auth.js';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import { startDaemonServer, type RunningDaemon } from '../server.js';
import { AgentVacuumService } from './agent-vacuum.js';
import { GitWorktreeService, type ExecFileRunner } from './git-worktree.js';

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

function createFakeRuntime(): ProviderRuntimeAdapter {
  const driver: ProviderDriver = {
    id: 'fake-driver',
    displayName: 'Fake Driver',
    transport: 'acp-stdio',
    async detectInstallation(): Promise<DetectionResult> {
      return {
        driverId: 'fake-driver',
        installed: true,
        binaryPath: '/usr/bin/true',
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
        models: ['fake-model-1'],
        latencyMs: 1,
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'append',
          supportsMcpStdio: true,
          supportsMcpHttp: true,
          supportsMultimodal: false,
          supportsModelSelection: true,
          supportsCodeMode: false,
          supportsPermissionRequests: true,
        },
      };
    },
    spawnSession: async () => {
      throw new Error('spawnSession not expected in vacuum tests');
    },
    resumeSession: async () => {
      throw new Error('resumeSession not expected in vacuum tests');
    },
  };
  return {
    getDriver: (id) => (id === 'fake-driver' ? driver : undefined),
    listDrivers: () => [driver],
  };
}

describe('AgentVacuumService and archive_code_session MCP tools', () => {
  let tmpDir: string;
  let internalRoot: string;
  let repoRoot: string;
  let storage: StorageProvider;
  let daemon: RunningDaemon;
  let workspaceId: string;
  let project: Project;
  let bot: Bot;
  let otherBot: Bot;
  let profile: ProviderProfile;
  let prStateByNumber: Map<number, 'OPEN' | 'CLOSED' | 'MERGED'>;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'singularity-vacuum-'));
    internalRoot = path.join(tmpDir, 'internal');
    await fs.promises.mkdir(internalRoot, { recursive: true });
    repoRoot = await initTempGitRepo(tmpDir, 'demo-repo');
    prStateByNumber = new Map();

    const ghAwareRunner: ExecFileRunner = async (file, args, options) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'view') {
        const ref = args[2] ?? '';
        const urlMatch = ref.match(/\/pull\/(\d+)$/);
        const num = urlMatch ? Number(urlMatch[1]) : Number.parseInt(ref, 10) || 1;
        const state = prStateByNumber.get(num) ?? 'OPEN';
        return {
          stdout: JSON.stringify({
            number: num,
            title: `PR #${num}`,
            url: `https://github.com/acme/demo-repo/pull/${num}`,
            state,
            isDraft: false,
            reviewDecision: state === 'MERGED' ? 'APPROVED' : null,
            headRefName: `feat/pr-${num}`,
            baseRefName: 'main',
            updatedAt: new Date().toISOString(),
          }),
          stderr: '',
        };
      }
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'list') {
        return { stdout: '[]', stderr: '' };
      }
      const res = await execFileAsync(file, args, {
        cwd: options?.cwd,
        encoding: 'utf8',
      });
      return { stdout: res.stdout, stderr: res.stderr };
    };

    const gitWorktree = new GitWorktreeService({ execFile: ghAwareRunner });
    storage = createSqliteStorageProvider({ dbPath: path.join(internalRoot, 'singularity.db') });
    await storage.migrate();

    const now = new Date().toISOString();
    const ws = await storage.repos.workspaces.upsert({
      id: 'ws_vac',
      name: 'Vacuum WS',
      rootPath: path.join(tmpDir, 'workspace'),
      baseSystemPrompt: 'Be helpful.',
      maxAutonomousHops: 6,
      isolationGlobalEnabled: false,
      settings: {
        keepDaemonOnQuit: true,
        launchAtLogin: false,
        webhookPort: 43020,
        tunnelProvider: 'none',
        tunnelConfig: {},
        userAgentsEnabled: true,
        codeSpawnPause: 8,
        botAutonomousCycleLimit: 6,
        autoVacuumMergedPullRequests: true,
        agentIdleVacuumHours: 24,
      },
      initialized: true,
      createdAt: now,
      updatedAt: now,
    });
    workspaceId = ws.id;

    profile = await storage.repos.providerProfiles.upsert({
      id: 'prof_fake',
      workspaceId,
      driverId: 'fake-driver',
      name: 'Fake',
      commandOverride: null,
      args: [],
      authStatus: 'authenticated',
      defaultModel: 'fake-model-1',
      defaultReasoningLevel: 'medium',
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: false,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: true,
        supportsMultimodal: false,
        supportsModelSelection: true,
        supportsCodeMode: false,
        supportsPermissionRequests: true,
      },
      createdAt: now,
      updatedAt: now,
    });

    bot = await storage.repos.bots.upsert({
      id: 'bot_lead',
      workspaceId,
      slug: 'lead',
      name: 'Lead Bot',
      description: 'Leads work',
      instructions: '',
      overrideBasePrompt: false,
      avatar: { kind: 'horizon', value: 'cobalt' },
      defaultProviderProfileId: profile.id,
      defaultModel: null,
      defaultReasoningLevel: null,
      defaultCodeProviderProfileId: profile.id,
      defaultCodeModel: null,
      defaultCodeReasoningLevel: null,
      autonomyPolicy: { mode: 'full_auto', rules: [] },
      isolationEnabled: false,
      mcpOverrides: {},
      skillOverrides: {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    otherBot = await storage.repos.bots.upsert({
      id: 'bot_other',
      workspaceId,
      slug: 'other',
      name: 'Other Bot',
      description: 'Other',
      instructions: '',
      overrideBasePrompt: false,
      avatar: { kind: 'horizon', value: 'emerald' },
      defaultProviderProfileId: profile.id,
      defaultModel: null,
      defaultReasoningLevel: null,
      defaultCodeProviderProfileId: profile.id,
      defaultCodeModel: null,
      defaultCodeReasoningLevel: null,
      autonomyPolicy: { mode: 'full_auto', rules: [] },
      isolationEnabled: false,
      mcpOverrides: {},
      skillOverrides: {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const primaryWt: Worktree = {
      id: 'wt_primary',
      workspaceId,
      projectId: 'proj_1',
      origin: 'mounted',
      path: repoRoot,
      branch: 'main',
      createdByCodeSessionId: null,
      createdAt: now,
    };
    project = await storage.repos.projects.upsert({
      id: 'proj_1',
      workspaceId,
      name: 'demo-repo',
      rootPath: repoRoot,
      primaryWorktreeId: null,
      defaultBranch: 'main',
      createdAt: now,
    });
    await storage.repos.worktrees.upsert(primaryWt);
    project = await storage.repos.projects.upsert({
      ...project,
      primaryWorktreeId: primaryWt.id,
    });

    const token = ensureLocalDaemonToken(path.join(internalRoot, 'daemon.token'));
    const auth = new LocalTokenAuthStrategy(token, async () => workspaceId);

    daemon = await startDaemonServer({
      port: 0,
      startWebhookListener: false,
      storage,
      auth,
      runtime: createFakeRuntime(),
      isolator: new NoopIsolator(),
      secretStore: new InMemorySecretStore(),
      gitWorktree,
      appInternalRoot: internalRoot,
    });
  });

  afterEach(async () => {
    await daemon.close();
    await storage.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  async function createSessionWithManagedWorktree(params: {
    id: string;
    title: string;
    branch: string;
    linkedBotId?: string | null;
    parentCodeSessionId?: string | null;
    updatedAt?: string;
  }): Promise<{ session: CodeSession; worktreePath: string; worktreeId: string }> {
    const now = params.updatedAt ?? new Date().toISOString();
    const session = await storage.repos.codeSessions.upsert({
      id: params.id,
      workspaceId,
      parentCodeSessionId: params.parentCodeSessionId ?? null,
      title: params.title,
      slug: params.id,
      lifecycle: 'collaborative',
      providerProfileId: profile.id,
      model: null,
      effort: null,
      autonomyPolicy: 'code_loose',
      codeMode: 'unsupported',
      status: 'active',
      briefJson: null,
      linkedConversationId: null,
      linkedBotId: params.linkedBotId ?? bot.id,
      createdAt: now,
      updatedAt: now,
    });

    const wtInfo = await daemon.gitWorktree.createManagedWorktree({
      project,
      appInternalRoot: internalRoot,
      slug: params.id,
      baseBranch: 'main',
      explicitBranch: params.branch,
    });
    const worktree = await storage.repos.worktrees.upsert({
      id: `wt_${params.id}`,
      workspaceId,
      projectId: project.id,
      origin: 'managed',
      path: wtInfo.path,
      branch: wtInfo.branch,
      createdByCodeSessionId: session.id,
      createdAt: now,
    });
    await storage.repos.codeSessions.upsertMount({
      workspaceId,
      codeSessionId: session.id,
      worktreeId: worktree.id,
      role: 'writer',
      mountedAt: now,
    });
    return { session, worktreePath: wtInfo.path, worktreeId: worktree.id };
  }

  async function bindPr(
    codeSessionId: string,
    number: number,
    state: 'OPEN' | 'CLOSED' | 'MERGED',
  ): Promise<void> {
    const now = new Date().toISOString();
    prStateByNumber.set(number, state);
    await storage.repos.pullRequestBindings.insertIfAbsent({
      id: `prb_${codeSessionId}_${number}`,
      workspaceId,
      codeSessionId,
      host: 'github.com',
      owner: 'acme',
      repo: 'demo-repo',
      number,
      url: `https://github.com/acme/demo-repo/pull/${number}`,
      title: `PR #${number}`,
      state,
      isDraft: false,
      reviewDecision: state === 'MERGED' ? 'APPROVED' : null,
      checksStatus: 'passing',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      headRefName: `feat/pr-${number}`,
      baseRefName: 'main',
      githubUpdatedAt: now,
      origin: 'session_action',
      fetchedAt: now,
      createdAt: now,
    });
  }

  it('auto-vacuums idle clean Agents when bound PRs are MERGED or CLOSED, skipping OPEN, dirty, and pending-approval sessions', async () => {
    const merged = await createSessionWithManagedWorktree({
      id: 'cs_merged',
      title: 'Merged Feature',
      branch: 'feat/merged',
    });
    await bindPr(merged.session.id, 10, 'MERGED');

    const closed = await createSessionWithManagedWorktree({
      id: 'cs_closed',
      title: 'Closed Feature',
      branch: 'feat/closed',
    });
    await bindPr(closed.session.id, 11, 'CLOSED');

    const mixed = await createSessionWithManagedWorktree({
      id: 'cs_mixed',
      title: 'Mixed PRs',
      branch: 'feat/mixed',
    });
    await bindPr(mixed.session.id, 12, 'MERGED');
    await bindPr(mixed.session.id, 13, 'OPEN');

    const dirty = await createSessionWithManagedWorktree({
      id: 'cs_dirty',
      title: 'Dirty Merged',
      branch: 'feat/dirty',
    });
    await bindPr(dirty.session.id, 14, 'MERGED');
    await fs.promises.writeFile(path.join(dirty.worktreePath, 'uncommitted.txt'), 'wip\n', 'utf8');

    const awaitingApproval = await createSessionWithManagedWorktree({
      id: 'cs_approval',
      title: 'Awaiting Approval',
      branch: 'feat/approval',
    });
    await bindPr(awaitingApproval.session.id, 15, 'MERGED');
    await daemon.approvalGate.createStandaloneApproval({
      workspaceId,
      botId: bot.id,
      codeSessionId: awaitingApproval.session.id,
      conversationId: null,
      category: 'shell',
      title: 'Pending shell approval',
      payload: {},
    });

    const result = await daemon.agentVacuum.sweepWorkspace(workspaceId);

    expect(result.archived.map((e) => e.codeSessionId).sort()).toEqual(['cs_closed', 'cs_merged']);
    expect(result.archived.every((e) => e.reason === 'pull_request_completed')).toBe(true);
    expect(result.skippedDirty).toEqual(['cs_dirty']);
    expect(result.skippedBusy).toEqual(['cs_approval']);

    // Managed worktrees for archived sessions are removed on disk; PR bindings survive.
    expect(fs.existsSync(merged.worktreePath)).toBe(false);
    expect(fs.existsSync(closed.worktreePath)).toBe(false);
    expect((await storage.repos.codeSessions.getById('cs_merged'))?.status).toBe('archived');
    expect((await storage.repos.pullRequestBindings.listByCodeSession('cs_merged')).length).toBe(1);

    // Mixed, dirty, and pending-approval sessions remain active with worktrees intact.
    expect((await storage.repos.codeSessions.getById('cs_mixed'))?.status).toBe('active');
    expect(fs.existsSync(dirty.worktreePath)).toBe(true);
    expect((await storage.repos.codeSessions.getById('cs_dirty'))?.status).toBe('active');
    expect((await storage.repos.codeSessions.getById('cs_approval'))?.status).toBe('active');
  });

  it('auto-vacuums idle clean Agents past agentIdleVacuumHours and respects active child recency and 0=disabled', async () => {
    const fixedNow = Date.parse('2026-12-26T20:00:00.000Z');
    const oldTs = '2026-12-25T10:00:00.000Z'; // 34 hours ago
    const recentTs = '2026-12-26T18:00:00.000Z'; // 2 hours ago

    const oldRoot = await createSessionWithManagedWorktree({
      id: 'cs_old',
      title: 'Old Root',
      branch: 'feat/old',
      updatedAt: oldTs,
    });
    const recentRoot = await createSessionWithManagedWorktree({
      id: 'cs_recent',
      title: 'Recent Root',
      branch: 'feat/recent',
      updatedAt: recentTs,
    });
    const parentWithActiveChild = await createSessionWithManagedWorktree({
      id: 'cs_parent_old',
      title: 'Old Parent',
      branch: 'feat/parent-old',
      updatedAt: oldTs,
    });
    await createSessionWithManagedWorktree({
      id: 'cs_child_recent',
      title: 'Recent Child',
      branch: 'feat/child-recent',
      parentCodeSessionId: parentWithActiveChild.session.id,
      updatedAt: recentTs,
    });

    const vacuum = new AgentVacuumService({
      storage,
      codeSessionOrchestrator: daemon.codeSessionOrchestrator,
      now: () => fixedNow,
    });

    const sweep1 = await vacuum.sweepWorkspace(workspaceId);
    expect(sweep1.archived).toHaveLength(1);
    expect(sweep1.archived[0]).toMatchObject({
      codeSessionId: oldRoot.session.id,
      reason: 'idle_ttl',
    });
    expect(fs.existsSync(oldRoot.worktreePath)).toBe(false);
    expect((await storage.repos.codeSessions.getById(recentRoot.session.id))?.status).toBe('active');
    expect((await storage.repos.codeSessions.getById(parentWithActiveChild.session.id))?.status).toBe('active');

    // Disable idle TTL (0) and verify old sessions are not reaped.
    const ws = (await storage.repos.workspaces.getById(workspaceId))!;
    await storage.repos.workspaces.upsert({
      ...ws,
      settings: { ...ws.settings, agentIdleVacuumHours: 0 },
    });
    const oldRoot2 = await createSessionWithManagedWorktree({
      id: 'cs_old_disabled',
      title: 'Old While Disabled',
      branch: 'feat/old-disabled',
      updatedAt: oldTs,
    });
    const sweep2 = await vacuum.sweepWorkspace(workspaceId);
    expect(sweep2.archived).toHaveLength(0);
    expect((await storage.repos.codeSessions.getById(oldRoot2.session.id))?.status).toBe('active');
  });

  it('auto-vacuums a child Agent individually when its PR merges while its parent stays active, and triggers on PR refresh', async () => {
    const parent = await createSessionWithManagedWorktree({
      id: 'cs_parent',
      title: 'Parent',
      branch: 'feat/parent',
    });
    const child = await createSessionWithManagedWorktree({
      id: 'cs_child',
      title: 'Child',
      branch: 'feat/child',
      parentCodeSessionId: parent.session.id,
    });
    await bindPr(child.session.id, 42, 'OPEN');

    // Transition PR #42 to MERGED on GitHub and run refreshPullRequestsForAllSessions.
    prStateByNumber.set(42, 'MERGED');
    await daemon.codeSessionOrchestrator.refreshPullRequestsForAllSessions(workspaceId, {
      refresh: true,
    });

    expect((await storage.repos.codeSessions.getById(child.session.id))?.status).toBe('archived');
    expect(fs.existsSync(child.worktreePath)).toBe(false);
    expect((await storage.repos.codeSessions.getById(parent.session.id))?.status).toBe('active');
    expect(fs.existsSync(parent.worktreePath)).toBe(true);
  });

  it('allows a managing Bot to archive clean idle Agents via archive_code_session and refuses unauthorized or dirty archives', async () => {
    const owned = await createSessionWithManagedWorktree({
      id: 'cs_bot_owned',
      title: 'Bot Owned',
      branch: 'feat/bot-owned',
      linkedBotId: bot.id,
    });
    const dirtyOwned = await createSessionWithManagedWorktree({
      id: 'cs_bot_dirty',
      title: 'Bot Dirty',
      branch: 'feat/bot-dirty',
      linkedBotId: bot.id,
    });
    await fs.promises.writeFile(path.join(dirtyOwned.worktreePath, 'dirty.txt'), 'wip\n', 'utf8');

    const leadToken = daemon.harnessMcp.issueToken({
      workspaceId,
      botId: bot.id,
      botSlug: bot.slug,
      conversationId: 'conv_1',
      messageId: null,
      traceId: null,
      hopCount: 0,
    });
    const otherToken = daemon.harnessMcp.issueToken({
      workspaceId,
      botId: otherBot.id,
      botSlug: otherBot.slug,
      conversationId: 'conv_2',
      messageId: null,
      traceId: null,
      hopCount: 0,
    });

    // Non-managing Bot is refused.
    const unauth = await daemon.harnessMcp.callTool(otherToken, 'archive_code_session', {
      codeSessionId: owned.session.id,
    });
    expect(unauth.isError).toBe(true);
    expect(unauth.content[0]?.text).toContain('Not authorized');

    // Dirty managed worktree is refused.
    const dirtyRes = await daemon.harnessMcp.callTool(leadToken, 'archive_code_session', {
      codeSessionId: dirtyOwned.session.id,
    });
    expect(dirtyRes.isError).toBe(true);
    expect(fs.existsSync(dirtyOwned.worktreePath)).toBe(true);

    // Managing Bot archives clean idle Agent and removes its managed worktree.
    const okRes = await daemon.harnessMcp.callTool(leadToken, 'archive_code_session', {
      codeSessionId: owned.session.id,
    });
    expect(okRes.isError).toBeUndefined();
    expect(okRes.structured).toMatchObject({
      codeSessionId: owned.session.id,
      status: 'archived',
      removedWorktreeIds: [owned.worktreeId],
    });
    expect(fs.existsSync(owned.worktreePath)).toBe(false);

    // Calling again is idempotent.
    const repeatRes = await daemon.harnessMcp.callTool(leadToken, 'archive_code_session', {
      codeSessionId: owned.session.id,
    });
    expect(repeatRes.isError).toBeUndefined();
    expect(repeatRes.structured).toMatchObject({
      codeSessionId: owned.session.id,
      status: 'archived',
      alreadyArchived: true,
    });
  });

  it('allows a parent Agent to archive a direct clean idle child via code-session MCP and refuses non-children', async () => {
    const parent = await createSessionWithManagedWorktree({
      id: 'cs_mcp_parent',
      title: 'MCP Parent',
      branch: 'feat/mcp-parent',
    });
    const child = await createSessionWithManagedWorktree({
      id: 'cs_mcp_child',
      title: 'MCP Child',
      branch: 'feat/mcp-child',
      parentCodeSessionId: parent.session.id,
    });
    const unrelated = await createSessionWithManagedWorktree({
      id: 'cs_mcp_other',
      title: 'MCP Other',
      branch: 'feat/mcp-other',
    });

    const parentToken = daemon.codeSessionMcp.issueToken({
      workspaceId,
      codeSessionId: parent.session.id,
    });

    const callTool = async (targetCodeSessionId: string) => {
      const res = await fetch(`${daemon.url}/internal/mcp/code-session`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${parentToken}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'archive_code_session',
            arguments: { targetCodeSessionId },
          },
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }>; structured?: unknown };
      };
    };

    const refused = await callTool(unrelated.session.id);
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0]?.text).toContain('direct child');

    const ok = await callTool(child.session.id);
    expect(ok.result.isError).toBeUndefined();
    expect(ok.result.structured).toMatchObject({
      codeSessionId: child.session.id,
      status: 'archived',
      removedWorktreeIds: [child.worktreeId],
    });
    expect(fs.existsSync(child.worktreePath)).toBe(false);
    expect((await storage.repos.codeSessions.getById(child.session.id))?.status).toBe('archived');
  });
});
