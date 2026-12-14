import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { McpServerRecord, PluginRecord } from '@singularity/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { HookRunner } from './hooks.js';
import {
  LocalPluginWatcher,
  cleanupInstalledPluginFiles,
  installPluginSource,
  loadPluginCatalog,
  previewPluginSource,
  updateGitPlugin,
} from './installer.js';
import {
  buildCapabilityReview,
  loadPluginFromDirectory,
  parseMcpJsonSnippet,
} from './loader.js';
import { probeMcpServer, resolveBotMcpServers } from './mcp.js';
import { readRulesDocument, writeRulesDocument } from './rules.js';
import { InMemorySecretStore, SecretRedactor } from './secrets.js';
import { discoverSkills, parseSkillFrontmatter } from './skills.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

async function makeTempDir(prefix = 'singularity-plugins-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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
          linear: { url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer ${secret:LIN}' } },
        },
      }),
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ id: 'fs', transport: 'stdio', command: 'npx' });
    expect(parsed[1]).toMatchObject({ id: 'linear', transport: 'http', url: 'https://mcp.linear.app/mcp' });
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
    await execFileAsync('git', ['config', 'user.email', 'test@singularity.local'], { cwd: gitSrcDir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: gitSrcDir });
    await execFileAsync('git', ['add', '.'], { cwd: gitSrcDir });
    await execFileAsync('git', ['commit', '-m', 'v1'], { cwd: gitSrcDir });

    // Create a JSON catalog pointing to the git repo
    const catalogPath = path.join(root, 'catalog.json');
    await fs.writeFile(
      catalogPath,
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

    const catalog = await loadPluginCatalog(catalogPath);
    expect(catalog.plugins).toHaveLength(1);

    const preview = await previewPluginSource({
      sourceKind: 'catalog',
      sourceUri: catalogPath,
      pluginId: 'acme.git-pack',
    });
    expect(preview.review.pluginId).toBe('acme.git-pack');
    expect(preview.review.version).toBe('1.0.0');

    const installed = await installPluginSource({
      sourceKind: 'catalog',
      sourceUri: catalogPath,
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

    await fs.writeFile(
      path.join(pluginDir, 'hooks', 'hang.mjs'),
      `setTimeout(() => {}, 10000);`,
    );

    const runner = new HookRunner([
      {
        pluginId: 'p1',
        pluginRoot: pluginDir,
        config: { event: 'before_turn', matcher: '*', command: './hooks/modify.mjs', timeoutMs: 2000 },
      },
      {
        pluginId: 'p2',
        pluginRoot: pluginDir,
        config: { event: 'before_tool', matcher: 'github__merge_*', command: './hooks/escalate.mjs', timeoutMs: 2000 },
      },
      {
        pluginId: 'p3',
        pluginRoot: pluginDir,
        config: { event: 'before_tool', matcher: 'shell__rm*', command: './hooks/deny.mjs', timeoutMs: 2000 },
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
});
