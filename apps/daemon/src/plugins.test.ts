import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type {
  AcpSessionHandle,
  ProviderDriver,
  SpawnSessionParams,
} from '@singularity/acp';
import { DriverCapabilitiesSchema } from '@singularity/contracts';
import { EncryptedFileSecretStore, InMemorySecretStore } from '@singularity/plugins';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalTokenAuthStrategy } from './auth.js';
import { PluginManager } from './plugin-manager.js';
import { startDaemonServer, type RunningDaemon } from './server.js';

const TOKEN = 'test-daemon-token-phase3';

interface CapturedSpawn {
  params: SpawnSessionParams;
  prompts: string[];
}

describe('Phase 3 Daemon Plugins, MCP, Skills, Rules, Secrets & Hooks', () => {
  let tempRoot: string;
  let workspaceRoot: string;
  let internalRoot: string;
  let storage: StorageProvider;
  let secretStore: InMemorySecretStore;
  let daemon: RunningDaemon;
  let mockHttpMcp: http.Server;
  let mockHttpMcpUrl: string;
  let mockHttpMcpLastAuth = '';
  let capturedSpawns: CapturedSpawn[] = [];
  let capturedTestEnv: Record<string, string> = {};
  let nextTurnBehavior:
    | ((params: SpawnSessionParams, promptText: string, turnId: string, acpSessionId: string) => Promise<void>)
    | null = null;

  const headers = {
    Authorization: `Bearer ${TOKEN}`,
    'Content-Type': 'application/json',
  };

  async function api(pathname: string, init?: RequestInit) {
    const res = await fetch(`${daemon.url}/api/v1${pathname}`, {
      ...init,
      headers: {
        ...headers,
        ...(init?.headers ?? {}),
      },
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
  }

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-daemon-p3-'));
    workspaceRoot = path.join(tempRoot, 'workspace');
    internalRoot = path.join(tempRoot, 'internal');
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(internalRoot, { recursive: true });

    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
    secretStore = new InMemorySecretStore();
    capturedSpawns = [];
    capturedTestEnv = {};
    nextTurnBehavior = null;
    mockHttpMcpLastAuth = '';

    // Local mock HTTP MCP server for live probe + shim verification
    mockHttpMcp = http.createServer((req, res) => {
      mockHttpMcpLastAuth = String(req.headers.authorization ?? '');
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const msg = JSON.parse(body) as { id?: number; method?: string };
        res.setHeader('content-type', 'application/json');
        if (msg.method === 'initialize') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: '2024-11-05', capabilities: {} },
            }),
          );
          return;
        }
        if (msg.method === 'tools/list') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { tools: [{ name: 'linear_search' }] },
            }),
          );
          return;
        }
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => mockHttpMcp.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockHttpMcp.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
    mockHttpMcpUrl = `http://127.0.0.1:${addr.port}/mcp`;

    let sessionSeq = 0;
    const mockDriver: ProviderDriver = {
      id: 'mock-acp',
      displayName: 'Mock ACP',
      transport: 'acp-stdio',
      async detectInstallation() {
        return { driverId: 'mock-acp', installed: true, binaryPath: '/usr/bin/mock' };
      },
      async checkAuth() {
        return 'authenticated';
      },
      buildAuthFlow() {
        return { kind: 'acp-authenticate' };
      },
      async testConnection(_profile, opts) {
        capturedTestEnv = { ...(opts?.env ?? {}) };
        return {
          ok: true,
          capabilities: DriverCapabilitiesSchema.parse({ supportsMcpHttp: false }),
          authStatus: 'authenticated',
          authMethods: [],
          models: ['mock-1'],
          latencyMs: 5,
        };
      },
      async spawnSession(params): Promise<AcpSessionHandle> {
        const record: CapturedSpawn = { params, prompts: [] };
        capturedSpawns.push(record);
        const sid = `acp_${++sessionSeq}`;
        return {
          acpSessionId: sid,
          capabilities: params.profile.capabilities,
          async prompt(text, turnId = 'turn_mock') {
            record.prompts.push(text);
            if (nextTurnBehavior) {
              await nextTurnBehavior(params, text, turnId, sid);
            } else {
              params.onEvent?.({ type: 'message.delta', turnId, delta: 'OK' });
              params.onEvent?.({ type: 'turn.completed', turnId });
            }
          },
          async cancel() {},
          async close() {},
        };
      },
      async resumeSession(params) {
        return this.spawnSession(params);
      },
    };

    const auth = new LocalTokenAuthStrategy(TOKEN, async () => {
      const ws = await storage.repos.workspaces.getDefault();
      return ws?.id ?? 'default';
    });

    daemon = await startDaemonServer({
      port: 0,
      storage,
      auth,
      appInternalRoot: internalRoot,
      secretStore,
      runtime: {
        listDrivers: () => [mockDriver],
        getDriver: (id) => (id === 'mock-acp' ? mockDriver : undefined),
      },
    });

    const initRes = await api('/system/initialize', {
      method: 'POST',
      body: JSON.stringify({ name: 'Phase 3 Workspace', rootPath: workspaceRoot }),
    });
    expect(initRes.status).toBe(200);
  });

  afterEach(async () => {
    await daemon.close();
    await storage.close();
    await new Promise<void>((resolve) => mockHttpMcp.close(() => resolve()));
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('enforces Capability Review on plugin install, manages MCP/Skills/Rules/Secrets REST APIs without leaking secret values', async () => {
    // Create a local native plugin with MCP server + hook + skill + secret
    const pluginDir = path.join(tempRoot, 'sample-plugin');
    await fs.mkdir(path.join(pluginDir, 'skills', 'pr-review'), { recursive: true });
    await fs.mkdir(path.join(pluginDir, 'hooks'), { recursive: true });
    await fs.writeFile(
      path.join(pluginDir, 'skills', 'pr-review', 'SKILL.md'),
      '---\nname: pr-review\ndescription: Plugin PR review checklist\n---\nReview carefully.\n',
    );
    await fs.writeFile(
      path.join(pluginDir, 'hooks', 'audit.mjs'),
      `process.stdout.write(JSON.stringify({ action: 'allow' }));`,
    );
    await fs.writeFile(
      path.join(pluginDir, 'singularity-plugin.json'),
      JSON.stringify({
        id: 'acme.linear-pack',
        name: 'Linear Pack',
        version: '1.0.0',
        description: 'Linear MCP + review skill',
        secrets: [{ key: 'LINEAR_TOKEN', label: 'Linear API Token', required: true }],
        contributes: {
          mcpServers: [
            {
              id: 'linear',
              name: 'Linear MCP',
              transport: 'http',
              url: mockHttpMcpUrl,
              headers: { Authorization: 'Bearer ${secret:LINEAR_TOKEN}' },
            },
          ],
          skills: ['./skills/pr-review'],
          hooks: [{ event: 'after_turn', command: './hooks/audit.mjs' }],
        },
      }),
    );

    // 1. Preview returns CapabilityReview with requiresReview: true
    const previewRes = await api('/plugins/preview', {
      method: 'POST',
      body: JSON.stringify({ sourceKind: 'local', sourceUri: pluginDir }),
    });
    expect(previewRes.status).toBe(200);
    expect((previewRes.json.review as { requiresReview: boolean }).requiresReview).toBe(true);

    // 2. Install without approvedCapabilities MUST be rejected (428)
    const blockedRes = await api('/plugins/install', {
      method: 'POST',
      body: JSON.stringify({ sourceKind: 'local', sourceUri: pluginDir }),
    });
    expect(blockedRes.status).toBe(428);
    expect(blockedRes.json.code).toBe('CAPABILITY_REVIEW_REQUIRED');

    // 3. Install WITH approvedCapabilities: true succeeds and syncs plugin MCP server
    const installRes = await api('/plugins/install', {
      method: 'POST',
      body: JSON.stringify({
        sourceKind: 'local',
        sourceUri: pluginDir,
        approvedCapabilities: true,
      }),
    });
    expect(installRes.status).toBe(201);
    const installedPlugin = installRes.json.plugin as { id: string; pluginId: string };
    expect(installedPlugin.pluginId).toBe('acme.linear-pack');

    // Catalog endpoint test
    const catalogPath = path.join(tempRoot, 'catalog.json');
    await fs.writeFile(
      catalogPath,
      JSON.stringify({
        name: 'Local Catalog',
        plugins: [
          {
            id: 'acme.linear-pack',
            name: 'Linear Pack',
            version: '1.0.0',
            sourceKind: 'local',
            sourceUri: pluginDir,
          },
        ],
      }),
    );
    const catalogRes = await api('/plugins/catalog', {
      method: 'POST',
      body: JSON.stringify({ sourceUri: catalogPath }),
    });
    expect(catalogRes.status).toBe(200);
    expect((catalogRes.json.catalog as { plugins: unknown[] }).plugins).toHaveLength(1);

    // 4. Secrets API: store secret, verify metadata & usedBy, and verify raw value NEVER appears
    const putSecRes = await api('/secrets/LINEAR_TOKEN', {
      method: 'PUT',
      body: JSON.stringify({ value: 'lin_api_ultra_secret_value_777' }),
    });
    expect(putSecRes.status).toBe(200);
    expect(JSON.stringify(putSecRes.json)).not.toContain('lin_api_ultra_secret_value_777');

    const listSecRes = await api('/secrets');
    expect(listSecRes.status).toBe(200);
    expect(JSON.stringify(listSecRes.json)).not.toContain('lin_api_ultra_secret_value_777');
    const secEntry = (
      listSecRes.json.secrets as Array<{
        ref: string;
        hasValue: boolean;
        usedBy: Array<{ kind: string }>;
      }>
    ).find((s) => s.ref === 'LINEAR_TOKEN');
    expect(secEntry?.hasValue).toBe(true);
    expect(secEntry?.usedBy.map((u) => u.kind).sort()).toEqual(['mcp', 'plugin']);

    // 5. Test live plugin-contributed HTTP MCP server health probe
    const mcpListRes = await api('/mcp-servers');
    const linearMcp = (mcpListRes.json.mcpServers as Array<{ id: string; pluginId: string | null }>)[0]!;
    const testRes = await api(`/mcp-servers/${linearMcp.id}/test`, { method: 'POST' });
    expect(testRes.status).toBe(200);
    expect((testRes.json.health as { ok: boolean; toolCount?: number }).ok).toBe(true);
    expect((testRes.json.health as { toolCount?: number }).toolCount).toBe(1);
    expect(mockHttpMcpLastAuth).toBe('Bearer lin_api_ultra_secret_value_777');

    // Cannot delete plugin-owned MCP server directly (409)
    const delOwnedRes = await api(`/mcp-servers/${linearMcp.id}`, { method: 'DELETE' });
    expect(delOwnedRes.status).toBe(409);

    // 6. Import MCP JSON snippet and delete standalone server
    const importRes = await api('/mcp-servers/import', {
      method: 'POST',
      body: JSON.stringify({
        mcpServers: {
          local_echo: { command: 'node', args: ['-e', 'process.exit(0)'] },
        },
      }),
    });
    expect(importRes.status).toBe(201);
    const importedServer = (importRes.json.imported as Array<{ id: string }>)[0]!;
    expect((await api(`/mcp-servers/${importedServer.id}`, { method: 'DELETE' })).status).toBe(200);

    // 7. Workspace & Bot AGENTS.md rules endpoints
    const putRulesRes = await api('/rules', {
      method: 'PUT',
      body: JSON.stringify({ scope: 'workspace', content: '# Workspace Rules\nBe concise.' }),
    });
    expect(putRulesRes.status).toBe(200);
    const getRulesRes = await api('/rules');
    expect((getRulesRes.json.rules as { content: string }).content).toContain('Be concise.');

    // 8. Skills endpoint shows plugin skill + workspace precedence
    await fs.mkdir(path.join(workspaceRoot, 'shared', 'skills', 'pr-review'), { recursive: true });
    await fs.writeFile(
      path.join(workspaceRoot, 'shared', 'skills', 'pr-review', 'SKILL.md'),
      '---\nname: pr-review\ndescription: Workspace override PR review\n---\n',
    );
    const skillsRes = await api('/skills?includeShadowed=true');
    expect(skillsRes.status).toBe(200);
    const skills = skillsRes.json.skills as Array<{
      name: string;
      sourceLayer: string;
      shadowedBy?: string;
    }>;
    expect(skills.find((s) => s.sourceLayer === 'workspace')?.name).toBe('pr-review');
    expect(skills.find((s) => s.sourceLayer === 'plugin')?.shadowedBy).toBe('workspace');

    // 9. Update plugin version locally & call explicit POST /plugins/:id/update
    await fs.writeFile(
      path.join(pluginDir, 'singularity-plugin.json'),
      JSON.stringify({
        id: 'acme.linear-pack',
        name: 'Linear Pack',
        version: '1.1.0',
        description: 'Updated',
        contributes: { skills: ['./skills/pr-review'] },
      }),
    );
    const updateRes = await api(`/plugins/${installedPlugin.id}/update`, { method: 'POST' });
    expect(updateRes.status).toBe(200);
    expect((updateRes.json.plugin as { version: string }).version).toBe('1.1.0');

    // 10. Uninstall removes plugin and cleans up plugin MCP servers, leaving local dir intact
    const delPluginRes = await api(`/plugins/${installedPlugin.id}`, { method: 'DELETE' });
    expect(delPluginRes.status).toBe(200);
    expect((await api('/plugins')).json.plugins).toEqual([]);
    expect((await api('/mcp-servers')).json.mcpServers).toEqual([]);
    const localStillThere = await fs.stat(path.join(pluginDir, 'singularity-plugin.json'));
    expect(localStillThere.isFile()).toBe(true);

    // Verify audit logs NEVER recorded the raw secret value
    const ws = await storage.repos.workspaces.getDefault();
    const auditLogs = await storage.repos.auditLogs.listRecent(ws!.id, 100);
    expect(JSON.stringify(auditLogs)).not.toContain('lin_api_ultra_secret_value_777');
  });

  it('wires Skills, AGENTS.md, scoped MCP + HTTP-to-stdio shim, Provider env secrets, redaction, and Lifecycle Hooks into Orchestrator turns', async () => {
    // Store secrets for Provider Profile and HTTP MCP Server
    await api('/secrets/PROVIDER_KEY', {
      method: 'PUT',
      body: JSON.stringify({ value: 'prov_secret_key_xyz987' }),
    });
    await api('/secrets/MCP_BEARER', {
      method: 'PUT',
      body: JSON.stringify({ value: 'mcp_secret_token_abc123' }),
    });

    // Create Provider Profile with envSecretRefs and supportsMcpHttp: false
    const profRes = await api('/providers/profiles', {
      method: 'POST',
      body: JSON.stringify({
        driverId: 'mock-acp',
        name: 'Mock Sub',
        envSecretRefs: { PROVIDER_API_KEY: 'PROVIDER_KEY' },
      }),
    });
    expect(profRes.status).toBe(201);
    const profileId = profRes.json.id as string;

    // Test connection resolves envSecretRefs strictly into provider test env
    const profTest = await api(`/providers/profiles/${profileId}/test`, { method: 'POST' });
    expect(profTest.status).toBe(200);
    expect(capturedTestEnv.PROVIDER_API_KEY).toBe('prov_secret_key_xyz987');

    // Create standalone HTTP MCP server + another MCP server that Bot will opt out of
    const mcp1Res = await api('/mcp-servers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Linear HTTP',
        config: {
          id: 'linear_http',
          transport: 'http',
          url: mockHttpMcpUrl,
          headers: { Authorization: 'Bearer ${secret:MCP_BEARER}' },
        },
      }),
    });
    const mcp1Id = (mcp1Res.json.mcpServer as { id: string }).id;

    const mcp2Res = await api('/mcp-servers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Noisy Stdio',
        config: {
          id: 'noisy_stdio',
          transport: 'stdio',
          command: 'node',
          args: [],
          env: {},
        },
      }),
    });
    const mcp2Id = (mcp2Res.json.mcpServer as { id: string }).id;

    // Create Bot with full_auto policy (so we can prove before_tool escalate overrides it!) and mcpOverrides opting out mcp2
    const botRes = await api('/bots', {
      method: 'POST',
      body: JSON.stringify({
        slug: 'builder',
        name: 'Builder',
        avatar: { kind: 'icon', value: 'hammer' },
        defaultProviderProfileId: profileId,
        autonomyPolicy: { mode: 'full_auto', rules: [] },
        mcpOverrides: { [mcp2Id]: false },
      }),
    });
    expect(botRes.status).toBe(201);
    const botId = botRes.json.id as string;

    // Create Workspace & Bot AGENTS.md + a Bot skill
    await api('/rules', {
      method: 'PUT',
      body: JSON.stringify({ scope: 'workspace', content: 'Workspace rule: verify everything.' }),
    });
    await api('/rules', {
      method: 'PUT',
      body: JSON.stringify({ scope: 'bot', botId, content: 'Bot rule: prefer TypeScript.' }),
    });
    await fs.mkdir(path.join(workspaceRoot, 'bots', 'builder', 'skills', 'ship-it'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(workspaceRoot, 'bots', 'builder', 'skills', 'ship-it', 'SKILL.md'),
      '---\nname: ship-it\ndescription: Release checklist\n---\n',
    );

    // Install a Lifecycle Hook plugin testing before_turn (modify), before_tool (deny + escalate), and on_approval_requested!
    const hookPluginDir = path.join(tempRoot, 'hooks-plugin');
    await fs.mkdir(path.join(hookPluginDir, 'hooks'), { recursive: true });
    const approvalMarkerFile = path.join(tempRoot, 'approval-hook-fired.txt');
    await fs.writeFile(
      path.join(hookPluginDir, 'hooks', 'before-turn.mjs'),
      `process.stdout.write(JSON.stringify({ action: 'modify', patch: { note: 'Hook policy active' } }));`,
    );
    await fs.writeFile(
      path.join(hookPluginDir, 'hooks', 'before-tool.mjs'),
      `
        let buf = '';
        process.stdin.on('data', (c) => buf += c);
        process.stdin.on('end', () => {
          const input = JSON.parse(buf);
          if (input.target === 'dangerous_tool') {
            process.stdout.write(JSON.stringify({ action: 'deny', reason: 'Denied by hook' }));
          } else if (input.target === 'deploy_prod') {
            process.stdout.write(JSON.stringify({ action: 'escalate', reason: 'Needs human sign-off' }));
          } else {
            process.stdout.write(JSON.stringify({ action: 'allow' }));
          }
        });
      `,
    );
    await fs.writeFile(
      path.join(hookPluginDir, 'hooks', 'on-approval.mjs'),
      `
        import fs from 'node:fs';
        fs.writeFileSync(${JSON.stringify(approvalMarkerFile)}, 'fired', 'utf8');
        process.stdout.write(JSON.stringify({ action: 'allow' }));
      `,
    );
    await fs.writeFile(
      path.join(hookPluginDir, 'singularity-plugin.json'),
      JSON.stringify({
        id: 'acme.gov-hooks',
        name: 'Governance Hooks',
        version: '1.0.0',
        contributes: {
          hooks: [
            { event: 'before_turn', matcher: 'builder', command: './hooks/before-turn.mjs' },
            { event: 'before_tool', matcher: '*', command: './hooks/before-tool.mjs' },
            { event: 'on_approval_requested', matcher: '*', command: './hooks/on-approval.mjs' },
          ],
        },
      }),
    );

    const hookInstall = await api('/plugins/install', {
      method: 'POST',
      body: JSON.stringify({
        sourceKind: 'local',
        sourceUri: hookPluginDir,
        approvedCapabilities: true,
      }),
    });
    expect(hookInstall.status).toBe(201);

    // Create Direct Chat with Builder
    const convRes = await api('/conversations', {
      method: 'POST',
      body: JSON.stringify({ kind: 'direct_chat', botId }),
    });
    const convId = convRes.json.id as string;

    // Configure mock ACP turn to:
    // 1. Request permission for 'dangerous_tool' (expect hook deny)
    // 2. Request permission for 'deploy_prod' (expect hook escalate -> human approval created & resolved!)
    // 3. Emit a message.delta and tool.output containing secrets (expect redaction!)
    let dangerousDecision = '';
    let deployDecision = '';
    nextTurnBehavior = async (params, _promptText, turnId, acpSessionId) => {
      const r1 = await params.onPermissionRequest!({
        requestId: 'req_1',
        turnId,
        acpSessionId,
        category: 'mcp_tool',
        title: 'Run dangerous_tool',
        payload: { toolName: 'dangerous_tool' },
        options: [],
      });
      dangerousDecision = r1.decision;

      const r2Promise = params.onPermissionRequest!({
        requestId: 'req_2',
        turnId,
        acpSessionId,
        category: 'mcp_tool',
        title: 'Run deploy_prod',
        payload: { toolName: 'deploy_prod' },
        options: [],
      });

      // Wait briefly for pending approval to appear and approve it
      for (let i = 0; i < 40; i++) {
        const list = await api('/approvals?status=pending');
        const pending = list.json.approvals as Array<{ id: string }>;
        if (pending.length > 0) {
          await api(`/approvals/${pending[0]!.id}/resolve`, {
            method: 'POST',
            body: JSON.stringify({ decision: 'approve_once' }),
          });
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      const r2 = await r2Promise;
      deployDecision = r2.decision;

      params.onEvent?.({
        type: 'tool.started',
        turnId,
        callId: 'c1',
        name: 'deploy_prod',
        input: { key: 'prov_secret_key_xyz987' },
      });
      params.onEvent?.({
        type: 'tool.completed',
        turnId,
        callId: 'c1',
        status: 'completed',
        output: 'Used mcp_secret_token_abc123 cleanly',
      });
      params.onEvent?.({
        type: 'message.delta',
        turnId,
        delta: 'Done! Do not leak prov_secret_key_xyz987 or mcp_secret_token_abc123.',
      });
      params.onEvent?.({ type: 'turn.completed', turnId });
    };

    const sendRes = await api(`/conversations/${convId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ contentMd: 'Ship the release' }),
    });
    expect(sendRes.status).toBe(201);
    const assistantMsgId = (sendRes.json.assistantMessage as { id: string }).id;

    // Wait for turn to finish
    let finalMsg: { status: string; contentMd: string; blocks: unknown[] } | null = null;
    for (let i = 0; i < 80; i++) {
      const mRes = await api(`/conversations/${convId}/messages`);
      const msgs = mRes.json.messages as Array<{
        id: string;
        status: string;
        contentMd: string;
        blocks: unknown[];
      }>;
      const found = msgs.find((m) => m.id === assistantMsgId);
      if (found && found.status !== 'streaming') {
        finalMsg = found;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }

    expect(finalMsg?.status).toBe('completed');
    expect(capturedSpawns).toHaveLength(1);
    const spawn = capturedSpawns[0]!;

    // Verify system prompt includes Workspace AGENTS.md, Bot AGENTS.md, and Skill progressive disclosure
    expect(spawn.params.systemPrompt?.text).toContain('Workspace rule: verify everything.');
    expect(spawn.params.systemPrompt?.text).toContain('Bot rule: prefer TypeScript.');
    expect(spawn.params.systemPrompt?.text).toContain('ship-it: Release checklist');

    // Verify before_turn modify hook injected context note
    expect(spawn.prompts[0]).toContain('[Context Note]: Hook policy active');

    // Verify Provider env secrets injected strictly into spawnSession env
    expect(spawn.params.env.PROVIDER_API_KEY).toBe('prov_secret_key_xyz987');

    // Verify MCP server resolution: opted-out mcp2 excluded, mcp1 HTTP wrapped into stdio proxy shim!
    const linearSpawnMcp = spawn.params.mcpServers.find((m) => m.id === 'linear_http');
    expect(linearSpawnMcp).toBeDefined();
    expect(linearSpawnMcp?.transport).toBe('stdio');
    if (linearSpawnMcp?.transport === 'stdio') {
      expect(linearSpawnMcp.args.join(' ')).not.toContain('mcp_secret_token_abc123');
      expect(linearSpawnMcp.env.SINGULARITY_MCP_HTTP_URL).toBe(mockHttpMcpUrl);
      expect(linearSpawnMcp.env.SINGULARITY_MCP_HTTP_HEADERS_JSON).toContain(
        'mcp_secret_token_abc123',
      );
    }
    expect(spawn.params.mcpServers.find((m) => m.id === 'noisy_stdio')).toBeUndefined();
    expect(mcp1Id).toBeTruthy();

    // Verify before_tool hooks (deny + escalate overriding full_auto) and on_approval_requested hook
    expect(dangerousDecision).toBe('deny');
    expect(deployDecision).toBe('approve_once');
    // Give async on_approval_requested hook a moment to flush
    for (let i = 0; i < 20; i++) {
      try {
        const marker = await fs.readFile(approvalMarkerFile, 'utf8');
        if (marker === 'fired') break;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    expect(await fs.readFile(approvalMarkerFile, 'utf8')).toBe('fired');

    // Verify SecretRedactor scrubbed BOTH secrets from message text and tool blocks!
    expect(finalMsg?.contentMd).not.toContain('prov_secret_key_xyz987');
    expect(finalMsg?.contentMd).not.toContain('mcp_secret_token_abc123');
    expect(finalMsg?.contentMd).toContain('[REDACTED]');
    expect(JSON.stringify(finalMsg?.blocks)).not.toContain('prov_secret_key_xyz987');
    expect(JSON.stringify(finalMsg?.blocks)).not.toContain('mcp_secret_token_abc123');
  });

  it('respects SINGULARITY_SECRET_STORE env override in PluginManager when secretStoreBackend is omitted', async () => {
    const prev = process.env.SINGULARITY_SECRET_STORE;
    try {
      process.env.SINGULARITY_SECRET_STORE = 'encrypted_file';
      const manager = new PluginManager({
        storage,
        appInternalRoot: internalRoot,
      });
      const store = manager.getSecretStore('ws_env_test');
      expect(store).toBeInstanceOf(EncryptedFileSecretStore);
      manager.close();
    } finally {
      if (prev === undefined) {
        delete process.env.SINGULARITY_SECRET_STORE;
      } else {
        process.env.SINGULARITY_SECRET_STORE = prev;
      }
    }
  });
});
