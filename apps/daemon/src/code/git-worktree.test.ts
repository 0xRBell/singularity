import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, Workspace, Worktree } from '@singularity/contracts';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import type { DaemonAppEnv } from '../routes/helpers.js';
import { createProjectRoutes } from '../routes/projects.js';
import { WsHub } from '../ws-hub.js';
import {
  deriveCodeSessionSlug,
  GitWorktreeError,
  GitWorktreeService,
  type ExecFileRunner,
} from './git-worktree.js';
import { WORKTREE_NAME_PATTERN } from './worktree-name.js';

const execFileAsync = promisify(nodeExecFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const res = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return res.stdout.trim();
}

async function initTempRepo(baseDir: string, name = 'sample-repo'): Promise<string> {
  const repoPath = path.join(baseDir, name);
  fs.mkdirSync(repoPath, { recursive: true });
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.email', 'test@example.com']);
  await runGit(repoPath, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Sample\n', 'utf8');
  fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoPath, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
  await runGit(repoPath, ['add', '.']);
  await runGit(repoPath, ['commit', '-m', 'initial commit']);
  return fs.realpathSync(repoPath);
}

describe('GitWorktreeService & /projects routes', () => {
  let tempRoot: string;
  let appInternalRoot: string;
  let repoRoot: string;
  let storage: StorageProvider;
  let wsHub: WsHub;
  let service: GitWorktreeService;

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-gw-test-')));
    appInternalRoot = path.join(tempRoot, '.singularity');
    fs.mkdirSync(appInternalRoot, { recursive: true });
    repoRoot = await initTempRepo(tempRoot);

    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
    const now = new Date().toISOString();
    const workspace: Workspace = {
      id: 'ws_1',
      name: 'Test WS',
      rootPath: path.join(tempRoot, 'workspace'),
      baseSystemPrompt: '',
      maxAutonomousHops: 6,
      isolationGlobalEnabled: true,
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
    };
    await storage.repos.workspaces.upsert(workspace);
    wsHub = new WsHub();
    service = new GitWorktreeService();
  });

  afterEach(async () => {
    await storage.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  function makeProject(rootPath = repoRoot): Project {
    return {
      id: 'proj_1',
      workspaceId: 'ws_1',
      name: path.basename(rootPath),
      rootPath,
      primaryWorktreeId: 'wt_primary',
      defaultBranch: 'main',
      createdAt: new Date().toISOString(),
    };
  }

  function makeApp() {
    const app = new Hono<DaemonAppEnv>();
    app.use('*', async (c, next) => {
      c.set('requestContext', {
        actor: { kind: 'human', id: 'local-owner' },
        workspaceId: 'ws_1',
        scopes: ['*'],
      });
      await next();
    });
    app.route('/projects', createProjectRoutes({ storage, gitWorktree: service, wsHub }));
    return app;
  }

  it('derives clean safe slugs', () => {
    expect(deriveCodeSessionSlug('Fix OAuth / Login Bug!!')).toBe('fix-oauth-login-bug');
    expect(deriveCodeSessionSlug('---')).toBe('session');
    expect(deriveCodeSessionSlug('a'.repeat(80)).length).toBeLessThanOrEqual(48);
  });

  it('normalizes subdirectory to git root and rejects non-git dirs, bare repos, and missing paths', async () => {
    const normalized = await service.normalizeRepoRoot(path.join(repoRoot, 'src'));
    expect(normalized.rootPath).toBe(repoRoot);
    expect(normalized.name).toBe('sample-repo');
    expect(normalized.defaultBranch).toBe('main');
    expect(normalized.currentBranch).toBe('main');

    const nonGit = path.join(tempRoot, 'plain-dir');
    fs.mkdirSync(nonGit, { recursive: true });
    await expect(service.normalizeRepoRoot(nonGit)).rejects.toMatchObject({
      code: 'NOT_A_GIT_REPO',
      status: 400,
    });

    const bareRepo = path.join(tempRoot, 'bare.git');
    fs.mkdirSync(bareRepo, { recursive: true });
    await runGit(bareRepo, ['init', '--bare']);
    await expect(service.normalizeRepoRoot(bareRepo)).rejects.toMatchObject({
      code: 'BARE_REPO',
      status: 400,
    });

    await expect(
      service.normalizeRepoRoot(path.join(tempRoot, 'does-not-exist')),
    ).rejects.toMatchObject({
      code: 'PATH_NOT_FOUND',
      status: 400,
    });
  });

  it('/projects routes register, deduplicate with 409, block delete with active session, sync worktrees, and delete cleanly', async () => {
    const app = makeApp();
    const events: string[] = [];
    const origBroadcast = wsHub.broadcast.bind(wsHub);
    wsHub.broadcast = (wsId, type, payload) => {
      events.push(type);
      return origBroadcast(wsId, type, payload);
    };

    // Non-git -> 400
    const nonGit = path.join(tempRoot, 'not-git');
    fs.mkdirSync(nonGit, { recursive: true });
    const badRes = await app.request('/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: nonGit }),
    });
    expect(badRes.status).toBe(400);

    // Register via subdirectory -> normalizes to repoRoot
    const createRes = await app.request('/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: path.join(repoRoot, 'src') }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { project: Project; primaryWorktree: Worktree };
    expect(created.project.rootPath).toBe(repoRoot);
    expect(created.project.primaryWorktreeId).toBe(created.primaryWorktree.id);
    expect(created.primaryWorktree.origin).toBe('mounted');
    expect(events).toContain('project.created');

    // Duplicate registration -> 409 with existingProjectId
    const dupRes = await app.request('/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: repoRoot }),
    });
    expect(dupRes.status).toBe(409);
    const dupJson = (await dupRes.json()) as { existingProjectId: string };
    expect(dupJson.existingProjectId).toBe(created.project.id);

    // External git worktree discovered and synced by GET /projects/:id/worktrees
    const extWtPath = path.join(tempRoot, 'ext-wt');
    await runGit(repoRoot, ['worktree', 'add', '-b', 'ext-feature', extWtPath, 'main']);
    const wtRes = await app.request(`/projects/${created.project.id}/worktrees`);
    expect(wtRes.status).toBe(200);
    const wtJson = (await wtRes.json()) as { worktrees: Worktree[] };
    expect(wtJson.worktrees).toHaveLength(2);
    expect(wtJson.worktrees.some((w) => w.branch === 'ext-feature' && w.origin === 'mounted')).toBe(
      true,
    );

    // Seed an active Code Session mounting primary worktree -> DELETE returns 409
    const now = new Date().toISOString();
    await storage.repos.providerProfiles.upsert({
      id: 'prof_1',
      workspaceId: 'ws_1',
      driverId: 'mock',
      name: 'Mock',
      commandOverride: null,
      args: [],
      defaultModel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: false,
        supportsSystemPrompt: 'none',
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: false,
        supportsModelSelection: false,
        supportsPermissionRequests: true,
      },
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.codeSessions.upsert({
      id: 'cs_1',
      workspaceId: 'ws_1',
      parentCodeSessionId: null,
      title: 'Active Session',
      slug: 'active-session',
      lifecycle: 'collaborative',
      providerProfileId: 'prof_1',
      model: null,
      effort: null,
      autonomyPolicy: 'code_default',
      codeMode: 'unsupported',
      status: 'active',
      briefJson: null,
      linkedConversationId: null,
      linkedBotId: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.codeSessions.upsertMount({
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      worktreeId: created.primaryWorktree.id,
      role: 'writer',
      mountedAt: now,
    });

    const delBlockedRes = await app.request(`/projects/${created.project.id}`, {
      method: 'DELETE',
    });
    expect(delBlockedRes.status).toBe(409);

    // Archive session -> DELETE succeeds
    const cs = await storage.repos.codeSessions.getById('cs_1');
    await storage.repos.codeSessions.upsert({ ...cs!, status: 'archived' });
    const delOkRes = await app.request(`/projects/${created.project.id}`, {
      method: 'DELETE',
    });
    expect(delOkRes.status).toBe(200);
    expect(events).toContain('project.deleted');
  });

  it('copies safe .worktreeinclude entries, warns/skips traversal/absolute/escaping symlinks/missing files', async () => {
    const outsideFile = path.join(tempRoot, 'outside-secret.txt');
    fs.writeFileSync(outsideFile, 'TOP_SECRET', 'utf8');
    fs.writeFileSync(path.join(repoRoot, '.env.local'), 'API_KEY=local\n', 'utf8');
    fs.mkdirSync(path.join(repoRoot, 'config'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'config', 'ok.json'), '{"ok":true}\n', 'utf8');
    fs.symlinkSync(outsideFile, path.join(repoRoot, 'config', 'bad-link'));
    fs.symlinkSync(outsideFile, path.join(repoRoot, 'escape-top'));
    fs.writeFileSync(
      path.join(repoRoot, '.worktreeinclude'),
      [
        '# comment line',
        '',
        '.env.local',
        'config',
        '../outside-secret.txt',
        outsideFile,
        'escape-top',
        'missing-file.txt',
      ].join('\n'),
      'utf8',
    );

    const project = makeProject();
    const created = await service.createManagedWorktree({
      project,
      appInternalRoot,
      slug: 'Fix Auth!',
    });

    expect(created.reusedExisting).toBe(false);
    expect(created.branch).toBe('singularity/fix-auth');
    expect(created.path.startsWith(path.join(appInternalRoot, 'worktrees', project.id))).toBe(true);
    expect(fs.readFileSync(path.join(created.path, '.env.local'), 'utf8')).toBe('API_KEY=local\n');
    expect(fs.readFileSync(path.join(created.path, 'config', 'ok.json'), 'utf8')).toBe(
      '{"ok":true}\n',
    );
    expect(fs.existsSync(path.join(created.path, 'config', 'bad-link'))).toBe(false);
    expect(fs.existsSync(path.join(created.path, 'escape-top'))).toBe(false);
    expect(fs.existsSync(path.join(created.path, 'missing-file.txt'))).toBe(false);
    expect(created.warnings.length).toBeGreaterThanOrEqual(4);
  });

  it('auto-generates adjective-verb-noun branch and directory names when slug is omitted', async () => {
    const project = makeProject();
    const created = await service.createManagedWorktree({
      project,
      appInternalRoot,
    });

    const dirName = path.basename(created.path);
    expect(dirName).toMatch(WORKTREE_NAME_PATTERN);
    expect(created.branch).toBe(`singularity/${dirName}`);
    expect(created.branch).not.toContain('ux-guru');
    expect(created.reusedExisting).toBe(false);
  });

  it('auto-suffixes colliding generated singularity/<slug> branches & dirs and handles explicitBranch rules', async () => {
    const project = makeProject();
    const first = await service.createManagedWorktree({
      project,
      appInternalRoot,
      slug: 'feat-x',
    });
    const second = await service.createManagedWorktree({
      project,
      appInternalRoot,
      slug: 'feat-x',
    });
    const third = await service.createManagedWorktree({
      project,
      appInternalRoot,
      slug: 'feat-x',
    });

    expect(first.branch).toBe('singularity/feat-x');
    expect(second.branch).toBe('singularity/feat-x-2');
    expect(third.branch).toBe('singularity/feat-x-3');
    expect(path.basename(first.path)).toBe('feat-x');
    expect(path.basename(second.path)).toBe('feat-x-2');
    expect(path.basename(third.path)).toBe('feat-x-3');

    // Explicit branch already checked out -> reusedExisting: true
    const reused = await service.createManagedWorktree({
      project,
      appInternalRoot,
      slug: 'another',
      explicitBranch: 'singularity/feat-x',
    });
    expect(reused.reusedExisting).toBe(true);
    expect(reused.path).toBe(first.path);

    // Explicit existing unchecked-out local branch -> checked out without -b
    await runGit(repoRoot, ['branch', 'existing-local']);
    const checkedOut = await service.createManagedWorktree({
      project,
      appInternalRoot,
      slug: 'existing',
      explicitBranch: 'existing-local',
    });
    expect(checkedOut.reusedExisting).toBe(false);
    expect(checkedOut.branch).toBe('existing-local');
    expect(await runGit(checkedOut.path, ['symbolic-ref', '--short', 'HEAD'])).toBe(
      'existing-local',
    );
  });

  it('rejects invalid branch/base names before worktree add and still creates valid Worktrees', async () => {
    const project = makeProject();
    const invalidNames = [
      '-v',
      '--upload-pack=evil',
      '+main',
      'main:refs/heads/main',
      'main..HEAD',
      'feat branch',
      'HEAD~1',
      '@',
      '.hidden',
      'foo.lock',
      '   ',
    ];

    for (const bad of invalidNames) {
      await expect(
        service.createManagedWorktree({
          project,
          appInternalRoot,
          slug: 'bad-branch',
          explicitBranch: bad,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH', status: 400 });
      await expect(
        service.createManagedWorktree({
          project,
          appInternalRoot,
          slug: 'bad-base',
          baseBranch: bad,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH', status: 400 });
      await expect(
        service.recreateManagedWorktree({
          project,
          worktreePath: path.join(appInternalRoot, 'worktrees', project.id, 'bad-recreate'),
          branch: bad,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH', status: 400 });
    }

    await runGit(repoRoot, ['branch', 'existing-local']);
    await runGit(repoRoot, ['branch', 'develop']);

    const gitCalls: string[][] = [];
    const tracing = new GitWorktreeService({
      execFile: async (file, args, options) => {
        if (file === 'git') gitCalls.push(args);
        const res = await execFileAsync(file, args, {
          cwd: options?.cwd,
          timeout: options?.timeout,
          encoding: 'utf8',
        });
        return {
          stdout: typeof res.stdout === 'string' ? res.stdout : String(res.stdout),
          stderr: typeof res.stderr === 'string' ? res.stderr : String(res.stderr),
        };
      },
    });

    const checkedOut = await tracing.createManagedWorktree({
      project,
      appInternalRoot,
      slug: 'existing-valid',
      explicitBranch: 'existing-local',
    });
    expect(checkedOut.branch).toBe('existing-local');
    expect(await runGit(checkedOut.path, ['symbolic-ref', '--short', 'HEAD'])).toBe(
      'existing-local',
    );
    const checkoutAdd = gitCalls.find(
      (args) =>
        args.includes('worktree') && args.includes('add') && args.includes('existing-local'),
    );
    expect(checkoutAdd).toBeDefined();
    const checkoutDash = checkoutAdd!.indexOf('--');
    expect(checkoutDash).toBeGreaterThan(-1);
    expect(checkoutAdd!.slice(checkoutDash)).toEqual(['--', checkedOut.path, 'existing-local']);

    gitCalls.length = 0;
    const fromDevelop = await tracing.createManagedWorktree({
      project,
      appInternalRoot,
      slug: 'from-develop',
      explicitBranch: 'feature/from-develop',
      baseBranch: 'develop',
    });
    expect(fromDevelop.branch).toBe('feature/from-develop');
    expect(await runGit(fromDevelop.path, ['symbolic-ref', '--short', 'HEAD'])).toBe(
      'feature/from-develop',
    );
    const createAdd = gitCalls.find(
      (args) =>
        args.includes('worktree') && args.includes('add') && args.includes('feature/from-develop'),
    );
    expect(createAdd).toBeDefined();
    const createDash = createAdd!.indexOf('--');
    expect(createDash).toBeGreaterThan(-1);
    expect(createAdd!.slice(createDash)).toEqual(['--', fromDevelop.path, 'develop']);
  });

  it('inspects dirty worktree, refuses removing non-managed worktrees, removes managed keeping branch, and recreates', async () => {
    const project = makeProject();
    const created = await service.createManagedWorktree({
      project,
      appInternalRoot,
      slug: 'dirty-test',
    });
    const wt: Worktree = {
      id: 'wt_m',
      workspaceId: 'ws_1',
      projectId: project.id,
      origin: 'managed',
      path: created.path,
      branch: created.branch,
      createdByCodeSessionId: 'cs_1',
      createdAt: new Date().toISOString(),
    };

    expect(await service.inspectDirtyWorktree(wt, project.name)).toBeNull();

    // Stage one file, modify another, create untracked file
    fs.writeFileSync(path.join(created.path, 'staged.txt'), 'staged\n', 'utf8');
    await runGit(created.path, ['add', 'staged.txt']);
    fs.writeFileSync(path.join(created.path, 'README.md'), '# Modified\n', 'utf8');
    fs.writeFileSync(path.join(created.path, 'untracked.txt'), 'new\n', 'utf8');

    const dirty = await service.inspectDirtyWorktree(wt, project.name);
    expect(dirty).not.toBeNull();
    expect(dirty!.stagedCount).toBe(1);
    expect(dirty!.unstagedCount).toBe(1);
    expect(dirty!.untrackedCount).toBe(1);
    expect(dirty!.summary).toBe('1 staged, 1 unstaged, 1 untracked');

    // Refuse removing non-managed worktree path
    await expect(
      service.removeManagedWorktree({
        repoRoot,
        appInternalRoot,
        worktreePath: repoRoot,
        force: true,
      }),
    ).rejects.toBeInstanceOf(GitWorktreeError);

    // Force-remove managed worktree; branch must remain intact
    await service.removeManagedWorktree({
      repoRoot,
      appInternalRoot,
      worktreePath: created.path,
      force: true,
    });
    expect(fs.existsSync(created.path)).toBe(false);
    const branches = await runGit(repoRoot, ['branch', '--list', created.branch]);
    expect(branches).toContain(created.branch);

    // Recreate from preserved branch
    const recreated = await service.recreateManagedWorktree({
      project,
      worktreePath: created.path,
      branch: created.branch,
    });
    expect(recreated.kind).toBe('recreated');
    expect(fs.existsSync(created.path)).toBe(true);

    // Missing branch returns warning cleanly
    const missing = await service.recreateManagedWorktree({
      project,
      worktreePath: path.join(appInternalRoot, 'worktrees', project.id, 'gone'),
      branch: 'singularity/does-not-exist',
    });
    expect(missing.kind).toBe('missing_branch');
  });

  it('lists worktree files excluding .git and blocking traversal, and returns diff summary', async () => {
    const entries = await service.listWorktreeFiles(repoRoot);
    expect(entries.some((e) => e.name === '.git')).toBe(false);
    expect(entries[0]).toMatchObject({ name: 'src', kind: 'directory' });
    expect(entries.some((e) => e.name === 'README.md' && e.kind === 'file')).toBe(true);

    await expect(service.listWorktreeFiles(repoRoot, '../')).rejects.toMatchObject({
      code: 'INVALID_PATH',
      status: 400,
    });

    // Make staged, unstaged, untracked edits for diff
    fs.writeFileSync(path.join(repoRoot, 'src', 'index.ts'), 'export const x = 2;\n', 'utf8');
    await runGit(repoRoot, ['add', 'src/index.ts']);
    fs.writeFileSync(path.join(repoRoot, 'README.md'), '# Sample\nLine 2\n', 'utf8');
    fs.writeFileSync(path.join(repoRoot, 'extra.txt'), 'hello\n', 'utf8');

    const diff = await service.getWorktreeDiff(repoRoot);
    expect(diff.branch).toBe('main');
    expect(diff.headSha).toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
    expect(diff.staged).toContain('export const x = 2;');
    expect(diff.unstaged).toContain('Line 2');
    expect(diff.untracked).toContain('extra.txt');
    expect(diff.summary.filesChanged).toBe(3);
    expect(diff.summary.insertions).toBeGreaterThanOrEqual(2);
    expect(diff.summary.deletions).toBeGreaterThanOrEqual(1);

    const summary = await service.getWorktreeDiffSummary(repoRoot);
    expect(summary.summary).toEqual(diff.summary);
    expect(summary.untracked).toEqual(diff.untracked);
    expect(summary.changedFiles).toEqual(
      expect.arrayContaining(['src/index.ts', 'README.md', 'extra.txt']),
    );
  });

  it('caches getPullRequestStatus for 30s, bypasses on refresh, enforces 5s timeout, and degrades when gh is absent', async () => {
    let clock = 1_000_000;
    const mockRunner = vi.fn<ExecFileRunner>(async (_file, _args, options) => {
      expect(options?.timeout).toBe(5000);
      return {
        stdout: JSON.stringify({
          number: 42,
          title: 'Add code sessions',
          url: 'https://github.com/org/repo/pull/42',
          state: 'OPEN',
          isDraft: false,
          reviewDecision: 'APPROVED',
          statusCheckRollup: [{ conclusion: 'SUCCESS', status: 'COMPLETED' }],
          headRefName: 'singularity/code-sessions',
          baseRefName: 'main',
          updatedAt: '2026-12-21T00:00:00Z',
        }),
        stderr: '',
      };
    });

    const cachedService = new GitWorktreeService({ execFile: mockRunner, now: () => clock });
    const first = await cachedService.getPullRequestStatus(repoRoot);
    expect(first.ghAvailable).toBe(true);
    expect(first.prStatus?.number).toBe(42);
    expect(first.prStatus?.checksStatus).toBe('passing');
    expect(mockRunner).toHaveBeenCalledTimes(1);

    // Within 30s TTL -> cached
    clock += 10_000;
    await cachedService.getPullRequestStatus(repoRoot);
    expect(mockRunner).toHaveBeenCalledTimes(1);

    // Bypass cache with refresh: true
    await cachedService.getPullRequestStatus(repoRoot, { refresh: true });
    expect(mockRunner).toHaveBeenCalledTimes(2);

    // After 30s TTL -> refetches
    clock += 31_000;
    await cachedService.getPullRequestStatus(repoRoot);
    expect(mockRunner).toHaveBeenCalledTimes(3);

    // Absent gh (ENOENT) degrades cleanly
    const absentService = new GitWorktreeService({
      execFile: async () => {
        const err = new Error('spawn gh ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      },
    });
    const absent = await absentService.getPullRequestStatus(repoRoot);
    expect(absent).toEqual({ ghAvailable: false, prStatus: null });

    // Timeout degrades cleanly
    const timeoutService = new GitWorktreeService({
      execFile: async () => {
        const err = new Error('Command timed out') as Error & { killed?: boolean };
        err.killed = true;
        throw err;
      },
    });
    const timedOut = await timeoutService.getPullRequestStatus(repoRoot);
    expect(timedOut).toEqual({ ghAvailable: false, prStatus: null });
  });

  it('lists local branches with default and current branches pinned first and handles unborn repos', async () => {
    await runGit(repoRoot, ['branch', 'zebra']);
    await runGit(repoRoot, ['branch', 'alpha']);
    await runGit(repoRoot, ['checkout', '-b', 'feature/active']);

    const listed = await service.listLocalBranches(repoRoot, 'main');
    expect(listed).toEqual({
      branches: ['main', 'feature/active', 'alpha', 'zebra'],
      currentBranch: 'feature/active',
      defaultBranch: 'main',
    });

    // Unborn repository (no commits yet) returns empty branches cleanly
    const unbornRepo = path.join(tempRoot, 'unborn-repo');
    fs.mkdirSync(unbornRepo, { recursive: true });
    await runGit(unbornRepo, ['init', '-b', 'main']);
    const unborn = await service.listLocalBranches(unbornRepo, 'main');
    expect(unborn.branches).toEqual([]);
    expect(unborn.defaultBranch).toBe('main');

    // Also test GET /projects/:id/branches route
    const app = makeApp();

    const regRes = await app.request('/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: repoRoot }),
    });
    expect(regRes.status).toBe(201);
    const registered = (await regRes.json()) as { project: Project };

    const branchesRes = await app.request(`/projects/${registered.project.id}/branches`);
    expect(branchesRes.status).toBe(200);
    const branchesBody = (await branchesRes.json()) as {
      branches: string[];
      currentBranch: string | null;
      defaultBranch: string;
    };
    expect(branchesBody.branches).toEqual(['main', 'feature/active', 'alpha', 'zebra']);
    expect(branchesBody.currentBranch).toBe('feature/active');
    expect(branchesBody.defaultBranch).toBe('main');

    const missingRes = await app.request('/projects/proj_missing/branches');
    expect(missingRes.status).toBe(404);
  });

  it('maps mergeable/mergeStateStatus, resolves repo identity, lists open vs merged fallback PRs, looks up by identity, and caps concurrency at 4', async () => {
    const samplePr = (overrides: Record<string, unknown> = {}) => ({
      number: 101,
      title: 'Test PR',
      url: 'https://github.com/Org/Repo/pull/101',
      state: 'OPEN',
      isDraft: false,
      reviewDecision: 'APPROVED',
      statusCheckRollup: [{ conclusion: 'SUCCESS', status: 'COMPLETED' }],
      headRefName: 'feat/test',
      baseRefName: 'main',
      updatedAt: '2026-12-21T10:00:00Z',
      mergeable: 'CONFLICTING',
      mergeStateStatus: 'DIRTY',
      ...overrides,
    });

    const ghRunner = vi.fn<ExecFileRunner>(async (file, args) => {
      expect(file).toBe('gh');
      if (args[0] === 'pr' && args[1] === 'view' && args.includes('--repo')) {
        const jsonIdx = args.indexOf('--json');
        expect(args[jsonIdx + 1]).toContain('mergeable');
        expect(args[jsonIdx + 1]).toContain('mergeStateStatus');
        const num = Number(args[2]);
        if (num === 404) {
          throw new Error('GraphQL: Could not resolve to a PullRequest with the number of 404.');
        }
        if (num === 502) {
          throw new Error('gh auth token expired');
        }
        return { stdout: JSON.stringify(samplePr({ number: num })), stderr: '' };
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        const jsonIdx = args.indexOf('--json');
        expect(args[jsonIdx + 1]).toContain('mergeable');
        expect(args[jsonIdx + 1]).toContain('mergeStateStatus');
        return { stdout: JSON.stringify(samplePr()), stderr: '' };
      }
      if (args[0] === 'repo' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            nameWithOwner: '0xRBell/Singularity',
            url: 'https://github.enterprise.local/0xRBell/Singularity',
          }),
          stderr: '',
        };
      }
      if (args[0] === 'pr' && args[1] === 'list') {
        const headIdx = args.indexOf('--head');
        const head = args[headIdx + 1];
        const stateIdx = args.indexOf('--state');
        const state = args[stateIdx + 1];
        if (head === 'feat/two-open' && state === 'open') {
          return {
            stdout: JSON.stringify([samplePr({ number: 1 }), samplePr({ number: 2 })]),
            stderr: '',
          };
        }
        if (head === 'feat/merged-only' && state === 'open') {
          return { stdout: '[]', stderr: '' };
        }
        if (head === 'feat/merged-only' && state === 'all') {
          return {
            stdout: JSON.stringify([
              samplePr({ number: 10, state: 'CLOSED', updatedAt: '2026-12-20T00:00:00Z' }),
              samplePr({ number: 11, state: 'MERGED', updatedAt: '2026-12-21T00:00:00Z' }),
            ]),
            stderr: '',
          };
        }
        return { stdout: '[]', stderr: '' };
      }
      throw new Error(`Unexpected gh call: ${args.join(' ')}`);
    });

    let clock = 2_000_000;
    const prService = new GitWorktreeService({ execFile: ghRunner, now: () => clock });

    // getPullRequestStatus includes mergeable + mergeStateStatus
    const status = await prService.getPullRequestStatus(repoRoot);
    expect(status.prStatus?.mergeable).toBe('CONFLICTING');
    expect(status.prStatus?.mergeStateStatus).toBe('DIRTY');

    // resolveRepoIdentity parses host and lowercases owner/repo
    const identity = await prService.resolveRepoIdentity(repoRoot);
    expect(identity).toEqual({
      host: 'github.enterprise.local',
      owner: '0xrbell',
      repo: 'singularity',
    });

    // listPullRequestsForHead returns all open PRs without falling back to --state all
    const openRes = await prService.listPullRequestsForHead(repoRoot, 'feat/two-open');
    expect(openRes.ghAvailable).toBe(true);
    expect(openRes.pullRequests.map((p) => p.number)).toEqual([1, 2]);

    // listPullRequestsForHead falls back to latest MERGED/CLOSED when no open PRs exist
    const mergedRes = await prService.listPullRequestsForHead(repoRoot, 'feat/merged-only');
    expect(mergedRes.ghAvailable).toBe(true);
    expect(mergedRes.pullRequests).toHaveLength(1);
    expect(mergedRes.pullRequests[0]?.number).toBe(11);
    expect(mergedRes.pullRequests[0]?.state).toBe('MERGED');

    // getPullRequestByIdentity caches for 30s and distinguishes notFound vs gh unavailable
    const callsBefore = ghRunner.mock.calls.length;
    const found1 = await prService.getPullRequestByIdentity({
      host: 'github.com',
      owner: 'Org',
      repo: 'Repo',
      number: 101,
    });
    expect(found1.ghAvailable).toBe(true);
    expect(found1.prStatus?.number).toBe(101);
    await prService.getPullRequestByIdentity({
      host: 'github.com',
      owner: 'org',
      repo: 'repo',
      number: 101,
    });
    expect(ghRunner.mock.calls.length - callsBefore).toBe(1);

    clock += 31_000;
    await prService.getPullRequestByIdentity({
      host: 'github.com',
      owner: 'org',
      repo: 'repo',
      number: 101,
    });
    expect(ghRunner.mock.calls.length - callsBefore).toBe(2);

    const notFound = await prService.getPullRequestByIdentity({
      host: 'github.com',
      owner: 'org',
      repo: 'repo',
      number: 404,
    });
    expect(notFound).toEqual({ ghAvailable: true, notFound: true, prStatus: null });

    const unavailable = await prService.getPullRequestByIdentity({
      host: 'github.com',
      owner: 'org',
      repo: 'repo',
      number: 502,
    });
    expect(unavailable).toEqual({ ghAvailable: false, prStatus: null });

    // Concurrency semaphore caps concurrent in-flight gh PR lookups at 4
    let inFlight = 0;
    let maxInFlight = 0;
    const slowService = new GitWorktreeService({
      execFile: async (_file, args) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;
        const num = Number(args[2]) || 1;
        return { stdout: JSON.stringify(samplePr({ number: num })), stderr: '' };
      },
    });
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        slowService.getPullRequestByIdentity({
          host: 'github.com',
          owner: 'org',
          repo: 'repo',
          number: idx + 1,
        }),
      ),
    );
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
  });

  it('resolveRepoAndWorktree maps repo root, nested subdir, linked worktree, and linked worktree subdir to the same canonical projectRootPath', async () => {
    const deepDir = path.join(repoRoot, 'src', 'nested', 'deep');
    fs.mkdirSync(deepDir, { recursive: true });

    const linkedWtRaw = path.join(tempRoot, 'linked-feature-wt');
    await runGit(repoRoot, ['worktree', 'add', '-b', 'feature/linked', linkedWtRaw, 'main']);
    const linkedWt = fs.realpathSync(linkedWtRaw);
    const linkedSubdir = path.join(linkedWt, 'src');

    const symlinkToSubdir = path.join(tempRoot, 'symlink-to-deep');
    fs.symlinkSync(deepDir, symlinkToSubdir);

    const fromRoot = await service.resolveRepoAndWorktree(repoRoot);
    const fromSubdir = await service.resolveRepoAndWorktree(deepDir);
    const fromSymlink = await service.resolveRepoAndWorktree(symlinkToSubdir);
    const fromLinkedWt = await service.resolveRepoAndWorktree(linkedWt);
    const fromLinkedSubdir = await service.resolveRepoAndWorktree(linkedSubdir);

    expect(fromRoot).toEqual({
      kind: 'git',
      canonicalPath: repoRoot,
      projectRootPath: repoRoot,
      projectName: 'sample-repo',
      defaultBranch: 'main',
      projectBranch: 'main',
      worktreePath: repoRoot,
      worktreeBranch: 'main',
    });

    expect(fromSubdir).toEqual({
      kind: 'git',
      canonicalPath: deepDir,
      projectRootPath: repoRoot,
      projectName: 'sample-repo',
      defaultBranch: 'main',
      projectBranch: 'main',
      worktreePath: repoRoot,
      worktreeBranch: 'main',
    });

    expect(fromSymlink).toEqual(fromSubdir);

    expect(fromLinkedWt).toEqual({
      kind: 'git',
      canonicalPath: linkedWt,
      projectRootPath: repoRoot,
      projectName: 'sample-repo',
      defaultBranch: 'main',
      projectBranch: 'main',
      worktreePath: linkedWt,
      worktreeBranch: 'feature/linked',
    });

    expect(fromLinkedSubdir).toEqual({
      kind: 'git',
      canonicalPath: linkedSubdir,
      projectRootPath: repoRoot,
      projectName: 'sample-repo',
      defaultBranch: 'main',
      projectBranch: 'main',
      worktreePath: linkedWt,
      worktreeBranch: 'feature/linked',
    });

    // Non-git directory returns kind: 'non_git' cleanly without throwing
    const nonGit = path.join(tempRoot, 'plain-non-git');
    fs.mkdirSync(nonGit, { recursive: true });
    const resolvedNonGit = await service.resolveRepoAndWorktree(nonGit);
    expect(resolvedNonGit).toEqual({
      kind: 'non_git',
      canonicalPath: fs.realpathSync(nonGit),
    });

    // Bare repo still rejects with BARE_REPO
    const bareRepo = path.join(tempRoot, 'bare-resolve.git');
    fs.mkdirSync(bareRepo, { recursive: true });
    await runGit(bareRepo, ['init', '--bare']);
    await expect(service.resolveRepoAndWorktree(bareRepo)).rejects.toMatchObject({
      code: 'BARE_REPO',
      status: 400,
    });

    // Missing path, file path, and NUL byte reject with GitWorktreeError
    await expect(
      service.resolveRepoAndWorktree(path.join(tempRoot, 'nonexistent-dir')),
    ).rejects.toMatchObject({ code: 'PATH_NOT_FOUND', status: 400 });

    const regularFile = path.join(tempRoot, 'a-file.txt');
    fs.writeFileSync(regularFile, 'hi', 'utf8');
    await expect(service.resolveRepoAndWorktree(regularFile)).rejects.toMatchObject({
      code: 'INVALID_PATH',
      status: 400,
    });

    await expect(service.resolveRepoAndWorktree(`${nonGit}\0bad`)).rejects.toMatchObject({
      code: 'INVALID_PATH',
      status: 400,
    });
  });
});
