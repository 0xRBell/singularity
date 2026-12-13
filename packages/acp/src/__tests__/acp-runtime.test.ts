import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProviderProfile } from '@singularity/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthRequiredError,
  CustomAcpDriver,
  SessionLoadUnsupportedError,
} from '../driver.js';
import type { AcpTurnEvent } from '../events.js';
import { NoopIsolator, type IsolationPolicy } from '../isolator.js';
import { normalizePermissionPayload } from '../session.js';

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
    expect(res.models).toEqual(['mock-pro', 'mock-flash']);
    expect(typeof res.latencyMs).toBe('number');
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

  it('streams chunks, tool calls, diffs, and pauses/resumes on inline permission requests', async () => {
    const driver = new CustomAcpDriver();
    const events: AcpTurnEvent[] = [];
    let resolveApproval: ((decision: 'approve_once' | 'approve_always' | 'deny') => void) | undefined;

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
  });
});
