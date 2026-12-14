import type { Bot, McpServerConfig, McpServerRecord, PluginRecord } from '@singularity/contracts';

/**
 * Checks whether an app-level MCP Server is effectively enabled for a given Bot.
 * Respects app-level `server.enabled` first, then checks `bot.mcpOverrides` by
 * server record ID or config ID.
 */
export function isMcpEnabledForBot(server: McpServerRecord, bot: Bot): boolean {
  if (!server.enabled) return false;
  if (Object.prototype.hasOwnProperty.call(bot.mcpOverrides, server.id)) {
    return bot.mcpOverrides[server.id] !== false;
  }
  if (Object.prototype.hasOwnProperty.call(bot.mcpOverrides, server.config.id)) {
    return bot.mcpOverrides[server.config.id] !== false;
  }
  return true;
}

/**
 * Computes the next `mcpOverrides` map for a Bot when toggling an MCP Server.
 * Uses `server.id` as the canonical key and clears stale `config.id` duplicate if different.
 */
export function nextBotMcpOverrides(
  bot: Bot,
  server: McpServerRecord,
  enabled: boolean,
): Record<string, boolean> {
  const next = { ...bot.mcpOverrides };
  if (server.config.id !== server.id) {
    delete next[server.config.id];
  }
  next[server.id] = enabled;
  return next;
}

/**
 * Checks whether a Skill is enabled for a given Bot (defaults to true unless explicitly false).
 */
export function isSkillEnabledForBot(skillName: string, bot: Bot): boolean {
  return bot.skillOverrides[skillName] !== false;
}

/**
 * Computes the next `skillOverrides` map for a Bot when toggling a Skill.
 */
export function nextBotSkillOverrides(
  bot: Bot,
  skillName: string,
  enabled: boolean,
): Record<string, boolean> {
  return {
    ...bot.skillOverrides,
    [skillName]: enabled,
  };
}

/**
 * Returns a safe display summary of an MCP Server configuration without ever
 * exposing env values or HTTP header values.
 */
export function formatMcpEndpoint(config: McpServerConfig): string {
  if (config.transport === 'stdio') {
    return [config.command, ...config.args].join(' ');
  }
  return config.url;
}

/**
 * Parses multiline `KEY=VALUE` text into a plain string record, ignoring blank lines and comments.
 */
export function parseKeyValueLines(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (key) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Parses a standard `{ "mcpServers": { ... } }` JSON snippet for import.
 */
export function parseMcpImportSnippet(raw: string): { mcpServers: Record<string, unknown> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON. Paste a valid { "mcpServers": { ... } } snippet.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected a JSON object with an "mcpServers" property.');
  }
  const obj = parsed as Record<string, unknown>;
  const servers = obj.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error('JSON must contain an "mcpServers" object mapping server names to configs.');
  }
  const keys = Object.keys(servers as Record<string, unknown>);
  if (keys.length === 0) {
    throw new Error('"mcpServers" is empty.');
  }
  return { mcpServers: servers as Record<string, unknown> };
}

export function formatSourceKindLabel(kind: PluginRecord['sourceKind']): string {
  if (kind === 'local') return 'Local';
  if (kind === 'git') return 'Git';
  return 'Catalog';
}

export function formatPluginFormatLabel(format: string | undefined): string {
  if (!format || format === 'native') return 'Native';
  if (format === 'skill-folder' || format === 'skill-only' || format === 'skill') {
    return 'Skill Folder';
  }
  if (format === 'claude-compat') return 'Claude Compat';
  if (format === 'agents-compat') return '.agents Compat';
  return 'Claude / .agents Compat';
}

export function countEnabledMcpForBot(servers: McpServerRecord[], bot: Bot): number {
  return servers.filter((s) => isMcpEnabledForBot(s, bot)).length;
}
