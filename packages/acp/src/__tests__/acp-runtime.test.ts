import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { ProviderProfile } from '@singularity/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { extractModelCatalog } from '../config-options.js';
import {
  AgyDriver,
  AuthRequiredError,
  ClaudeAcpDriver,
  CodexAcpDriver,
  CustomAcpDriver,
  GrokDriver,
  OpencodeDriver,
  resolveEffectiveProviderDirs,
  SessionLoadUnsupportedError,
} from '../driver.js';
import type { AcpTurnEvent } from '../events.js';
import { NoopIsolator, type IsolationPolicy } from '../isolator.js';
import { JsonRpcStdioTransport } from '../jsonrpc.js';
import {
  AcpSessionRuntime,
  inferApprovalCategory,
  normalizePermissionPayload,
  shouldHardDenyIsolatedFilesystemAccess,
} from '../session.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT_PATH = path.join(__dirname, 'mock-acp-agent.mjs');

function makeMockProfile(overrides?: Partial<ProviderProfile>): ProviderProfile {
  const now = new Date().toISOString();
  return {
    id: 'prof-mock',
    workspaceId: 'ws-1',
    driverId: 'custom-acp',
    name: 'Mock ACP',
    commandOverride: process.execPath,
    args: [MOCK_AGENT_PATH],
    defaultModel: null,
    childDefaultModel: null,
    envSecretRefs: {},
    capabilities: {
      supportsLoadSession: true,
      supportsSystemPrompt: 'append',
      supportsMcpStdio: true,
      supportsMcpHttp: true,
      supportsMultimodal: false,
      supportsModelSelection: false,
      supportsPermissionRequests: true,
    },
    authStatus: 'authenticated',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('ACP Session Runtime & Driver Integration', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-acp-rt-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('testConnection performs initialize + dry session/new probe and returns models & latency', async () => {
    const driver = new CustomAcpDriver();
    const res = await driver.testConnection(makeMockProfile(), { cwd: makeTempDir() });
    expect(res.ok).toBe(true);
    expect(res.authStatus).toBe('authenticated');
    expect(res.agentInfo?.name).toBe('mock-acp-agent');
    expect(res.capabilities.supportsLoadSession).toBe(true);
    expect(res.capabilities.supportsSystemPrompt).toBe('append');
    expect(res.capabilities.supportsMcpHttp).toBe(true);
    expect(res.capabilities.supportsModelSelection).toBe(true);
    expect(res.capabilities.supportsReasoningSelection).toBe(true);
    expect(res.models).toEqual(['mock-pro', 'mock-flash']);
    expect(res.modelCatalog?.modelConfigId).toBe('model');
    expect(res.modelCatalog?.reasoningConfigId).toBe('thought_level');
    expect(res.modelCatalog?.reasoningLevels.map((r) => r.id)).toEqual(['low', 'medium', 'high']);
    expect(typeof res.latencyMs).toBe('number');
  });

  it('applies initial and live model + reasoning configOptions and override systemPrompt mode', async () => {
    const driver = new CustomAcpDriver();
    const cwd = makeTempDir();
    const deltas: string[] = [];

    const handle = await driver.spawnSession({
      profile: makeMockProfile(),
      botId: 'bot-1',
      cwd,
      mcpServers: [],
      model: 'mock-flash',
      reasoningLevel: 'high',
      systemPrompt: { mode: 'override', text: 'Custom override prompt' },
      isolator: new NoopIsolator(),
      env: { MOCK_SUPPORTS_SYSTEM_PROMPT: 'override' },
      onEvent: (ev) => {
        if (ev.type === 'message.delta') deltas.push(ev.delta);
      },
    });

    try {
      expect(handle.activeModel).toBe('mock-flash');
      expect(handle.activeReasoningLevel).toBe('high');

      await handle.prompt('echo-config', 't-cfg-1');
      await handle.prompt('echo-system-prompt', 't-sp-1');

      expect(await handle.setModel?.('mock-pro')).toBe(true);
      expect(await handle.setReasoningLevel?.('low')).toBe(true);
      expect(handle.activeModel).toBe('mock-pro');
      expect(handle.activeReasoningLevel).toBe('low');

      await handle.prompt('echo-config', 't-cfg-2');
    } finally {
      await handle.close();
    }

    expect(deltas[0]).toBe('model=mock-flash;thought_level=high');
    expect(deltas[1]).toBe('sp_mode=override;sp_text=Custom override prompt');
    expect(deltas[2]).toBe('model=mock-pro;thought_level=low');
  });

  it('isolated Agent spawns do not inherit host credentials or SINGULARITY_* overrides', async () => {
    const driver = new CustomAcpDriver();
    const root = makeTempDir();
    const appInternalRoot = path.join(root, '.singularity');
    const botHomeDir = path.join(root, 'workspace', 'bots', 'alpha');
    const botPrivateDir = path.join(botHomeDir, 'private');
    fs.mkdirSync(appInternalRoot, { recursive: true });
    fs.mkdirSync(botPrivateDir, { recursive: true });

    const previous = {
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
      SINGULARITY_HOME: process.env.SINGULARITY_HOME,
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    };
    process.env.SSH_AUTH_SOCK = '/tmp/host-ssh-agent.sock';
    process.env.SINGULARITY_HOME = '/tmp/daemon-home';
    process.env.AWS_SECRET_ACCESS_KEY = 'aws-host-secret';
    process.env.GITHUB_TOKEN = 'ghp_host_token';
    process.env.ANTHROPIC_API_KEY = 'provider-key';

    const deltas: string[] = [];
    const policy: IsolationPolicy = {
      workspaceRoot: path.join(root, 'workspace'),
      appInternalRoot,
      botHomeDir,
      botPrivateDir,
      otherBotHomes: [],
      otherBotPrivateDirs: [],
      sharedDir: path.join(root, 'workspace', 'shared'),
      extraReadWritePaths: [],
    };

    const handle = await driver.spawnSession({
      profile: makeMockProfile(),
      botId: 'bot-1',
      cwd: botHomeDir,
      mcpServers: [],
      isolator: new NoopIsolator(),
      isolationPolicy: policy,
      env: {
        SINGULARITY_HOME: '/tmp/override-home',
        SSH_AUTH_SOCK: '/tmp/override.sock',
      },
      onEvent: (ev) => {
        if (ev.type === 'message.delta') deltas.push(ev.delta);
      },
    });

    try {
      await handle.prompt('echo-env', 't-env-1');
    } finally {
      await handle.close();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    expect(deltas[0]).toContain('SSH_AUTH_SOCK=;');
    expect(deltas[0]).toContain('SINGULARITY_HOME=;');
    expect(deltas[0]).toContain('AWS_SECRET_ACCESS_KEY=;');
    expect(deltas[0]).toContain('GITHUB_TOKEN=;');
    expect(deltas[0]).toContain('ANTHROPIC_API_KEY=provider-key');
    expect(deltas[0]).toMatch(/PATH=.+/);
    expect(deltas[0]).toMatch(/HOME=.+/);
  });

  it('classifies read-only ACP tool calls separately from file_write and verifies read paths cleanly', () => {
    const root = makeTempDir();
    const appInternalRoot = path.join(root, '.singularity');
    const botHomeDir = path.join(root, 'workspace', 'bots', 'alpha');
    const botPrivateDir = path.join(botHomeDir, 'private');
    const betaHome = path.join(root, 'workspace', 'bots', 'beta');
    const betaPrivate = path.join(betaHome, 'private');
    const sharedDir = path.join(root, 'workspace', 'shared');
    fs.mkdirSync(appInternalRoot, { recursive: true });
    fs.mkdirSync(botPrivateDir, { recursive: true });
    fs.mkdirSync(betaPrivate, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });

    const policy: IsolationPolicy = {
      workspaceRoot: path.join(root, 'workspace'),
      appInternalRoot,
      botHomeDir,
      botPrivateDir,
      otherBotHomes: [betaHome],
      otherBotPrivateDirs: [betaPrivate],
      sharedDir,
      extraReadWritePaths: [],
    };

    // Reading workspace AGENTS.md or peer bot non-private file must NOT be classified as file_write
    const readTool = {
      toolCallId: 't-read-ws',
      title: 'Read file AGENTS.md',
      kind: 'read',
      rawInput: { file_path: path.join(policy.workspaceRoot, 'AGENTS.md') },
    };
    const readCategory = inferApprovalCategory(readTool.kind, readTool.title, readTool);
    expect(readCategory).toBe('mcp_tool');
    const readPayload = normalizePermissionPayload({
      category: readCategory,
      toolCall: readTool,
      cwd: botHomeDir,
      isolationPolicy: policy,
    });
    expect(readPayload.readOnly).toBe(true);
    expect(readPayload.outsideWorkspace).toBe(false);

    // Reading peer bot's public artifacts is read-only allowed
    const peerReadPayload = normalizePermissionPayload({
      category: 'mcp_tool',
      toolCall: {
        toolCallId: 't-read-peer',
        title: 'Read peer notes',
        kind: 'read',
        rawInput: { path: path.join(betaHome, 'notes.md') },
      },
      cwd: botHomeDir,
      isolationPolicy: policy,
    });
    expect(peerReadPayload.readOnly).toBe(true);
    expect(peerReadPayload.outsideWorkspace).toBe(false);

    // Reading peer bot's private/ dir fails closed -> outsideWorkspace: true
    const privateReadPayload = normalizePermissionPayload({
      category: 'mcp_tool',
      toolCall: {
        toolCallId: 't-read-priv',
        title: 'Read private file',
        kind: 'read',
        rawInput: { path: path.join(betaPrivate, 'secret.md') },
      },
      cwd: botHomeDir,
      isolationPolicy: policy,
    });
    expect(privateReadPayload.readOnly).toBe(true);
    expect(privateReadPayload.outsideWorkspace).toBe(true);

    // Reading without kind="read" (title-based heuristic "Read file ...")
    expect(inferApprovalCategory(undefined, 'Read file README.md')).toBe('mcp_tool');

    expect(
      shouldHardDenyIsolatedFilesystemAccess(
        { readOnly: true, outsideWorkspace: true, path: '/etc/passwd' },
        'mcp_tool',
      ),
    ).toBe(true);
    expect(
      shouldHardDenyIsolatedFilesystemAccess(
        {
          readOnly: true,
          outsideWorkspace: false,
          path: path.join(policy.workspaceRoot, 'AGENTS.md'),
        },
        'mcp_tool',
      ),
    ).toBe(false);
    expect(shouldHardDenyIsolatedFilesystemAccess({ command: 'echo hi' }, 'shell')).toBe(false);
    expect(
      shouldHardDenyIsolatedFilesystemAccess(
        { outsideWorkspace: true, path: '/tmp/out.md' },
        'file_write',
      ),
    ).toBe(true);
    expect(
      shouldHardDenyIsolatedFilesystemAccess(
        {
          outsideWorkspace: true,
          path: '/tmp/out.md',
          toolName: 'singularity-harness__write_text_file',
        },
        'mcp_tool',
      ),
    ).toBe(true);
    expect(
      shouldHardDenyIsolatedFilesystemAccess(
        {
          outsideWorkspace: false,
          path: path.join(botHomeDir, 'notes.md'),
          toolName: 'singularity-harness__write_text_file',
        },
        'mcp_tool',
      ),
    ).toBe(false);
    expect(
      shouldHardDenyIsolatedFilesystemAccess({ toolName: 'github.create_issue' }, 'mcp_tool'),
    ).toBe(false);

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
    const compactionPayload = normalizePermissionPayload({
      category: 'file_write',
      toolCall: {
        toolCallId: 't-compact-write',
        title: 'Write compaction segment',
        kind: 'edit',
        rawInput: { path: compactionPath },
      },
      cwd: botHomeDir,
      isolationPolicy: policy,
    });
    expect(compactionPayload.outsideWorkspace).toBe(false);
    expect(shouldHardDenyIsolatedFilesystemAccess(compactionPayload, 'file_write')).toBe(false);

    // Configured providerReadWritePaths allows both read and write without hard-denying
    const policyWithGemini: IsolationPolicy = {
      ...policy,
      providerReadWritePaths: [path.join(os.homedir(), '.gemini')],
    };
    const geminiPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', 'note.md');
    const geminiWritePayload = normalizePermissionPayload({
      category: 'file_write',
      toolCall: {
        toolCallId: 't-gemini-write',
        title: 'Write artifact',
        kind: 'edit',
        rawInput: { path: geminiPath },
      },
      cwd: botHomeDir,
      isolationPolicy: policyWithGemini,
    });
    expect(geminiWritePayload.outsideWorkspace).toBe(false);
    expect(shouldHardDenyIsolatedFilesystemAccess(geminiWritePayload, 'file_write')).toBe(false);

    const geminiReadPayload = normalizePermissionPayload({
      category: 'mcp_tool',
      toolCall: {
        toolCallId: 't-gemini-read',
        title: 'Read artifact',
        kind: 'read',
        rawInput: { path: '~/.gemini/antigravity-cli/brain/note.md' },
      },
      cwd: botHomeDir,
      isolationPolicy: policyWithGemini,
    });
    expect(geminiReadPayload.readOnly).toBe(true);
    expect(geminiReadPayload.outsideWorkspace).toBe(false);
    expect(shouldHardDenyIsolatedFilesystemAccess(geminiReadPayload, 'mcp_tool')).toBe(false);

    // Built-in drivers expose default provider directories and respect profile overrides
    expect(new AgyDriver().getDefaultProviderDirs()).toEqual(['~/.gemini']);
    expect(new ClaudeAcpDriver().getDefaultProviderDirs()).toEqual(['~/.claude']);
    expect(new CodexAcpDriver().getDefaultProviderDirs()).toEqual(['~/.codex']);
    expect(new GrokDriver().getDefaultProviderDirs()).toEqual(['~/.grok']);
    const savedXdg = {
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    };
    delete process.env.XDG_DATA_HOME;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CACHE_HOME;
    try {
      expect(new OpencodeDriver().getDefaultProviderDirs()).toEqual([
        '~/.local/share/opencode',
        '~/.config/opencode',
        '~/.cache/opencode',
      ]);
    } finally {
      for (const [key, value] of Object.entries(savedXdg)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
    expect(
      new OpencodeDriver().getDefaultProviderDirs({
        XDG_DATA_HOME: '/opt/xdg/data',
        XDG_CONFIG_HOME: '/opt/xdg/config',
        XDG_CACHE_HOME: '/opt/xdg/cache',
      }),
    ).toEqual(['/opt/xdg/data/opencode', '/opt/xdg/config/opencode', '/opt/xdg/cache/opencode']);
    expect(new CustomAcpDriver().getDefaultProviderDirs()).toEqual([]);

    expect(resolveEffectiveProviderDirs(new AgyDriver(), { providerDirs: null })).toEqual([
      path.join(os.homedir(), '.gemini'),
    ]);
    expect(
      resolveEffectiveProviderDirs(new AgyDriver(), {
        providerDirs: ['~/custom-gemini', '/opt/gemini'],
      }),
    ).toEqual([path.join(os.homedir(), 'custom-gemini'), '/opt/gemini']);
    expect(resolveEffectiveProviderDirs(new AgyDriver(), { providerDirs: [] })).toEqual([]);
    expect(
      resolveEffectiveProviderDirs(
        new GrokDriver(),
        { providerDirs: null },
        { GROK_HOME: '/opt/grok-home' },
      ),
    ).toEqual(['/opt/grok-home']);
  });

  it('testConnection detects auth_required and handles ENOENT/startup crashes safely', async () => {
    const driver = new CustomAcpDriver();
    const cwd = makeTempDir();

    // Auth required during dry probe
    const authRes = await driver.testConnection(makeMockProfile(), {
      cwd,
      env: { MOCK_REQUIRE_AUTH: 'true' },
    });
    expect(authRes.ok).toBe(false);
    expect(authRes.authStatus).toBe('needs_login');
    expect(authRes.authMethods).toEqual([{ id: 'oauth', name: 'OAuth' }]);

    // Non-existent command must not crash process with unhandled 'error' event
    const missingRes = await driver.testConnection(
      makeMockProfile({ commandOverride: '/nonexistent/singularity-missing-bin-xyz', args: [] }),
      { cwd, timeoutMs: 2000 },
    );
    expect(missingRes.ok).toBe(false);
    expect(missingRes.authStatus).toBe('error');
    expect(missingRes.error).toBeTruthy();

    // Immediate startup crash fails promptly with stderr diagnostic
    const crashRes = await driver.testConnection(makeMockProfile(), {
      cwd,
      env: { MOCK_CRASH_ON_STARTUP: 'true' },
      timeoutMs: 5000,
    });
    expect(crashRes.ok).toBe(false);
    expect(crashRes.error).toContain('42');
    expect(crashRes.error).toContain('mock startup crash');
  });

  it('authenticate performs ACP authenticate handshake and returns authUrl', async () => {
    const driver = new CustomAcpDriver();
    const res = await driver.authenticate(makeMockProfile(), 'oauth', {
      cwd: makeTempDir(),
    });
    expect(res.authenticated).toBe(false);
    expect(res.authUrl).toBe('https://auth.example.test/start?method=oauth');
  });

  it('spawnSession emits auth.required event and throws AuthRequiredError when unauthenticated', async () => {
    const driver = new CustomAcpDriver();
    const events: AcpTurnEvent[] = [];

    await expect(
      driver.spawnSession({
        profile: makeMockProfile(),
        botId: 'bot-1',
        cwd: makeTempDir(),
        mcpServers: [],
        isolator: new NoopIsolator(),
        env: { MOCK_REQUIRE_AUTH: 'true' },
        onEvent: (ev) => events.push(ev),
      }),
    ).rejects.toBeInstanceOf(AuthRequiredError);

    expect(events).toContainEqual({
      type: 'auth.required',
      methods: [{ id: 'oauth', name: 'OAuth' }],
    });
  });

  it('delivers fallback system prompt via file + <system_context> on first turn only', async () => {
    const driver = new CustomAcpDriver();
    const cwd = makeTempDir();
    const deltas: string[] = [];

    const handle = await driver.spawnSession({
      profile: makeMockProfile(),
      botId: 'bot-1',
      cwd,
      mcpServers: [],
      systemPrompt: { mode: 'append', text: 'You are a concise researcher.' },
      isolator: new NoopIsolator(),
      env: { MOCK_SUPPORTS_SYSTEM_PROMPT: 'none' },
      onEvent: (ev) => {
        if (ev.type === 'message.delta') deltas.push(ev.delta);
      },
    });

    const instructionsFile = path.join(cwd, '.singularity-instructions.md');
    expect(fs.readFileSync(instructionsFile, 'utf8')).toContain('concise researcher');

    await handle.prompt('echo-prompt turn 1', 't1');
    await handle.prompt('echo-prompt turn 2', 't2');
    await handle.close();

    expect(deltas[0]).toContain('<system_context>');
    expect(deltas[0]).toContain('You are a concise researcher.');
    expect(deltas[0]).toContain('echo-prompt turn 1');
    expect(deltas[1]).toBe('echo-prompt turn 2');
  });

  it('writes stableText (Layers 1–3) to .singularity-instructions.md while delivering full text via <system_context>', async () => {
    const driver = new CustomAcpDriver();
    const cwd = makeTempDir();
    const deltas: string[] = [];

    const handle = await driver.spawnSession({
      profile: makeMockProfile(),
      botId: 'bot-1',
      cwd,
      mcpServers: [],
      systemPrompt: {
        mode: 'append',
        stableText: '## Singularity Harness\nStable bot instructions only.',
        text: '## Singularity Harness\nStable bot instructions only.\n\n## Dynamic Context\nActive context: Channel #launch.',
      },
      isolator: new NoopIsolator(),
      env: { MOCK_SUPPORTS_SYSTEM_PROMPT: 'none' },
      onEvent: (ev) => {
        if (ev.type === 'message.delta') deltas.push(ev.delta);
      },
    });

    const instructionsFile = path.join(cwd, '.singularity-instructions.md');
    const diskText = fs.readFileSync(instructionsFile, 'utf8');
    expect(diskText).toContain('Stable bot instructions only.');
    expect(diskText).not.toContain('## Dynamic Context');
    expect(diskText).not.toContain('Channel #launch');

    await handle.prompt('echo-prompt hello', 't1');
    await handle.close();
  });

  it('keeps reported turn usage and usage_update context from the mock agent', async () => {
    const driver = new CustomAcpDriver();
    const events: AcpTurnEvent[] = [];
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-usage-'));
    const handle = await driver.spawnSession({
      profile: makeMockProfile(),
      botId: 'bot-usage',
      cwd,
      mcpServers: [],
      isolator: new NoopIsolator(),
      env: {},
      onEvent: (ev) => events.push(ev),
    });

    await handle.prompt('echo-usage', 't-usage');
    await handle.prompt('echo-grok-usage', 't-grok');
    await handle.prompt('echo-prompt missing-usage', 't-missing');
    await handle.close();
    fs.rmSync(cwd, { recursive: true, force: true });

    expect(events).toContainEqual({
      type: 'context.updated',
      turnId: 't-usage',
      context: { used: 1500, size: 8000 },
    });
    expect(events).toContainEqual({
      type: 'turn.completed',
      turnId: 't-usage',
      stopReason: 'end_turn',
      usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    });
    expect(events).toContainEqual({
      type: 'turn.completed',
      turnId: 't-grok',
      stopReason: 'end_turn',
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
    });
    const missing = events.find((ev) => ev.type === 'turn.completed' && ev.turnId === 't-missing');
    expect(missing).toEqual({
      type: 'turn.completed',
      turnId: 't-missing',
      stopReason: 'end_turn',
    });
  });

  it('streams chunks, tool calls, diffs, and pauses/resumes on inline permission requests', async () => {
    const driver = new CustomAcpDriver();
    const events: AcpTurnEvent[] = [];
    let resolveApproval:
      ((decision: 'approve_once' | 'approve_always' | 'deny') => void) | undefined;

    const handle = await driver.spawnSession({
      profile: makeMockProfile(),
      botId: 'bot-1',
      cwd: makeTempDir(),
      mcpServers: [],
      systemPrompt: { mode: 'append', text: 'Be helpful.' },
      isolator: new NoopIsolator(),
      env: {},
      onEvent: (ev) => events.push(ev),
      onPermissionRequest: () =>
        new Promise((resolve) => {
          resolveApproval = (decision) => resolve({ decision });
        }),
    });

    expect(handle.acpSessionId).toBe('mock-session-1');
    expect(handle.isAlive?.()).toBe(true);

    const promptPromise = handle.prompt('hello world', 'turn-1');

    // Concurrent prompt while turn-1 is active must be rejected
    await expect(handle.prompt('overlapping', 'turn-2')).rejects.toThrow(
      /already has an active turn/,
    );

    // Wait until approval.requested arrives
    await new Promise<void>((resolve) => {
      const check = () => {
        if (events.some((e) => e.type === 'approval.requested') && resolveApproval) {
          resolve();
        } else {
          setTimeout(check, 10);
        }
      };
      check();
    });

    const reqEvent = events.find((e) => e.type === 'approval.requested');
    expect(reqEvent).toMatchObject({
      type: 'approval.requested',
      turnId: 'turn-1',
      category: 'shell',
      title: 'Run echo',
      payload: {
        command: 'echo hi',
        toolCallId: 'tc-1',
      },
    });

    // Resolve with approve_always -> selects allow-all
    resolveApproval!('approve_always');
    await promptPromise;
    await handle.close();
    expect(handle.isAlive?.()).toBe(false);

    const types = events.map((e) => e.type);
    expect(types).toContain('turn.started');
    expect(types).toContain('thought.delta');
    expect(types).toContain('plan.updated');
    expect(types).toContain('tool.started');
    expect(types).toContain('approval.requested');
    expect(types).toContain('approval.resolved');
    expect(types).toContain('tool.output');
    expect(types).toContain('diff.proposed');
    expect(types).toContain('tool.completed');
    expect(types).toContain('message.delta');
    expect(types).toContain('turn.completed');

    const msgDelta = events.find((e) => e.type === 'message.delta');
    expect(msgDelta).toMatchObject({
      type: 'message.delta',
      delta: 'Done(allow-all): hello world',
    });
  });

  it('handles denied and rejected permission requests cleanly', async () => {
    const driver = new CustomAcpDriver();
    const events: AcpTurnEvent[] = [];

    const handle = await driver.spawnSession({
      profile: makeMockProfile(),
      botId: 'bot-1',
      cwd: makeTempDir(),
      mcpServers: [],
      isolator: new NoopIsolator(),
      env: {},
      onEvent: (ev) => events.push(ev),
      onPermissionRequest: async () => {
        throw new Error('approval cancelled by caller');
      },
    });

    await handle.prompt('try cancelled perm', 'turn-deny');
    await handle.close();

    expect(events).toContainEqual({
      type: 'approval.resolved',
      turnId: 'turn-deny',
      requestId: expect.any(String),
      decision: 'deny',
    });
    const toolCompleted = events.find((e) => e.type === 'tool.completed');
    expect(toolCompleted).toMatchObject({ type: 'tool.completed', status: 'denied' });
    const msgDelta = events.find((e) => e.type === 'message.delta');
    expect(msgDelta).toMatchObject({
      type: 'message.delta',
      delta: 'Action was denied (cancelled).',
    });
  });

  it('enforces IsolationPolicy, line/limit slicing, and JSON-RPC error codes on fs/* RPCs', async () => {
    const root = makeTempDir();
    const appInternalRoot = path.join(root, '.singularity');
    const botHomeDir = path.join(root, 'workspace', 'bots', 'alpha');
    const botPrivateDir = path.join(botHomeDir, 'private');
    const sharedDir = path.join(root, 'workspace', 'shared');
    fs.mkdirSync(appInternalRoot, { recursive: true });
    fs.mkdirSync(botPrivateDir, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });

    const forbiddenFile = path.join(appInternalRoot, 'secret.txt');
    fs.writeFileSync(forbiddenFile, 'top-secret', 'utf8');

    const policy: IsolationPolicy = {
      workspaceRoot: path.join(root, 'workspace'),
      appInternalRoot,
      botHomeDir,
      botPrivateDir,
      otherBotHomes: [],
      otherBotPrivateDirs: [],
      sharedDir,
      extraReadWritePaths: [],
    };

    const driver = new CustomAcpDriver();
    const events: AcpTurnEvent[] = [];

    const handle = await driver.spawnSession({
      profile: makeMockProfile(),
      botId: 'bot-1',
      cwd: botHomeDir,
      mcpServers: [],
      isolator: new NoopIsolator(),
      isolationPolicy: policy,
      env: { MOCK_FORBIDDEN_PATH: forbiddenFile },
      onEvent: (ev) => events.push(ev),
    });

    await handle.prompt('trigger-fs-acl', 'turn-fs');
    await handle.close();

    const msgDelta = events.find((e) => e.type === 'message.delta');
    expect(msgDelta?.type).toBe('message.delta');
    if (msgDelta?.type === 'message.delta') {
      expect(msgDelta.delta).toContain('read=line2\nline3');
      expect(msgDelta.delta).toContain('Access denied to app internal directory');
      expect(msgDelta.delta).toContain('invalid=-32602');
      expect(msgDelta.delta).toContain('notfound=-32601');
    }
  });

  it('hard-denies native Read of isolated-out-of-policy paths without asking AutonomyPolicy', async () => {
    const root = makeTempDir();
    const appInternalRoot = path.join(root, '.singularity');
    const botHomeDir = path.join(root, 'workspace', 'bots', 'alpha');
    const botPrivateDir = path.join(botHomeDir, 'private');
    const sharedDir = path.join(root, 'workspace', 'shared');
    fs.mkdirSync(appInternalRoot, { recursive: true });
    fs.mkdirSync(botPrivateDir, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });

    const forbiddenFile = path.join(appInternalRoot, 'secret.txt');
    fs.writeFileSync(forbiddenFile, 'top-secret', 'utf8');

    const policy: IsolationPolicy = {
      workspaceRoot: path.join(root, 'workspace'),
      appInternalRoot,
      botHomeDir,
      botPrivateDir,
      otherBotHomes: [],
      otherBotPrivateDirs: [],
      sharedDir,
      extraReadWritePaths: [],
    };

    let permissionHandlerCalls = 0;
    const driver = new CustomAcpDriver();
    const events: AcpTurnEvent[] = [];

    const handle = await driver.spawnSession({
      profile: makeMockProfile(),
      botId: 'bot-1',
      cwd: botHomeDir,
      mcpServers: [],
      isolator: new NoopIsolator(),
      isolationPolicy: policy,
      env: { MOCK_FORBIDDEN_PATH: forbiddenFile },
      onEvent: (ev) => events.push(ev),
      onPermissionRequest: async () => {
        permissionHandlerCalls += 1;
        return { decision: 'approve_once' };
      },
    });

    await handle.prompt('trigger-native-read-escape', 'turn-native-read');
    await handle.close();

    expect(permissionHandlerCalls).toBe(0);
    expect(events.some((e) => e.type === 'approval.requested')).toBe(false);
    const msgDelta = events.find((e) => e.type === 'message.delta');
    expect(msgDelta?.type).toBe('message.delta');
    if (msgDelta?.type === 'message.delta') {
      expect(msgDelta.delta).toContain('native-read-outcome=selected:deny-1');
    }
  });

  it('hard-denies mutating MCP writes outside isolation without asking AutonomyPolicy', async () => {
    const root = makeTempDir();
    const appInternalRoot = path.join(root, '.singularity');
    const botHomeDir = path.join(root, 'workspace', 'bots', 'alpha');
    const botPrivateDir = path.join(botHomeDir, 'private');
    const sharedDir = path.join(root, 'workspace', 'shared');
    fs.mkdirSync(appInternalRoot, { recursive: true });
    fs.mkdirSync(botPrivateDir, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });

    const forbiddenFile = path.join(appInternalRoot, 'secret.txt');
    fs.writeFileSync(forbiddenFile, 'top-secret', 'utf8');

    const policy: IsolationPolicy = {
      workspaceRoot: path.join(root, 'workspace'),
      appInternalRoot,
      botHomeDir,
      botPrivateDir,
      otherBotHomes: [],
      otherBotPrivateDirs: [],
      sharedDir,
      extraReadWritePaths: [],
    };

    let permissionHandlerCalls = 0;
    const driver = new CustomAcpDriver();
    const events: AcpTurnEvent[] = [];

    const handle = await driver.spawnSession({
      profile: makeMockProfile(),
      botId: 'bot-1',
      cwd: botHomeDir,
      mcpServers: [],
      isolator: new NoopIsolator(),
      isolationPolicy: policy,
      env: { MOCK_FORBIDDEN_PATH: forbiddenFile },
      onEvent: (ev) => events.push(ev),
      // Stand-in for Bot full_auto: always approve if the request reaches AutonomyPolicy.
      onPermissionRequest: async () => {
        permissionHandlerCalls += 1;
        return { decision: 'approve_once' };
      },
    });

    await handle.prompt('trigger-mutating-mcp-escape', 'turn-mcp-write');
    await handle.close();

    expect(permissionHandlerCalls).toBe(0);
    expect(events.some((e) => e.type === 'approval.requested')).toBe(false);
    const msgDelta = events.find((e) => e.type === 'message.delta');
    expect(msgDelta?.type).toBe('message.delta');
    if (msgDelta?.type === 'message.delta') {
      expect(msgDelta.delta).toContain('mutating-mcp-outcome=selected:deny-1');
    }
  });

  it('surfaces diagnostic error and marks session dead when subprocess crashes mid-turn', async () => {
    const driver = new CustomAcpDriver();
    const events: AcpTurnEvent[] = [];

    const handle = await driver.spawnSession({
      profile: makeMockProfile(),
      botId: 'bot-1',
      cwd: makeTempDir(),
      mcpServers: [],
      isolator: new NoopIsolator(),
      env: {},
      onEvent: (ev) => events.push(ev),
    });

    await expect(handle.prompt('trigger-crash', 'turn-crash')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes('code=17') &&
        err.message.includes('unexpected agent failure'),
    );
    expect(handle.isAlive?.()).toBe(false);
    expect(events.some((e) => e.type === 'turn.failed')).toBe(true);
    await handle.close();
  });

  it('cancels an active turn and emits turn.interrupted', async () => {
    const driver = new CustomAcpDriver();
    const events: AcpTurnEvent[] = [];

    const handle = await driver.spawnSession({
      profile: makeMockProfile(),
      botId: 'bot-1',
      cwd: makeTempDir(),
      mcpServers: [],
      isolator: new NoopIsolator(),
      env: {},
      onEvent: (ev) => events.push(ev),
    });

    const p = handle.prompt('trigger-cancel', 'turn-cancel');
    await new Promise((r) => setTimeout(r, 20));
    await handle.cancel();
    await p;
    await handle.close();

    expect(events.some((e) => e.type === 'turn.interrupted')).toBe(true);
  });

  it('resumeSession uses session/load when supported and throws SessionLoadUnsupportedError otherwise', async () => {
    const driver = new CustomAcpDriver();
    const cwd = makeTempDir();

    const resumed = await driver.resumeSession({
      profile: makeMockProfile(),
      botId: 'bot-1',
      cwd,
      mcpServers: [],
      isolator: new NoopIsolator(),
      env: {},
      acpSessionId: 'mock-session-1',
    });
    expect(resumed.acpSessionId).toBe('mock-session-1');
    await resumed.close();

    await expect(
      driver.resumeSession({
        profile: makeMockProfile(),
        botId: 'bot-1',
        cwd,
        mcpServers: [],
        isolator: new NoopIsolator(),
        env: { MOCK_SUPPORTS_LOAD: 'false' },
        acpSessionId: 'mock-session-1',
      }),
    ).rejects.toBeInstanceOf(SessionLoadUnsupportedError);
  });

  it('normalizePermissionPayload populates command, path, toolName, and outsideWorkspace', () => {
    const root = makeTempDir();
    const appInternalRoot = path.join(root, '.singularity');
    const botHomeDir = path.join(root, 'workspace', 'bots', 'alpha');
    const botPrivateDir = path.join(botHomeDir, 'private');
    const betaHome = path.join(root, 'workspace', 'bots', 'beta');
    const sharedDir = path.join(root, 'workspace', 'shared');
    fs.mkdirSync(appInternalRoot, { recursive: true });
    fs.mkdirSync(botPrivateDir, { recursive: true });
    fs.mkdirSync(betaHome, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });

    const policy: IsolationPolicy = {
      workspaceRoot: path.join(root, 'workspace'),
      appInternalRoot,
      botHomeDir,
      botPrivateDir,
      otherBotHomes: [betaHome],
      otherBotPrivateDirs: [],
      sharedDir,
      extraReadWritePaths: [],
    };

    // Shell command from array or cmd field
    const shellPayload = normalizePermissionPayload({
      category: 'shell',
      cwd: botHomeDir,
      isolationPolicy: policy,
      toolCall: {
        toolCallId: 't-shell',
        title: 'Run git status',
        kind: 'execute',
        rawInput: { command: ['git', 'status'] },
      },
    });
    expect(shellPayload.command).toBe('git status');

    // File write inside botHomeDir -> outsideWorkspace: false
    const insideWrite = normalizePermissionPayload({
      category: 'file_write',
      cwd: botHomeDir,
      isolationPolicy: policy,
      toolCall: {
        toolCallId: 't-write-in',
        title: 'Edit notes.md',
        kind: 'edit',
        rawInput: { file_path: 'notes.md' },
      },
    });
    expect(insideWrite.outsideWorkspace).toBe(false);
    expect(insideWrite.path).toBe(path.join(fs.realpathSync(botHomeDir), 'notes.md'));

    const servicesWrite = normalizePermissionPayload({
      category: 'file_write',
      cwd: botHomeDir,
      isolationPolicy: policy,
      toolCall: {
        toolCallId: 't-write-svc',
        title: 'Write service.json',
        kind: 'edit',
        rawInput: {
          file_path: path.join(path.join(root, 'workspace'), 'services', 'pulse', 'service.json'),
        },
      },
    });
    expect(servicesWrite.outsideWorkspace).toBe(false);

    // File write outside workspace (or peer bot home) -> outsideWorkspace: true
    const outsideWrite = normalizePermissionPayload({
      category: 'file_write',
      cwd: botHomeDir,
      isolationPolicy: policy,
      toolCall: {
        toolCallId: 't-write-out',
        title: 'Edit peer file',
        kind: 'edit',
        locations: [{ path: path.join(betaHome, 'plan.md') }],
      },
    });
    expect(outsideWrite.outsideWorkspace).toBe(true);
    expect(outsideWrite.path).toBe(path.join(fs.realpathSync(betaHome), 'plan.md'));

    // File write with no path fails closed -> outsideWorkspace: true
    const unknownWrite = normalizePermissionPayload({
      category: 'file_write',
      cwd: botHomeDir,
      isolationPolicy: policy,
      toolCall: {
        toolCallId: 't-write-unknown',
        title: 'Edit file',
        kind: 'edit',
      },
    });
    expect(unknownWrite.outsideWorkspace).toBe(true);

    // MCP tool -> toolName extracted
    const mcpPayload = normalizePermissionPayload({
      category: 'mcp_tool',
      cwd: botHomeDir,
      isolationPolicy: policy,
      toolCall: {
        toolCallId: 't-mcp',
        title: 'github.create_issue',
        kind: 'mcp',
        rawInput: { title: 'Bug' },
      },
    });
    expect(mcpPayload.toolName).toBe('github.create_issue');

    // agy-style MCP tool sent with kind: 'execute' and PascalCase ServerName/ToolName/Arguments
    const agySearchCall = {
      toolCallId: 'call_search_1',
      title: 'MCP Tool search_workspace',
      kind: 'execute',
      rawInput: {
        ServerName: 'singularity-harness',
        ToolName: 'search_workspace',
        Arguments: { query: 'UX' },
      },
    };
    expect(inferApprovalCategory(agySearchCall.kind, agySearchCall.title, agySearchCall)).toBe(
      'mcp_tool',
    );
    const agySearchPayload = normalizePermissionPayload({
      category: 'mcp_tool',
      cwd: botHomeDir,
      isolationPolicy: policy,
      toolCall: agySearchCall,
    });
    expect(agySearchPayload.toolName).toBe('singularity-harness__search_workspace');
    expect(agySearchPayload.readOnly).toBe(true);
    expect(agySearchPayload.outsideWorkspace).toBe(false);

    // agy-style read_text_file checks nested Arguments.path against isolationPolicy
    const agyReadEscape = {
      toolCallId: 'call_read_escape',
      title: 'MCP Tool read_text_file',
      kind: 'execute',
      rawInput: {
        ServerName: 'singularity-harness',
        ToolName: 'read_text_file',
        Arguments: { path: '/etc/passwd' },
      },
    };
    expect(inferApprovalCategory(agyReadEscape.kind, agyReadEscape.title, agyReadEscape)).toBe(
      'mcp_tool',
    );
    const agyReadEscapePayload = normalizePermissionPayload({
      category: 'mcp_tool',
      cwd: botHomeDir,
      isolationPolicy: policy,
      toolCall: agyReadEscape,
    });
    expect(agyReadEscapePayload.readOnly).toBe(true);
    expect(agyReadEscapePayload.outsideWorkspace).toBe(true);

    // agy-style mutating MCP tool is mcp_tool (not shell) and NOT readOnly
    const agyMutateCall = {
      toolCallId: 'call_write_1',
      title: 'MCP Tool write_text_file',
      kind: 'execute',
      rawInput: {
        ServerName: 'singularity-harness',
        ToolName: 'write_text_file',
        Arguments: { path: 'notes.md', content: 'hi' },
      },
    };
    expect(inferApprovalCategory(agyMutateCall.kind, agyMutateCall.title, agyMutateCall)).toBe(
      'mcp_tool',
    );
    const agyMutatePayload = normalizePermissionPayload({
      category: 'mcp_tool',
      cwd: botHomeDir,
      isolationPolicy: policy,
      toolCall: agyMutateCall,
    });
    expect(agyMutatePayload.toolName).toBe('singularity-harness__write_text_file');
    expect(agyMutatePayload.readOnly).toBeUndefined();
    expect(agyMutatePayload.outsideWorkspace).toBe(false);
    expect(shouldHardDenyIsolatedFilesystemAccess(agyMutatePayload, 'mcp_tool')).toBe(false);

    // Mutating MCP write outside the workspace stays mcp_tool and is hard-denied
    const agyMutateEscape = {
      toolCallId: 'call_write_escape',
      title: 'MCP Tool write_text_file',
      kind: 'execute',
      rawInput: {
        ServerName: 'singularity-harness',
        ToolName: 'write_text_file',
        Arguments: { path: '/etc/passwd', content: 'pwn' },
      },
    };
    expect(
      inferApprovalCategory(agyMutateEscape.kind, agyMutateEscape.title, agyMutateEscape),
    ).toBe('mcp_tool');
    const agyMutateEscapePayload = normalizePermissionPayload({
      category: 'mcp_tool',
      cwd: botHomeDir,
      isolationPolicy: policy,
      toolCall: agyMutateEscape,
    });
    expect(agyMutateEscapePayload.toolName).toBe('singularity-harness__write_text_file');
    expect(agyMutateEscapePayload.readOnly).toBeUndefined();
    expect(agyMutateEscapePayload.outsideWorkspace).toBe(true);
    expect(shouldHardDenyIsolatedFilesystemAccess(agyMutateEscapePayload, 'mcp_tool')).toBe(true);
  });

  it('resolves bare binary commands to absolute paths before passing them to ExecutionIsolator', async () => {
    const root = makeTempDir();
    const binDir = path.join(root, 'custom-bin');
    const botHomeDir = path.join(root, 'workspace', 'bots', 'alpha');
    const botPrivateDir = path.join(botHomeDir, 'private');
    const sharedDir = path.join(root, 'workspace', 'shared');
    const appInternalRoot = path.join(root, '.singularity');

    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(botPrivateDir, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(appInternalRoot, { recursive: true });

    const wrapperBin = path.join(binDir, 'mock-agy-bin');
    fs.writeFileSync(
      wrapperBin,
      `#!/bin/sh\nexec "${process.execPath}" "${MOCK_AGENT_PATH}" "$@"\n`,
      { mode: 0o755 },
    );

    const policy: IsolationPolicy = {
      workspaceRoot: path.join(root, 'workspace'),
      appInternalRoot,
      botHomeDir,
      botPrivateDir,
      otherBotHomes: [],
      otherBotPrivateDirs: [],
      sharedDir,
      extraReadWritePaths: [],
    };

    let wrappedCommandSeen: string | undefined;
    const recordingIsolator = {
      kind: 'macos-seatbelt' as const,
      wrapSpawn(command: string, args: string[]) {
        wrappedCommandSeen = command;
        return { command, args };
      },
    };

    const driver = new CustomAcpDriver();
    const profile = makeMockProfile({
      commandOverride: 'mock-agy-bin',
      args: [],
    });

    const handle = await driver.spawnSession({
      profile,
      botId: 'bot-1',
      cwd: botHomeDir,
      mcpServers: [],
      isolator: recordingIsolator,
      isolationPolicy: policy,
      env: { PATH: binDir },
    });

    try {
      expect(wrappedCommandSeen).toBe(wrapperBin);
    } finally {
      await handle.close();
    }
  });

  it('GrokDriver includes ~/.grok (or GROK_HOME) in Seatbelt sandboxRuntimeWritePaths', async () => {
    const root = makeTempDir();
    const botHomeDir = path.join(root, 'workspace', 'bots', 'alpha');
    const botPrivateDir = path.join(botHomeDir, 'private');
    const sharedDir = path.join(root, 'workspace', 'shared');
    const appInternalRoot = path.join(root, '.singularity');
    const customGrokHome = path.join(root, 'custom-grok-home');

    fs.mkdirSync(botPrivateDir, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(appInternalRoot, { recursive: true });
    fs.mkdirSync(customGrokHome, { recursive: true });

    const policy: IsolationPolicy = {
      workspaceRoot: path.join(root, 'workspace'),
      appInternalRoot,
      botHomeDir,
      botPrivateDir,
      otherBotHomes: [],
      otherBotPrivateDirs: [],
      sharedDir,
      extraReadWritePaths: [],
    };

    let seenProviderPaths: string[] | undefined;
    let seenRuntimePaths: string[] | undefined;
    const recordingIsolator = {
      kind: 'macos-seatbelt' as const,
      wrapSpawn(command: string, args: string[], effectivePolicy: IsolationPolicy) {
        seenProviderPaths = effectivePolicy.providerReadWritePaths;
        seenRuntimePaths = effectivePolicy.sandboxRuntimeWritePaths;
        return { command, args };
      },
    };

    const driver = new GrokDriver();
    const profile = makeMockProfile({
      driverId: 'grok',
      commandOverride: process.execPath,
      args: [MOCK_AGENT_PATH],
    });

    const handle = await driver.spawnSession({
      profile,
      botId: 'bot-1',
      cwd: botHomeDir,
      mcpServers: [],
      isolator: recordingIsolator,
      isolationPolicy: policy,
      env: { GROK_HOME: customGrokHome },
    });

    try {
      expect(seenProviderPaths).toContain(customGrokHome);
      expect(seenRuntimePaths).toContain(customGrokHome);
      // Original caller policy must not be mutated
      expect(policy.providerReadWritePaths).toBeUndefined();
      expect(policy.sandboxRuntimeWritePaths).toBeUndefined();
    } finally {
      await handle.close();
    }

    // Opting out of Agent provider dir access (providerDirs: []) still keeps Seatbelt runtime write access so the CLI can boot
    seenProviderPaths = undefined;
    seenRuntimePaths = undefined;
    const optOutHandle = await driver.spawnSession({
      profile: { ...profile, providerDirs: [] },
      botId: 'bot-1',
      cwd: botHomeDir,
      mcpServers: [],
      isolator: recordingIsolator,
      isolationPolicy: policy,
      env: { GROK_HOME: customGrokHome },
    });
    try {
      expect(seenProviderPaths).toBeUndefined();
      expect(seenRuntimePaths).toContain(customGrokHome);
    } finally {
      await optOutHandle.close();
    }
  });

  it('extractModelCatalog treats configOptions as authoritative without legacy Cartesian duplicates and enriches per-model reasoning metadata', () => {
    // 1. agy-style payload: clean base models in configOptions + Cartesian-product legacy models
    const agyCatalog = extractModelCatalog({
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'Extra' },
          ],
        },
      ],
      legacyModels: {
        currentModelId: 'gemini-4-neon-high',
        availableModels: [
          { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
          { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
        ],
      },
    });

    expect(agyCatalog.models.map((m) => m.id)).toEqual(['gemini-4-neon', 'claude-opus-5-5']);
    expect(agyCatalog.currentModelId).toBe('gemini-4-neon');
    expect(agyCatalog.reasoningConfigId).toBe('thought_level');
    expect(agyCatalog.reasoningLevels.map((r) => r.id)).toEqual(['low', 'high', 'xhigh']);

    // 2. grok-style payload: configOptions models enriched with legacy descriptions + per-model reasoningEfforts
    const grokCatalog = extractModelCatalog({
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'grok-4.7',
          options: [
            { value: 'default', name: 'Auto' },
            { value: 'grok-4.7', name: 'Grok 4.7' },
          ],
        },
        {
          id: 'reasoning_effort',
          name: 'Reasoning Effort',
          category: 'thought_level',
          type: 'select',
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
      legacyModels: {
        currentModelId: 'grok-4.7',
        availableModels: [
          {
            modelId: 'default',
            name: 'Auto',
            description: 'Balanced speed and quality',
            _meta: { totalContextTokens: 256000 },
          },
          {
            modelId: 'grok-4.7',
            name: 'Grok 4.7',
            description: 'Flagship coding model',
            _meta: {
              supportsReasoningEffort: true,
              reasoningEffort: 'high',
              reasoningEfforts: [
                { id: 'low', value: 'low', label: 'Low', default: false },
                { id: 'high', value: 'high', label: 'High', default: true },
                { id: 'xhigh', value: 'xhigh', label: 'Extra High', default: false },
              ],
            },
          },
        ],
      },
    });

    expect(grokCatalog.models).toEqual([
      {
        id: 'default',
        name: 'Auto',
        description: 'Balanced speed and quality',
        supportsReasoning: false,
      },
      {
        id: 'grok-4.7',
        name: 'Grok 4.7',
        description: 'Flagship coding model',
        supportsReasoning: true,
        defaultReasoningLevel: 'high',
        reasoningLevels: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
          { id: 'xhigh', name: 'Extra High' },
        ],
      },
    ]);

    // Subsequent config_option_update (without legacyModels) preserves per-model enrichment
    const updatedGrok = extractModelCatalog({
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'grok-4.7',
          options: [
            { value: 'default', name: 'Auto' },
            { value: 'grok-4.7', name: 'Grok 4.7' },
          ],
        },
      ],
      previous: grokCatalog,
    });
    expect(updatedGrok.models[1]?.description).toBe('Flagship coding model');
    expect(updatedGrok.models[1]?.reasoningLevels?.map((r) => r.id)).toEqual([
      'low',
      'high',
      'xhigh',
    ]);
  });

  function createInMemoryRuntime(events: AcpTurnEvent[]) {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const transport = new JsonRpcStdioTransport({
      stdin: clientToServer,
      stdout: serverToClient,
    });
    const fakeChild = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      killed: false,
      kill: () => true,
    });
    const runtime = new AcpSessionRuntime({
      acpSessionId: 'mem-session-1',
      capabilities: {
        supportsLoadSession: false,
        supportsSystemPrompt: 'none',
        supportsMcpStdio: false,
        supportsMcpHttp: false,
        supportsMultimodal: false,
        supportsModelSelection: false,
        supportsPermissionRequests: false,
      },
      transport,
      child: fakeChild as unknown as import('node:child_process').ChildProcess,
      cwd: os.tmpdir(),
      stderrLog: [],
      onEvent: (ev) => events.push(ev),
      autoContinueGraceMs: 40,
      compactionSettleTimeoutMs: 1_000,
    });

    const sentPrompts: Array<{ id: number | string; method: string }> = [];
    let buffer = '';
    clientToServer.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: number | string; method?: string };
        if (msg.id !== undefined && msg.method) {
          sentPrompts.push({ id: msg.id, method: msg.method });
        }
      }
    });

    function notify(update: Record<string, unknown>) {
      serverToClient.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 'mem-session-1', update },
        })}\n`,
      );
    }

    function notifyMethod(method: string, params: Record<string, unknown>) {
      serverToClient.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method,
          params,
        })}\n`,
      );
    }

    function finishPrompt(id: number | string, stopReason = 'end_turn') {
      serverToClient.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: { stopReason },
        })}\n`,
      );
    }

    function failPrompt(id: number | string, message: string) {
      serverToClient.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message },
        })}\n`,
      );
    }

    async function waitForPromptRequest(): Promise<number | string> {
      const deadline = Date.now() + 2000;
      while (sentPrompts.length === 0) {
        if (Date.now() > deadline) {
          throw new Error('Timed out waiting for session/prompt request');
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      return sentPrompts.shift()!.id;
    }

    return {
      runtime,
      notify,
      notifyMethod,
      finishPrompt,
      failPrompt,
      waitForPromptRequest,
      cleanup: async () => {
        transport.close('test complete');
        clientToServer.end();
        serverToClient.end();
      },
    };
  }

  it('normalizes native ACP plan entries preserving skipped and other canonical statuses', async () => {
    const events: AcpTurnEvent[] = [];
    const harness = createInMemoryRuntime(events);
    try {
      const promptPromise = harness.runtime.prompt('check plan', 'turn-plan-1');
      const reqId = await harness.waitForPromptRequest();

      harness.notify({
        sessionUpdate: 'plan',
        entries: [
          { content: 'Done item', status: 'completed' },
          { content: 'Skipped item', status: 'skipped' },
          { title: 'Active item', status: 'running' },
          { step: 'Broken item', status: 'error' },
          { content: 'Waiting item', status: 'todo' },
        ],
      });
      await new Promise((r) => setTimeout(r, 15));
      harness.finishPrompt(reqId);
      await promptPromise;

      const planEvents = events.filter((e) => e.type === 'plan.updated');
      expect(planEvents).toEqual([
        {
          type: 'plan.updated',
          turnId: 'turn-plan-1',
          steps: [
            { title: 'Done item', status: 'completed' },
            { title: 'Skipped item', status: 'skipped' },
            { title: 'Active item', status: 'in_progress' },
            { title: 'Broken item', status: 'failed' },
            { title: 'Waiting item', status: 'pending' },
          ],
        },
      ]);
    } finally {
      await harness.cleanup();
    }
  });

  it('suppresses recognized raw checklist tool calls (inline and streamed) and emits plan.updated instead', async () => {
    const events: AcpTurnEvent[] = [];
    const harness = createInMemoryRuntime(events);
    try {
      const promptPromise = harness.runtime.prompt('run checklist tools', 'turn-chk-1');
      const reqId = await harness.waitForPromptRequest();

      // 1. Inline rawInput on tool_call (TodoWrite)
      harness.notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-todo-1',
        title: 'TodoWrite',
        status: 'in_progress',
        rawInput: {
          todos: [
            { content: 'Inspect repo', status: 'completed' },
            { content: 'Edit file', status: 'in_progress' },
          ],
        },
      });
      // Subsequent completion update for the same suppressed callId
      harness.notify({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-todo-1',
        status: 'completed',
        rawOutput: { ok: true },
      });

      // 2. Streamed rawInput via tool_call_update (update_plan)
      harness.notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-plan-2',
        name: 'update_plan',
      });
      harness.notify({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-plan-2',
        status: 'completed',
        rawInput: {
          plan: [
            { step: 'Inspect repo', status: 'completed' },
            { step: 'Edit file', status: 'completed' },
            { step: 'Run tests', status: 'in_progress' },
          ],
        },
      });

      // 3. Normal non-checklist tool still emits tool.* events
      harness.notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-read-1',
        title: 'read_file',
        kind: 'read',
        status: 'completed',
        rawOutput: 'ok',
      });

      await new Promise((r) => setTimeout(r, 20));
      harness.finishPrompt(reqId);
      await promptPromise;

      const toolEvents = events.filter(
        (e) => e.type === 'tool.started' || e.type === 'tool.output' || e.type === 'tool.completed',
      );
      expect(toolEvents.every((e) => 'callId' in e && e.callId === 'tc-read-1')).toBe(true);

      const planEvents = events.filter((e) => e.type === 'plan.updated');
      expect(planEvents).toHaveLength(2);
      expect(planEvents[0]).toEqual({
        type: 'plan.updated',
        turnId: 'turn-chk-1',
        steps: [
          { title: 'Inspect repo', status: 'completed' },
          { title: 'Edit file', status: 'in_progress' },
        ],
      });
      expect(planEvents[1]).toEqual({
        type: 'plan.updated',
        turnId: 'turn-chk-1',
        steps: [
          { title: 'Inspect repo', status: 'completed' },
          { title: 'Edit file', status: 'completed' },
          { title: 'Run tests', status: 'in_progress' },
        ],
      });
    } finally {
      await harness.cleanup();
    }
  });

  it('deduplicates identical native ACP plan and raw checklist tool call within the same turn, and resets between turns', async () => {
    const events: AcpTurnEvent[] = [];
    const harness = createInMemoryRuntime(events);
    try {
      // Turn 1: native plan + identical TodoWrite -> only 1 plan.updated
      const turn1 = harness.runtime.prompt('turn 1', 'turn-dedup-1');
      const req1 = await harness.waitForPromptRequest();

      harness.notify({
        sessionUpdate: 'plan',
        entries: [
          { content: 'Step A', status: 'completed' },
          { content: 'Step B', status: 'in_progress' },
        ],
      });
      harness.notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-dedup-1',
        title: 'TodoWrite',
        status: 'completed',
        rawInput: {
          todos: [
            { content: 'Step A', status: 'completed' },
            { content: 'Step B', status: 'in_progress' },
          ],
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      harness.finishPrompt(req1);
      await turn1;

      expect(events.filter((e) => e.type === 'plan.updated')).toHaveLength(1);

      // Turn 2: same steps should emit again because per-turn dedup resets in prompt() finally
      const turn2 = harness.runtime.prompt('turn 2', 'turn-dedup-2');
      const req2 = await harness.waitForPromptRequest();
      harness.notify({
        sessionUpdate: 'plan',
        entries: [
          { content: 'Step A', status: 'completed' },
          { content: 'Step B', status: 'in_progress' },
        ],
      });
      await new Promise((r) => setTimeout(r, 15));
      harness.finishPrompt(req2);
      await turn2;

      const planEvents = events.filter((e) => e.type === 'plan.updated');
      expect(planEvents).toHaveLength(2);
      expect(planEvents[1]?.turnId).toBe('turn-dedup-2');
    } finally {
      await harness.cleanup();
    }
  });

  it('emits plan.updated with empty steps on explicit clear for both native plan and TodoWrite', async () => {
    const events: AcpTurnEvent[] = [];
    const harness = createInMemoryRuntime(events);
    try {
      const promptPromise = harness.runtime.prompt('clear checklists', 'turn-clear-1');
      const reqId = await harness.waitForPromptRequest();

      // Populate via native plan, then explicitly clear with entries: []
      harness.notify({
        sessionUpdate: 'plan',
        entries: [{ content: 'Step 1', status: 'in_progress' }],
      });
      harness.notify({
        sessionUpdate: 'plan',
        entries: [],
      });

      // Populate via TodoWrite, then explicitly clear with todos: []
      harness.notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-clear-1',
        title: 'TodoWrite',
        status: 'completed',
        rawInput: {
          todos: [{ content: 'Step 2', status: 'in_progress' }],
        },
      });
      harness.notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-clear-2',
        title: 'TodoWrite',
        status: 'completed',
        rawInput: {
          todos: [],
        },
      });

      await new Promise((r) => setTimeout(r, 15));
      harness.finishPrompt(reqId);
      await promptPromise;

      const planEvents = events.filter((e) => e.type === 'plan.updated');
      expect(planEvents).toEqual([
        {
          type: 'plan.updated',
          turnId: 'turn-clear-1',
          steps: [{ title: 'Step 1', status: 'in_progress' }],
        },
        {
          type: 'plan.updated',
          turnId: 'turn-clear-1',
          steps: [],
        },
        {
          type: 'plan.updated',
          turnId: 'turn-clear-1',
          steps: [{ title: 'Step 2', status: 'in_progress' }],
        },
        {
          type: 'plan.updated',
          turnId: 'turn-clear-1',
          steps: [],
        },
      ]);

      const toolEvents = events.filter(
        (e) => e.type === 'tool.started' || e.type === 'tool.output' || e.type === 'tool.completed',
      );
      expect(toolEvents).toEqual([]);
    } finally {
      await harness.cleanup();
    }
  });

  it('emits zero plan.updated and zero tool.* events when recognized checklist tool_call has missing or unparseable rawInput', async () => {
    const events: AcpTurnEvent[] = [];
    const harness = createInMemoryRuntime(events);
    try {
      const promptPromise = harness.runtime.prompt('bad checklist input', 'turn-bad-1');
      const reqId = await harness.waitForPromptRequest();

      harness.notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-missing-input',
        title: 'TodoWrite',
        status: 'in_progress',
      });
      harness.notify({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-missing-input',
        status: 'completed',
        rawOutput: { ok: true },
      });

      harness.notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-unparseable-input',
        name: 'update_plan',
        status: 'completed',
        rawInput: '{not valid json',
      });
      harness.notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-wrong-shape',
        title: 'TodoWrite',
        status: 'completed',
        rawInput: { unrelated: 123 },
      });

      await new Promise((r) => setTimeout(r, 15));
      harness.finishPrompt(reqId);
      await promptPromise;

      expect(events.filter((e) => e.type === 'plan.updated')).toEqual([]);
      expect(
        events.filter(
          (e) =>
            e.type === 'tool.started' || e.type === 'tool.output' || e.type === 'tool.completed',
        ),
      ).toEqual([]);
    } finally {
      await harness.cleanup();
    }
  });

  it('suppresses trailing tool_call_update frames after a completed checklist tool_call', async () => {
    const events: AcpTurnEvent[] = [];
    const harness = createInMemoryRuntime(events);
    try {
      const promptPromise = harness.runtime.prompt('completed checklist call', 'turn-trail-1');
      const reqId = await harness.waitForPromptRequest();

      harness.notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-done-chk',
        title: 'TodoWrite',
        status: 'completed',
        rawInput: {
          todos: [{ content: 'Finish task', status: 'completed' }],
        },
      });
      harness.notify({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-done-chk',
        status: 'completed',
        rawOutput: 'Todos updated successfully',
      });
      harness.notify({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-done-chk',
        status: 'completed',
        rawOutput: 'Second trailing update',
      });

      await new Promise((r) => setTimeout(r, 15));
      harness.finishPrompt(reqId);
      await promptPromise;

      expect(events.filter((e) => e.type === 'plan.updated')).toEqual([
        {
          type: 'plan.updated',
          turnId: 'turn-trail-1',
          steps: [{ title: 'Finish task', status: 'completed' }],
        },
      ]);
      expect(
        events.filter(
          (e) =>
            e.type === 'tool.started' || e.type === 'tool.output' || e.type === 'tool.completed',
        ),
      ).toEqual([]);
    } finally {
      await harness.cleanup();
    }
  });

  it('resets lastEmittedChecklistSteps and suppressedChecklistToolCallIds on prompt() failure and cancel', async () => {
    const events: AcpTurnEvent[] = [];
    const harness = createInMemoryRuntime(events);
    try {
      // 1. Failure path
      const turn1 = harness.runtime.prompt('turn fails', 'turn-fail-1');
      const req1 = await harness.waitForPromptRequest();
      harness.notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-reused-after-fail',
        title: 'TodoWrite',
        status: 'in_progress',
        rawInput: {
          todos: [{ content: 'Step fail', status: 'in_progress' }],
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      harness.failPrompt(req1, 'simulated prompt failure');
      await expect(turn1).rejects.toThrow('simulated prompt failure');

      // Next turn: identical checklist steps must emit again, and callId is no longer suppressed
      const turn2 = harness.runtime.prompt('turn after fail', 'turn-after-fail');
      const req2 = await harness.waitForPromptRequest();
      harness.notify({
        sessionUpdate: 'plan',
        entries: [{ content: 'Step fail', status: 'in_progress' }],
      });
      harness.notify({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-reused-after-fail',
        status: 'completed',
        rawOutput: 'not suppressed anymore',
      });
      await new Promise((r) => setTimeout(r, 15));
      harness.finishPrompt(req2);
      await turn2;

      expect(
        events.filter((e) => e.type === 'plan.updated' && e.turnId === 'turn-after-fail'),
      ).toEqual([
        {
          type: 'plan.updated',
          turnId: 'turn-after-fail',
          steps: [{ title: 'Step fail', status: 'in_progress' }],
        },
      ]);
      expect(
        events.some(
          (e) =>
            e.type === 'tool.completed' &&
            e.turnId === 'turn-after-fail' &&
            e.callId === 'tc-reused-after-fail',
        ),
      ).toBe(true);

      // 2. Cancel path
      const turn3 = harness.runtime.prompt('turn cancels', 'turn-cancel-1');
      const req3 = await harness.waitForPromptRequest();
      harness.notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-reused-after-cancel',
        title: 'TodoWrite',
        status: 'in_progress',
        rawInput: {
          todos: [{ content: 'Step cancel', status: 'in_progress' }],
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      await harness.runtime.cancel();
      harness.finishPrompt(req3, 'cancelled');
      await turn3;

      expect(
        events.some((e) => e.type === 'turn.interrupted' && e.turnId === 'turn-cancel-1'),
      ).toBe(true);

      // Next turn after cancel: identical checklist steps must emit again, and callId is no longer suppressed
      const turn4 = harness.runtime.prompt('turn after cancel', 'turn-after-cancel');
      const req4 = await harness.waitForPromptRequest();
      harness.notify({
        sessionUpdate: 'plan',
        entries: [{ content: 'Step cancel', status: 'in_progress' }],
      });
      harness.notify({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-reused-after-cancel',
        status: 'completed',
        rawOutput: 'also not suppressed anymore',
      });
      await new Promise((r) => setTimeout(r, 15));
      harness.finishPrompt(req4);
      await turn4;

      expect(
        events.filter((e) => e.type === 'plan.updated' && e.turnId === 'turn-after-cancel'),
      ).toEqual([
        {
          type: 'plan.updated',
          turnId: 'turn-after-cancel',
          steps: [{ title: 'Step cancel', status: 'in_progress' }],
        },
      ]);
      expect(
        events.some(
          (e) =>
            e.type === 'tool.completed' &&
            e.turnId === 'turn-after-cancel' &&
            e.callId === 'tc-reused-after-cancel',
        ),
      ).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it('emits compaction events from Grok session notifications and auto-continues when the prompt ends first', async () => {
    const events: AcpTurnEvent[] = [];
    const harness = createInMemoryRuntime(events);
    try {
      const promptPromise = harness.runtime.prompt('keep working on the bug', 'turn-compact-1');
      const req1 = await harness.waitForPromptRequest();

      harness.notifyMethod('x.ai/session_notification', {
        sessionId: 'mem-session-1',
        update: { sessionUpdate: 'auto_compact_started', percentage: 86 },
      });
      harness.notifyMethod('x.ai/session_notification', {
        sessionId: 'mem-session-1',
        update: {
          sessionUpdate: 'auto_compact_completed',
          tokens_before: 180000,
          tokens_after: 42000,
          summary_preview: 'Kept the bugfix plan',
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      harness.finishPrompt(req1, 'end_turn');

      const req2 = await harness.waitForPromptRequest();
      harness.notify({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Continuing after compaction.' },
      });
      await new Promise((r) => setTimeout(r, 15));
      harness.finishPrompt(req2, 'end_turn');
      await promptPromise;

      expect(events.filter((e) => e.type === 'compaction.started')).toEqual([
        { type: 'compaction.started', turnId: 'turn-compact-1' },
      ]);
      expect(events.filter((e) => e.type === 'compaction.completed')).toEqual([
        {
          type: 'compaction.completed',
          turnId: 'turn-compact-1',
          summary: 'Kept the bugfix plan',
        },
      ]);
      expect(
        events.some(
          (e) => e.type === 'message.delta' && e.delta === 'Continuing after compaction.',
        ),
      ).toBe(true);
      expect(events.some((e) => e.type === 'turn.completed' && e.turnId === 'turn-compact-1')).toBe(
        true,
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('does not send a continue prompt when Grok auto-continues inside the same turn', async () => {
    const events: AcpTurnEvent[] = [];
    const harness = createInMemoryRuntime(events);
    try {
      const promptPromise = harness.runtime.prompt('keep working on the bug', 'turn-compact-2');
      const req1 = await harness.waitForPromptRequest();

      harness.notifyMethod('_x.ai/session_notification', {
        sessionId: 'mem-session-1',
        update: { sessionUpdate: 'auto_compact_started', percentage: 91 },
      });
      harness.notifyMethod('_x.ai/session_notification', {
        sessionId: 'mem-session-1',
        update: { sessionUpdate: 'auto_compact_completed', summary_preview: 'Summary' },
      });
      harness.notifyMethod('_x.ai/session_notification', {
        sessionId: 'mem-session-1',
        update: { sessionUpdate: 'auto_continue_completed', total_tokens: 1200 },
      });
      harness.notify({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Still working.' },
      });
      await new Promise((r) => setTimeout(r, 15));
      harness.finishPrompt(req1, 'end_turn');
      await promptPromise;

      await expect(harness.waitForPromptRequest()).rejects.toThrow(
        /Timed out waiting for session\/prompt/,
      );
      expect(events.some((e) => e.type === 'message.delta' && e.delta === 'Still working.')).toBe(
        true,
      );
      expect(events.some((e) => e.type === 'turn.completed' && e.turnId === 'turn-compact-2')).toBe(
        true,
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('does not auto-continue a manual /compact prompt', async () => {
    const events: AcpTurnEvent[] = [];
    const harness = createInMemoryRuntime(events);
    try {
      const promptPromise = harness.runtime.prompt('/compact', 'turn-compact-manual');
      const req1 = await harness.waitForPromptRequest();
      harness.notifyMethod('x.ai/session_notification', {
        sessionId: 'mem-session-1',
        update: { sessionUpdate: 'auto_compact_started' },
      });
      harness.notifyMethod('x.ai/session_notification', {
        sessionId: 'mem-session-1',
        update: { sessionUpdate: 'auto_compact_completed' },
      });
      await new Promise((r) => setTimeout(r, 15));
      harness.finishPrompt(req1, 'end_turn');
      await promptPromise;
      await expect(harness.waitForPromptRequest()).rejects.toThrow(
        /Timed out waiting for session\/prompt/,
      );
      expect(events.some((e) => e.type === 'compaction.completed')).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });
});
