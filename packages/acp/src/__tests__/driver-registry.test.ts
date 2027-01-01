import { describe, expect, it } from 'vitest';
import { extractVersion, findBinary, sanitizeSpawnEnv } from '../discovery.js';
import { createDefaultDriverRegistry } from '../driver.js';

describe('DriverRegistry & Discovery', () => {
  it('registers all built-in Phase 1 drivers with default commands', () => {
    const registry = createDefaultDriverRegistry();
    const ids = registry.list().map((d) => d.id);
    expect(ids).toEqual(['agy', 'claude-acp', 'codex-acp', 'grok', 'opencode', 'custom-acp']);
    expect(registry.get('agy')?.defaultCommand).toBe('agy');
    expect(registry.get('agy')?.defaultArgs).toEqual(['acp', '--stdio']);
    expect(registry.get('grok')?.defaultCommand).toBe('grok');
    expect(registry.get('grok')?.defaultArgs).toEqual(['agent', 'stdio']);
  });

  it('detectAll returns structured detection results for every driver', async () => {
    const registry = createDefaultDriverRegistry();
    const results = await registry.detectAll();
    expect(results).toHaveLength(6);
    for (const item of results) {
      expect(item.id).toBeTruthy();
      expect(item.displayName).toBeTruthy();
      expect(typeof item.detection.installed).toBe('boolean');
      expect(item.detection.driverId).toBe(item.id);
      expect(Array.isArray(item.defaultArgs)).toBe(true);
    }
  });

  it('buildAuthFlow returns expected auth flow specs', () => {
    const registry = createDefaultDriverRegistry();
    const dummyProfile = {
      id: 'p1',
      workspaceId: 'w1',
      driverId: 'agy',
      name: 'Test',
      commandOverride: null,
      args: [],
      defaultModel: null,
      childDefaultModel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: false,
        supportsSystemPrompt: 'none' as const,
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: false,
        supportsModelSelection: false,
        supportsPermissionRequests: true,
      },
      authStatus: 'unknown' as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    expect(registry.get('agy')?.buildAuthFlow(dummyProfile)).toEqual({
      kind: 'pty-command',
      command: 'agy',
      args: ['auth', 'login'],
    });
    expect(registry.get('claude-acp')?.buildAuthFlow(dummyProfile)).toEqual({
      kind: 'pty-command',
      command: 'claude',
      args: ['login'],
    });
    expect(registry.get('codex-acp')?.buildAuthFlow(dummyProfile)).toEqual({
      kind: 'pty-command',
      command: 'codex',
      args: ['login'],
    });
    expect(registry.get('grok')?.buildAuthFlow(dummyProfile)).toEqual({
      kind: 'pty-command',
      command: 'grok',
      args: ['login'],
    });
    expect(registry.get('custom-acp')?.buildAuthFlow(dummyProfile)).toEqual({
      kind: 'acp-authenticate',
    });
  });

  it('findBinary resolves executable paths and extractVersion parses semver', () => {
    expect(findBinary(process.execPath)).toBe(process.execPath);
    expect(findBinary('/nonexistent/binary-that-does-not-exist')).toBeUndefined();
    expect(extractVersion('agy version 1.2.3-beta.4 (macOS)')).toBe('1.2.3-beta.4');
    expect(extractVersion('grok 2.0.21 (87734434fd21, public 1.0.112) [unified]')).toBe('2.0.21');
    expect(extractVersion('no version here')).toBeUndefined();
  });

  it('sanitizeSpawnEnv strips SINGULARITY_* case-insensitively, omits undefined values, applies overrides, and does not mutate baseEnv', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/Users/tester',
      EMPTY_VAL: undefined,
      SINGULARITY_HOME: '/tmp/internal',
      SINGULARITY_SERVICE_EVENT_TOKEN: 'secret-token',
      SINGULARITY_SECRET_STORE: 'keychain',
      singularity_token: 'lowercase-secret',
      Singularity_Port: '43010',
    };
    const baseSnapshot = { ...baseEnv };
    const overrides = {
      PATH: '/opt/bin:/usr/bin',
      CLAUDE_CONFIG_DIR: '/tmp/claude',
      IGNORED_OVERRIDE: undefined as unknown as string,
    };

    const result = sanitizeSpawnEnv(baseEnv, overrides);

    expect(result).toEqual({
      PATH: '/opt/bin:/usr/bin',
      HOME: '/Users/tester',
      CLAUDE_CONFIG_DIR: '/tmp/claude',
    });
    expect('EMPTY_VAL' in result).toBe(false);
    expect('IGNORED_OVERRIDE' in result).toBe(false);
    expect(result.SINGULARITY_HOME).toBeUndefined();
    expect(result.SINGULARITY_SERVICE_EVENT_TOKEN).toBeUndefined();
    expect(result.SINGULARITY_SECRET_STORE).toBeUndefined();
    expect(result.singularity_token).toBeUndefined();
    expect(result.Singularity_Port).toBeUndefined();
    expect(baseEnv).toEqual(baseSnapshot);
  });

  it('sanitizeSpawnEnv re-strips blocked prefixes from overrides so they cannot be reintroduced', () => {
    const result = sanitizeSpawnEnv(
      {
        PATH: '/usr/bin',
        HOME: '/Users/tester',
        SINGULARITY_HOME: '/tmp/internal',
      },
      {
        PATH: '/opt/bin:/usr/bin',
        SINGULARITY_HOME: '/tmp/reintroduced',
        SINGULARITY_SERVICE_EVENT_TOKEN: 'leaked-token',
        singularity_token: 'lowercase-override',
        CLAUDE_CONFIG_DIR: '/tmp/claude',
      },
    );

    expect(result).toEqual({
      PATH: '/opt/bin:/usr/bin',
      HOME: '/Users/tester',
      CLAUDE_CONFIG_DIR: '/tmp/claude',
    });
    expect(result.SINGULARITY_HOME).toBeUndefined();
    expect(result.SINGULARITY_SERVICE_EVENT_TOKEN).toBeUndefined();
    expect(result.singularity_token).toBeUndefined();
  });

  it('sanitizeSpawnEnv strips host credentials for isolated spawns, including override reintroduction', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/Users/tester',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      GITHUB_TOKEN: 'ghp_host',
      ANTHROPIC_API_KEY: 'provider-key',
    };

    const inherited = sanitizeSpawnEnv(baseEnv);
    expect(inherited.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent.sock');
    expect(inherited.ANTHROPIC_API_KEY).toBe('provider-key');

    const isolated = sanitizeSpawnEnv(
      baseEnv,
      {
        SSH_AUTH_SOCK: '/tmp/override.sock',
        KUBECONFIG: '/tmp/kube',
        CLAUDE_CONFIG_DIR: '/tmp/claude',
      },
      { stripHostCredentials: true },
    );

    expect(isolated).toEqual({
      PATH: '/usr/bin',
      HOME: '/Users/tester',
      ANTHROPIC_API_KEY: 'provider-key',
      CLAUDE_CONFIG_DIR: '/tmp/claude',
    });
    expect(isolated.SSH_AUTH_SOCK).toBeUndefined();
    expect(isolated.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(isolated.GITHUB_TOKEN).toBeUndefined();
    expect(isolated.KUBECONFIG).toBeUndefined();
  });
});
