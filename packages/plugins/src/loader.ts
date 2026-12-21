import fs from 'node:fs/promises';
import path from 'node:path';
import {
  HookConfigSchema,
  ImportMcpJsonInputSchema,
  McpServerConfigSchema,
  PluginManifestSchema,
  type CapabilityReview,
  type HookConfig,
  type HookEvent,
  type ImportMcpJsonInput,
  type McpServerConfig,
  type PluginFormat,
  type PluginManifest,
  type PluginSecretDeclaration,
  type PluginSourceKind,
} from '@singularity/contracts';
import { extractSecretRefs, type SecretStore } from './secrets.js';
import { parseSkillFrontmatter } from './skills.js';

export interface LoadedPluginBundle {
  manifest: PluginManifest;
  format: PluginFormat;
  installPath: string;
  hasAgentsRules: boolean;
  agentsRulesPath?: string;
}

const CLAUDE_EVENT_MAP: Record<string, HookEvent> = {
  PreToolUse: 'before_tool',
  PostToolUse: 'after_tool',
  UserPromptSubmit: 'before_turn',
  Stop: 'after_turn',
  Notification: 'on_message',
  ApprovalRequested: 'on_approval_requested',
  RoutineTrigger: 'on_routine_trigger',
  before_turn: 'before_turn',
  after_turn: 'after_turn',
  before_tool: 'before_tool',
  after_tool: 'after_tool',
  on_message: 'on_message',
  on_approval_requested: 'on_approval_requested',
  on_routine_trigger: 'on_routine_trigger',
};

export interface LoadPluginOptions {
  /**
   * Optional hard-deny predicate (e.g. `@singularity/acp`'s `isHardDeniedPath`).
   * When provided, every symlinked manifest, MCP config, hooks config, AGENTS.md,
   * or SKILL.md inside the plugin directory is realpath-checked before reading.
   */
  isPathHardDenied?: (resolvedRealPath: string) => boolean;
  onDeniedSymlink?: (candidatePath: string, realPath: string) => void;
}

async function resolveAllowedPluginPath(
  candidatePath: string,
  opts?: LoadPluginOptions,
): Promise<string | null> {
  if (!opts?.isPathHardDenied) {
    return candidatePath;
  }
  try {
    const real = await fs.realpath(candidatePath);
    if (opts.isPathHardDenied(real)) {
      opts.onDeniedSymlink?.(candidatePath, real);
      return null;
    }
    return real;
  } catch {
    return null;
  }
}

async function fileExists(filePath: string, opts?: LoadPluginOptions): Promise<boolean> {
  try {
    const allowed = await resolveAllowedPluginPath(filePath, opts);
    if (!allowed) return false;
    const stat = await fs.stat(allowed);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function dirExists(dirPath: string, opts?: LoadPluginOptions): Promise<boolean> {
  try {
    const allowed = await resolveAllowedPluginPath(dirPath, opts);
    if (!allowed) return false;
    const stat = await fs.stat(allowed);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function readJsonFile(filePath: string): Promise<unknown> {
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw) as unknown;
}

function slugifyPluginId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'local-plugin';
}

/**
 * Parses a standard MCP JSON snippet (`{ "mcpServers": { ... } }`) into validated
 * Singularity `McpServerConfig[]` descriptors (supporting both `stdio` and `http`).
 */
export function parseMcpJsonSnippet(input: string | ImportMcpJsonInput): McpServerConfig[] {
  const rawObj = typeof input === 'string' ? (JSON.parse(input) as unknown) : input;
  const parsed = ImportMcpJsonInputSchema.parse(rawObj);
  const configs: McpServerConfig[] = [];

  for (const [id, entry] of Object.entries(parsed.mcpServers)) {
    const inferredTransport =
      entry.transport ?? (entry.url && !entry.command ? 'http' : 'stdio');

    if (inferredTransport === 'http') {
      if (!entry.url) {
        throw new Error(`MCP server "${id}" uses http transport but is missing "url"`);
      }
      configs.push(
        McpServerConfigSchema.parse({
          id,
          name: id,
          transport: 'http',
          url: entry.url,
          headers: entry.headers ?? {},
        }),
      );
    } else {
      if (!entry.command) {
        throw new Error(`MCP server "${id}" uses stdio transport but is missing "command"`);
      }
      configs.push(
        McpServerConfigSchema.parse({
          id,
          name: id,
          transport: 'stdio',
          command: entry.command,
          args: entry.args ?? [],
          env: entry.env ?? {},
        }),
      );
    }
  }

  return configs;
}

function parseCompatHooksJson(raw: unknown): HookConfig[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => HookConfigSchema.parse(item));
  }
  if (!raw || typeof raw !== 'object') {
    return [];
  }

  const obj = raw as Record<string, unknown>;
  const hooksContainer =
    obj.hooks && typeof obj.hooks === 'object' && !Array.isArray(obj.hooks)
      ? (obj.hooks as Record<string, unknown>)
      : Array.isArray(obj.hooks)
        ? obj.hooks
        : obj;

  if (Array.isArray(hooksContainer)) {
    return hooksContainer.map((item) => HookConfigSchema.parse(item));
  }

  const results: HookConfig[] = [];
  for (const [eventKey, entries] of Object.entries(hooksContainer)) {
    const mappedEvent = CLAUDE_EVENT_MAP[eventKey];
    if (!mappedEvent || !Array.isArray(entries)) {
      continue;
    }

    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const matcher = typeof rec.matcher === 'string' ? rec.matcher : undefined;

      // Claude format: { matcher?: "...", hooks: [{ type: "command", command: "...", timeout?: 5000 }] }
      if (Array.isArray(rec.hooks)) {
        for (const inner of rec.hooks) {
          if (!inner || typeof inner !== 'object') continue;
          const innerRec = inner as Record<string, unknown>;
          if (typeof innerRec.command !== 'string' || !innerRec.command.trim()) continue;
          const timeoutMs =
            typeof innerRec.timeoutMs === 'number'
              ? innerRec.timeoutMs
              : typeof innerRec.timeout === 'number'
                ? innerRec.timeout < 100
                  ? innerRec.timeout * 1000
                  : innerRec.timeout
                : undefined;
          results.push(
            HookConfigSchema.parse({
              event: mappedEvent,
              ...(matcher ? { matcher } : {}),
              command: innerRec.command,
              ...(timeoutMs ? { timeoutMs } : {}),
              ...(innerRec.failMode === 'fail_closed' || innerRec.failMode === 'fail_open'
                ? { failMode: innerRec.failMode }
                : {}),
            }),
          );
        }
      } else if (typeof rec.command === 'string' && rec.command.trim()) {
        results.push(
          HookConfigSchema.parse({
            event: mappedEvent,
            ...(matcher ? { matcher } : {}),
            command: rec.command,
            ...(typeof rec.timeoutMs === 'number' ? { timeoutMs: rec.timeoutMs } : {}),
            ...(rec.failMode === 'fail_closed' || rec.failMode === 'fail_open'
              ? { failMode: rec.failMode }
              : {}),
          }),
        );
      }
    }
  }

  return results;
}

async function discoverRelativeSkillFolders(
  pluginDir: string,
  opts?: LoadPluginOptions,
): Promise<string[]> {
  const skillPaths: string[] = [];
  const candidates = [
    path.join(pluginDir, 'skills'),
    path.join(pluginDir, '.agents', 'skills'),
  ];

  for (const base of candidates) {
    if (!(await dirExists(base, opts))) continue;
    const entries = await fs.readdir(base, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillDir = path.join(base, entry.name);
      if (!(await resolveAllowedPluginPath(skillDir, opts))) continue;
      const skillMd = path.join(skillDir, 'SKILL.md');
      if (await fileExists(skillMd, opts)) {
        const rel = `./${path.relative(pluginDir, skillDir).split(path.sep).join('/')}`;
        skillPaths.push(rel);
      }
    }
  }

  return skillPaths;
}

function mergeSecretDeclarations(
  explicit: PluginSecretDeclaration[],
  mcpServers: McpServerConfig[],
): PluginSecretDeclaration[] {
  const byKey = new Map<string, PluginSecretDeclaration>();
  for (const decl of explicit) {
    byKey.set(decl.key, decl);
  }
  for (const ref of extractSecretRefs(mcpServers)) {
    if (!byKey.has(ref)) {
      byKey.set(ref, {
        key: ref,
        label: ref,
        required: true,
        description: 'Referenced by plugin MCP configuration',
      });
    }
  }
  return Array.from(byKey.values());
}

/**
 * Loads a Plugin bundle from a local directory, supporting:
 *   1. Native Singularity manifest (`singularity-plugin.json`)
 *   2. Claude / `.agents` compatibility bundles (`.claude-plugin/plugin.json`,
 *      `.agents/plugin.json`, `plugin.json`, `.mcp.json`, `hooks/hooks.json`, `skills/*\/SKILL.md`, `AGENTS.md`)
 *   3. Standalone Skill folders (`SKILL.md` at directory root)
 */
export async function loadPluginFromDirectory(
  dirPath: string,
  opts?: LoadPluginOptions,
): Promise<LoadedPluginBundle> {
  const installPath = path.resolve(dirPath);
  const stat = await fs.stat(installPath);
  if (!stat.isDirectory()) {
    throw new Error(`Plugin path "${dirPath}" is not a directory`);
  }

  const agentsPath = path.join(installPath, 'AGENTS.md');
  const hasAgentsRules = await fileExists(agentsPath, opts);

  // 1. Native manifest (`singularity-plugin.json`)
  const nativeManifestPath = path.join(installPath, 'singularity-plugin.json');
  if (await fileExists(nativeManifestPath, opts)) {
    const raw = await readJsonFile(nativeManifestPath);
    const parsed = PluginManifestSchema.parse(raw);
    const mergedSecrets = mergeSecretDeclarations(parsed.secrets, parsed.contributes.mcpServers);
    return {
      manifest: {
        ...parsed,
        secrets: mergedSecrets,
      },
      format: 'native',
      installPath,
      hasAgentsRules,
      ...(hasAgentsRules ? { agentsRulesPath: agentsPath } : {}),
    };
  }

  // 2. Claude / `.agents` compatibility layout
  const claudeManifestPath = path.join(installPath, '.claude-plugin', 'plugin.json');
  const agentsManifestPath = path.join(installPath, '.agents', 'plugin.json');
  const rootPluginJsonPath = path.join(installPath, 'plugin.json');
  const hasClaudeManifest = await fileExists(claudeManifestPath, opts);
  const hasAgentsManifest = await fileExists(agentsManifestPath, opts);
  const hasRootPluginJson = await fileExists(rootPluginJsonPath, opts);
  const hasAgentsDir = await dirExists(path.join(installPath, '.agents'), opts);

  const mcpCandidatePaths = [
    path.join(installPath, '.mcp.json'),
    path.join(installPath, '.claude-plugin', '.mcp.json'),
    path.join(installPath, '.agents', '.mcp.json'),
  ];
  let mcpJsonPath: string | null = null;
  for (const candidate of mcpCandidatePaths) {
    if (await fileExists(candidate, opts)) {
      mcpJsonPath = candidate;
      break;
    }
  }

  const hooksCandidatePaths = [
    path.join(installPath, 'hooks', 'hooks.json'),
    path.join(installPath, '.claude-plugin', 'hooks.json'),
    path.join(installPath, '.agents', 'hooks', 'hooks.json'),
  ];
  let hooksJsonPath: string | null = null;
  for (const candidate of hooksCandidatePaths) {
    if (await fileExists(candidate, opts)) {
      hooksJsonPath = candidate;
      break;
    }
  }

  const discoveredSkills = await discoverRelativeSkillFolders(installPath, opts);
  const isCompatBundle =
    hasClaudeManifest ||
    hasAgentsManifest ||
    hasRootPluginJson ||
    mcpJsonPath !== null ||
    hooksJsonPath !== null ||
    discoveredSkills.length > 0 ||
    hasAgentsDir;

  if (isCompatBundle) {
    const metaPath = hasClaudeManifest
      ? claudeManifestPath
      : hasAgentsManifest
        ? agentsManifestPath
        : hasRootPluginJson
          ? rootPluginJsonPath
          : null;

    let rawMeta: Record<string, unknown> = {};
    if (metaPath) {
      const loaded = await readJsonFile(metaPath);
      if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
        rawMeta = loaded as Record<string, unknown>;
      }
    }

    const folderName = path.basename(installPath);
    const name =
      typeof rawMeta.name === 'string' && rawMeta.name.trim() ? rawMeta.name.trim() : folderName;
    const id =
      typeof rawMeta.id === 'string' && rawMeta.id.trim()
        ? rawMeta.id.trim()
        : slugifyPluginId(name);
    const version =
      typeof rawMeta.version === 'string' && rawMeta.version.trim()
        ? rawMeta.version.trim()
        : '0.1.0';
    const description =
      typeof rawMeta.description === 'string' ? rawMeta.description.trim() : '';

    const mcpServers = mcpJsonPath
      ? parseMcpJsonSnippet(await fs.readFile(mcpJsonPath, 'utf8'))
      : [];
    const hooks = hooksJsonPath ? parseCompatHooksJson(await readJsonFile(hooksJsonPath)) : [];

    const explicitSecrets = Array.isArray(rawMeta.secrets)
      ? (rawMeta.secrets as PluginSecretDeclaration[])
      : [];

    const manifest = PluginManifestSchema.parse({
      id,
      name,
      version,
      description,
      secrets: mergeSecretDeclarations(explicitSecrets, mcpServers),
      contributes: {
        mcpServers,
        skills: discoveredSkills,
        hooks,
        drivers: [],
        connectors: [],
      },
    });

    const format: PluginFormat =
      hasAgentsManifest || (hasAgentsDir && !hasClaudeManifest)
        ? 'agents-compat'
        : 'claude-compat';

    return {
      manifest,
      format,
      installPath,
      hasAgentsRules,
      ...(hasAgentsRules ? { agentsRulesPath: agentsPath } : {}),
    };
  }

  // 3. Standalone Skill folder (`SKILL.md` at root)
  const rootSkillMdPath = path.join(installPath, 'SKILL.md');
  if (await fileExists(rootSkillMdPath, opts)) {
    const rawSkill = await fs.readFile(rootSkillMdPath, 'utf8');
    const parsedSkill = parseSkillFrontmatter(rawSkill, path.basename(installPath));
    const manifest = PluginManifestSchema.parse({
      id: `skill.${slugifyPluginId(parsedSkill.name)}`,
      name: parsedSkill.name,
      version: '0.1.0',
      description: parsedSkill.description,
      secrets: [],
      contributes: {
        mcpServers: [],
        skills: ['.'],
        hooks: [],
        drivers: [],
        connectors: [],
      },
    });
    return {
      manifest,
      format: 'skill-folder',
      installPath,
      hasAgentsRules,
      ...(hasAgentsRules ? { agentsRulesPath: agentsPath } : {}),
    };
  }

  throw new Error(
    `No recognized Singularity, Claude/.agents plugin manifest, or SKILL.md found in "${dirPath}"`,
  );
}

export interface BuildCapabilityReviewInput {
  bundle: LoadedPluginBundle;
  sourceKind: PluginSourceKind;
  sourceUri: string;
  secretStore?: SecretStore;
}

/**
 * Computes the Capability Review Card metadata for a plugin bundle prior to installation.
 * Any plugin defining executable surfaces (MCP commands, hooks, connectors, or drivers)
 * requires explicit user approval (`requiresReview: true`).
 */
export async function buildCapabilityReview(
  input: BuildCapabilityReviewInput,
): Promise<CapabilityReview> {
  const { manifest, format, hasAgentsRules } = input.bundle;

  const mcpCommands = manifest.contributes.mcpServers.map((server) =>
    server.transport === 'stdio'
      ? {
          id: server.id,
          ...(server.name ? { name: server.name } : {}),
          transport: 'stdio' as const,
          command: server.command,
          args: server.args,
        }
      : {
          id: server.id,
          ...(server.name ? { name: server.name } : {}),
          transport: 'http' as const,
          url: server.url,
        },
  );

  const hooks = manifest.contributes.hooks;
  const connectors = manifest.contributes.connectors.map((c) => ({
    id: c.id,
    entry: c.entry,
  }));
  const drivers = manifest.contributes.drivers;

  const requiresReview =
    mcpCommands.length > 0 || hooks.length > 0 || connectors.length > 0 || drivers.length > 0;

  const mergedSecrets = mergeSecretDeclarations(manifest.secrets, manifest.contributes.mcpServers);
  const requestedSecrets = await Promise.all(
    mergedSecrets.map(async (decl) => ({
      key: decl.key,
      label: decl.label,
      required: decl.required,
      ...(decl.description ? { description: decl.description } : {}),
      hasValue: input.secretStore ? await input.secretStore.has(decl.key) : false,
    })),
  );

  return {
    pluginId: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    sourceKind: input.sourceKind,
    sourceUri: input.sourceUri,
    format,
    requiresReview,
    executables: {
      mcpCommands,
      hooks,
      connectors,
      drivers,
    },
    requestedSecrets,
    skills: manifest.contributes.skills,
    hasAgentsRules,
    manifest,
  };
}
