import { describe, expect, it } from 'vitest';
import type { Bot, McpServerRecord } from '@singularity/contracts';
import {
  countEnabledMcpForBot,
  formatMcpEndpoint,
  formatPluginFormatLabel,
  formatSourceKindLabel,
  isMcpEnabledForBot,
  isSkillEnabledForBot,
  nextBotMcpOverrides,
  nextBotSkillOverrides,
  parseKeyValueLines,
  parseMcpImportSnippet,
} from './plugins-helpers';

const baseBot: Bot = {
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
    mode: 'workspace_auto',
    rules: [],
  },
  isolationEnabled: true,
  mcpOverrides: {},
  skillOverrides: {},
  archivedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const stdioServer: McpServerRecord = {
  id: 'mcp_1',
  workspaceId: 'ws_1',
  pluginId: null,
  name: 'GitHub',
  config: {
    id: 'github',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${secret:GITHUB_TOKEN}' },
  },
  enabled: true,
  lastHealth: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('plugins-helpers', () => {
  it('evaluates per-Bot MCP server access with app-level and override precedence', () => {
    expect(isMcpEnabledForBot(stdioServer, baseBot)).toBe(true);
    expect(isMcpEnabledForBot({ ...stdioServer, enabled: false }, baseBot)).toBe(false);
    expect(isMcpEnabledForBot(stdioServer, { ...baseBot, mcpOverrides: { mcp_1: false } })).toBe(
      false,
    );
    expect(isMcpEnabledForBot(stdioServer, { ...baseBot, mcpOverrides: { github: false } })).toBe(
      false,
    );
    expect(countEnabledMcpForBot([stdioServer], baseBot)).toBe(1);

    const updated = nextBotMcpOverrides(
      { ...baseBot, mcpOverrides: { github: false } },
      stdioServer,
      true,
    );
    expect(updated).toEqual({ mcp_1: true });
  });

  it('evaluates and updates per-Bot skill overrides', () => {
    expect(isSkillEnabledForBot('pr-review', baseBot)).toBe(true);
    const next = nextBotSkillOverrides(baseBot, 'pr-review', false);
    expect(next).toEqual({ 'pr-review': false });
    expect(isSkillEnabledForBot('pr-review', { ...baseBot, skillOverrides: next })).toBe(false);
  });

  it('formats MCP endpoint safely without exposing env or headers', () => {
    expect(formatMcpEndpoint(stdioServer.config)).toBe(
      'npx -y @modelcontextprotocol/server-github',
    );
    expect(
      formatMcpEndpoint({
        id: 'remote',
        transport: 'http',
        url: 'https://mcp.example.com/sse',
        headers: { Authorization: 'Bearer ${secret:API_KEY}' },
      }),
    ).toBe('https://mcp.example.com/sse');
  });

  it('parses KEY=VALUE lines and ignores comments/blank lines', () => {
    expect(
      parseKeyValueLines(
        '# comment\nGITHUB_TOKEN=${secret:GITHUB_TOKEN}\n\nX_API_KEY=foo=bar\ninvalidline',
      ),
    ).toEqual({
      GITHUB_TOKEN: '${secret:GITHUB_TOKEN}',
      X_API_KEY: 'foo=bar',
    });
  });

  it('validates and parses MCP JSON import snippets', () => {
    const valid = parseMcpImportSnippet(
      JSON.stringify({
        mcpServers: {
          filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'] },
        },
      }),
    );
    expect(Object.keys(valid.mcpServers)).toEqual(['filesystem']);

    expect(() => parseMcpImportSnippet('{ bad')).toThrow(/Invalid JSON/);
    expect(() => parseMcpImportSnippet('{}')).toThrow(/mcpServers/);
    expect(() => parseMcpImportSnippet('{"mcpServers":{}}')).toThrow(/empty/);
  });

  it('formats source kind and plugin format labels cleanly', () => {
    expect(formatSourceKindLabel('local')).toBe('Local');
    expect(formatSourceKindLabel('git')).toBe('Git');
    expect(formatSourceKindLabel('catalog')).toBe('Catalog');
    expect(formatPluginFormatLabel('native')).toBe('Native');
    expect(formatPluginFormatLabel('claude-compat')).toBe('Claude Compat');
    expect(formatPluginFormatLabel('agents-compat')).toBe('.agents Compat');
    expect(formatPluginFormatLabel('skill-folder')).toBe('Skill Folder');
  });
});
