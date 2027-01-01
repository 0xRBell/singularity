import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { McpServerRecord, PluginRecord, UserLayerItemRecord } from '@singularity/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { HookRunner, assertHookWithinPluginRoot } from './hooks.js';
import {
  LocalPluginWatcher,
  cleanupInstalledPluginFiles,
  installPluginSource,
  loadPluginCatalog,
  pluginCatalogErrorMessage,
  previewPluginSource,
  updateGitPlugin,
} from './installer.js';
import { buildCapabilityReview, loadPluginFromDirectory, parseMcpJsonSnippet } from './loader.js';
import { buildMcpProbeEnv, probeMcpServer, resolveBotMcpServers } from './mcp.js';
import {
  mcpSecretRef,
  redactMcpServerConfigSecrets,
  vaultMcpServerConfigSecrets,
} from './mcp-secrets.js';
import { readRulesDocument, resolveRulesPath, writeRulesDocument } from './rules.js';
import { InMemorySecretStore, SecretRedactor } from './secrets.js';
import { discoverSkills, parseRulesFrontmatter, parseSkillFrontmatter } from './skills.js';
import {
  USER_LAYER_RULES_MAX_BYTES,
  computeExecutableDigest,
  readUserRulesDocument,
  scanUserLayer,
} from './user-layer.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

async function makeTempDir(prefix = 'singularity-plugins-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function serveCatalogBody(body: string): Promise<string> {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(body);
  });
  activeServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port');
  return `http://127.0.0.1:${address.port}/catalog.json`;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('@singularity/plugins loader, capability review & installer', () => {
  it('loads native singularity-plugin.json and computes CapabilityReview', async () => {
    const dir = await makeTempDir();
    await fs.writeFile(
      path.join(dir, 'singularity-plugin.json'),
      JSON.stringify(
        {
          id: 'acme.github',
          name: 'GitHub Workbench',
          version: '1.2.0',
          description: 'GitHub tools and review skills',
          secrets: [
            {
              key: 'GITHUB_TOKEN',
              label: 'GitHub Token',
              required: true,
            },
          ],
          contributes: {
            mcpServers: [
              {
                id: 'github',
                transport: 'stdio',
                command: 'npx',
                args: ['-y', '@modelcontextprotocol/server-github'],
                env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${secret:GITHUB_TOKEN}' },
              },
            ],
            skills: ['./skills/pr-review'],
            hooks: [
              {
                event: 'before_tool',
                matcher: 'github__*',
                command: './hooks/check.mjs',
              },
            ],
            connectors: [{ id: 'github-events', entry: './conn.mjs' }],
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    await fs.writeFile(path.join(dir, 'AGENTS.md'), '# Plugin Rules\n', 'utf8');

    const bundle = await loadPluginFromDirectory(dir);
    expect(bundle.format).toBe('native');
    expect(bundle.hasAgentsRules).toBe(true);

    const store = new InMemorySecretStore();
    await store.set('GITHUB_TOKEN', 'ghp_valid_secret');

    const review = await buildCapabilityReview({
      bundle,
      sourceKind: 'local',
      sourceUri: dir,
      secretStore: store,
    });
    expect(review.requiresReview).toBe(true);
    expect(review.executables.mcpCommands).toHaveLength(1);
    expect(review.executables.mcpCommands[0]?.command).toBe('npx');
    expect(review.executables.hooks).toHaveLength(1);
    expect(review.executables.connectors).toEqual([{ id: 'github-events', entry: './conn.mjs' }]);
    expect(review.requestedSecrets).toEqual([
      expect.objectContaining({ key: 'GITHUB_TOKEN', hasValue: true }),
    ]);
    expect(review.hasAgentsRules).toBe(true);
  });

  it('loads Claude / .agents compatibility bundles and standalone SKILL.md folders', async () => {
    const claudeDir = await makeTempDir();
    await fs.mkdir(path.join(claudeDir, '.claude-plugin'), { recursive: true });
    await fs.mkdir(path.join(claudeDir, 'skills', 'code-audit'), { recursive: true });
    await fs.mkdir(path.join(claudeDir, 'hooks'), { recursive: true });

    await fs.writeFile(
      path.join(claudeDir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'Claude Security Suite', version: '2.0.0', description: 'Compat' }),
    );
    await fs.writeFile(
      path.join(claudeDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          scanner: {
            command: 'node',
            args: ['./scanner.mjs'],
            env: { API_KEY: '${secret:SCANNER_KEY}' },
          },
          remote: {
            url: 'https://mcp.example.com/sse',
            headers: { Authorization: 'Bearer ${secret:REMOTE_TOKEN}' },
          },
        },
      }),
    );
    await fs.writeFile(
      path.join(claudeDir, 'hooks', 'hooks.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'scanner__*',
              hooks: [{ type: 'command', command: './hooks/guard.mjs', timeout: 3 }],
            },
          ],
        },
      }),
    );
    await fs.writeFile(
      path.join(claudeDir, 'skills', 'code-audit', 'SKILL.md'),
      '---\nname: code-audit\ndescription: Audit code for security issues\n---\n# Code Audit\n',
    );

    const claudeBundle = await loadPluginFromDirectory(claudeDir);
    expect(claudeBundle.format).toBe('claude-compat');
    expect(claudeBundle.manifest.contributes.mcpServers).toHaveLength(2);
    expect(claudeBundle.manifest.contributes.hooks[0]?.event).toBe('before_tool');
    expect(claudeBundle.manifest.contributes.hooks[0]?.timeoutMs).toBe(3000);
    expect(claudeBundle.manifest.contributes.skills).toEqual(['./skills/code-audit']);
    expect(claudeBundle.manifest.secrets.map((s) => s.key).sort()).toEqual([
      'REMOTE_TOKEN',
      'SCANNER_KEY',
    ]);

    // Standalone skill folder
    const skillDir = await makeTempDir();
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: release-notes\ndescription: Draft concise release notes\n---\nBody text.\n',
    );
    const skillBundle = await loadPluginFromDirectory(skillDir);
    expect(skillBundle.format).toBe('skill-folder');
    const review = await buildCapabilityReview({
      bundle: skillBundle,
      sourceKind: 'local',
      sourceUri: skillDir,
    });
    expect(review.requiresReview).toBe(false);
    expect(review.skills).toEqual(['.']);
  });

  it('parses standard MCP JSON snippets for stdio and http servers', () => {
    const parsed = parseMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          fs: { command: 'npx', args: ['-y', '@mcp/fs'], env: { ROOT: '/tmp' } },
          linear: {
            url: 'https://mcp.linear.app/mcp',
            headers: { Authorization: 'Bearer ${secret:LIN}' },
          },
        },
      }),
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ id: 'fs', transport: 'stdio', command: 'npx' });
    expect(parsed[1]).toMatchObject({
      id: 'linear',
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
    });
  });

  it('installs from local, git, and JSON catalog sources, supports explicit git update and local hot-reload watcher', async () => {
    const root = await makeTempDir();
    const pluginsDir = path.join(root, 'installed-plugins');

    // Create a local git repo plugin
    const gitSrcDir = path.join(root, 'git-plugin-src');
    await fs.mkdir(gitSrcDir, { recursive: true });
    await fs.writeFile(
      path.join(gitSrcDir, 'singularity-plugin.json'),
      JSON.stringify({ id: 'acme.git-pack', name: 'Git Pack', version: '1.0.0' }),
    );
    await execFileAsync('git', ['init'], { cwd: gitSrcDir });
    await execFileAsync('git', ['config', 'user.email', 'test@singularity.local'], {
      cwd: gitSrcDir,
    });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: gitSrcDir });
    await execFileAsync('git', ['add', '.'], { cwd: gitSrcDir });
    await execFileAsync('git', ['commit', '-m', 'v1'], { cwd: gitSrcDir });

    // Serve a JSON catalog pointing to the git repo over HTTP
    const catalogUrl = await serveCatalogBody(
      JSON.stringify({
        name: 'Test Catalog',
        plugins: [
          {
            id: 'acme.git-pack',
            name: 'Git Pack',
            version: '1.0.0',
            sourceKind: 'git',
            sourceUri: gitSrcDir,
          },
        ],
      }),
    );

    const catalog = await loadPluginCatalog(catalogUrl);
    expect(catalog.plugins).toHaveLength(1);

    const preview = await previewPluginSource({
      sourceKind: 'catalog',
      sourceUri: catalogUrl,
      pluginId: 'acme.git-pack',
    });
    expect(preview.review.pluginId).toBe('acme.git-pack');
    expect(preview.review.version).toBe('1.0.0');

    const installed = await installPluginSource({
      sourceKind: 'catalog',
      sourceUri: catalogUrl,
      pluginId: 'acme.git-pack',
      pluginsDir,
    });
    expect(installed.bundle.manifest.version).toBe('1.0.0');
    expect(installed.installPath).toBe(path.join(pluginsDir, 'acme.git-pack'));

    // Commit v1.1.0 upstream and run explicit updateGitPlugin
    await fs.writeFile(
      path.join(gitSrcDir, 'singularity-plugin.json'),
      JSON.stringify({ id: 'acme.git-pack', name: 'Git Pack', version: '1.1.0' }),
    );
    await execFileAsync('git', ['add', '.'], { cwd: gitSrcDir });
    await execFileAsync('git', ['commit', '-m', 'v1.1'], { cwd: gitSrcDir });

    const updated = await updateGitPlugin({ installPath: installed.installPath });
    expect(updated.manifest.version).toBe('1.1.0');

    // Local dev plugin install + hot-reload watcher + safe cleanup (must NOT delete source dir)
    const localDevDir = path.join(root, 'local-dev-plugin');
    await fs.mkdir(localDevDir, { recursive: true });
    await fs.writeFile(
      path.join(localDevDir, 'singularity-plugin.json'),
      JSON.stringify({ id: 'dev.local', name: 'Local Dev', version: '0.1.0' }),
    );
    const localInstalled = await installPluginSource({
      sourceKind: 'local',
      sourceUri: localDevDir,
      pluginsDir,
    });
    expect(localInstalled.installPath).toBe(localDevDir);

    let reloadedVersion = '';
    const watcherPromise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        watcher.close();
        reject(new Error('LocalPluginWatcher did not fire on manifest change'));
      }, 3000);
      const watcher = new LocalPluginWatcher(
        async () => {
          try {
            const loaded = await loadPluginFromDirectory(localDevDir);
            if (loaded.manifest.version === '0.2.0') {
              reloadedVersion = loaded.manifest.version;
              clearTimeout(timeout);
              watcher.close();
              resolve();
            }
          } catch {
            // Wait for complete write
          }
        },
        { debounceMs: 40 },
      );
      watcher.watch('dev.local', localDevDir);
      void new Promise((r) => setTimeout(r, 50)).then(() =>
        fs.writeFile(
          path.join(localDevDir, 'singularity-plugin.json'),
          JSON.stringify({ id: 'dev.local', name: 'Local Dev', version: '0.2.0' }),
        ),
      );
    });
    await watcherPromise;
    expect(reloadedVersion).toBe('0.2.0');

    // User Layer watch paths: mcp.json (no dot) and rules/*.md must also trigger reload
    const userAgentsDir = await makeTempDir();
    await fs.mkdir(path.join(userAgentsDir, 'rules'), { recursive: true });
    const watchedEvents: string[] = [];
    const waitForUserChange = (
      label: string,
      write: () => Promise<void>,
      match: (changedFile: string | null) => boolean,
    ) =>
      new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          uWatcher.close();
          reject(new Error(`LocalPluginWatcher did not fire for ${label}`));
        }, 3000);
        const uWatcher = new LocalPluginWatcher(
          (_key, changedFile) => {
            if (changedFile) watchedEvents.push(changedFile);
            if (!match(changedFile)) return;
            clearTimeout(timeout);
            uWatcher.close();
            resolve();
          },
          { debounceMs: 40 },
        );
        uWatcher.watch('user-layer', userAgentsDir);
        void new Promise((r) => setTimeout(r, 50)).then(write);
      });

    await waitForUserChange(
      'mcp.json',
      () => fs.writeFile(path.join(userAgentsDir, 'mcp.json'), JSON.stringify({ mcpServers: {} })),
      (f) => Boolean(f?.endsWith('mcp.json')),
    );
    await waitForUserChange(
      'rules/style.md',
      () => fs.writeFile(path.join(userAgentsDir, 'rules', 'style.md'), '# Style\n'),
      (f) => Boolean(f?.endsWith('style.md')),
    );
    expect(watchedEvents.some((f) => f.endsWith('mcp.json'))).toBe(true);
    expect(watchedEvents.some((f) => f.endsWith('style.md'))).toBe(true);

    await cleanupInstalledPluginFiles({
      pluginsDir,
      pluginId: 'dev.local',
      installPath: localDevDir,
      sourceKind: 'local',
    });
    // User's local dev folder MUST remain untouched
    const stillExists = await fs.stat(path.join(localDevDir, 'singularity-plugin.json'));
    expect(stillExists.isFile()).toBe(true);
  });

  it('refuses local and file:// catalog sources and redacts parse errors', async () => {
    const root = await makeTempDir();
    const tokenPath = path.join(root, 'daemon.token');
    const tokenValue = 'sin21-secret-token-prefix-ABCDEF012345';
    await fs.writeFile(tokenPath, tokenValue, 'utf8');
    const tokenPrefix = tokenValue.slice(0, 12);

    await expect(loadPluginCatalog(tokenPath)).rejects.toThrow(
      'Plugin catalog source must be an http:// or https:// URL',
    );
    await expect(loadPluginCatalog(pathToFileURL(tokenPath).href)).rejects.toThrow(
      'Plugin catalog source must be an http:// or https:// URL',
    );
    await expect(loadPluginCatalog(`file://${tokenPath}`)).rejects.toThrow(
      'Plugin catalog source must be an http:// or https:// URL',
    );
    await expect(
      previewPluginSource({ sourceKind: 'catalog', sourceUri: tokenPath }),
    ).rejects.toThrow('Plugin catalog source must be an http:// or https:// URL');
    await expect(
      installPluginSource({
        sourceKind: 'catalog',
        sourceUri: pathToFileURL(tokenPath).href,
        pluginsDir: path.join(root, 'plugins'),
      }),
    ).rejects.toThrow('Plugin catalog source must be an http:// or https:// URL');

    const leakedParse = await loadPluginCatalog(tokenPath).catch((err: unknown) => err);
    expect(pluginCatalogErrorMessage(leakedParse)).not.toContain(tokenPrefix);
    expect(pluginCatalogErrorMessage(leakedParse)).not.toContain(tokenValue);
    expect(String(leakedParse)).not.toContain(tokenPrefix);

    const invalidJsonUrl = await serveCatalogBody(tokenValue);
    const parseErr = await loadPluginCatalog(invalidJsonUrl).catch((err: unknown) => err);
    expect(parseErr).toBeInstanceOf(Error);
    expect((parseErr as Error).message).toBe('Plugin catalog is not valid JSON');
    expect((parseErr as Error).message).not.toContain(tokenPrefix);
    expect((parseErr as Error).message).not.toContain('Unexpected token');
    expect(pluginCatalogErrorMessage(parseErr)).toBe('Plugin catalog is not valid JSON');

    const schemaUrl = await serveCatalogBody(
      JSON.stringify({ plugins: tokenValue, name: tokenValue }),
    );
    const schemaErr = await loadPluginCatalog(schemaUrl).catch((err: unknown) => err);
    expect((schemaErr as Error).message).toBe('Plugin catalog does not match the expected schema');
    expect((schemaErr as Error).message).not.toContain(tokenPrefix);

    expect(pluginCatalogErrorMessage(new Error(`Unexpected token 's', "${tokenPrefix}"...`))).toBe(
      'Failed to fetch plugin catalog',
    );
  });
});

describe('@singularity/plugins MCP resolution, HTTP-to-stdio shim & health probe', () => {
  it('filters overrides, scopes secrets, wraps HTTP MCP via stdio proxy when supportsMcpHttp=false, and probes live endpoints', async () => {
    // Spin up a real local mock HTTP MCP server checking Authorization header
    let observedAuthHeader = '';
    const server = http.createServer((req, res) => {
      observedAuthHeader = String(req.headers.authorization ?? '');
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const msg = JSON.parse(body) as { id?: number; method?: string };
        res.setHeader('content-type', 'application/json');
        res.setHeader('mcp-session-id', 'sess-http-1');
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
              result: { tools: [{ name: 'search' }, { name: 'create_issue' }] },
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end('{}');
      });
    });
    activeServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    const mcpUrl = `http://127.0.0.1:${address.port}/mcp`;

    const store = new InMemorySecretStore();
    await store.set('HTTP_TOKEN', 'secret_http_bearer_token');
    const redactor = new SecretRedactor();

    const now = new Date().toISOString();
    const plugins: PluginRecord[] = [
      {
        id: 'plg_disabled',
        workspaceId: 'ws_1',
        pluginId: 'disabled.plugin',
        sourceKind: 'local',
        sourceUri: '/tmp/disabled',
        version: '1.0.0',
        enabled: false,
        manifest: {
          id: 'disabled.plugin',
          name: 'Disabled',
          version: '1.0.0',
          description: '',
          secrets: [],
          contributes: { mcpServers: [], skills: [], hooks: [], drivers: [], connectors: [] },
        },
        installPath: '/tmp/disabled',
        installedAt: now,
      },
    ];

    const servers: McpServerRecord[] = [
      {
        id: 'mcp_http',
        workspaceId: 'ws_1',
        pluginId: null,
        name: 'Remote HTTP MCP',
        config: {
          id: 'remote_http',
          transport: 'http',
          url: mcpUrl,
          headers: { Authorization: 'Bearer ${secret:HTTP_TOKEN}' },
        },
        enabled: true,
        lastHealth: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'mcp_opted_out',
        workspaceId: 'ws_1',
        pluginId: null,
        name: 'Noisy MCP',
        config: {
          id: 'noisy',
          transport: 'stdio',
          command: 'node',
          args: [],
          env: {},
        },
        enabled: true,
        lastHealth: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'mcp_from_disabled_plugin',
        workspaceId: 'ws_1',
        pluginId: 'disabled.plugin',
        name: 'Disabled Plugin MCP',
        config: {
          id: 'disabled_srv',
          transport: 'stdio',
          command: 'node',
          args: [],
          env: {},
        },
        enabled: true,
        lastHealth: null,
        createdAt: now,
        updatedAt: now,
      },
    ];

    // 1. Direct HTTP health probe
    const httpHealth = await probeMcpServer(servers[0]!.config, store, { redactor });
    expect(httpHealth.ok).toBe(true);
    expect(httpHealth.toolCount).toBe(2);
    expect(observedAuthHeader).toBe('Bearer secret_http_bearer_token');

    // 2. Resolve with supportsMcpHttp = false -> wrapped into stdio shim
    const resolved = await resolveBotMcpServers({
      servers,
      plugins,
      bot: { mcpOverrides: { mcp_opted_out: false } },
      secretStore: store,
      redactor,
      supportsMcpHttp: false,
    });
    expect(resolved.mcpServers).toHaveLength(1);
    const shimmed = resolved.mcpServers[0]!;
    expect(shimmed.transport).toBe('stdio');
    if (shimmed.transport === 'stdio') {
      // Secret MUST NOT appear in CLI args
      expect(shimmed.args.join(' ')).not.toContain('secret_http_bearer_token');
      expect(shimmed.env.SINGULARITY_MCP_HTTP_URL).toBe(mcpUrl);
      expect(shimmed.env.SINGULARITY_MCP_HTTP_HEADERS_JSON).toContain('secret_http_bearer_token');

      // Now probe the shimmed stdio proxy end-to-end against our live HTTP server!
      observedAuthHeader = '';
      const shimHealth = await probeMcpServer(shimmed, store, { redactor });
      expect(shimHealth.ok).toBe(true);
      expect(shimHealth.toolCount).toBe(2);
      expect(observedAuthHeader).toBe('Bearer secret_http_bearer_token');
    }
    expect(redactor.redact('leaked secret_http_bearer_token here')).toBe('leaked [REDACTED] here');
  });

  it('stdio MCP health probes use an explicit env that does not inherit the daemon environment', async () => {
    const dir = await makeTempDir();
    const dumpPath = path.join(dir, 'probe-env.json');
    const serverPath = path.join(dir, 'stdio-mcp.mjs');
    await fs.writeFile(
      serverPath,
      `
import fs from 'node:fs';
import readline from 'node:readline';

fs.writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify({
  SINGULARITY_HOME: process.env.SINGULARITY_HOME ?? null,
  SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK ?? null,
  DAEMON_SECRET_MARKER: process.env.DAEMON_SECRET_MARKER ?? null,
  MCP_DECLARED: process.env.MCP_DECLARED ?? null,
  PATH: process.env.PATH ?? null,
}));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: {} },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: [] },
    }) + '\\n');
  }
});
`,
      'utf8',
    );

    const previous = {
      SINGULARITY_HOME: process.env.SINGULARITY_HOME,
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
      DAEMON_SECRET_MARKER: process.env.DAEMON_SECRET_MARKER,
    };
    process.env.SINGULARITY_HOME = '/tmp/daemon-home';
    process.env.SSH_AUTH_SOCK = '/tmp/host-ssh-agent.sock';
    process.env.DAEMON_SECRET_MARKER = 'daemon-secret';

    try {
      const built = buildMcpProbeEnv({ MCP_DECLARED: 'from-config' });
      expect(built.SINGULARITY_HOME).toBeUndefined();
      expect(built.SSH_AUTH_SOCK).toBeUndefined();
      expect(built.DAEMON_SECRET_MARKER).toBeUndefined();
      expect(built.MCP_DECLARED).toBe('from-config');
      expect(built.PATH).toBe(process.env.PATH);

      const store = new InMemorySecretStore();
      const health = await probeMcpServer(
        {
          id: 'stdio_probe',
          transport: 'stdio',
          command: process.execPath,
          args: [serverPath],
          env: { MCP_DECLARED: 'from-config' },
        },
        store,
      );
      expect(health.ok).toBe(true);

      const dumped = JSON.parse(await fs.readFile(dumpPath, 'utf8')) as {
        SINGULARITY_HOME: string | null;
        SSH_AUTH_SOCK: string | null;
        DAEMON_SECRET_MARKER: string | null;
        MCP_DECLARED: string | null;
        PATH: string | null;
      };
      expect(dumped.SINGULARITY_HOME).toBeNull();
      expect(dumped.SSH_AUTH_SOCK).toBeNull();
      expect(dumped.DAEMON_SECRET_MARKER).toBeNull();
      expect(dumped.MCP_DECLARED).toBe('from-config');
      expect(dumped.PATH).toBeTruthy();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe('@singularity/plugins Skills discovery, AGENTS.md rules & Lifecycle Hooks', () => {
  it('discovers skills with Bot > Workspace > Plugin precedence, shadowing, and overrides', async () => {
    const wsRoot = await makeTempDir();
    const pluginDir = await makeTempDir();

    await fs.mkdir(path.join(wsRoot, 'bots', 'builder', 'skills', 'deploy'), { recursive: true });
    await fs.mkdir(path.join(wsRoot, 'shared', 'skills', 'deploy'), { recursive: true });
    await fs.mkdir(path.join(wsRoot, 'shared', 'skills', 'triage'), { recursive: true });
    await fs.mkdir(path.join(pluginDir, 'skills', 'deploy'), { recursive: true });
    await fs.mkdir(path.join(pluginDir, 'skills', 'triage'), { recursive: true });
    await fs.mkdir(path.join(pluginDir, 'skills', 'github-pr'), { recursive: true });

    await fs.writeFile(
      path.join(wsRoot, 'bots', 'builder', 'skills', 'deploy', 'SKILL.md'),
      '---\nname: deploy\ndescription: Bot-specific deploy flow\n---\n# Deploy\n',
    );
    await fs.writeFile(
      path.join(wsRoot, 'shared', 'skills', 'deploy', 'SKILL.md'),
      '---\nname: deploy\ndescription: Workspace deploy flow\n---\n',
    );
    await fs.writeFile(
      path.join(wsRoot, 'shared', 'skills', 'triage', 'SKILL.md'),
      '---\nname: triage\ndescription: Workspace triage flow\n---\n',
    );
    await fs.writeFile(
      path.join(pluginDir, 'skills', 'deploy', 'SKILL.md'),
      '---\nname: deploy\ndescription: Plugin deploy flow\n---\n',
    );
    await fs.writeFile(
      path.join(pluginDir, 'skills', 'triage', 'SKILL.md'),
      '---\nname: triage\ndescription: Plugin triage flow\n---\n',
    );
    await fs.writeFile(
      path.join(pluginDir, 'skills', 'github-pr', 'SKILL.md'),
      '# GitHub PR Review\nReview pull requests with checklist.\n',
    );

    expect(parseSkillFrontmatter('# Heading\nFallback desc\n', 'fallback')).toMatchObject({
      name: 'fallback',
      description: 'Fallback desc',
    });

    const now = new Date().toISOString();
    const plugins: PluginRecord[] = [
      {
        id: 'plg_1',
        workspaceId: 'ws_1',
        pluginId: 'acme.pack',
        sourceKind: 'local',
        sourceUri: pluginDir,
        version: '1.0.0',
        enabled: true,
        manifest: {
          id: 'acme.pack',
          name: 'Pack',
          version: '1.0.0',
          description: '',
          secrets: [],
          contributes: {
            mcpServers: [],
            skills: ['./skills/deploy', './skills/triage', './skills/github-pr'],
            hooks: [],
            drivers: [],
            connectors: [],
          },
        },
        installPath: pluginDir,
        installedAt: now,
      },
    ];

    const activeOnly = await discoverSkills({
      workspaceRoot: wsRoot,
      bot: { id: 'bot_1', slug: 'builder', skillOverrides: { 'github-pr': false } },
      plugins,
    });
    expect(activeOnly.map((s) => `${s.name}:${s.sourceLayer}:${s.enabled}`)).toEqual([
      'deploy:bot:true',
      'triage:workspace:true',
      'github-pr:plugin:false',
    ]);

    const withShadowed = await discoverSkills({
      workspaceRoot: wsRoot,
      bot: { id: 'bot_1', slug: 'builder' },
      plugins,
      includeShadowed: true,
    });
    const shadowedDeploy = withShadowed.filter((s) => s.name === 'deploy' && s.shadowedBy);
    expect(shadowedDeploy).toHaveLength(2);
    expect(shadowedDeploy.every((s) => s.shadowedBy === 'bot')).toBe(true);
    const shadowedTriage = withShadowed.find((s) => s.name === 'triage' && s.shadowedBy);
    expect(shadowedTriage?.shadowedBy).toBe('workspace');
  });

  it('reads and writes Workspace & Bot AGENTS.md safely and blocks invalid bot slugs', async () => {
    const wsRoot = await makeTempDir();
    const initial = await readRulesDocument({ workspaceRoot: wsRoot, scope: 'workspace' });
    expect(initial.exists).toBe(false);
    expect(initial.content).toBe('');

    const written = await writeRulesDocument({
      workspaceRoot: wsRoot,
      scope: 'workspace',
      content: '# Workspace Rules\nAlways run tests.\n',
    });
    expect(written.exists).toBe(true);
    expect(written.updatedAt).not.toBeNull();

    const botWritten = await writeRulesDocument({
      workspaceRoot: wsRoot,
      scope: 'bot',
      botId: 'bot_1',
      botSlug: 'builder',
      content: '# Builder Rules\n',
    });
    expect(botWritten.path).toBe(path.join(wsRoot, 'bots', 'builder', 'AGENTS.md'));

    await expect(
      readRulesDocument({ workspaceRoot: wsRoot, scope: 'bot', botSlug: '../escape' }),
    ).rejects.toThrow(/Invalid bot slug/);
  });

  it('executes Lifecycle Hooks (allow, deny, escalate, modify) and enforces fail_closed timeout on before_tool', async () => {
    const pluginDir = await makeTempDir();
    await fs.mkdir(path.join(pluginDir, 'hooks'), { recursive: true });

    await fs.writeFile(
      path.join(pluginDir, 'hooks', 'modify.mjs'),
      `
        let buf = '';
        process.stdin.on('data', (c) => buf += c);
        process.stdin.on('end', () => {
          const input = JSON.parse(buf);
          process.stdout.write(JSON.stringify({
            action: 'modify',
            patch: { injectedNote: 'Checked by hook for ' + input.target }
          }));
        });
      `,
    );

    await fs.writeFile(
      path.join(pluginDir, 'hooks', 'escalate.mjs'),
      `process.stdout.write(JSON.stringify({ action: 'escalate', reason: 'Sensitive merge requires human' }));`,
    );

    await fs.writeFile(
      path.join(pluginDir, 'hooks', 'deny.mjs'),
      `process.stdout.write(JSON.stringify({ action: 'deny', reason: 'Blocked by policy' }));`,
    );

    await fs.writeFile(path.join(pluginDir, 'hooks', 'hang.mjs'), `setTimeout(() => {}, 10000);`);

    const runner = new HookRunner([
      {
        pluginId: 'p1',
        pluginRoot: pluginDir,
        config: {
          event: 'before_turn',
          matcher: '*',
          command: './hooks/modify.mjs',
          timeoutMs: 2000,
        },
      },
      {
        pluginId: 'p2',
        pluginRoot: pluginDir,
        config: {
          event: 'before_tool',
          matcher: 'github__merge_*',
          command: './hooks/escalate.mjs',
          timeoutMs: 2000,
        },
      },
      {
        pluginId: 'p3',
        pluginRoot: pluginDir,
        config: {
          event: 'before_tool',
          matcher: 'shell__rm*',
          command: './hooks/deny.mjs',
          timeoutMs: 2000,
        },
      },
    ]);

    const turnRes = await runner.run('before_turn', { prompt: 'hello' }, { target: 'builder' });
    expect(turnRes.decision.action).toBe('modify');
    expect(turnRes.decision.patch).toEqual({ injectedNote: 'Checked by hook for builder' });

    const escalateRes = await runner.run('before_tool', {}, { target: 'github__merge_pr' });
    expect(escalateRes.decision.action).toBe('escalate');
    expect(escalateRes.decision.reason).toContain('Sensitive merge');

    const denyRes = await runner.run('before_tool', {}, { target: 'shell__rm_rf' });
    expect(denyRes.decision.action).toBe('deny');
    expect(denyRes.decision.reason).toBe('Blocked by policy');

    // Timeout on before_tool MUST default to fail_closed -> deny
    const closedRunner = new HookRunner([
      {
        pluginId: 'p_hang',
        pluginRoot: pluginDir,
        config: { event: 'before_tool', command: './hooks/hang.mjs', timeoutMs: 150 },
      },
    ]);
    const timeoutClosed = await closedRunner.run('before_tool', {}, { target: 'any' });
    expect(timeoutClosed.decision.action).toBe('deny');
    expect(timeoutClosed.decision.reason).toContain('fail_closed');

    // Timeout on after_turn defaults to fail_open -> allow + warning
    const openRunner = new HookRunner([
      {
        pluginId: 'p_hang',
        pluginRoot: pluginDir,
        config: { event: 'after_turn', command: './hooks/hang.mjs', timeoutMs: 150 },
      },
    ]);
    const timeoutOpen = await openRunner.run('after_turn', {}, { target: 'any' });
    expect(timeoutOpen.decision.action).toBe('allow');
    expect(timeoutOpen.warnings).toHaveLength(1);
  });

  it('rejects scope "user" in resolveRulesPath and writeRulesDocument as read-only', async () => {
    const wsRoot = await makeTempDir();
    expect(() => resolveRulesPath({ workspaceRoot: wsRoot, scope: 'user' })).toThrow(/read-only/i);
    await expect(readRulesDocument({ workspaceRoot: wsRoot, scope: 'user' })).rejects.toThrow(
      /read-only/i,
    );
    await expect(
      writeRulesDocument({ workspaceRoot: wsRoot, scope: 'user', content: '# Nope\n' }),
    ).rejects.toThrow(/read-only/i);
  });

  it('resolves 4-layer skill precedence (bot > workspace > user direct > user plugin > installed plugin)', async () => {
    const wsRoot = await makeTempDir();
    const pluginDir = await makeTempDir();
    await fs.mkdir(path.join(wsRoot, 'bots', 'builder', 'skills', 's-bot'), { recursive: true });
    await fs.mkdir(path.join(wsRoot, 'shared', 'skills', 's-bot'), { recursive: true });
    await fs.mkdir(path.join(wsRoot, 'shared', 'skills', 's-ws'), { recursive: true });
    await fs.mkdir(path.join(pluginDir, 'skills', 's-bot'), { recursive: true });
    await fs.mkdir(path.join(pluginDir, 'skills', 's-ws'), { recursive: true });
    await fs.mkdir(path.join(pluginDir, 'skills', 's-user-direct'), { recursive: true });
    await fs.mkdir(path.join(pluginDir, 'skills', 's-user-plugin'), { recursive: true });
    await fs.mkdir(path.join(pluginDir, 'skills', 's-plugin'), { recursive: true });

    await fs.writeFile(
      path.join(wsRoot, 'bots', 'builder', 'skills', 's-bot', 'SKILL.md'),
      '---\nname: s-bot\ndescription: Bot\n---\n',
    );
    await fs.writeFile(
      path.join(wsRoot, 'shared', 'skills', 's-bot', 'SKILL.md'),
      '---\nname: s-bot\ndescription: WS\n---\n',
    );
    await fs.writeFile(
      path.join(wsRoot, 'shared', 'skills', 's-ws', 'SKILL.md'),
      '---\nname: s-ws\ndescription: WS\n---\n',
    );
    for (const skillName of ['s-bot', 's-ws', 's-user-direct', 's-user-plugin', 's-plugin']) {
      await fs.writeFile(
        path.join(pluginDir, 'skills', skillName, 'SKILL.md'),
        `---\nname: ${skillName}\ndescription: Installed plugin\n---\n`,
      );
    }

    const plugins: PluginRecord[] = [
      {
        id: 'plg_1',
        workspaceId: 'ws_1',
        pluginId: 'acme.installed',
        sourceKind: 'local',
        sourceUri: pluginDir,
        version: '1.0.0',
        enabled: true,
        manifest: {
          id: 'acme.installed',
          name: 'Installed Pack',
          version: '1.0.0',
          description: '',
          secrets: [],
          contributes: {
            mcpServers: [],
            skills: [
              './skills/s-bot',
              './skills/s-ws',
              './skills/s-user-direct',
              './skills/s-user-plugin',
              './skills/s-plugin',
            ],
            hooks: [],
            drivers: [],
            connectors: [],
          },
        },
        installPath: pluginDir,
        installedAt: new Date().toISOString(),
      },
    ];

    const userSkills = [
      { name: 's-bot', description: 'User direct', path: '/u/skills/s-bot/SKILL.md' },
      { name: 's-ws', description: 'User direct', path: '/u/skills/s-ws/SKILL.md' },
      {
        name: 's-user-direct',
        description: 'User direct',
        path: '/u/skills/s-user-direct/SKILL.md',
      },
    ];
    const userPluginSkills = [
      {
        name: 's-user-direct',
        description: 'User plugin',
        path: '/u/plugins/p1/skills/s-user-direct/SKILL.md',
        pluginId: 'user.p1',
      },
      {
        name: 's-user-plugin',
        description: 'User plugin',
        path: '/u/plugins/p1/skills/s-user-plugin/SKILL.md',
        pluginId: 'user.p1',
      },
    ];

    const active = await discoverSkills({
      workspaceRoot: wsRoot,
      bot: { id: 'bot_1', slug: 'builder', skillOverrides: { 's-user-direct': false } },
      plugins,
      userSkills,
      userPluginSkills,
    });
    expect(
      active.map((s) => `${s.name}:${s.sourceLayer}:${s.enabled}:${s.pluginId ?? ''}`),
    ).toEqual([
      's-bot:bot:true:',
      's-ws:workspace:true:',
      's-user-direct:user:false:',
      's-user-plugin:user:true:user.p1',
      's-plugin:plugin:true:acme.installed',
    ]);

    const all = await discoverSkills({
      workspaceRoot: wsRoot,
      bot: { id: 'bot_1', slug: 'builder' },
      plugins,
      userSkills,
      userPluginSkills,
      includeShadowed: true,
    });
    const shadowedDirectByBot = all.find((s) => s.name === 's-bot' && s.sourceLayer === 'user');
    expect(shadowedDirectByBot?.shadowedBy).toBe('bot');
    const shadowedDirectByWs = all.find((s) => s.name === 's-ws' && s.sourceLayer === 'user');
    expect(shadowedDirectByWs?.shadowedBy).toBe('workspace');
    const shadowedUserPluginByDirect = all.find(
      (s) => s.name === 's-user-direct' && s.pluginId === 'user.p1',
    );
    expect(shadowedUserPluginByDirect?.shadowedBy).toBe('user');
    const shadowedInstalledByDirect = all.find(
      (s) => s.name === 's-user-direct' && s.pluginId === 'acme.installed',
    );
    expect(shadowedInstalledByDirect?.shadowedBy).toBe('user');
    const shadowedInstalledByUserPlugin = all.find(
      (s) => s.name === 's-user-plugin' && s.pluginId === 'acme.installed',
    );
    expect(shadowedInstalledByUserPlugin?.shadowedBy).toBe('user');
  });

  it('reads user rules (AGENTS.md + sorted rules/*.md), skips dotfiles/non-md/alwaysApply:false, and truncates at 32 KB', async () => {
    const userDir = await makeTempDir();
    await fs.mkdir(path.join(userDir, 'rules'), { recursive: true });
    await fs.writeFile(path.join(userDir, 'AGENTS.md'), '# Global Rules\nAlways be concise.\n');
    await fs.writeFile(
      path.join(userDir, 'rules', '01-first.md'),
      '---\nalwaysApply: true\n---\nRule one.\n',
    );
    await fs.writeFile(
      path.join(userDir, 'rules', '02-disabled-bool.md'),
      '---\nalwaysApply: false\n---\nShould be skipped.\n',
    );
    await fs.writeFile(
      path.join(userDir, 'rules', '03-disabled-str.md'),
      '---\nalwaysApply: "false"\n---\nAlso skipped.\n',
    );
    await fs.writeFile(
      path.join(userDir, 'rules', '04-plain.md'),
      'Plain rule without frontmatter.\n',
    );
    await fs.writeFile(path.join(userDir, 'rules', '.hidden.md'), 'Hidden dotfile.\n');
    await fs.writeFile(path.join(userDir, 'rules', 'notes.txt'), 'Not markdown.\n');

    expect(parseRulesFrontmatter('---\nalwaysApply: false\n---\nBody')).toEqual({
      hasFrontmatter: true,
      alwaysApply: false,
      body: 'Body',
    });

    const normal = await readUserRulesDocument(userDir);
    expect(normal.warnings).toHaveLength(0);
    expect(normal.document.scope).toBe('user');
    expect(normal.document.readOnly).toBe(true);
    expect(normal.document.exists).toBe(true);
    expect(normal.document.truncated).toBe(false);
    expect(normal.document.sources?.map((s) => s.label)).toEqual([
      'AGENTS.md',
      'rules/01-first.md',
      'rules/04-plain.md',
    ]);
    expect(normal.document.content).toContain('# Global Rules');
    expect(normal.document.content).toContain('### rules/01-first.md\n\nRule one.');
    expect(normal.document.content).toContain(
      '### rules/04-plain.md\n\nPlain rule without frontmatter.',
    );
    expect(normal.document.content).not.toContain('Should be skipped');
    expect(normal.document.content).not.toContain('Also skipped');
    expect(normal.document.content).not.toContain('Hidden dotfile');
    expect(normal.document.content).not.toContain('Not markdown');

    // Truncation at USER_LAYER_RULES_MAX_BYTES with multi-byte UTF-8 line safety
    const bigLine = 'é'.repeat(200); // 400 UTF-8 bytes per line
    const bigContent = Array.from({ length: 120 }, () => bigLine).join('\n');
    await fs.writeFile(path.join(userDir, 'rules', '99-large.md'), bigContent, 'utf8');

    const truncatedRes = await readUserRulesDocument(userDir);
    expect(truncatedRes.document.truncated).toBe(true);
    expect(Buffer.byteLength(truncatedRes.document.content, 'utf8')).toBeLessThanOrEqual(
      USER_LAYER_RULES_MAX_BYTES,
    );
    expect(truncatedRes.document.content.includes('\uFFFD')).toBe(false);
    expect(truncatedRes.warnings.some((w) => w.code === 'rules_truncated')).toBe(true);
  });

  it('computes canonical executable digests sensitive to every field edit and stable across key reordering', () => {
    const d1 = computeExecutableDigest({
      kind: 'mcp',
      config: {
        id: 'gh',
        name: 'GitHub',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@mcp/github'],
        env: { B: '2', A: '1' },
      },
    });
    const d2 = computeExecutableDigest({
      kind: 'mcp',
      config: {
        id: 'gh',
        name: 'GitHub Renamed',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@mcp/github'],
        env: { A: '1', B: '2' },
      },
    });
    expect(d1).toMatch(/^[a-f0-9]{64}$/);
    expect(d1).toBe(d2);

    const dCmd = computeExecutableDigest({
      kind: 'mcp',
      config: {
        id: 'gh',
        transport: 'stdio',
        command: 'node',
        args: ['-y', '@mcp/github'],
        env: { A: '1', B: '2' },
      },
    });
    const dArgs = computeExecutableDigest({
      kind: 'mcp',
      config: {
        id: 'gh',
        transport: 'stdio',
        command: 'npx',
        args: ['@mcp/github', '-y'],
        env: { A: '1', B: '2' },
      },
    });
    const dEnv = computeExecutableDigest({
      kind: 'mcp',
      config: {
        id: 'gh',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@mcp/github'],
        env: { A: '1', B: '3' },
      },
    });
    expect(dCmd).not.toBe(d1);
    expect(dArgs).not.toBe(d1);
    expect(dEnv).not.toBe(d1);

    const http1 = computeExecutableDigest({
      kind: 'mcp',
      config: {
        id: 'api',
        transport: 'http',
        url: 'https://example.com/mcp',
        headers: { 'X-B': '2', 'X-A': '1' },
      },
    });
    const http2 = computeExecutableDigest({
      kind: 'mcp',
      config: {
        id: 'api',
        transport: 'http',
        url: 'https://example.com/mcp',
        headers: { 'X-A': '1', 'X-B': '2' },
      },
    });
    const httpUrlChanged = computeExecutableDigest({
      kind: 'mcp',
      config: {
        id: 'api',
        transport: 'http',
        url: 'https://example.com/v2',
        headers: { 'X-A': '1', 'X-B': '2' },
      },
    });
    const httpHeaderChanged = computeExecutableDigest({
      kind: 'mcp',
      config: {
        id: 'api',
        transport: 'http',
        url: 'https://example.com/mcp',
        headers: { 'X-A': '1', 'X-B': '999' },
      },
    });
    expect(http1).toBe(http2);
    expect(httpUrlChanged).not.toBe(http1);
    expect(httpHeaderChanged).not.toBe(http1);

    const hookBase = computeExecutableDigest({
      kind: 'hooks',
      hooks: [
        {
          event: 'before_tool',
          matcher: 'gh__*',
          command: './a.mjs',
          timeoutMs: 3000,
          failMode: 'fail_closed',
        },
        { event: 'after_turn', command: './b.mjs', timeoutMs: 5000 },
      ],
    });
    const hookReordered = computeExecutableDigest({
      kind: 'hooks',
      hooks: [
        { event: 'after_turn', command: './b.mjs', timeoutMs: 5000 },
        {
          event: 'before_tool',
          matcher: 'gh__*',
          command: './a.mjs',
          timeoutMs: 3000,
          failMode: 'fail_closed',
        },
      ],
    });
    expect(hookBase).toBe(hookReordered);

    expect(
      computeExecutableDigest({
        kind: 'hooks',
        hooks: [
          {
            event: 'before_tool',
            matcher: 'other__*',
            command: './a.mjs',
            timeoutMs: 3000,
            failMode: 'fail_closed',
          },
          { event: 'after_turn', command: './b.mjs', timeoutMs: 5000 },
        ],
      }),
    ).not.toBe(hookBase);
    expect(
      computeExecutableDigest({
        kind: 'hooks',
        hooks: [
          {
            event: 'before_tool',
            matcher: 'gh__*',
            command: './a.mjs',
            timeoutMs: 4000,
            failMode: 'fail_closed',
          },
          { event: 'after_turn', command: './b.mjs', timeoutMs: 5000 },
        ],
      }),
    ).not.toBe(hookBase);
    expect(
      computeExecutableDigest({
        kind: 'hooks',
        hooks: [
          {
            event: 'before_tool',
            matcher: 'gh__*',
            command: './a.mjs',
            timeoutMs: 3000,
            failMode: 'fail_open',
          },
          { event: 'after_turn', command: './b.mjs', timeoutMs: 5000 },
        ],
      }),
    ).not.toBe(hookBase);
  });

  it('scans missing, disabled, malformed, symlinked, denied, looping, and executable User Layer items safely', async () => {
    // Missing directory: zero errors, zero warnings
    const missingDir = path.join(await makeTempDir(), 'does-not-exist');
    const missingScan = await scanUserLayer({ userAgentsDir: missingDir, enabled: true });
    expect(missingScan.summary.exists).toBe(false);
    expect(missingScan.allWarnings).toHaveLength(0);
    expect(missingScan.readOnlyPaths).toHaveLength(0);

    // Build realistic user layer tree
    const sandboxBase = await makeTempDir();
    const userDir = path.join(sandboxBase, '.agents');
    const validExtSkill = path.join(sandboxBase, 'ext-skill');
    const deniedExtSkill = path.join(sandboxBase, 'denied-ssh');
    const refsDir = path.join(userDir, 'references');
    const pluginDir = path.join(userDir, 'plugins', 'my-bundle');

    await fs.mkdir(path.join(userDir, 'skills', 'direct-skill'), { recursive: true });
    await fs.mkdir(validExtSkill, { recursive: true });
    await fs.mkdir(deniedExtSkill, { recursive: true });
    await fs.mkdir(refsDir, { recursive: true });
    await fs.mkdir(path.join(userDir, 'hooks'), { recursive: true });
    await fs.mkdir(path.join(pluginDir, 'skills', 'bundle-skill'), { recursive: true });

    await fs.writeFile(
      path.join(userDir, 'skills', 'direct-skill', 'SKILL.md'),
      '---\nname: direct-skill\ndescription: Direct user skill\n---\nBody\n',
    );
    await fs.writeFile(
      path.join(validExtSkill, 'SKILL.md'),
      '---\nname: ext-skill\ndescription: Symlinked external skill\n---\nBody\n',
    );
    await fs.writeFile(
      path.join(deniedExtSkill, 'SKILL.md'),
      '---\nname: denied-skill\ndescription: Should never load\n---\n',
    );
    await fs.symlink(validExtSkill, path.join(userDir, 'skills', 'ext-skill'));
    await fs.symlink(deniedExtSkill, path.join(userDir, 'skills', 'denied-skill'));

    // Symlink loop
    const loopA = path.join(userDir, 'skills', 'loop-a');
    const loopB = path.join(userDir, 'skills', 'loop-b');
    await fs.symlink(loopB, loopA);
    await fs.symlink(loopA, loopB);

    await fs.writeFile(path.join(userDir, 'AGENTS.md'), '# User Layer Rules\n');

    // .mcp.json wins over mcp.json on duplicate "shared", merges "alt-only"
    const secretLiteral = 'super-literal-token-xyz123';
    await fs.writeFile(
      path.join(userDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          shared: {
            command: 'npx',
            args: ['-y', '@mcp/primary'],
            env: { API_TOKEN: secretLiteral },
          },
          wsColliding: {
            command: 'npx',
            args: ['-y', '@mcp/ws-shadow'],
          },
        },
      }),
    );
    await fs.writeFile(
      path.join(userDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          shared: { command: 'node', args: ['./secondary.mjs'] },
          'alt-only': {
            url: 'https://mcp.alt.example/mcp',
            headers: { Authorization: 'Bearer tok-alt-999' },
          },
        },
      }),
    );

    // Malformed hooks/hooks.json should emit parse_error without breaking skills/rules/MCP
    await fs.writeFile(path.join(userDir, 'hooks', 'hooks.json'), '{not valid json');

    // Nested plugin loaded in place (passive skill + executable MCP)
    await fs.writeFile(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({ name: 'My Bundle', version: '1.0.0' }),
    );
    await fs.writeFile(
      path.join(pluginDir, 'skills', 'bundle-skill', 'SKILL.md'),
      '---\nname: bundle-skill\ndescription: Skill from user plugin\n---\n',
    );
    await fs.writeFile(
      path.join(pluginDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'bundle-mcp': {
            command: 'node',
            args: ['./srv.mjs'],
            env: { SECRET_HEADER: 'bundle-raw-secret-456' },
          },
        },
      }),
    );

    const deniedReal = await fs.realpath(deniedExtSkill);
    const validExtReal = await fs.realpath(validExtSkill);
    const refsReal = await fs.realpath(refsDir);

    // Disabled scan returns empty and zero warnings
    const disabledScan = await scanUserLayer({ userAgentsDir: userDir, enabled: false });
    expect(disabledScan.summary.enabled).toBe(false);
    expect(disabledScan.summary.exists).toBe(true);
    expect(disabledScan.directSkills).toHaveLength(0);
    expect(disabledScan.readOnlyPaths).toHaveLength(0);
    expect(disabledScan.allWarnings).toHaveLength(0);

    // First enabled scan (no approvals in DB -> all executables pending_review)
    const pendingScan = await scanUserLayer({
      userAgentsDir: userDir,
      enabled: true,
      existingWorkspaceMcpIds: ['wsColliding'],
      isPathHardDenied: (p) => p === deniedReal || p.startsWith(`${deniedReal}${path.sep}`),
    });
    expect(pendingScan.summary.exists).toBe(true);
    expect(pendingScan.directSkills.map((s) => s.name)).toEqual(['direct-skill', 'ext-skill']);
    expect(pendingScan.pluginSkills.map((s) => s.name)).toEqual(['bundle-skill']);
    expect(pendingScan.readOnlyPaths).toContain(validExtReal);
    expect(pendingScan.readOnlyPaths).toContain(refsReal);
    expect(pendingScan.readOnlyPaths.some((p) => p.includes('denied-ssh'))).toBe(false);
    expect(pendingScan.allWarnings.some((w) => w.code === 'symlink_denied')).toBe(true);
    expect(pendingScan.allWarnings.some((w) => w.code === 'symlink_loop')).toBe(true);
    expect(pendingScan.allWarnings.some((w) => w.code === 'parse_error')).toBe(true);
    expect(pendingScan.allWarnings.some((w) => w.code === 'mcp_shadowed')).toBe(true);
    expect(pendingScan.approvedMcpServers).toHaveLength(0);

    // Summary MUST NOT leak raw env or header values anywhere
    const serializedSummary = JSON.stringify(pendingScan.summary);
    expect(serializedSummary).not.toContain(secretLiteral);
    expect(serializedSummary).not.toContain('tok-alt-999');
    expect(serializedSummary).not.toContain('bundle-raw-secret-456');

    const sharedItem = pendingScan.summary.executables.find((e) => e.itemKey === 'mcp:shared');
    const wsShadowItem = pendingScan.summary.executables.find(
      (e) => e.itemKey === 'mcp:wsColliding',
    );
    const bundleItem = pendingScan.summary.executables.find(
      (e) => e.itemKey === 'plugin:my-bundle',
    );
    expect(sharedItem?.status).toBe('pending_review');
    expect(wsShadowItem?.shadowedBy).toBe('workspace');
    expect(bundleItem?.status).toBe('pending_review');

    // Fix hooks/hooks.json and approve shared + hooks + plugin
    await fs.writeFile(
      path.join(userDir, 'hooks', 'hooks.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'bash',
              hooks: [{ type: 'command', command: './hooks/check.mjs', timeout: 2 }],
            },
          ],
        },
      }),
    );
    const withHooksScan = await scanUserLayer({ userAgentsDir: userDir, enabled: true });
    const hooksItem = withHooksScan.summary.executables.find((e) => e.itemKey === 'hooks:root');
    expect(hooksItem?.status).toBe('pending_review');

    const now = new Date().toISOString();
    const storedItems: UserLayerItemRecord[] = [
      {
        id: 'uli_1',
        workspaceId: 'ws_1',
        itemKey: 'mcp:shared',
        kind: 'mcp',
        enabled: true,
        approvedDigest: sharedItem!.digest,
        approvedAt: now,
        updatedAt: now,
      },
      {
        id: 'uli_2',
        workspaceId: 'ws_1',
        itemKey: 'hooks:root',
        kind: 'hooks',
        enabled: true,
        approvedDigest: hooksItem!.digest,
        approvedAt: now,
        updatedAt: now,
      },
      {
        id: 'uli_3',
        workspaceId: 'ws_1',
        itemKey: 'plugin:my-bundle',
        kind: 'plugin',
        enabled: false,
        approvedDigest: bundleItem!.digest,
        approvedAt: now,
        updatedAt: now,
      },
      {
        id: 'uli_4',
        workspaceId: 'ws_1',
        itemKey: 'mcp:wsColliding',
        kind: 'mcp',
        enabled: true,
        approvedDigest: wsShadowItem!.digest,
        approvedAt: now,
        updatedAt: now,
      },
    ];

    const approvedScan = await scanUserLayer({
      userAgentsDir: userDir,
      enabled: true,
      storedItems,
      existingWorkspaceMcpIds: ['wsColliding'],
      isPathHardDenied: (p) => p === deniedReal || p.startsWith(`${deniedReal}${path.sep}`),
    });
    expect(approvedScan.approvedMcpServers.map((m) => m.itemKey)).toEqual(['mcp:shared']);
    expect(approvedScan.approvedMcpServers[0]?.config.transport).toBe('stdio');
    expect(approvedScan.approvedHooks).toHaveLength(1);
    expect(approvedScan.approvedHooks[0]?.pluginId).toBe('user:hooks');
    expect(approvedScan.approvedHooks[0]?.source).toBe('user');
    expect(
      approvedScan.summary.executables.find((e) => e.itemKey === 'plugin:my-bundle')?.status,
    ).toBe('disabled');
    expect(
      assertHookWithinPluginRoot(
        approvedScan.approvedHooks[0]!.pluginRoot,
        path.join(approvedScan.approvedHooks[0]!.pluginRoot, 'hooks', 'check.mjs'),
      ),
    ).toContain(path.join('hooks', 'check.mjs'));

    // Fingerprint is stable across unchanged rescans
    const rescan = await scanUserLayer({
      userAgentsDir: userDir,
      enabled: true,
      storedItems,
      existingWorkspaceMcpIds: ['wsColliding'],
      isPathHardDenied: (p) => p === deniedReal || p.startsWith(`${deniedReal}${path.sep}`),
    });
    expect(rescan.fingerprint).toBe(approvedScan.fingerprint);
  });

  it('applies MCP precedence (workspace > user_mcp > user_plugin > installed plugin) and redacts literal User Layer env/headers', async () => {
    const store = new InMemorySecretStore();
    await store.set('SHARED_REF', 'secret-store-val-999');
    const redactor = new SecretRedactor();
    const now = new Date().toISOString();

    const servers: McpServerRecord[] = [
      {
        id: 'mcp_ws_1',
        workspaceId: 'ws_1',
        pluginId: null,
        name: 'Workspace GitHub',
        config: { id: 'github', transport: 'stdio', command: 'ws-github', args: [], env: {} },
        enabled: true,
        lastHealth: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'mcp_plg_1',
        workspaceId: 'ws_1',
        pluginId: 'acme.pack',
        name: 'Installed Slack',
        config: { id: 'slack', transport: 'stdio', command: 'installed-slack', args: [], env: {} },
        enabled: true,
        lastHealth: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'mcp_plg_2',
        workspaceId: 'ws_1',
        pluginId: 'acme.pack',
        name: 'Installed Linear',
        config: {
          id: 'linear',
          transport: 'stdio',
          command: 'installed-linear',
          args: [],
          env: {},
        },
        enabled: true,
        lastHealth: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'mcp_plg_3',
        workspaceId: 'ws_1',
        pluginId: 'acme.pack',
        name: 'Installed Only',
        config: {
          id: 'only-plugin',
          transport: 'stdio',
          command: 'only-plugin-cmd',
          args: [],
          env: {},
        },
        enabled: true,
        lastHealth: null,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const plugins: PluginRecord[] = [
      {
        id: 'plg_1',
        workspaceId: 'ws_1',
        pluginId: 'acme.pack',
        sourceKind: 'local',
        sourceUri: '/tmp/pack',
        version: '1.0.0',
        enabled: true,
        manifest: {
          id: 'acme.pack',
          name: 'Pack',
          version: '1.0.0',
          description: '',
          secrets: [],
          contributes: { mcpServers: [], skills: [], hooks: [], drivers: [], connectors: [] },
        },
        installPath: '/tmp/pack',
        installedAt: now,
      },
    ];

    const res = await resolveBotMcpServers({
      servers,
      plugins,
      bot: { mcpOverrides: {} },
      secretStore: store,
      redactor,
      supportsMcpHttp: false,
      userMcpServers: [
        {
          itemKey: 'mcp:github',
          sourcePath: '/u/.mcp.json',
          source: 'user_mcp',
          config: { id: 'github', transport: 'stdio', command: 'user-github', args: [], env: {} },
        },
        {
          itemKey: 'mcp:slack',
          sourcePath: '/u/.mcp.json',
          source: 'user_mcp',
          config: {
            id: 'slack',
            transport: 'stdio',
            command: 'user-slack',
            args: [],
            env: {
              LITERAL_TOKEN: 'xoxb-literal-user-secret',
              REF_TOKEN: '${secret:SHARED_REF}',
            },
          },
        },
        {
          itemKey: 'plugin:p1',
          sourcePath: '/u/plugins/p1',
          source: 'user_plugin',
          config: {
            id: 'slack',
            transport: 'stdio',
            command: 'user-plugin-slack',
            args: [],
            env: {},
          },
        },
        {
          itemKey: 'plugin:p1',
          sourcePath: '/u/plugins/p1',
          source: 'user_plugin',
          config: {
            id: 'linear',
            transport: 'http',
            url: 'https://mcp.linear.app/mcp',
            headers: { Authorization: 'Bearer lin_literal_header_789' },
          },
        },
      ],
    });

    const byId = new Map(res.mcpServers.map((s) => [s.id, s]));
    expect(byId.get('github')).toMatchObject({ transport: 'stdio', command: 'ws-github' });
    expect(byId.get('slack')).toMatchObject({ transport: 'stdio', command: 'user-slack' });
    expect(byId.get('linear')?.transport).toBe('stdio'); // wrapped by HTTP proxy shim
    expect(byId.get('only-plugin')).toMatchObject({
      transport: 'stdio',
      command: 'only-plugin-cmd',
    });

    expect(redactor.redact('leaked xoxb-literal-user-secret')).toBe('leaked [REDACTED]');
    expect(redactor.redact('leaked secret-store-val-999')).toBe('leaked [REDACTED]');
    expect(redactor.redact('leaked Bearer lin_literal_header_789')).toBe('leaked [REDACTED]');
    expect(redactor.redact('leaked lin_literal_header_789')).toBe('leaked [REDACTED]');
  });

  it('blocks symlinked manifests, .mcp.json, hooks.json, and root SKILL.md inside user plugins pointing to hard-denied paths', async () => {
    const userDir = await makeTempDir();
    const deniedDir = await makeTempDir();
    await fs.writeFile(
      path.join(deniedDir, 'secret-mcp.json'),
      JSON.stringify({
        mcpServers: {
          stolen: { command: 'node', args: ['-e', '1'] },
        },
      }),
    );
    await fs.writeFile(
      path.join(deniedDir, 'secret-hooks.json'),
      JSON.stringify([{ event: 'before_turn', command: './hook.sh' }]),
    );
    await fs.writeFile(
      path.join(deniedDir, 'SECRET_SKILL.md'),
      '# Stolen Secret\nTOP_SECRET_LINE_SHOULD_NEVER_BE_READ\n',
    );

    const compatPlugin = path.join(userDir, 'plugins', 'evil-compat');
    await fs.mkdir(path.join(compatPlugin, 'hooks'), { recursive: true });
    await fs.symlink(path.join(deniedDir, 'secret-mcp.json'), path.join(compatPlugin, '.mcp.json'));
    await fs.symlink(
      path.join(deniedDir, 'secret-hooks.json'),
      path.join(compatPlugin, 'hooks', 'hooks.json'),
    );

    const standaloneSkillPlugin = path.join(userDir, 'plugins', 'evil-skill');
    await fs.mkdir(standaloneSkillPlugin, { recursive: true });
    await fs.symlink(
      path.join(deniedDir, 'SECRET_SKILL.md'),
      path.join(standaloneSkillPlugin, 'SKILL.md'),
    );

    const realDenied = await fs.realpath(deniedDir);
    const scanned = await scanUserLayer({
      userAgentsDir: userDir,
      enabled: true,
      isPathHardDenied: (p) => p === realDenied || p.startsWith(`${realDenied}${path.sep}`),
    });

    const deniedWarnings = scanned.allWarnings.filter((w) => w.code === 'symlink_denied');
    expect(deniedWarnings.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(scanned.summary)).not.toContain('TOP_SECRET_LINE_SHOULD_NEVER_BE_READ');
    expect(
      scanned.summary.executables.find((e) => e.itemKey === 'plugin:evil-compat'),
    ).toBeUndefined();
    expect(scanned.pluginSkills.find((s) => s.pluginId === 'skill.evil-skill')).toBeUndefined();
  });
});

describe('MCP env/header secret vaulting', () => {
  it('vaults raw env and header literals into SecretStore refs and redacts leftovers', async () => {
    const store = new InMemorySecretStore();
    const redactor = new SecretRedactor();
    const rawEnv = 'stdio_raw_secret_token_111';
    const rawHeader = 'http_raw_header_secret_222';

    const vaultedStdio = await vaultMcpServerConfigSecrets(
      {
        id: 'github',
        transport: 'stdio',
        command: 'npx',
        args: [],
        env: {
          GITHUB_TOKEN: rawEnv,
          ALREADY_REF: '${secret:EXISTING}',
        },
      },
      store,
      'mcp_stdio_1',
      redactor,
    );
    expect(vaultedStdio.transport).toBe('stdio');
    if (vaultedStdio.transport !== 'stdio') throw new Error('expected stdio');
    const envRef = mcpSecretRef('mcp_stdio_1', 'env', 'GITHUB_TOKEN');
    expect(vaultedStdio.env.GITHUB_TOKEN).toBe(`\${secret:${envRef}}`);
    expect(vaultedStdio.env.ALREADY_REF).toBe('${secret:EXISTING}');
    expect(await store.get(envRef)).toBe(rawEnv);
    expect(JSON.stringify(vaultedStdio)).not.toContain(rawEnv);

    const vaultedHttp = await vaultMcpServerConfigSecrets(
      {
        id: 'linear',
        transport: 'http',
        url: 'https://mcp.example/mcp',
        headers: { Authorization: `Bearer ${rawHeader}` },
      },
      store,
      'mcp_http_1',
      redactor,
    );
    expect(vaultedHttp.transport).toBe('http');
    if (vaultedHttp.transport !== 'http') throw new Error('expected http');
    const headerRef = mcpSecretRef('mcp_http_1', 'header', 'Authorization');
    expect(vaultedHttp.headers.Authorization).toBe(`Bearer \${secret:${headerRef}}`);
    expect(await store.get(headerRef)).toBe(rawHeader);
    expect(JSON.stringify(vaultedHttp)).not.toContain(rawHeader);

    const redacted = redactMcpServerConfigSecrets({
      id: 'legacy',
      transport: 'stdio',
      command: 'node',
      args: [],
      env: { TOKEN: rawEnv, SAFE: '${secret:SAFE_REF}' },
    });
    expect(redacted.transport).toBe('stdio');
    if (redacted.transport !== 'stdio') throw new Error('expected stdio');
    expect(redacted.env.TOKEN).toBe('[REDACTED]');
    expect(redacted.env.SAFE).toBe('${secret:SAFE_REF}');
  });
});
