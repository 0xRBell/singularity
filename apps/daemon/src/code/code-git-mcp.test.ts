import { resolveRealPathSafe } from '@singularity/acp';
import { describe, expect, it, vi } from 'vitest';
import { CodeGitMcpServer } from './code-git-mcp.js';
import type { CodeSessionOrchestrator } from './code-session-orchestrator.js';
import { GitWorktreeService, type ExecFileRunner } from './git-worktree.js';

describe('GitWorktreeService push/PR helpers & CodeGitMcpServer', () => {
  it('resolves canonical gitDir/gitCommonDir and guards pushWorktreeBranch / openOrEditPullRequest', async () => {
    let currentBranch = 'singularity/feat-x';
    let hasOpenPr = false;
    const calls: Array<{ file: string; args: string[]; cwd?: string }> = [];

    const runner: ExecFileRunner = async (file, args, options) => {
      calls.push({ file, args, cwd: options?.cwd });
      if (file === 'git' && args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: '/tmp/repo/.git/worktrees/feat-x\n/tmp/repo/.git\n', stderr: '' };
      }
      if (file === 'git' && args.includes('symbolic-ref')) {
        if (!currentBranch) {
          throw new Error('not a symbolic ref');
        }
        return { stdout: `${currentBranch}\n`, stderr: '' };
      }
      if (file === 'git' && args[0] === 'push') {
        return {
          stdout: '',
          stderr: 'To origin\n * [new branch] singularity/feat-x -> singularity/feat-x',
        };
      }
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'view') {
        if (!hasOpenPr) {
          throw new Error('no pull requests found for branch');
        }
        return {
          stdout: JSON.stringify({
            number: 42,
            title: 'feat: native git',
            url: 'https://github.com/org/repo/pull/42',
            state: 'OPEN',
            isDraft: false,
          }),
          stderr: '',
        };
      }
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'create') {
        hasOpenPr = true;
        return { stdout: 'https://github.com/org/repo/pull/42\n', stderr: '' };
      }
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'edit') {
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const svc = new GitWorktreeService({ execFile: runner });

    const dirs = await svc.resolveWorktreeGitDirs('/tmp/wt');
    expect(dirs).toEqual({
      gitDir: resolveRealPathSafe('/tmp/repo/.git/worktrees/feat-x'),
      gitCommonDir: resolveRealPathSafe('/tmp/repo/.git'),
    });

    // Rejects default branch
    currentBranch = 'main';
    await expect(
      svc.pushWorktreeBranch({ worktreePath: '/tmp/wt', defaultBranch: 'main' }),
    ).rejects.toThrow(/default branch/i);

    // Rejects detached HEAD
    currentBranch = '';
    await expect(
      svc.pushWorktreeBranch({ worktreePath: '/tmp/wt', defaultBranch: 'main' }),
    ).rejects.toThrow(/detached/i);

    // Rejects invalid remote
    currentBranch = 'singularity/feat-x';
    await expect(
      svc.pushWorktreeBranch({
        worktreePath: '/tmp/wt',
        defaultBranch: 'main',
        remote: '--exec=evil',
      }),
    ).rejects.toThrow(/invalid git remote/i);

    // Pushes feature branch without force flags
    const pushRes = await svc.pushWorktreeBranch({
      worktreePath: '/tmp/wt',
      defaultBranch: 'main',
    });
    expect(pushRes.pushed).toBe(true);
    expect(pushRes.forced).toBeUndefined();
    expect(pushRes.branch).toBe('singularity/feat-x');
    const pushCall = calls.find((c) => c.file === 'git' && c.args[0] === 'push');
    expect(pushCall?.args).toEqual(['push', '-u', '--', 'origin', 'singularity/feat-x']);

    // Force-pushes feature branch using --force-with-lease (never bare --force/-f)
    const forcePushRes = await svc.pushWorktreeBranch({
      worktreePath: '/tmp/wt',
      defaultBranch: 'main',
      force: true,
    });
    expect(forcePushRes.pushed).toBe(true);
    expect(forcePushRes.forced).toBe(true);
    const forcePushCalls = calls.filter((c) => c.file === 'git' && c.args[0] === 'push');
    expect(forcePushCalls[forcePushCalls.length - 1]?.args).toEqual([
      'push',
      '--force-with-lease',
      '-u',
      '--',
      'origin',
      'singularity/feat-x',
    ]);

    // Force-push still rejects default branch and detached HEAD
    currentBranch = 'main';
    await expect(
      svc.pushWorktreeBranch({ worktreePath: '/tmp/wt', defaultBranch: 'main', force: true }),
    ).rejects.toThrow(/default branch/i);
    currentBranch = '';
    await expect(
      svc.pushWorktreeBranch({ worktreePath: '/tmp/wt', defaultBranch: 'main', force: true }),
    ).rejects.toThrow(/detached/i);
    currentBranch = 'singularity/feat-x';

    // openOrEditPullRequest rejects forcePush without pushFirst
    await expect(
      svc.openOrEditPullRequest({
        worktreePath: '/tmp/wt',
        defaultBranch: 'main',
        title: 'feat: bad force',
        forcePush: true,
      }),
    ).rejects.toThrow(/forcePush requires pushFirst/i);

    // Creates PR when none exists (with pushFirst + forcePush)
    const createRes = await svc.openOrEditPullRequest({
      worktreePath: '/tmp/wt',
      defaultBranch: 'main',
      title: 'feat: native git',
      body: 'Body',
      draft: true,
      pushFirst: true,
      forcePush: true,
    });
    expect(createRes.action).toBe('created');
    expect(createRes.pushed).toBe(true);
    expect(createRes.prStatus.number).toBe(42);
    const pushBeforePrCall = calls.filter((c) => c.file === 'git' && c.args[0] === 'push').at(-1);
    expect(pushBeforePrCall?.args).toEqual([
      'push',
      '--force-with-lease',
      '-u',
      '--',
      'origin',
      'singularity/feat-x',
    ]);
    const createCall = calls.find((c) => c.file === 'gh' && c.args[1] === 'create');
    expect(createCall?.args).toContain('--draft');
    expect(createCall?.args).toContain('--base');
    expect(createCall?.args).toContain('main');

    // Updates PR when an open PR already exists
    const updateRes = await svc.openOrEditPullRequest({
      worktreePath: '/tmp/wt',
      defaultBranch: 'main',
      title: 'feat: updated title',
    });
    expect(updateRes.action).toBe('updated');
    const editCall = calls.find((c) => c.file === 'gh' && c.args[1] === 'edit');
    expect(editCall?.args).toEqual(['pr', 'edit', '42', '--title', 'feat: updated title']);
  });

  it('rejects invalid Pull Request base names on gh pr create and gh pr edit', async () => {
    let hasOpenPr = false;
    const calls: Array<{ file: string; args: string[] }> = [];
    const runner: ExecFileRunner = async (file, args) => {
      calls.push({ file, args });
      if (file === 'git' && args.includes('symbolic-ref')) {
        return { stdout: 'singularity/feat-x\n', stderr: '' };
      }
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'view') {
        if (!hasOpenPr) {
          throw new Error('no pull requests found for branch');
        }
        return {
          stdout: JSON.stringify({
            number: 42,
            title: 'feat: native git',
            url: 'https://github.com/org/repo/pull/42',
            state: 'OPEN',
            isDraft: false,
          }),
          stderr: '',
        };
      }
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'create') {
        hasOpenPr = true;
        return { stdout: 'https://github.com/org/repo/pull/42\n', stderr: '' };
      }
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'edit') {
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const svc = new GitWorktreeService({ execFile: runner });
    const invalidBases = [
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
    ];

    for (const badBase of invalidBases) {
      await expect(
        svc.openOrEditPullRequest({
          worktreePath: '/tmp/wt',
          defaultBranch: 'main',
          title: 'feat: bad base',
          base: badBase,
        }),
      ).rejects.toThrow(/invalid base branch/i);
    }
    expect(
      calls.some((c) => c.file === 'gh' && (c.args[1] === 'create' || c.args[1] === 'edit')),
    ).toBe(false);

    const created = await svc.openOrEditPullRequest({
      worktreePath: '/tmp/wt',
      defaultBranch: 'main',
      title: 'feat: valid base',
      base: 'develop',
    });
    expect(created.action).toBe('created');
    const createCall = calls.find((c) => c.file === 'gh' && c.args[1] === 'create');
    expect(createCall?.args).toEqual([
      'pr',
      'create',
      '--title',
      'feat: valid base',
      '--body',
      '',
      '--base',
      'develop',
      '--head',
      'singularity/feat-x',
    ]);

    for (const badBase of invalidBases) {
      await expect(
        svc.openOrEditPullRequest({
          worktreePath: '/tmp/wt',
          defaultBranch: 'main',
          title: 'feat: bad edit base',
          base: badBase,
        }),
      ).rejects.toThrow(/invalid base branch/i);
    }
    expect(calls.filter((c) => c.file === 'gh' && c.args[1] === 'edit')).toHaveLength(0);

    const updated = await svc.openOrEditPullRequest({
      worktreePath: '/tmp/wt',
      defaultBranch: 'main',
      title: 'feat: valid edit base',
      base: 'develop',
    });
    expect(updated.action).toBe('updated');
    const editCall = calls.find((c) => c.file === 'gh' && c.args[1] === 'edit');
    expect(editCall?.args).toEqual([
      'pr',
      'edit',
      '42',
      '--title',
      'feat: valid edit base',
      '--base',
      'develop',
    ]);
  });

  it('supports fetchWorktree and pullWorktreeBranch with ref/branch validation, dirty/detached/ff-only guards', async () => {
    let currentBranch = 'singularity/feat-x';
    let porcelainStatus = '';
    let headSha = 'aaa1111';
    let failNonFf = false;
    const calls: Array<{ file: string; args: string[]; cwd?: string }> = [];

    const runner: ExecFileRunner = async (file, args, options) => {
      calls.push({ file, args, cwd: options?.cwd });
      if (file === 'git' && args.includes('symbolic-ref')) {
        if (!currentBranch) {
          throw new Error('not a symbolic ref');
        }
        return { stdout: `${currentBranch}\n`, stderr: '' };
      }
      if (file === 'git' && args.includes('status') && args.includes('--porcelain=v1')) {
        return { stdout: porcelainStatus, stderr: '' };
      }
      if (file === 'git' && args.includes('rev-parse') && args[args.length - 1] === 'HEAD') {
        return { stdout: `${headSha}\n`, stderr: '' };
      }
      if (file === 'git' && args[0] === 'fetch') {
        return { stdout: '', stderr: 'From origin\n * branch main -> FETCH_HEAD' };
      }
      if (file === 'git' && args[0] === 'pull') {
        if (failNonFf) {
          const err = new Error('fatal: Not possible to fast-forward, aborting.');
          (err as Error & { stderr?: string }).stderr =
            'fatal: Not possible to fast-forward, aborting.';
          throw err;
        }
        headSha = 'bbb2222';
        return { stdout: 'Updating aaa1111..bbb2222\nFast-forward\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const svc = new GitWorktreeService({ execFile: runner });

    // fetchWorktree defaults to `git fetch origin`
    const fetchAll = await svc.fetchWorktree({ worktreePath: '/tmp/wt' });
    expect(fetchAll).toMatchObject({ remote: 'origin', fetched: true });
    expect(fetchAll.branch).toBeUndefined();
    expect(fetchAll.pruned).toBeUndefined();
    expect(calls.filter((c) => c.args[0] === 'fetch').at(-1)?.args).toEqual([
      'fetch',
      '--',
      'origin',
    ]);

    // fetchWorktree with branch and prune
    const fetchBranch = await svc.fetchWorktree({
      worktreePath: '/tmp/wt',
      branch: 'main',
      prune: true,
    });
    expect(fetchBranch).toMatchObject({
      remote: 'origin',
      branch: 'main',
      pruned: true,
      fetched: true,
    });
    expect(calls.filter((c) => c.args[0] === 'fetch').at(-1)?.args).toEqual([
      'fetch',
      '--prune',
      '--',
      'origin',
      'main',
    ]);

    // Rejects invalid remote and branch/refspec inputs on fetch and pull
    for (const badRemote of ['--upload-pack=evil', '+origin', 'origin:bad', 'origin evil', '']) {
      await expect(
        svc.fetchWorktree({ worktreePath: '/tmp/wt', remote: badRemote }),
      ).rejects.toThrow(/invalid git remote/i);
      await expect(
        svc.pullWorktreeBranch({ worktreePath: '/tmp/wt', remote: badRemote }),
      ).rejects.toThrow(/invalid git remote/i);
    }

    for (const badBranch of [
      '-v',
      '--upload-pack=evil',
      '+main',
      'main:refs/heads/main',
      'main..HEAD',
      'feat branch',
      'HEAD~1',
      'HEAD^',
      'feat*',
      'feat?',
      'feat[0]',
      'feat\\bar',
      'main@{0}',
      '@',
      '.hidden',
      'foo/.bar',
      'foo//bar',
      'foo/',
      '/foo',
      'foo.lock',
      '',
    ]) {
      await expect(
        svc.fetchWorktree({ worktreePath: '/tmp/wt', branch: badBranch }),
      ).rejects.toThrow(/invalid branch name/i);
      await expect(
        svc.pullWorktreeBranch({ worktreePath: '/tmp/wt', branch: badBranch }),
      ).rejects.toThrow(/invalid branch name/i);
    }

    // pullWorktreeBranch defaults to --ff-only for current branch
    const pullDefault = await svc.pullWorktreeBranch({ worktreePath: '/tmp/wt' });
    expect(pullDefault).toMatchObject({
      branch: 'singularity/feat-x',
      remote: 'origin',
      remoteBranch: 'singularity/feat-x',
      mode: 'ff-only',
      pulled: true,
      headBefore: 'aaa1111',
      headAfter: 'bbb2222',
      updated: true,
    });
    expect(calls.filter((c) => c.args[0] === 'pull').at(-1)?.args).toEqual([
      'pull',
      '--ff-only',
      '--',
      'origin',
      'singularity/feat-x',
    ]);

    // pullWorktreeBranch supports explicit branch and rebase: true
    headSha = 'bbb2222';
    const pullRebase = await svc.pullWorktreeBranch({
      worktreePath: '/tmp/wt',
      branch: 'main',
      rebase: true,
    });
    expect(pullRebase).toMatchObject({
      branch: 'singularity/feat-x',
      remote: 'origin',
      remoteBranch: 'main',
      mode: 'rebase',
      pulled: true,
      updated: false,
    });
    expect(calls.filter((c) => c.args[0] === 'pull').at(-1)?.args).toEqual([
      'pull',
      '--rebase',
      '--',
      'origin',
      'main',
    ]);

    // Refuses dirty worktree without running git pull
    const pullCountBeforeDirty = calls.filter((c) => c.args[0] === 'pull').length;
    porcelainStatus = ' M src/index.ts\n?? untracked.txt\n';
    await expect(svc.pullWorktreeBranch({ worktreePath: '/tmp/wt' })).rejects.toThrow(
      /dirty worktree/i,
    );
    expect(calls.filter((c) => c.args[0] === 'pull').length).toBe(pullCountBeforeDirty);
    porcelainStatus = '';

    // Refuses detached HEAD without running git pull
    currentBranch = '';
    await expect(svc.pullWorktreeBranch({ worktreePath: '/tmp/wt' })).rejects.toThrow(/detached/i);
    expect(calls.filter((c) => c.args[0] === 'pull').length).toBe(pullCountBeforeDirty);
    currentBranch = 'singularity/feat-x';

    // Surfaces non-fast-forward rejection with actionable guidance (409)
    failNonFf = true;
    await expect(svc.pullWorktreeBranch({ worktreePath: '/tmp/wt' })).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/cannot be fast-forwarded/i),
    });
  });

  it('CodeGitMcpServer scopes tokens and exposes only fetch_worktree, pull_worktree_branch, push_worktree_branch, and open_pull_request', async () => {
    const server = new CodeGitMcpServer();
    const resolveWritableWorktreeIdForSession = vi.fn(async () => 'wt_1');
    const fetchWorktree = vi.fn(async () => ({
      remote: 'origin',
      fetched: true as const,
      output: 'ok',
    }));
    const pullWorktreeBranch = vi.fn(async () => ({
      branch: 'feat-a',
      remote: 'origin',
      remoteBranch: 'feat-a',
      mode: 'ff-only' as const,
      pulled: true as const,
      headBefore: '111',
      headAfter: '222',
      updated: true,
      output: 'Fast-forward',
    }));
    const pushWorktreeBranch = vi.fn(async () => ({
      branch: 'feat-a',
      remote: 'origin',
      pushed: true as const,
      output: 'ok',
    }));
    const openOrEditPullRequest = vi.fn(async () => ({
      action: 'created' as const,
      prStatus: {
        number: 7,
        title: 'PR title',
        url: 'https://github.com/org/repo/pull/7',
        state: 'OPEN' as const,
        isDraft: false,
      },
      pushed: true,
    }));

    server.setCodeSessionOrchestrator({
      resolveWritableWorktreeIdForSession,
      fetchWorktree,
      pullWorktreeBranch,
      pushWorktreeBranch,
      openOrEditPullRequest,
    } as unknown as CodeSessionOrchestrator);

    const token = server.issueToken({ workspaceId: 'ws_1', codeSessionId: 'cs_1' });

    const listRes = await server.handleJsonRpc(token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    const toolDefs =
      (
        listRes?.result as {
          tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
        }
      )?.tools ?? [];
    const tools = toolDefs.map((t) => t.name);
    expect(tools).toEqual([
      'fetch_worktree',
      'pull_worktree_branch',
      'push_worktree_branch',
      'open_pull_request',
    ]);
    expect(toolDefs[0]?.inputSchema.properties).toHaveProperty('branch');
    expect(toolDefs[0]?.inputSchema.properties).toHaveProperty('prune');
    expect(toolDefs[1]?.inputSchema.properties).toHaveProperty('branch');
    expect(toolDefs[1]?.inputSchema.properties).toHaveProperty('rebase');
    expect(toolDefs[2]?.inputSchema.properties).toHaveProperty('force');
    expect(toolDefs[3]?.inputSchema.properties).toHaveProperty('forcePush');

    const fetchCallRes = await server.handleJsonRpc(token, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'fetch_worktree', arguments: { branch: 'main', prune: true } },
    });
    expect((fetchCallRes?.result as { isError?: boolean })?.isError).toBeUndefined();
    expect(fetchWorktree).toHaveBeenCalledWith(
      'ws_1',
      'cs_1',
      'wt_1',
      { branch: 'main', prune: true },
      { actorKind: 'provider' },
    );

    const badFetchPruneRes = await server.handleJsonRpc(token, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'fetch_worktree', arguments: { prune: 'yes' } },
    });
    expect((badFetchPruneRes?.result as { isError?: boolean })?.isError).toBe(true);

    const badFetchBranchRes = await server.handleJsonRpc(token, {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'fetch_worktree', arguments: { branch: '   ' } },
    });
    expect((badFetchBranchRes?.result as { isError?: boolean })?.isError).toBe(true);

    const pullCallRes = await server.handleJsonRpc(token, {
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'pull_worktree_branch', arguments: { branch: 'main', rebase: true } },
    });
    expect((pullCallRes?.result as { isError?: boolean })?.isError).toBeUndefined();
    expect(pullWorktreeBranch).toHaveBeenCalledWith(
      'ws_1',
      'cs_1',
      'wt_1',
      { branch: 'main', rebase: true },
      { actorKind: 'provider' },
    );

    const badPullRebaseRes = await server.handleJsonRpc(token, {
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'pull_worktree_branch', arguments: { rebase: 'yes' } },
    });
    expect((badPullRebaseRes?.result as { isError?: boolean })?.isError).toBe(true);

    const badPullBranchRes = await server.handleJsonRpc(token, {
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'pull_worktree_branch', arguments: { branch: '' } },
    });
    expect((badPullBranchRes?.result as { isError?: boolean })?.isError).toBe(true);

    const pushCallRes = await server.handleJsonRpc(token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'push_worktree_branch', arguments: {} },
    });
    expect((pushCallRes?.result as { isError?: boolean })?.isError).toBeUndefined();
    expect(pushWorktreeBranch).toHaveBeenCalledWith('ws_1', 'cs_1', 'wt_1', {
      actorKind: 'provider',
    });

    const forcePushCallRes = await server.handleJsonRpc(token, {
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'push_worktree_branch', arguments: { force: true } },
    });
    expect((forcePushCallRes?.result as { isError?: boolean })?.isError).toBeUndefined();
    expect(pushWorktreeBranch).toHaveBeenCalledWith('ws_1', 'cs_1', 'wt_1', {
      actorKind: 'provider',
      force: true,
    });

    const badForceTypeRes = await server.handleJsonRpc(token, {
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'push_worktree_branch', arguments: { force: 'yes' } },
    });
    expect((badForceTypeRes?.result as { isError?: boolean })?.isError).toBe(true);

    const prCallRes = await server.handleJsonRpc(token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'open_pull_request',
        arguments: { title: 'PR title', pushFirst: true, forcePush: true },
      },
    });
    expect((prCallRes?.result as { isError?: boolean })?.isError).toBeUndefined();
    expect(openOrEditPullRequest).toHaveBeenCalledWith(
      'ws_1',
      'cs_1',
      'wt_1',
      { title: 'PR title', pushFirst: true, forcePush: true },
      { actorKind: 'provider' },
    );

    const prForceWithoutPushRes = await server.handleJsonRpc(token, {
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: {
        name: 'open_pull_request',
        arguments: { title: 'PR title', forcePush: true },
      },
    });
    expect((prForceWithoutPushRes?.result as { isError?: boolean })?.isError).toBe(true);

    const unknownRes = await server.handleJsonRpc(token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'delete_bot', arguments: {} },
    });
    expect((unknownRes?.result as { isError?: boolean })?.isError).toBe(true);

    server.revokeToken(token);
    const revokedRes = await server.handleJsonRpc(token, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/list',
    });
    expect(revokedRes?.error).toBeDefined();
  });
});
