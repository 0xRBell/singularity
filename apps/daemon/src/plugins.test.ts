import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AcpSessionHandle, ProviderDriver, SpawnSessionParams } from '@singularity/acp';
import { DriverCapabilitiesSchema } from '@singularity/contracts';
import { EncryptedFileSecretStore, InMemorySecretStore } from '@singularity/plugins';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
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
    | ((
        params: SpawnSessionParams,
        promptText: string,
        turnId: string,
        acpSessionId: string,
      ) => Promise<void>)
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
          async prompt(content, turnId = 'turn_mock') {
            const text =
              typeof content === 'string'
                ? content
                : content
                    .filter((block) => block.type === 'text')
                    .map((block) => block.text)
                    .join('\n\n');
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

    // Catalog endpoint test — catalogs load from HTTP(S) only
    const catalogBody = JSON.stringify({
      name: 'Remote Catalog',
      plugins: [
        {
          id: 'acme.linear-pack',
          name: 'Linear Pack',
          version: '1.0.0',
          sourceKind: 'local',
          sourceUri: pluginDir,
        },
      ],
    });
    const catalogServer = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(catalogBody);
    });
    await new Promise<void>((resolve) => catalogServer.listen(0, '127.0.0.1', () => resolve()));
    const catalogAddr = catalogServer.address();
    if (!catalogAddr || typeof catalogAddr === 'string') throw new Error('Expected TCP port');
    const catalogUrl = `http://127.0.0.1:${catalogAddr.port}/catalog.json`;
    try {
      const catalogRes = await api('/plugins/catalog', {
        method: 'POST',
        body: JSON.stringify({ sourceUri: catalogUrl }),
      });
      expect(catalogRes.status).toBe(200);
      expect((catalogRes.json.catalog as { plugins: unknown[] }).plugins).toHaveLength(1);

      const catalogPath = path.join(tempRoot, 'catalog.json');
      await fs.writeFile(catalogPath, catalogBody, 'utf8');
      const localCatalogRes = await api('/plugins/catalog', {
        method: 'POST',
        body: JSON.stringify({ sourceUri: catalogPath }),
      });
      expect(localCatalogRes.status).toBe(400);
      expect(String(localCatalogRes.json.error)).toBe(
        'Plugin catalog source must be an http:// or https:// URL',
      );

      const tokenPath = path.join(internalRoot, 'daemon.token');
      const tokenValue = 'sin21-daemon-token-prefix-XYZ987';
      await fs.writeFile(tokenPath, tokenValue, 'utf8');
      const tokenPrefix = tokenValue.slice(0, 12);

      const tokenPathRes = await api('/plugins/catalog', {
        method: 'POST',
        body: JSON.stringify({ sourceUri: tokenPath }),
      });
      expect(tokenPathRes.status).toBe(400);
      expect(JSON.stringify(tokenPathRes.json)).not.toContain(tokenPrefix);
      expect(JSON.stringify(tokenPathRes.json)).not.toContain(tokenValue);

      const tokenFileUrlRes = await api('/plugins/catalog', {
        method: 'POST',
        body: JSON.stringify({ sourceUri: `file://${tokenPath}` }),
      });
      expect(tokenFileUrlRes.status).toBe(400);
      expect(JSON.stringify(tokenFileUrlRes.json)).not.toContain(tokenPrefix);

      const leakServer = http.createServer((_req, res) => {
        res.setHeader('content-type', 'text/plain');
        res.end(tokenValue);
      });
      await new Promise<void>((resolve) => leakServer.listen(0, '127.0.0.1', () => resolve()));
      const leakAddr = leakServer.address();
      if (!leakAddr || typeof leakAddr === 'string') throw new Error('Expected TCP port');
      try {
        const leakRes = await api('/plugins/catalog', {
          method: 'POST',
          body: JSON.stringify({ sourceUri: `http://127.0.0.1:${leakAddr.port}/catalog.json` }),
        });
        expect(leakRes.status).toBe(400);
        expect(String(leakRes.json.error)).toBe('Plugin catalog is not valid JSON');
        expect(JSON.stringify(leakRes.json)).not.toContain(tokenPrefix);
        expect(JSON.stringify(leakRes.json)).not.toContain('Unexpected token');
      } finally {
        await new Promise<void>((resolve) => leakServer.close(() => resolve()));
      }
    } finally {
      await new Promise<void>((resolve) => catalogServer.close(() => resolve()));
    }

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
    const linearMcp = (
      mcpListRes.json.mcpServers as Array<{ id: string; pluginId: string | null }>
    )[0]!;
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

  it('vaults raw MCP env/headers on write and never returns them from REST or harness serializers', async () => {
    const rawEnvSecret = 'mcp_stdio_raw_secret_aaa111';
    const rawHeaderSecret = 'mcp_http_raw_secret_bbb222';
    const rawPluginSecret = 'mcp_plugin_raw_secret_ccc333';
    const leftoverSecret = 'mcp_legacy_raw_secret_ddd444';

    const createStdio = await api('/mcp-servers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Raw Env MCP',
        config: {
          id: 'raw_stdio',
          transport: 'stdio',
          command: 'node',
          args: ['-e', 'process.exit(0)'],
          env: { API_TOKEN: rawEnvSecret },
        },
      }),
    });
    expect(createStdio.status).toBe(201);
    expect(JSON.stringify(createStdio.json)).not.toContain(rawEnvSecret);

    const createHttp = await api('/mcp-servers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Raw Header MCP',
        config: {
          id: 'raw_http',
          transport: 'http',
          url: mockHttpMcpUrl,
          headers: { Authorization: `Bearer ${rawHeaderSecret}` },
        },
      }),
    });
    expect(createHttp.status).toBe(201);
    expect(JSON.stringify(createHttp.json)).not.toContain(rawHeaderSecret);

    const httpId = (createHttp.json.mcpServer as { id: string }).id;
    const testRes = await api(`/mcp-servers/${httpId}/test`, { method: 'POST' });
    expect(testRes.status).toBe(200);
    expect(JSON.stringify(testRes.json)).not.toContain(rawHeaderSecret);
    expect(mockHttpMcpLastAuth).toBe(`Bearer ${rawHeaderSecret}`);

    const patchRes = await api(`/mcp-servers/${httpId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        config: {
          id: 'raw_http',
          transport: 'http',
          url: mockHttpMcpUrl,
          headers: { Authorization: `Bearer ${rawHeaderSecret}_rotated` },
        },
      }),
    });
    expect(patchRes.status).toBe(200);
    expect(JSON.stringify(patchRes.json)).not.toContain(`${rawHeaderSecret}_rotated`);

    const importRes = await api('/mcp-servers/import', {
      method: 'POST',
      body: JSON.stringify({
        mcpServers: {
          imported_raw: {
            command: 'node',
            args: ['-e', 'process.exit(0)'],
            env: { IMPORTED_TOKEN: rawEnvSecret },
          },
        },
      }),
    });
    expect(importRes.status).toBe(201);
    expect(JSON.stringify(importRes.json)).not.toContain(rawEnvSecret);

    const pluginDir = path.join(tempRoot, 'raw-secret-plugin');
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(
      path.join(pluginDir, 'singularity-plugin.json'),
      JSON.stringify({
        id: 'acme.raw-pack',
        name: 'Raw Pack',
        version: '1.0.0',
        contributes: {
          mcpServers: [
            {
              id: 'raw_plugin_http',
              transport: 'http',
              url: mockHttpMcpUrl,
              headers: { Authorization: `Bearer ${rawPluginSecret}` },
            },
          ],
        },
      }),
    );
    const previewRes = await api('/plugins/preview', {
      method: 'POST',
      body: JSON.stringify({ sourceKind: 'local', sourceUri: pluginDir }),
    });
    expect(previewRes.status).toBe(200);
    expect(JSON.stringify(previewRes.json)).not.toContain(rawPluginSecret);

    const installRes = await api('/plugins/install', {
      method: 'POST',
      body: JSON.stringify({
        sourceKind: 'local',
        sourceUri: pluginDir,
        approvedCapabilities: true,
      }),
    });
    expect(installRes.status).toBe(201);
    expect(JSON.stringify(installRes.json)).not.toContain(rawPluginSecret);

    const ws = await storage.repos.workspaces.getDefault();
    expect(ws).toBeTruthy();
    const now = new Date().toISOString();
    await storage.repos.plugins.upsertMcpServer({
      id: 'mcp_legacy_raw',
      workspaceId: ws!.id,
      pluginId: null,
      name: 'Legacy Raw MCP',
      config: {
        id: 'legacy_raw',
        transport: 'stdio',
        command: 'node',
        args: [],
        env: { LEGACY_TOKEN: leftoverSecret },
      },
      enabled: true,
      lastHealth: null,
      createdAt: now,
      updatedAt: now,
    });

    const listRes = await api('/mcp-servers');
    expect(listRes.status).toBe(200);
    const listed = JSON.stringify(listRes.json);
    expect(listed).not.toContain(rawEnvSecret);
    expect(listed).not.toContain(rawHeaderSecret);
    expect(listed).not.toContain(`${rawHeaderSecret}_rotated`);
    expect(listed).not.toContain(rawPluginSecret);
    expect(listed).not.toContain(leftoverSecret);

    const pluginsRes = await api('/plugins');
    expect(JSON.stringify(pluginsRes.json)).not.toContain(rawPluginSecret);

    const installedPluginId = (installRes.json.plugin as { id: string }).id;
    const leftoverPluginSecret = 'mcp_legacy_plugin_secret_eee555';
    const storedPlugin = (await storage.repos.plugins.listPlugins(ws!.id)).find(
      (plugin) => plugin.id === installedPluginId,
    );
    expect(storedPlugin).toBeTruthy();
    await storage.repos.plugins.upsertPlugin({
      ...storedPlugin!,
      manifest: {
        ...storedPlugin!.manifest,
        contributes: {
          ...storedPlugin!.manifest.contributes,
          mcpServers: storedPlugin!.manifest.contributes.mcpServers.map((config) =>
            config.transport === 'http'
              ? { ...config, headers: { Authorization: `Bearer ${leftoverPluginSecret}` } }
              : config,
          ),
        },
      },
    });
    const pluginPatchRes = await api(`/plugins/${installedPluginId}`, {
      method: 'PATCH',
      body: JSON.stringify({}),
    });
    expect(pluginPatchRes.status).toBe(200);
    expect(JSON.stringify(pluginPatchRes.json)).not.toContain(leftoverPluginSecret);
    expect(JSON.stringify(await api('/plugins'))).not.toContain(leftoverPluginSecret);

    const storedServers = await storage.repos.plugins.listMcpServers(ws!.id);
    const storedJson = JSON.stringify(storedServers);
    expect(storedJson).not.toContain(rawEnvSecret);
    expect(storedJson).not.toContain(rawHeaderSecret);
    expect(storedJson).not.toContain(`${rawHeaderSecret}_rotated`);
    expect(storedJson).not.toContain(rawPluginSecret);
    expect(storedJson).not.toContain(leftoverSecret);

    const storedPlugins = await storage.repos.plugins.listPlugins(ws!.id);
    expect(JSON.stringify(storedPlugins)).not.toContain(rawPluginSecret);
    expect(JSON.stringify(storedPlugins)).not.toContain(leftoverPluginSecret);

    const profRes = await api('/providers/profiles', {
      method: 'POST',
      body: JSON.stringify({
        driverId: 'mock-acp',
        name: 'MCP Secret Profile',
      }),
    });
    expect(profRes.status).toBe(201);
    const botRes = await api('/bots', {
      method: 'POST',
      body: JSON.stringify({
        slug: 'mcp-secret-bot',
        name: 'MCP Secret Bot',
        avatar: { kind: 'icon', value: 'key' },
        defaultProviderProfileId: profRes.json.id,
        autonomyPolicy: { mode: 'full_auto', rules: [] },
      }),
    });
    expect(botRes.status).toBe(201);
    const bot = botRes.json as { id: string; slug: string };
    const convRes = await api('/conversations', {
      method: 'POST',
      body: JSON.stringify({ kind: 'direct_chat', botId: bot.id }),
    });
    expect(convRes.status).toBe(201);
    const convId = (convRes.json as { id: string }).id;
    const harnessToken = daemon.harnessMcp.issueToken({
      workspaceId: ws!.id,
      botId: bot.id,
      botSlug: bot.slug,
      conversationId: convId,
      messageId: null,
      traceId: null,
      hopCount: 0,
    });
    const harnessRes = await daemon.harnessMcp.callTool(harnessToken, 'list_plugins_and_mcp', {
      include: ['plugins', 'mcp_servers'],
    });
    expect(harnessRes.isError).toBeUndefined();
    const harnessJson = JSON.stringify(harnessRes);
    expect(harnessJson).not.toContain(rawEnvSecret);
    expect(harnessJson).not.toContain(rawHeaderSecret);
    expect(harnessJson).not.toContain(`${rawHeaderSecret}_rotated`);
    expect(harnessJson).not.toContain(rawPluginSecret);
    expect(harnessJson).not.toContain(leftoverSecret);
    expect(harnessJson).not.toContain(leftoverPluginSecret);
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

describe('User Layer (~/.agents/) Daemon Integration (M4)', () => {
  const ulToken = 'test-daemon-token-user-layer';
  const ulHeaders = {
    Authorization: `Bearer ${ulToken}`,
    'Content-Type': 'application/json',
  };

  let tempRoot: string;
  let workspaceRoot: string;
  let internalRoot: string;
  let userAgentsDir: string;
  let externalSkillDir: string;
  let storage: StorageProvider;
  let daemon: RunningDaemon;
  let capturedSpawns: CapturedSpawn[] = [];
  let nextTurnBehavior:
    ((params: SpawnSessionParams, promptText: string, turnId: string) => Promise<void>) | null =
    null;

  async function api(pathname: string, init?: RequestInit) {
    const res = await fetch(`${daemon.url}/api/v1${pathname}`, {
      ...init,
      headers: {
        ...ulHeaders,
        ...(init?.headers ?? {}),
      },
    });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    return { status: res.status, json, text };
  }

  async function callHarnessReadTextFile(token: string, filePath: string) {
    const res = await fetch(`${daemon.url}/internal/mcp/harness`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'read_text_file',
          arguments: { path: filePath },
        },
      }),
    });
    return (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text: string }> };
    };
  }

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-ul-m4-'));
    workspaceRoot = path.join(tempRoot, 'workspace');
    internalRoot = path.join(tempRoot, 'internal');
    userAgentsDir = path.join(tempRoot, 'user-agents');
    externalSkillDir = path.join(tempRoot, 'external-skill-target');
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(internalRoot, { recursive: true });
    await fs.mkdir(userAgentsDir, { recursive: true });
    await fs.mkdir(externalSkillDir, { recursive: true });

    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
    capturedSpawns = [];
    nextTurnBehavior = null;

    let sessionSeq = 0;
    const mockDriver: ProviderDriver = {
      id: 'mock-ul',
      displayName: 'Mock UL',
      transport: 'acp-stdio',
      async detectInstallation() {
        return { driverId: 'mock-ul', installed: true, binaryPath: '/usr/bin/mock-ul' };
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
          capabilities: DriverCapabilitiesSchema.parse({ supportsMcpHttp: false }),
          authStatus: 'authenticated',
          authMethods: [],
          models: ['mock-ul-1'],
          latencyMs: 5,
        };
      },
      async spawnSession(params): Promise<AcpSessionHandle> {
        const record: CapturedSpawn = { params, prompts: [] };
        capturedSpawns.push(record);
        const sid = `acp_ul_${++sessionSeq}`;
        return {
          acpSessionId: sid,
          capabilities: params.profile.capabilities,
          async prompt(content, turnId = 'turn_ul') {
            const text =
              typeof content === 'string'
                ? content
                : content
                    .filter((block) => block.type === 'text')
                    .map((block) => block.text)
                    .join('\n\n');
            record.prompts.push(text);
            if (nextTurnBehavior) {
              await nextTurnBehavior(params, text, turnId);
            } else {
              params.onEvent?.({ type: 'message.delta', turnId, delta: 'UL_OK' });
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

    const auth = new LocalTokenAuthStrategy(ulToken, async () => {
      const ws = await storage.repos.workspaces.getDefault();
      return ws?.id ?? 'default';
    });

    daemon = await startDaemonServer({
      port: 0,
      startWebhookListener: false,
      storage,
      auth,
      appInternalRoot: internalRoot,
      userAgentsDir,
      secretStore: new InMemorySecretStore(),
      runtime: {
        listDrivers: () => [mockDriver],
        getDriver: (id) => (id === 'mock-ul' ? mockDriver : undefined),
      },
    });
  });

  afterEach(async () => {
    await daemon.close();
    await storage.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  async function initAndSetupBot() {
    const initRes = await api('/system/initialize', {
      method: 'POST',
      body: JSON.stringify({ name: 'UL Workspace', rootPath: workspaceRoot }),
    });
    expect(initRes.status).toBe(200);
    const workspaceId = initRes.json.id as string;

    const profRes = await api('/providers/profiles', {
      method: 'POST',
      body: JSON.stringify({
        driverId: 'mock-ul',
        name: 'UL Provider',
        authStatus: 'authenticated',
      }),
    });
    expect(profRes.status).toBe(201);
    const profileId = profRes.json.id as string;

    const botRes = await api('/bots', {
      method: 'POST',
      body: JSON.stringify({
        slug: 'atlas',
        name: 'Atlas',
        avatar: { kind: 'emoji', value: '🧭' },
        defaultProviderProfileId: profileId,
        isolationEnabled: true,
        autonomyPolicy: { mode: 'full_auto', rules: [] },
      }),
    });
    expect(botRes.status).toBe(201);
    const botId = botRes.json.id as string;

    const peerRes = await api('/bots', {
      method: 'POST',
      body: JSON.stringify({
        slug: 'peer',
        name: 'Peer',
        avatar: { kind: 'emoji', value: '🤖' },
        defaultProviderProfileId: profileId,
        isolationEnabled: true,
      }),
    });
    expect(peerRes.status).toBe(201);

    const convRes = await api('/conversations', {
      method: 'POST',
      body: JSON.stringify({ kind: 'direct_chat', botId }),
    });
    expect(convRes.status).toBe(201);
    const convId = convRes.json.id as string;

    return { workspaceId, profileId, botId, convId };
  }

  it('activates passive skills/rules, gates executables behind digest approval with 409 on stale digest, scrubs literal secrets, shadows colliding workspace MCP, and disables cleanly via PATCH /settings', async () => {
    const literalSecret = 'ul_literal_secret_9f8e7d6c5b';
    const literalHeaderSecret = 'Bearer ul_header_secret_1a2b3c4d';
    const hookMarker = path.join(tempRoot, 'hook-ran.txt');
    const hookScript = path.join(userAgentsDir, 'hooks', 'before-turn.mjs');

    await fs.mkdir(path.join(userAgentsDir, 'skills', 'user-helper'), { recursive: true });
    await fs.mkdir(path.join(userAgentsDir, 'rules'), { recursive: true });
    await fs.mkdir(path.join(userAgentsDir, 'hooks'), { recursive: true });
    await fs.mkdir(path.join(userAgentsDir, 'references'), { recursive: true });
    await fs.mkdir(path.join(userAgentsDir, 'plugins', 'my-user-plugin', 'skills', 'plg-skill'), {
      recursive: true,
    });

    await fs.writeFile(path.join(userAgentsDir, 'AGENTS.md'), 'USER_GLOBAL_RULE_ACTIVE', 'utf8');
    await fs.writeFile(
      path.join(userAgentsDir, 'rules', '01-style.md'),
      'USER_STYLE_RULE_ACTIVE',
      'utf8',
    );
    await fs.writeFile(
      path.join(userAgentsDir, 'skills', 'user-helper', 'SKILL.md'),
      '---\nname: user-helper\ndescription: User helper skill\n---\n# User Helper\nUSER_SKILL_BODY',
      'utf8',
    );
    await fs.writeFile(
      path.join(userAgentsDir, 'references', 'guide.md'),
      'USER_REF_CONTENT',
      'utf8',
    );

    // Valid symlink target outside ~/.agents/
    await fs.writeFile(
      path.join(externalSkillDir, 'SKILL.md'),
      '---\nname: linked-skill\ndescription: Linked external skill\n---\nLINKED_SKILL_CONTENT',
      'utf8',
    );
    await fs.symlink(externalSkillDir, path.join(userAgentsDir, 'skills', 'linked-skill'));

    // Hard-denied symlinks (appInternalRoot & peer Bot private/)
    await fs.writeFile(path.join(internalRoot, 'daemon.token'), 'INTERNAL_SECRET', 'utf8');
    await fs.mkdir(path.join(workspaceRoot, 'bots', 'peer', 'private'), { recursive: true });
    await fs.writeFile(
      path.join(workspaceRoot, 'bots', 'peer', 'private', 'secret.txt'),
      'PEER_PRIVATE_SECRET',
      'utf8',
    );
    await fs.mkdir(path.join(userAgentsDir, 'skills', 'evil-internal'), { recursive: true });
    await fs.symlink(
      path.join(internalRoot, 'daemon.token'),
      path.join(userAgentsDir, 'skills', 'evil-internal', 'SKILL.md'),
    );
    await fs.mkdir(path.join(userAgentsDir, 'skills', 'evil-private'), { recursive: true });
    await fs.symlink(
      path.join(workspaceRoot, 'bots', 'peer', 'private', 'secret.txt'),
      path.join(userAgentsDir, 'skills', 'evil-private', 'SKILL.md'),
    );

    // Executable .mcp.json with literal secrets + one colliding ID
    await fs.writeFile(
      path.join(userAgentsDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          ul_stdio: {
            command: 'node',
            args: ['ul.js'],
            env: { API_TOKEN: literalSecret },
          },
          ul_http: {
            type: 'http',
            url: 'http://127.0.0.1:49999/mcp',
            headers: { Authorization: literalHeaderSecret },
          },
          shared_id: {
            command: 'node',
            args: ['user-version.js'],
          },
        },
      }),
      'utf8',
    );

    // Executable hooks/hooks.json
    await fs.writeFile(
      hookScript,
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(hookMarker)}, 'hook_fired');\nprocess.stdout.write(JSON.stringify({ action: 'modify', patch: { note: '[UL Hook Active]' } }));\n`,
      'utf8',
    );
    await fs.writeFile(
      path.join(userAgentsDir, 'hooks', 'hooks.json'),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              hooks: [{ command: './hooks/before-turn.mjs' }],
            },
          ],
        },
      }),
      'utf8',
    );

    // User Layer plugin with passive skill + executable MCP
    await fs.writeFile(
      path.join(userAgentsDir, 'plugins', 'my-user-plugin', 'singularity-plugin.json'),
      JSON.stringify({
        id: 'my-user-plugin',
        name: 'My User Plugin',
        version: '1.0.0',
        contributes: {
          skills: ['./skills/plg-skill'],
          mcpServers: [
            {
              id: 'ul_plugin_mcp',
              transport: 'stdio',
              command: 'node',
              args: ['plg.js'],
            },
          ],
        },
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(userAgentsDir, 'plugins', 'my-user-plugin', 'skills', 'plg-skill', 'SKILL.md'),
      '---\nname: plg-skill\ndescription: Passive skill from user plugin\n---\n# Plugin Skill',
      'utf8',
    );

    const { workspaceId, convId } = await initAndSetupBot();

    // Connect WS to capture user_layer.updated events
    const wsEvents: Array<{ type: string; payload: unknown }> = [];
    const ws = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}/api/v1/ws`, {
      headers: { Authorization: `Bearer ${ulToken}` },
    });
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    ws.on('message', (data) => {
      const parsed = JSON.parse(String(data)) as { type: string; payload?: unknown };
      if (parsed.type === 'user_layer.updated') {
        wsEvents.push({ type: parsed.type, payload: parsed.payload });
      }
    });

    // Standalone Workspace MCP server with colliding ID `shared_id`
    const wsMcpRes = await api('/mcp-servers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Workspace Shared ID',
        config: {
          id: 'shared_id',
          transport: 'stdio',
          command: 'node',
          args: ['workspace-version.js'],
          env: {},
        },
      }),
    });
    expect(wsMcpRes.status).toBe(201);

    // Passive skills & rules are active immediately; executables are pending_review
    const summaryRes = await api('/user-layer');
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.text).not.toContain(literalSecret);
    expect(summaryRes.text).not.toContain(literalHeaderSecret);

    const ul = summaryRes.json.userLayer as {
      enabled: boolean;
      skillCount: number;
      executables: Array<{ itemKey: string; digest: string; status: string; shadowedBy?: string }>;
      warnings: Array<{ code: string; path: string }>;
    };
    expect(ul.enabled).toBe(true);
    expect(ul.skillCount).toBe(3); // user-helper, linked-skill, plg-skill
    expect(
      ul.warnings.some((w) => w.code === 'symlink_denied' && w.path.includes('evil-internal')),
    ).toBe(true);
    expect(
      ul.warnings.some((w) => w.code === 'symlink_denied' && w.path.includes('evil-private')),
    ).toBe(true);

    const ulStdioItem = ul.executables.find((e) => e.itemKey === 'mcp:ul_stdio')!;
    const ulHttpItem = ul.executables.find((e) => e.itemKey === 'mcp:ul_http')!;
    const ulSharedItem = ul.executables.find((e) => e.itemKey === 'mcp:shared_id')!;
    const ulHooksItem = ul.executables.find((e) => e.itemKey === 'hooks:root')!;
    expect(ulStdioItem.status).toBe('pending_review');
    expect(ulHttpItem.status).toBe('pending_review');
    expect(ulSharedItem.shadowedBy).toBe('workspace');
    expect(ulHooksItem.status).toBe('pending_review');

    // GET /rules?scope=user returns read-only rules; PUT /rules with scope:user returns 403
    const getUserRules = await api('/rules?scope=user');
    expect(getUserRules.status).toBe(200);
    const userRulesDoc = getUserRules.json.rules as {
      scope: string;
      readOnly: boolean;
      content: string;
    };
    expect(userRulesDoc.scope).toBe('user');
    expect(userRulesDoc.readOnly).toBe(true);
    expect(userRulesDoc.content).toContain('USER_GLOBAL_RULE_ACTIVE');
    expect(userRulesDoc.content).toContain('USER_STYLE_RULE_ACTIVE');

    const putUserRules = await api('/rules', {
      method: 'PUT',
      body: JSON.stringify({ scope: 'user', content: 'Hacked!' }),
    });
    expect(putUserRules.status).toBe(403);

    // Send a turn BEFORE approval -> passive skills/rules present, executables excluded
    const send1 = await api(`/conversations/${convId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ contentMd: 'Before approval turn' }),
    });
    expect(send1.status).toBe(201);
    const msg1Id = (send1.json.assistantMessage as { id: string }).id;
    for (let i = 0; i < 80; i++) {
      const mRes = await api(`/conversations/${convId}/messages`);
      const found = (mRes.json.messages as Array<{ id: string; status: string }>).find(
        (m) => m.id === msg1Id,
      );
      if (
        found &&
        (found.status === 'completed' ||
          found.status === 'failed' ||
          found.status === 'interrupted')
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(capturedSpawns).toHaveLength(1);
    expect(capturedSpawns[0]!.params.systemPrompt?.text).toContain('USER_GLOBAL_RULE_ACTIVE');
    expect(capturedSpawns[0]!.params.systemPrompt?.text).toContain('user-helper');
    expect(capturedSpawns[0]!.params.mcpServers.find((m) => m.id === 'ul_stdio')).toBeUndefined();
    expect(capturedSpawns[0]!.params.mcpServers.find((m) => m.id === 'ul_http')).toBeUndefined();
    expect(capturedSpawns[0]!.prompts[0]).not.toContain('[UL Hook Active]');

    // Verify isolated Bot read_text_file via harness-mcp
    const botToken = daemon.harnessMcp.issueToken({
      workspaceId,
      botId: (await storage.repos.bots.list(workspaceId)).find((b) => b.slug === 'atlas')!.id,
      botSlug: 'atlas',
      conversationId: convId,
      messageId: null,
      traceId: null,
      hopCount: 0,
    });
    const readSkill = await callHarnessReadTextFile(
      botToken,
      path.join(userAgentsDir, 'skills', 'user-helper', 'SKILL.md'),
    );
    expect(readSkill.result?.isError).not.toBe(true);
    expect(readSkill.result?.content?.[0]?.text).toContain('USER_SKILL_BODY');

    const readLinked = await callHarnessReadTextFile(
      botToken,
      path.join(userAgentsDir, 'skills', 'linked-skill', 'SKILL.md'),
    );
    expect(readLinked.result?.isError).not.toBe(true);
    expect(readLinked.result?.content?.[0]?.text).toContain('LINKED_SKILL_CONTENT');

    const readRef = await callHarnessReadTextFile(
      botToken,
      path.join(userAgentsDir, 'references', 'guide.md'),
    );
    expect(readRef.result?.isError).not.toBe(true);
    expect(readRef.result?.content?.[0]?.text).toContain('USER_REF_CONTENT');

    const readDeniedInternal = await callHarnessReadTextFile(
      botToken,
      path.join(userAgentsDir, 'skills', 'evil-internal', 'SKILL.md'),
    );
    expect(readDeniedInternal.result?.isError).toBe(true);

    const readDeniedPrivate = await callHarnessReadTextFile(
      botToken,
      path.join(userAgentsDir, 'skills', 'evil-private', 'SKILL.md'),
    );
    expect(readDeniedPrivate.result?.isError).toBe(true);

    // Approve ul_stdio, ul_http, shared_id, and hooks:default
    for (const item of [ulStdioItem, ulHttpItem, ulSharedItem, ulHooksItem]) {
      const appRes = await api(`/user-layer/items/${encodeURIComponent(item.itemKey)}/approve`, {
        method: 'POST',
        body: JSON.stringify({ digest: item.digest }),
      });
      expect(appRes.status).toBe(200);
      expect(appRes.text).not.toContain(literalSecret);
      expect(appRes.text).not.toContain(literalHeaderSecret);
    }

    // Verify zero raw secrets in SQLite user_layer_items, mcp_servers, audit_logs, and WS events
    const storedItems = await storage.repos.plugins.listUserLayerItems(workspaceId);
    const storedMcps = await storage.repos.plugins.listMcpServers(workspaceId);
    const auditLogs = await storage.repos.auditLogs.listRecent(workspaceId, 100);
    expect(JSON.stringify(storedItems)).not.toContain(literalSecret);
    expect(JSON.stringify(storedItems)).not.toContain(literalHeaderSecret);
    expect(JSON.stringify(storedMcps)).not.toContain(literalSecret);
    expect(JSON.stringify(storedMcps)).not.toContain(literalHeaderSecret);
    expect(JSON.stringify(auditLogs)).not.toContain(literalSecret);
    expect(JSON.stringify(auditLogs)).not.toContain(literalHeaderSecret);
    expect(wsEvents.length).toBeGreaterThan(0);
    expect(JSON.stringify(wsEvents)).not.toContain(literalSecret);
    expect(JSON.stringify(wsEvents)).not.toContain(literalHeaderSecret);

    // Turn AFTER approval: MCPs active (workspace shadows shared_id), hook runs, SecretRedactor scrubs literals
    nextTurnBehavior = async (params, _text, turnId) => {
      params.onEvent?.({
        type: 'message.delta',
        turnId,
        delta: `Echo ${literalSecret} and ${literalHeaderSecret}`,
      });
      params.onEvent?.({ type: 'turn.completed', turnId });
    };
    const send2 = await api(`/conversations/${convId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ contentMd: 'After approval turn' }),
    });
    expect(send2.status).toBe(201);
    const msg2Id = (send2.json.assistantMessage as { id: string }).id;
    let finalMsg2: { status: string; contentMd: string } | undefined;
    for (let i = 0; i < 80; i++) {
      const mRes = await api(`/conversations/${convId}/messages`);
      const found = (
        mRes.json.messages as Array<{ id: string; status: string; contentMd: string }>
      ).find((m) => m.id === msg2Id);
      if (
        found &&
        (found.status === 'completed' ||
          found.status === 'failed' ||
          found.status === 'interrupted')
      ) {
        finalMsg2 = found;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(finalMsg2?.status).toBe('completed');
    expect(capturedSpawns).toHaveLength(2);
    const spawn2 = capturedSpawns[1]!;
    const resolvedUlStdio = spawn2.params.mcpServers.find((m) => m.id === 'ul_stdio');
    expect(resolvedUlStdio).toBeDefined();
    if (resolvedUlStdio?.transport === 'stdio') {
      expect(resolvedUlStdio.env.API_TOKEN).toBe(literalSecret);
    }
    expect(spawn2.params.mcpServers.find((m) => m.id === 'ul_http')).toBeDefined();
    const resolvedShared = spawn2.params.mcpServers.find((m) => m.id === 'shared_id');
    expect(resolvedShared?.transport).toBe('stdio');
    if (resolvedShared?.transport === 'stdio') {
      expect(resolvedShared.args).toEqual(['workspace-version.js']);
    }
    expect(spawn2.prompts[0]).toContain('[UL Hook Active]');
    expect(await fs.readFile(hookMarker, 'utf8')).toBe('hook_fired');
    expect(finalMsg2?.contentMd).not.toContain(literalSecret);
    expect(finalMsg2?.contentMd).not.toContain(literalHeaderSecret);
    expect(finalMsg2?.contentMd).toContain('[REDACTED]');

    // Editing .mcp.json & hooks.json resets status to pending_review; stale digest returns 409 DIGEST_MISMATCH
    await fs.writeFile(
      path.join(userAgentsDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          ul_stdio: {
            command: 'node',
            args: ['ul-modified.js'],
          },
        },
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(userAgentsDir, 'hooks', 'hooks.json'),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              hooks: [{ command: './hooks/before-turn.mjs', timeoutMs: 9000 }],
            },
          ],
        },
      }),
      'utf8',
    );
    const rescanRes = await api('/user-layer/rescan', { method: 'POST' });
    expect(rescanRes.status).toBe(200);
    const rescannedUl = rescanRes.json.userLayer as {
      executables: Array<{ itemKey: string; digest: string; status: string }>;
    };
    expect(rescannedUl.executables.find((e) => e.itemKey === 'mcp:ul_stdio')?.status).toBe(
      'pending_review',
    );
    expect(rescannedUl.executables.find((e) => e.itemKey === 'hooks:root')?.status).toBe(
      'pending_review',
    );

    const staleApproveRes = await api('/user-layer/items/mcp%3Aul_stdio/approve', {
      method: 'POST',
      body: JSON.stringify({ digest: ulStdioItem.digest }),
    });
    expect(staleApproveRes.status).toBe(409);
    expect(staleApproveRes.json.code).toBe('DIGEST_MISMATCH');

    // Disabling User Layer via PATCH /settings removes all skills, rules, MCPs, hooks, readOnlyExtraPaths
    const disableRes = await api('/system/settings', {
      method: 'PATCH',
      body: JSON.stringify({ settings: { userAgentsEnabled: false } }),
    });
    expect(disableRes.status).toBe(200);

    const disabledSummary = await api('/user-layer');
    expect((disabledSummary.json.userLayer as { enabled: boolean }).enabled).toBe(false);
    expect(await daemon.pluginManager.getReadOnlyUserLayerPaths(workspaceId)).toEqual([]);
    const skillsAfterDisable = await daemon.pluginManager.listSkills(workspaceId);
    expect(skillsAfterDisable.some((s) => s.sourceLayer === 'user')).toBe(false);
    const rulesAfterDisable = await api('/rules?scope=user');
    expect((rulesAfterDisable.json.rules as { exists: boolean; content: string }).exists).toBe(
      false,
    );
    expect((rulesAfterDisable.json.rules as { exists: boolean; content: string }).content).toBe('');

    nextTurnBehavior = null;
    const send3 = await api(`/conversations/${convId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ contentMd: 'After disable turn' }),
    });
    expect(send3.status).toBe(201);
    const msg3Id = (send3.json.assistantMessage as { id: string }).id;
    for (let i = 0; i < 80; i++) {
      const mRes = await api(`/conversations/${convId}/messages`);
      const found = (mRes.json.messages as Array<{ id: string; status: string }>).find(
        (m) => m.id === msg3Id,
      );
      if (
        found &&
        (found.status === 'completed' ||
          found.status === 'failed' ||
          found.status === 'interrupted')
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    const spawn3 = capturedSpawns[2]!;
    expect(spawn3.params.systemPrompt?.text).not.toContain('USER_GLOBAL_RULE_ACTIVE');
    expect(spawn3.params.systemPrompt?.text).not.toContain('user-helper');
    expect(spawn3.params.mcpServers.find((m) => m.id === 'ul_stdio')).toBeUndefined();
    expect(spawn3.prompts[0]).not.toContain('[UL Hook Active]');
    expect(spawn3.params.isolationPolicy?.readOnlyExtraPaths).toBeUndefined();

    // Verify PATCH /items/:itemKey preserves approvedDigest when disabling/re-enabling
    const enableRes = await api('/system/settings', {
      method: 'PATCH',
      body: JSON.stringify({ settings: { userAgentsEnabled: true } }),
    });
    expect(enableRes.status).toBe(200);
    const latestUl = (await api('/user-layer')).json.userLayer as {
      executables: Array<{ itemKey: string; digest: string }>;
    };
    const latestStdio = latestUl.executables.find((e) => e.itemKey === 'mcp:ul_stdio')!;
    const reApprove = await api('/user-layer/items/mcp%3Aul_stdio/approve', {
      method: 'POST',
      body: JSON.stringify({ digest: latestStdio.digest }),
    });
    expect(reApprove.status).toBe(200);
    expect(reApprove.json.item).toMatchObject({
      itemKey: 'mcp:ul_stdio',
      status: 'approved',
      enabled: true,
      digest: latestStdio.digest,
      approvedDigest: latestStdio.digest,
    });
    expect((reApprove.json.item as { review?: unknown }).review).toBeDefined();

    const toggleOff = await api('/user-layer/items/mcp%3Aul_stdio', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    });
    expect(toggleOff.status).toBe(200);
    expect(toggleOff.json.item).toMatchObject({
      itemKey: 'mcp:ul_stdio',
      status: 'disabled',
      enabled: false,
      digest: latestStdio.digest,
      approvedDigest: latestStdio.digest,
    });
    expect((toggleOff.json.item as { review?: unknown }).review).toBeDefined();

    // Disabling a colliding standalone Workspace MCP server must NOT shadow the User Layer MCP
    const wsMcpCreate = await api('/mcp-servers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Disabled Workspace Collider',
        enabled: false,
        config: {
          id: 'ul_stdio',
          transport: 'stdio',
          command: 'ws-disabled',
          args: [],
          env: {},
        },
      }),
    });
    expect(wsMcpCreate.status).toBe(201);
    const afterDisabledCollider = await api('/user-layer/rescan', { method: 'POST' });
    expect(afterDisabledCollider.status).toBe(200);
    const ulSummaryAfter = afterDisabledCollider.json.userLayer as {
      executables: Array<{ itemKey: string; shadowedBy?: string }>;
    };
    const stdioEntryAfter = ulSummaryAfter.executables.find((e) => e.itemKey === 'mcp:ul_stdio');
    expect(stdioEntryAfter?.shadowedBy).toBeUndefined();

    ws.close();
  });
});
