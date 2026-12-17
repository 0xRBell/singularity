import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Bot, ProviderProfile, Workspace } from '@singularity/contracts';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { ApprovalGate } from './approval-gate.js';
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

    // Read-only harness tools auto-approve in workspace_auto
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
        { toolName: 'singularity-harness__read_text_file', readOnly: true, outsideWorkspace: false },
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
    expect(gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'git status' }, '', ctx)).toBe('allow');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: "bash -lc 'ls -la'" }, '', ctx),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'cat memory/notes.md' }, '', ctx),
    ).toBe('allow');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'find . -maxdepth 2' }, '', ctx),
    ).toBe('allow');

    // Mutating, chained, redirected, or escaping shell commands MUST still ask
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'cat /etc/passwd' }, '', ctx),
    ).toBe('ask');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'cat ~/.singularity/daemon.token' }, '', ctx),
    ).toBe('ask');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'ls ../other/private' }, '', ctx),
    ).toBe('ask');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'ls && rm -rf /' }, '', ctx),
    ).toBe('ask');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'cat notes.md > out.txt' }, '', ctx),
    ).toBe('ask');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'find . -delete' }, '', ctx),
    ).toBe('ask');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'git branch -D main' }, '', ctx),
    ).toBe('ask');
    expect(
      gate.evaluatePolicy(wsAutoBot, 'shell', { command: 'npm install left-pad' }, '', ctx),
    ).toBe('ask');
  });
});
