import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import {
  ProviderModelCatalogSchema,
  WorkspaceSettingsSchema,
  type Bot,
  type Conversation,
  type ProviderProfile,
} from '@singularity/contracts';
import {
  createSqliteStorageProvider,
  initWorkspaceFilesystem,
  type StorageProvider,
} from '@singularity/storage';
import { isSafeReadOnlyMcpTool } from './approval-gate.js';
import { LocalTokenAuthStrategy } from './auth.js';
import { CONTROL_PLANE_READ_ONLY_TOOL_NAMES } from './harness-control-plane.js';
import { createDaemonContext, type DaemonRuntimeContext } from './server.js';

async function waitForPendingApproval(
  storage: StorageProvider,
  workspaceId: string,
  timeoutMs = 2000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pending = await storage.repos.approvals.list(workspaceId, { status: 'pending' });
    if (pending.length > 0) {
      return pending[0]!;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for pending approval');
}

class CapturingSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: string[] = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }
}

describe('Harness MCP Control Plane (Tiered UI Parity)', () => {
  let tmpDir: string;
  let workspaceRoot: string;
  let storage: StorageProvider;
  let ctx: DaemonRuntimeContext;
  let workspaceId: string;
  let profile: ProviderProfile;
  let autoBot: Bot;
  let peerBot: Bot;
  let askBot: Bot;
  let autoDirect: Conversation;
  let peerDirect: Conversation;
  let autoToken: string;
  let askToken: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-cp-test-'));
    workspaceRoot = path.join(tmpDir, 'workspace');
    await initWorkspaceFilesystem(workspaceRoot);

    storage = createSqliteStorageProvider({ dbPath: path.join(tmpDir, 'singularity.db') });
    await storage.migrate();
    const auth = new LocalTokenAuthStrategy('test-token');
    ctx = createDaemonContext({
      port: 0,
      storage,
      auth,
      appInternalRoot: path.join(tmpDir, '.singularity'),
      secretStoreBackend: 'memory',
    });

    const now = new Date().toISOString();
    workspaceId = 'ws_test';
    await storage.repos.workspaces.upsert({
      id: workspaceId,
      name: 'Test Workspace',
      rootPath: workspaceRoot,
      baseSystemPrompt: 'Base workspace instructions.',
      maxAutonomousHops: 6,
      isolationGlobalEnabled: true,
      settings: WorkspaceSettingsSchema.parse({}),
      initialized: true,
      createdAt: now,
      updatedAt: now,
    });

    profile = await storage.repos.providerProfiles.upsert({
      id: 'prof_test',
      workspaceId,
      driverId: 'claude-code',
      name: 'Claude Test',
      commandOverride: null,
      args: [],
      defaultModel: 'claude-sonnet-4-5',
      defaultReasoningLevel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: false,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: true,
        supportsMultimodal: false,
        supportsModelSelection: true,
        supportsReasoningSelection: false,
        supportsPermissionRequests: true,
      },
      modelCatalog: ProviderModelCatalogSchema.parse({
        models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
      }),
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });

    autoBot = await storage.repos.bots.upsert({
      id: 'bot_auto',
      workspaceId,
      slug: 'builder',
      name: 'Builder',
      description: 'Builds things',
      avatar: { kind: 'horizon', value: 'classic' },
      defaultProviderProfileId: profile.id,
      defaultModel: 'claude-sonnet-4-5',
      defaultReasoningLevel: null,
      instructions: 'Initial instructions.',
      overrideBasePrompt: false,
      autonomyPolicy: { mode: 'full_auto', rules: [] },
      isolationEnabled: true,
      mcpOverrides: {},
      skillOverrides: {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    peerBot = await storage.repos.bots.upsert({
      id: 'bot_peer',
      workspaceId,
      slug: 'researcher',
      name: 'Researcher',
      description: 'Researches things',
      avatar: { kind: 'horizon', value: 'cobalt' },
      defaultProviderProfileId: profile.id,
      defaultModel: 'claude-sonnet-4-5',
      defaultReasoningLevel: null,
      instructions: 'Peer instructions.',
      overrideBasePrompt: false,
      autonomyPolicy: { mode: 'ask', rules: [] },
      isolationEnabled: true,
      mcpOverrides: {},
      skillOverrides: {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    askBot = await storage.repos.bots.upsert({
      id: 'bot_ask',
      workspaceId,
      slug: 'cautious',
      name: 'Cautious',
      description: 'Asks first',
      avatar: { kind: 'horizon', value: 'sage' },
      defaultProviderProfileId: profile.id,
      defaultModel: null,
      defaultReasoningLevel: null,
      instructions: 'Ask before mutating.',
      overrideBasePrompt: false,
      autonomyPolicy: { mode: 'ask', rules: [] },
      isolationEnabled: true,
      mcpOverrides: {},
      skillOverrides: {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    autoDirect = await storage.repos.conversations.upsert({
      id: 'conv_direct_auto',
      workspaceId,
      kind: 'direct_chat',
      title: autoBot.name,
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: autoBot.id,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    peerDirect = await storage.repos.conversations.upsert({
      id: 'conv_direct_peer',
      workspaceId,
      kind: 'direct_chat',
      title: peerBot.name,
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: peerBot.id,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    autoToken = ctx.harnessMcp.issueToken({
      workspaceId,
      botId: autoBot.id,
      botSlug: autoBot.slug,
      conversationId: autoDirect.id,
      messageId: null,
      traceId: null,
      hopCount: 0,
    });

    askToken = ctx.harnessMcp.issueToken({
      workspaceId,
      botId: askBot.id,
      botSlug: askBot.slug,
      conversationId: autoDirect.id,
      messageId: null,
      traceId: null,
      hopCount: 0,
    });
  });

  afterEach(async () => {
    await ctx.orchestrator.stopAll();
    await ctx.routineScheduler.close();
    await ctx.serviceManager.close();
    await storage.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('registers all read-only control-plane tools as safe in ApprovalGate', () => {
    for (const toolName of CONTROL_PLANE_READ_ONLY_TOOL_NAMES) {
      expect(isSafeReadOnlyMcpTool(toolName)).toBe(true);
      expect(isSafeReadOnlyMcpTool(`mcp__singularity-harness__${toolName}`)).toBe(true);
    }
    expect(isSafeReadOnlyMcpTool('update_bot')).toBe(false);
    expect(isSafeReadOnlyMcpTool('delete_bot')).toBe(false);
    expect(isSafeReadOnlyMcpTool('update_workspace_settings')).toBe(false);
  });

  it('allows a Bot in full_auto to update its own instructions without human approval, while ask mode pauses for approval', async () => {
    // full_auto self-update of instructions succeeds immediately
    const res = await ctx.harnessMcp.callTool(autoToken, 'update_bot', {
      instructions: 'Updated self instructions for @builder.',
      description: 'Builds & maintains systems',
    });
    expect(res.isError).toBeUndefined();
    const structured = res.structured as { status: string; bot: Bot };
    expect(structured.status).toBe('ok');
    expect(structured.bot.instructions).toBe('Updated self instructions for @builder.');
    expect(structured.bot.description).toBe('Builds & maintains systems');

    const getRes = await ctx.harnessMcp.callTool(autoToken, 'get_bot', {});
    expect((getRes.structured as { bot: Bot }).bot.instructions).toBe(
      'Updated self instructions for @builder.',
    );

    // ask mode Bot pauses for human approval even on self-update
    const pendingPromise = ctx.harnessMcp.callTool(askToken, 'update_bot', {
      instructions: 'Cautious updated instructions.',
    });
    const approval = await waitForPendingApproval(storage, workspaceId);
    expect(approval.botId).toBe(askBot.id);
    expect(approval.title).toContain('@cautious');
    await ctx.approvalGate.resolveApproval(approval.id, 'approve_once', 'human');

    const askRes = await pendingPromise;
    expect((askRes.structured as { status: string; bot: Bot }).status).toBe('ok');
    expect((askRes.structured as { bot: Bot }).bot.instructions).toBe(
      'Cautious updated instructions.',
    );
  });

  it('always requires human approval for high-risk bot mutations even under full_auto', async () => {
    // 1. Changing own autonomyPolicy -> forced approval (deny test)
    const denyPromise = ctx.harnessMcp.callTool(autoToken, 'update_bot', {
      autonomyPolicy: { mode: 'ask', rules: [] },
    });
    const appr1 = await waitForPendingApproval(storage, workspaceId);
    await ctx.approvalGate.resolveApproval(appr1.id, 'deny', 'human');
    const denyRes = await denyPromise;
    expect((denyRes.structured as { status: string }).status).toBe('denied');
    expect((await storage.repos.bots.getById(autoBot.id))!.autonomyPolicy.mode).toBe('full_auto');

    // 2. Editing a peer Bot's instructions -> forced approval (approve test)
    const peerPromise = ctx.harnessMcp.callTool(autoToken, 'update_bot', {
      botSlug: 'researcher',
      instructions: 'New peer instructions.',
    });
    const appr2 = await waitForPendingApproval(storage, workspaceId);
    expect(appr2.title).toContain('peer Bot @researcher');
    await ctx.approvalGate.resolveApproval(appr2.id, 'approve_once', 'human');
    const peerRes = await peerPromise;
    expect((peerRes.structured as { status: string; bot: Bot }).status).toBe('ok');
    expect((await storage.repos.bots.getById(peerBot.id))!.instructions).toBe(
      'New peer instructions.',
    );

    // 3. Creating a Bot within the caller's privileges does not ask.
    const approvalsBeforeCreate = await storage.repos.approvals.list(workspaceId);
    const createRes = await ctx.harnessMcp.callTool(autoToken, 'create_bot', {
      slug: 'ops',
      name: 'Ops Bot',
      instructions: 'Monitor deployments.',
      avatar: { kind: 'horizon', value: 'classic' },
    });
    const createdBot = (createRes.structured as { status: string; bot: Bot }).bot;
    expect(createdBot.slug).toBe('ops');
    expect(createdBot.avatar.kind).toBe('horizon');
    expect(createdBot.avatar.value).not.toBe('classic');
    expect(createdBot.avatar.value).toMatch(
      /^(classic|cube|antenna|catear|headphones|pill|hex|halo):(happy|focused|upbeat|curious|wink|chill|starry|thinking):(pearl|cobalt|mint|coral|violet|emerald|amber|rose)$/,
    );
    expect(await storage.repos.approvals.list(workspaceId)).toHaveLength(
      approvalsBeforeCreate.length,
    );

    // 3b. A more privileged Bot (isolation off) still requires approval.
    const escalatePromise = ctx.harnessMcp.callTool(autoToken, 'create_bot', {
      slug: 'root',
      name: 'Root Bot',
      isolationEnabled: false,
    });
    const apprEscalate = await waitForPendingApproval(storage, workspaceId);
    expect(apprEscalate.title).toContain('Create Bot @root');
    await ctx.approvalGate.resolveApproval(apprEscalate.id, 'approve_once', 'human');
    const escalateRes = await escalatePromise;
    expect((escalateRes.structured as { status: string; bot: Bot }).bot.isolationEnabled).toBe(
      false,
    );

    // 4. Deleting a Bot -> forced approval. Approve Always must cover the next delete.
    const deletePromise = ctx.harnessMcp.callTool(autoToken, 'delete_bot', {
      botId: createdBot.id,
    });
    const appr4 = await waitForPendingApproval(storage, workspaceId);
    expect(appr4.title).toContain('Delete Bot @ops');
    await ctx.approvalGate.resolveApproval(appr4.id, 'approve_always', 'human');
    const deleteRes = await deletePromise;
    expect((deleteRes.structured as { status: string; deleted: boolean }).deleted).toBe(true);
    expect(await storage.repos.bots.getById(createdBot.id)).toBeNull();

    const secondCreate = await ctx.harnessMcp.callTool(autoToken, 'create_bot', {
      slug: 'ops2',
      name: 'Ops Two',
    });
    const secondBot = (secondCreate.structured as { status: string; bot: Bot }).bot;
    const pendingBeforeSecondDelete = (
      await storage.repos.approvals.list(workspaceId, { status: 'pending' })
    ).length;
    const secondDelete = await ctx.harnessMcp.callTool(autoToken, 'delete_bot', {
      botId: secondBot.id,
    });
    expect((secondDelete.structured as { status: string; deleted: boolean }).deleted).toBe(true);
    expect((await storage.repos.approvals.list(workspaceId, { status: 'pending' })).length).toBe(
      pendingBeforeSecondDelete,
    );

    const sock = new CapturingSocket();
    ctx.wsHub.handleConnection(sock as unknown as WebSocket, workspaceId, 0);
    const events = sock.sent.map(
      (raw) => JSON.parse(raw) as { type: string; payload?: { bot?: Bot; botId?: string } },
    );
    expect(
      events.some((event) => event.type === 'bot.upserted' && event.payload?.bot?.slug === 'ops'),
    ).toBe(true);
    expect(
      events.some(
        (event) => event.type === 'bot.deleted' && event.payload?.botId === createdBot.id,
      ),
    ).toBe(true);
  });

  it('supports conversation management and enforces peer Direct Chat & private/ isolation', async () => {
    // Seed a secret message in peerBot's Direct Chat and a peer private file
    const now = new Date().toISOString();
    await storage.repos.messages.upsert({
      id: 'msg_peer_secret',
      workspaceId,
      conversationId: peerDirect.id,
      actor: { kind: 'human', id: 'human', displayName: 'Human' },
      turnId: null,
      providerProfileId: null,
      status: 'completed',
      contentMd: 'topsecretphrase in peer direct chat',
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });
    await fs.mkdir(path.join(workspaceRoot, 'bots', 'researcher', 'private'), { recursive: true });
    await fs.writeFile(
      path.join(workspaceRoot, 'bots', 'researcher', 'private', 'topsecretphrase.md'),
      'peer secret',
      'utf8',
    );
    await fs.writeFile(
      path.join(workspaceRoot, 'shared', 'topsecretphrase-public.md'),
      'shared note',
      'utf8',
    );

    // Create channel & post message (low-risk, auto-allowed under full_auto)
    const createCh = await ctx.harnessMcp.callTool(autoToken, 'create_conversation', {
      kind: 'channel',
      title: 'engineering',
      topic: 'Eng discussions',
      memberBotSlugs: ['researcher'],
    });
    const channel = (createCh.structured as { conversation: Conversation }).conversation;
    expect(channel.kind).toBe('channel');

    const postRes = await ctx.harnessMcp.callTool(autoToken, 'post_message', {
      conversationId: channel.id,
      contentMd: 'Hello engineering! topsecretphrase',
    });
    expect(postRes.isError).toBeUndefined();

    // list_conversations omits peer Direct Chat
    const listRes = await ctx.harnessMcp.callTool(autoToken, 'list_conversations', {});
    const convIds = (listRes.structured as { conversations: Conversation[] }).conversations.map(
      (c) => c.id,
    );
    expect(convIds).toContain(autoDirect.id);
    expect(convIds).toContain(channel.id);
    expect(convIds).not.toContain(peerDirect.id);

    // get_messages rejects peer Direct Chat
    const peerMsgs = await ctx.harnessMcp.callTool(autoToken, 'get_messages', {
      conversationId: peerDirect.id,
    });
    expect(peerMsgs.isError).toBe(true);

    // search_workspace excludes peer Direct Chat messages & peer private/ files
    const searchRes = await ctx.harnessMcp.callTool(autoToken, 'search_workspace', {
      query: 'topsecretphrase',
    });
    const searchData = searchRes.structured as {
      messages: Array<{ conversationId: string }>;
      files: Array<{ path: string }>;
    };
    expect(searchData.messages.some((m) => m.conversationId === peerDirect.id)).toBe(false);
    expect(searchData.messages.some((m) => m.conversationId === channel.id)).toBe(true);
    expect(searchData.files.some((f) => f.path.includes('bots/researcher/private'))).toBe(false);
    expect(searchData.files.some((f) => f.path.includes('topsecretphrase-public.md'))).toBe(true);

    // delete_conversation is high-risk -> forced approval
    const delPromise = ctx.harnessMcp.callTool(autoToken, 'delete_conversation', {
      conversationId: channel.id,
    });
    const appr = await waitForPendingApproval(storage, workspaceId);
    await ctx.approvalGate.resolveApproval(appr.id, 'approve_once', 'human');
    const delRes = await delPromise;
    expect((delRes.structured as { deleted: boolean }).deleted).toBe(true);
  });

  it('supports rules, workspace settings, routines, and MCP servers with tiered approvals', async () => {
    // Own Bot AGENTS.md update -> low-risk (auto-allowed in full_auto)
    const ownRules = await ctx.harnessMcp.callTool(autoToken, 'update_rules', {
      scope: 'bot',
      content: '# Builder Rules\nAlways write tests.',
    });
    expect(ownRules.isError).toBeUndefined();
    expect((ownRules.structured as { status: string }).status).toBe('ok');

    // Workspace AGENTS.md update -> high-risk (forced approval)
    const wsRulesPromise = ctx.harnessMcp.callTool(autoToken, 'update_rules', {
      scope: 'workspace',
      content: '# Workspace Rules\nBe concise.',
    });
    const apprWsRules = await waitForPendingApproval(storage, workspaceId);
    await ctx.approvalGate.resolveApproval(apprWsRules.id, 'approve_once', 'human');
    const wsRulesRes = await wsRulesPromise;
    expect((wsRulesRes.structured as { status: string }).status).toBe('ok');

    // Workspace settings read (read-only) & update (high-risk)
    const wsGet = await ctx.harnessMcp.callTool(autoToken, 'get_workspace_settings', {});
    expect((wsGet.structured as { workspace: { name: string } }).workspace.name).toBe(
      'Test Workspace',
    );

    const wsUpdatePromise = ctx.harnessMcp.callTool(autoToken, 'update_workspace_settings', {
      baseSystemPrompt: 'Updated workspace base prompt.',
    });
    const apprWsSettings = await waitForPendingApproval(storage, workspaceId);
    await ctx.approvalGate.resolveApproval(apprWsSettings.id, 'approve_once', 'human');
    const wsUpdateRes = await wsUpdatePromise;
    expect(
      (wsUpdateRes.structured as { workspace: { baseSystemPrompt: string } }).workspace
        .baseSystemPrompt,
    ).toBe('Updated workspace base prompt.');

    // Create Routine is an app record and does not require approval.
    const pendingBeforeRoutine = (
      await storage.repos.approvals.list(workspaceId, { status: 'pending' })
    ).length;
    const routineRes = await ctx.harnessMcp.callTool(autoToken, 'manage_routine', {
      action: 'create',
      name: 'Nightly Check',
      enabled: true,
      trigger: { kind: 'cron', expression: '0 2 * * *', timezone: 'UTC' },
      target: {
        kind: 'bot',
        botId: autoBot.id,
        promptTemplate: 'Run nightly check.',
        destination: { kind: 'direct_chat' },
      },
      unattendedApprovalMode: 'deny_on_timeout',
    });
    expect((await storage.repos.approvals.list(workspaceId, { status: 'pending' })).length).toBe(
      pendingBeforeRoutine,
    );
    const routineId = (routineRes.structured as { routine: { id: string } }).routine.id;
    expect(routineId).toMatch(/^rtn_/);
    const sock = new CapturingSocket();
    ctx.wsHub.handleConnection(sock as unknown as WebSocket, workspaceId, 0);
    const routineEvents = sock.sent.map(
      (raw) => JSON.parse(raw) as { type: string; payload?: { routine?: { name: string } } },
    );
    expect(
      routineEvents.some(
        (event) =>
          event.type === 'routine.upserted' && event.payload?.routine?.name === 'Nightly Check',
      ),
    ).toBe(true);

    const listRoutines = await ctx.harnessMcp.callTool(autoToken, 'list_routines', {
      routineId,
      includeRuns: true,
    });
    expect((listRoutines.structured as { routine: { name: string } }).routine.name).toBe(
      'Nightly Check',
    );
  });

  it('routes read_text_file / write_text_file through IsolationPolicy and blocks outside-workspace paths', async () => {
    const botHome = path.join(workspaceRoot, 'bots', autoBot.slug);
    await fs.mkdir(path.join(botHome, 'memory'), { recursive: true });
    await fs.writeFile(path.join(botHome, 'memory', 'notes.md'), 'line1\nline2\nline3\n', 'utf8');

    const readRes = await ctx.harnessMcp.callTool(autoToken, 'read_text_file', {
      path: 'memory/notes.md',
      line: 2,
      limit: 1,
    });
    expect(readRes.isError).toBeUndefined();
    expect((readRes.structured as { content: string }).content).toBe('line2');

    const writeRes = await ctx.harnessMcp.callTool(autoToken, 'write_text_file', {
      path: path.join(workspaceRoot, 'shared', 'handoff.md'),
      content: 'from builder',
    });
    expect(writeRes.isError).toBeUndefined();
    expect(await fs.readFile(path.join(workspaceRoot, 'shared', 'handoff.md'), 'utf8')).toBe(
      'from builder',
    );

    const outside = await ctx.harnessMcp.callTool(autoToken, 'read_text_file', {
      path: '/etc/passwd',
    });
    expect(outside.isError).toBe(true);
    expect(outside.content[0]?.text).toMatch(/Read access denied outside Workspace/i);

    const peerPrivateDir = path.join(workspaceRoot, 'bots', peerBot.slug, 'private');
    await fs.mkdir(peerPrivateDir, { recursive: true });
    await fs.writeFile(path.join(peerPrivateDir, 'secret.md'), 'peer-secret', 'utf8');
    const peerPriv = await ctx.harnessMcp.callTool(autoToken, 'read_text_file', {
      path: path.join(peerPrivateDir, 'secret.md'),
    });
    expect(peerPriv.isError).toBe(true);
    expect(peerPriv.content[0]?.text).toMatch(/private directory/i);

    const peerWrite = await ctx.harnessMcp.callTool(autoToken, 'write_text_file', {
      path: path.join(workspaceRoot, 'bots', peerBot.slug, 'stolen.md'),
      content: 'nope',
    });
    expect(peerWrite.isError).toBe(true);
    expect(peerWrite.content[0]?.text).toMatch(/Write access denied/i);
  });

  it('search_memory searches bot memory/ and shared/ with archive toggle, size/binary caps, and strict symlink/private isolation', async () => {
    const botMemDir = path.join(workspaceRoot, 'bots', autoBot.slug, 'memory');
    const botArchiveDir = path.join(botMemDir, 'archive');
    const botPrivateDir = path.join(workspaceRoot, 'bots', autoBot.slug, 'private');
    const peerMemDir = path.join(workspaceRoot, 'bots', peerBot.slug, 'memory');
    const peerPrivateDir = path.join(workspaceRoot, 'bots', peerBot.slug, 'private');
    const sharedDir = path.join(workspaceRoot, 'shared');

    await Promise.all([
      fs.mkdir(botArchiveDir, { recursive: true }),
      fs.mkdir(botPrivateDir, { recursive: true }),
      fs.mkdir(peerMemDir, { recursive: true }),
      fs.mkdir(peerPrivateDir, { recursive: true }),
      fs.mkdir(sharedDir, { recursive: true }),
    ]);

    const token = 'zephyrneedle';
    await fs.writeFile(
      path.join(botMemDir, 'decisions.md'),
      `# Decisions\nWe chose ${token} for warm search.\n`,
      'utf8',
    );
    await fs.mkdir(path.join(botMemDir, 'semantic'), { recursive: true });
    await fs.writeFile(
      path.join(botMemDir, 'semantic', 'preferences.md'),
      `# Preferences\nTyped semantic note ${token}.\n`,
      'utf8',
    );
    await fs.writeFile(
      path.join(botArchiveDir, 'old-plan.md'),
      `Archived note mentioning ${token} from Q1.\n`,
      'utf8',
    );
    await fs.writeFile(
      path.join(sharedDir, 'playbook.md'),
      `Team playbook references ${token} across bots.\n`,
      'utf8',
    );
    await fs.writeFile(
      path.join(botPrivateDir, 'diary.md'),
      `Private diary with ${token} must never be returned.\n`,
      'utf8',
    );
    await fs.writeFile(
      path.join(peerMemDir, 'peer-notes.md'),
      `Peer memory with ${token} must never be returned.\n`,
      'utf8',
    );
    await fs.writeFile(
      path.join(peerPrivateDir, 'peer-secret.md'),
      `Peer private with ${token} must never be returned.\n`,
      'utf8',
    );
    // Oversized file (> 512 KB) and binary file with NUL bytes
    await fs.writeFile(
      path.join(botMemDir, 'oversized.md'),
      `${token}\n${'x'.repeat(520 * 1024)}`,
      'utf8',
    );
    await fs.writeFile(
      path.join(botMemDir, 'binary.dat'),
      Buffer.from(`${token}\0binarydata`, 'utf8'),
    );
    // Symlink inside memory/ escaping to bot private/ and outside workspace
    await fs.symlink(
      path.join(botPrivateDir, 'diary.md'),
      path.join(botMemDir, 'escape-private.md'),
    );
    const outsideFile = path.join(tmpDir, 'outside-secret.md');
    await fs.writeFile(outsideFile, `Outside workspace ${token}\n`, 'utf8');
    await fs.symlink(outsideFile, path.join(botMemDir, 'escape-outside.md'));

    // Default scope ('all'), includeArchive: false
    const defaultRes = await ctx.harnessMcp.callTool(autoToken, 'search_memory', {
      query: 'ZEPHYRNEEDLE',
    });
    expect(defaultRes.isError).toBeUndefined();
    const defaultHits = (
      defaultRes.structured as {
        hits: Array<{ path: string; scope: string; lineNumber: number; snippet: string }>;
      }
    ).hits;
    expect(defaultHits.map((h) => ({ path: h.path, scope: h.scope }))).toEqual([
      { path: 'bots/builder/memory/decisions.md', scope: 'bot' },
      { path: 'bots/builder/memory/semantic/preferences.md', scope: 'bot' },
      { path: 'shared/playbook.md', scope: 'shared' },
    ]);
    expect(defaultHits[0]?.lineNumber).toBe(2);

    // includeArchive: true adds archive/ hit with scope: 'archive'
    const archiveRes = await ctx.harnessMcp.callTool(autoToken, 'search_memory', {
      query: token,
      scope: 'bot',
      includeArchive: true,
    });
    expect(archiveRes.isError).toBeUndefined();
    const archiveHits = (
      archiveRes.structured as {
        hits: Array<{ path: string; scope: string; lineNumber: number; snippet: string }>;
      }
    ).hits;
    expect(archiveHits.map((h) => ({ path: h.path, scope: h.scope }))).toEqual([
      { path: 'bots/builder/memory/archive/old-plan.md', scope: 'archive' },
      { path: 'bots/builder/memory/decisions.md', scope: 'bot' },
      { path: 'bots/builder/memory/semantic/preferences.md', scope: 'bot' },
    ]);

    // scope: 'shared' searches only shared/
    const sharedRes = await ctx.harnessMcp.callTool(autoToken, 'search_memory', {
      query: token,
      scope: 'shared',
    });
    expect(sharedRes.isError).toBeUndefined();
    const sharedHits = (sharedRes.structured as { hits: Array<{ path: string; scope: string }> })
      .hits;
    expect(sharedHits.map((h) => ({ path: h.path, scope: h.scope }))).toEqual([
      { path: 'shared/playbook.md', scope: 'shared' },
    ]);

    // Symlinked bots/<slug>/memory -> bots/<slug>/private must be rejected (zero hits from private/)
    await fs.rm(botMemDir, { recursive: true, force: true });
    await fs.symlink(botPrivateDir, botMemDir);
    const symlinkRootRes = await ctx.harnessMcp.callTool(autoToken, 'search_memory', {
      query: token,
      scope: 'bot',
      includeArchive: true,
    });
    expect(symlinkRootRes.isError).toBeUndefined();
    const symlinkRootHits = (
      symlinkRootRes.structured as { hits: Array<{ path: string; scope: string }> }
    ).hits;
    expect(symlinkRootHits).toEqual([]);
  });

  it('search_conversations enforces strict Bot membership ACLs across Direct Chats and Channels', async () => {
    const now = new Date().toISOString();

    // Joined channel (autoBot is a member)
    const joinedChannel = await storage.repos.conversations.upsert({
      id: 'conv_joined',
      workspaceId,
      kind: 'channel',
      title: 'platform',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.conversations.addMember({
      conversationId: joinedChannel.id,
      actorKind: 'bot',
      actorId: autoBot.id,
      role: 'member',
      joinedAt: now,
    });

    // Unjoined channel (only peerBot is a member)
    const unjoinedChannel = await storage.repos.conversations.upsert({
      id: 'conv_unjoined',
      workspaceId,
      kind: 'channel',
      title: 'secret-ops',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.conversations.addMember({
      conversationId: unjoinedChannel.id,
      actorKind: 'bot',
      actorId: peerBot.id,
      role: 'member',
      joinedAt: now,
    });

    const keyword = 'quartzbeacon';
    const seedMsg = async (id: string, conversationId: string, contentMd: string) => {
      await storage.repos.messages.upsert({
        id,
        workspaceId,
        conversationId,
        actor: { kind: 'human', id: 'human', displayName: 'Ryan' },
        turnId: null,
        providerProfileId: null,
        status: 'completed',
        contentMd,
        blocks: [],
        traceId: null,
        hopCount: 0,
        parentDelegationId: null,
        createdAt: now,
        updatedAt: now,
      });
    };

    await seedMsg('msg_own_dm', autoDirect.id, `Own direct chat ${keyword} note`);
    await seedMsg('msg_joined_ch', joinedChannel.id, `Joined channel ${keyword} discussion`);
    await seedMsg('msg_peer_dm', peerDirect.id, `Peer direct chat ${keyword} secret`);
    await seedMsg('msg_unjoined_ch', unjoinedChannel.id, `Unjoined channel ${keyword} secret`);

    // Broad search without conversationId returns only own Direct Chat + joined Channel
    const broadRes = await ctx.harnessMcp.callTool(autoToken, 'search_conversations', {
      query: keyword,
    });
    expect(broadRes.isError).toBeUndefined();
    const broadHits = (
      broadRes.structured as {
        hits: Array<{
          messageId: string;
          conversationId: string;
          conversationTitle: string;
          conversationKind: string;
          actorLabel: string;
          createdAt: string;
          snippet: string;
        }>;
      }
    ).hits;
    const hitConvIds = broadHits.map((h) => h.conversationId).sort();
    expect(hitConvIds).toEqual([autoDirect.id, joinedChannel.id].sort());
    expect(broadHits[0]?.actorLabel).toBe('Ryan');

    // Explicit conversationId on peer Direct Chat -> empty hits (no leak)
    const peerDmRes = await ctx.harnessMcp.callTool(autoToken, 'search_conversations', {
      query: keyword,
      conversationId: peerDirect.id,
    });
    expect(peerDmRes.isError).toBeUndefined();
    expect((peerDmRes.structured as { hits: unknown[] }).hits).toEqual([]);

    // Explicit conversationId on unjoined Channel -> empty hits (no leak)
    const unjoinedRes = await ctx.harnessMcp.callTool(autoToken, 'search_conversations', {
      query: keyword,
      conversationId: unjoinedChannel.id,
    });
    expect(unjoinedRes.isError).toBeUndefined();
    expect((unjoinedRes.structured as { hits: unknown[] }).hits).toEqual([]);

    // Explicit conversationId on joined Channel -> returns only that channel's hit
    const joinedOnlyRes = await ctx.harnessMcp.callTool(autoToken, 'search_conversations', {
      query: keyword,
      conversationId: joinedChannel.id,
    });
    expect(joinedOnlyRes.isError).toBeUndefined();
    const joinedOnlyHits = (
      joinedOnlyRes.structured as { hits: Array<{ messageId: string; conversationId: string }> }
    ).hits;
    expect(joinedOnlyHits).toHaveLength(1);
    expect(joinedOnlyHits[0]?.messageId).toBe('msg_joined_ch');

    // Bot belonging to zero conversations (askBot has no direct_chat or channel membership) -> empty hits
    const zeroConvRes = await ctx.harnessMcp.callTool(askToken, 'search_conversations', {
      query: keyword,
    });
    expect(zeroConvRes.isError).toBeUndefined();
    expect((zeroConvRes.structured as { hits: unknown[] }).hits).toEqual([]);
  });
});
