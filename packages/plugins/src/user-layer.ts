import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  HookConfigSchema,
  type CapabilityReview,
  type CapabilityReviewMcpCommand,
  type HookConfig,
  type HookEvent,
  type McpServerConfig,
  type PluginManifest,
  type RulesDocument,
  type RulesSource,
  type UserLayerExecutableItem,
  type UserLayerItemRecord,
  type UserLayerReviewStatus,
  type UserLayerSummary,
  type UserLayerWarning,
} from '@singularity/contracts';
import type { RegisteredHook } from './hooks.js';
import { buildCapabilityReview, loadPluginFromDirectory, parseMcpJsonSnippet } from './loader.js';
import { extractSecretRefs, type SecretStore } from './secrets.js';
import { parseRulesFrontmatter, parseSkillFrontmatter, type UserSkillCandidate } from './skills.js';

export const USER_LAYER_RULES_MAX_BYTES = 32_768;
export const DEFAULT_USER_AGENTS_DIR = path.join(os.homedir(), '.agents');

export function resolveDefaultUserAgentsDir(): string {
  return path.join(os.homedir(), '.agents');
}

export class SymlinkLoopError extends Error {
  public readonly targetPath: string;

  constructor(targetPath: string, message?: string) {
    super(message ?? `Symlink loop detected at "${targetPath}"`);
    this.name = 'SymlinkLoopError';
    this.targetPath = targetPath;
  }
}

export type ExecutableDigestPayload =
  | {
      kind: 'mcp';
      config: McpServerConfig;
    }
  | {
      kind: 'hooks';
      hooks: HookConfig[];
    }
  | {
      kind: 'plugin';
      pluginId: string;
      executables: {
        mcpServers: McpServerConfig[];
        hooks: HookConfig[];
        connectors: PluginManifest['contributes']['connectors'];
        drivers: PluginManifest['contributes']['drivers'];
      };
    };

export interface ApprovedUserMcpServer {
  itemKey: string;
  config: McpServerConfig;
  sourcePath: string;
  source: 'user_mcp' | 'user_plugin';
}

export interface ScanUserLayerInput {
  userAgentsDir?: string;
  enabled: boolean;
  storedItems?: UserLayerItemRecord[];
  existingWorkspaceMcpIds?: string[];
  secretStore?: SecretStore;
  /**
   * Optional host hard-deny predicate injected by daemon (e.g. `@singularity/acp`'s `isHardDeniedPath`).
   * Keeps `@singularity/plugins` decoupled from `@singularity/acp`.
   */
  isPathHardDenied?: (resolvedRealPath: string) => boolean;
}

export interface ScannedUserLayer {
  summary: UserLayerSummary;
  rulesDocument: RulesDocument;
  directSkills: UserSkillCandidate[];
  pluginSkills: Array<UserSkillCandidate & { pluginId: string }>;
  readOnlyPaths: string[];
  approvedMcpServers: ApprovedUserMcpServer[];
  approvedHooks: RegisteredHook[];
  allWarnings: UserLayerWarning[];
  fingerprint: string;
}

const CLAUDE_HOOK_EVENT_MAP: Record<string, HookEvent> = {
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

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalizeJson(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort(compareCodeUnits)) {
    const entry = obj[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeJson(entry);
    }
  }
  return sorted;
}

function normalizeMcpForDigest(config: McpServerConfig): Record<string, unknown> {
  if (config.transport === 'stdio') {
    return {
      id: config.id,
      transport: 'stdio',
      command: config.command,
      args: [...config.args],
      env: { ...config.env },
    };
  }
  return {
    id: config.id,
    transport: 'http',
    url: config.url,
    headers: { ...config.headers },
  };
}

function normalizeHooksForDigest(hooks: HookConfig[]): Array<Record<string, unknown>> {
  return hooks
    .map((h) => ({
      event: h.event,
      matcher: h.matcher ?? null,
      command: h.command,
      timeoutMs: h.timeoutMs ?? 5_000,
      failMode: h.failMode ?? null,
    }))
    .sort((a, b) => {
      const eventCmp = compareCodeUnits(a.event, b.event);
      if (eventCmp !== 0) return eventCmp;
      const matcherCmp = compareCodeUnits(a.matcher ?? '', b.matcher ?? '');
      if (matcherCmp !== 0) return matcherCmp;
      const cmdCmp = compareCodeUnits(a.command, b.command);
      if (cmdCmp !== 0) return cmdCmp;
      const timeoutCmp = a.timeoutMs - b.timeoutMs;
      if (timeoutCmp !== 0) return timeoutCmp;
      return compareCodeUnits(a.failMode ?? '', b.failMode ?? '');
    });
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * Computes a deterministic SHA-256 lowercase hex digest over canonicalized JSON
 * (recursively sorted object keys, preserved array order) for a User Layer executable.
 */
export function computeExecutableDigest(payload: ExecutableDigestPayload): string {
  let normalized: Record<string, unknown>;
  if (payload.kind === 'mcp') {
    normalized = {
      kind: 'mcp',
      config: normalizeMcpForDigest(payload.config),
    };
  } else if (payload.kind === 'hooks') {
    normalized = {
      kind: 'hooks',
      hooks: normalizeHooksForDigest(payload.hooks),
    };
  } else {
    normalized = {
      kind: 'plugin',
      pluginId: payload.pluginId,
      executables: {
        mcpServers: payload.executables.mcpServers.map((s) => normalizeMcpForDigest(s)),
        hooks: normalizeHooksForDigest(payload.executables.hooks),
        connectors: payload.executables.connectors,
        drivers: payload.executables.drivers,
      },
    };
  }

  return sha256Hex(JSON.stringify(canonicalizeJson(normalized)));
}

function getErrCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/**
 * Resolves symlinks for `candidatePath`, throwing `SymlinkLoopError` on `ELOOP`
 * and returning `null` when the target does not exist (e.g. missing or dangling symlink).
 */
export async function resolveRealPathSafe(candidatePath: string): Promise<string | null> {
  try {
    return await fs.realpath(candidatePath);
  } catch (err) {
    const code = getErrCode(err);
    if (code === 'ELOOP') {
      throw new SymlinkLoopError(candidatePath);
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    throw err;
  }
}

async function resolveAllowedRealPath(params: {
  candidatePath: string;
  isPathHardDenied?: (resolvedRealPath: string) => boolean;
  warnings: UserLayerWarning[];
}): Promise<string | null> {
  let realPath: string | null;
  try {
    realPath = await resolveRealPathSafe(params.candidatePath);
  } catch (err) {
    if (err instanceof SymlinkLoopError) {
      params.warnings.push({
        code: 'symlink_loop',
        path: params.candidatePath,
        message: err.message,
      });
      return null;
    }
    throw err;
  }

  if (!realPath) {
    return null;
  }

  if (params.isPathHardDenied?.(realPath)) {
    params.warnings.push({
      code: 'symlink_denied',
      path: params.candidatePath,
      message: `Symlink target "${realPath}" falls inside a hard-denied path and was skipped.`,
    });
    return null;
  }

  return realPath;
}

function truncateUtf8OnLineBoundary(
  text: string,
  maxBytes: number,
): {
  content: string;
  truncated: boolean;
} {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { content: text, truncated: false };
  }

  const lines = text.split('\n');
  const kept: string[] = [];
  let usedBytes = 0;

  for (const line of lines) {
    const sepBytes = kept.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (usedBytes + sepBytes + lineBytes > maxBytes) {
      break;
    }
    kept.push(line);
    usedBytes += sepBytes + lineBytes;
  }

  if (kept.length > 0) {
    return { content: kept.join('\n'), truncated: true };
  }

  // Fallback when a single line exceeds `maxBytes`: truncate on a UTF-8 code-point boundary
  let out = '';
  let bytes = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (bytes + charBytes > maxBytes) break;
    out += char;
    bytes += charBytes;
  }
  return { content: out, truncated: true };
}

/**
 * Reads and merges `<userAgentsDir>/AGENTS.md` and sorted `<userAgentsDir>/rules/*.md`.
 * - Skips dotfiles, non-`.md` files, and files whose frontmatter sets `alwaysApply: false`.
 * - Enforces a hard 32,768-byte UTF-8 cap, truncating cleanly on a line boundary.
 */
export async function readUserRulesDocument(
  userAgentsDir?: string,
  opts?: { isPathHardDenied?: (resolvedRealPath: string) => boolean },
): Promise<{ document: RulesDocument; warnings: UserLayerWarning[]; readOnlyPaths: string[] }> {
  const rootPath = path.resolve(userAgentsDir ?? resolveDefaultUserAgentsDir());
  const warnings: UserLayerWarning[] = [];
  const readOnlyPathsSet = new Set<string>();

  const rootRealPath = await resolveAllowedRealPath({
    candidatePath: rootPath,
    isPathHardDenied: opts?.isPathHardDenied,
    warnings,
  });

  if (!rootRealPath) {
    return {
      document: {
        scope: 'user',
        path: rootPath,
        exists: false,
        content: '',
        updatedAt: null,
        readOnly: true,
        truncated: false,
        sources: [],
      },
      warnings,
      readOnlyPaths: [],
    };
  }

  const candidateFiles: Array<{ filePath: string; label: string; isAgentsMd: boolean }> = [
    { filePath: path.join(rootRealPath, 'AGENTS.md'), label: 'AGENTS.md', isAgentsMd: true },
  ];

  const rulesDir = path.join(rootRealPath, 'rules');
  const rulesDirReal = await resolveAllowedRealPath({
    candidatePath: rulesDir,
    isPathHardDenied: opts?.isPathHardDenied,
    warnings,
  });

  if (rulesDirReal) {
    try {
      const rulesStat = await fs.stat(rulesDirReal);
      if (rulesStat.isDirectory()) {
        readOnlyPathsSet.add(rulesDirReal);
        const entries = await fs.readdir(rulesDirReal, { withFileTypes: true });
        entries.sort((a, b) => compareCodeUnits(a.name, b.name));
        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue;
          if (!entry.name.toLowerCase().endsWith('.md')) continue;
          candidateFiles.push({
            filePath: path.join(rulesDirReal, entry.name),
            label: `rules/${entry.name}`,
            isAgentsMd: false,
          });
        }
      }
    } catch {
      // Missing or unreadable rules dir — leave candidateFiles with AGENTS.md only
    }
  }

  const sections: string[] = [];
  const sources: RulesSource[] = [];
  let latestMtimeMs = 0;

  for (const candidate of candidateFiles) {
    const resolvedFile = await resolveAllowedRealPath({
      candidatePath: candidate.filePath,
      isPathHardDenied: opts?.isPathHardDenied,
      warnings,
    });
    if (!resolvedFile) continue;

    try {
      const stat = await fs.stat(resolvedFile);
      if (!stat.isFile()) continue;
      if (
        path.dirname(resolvedFile) !== rootRealPath &&
        path.dirname(resolvedFile) !== rulesDirReal
      ) {
        readOnlyPathsSet.add(path.dirname(resolvedFile));
      }

      const raw = await fs.readFile(resolvedFile, 'utf8');
      const parsed = parseRulesFrontmatter(raw);
      if (parsed.alwaysApply === false) {
        continue;
      }

      const body = (parsed.hasFrontmatter ? parsed.body : raw.replace(/\r\n/g, '\n')).trimEnd();
      if (body.trim().length === 0) {
        continue;
      }

      const byteSize = Buffer.byteLength(body, 'utf8');
      sources.push({
        path: resolvedFile,
        label: candidate.label,
        byteSize,
      });
      sections.push(candidate.isAgentsMd ? body : `### ${candidate.label}\n\n${body}`);
      if (stat.mtimeMs > latestMtimeMs) {
        latestMtimeMs = stat.mtimeMs;
      }
    } catch (err) {
      warnings.push({
        code: 'parse_error',
        path: candidate.filePath,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (sources.length === 0) {
    return {
      document: {
        scope: 'user',
        path: rootRealPath,
        exists: false,
        content: '',
        updatedAt: null,
        readOnly: true,
        truncated: false,
        sources: [],
      },
      warnings,
      readOnlyPaths: Array.from(readOnlyPathsSet),
    };
  }

  const combined = sections.join('\n\n');
  const { content, truncated } = truncateUtf8OnLineBoundary(combined, USER_LAYER_RULES_MAX_BYTES);
  if (truncated) {
    warnings.push({
      code: 'rules_truncated',
      path: rootRealPath,
      message: `User Layer rules exceeded ${USER_LAYER_RULES_MAX_BYTES} UTF-8 bytes and were truncated on a line boundary.`,
    });
  }

  return {
    document: {
      scope: 'user',
      path: rootRealPath,
      exists: true,
      content,
      updatedAt: new Date(latestMtimeMs).toISOString(),
      readOnly: true,
      truncated,
      sources,
    },
    warnings,
    readOnlyPaths: Array.from(readOnlyPathsSet),
  };
}

function parseUserHooksJson(raw: unknown): HookConfig[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => HookConfigSchema.parse(item));
  }
  if (!raw || typeof raw !== 'object') {
    throw new Error('Hooks JSON must be an object or array');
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
    const mappedEvent = CLAUDE_HOOK_EVENT_MAP[eventKey];
    if (!mappedEvent) continue;
    if (!Array.isArray(entries)) {
      throw new Error(`Hooks entry for event "${eventKey}" must be an array`);
    }

    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') {
        throw new Error(`Hook entry under "${eventKey}" must be an object`);
      }
      const rec = entry as Record<string, unknown>;
      const matcher = typeof rec.matcher === 'string' ? rec.matcher : undefined;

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
      } else {
        throw new Error(`Hook entry under "${eventKey}" is missing a valid command`);
      }
    }
  }

  return results;
}

function sanitizeMcpServerForReview(server: McpServerConfig): McpServerConfig {
  if (server.transport === 'stdio') {
    return {
      id: server.id,
      ...(server.name ? { name: server.name } : {}),
      transport: 'stdio',
      command: server.command,
      args: [...server.args],
      env: {},
    };
  }
  return {
    id: server.id,
    ...(server.name ? { name: server.name } : {}),
    transport: 'http',
    url: server.url,
    headers: {},
  };
}

function sanitizeCapabilityReview(review: CapabilityReview): CapabilityReview {
  return {
    ...review,
    manifest: {
      ...review.manifest,
      contributes: {
        ...review.manifest.contributes,
        mcpServers: review.manifest.contributes.mcpServers.map(sanitizeMcpServerForReview),
      },
    },
  };
}

function toReviewMcpCommand(config: McpServerConfig): CapabilityReviewMcpCommand {
  if (config.transport === 'stdio') {
    return {
      id: config.id,
      ...(config.name ? { name: config.name } : {}),
      transport: 'stdio',
      command: config.command,
      args: [...config.args],
    };
  }
  return {
    id: config.id,
    ...(config.name ? { name: config.name } : {}),
    transport: 'http',
    url: config.url,
  };
}

async function buildMcpCapabilityReview(params: {
  config: McpServerConfig;
  sourcePath: string;
  secretStore?: SecretStore;
}): Promise<CapabilityReview> {
  const secretRefs = extractSecretRefs(params.config);
  const requestedSecrets = await Promise.all(
    secretRefs.map(async (key) => ({
      key,
      label: key,
      required: true,
      description: 'Referenced by User Layer MCP configuration',
      hasValue: params.secretStore ? await params.secretStore.has(key) : false,
    })),
  );

  const sanitized = sanitizeMcpServerForReview(params.config);
  return {
    pluginId: `user:mcp:${params.config.id}`,
    name: params.config.name ?? params.config.id,
    version: '1.0.0',
    description: `User Layer MCP server from ${path.basename(params.sourcePath)}`,
    sourceKind: 'local',
    sourceUri: params.sourcePath,
    format: 'agents-compat',
    requiresReview: true,
    executables: {
      mcpCommands: [toReviewMcpCommand(params.config)],
      hooks: [],
      connectors: [],
      drivers: [],
    },
    requestedSecrets,
    skills: [],
    hasAgentsRules: false,
    manifest: {
      id: `user:mcp:${params.config.id}`,
      name: params.config.name ?? params.config.id,
      version: '1.0.0',
      description: '',
      secrets: requestedSecrets.map((s) => ({
        key: s.key,
        label: s.label,
        required: s.required,
        description: s.description,
      })),
      contributes: {
        mcpServers: [sanitized],
        skills: [],
        hooks: [],
        drivers: [],
        connectors: [],
      },
    },
  };
}

function buildHooksCapabilityReview(params: {
  hooks: HookConfig[];
  sourcePath: string;
}): CapabilityReview {
  return {
    pluginId: 'user:hooks',
    name: 'User Layer Hooks',
    version: '1.0.0',
    description: 'Lifecycle hooks from ~/.agents/hooks/hooks.json',
    sourceKind: 'local',
    sourceUri: params.sourcePath,
    format: 'agents-compat',
    requiresReview: true,
    executables: {
      mcpCommands: [],
      hooks: params.hooks,
      connectors: [],
      drivers: [],
    },
    requestedSecrets: [],
    skills: [],
    hasAgentsRules: false,
    manifest: {
      id: 'user:hooks',
      name: 'User Layer Hooks',
      version: '1.0.0',
      description: '',
      secrets: [],
      contributes: {
        mcpServers: [],
        skills: [],
        hooks: params.hooks,
        drivers: [],
        connectors: [],
      },
    },
  };
}

function deriveApprovalState(
  storedMap: Map<string, UserLayerItemRecord>,
  itemKey: string,
  digest: string,
): {
  enabled: boolean;
  approvedDigest: string | null;
  approvedAt: string | null;
  status: UserLayerReviewStatus;
} {
  const stored = storedMap.get(itemKey);
  if (!stored) {
    return {
      enabled: true,
      approvedDigest: null,
      approvedAt: null,
      status: 'pending_review',
    };
  }
  if (!stored.enabled) {
    return {
      enabled: false,
      approvedDigest: stored.approvedDigest,
      approvedAt: stored.approvedAt,
      status: 'disabled',
    };
  }
  if (stored.approvedDigest === digest) {
    return {
      enabled: true,
      approvedDigest: stored.approvedDigest,
      approvedAt: stored.approvedAt,
      status: 'approved',
    };
  }
  return {
    enabled: true,
    approvedDigest: stored.approvedDigest,
    approvedAt: stored.approvedAt,
    status: 'pending_review',
  };
}

function isInsideOrEqual(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

async function collectUserPluginPassiveSkills(params: {
  pluginRealPath: string;
  pluginId: string;
  contributedSkills: string[];
  isPathHardDenied?: (resolvedRealPath: string) => boolean;
  warnings: UserLayerWarning[];
}): Promise<Array<UserSkillCandidate & { pluginId: string }>> {
  const results: Array<UserSkillCandidate & { pluginId: string }> = [];
  const seenPaths = new Set<string>();

  const tryReadSkillMd = async (skillFilePath: string): Promise<void> => {
    const resolved = await resolveAllowedRealPath({
      candidatePath: skillFilePath,
      isPathHardDenied: params.isPathHardDenied,
      warnings: params.warnings,
    });
    if (!resolved || seenPaths.has(resolved)) return;
    try {
      const stat = await fs.stat(resolved);
      if (!stat.isFile()) return;
      const raw = await fs.readFile(resolved, 'utf8');
      const fallbackName = path.basename(path.dirname(skillFilePath));
      const parsed = parseSkillFrontmatter(raw, fallbackName);
      seenPaths.add(resolved);
      results.push({
        name: parsed.name,
        description: parsed.description,
        path: resolved,
        pluginId: params.pluginId,
      });
    } catch {
      // Ignore unreadable SKILL.md inside plugin bundle
    }
  };

  for (const relEntry of params.contributedSkills) {
    const candidate = path.resolve(params.pluginRealPath, relEntry);
    if (!isInsideOrEqual(params.pluginRealPath, candidate)) continue;

    const resolvedEntry = await resolveAllowedRealPath({
      candidatePath: candidate,
      isPathHardDenied: params.isPathHardDenied,
      warnings: params.warnings,
    });
    if (!resolvedEntry) continue;

    try {
      const stat = await fs.stat(resolvedEntry);
      if (stat.isFile() && path.basename(resolvedEntry).toUpperCase() === 'SKILL.MD') {
        await tryReadSkillMd(resolvedEntry);
      } else if (stat.isDirectory()) {
        const directSkill = path.join(resolvedEntry, 'SKILL.md');
        const beforeCount = results.length;
        await tryReadSkillMd(directSkill);
        if (results.length === beforeCount) {
          const entries = await fs.readdir(resolvedEntry, { withFileTypes: true });
          entries.sort((a, b) => compareCodeUnits(a.name, b.name));
          for (const entry of entries) {
            if (entry.name.startsWith('.')) continue;
            if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
            const nestedDirReal = await resolveAllowedRealPath({
              candidatePath: path.join(resolvedEntry, entry.name),
              isPathHardDenied: params.isPathHardDenied,
              warnings: params.warnings,
            });
            if (!nestedDirReal) continue;
            await tryReadSkillMd(path.join(nestedDirReal, 'SKILL.md'));
          }
        }
      }
    } catch {
      // Ignore unreadable contributed skill path
    }
  }

  return results;
}

function emptyScanResult(params: {
  enabled: boolean;
  rootPath: string;
  exists: boolean;
  scannedAt: string;
  warnings?: UserLayerWarning[];
}): ScannedUserLayer {
  const warnings = params.warnings ?? [];
  const rulesDocument: RulesDocument = {
    scope: 'user',
    path: params.rootPath,
    exists: false,
    content: '',
    updatedAt: null,
    readOnly: true,
    truncated: false,
    sources: [],
  };
  const summary: UserLayerSummary = {
    enabled: params.enabled,
    rootPath: params.rootPath,
    exists: params.exists,
    scannedAt: params.scannedAt,
    skillCount: 0,
    rules: {
      exists: false,
      fileCount: 0,
      byteSize: 0,
      truncated: false,
      sources: [],
    },
    executables: [],
    warnings,
  };
  const fingerprint = sha256Hex(
    JSON.stringify(
      canonicalizeJson({
        enabled: params.enabled,
        exists: params.exists,
        rules: '',
        directSkills: [],
        pluginSkills: [],
        readOnlyPaths: [],
        executables: [],
        approvedMcpServers: [],
        approvedHooks: [],
      }),
    ),
  );
  return {
    summary,
    rulesDocument,
    directSkills: [],
    pluginSkills: [],
    readOnlyPaths: [],
    approvedMcpServers: [],
    approvedHooks: [],
    allWarnings: warnings,
    fingerprint,
  };
}

/**
 * Scans the read-in-place User Layer (`~/.agents/` by default) without mutating disk.
 * Passive artifacts (skills, rules, references) activate when `enabled === true`.
 * Executable artifacts (`.mcp.json`, `mcp.json`, `hooks/hooks.json`, `plugins/*\/`)
 * remain `pending_review` until matched by an explicit SHA-256 `approvedDigest`.
 */
export async function scanUserLayer(input: ScanUserLayerInput): Promise<ScannedUserLayer> {
  const rootPath = path.resolve(input.userAgentsDir ?? resolveDefaultUserAgentsDir());
  const scannedAt = new Date().toISOString();

  if (!input.enabled) {
    let exists: boolean;
    try {
      const stat = await fs.stat(rootPath);
      exists = stat.isDirectory();
    } catch {
      exists = false;
    }
    return emptyScanResult({ enabled: false, rootPath, exists, scannedAt });
  }

  const warnings: UserLayerWarning[] = [];
  const rootRealPath = await resolveAllowedRealPath({
    candidatePath: rootPath,
    isPathHardDenied: input.isPathHardDenied,
    warnings,
  });

  if (!rootRealPath) {
    return emptyScanResult({ enabled: true, rootPath, exists: false, scannedAt, warnings });
  }

  try {
    const stat = await fs.stat(rootRealPath);
    if (!stat.isDirectory()) {
      return emptyScanResult({ enabled: true, rootPath, exists: false, scannedAt, warnings });
    }
  } catch {
    return emptyScanResult({ enabled: true, rootPath, exists: false, scannedAt, warnings });
  }

  const readOnlyPathsSet = new Set<string>([rootRealPath]);
  const storedMap = new Map<string, UserLayerItemRecord>();
  for (const row of input.storedItems ?? []) {
    storedMap.set(row.itemKey, row);
  }
  const workspaceMcpIdSet = new Set<string>(input.existingWorkspaceMcpIds ?? []);

  const directSkills: UserSkillCandidate[] = [];
  const pluginSkills: Array<UserSkillCandidate & { pluginId: string }> = [];
  const executables: UserLayerExecutableItem[] = [];
  const approvedMcpServers: ApprovedUserMcpServer[] = [];
  const approvedHooks: RegisteredHook[] = [];

  // 1. Direct skills (`~/.agents/skills/*/SKILL.md`)
  const skillsDirReal = await resolveAllowedRealPath({
    candidatePath: path.join(rootRealPath, 'skills'),
    isPathHardDenied: input.isPathHardDenied,
    warnings,
  });
  if (skillsDirReal) {
    try {
      const skillsStat = await fs.stat(skillsDirReal);
      if (skillsStat.isDirectory()) {
        const entries = await fs.readdir(skillsDirReal, { withFileTypes: true });
        entries.sort((a, b) => compareCodeUnits(a.name, b.name));
        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue;
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          const entryRealPath = await resolveAllowedRealPath({
            candidatePath: path.join(skillsDirReal, entry.name),
            isPathHardDenied: input.isPathHardDenied,
            warnings,
          });
          if (!entryRealPath) continue;

          try {
            const entryStat = await fs.stat(entryRealPath);
            if (!entryStat.isDirectory()) continue;
          } catch {
            continue;
          }

          const skillMdRealPath = await resolveAllowedRealPath({
            candidatePath: path.join(entryRealPath, 'SKILL.md'),
            isPathHardDenied: input.isPathHardDenied,
            warnings,
          });
          if (!skillMdRealPath) continue;

          try {
            const skillStat = await fs.stat(skillMdRealPath);
            if (!skillStat.isFile()) continue;
            const raw = await fs.readFile(skillMdRealPath, 'utf8');
            const parsed = parseSkillFrontmatter(raw, entry.name);
            readOnlyPathsSet.add(entryRealPath);
            directSkills.push({
              name: parsed.name,
              description: parsed.description,
              path: skillMdRealPath,
            });
          } catch {
            // Skip unreadable SKILL.md
          }
        }
      }
    } catch {
      // Missing or unreadable skills dir
    }
  }

  // 2. Shared references (`~/.agents/references`)
  const refsRealPath = await resolveAllowedRealPath({
    candidatePath: path.join(rootRealPath, 'references'),
    isPathHardDenied: input.isPathHardDenied,
    warnings,
  });
  if (refsRealPath) {
    try {
      const refsStat = await fs.stat(refsRealPath);
      if (refsStat.isDirectory()) {
        readOnlyPathsSet.add(refsRealPath);
      }
    } catch {
      // Ignore unreadable references dir
    }
  }

  // 3. Rules (`AGENTS.md` + sorted `rules/*.md`)
  const rulesRes = await readUserRulesDocument(rootRealPath, {
    isPathHardDenied: input.isPathHardDenied,
  });
  const rulesDocument = rulesRes.document;
  for (const roRulePath of rulesRes.readOnlyPaths) {
    readOnlyPathsSet.add(roRulePath);
  }
  warnings.push(...rulesRes.warnings);

  // 4. Direct MCP configs (`.mcp.json` wins over `mcp.json`)
  const seenUserMcpIds = new Set<string>();
  for (const filename of ['.mcp.json', 'mcp.json']) {
    const mcpCandidate = path.join(rootRealPath, filename);
    const mcpRealPath = await resolveAllowedRealPath({
      candidatePath: mcpCandidate,
      isPathHardDenied: input.isPathHardDenied,
      warnings,
    });
    if (!mcpRealPath) continue;

    let parsedConfigs: McpServerConfig[];
    try {
      const stat = await fs.stat(mcpRealPath);
      if (!stat.isFile()) continue;
      const raw = await fs.readFile(mcpRealPath, 'utf8');
      parsedConfigs = parseMcpJsonSnippet(raw);
    } catch (err) {
      warnings.push({
        code: 'parse_error',
        path: mcpRealPath,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    for (const config of parsedConfigs) {
      if (seenUserMcpIds.has(config.id)) {
        warnings.push({
          code: 'mcp_shadowed',
          path: mcpRealPath,
          message: `MCP server "${config.id}" in ${filename} is shadowed by .mcp.json.`,
        });
        continue;
      }
      seenUserMcpIds.add(config.id);

      const itemKey = `mcp:${config.id}`;
      const digest = computeExecutableDigest({ kind: 'mcp', config });
      const review = await buildMcpCapabilityReview({
        config,
        sourcePath: mcpRealPath,
        secretStore: input.secretStore,
      });
      const approval = deriveApprovalState(storedMap, itemKey, digest);
      const shadowedByWorkspace = workspaceMcpIdSet.has(config.id);

      if (shadowedByWorkspace) {
        warnings.push({
          code: 'mcp_shadowed',
          path: mcpRealPath,
          message: `User Layer MCP server "${config.id}" is shadowed by a standalone Workspace MCP server.`,
        });
      }

      executables.push({
        itemKey,
        kind: 'mcp',
        name: config.name ?? config.id,
        sourcePath: mcpRealPath,
        digest,
        status: approval.status,
        enabled: approval.enabled,
        approvedDigest: approval.approvedDigest,
        approvedAt: approval.approvedAt,
        ...(shadowedByWorkspace ? { shadowedBy: 'workspace' as const } : {}),
        review,
      });

      if (!shadowedByWorkspace && approval.status === 'approved' && approval.enabled) {
        approvedMcpServers.push({
          itemKey,
          config,
          sourcePath: mcpRealPath,
          source: 'user_mcp',
        });
      }
    }
  }

  // 5. Direct hooks (`~/.agents/hooks/hooks.json`)
  const hooksCandidate = path.join(rootRealPath, 'hooks', 'hooks.json');
  const hooksRealPath = await resolveAllowedRealPath({
    candidatePath: hooksCandidate,
    isPathHardDenied: input.isPathHardDenied,
    warnings,
  });
  if (hooksRealPath) {
    try {
      const stat = await fs.stat(hooksRealPath);
      if (stat.isFile()) {
        const raw = await fs.readFile(hooksRealPath, 'utf8');
        const parsedJson = JSON.parse(raw) as unknown;
        const hooks = parseUserHooksJson(parsedJson);
        if (hooks.length > 0) {
          const itemKey = 'hooks:root';
          const digest = computeExecutableDigest({ kind: 'hooks', hooks });
          const review = buildHooksCapabilityReview({ hooks, sourcePath: hooksRealPath });
          const approval = deriveApprovalState(storedMap, itemKey, digest);

          executables.push({
            itemKey,
            kind: 'hooks',
            name: 'User Layer Hooks',
            sourcePath: hooksRealPath,
            digest,
            status: approval.status,
            enabled: approval.enabled,
            approvedDigest: approval.approvedDigest,
            approvedAt: approval.approvedAt,
            review,
          });

          if (approval.status === 'approved' && approval.enabled) {
            for (const hook of hooks) {
              approvedHooks.push({
                pluginId: 'user:hooks',
                pluginRoot: rootRealPath,
                config: hook,
                source: 'user',
              });
            }
          }
        }
      }
    } catch (err) {
      warnings.push({
        code: 'parse_error',
        path: hooksRealPath,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 6. Nested plugins (`~/.agents/plugins/*/`) loaded strictly in place
  const pluginsDirReal = await resolveAllowedRealPath({
    candidatePath: path.join(rootRealPath, 'plugins'),
    isPathHardDenied: input.isPathHardDenied,
    warnings,
  });
  if (pluginsDirReal) {
    try {
      const pluginsStat = await fs.stat(pluginsDirReal);
      if (pluginsStat.isDirectory()) {
        const entries = await fs.readdir(pluginsDirReal, { withFileTypes: true });
        entries.sort((a, b) => compareCodeUnits(a.name, b.name));

        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue;
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;

          const pluginRealPath = await resolveAllowedRealPath({
            candidatePath: path.join(pluginsDirReal, entry.name),
            isPathHardDenied: input.isPathHardDenied,
            warnings,
          });
          if (!pluginRealPath) continue;

          try {
            const pStat = await fs.stat(pluginRealPath);
            if (!pStat.isDirectory()) continue;
          } catch {
            continue;
          }

          let bundle;
          try {
            bundle = await loadPluginFromDirectory(pluginRealPath, {
              isPathHardDenied: input.isPathHardDenied,
              onDeniedSymlink: (candidatePath, realPath) => {
                warnings.push({
                  code: 'symlink_denied',
                  path: candidatePath,
                  message: `Denied symlink target "${realPath}" inside hard-denied host or workspace directory`,
                });
              },
            });
          } catch (err) {
            warnings.push({
              code: 'parse_error',
              path: pluginRealPath,
              message: err instanceof Error ? err.message : String(err),
            });
            continue;
          }

          readOnlyPathsSet.add(pluginRealPath);

          // Passive skills activate immediately (below direct ~/.agents/skills, above installed plugins)
          const contributed = await collectUserPluginPassiveSkills({
            pluginRealPath,
            pluginId: bundle.manifest.id,
            contributedSkills: bundle.manifest.contributes.skills,
            isPathHardDenied: input.isPathHardDenied,
            warnings,
          });
          pluginSkills.push(...contributed);

          const rawReview = await buildCapabilityReview({
            bundle,
            sourceKind: 'local',
            sourceUri: pluginRealPath,
            secretStore: input.secretStore,
          });
          if (!rawReview.requiresReview) {
            continue;
          }

          const itemKey = `plugin:${entry.name}`;
          const digest = computeExecutableDigest({
            kind: 'plugin',
            pluginId: bundle.manifest.id,
            executables: {
              mcpServers: bundle.manifest.contributes.mcpServers,
              hooks: bundle.manifest.contributes.hooks,
              connectors: bundle.manifest.contributes.connectors,
              drivers: bundle.manifest.contributes.drivers,
            },
          });
          const approval = deriveApprovalState(storedMap, itemKey, digest);
          const sanitizedReview = sanitizeCapabilityReview(rawReview);

          executables.push({
            itemKey,
            kind: 'plugin',
            name: bundle.manifest.name,
            sourcePath: pluginRealPath,
            digest,
            status: approval.status,
            enabled: approval.enabled,
            approvedDigest: approval.approvedDigest,
            approvedAt: approval.approvedAt,
            review: sanitizedReview,
          });

          if (approval.status === 'approved' && approval.enabled) {
            for (const config of bundle.manifest.contributes.mcpServers) {
              if (workspaceMcpIdSet.has(config.id) || seenUserMcpIds.has(config.id)) {
                warnings.push({
                  code: 'mcp_shadowed',
                  path: pluginRealPath,
                  message: `MCP server "${config.id}" in User Layer plugin "${entry.name}" is shadowed by a higher-priority MCP server.`,
                });
                continue;
              }
              seenUserMcpIds.add(config.id);
              approvedMcpServers.push({
                itemKey,
                config,
                sourcePath: pluginRealPath,
                source: 'user_plugin',
              });
            }
            for (const hook of bundle.manifest.contributes.hooks) {
              approvedHooks.push({
                pluginId: `user:plugin:${entry.name}`,
                pluginRoot: pluginRealPath,
                config: hook,
                source: 'user',
              });
            }
          }
        }
      }
    } catch {
      // Missing or unreadable plugins dir
    }
  }

  const readOnlyPaths = Array.from(readOnlyPathsSet).sort(compareCodeUnits);
  const uniqueSkillNames = new Set<string>();
  for (const s of directSkills) uniqueSkillNames.add(s.name.trim().toLowerCase());
  for (const s of pluginSkills) uniqueSkillNames.add(s.name.trim().toLowerCase());

  const rulesByteSize = Buffer.byteLength(rulesDocument.content, 'utf8');
  const summary: UserLayerSummary = {
    enabled: true,
    rootPath,
    exists: true,
    scannedAt,
    skillCount: uniqueSkillNames.size,
    rules: {
      exists: rulesDocument.exists,
      fileCount: rulesDocument.sources?.length ?? 0,
      byteSize: rulesByteSize,
      truncated: rulesDocument.truncated,
      sources: rulesDocument.sources ?? [],
    },
    executables,
    warnings,
  };

  const fingerprint = sha256Hex(
    JSON.stringify(
      canonicalizeJson({
        enabled: true,
        exists: true,
        rules: rulesDocument.content,
        rulesTruncated: rulesDocument.truncated,
        directSkills: directSkills.map((s) => ({
          name: s.name,
          description: s.description,
          path: s.path,
        })),
        pluginSkills: pluginSkills.map((s) => ({
          name: s.name,
          description: s.description,
          path: s.path,
          pluginId: s.pluginId,
        })),
        readOnlyPaths,
        executables: executables.map((e) => ({
          itemKey: e.itemKey,
          digest: e.digest,
          status: e.status,
          enabled: e.enabled,
          shadowedBy: e.shadowedBy ?? null,
        })),
        approvedMcpServers: approvedMcpServers.map((m) => ({
          itemKey: m.itemKey,
          digest: computeExecutableDigest({ kind: 'mcp', config: m.config }),
        })),
        approvedHooks: approvedHooks.map((h) => ({
          pluginId: h.pluginId,
          pluginRoot: h.pluginRoot,
          config: h.config,
        })),
      }),
    ),
  );

  return {
    summary,
    rulesDocument,
    directSkills,
    pluginSkills,
    readOnlyPaths,
    approvedMcpServers,
    approvedHooks,
    allWarnings: warnings,
    fingerprint,
  };
}
