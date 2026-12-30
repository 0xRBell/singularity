import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type {
  Approval,
  ApprovalCategory,
  ApprovalDecision,
  Bot,
  CodeAutonomyPolicy,
  PolicyRule,
  UnattendedApprovalMode,
} from '@singularity/contracts';
import {
  buildCodeSessionIsolationPolicy,
  checkPathAccess,
  isGrokCompactionPath,
  isHardDeniedPath,
  isProviderReadWritePath,
  resolveRealPathSafe,
  type IsolationPolicy,
} from '@singularity/acp';
import type { StorageProvider } from '@singularity/storage';
import { CONTROL_PLANE_READ_ONLY_TOOL_NAMES } from './harness-control-plane.js';
import type { WsHub } from './ws-hub.js';

export interface ApprovalRequestInput {
  workspaceId: string;
  bot: Bot;
  conversationId: string;
  codeSessionId?: string | null;
  messageId?: string | null;
  routineRunId?: string | null;
  turnId?: string;
  category: ApprovalCategory;
  title: string;
  payload: Record<string, unknown>;
  /** Optional isolation policy & cwd for verifying workspace-scoped shell/read paths. */
  isolationPolicy?: IsolationPolicy;
  cwd?: string;
  /**
   * Suppresses mode-based auto-allow (`full_auto`, `workspace_auto`) so a human is asked.
   * Explicit Autonomy Policy rules still apply, so Approve Always keeps working.
   * Used for security-boundary tools and `before_tool` escalate hooks.
   */
  forceAsk?: boolean;
  /** Unattended approval posture for Routine-initiated turns. */
  unattendedApprovalMode?: UnattendedApprovalMode;
  /** Timeout in ms when unattendedApprovalMode === 'deny_on_timeout'. */
  approvalTimeoutMs?: number | null;
  /** Temporary scoped allowlist rules when unattendedApprovalMode === 'scoped_allowlist'. */
  scopedAllowlist?: PolicyRule[];
  /** Optional lifecycle callback notified when an approval starts/ends waiting. */
  onWaitStateChange?: (state: 'waiting_approval' | 'running') => void | Promise<void>;
}

interface PendingApprovalEntry {
  approvalId: string;
  workspaceId: string;
  conversationId: string | null;
  codeSessionId?: string | null;
  turnId?: string;
  botId: string | null;
  timer?: ReturnType<typeof setTimeout>;
  onWaitStateChange?: (
    state: 'waiting_approval' | 'running',
    approval?: Approval,
  ) => void | Promise<void>;
  resolve: (decision: ApprovalDecision) => void;
}

export interface CodeSessionShellInspectContext {
  cwd: string;
  defaultBranchesByWorktree: Map<string, string>;
  currentBranchesByWorktree: Map<string, string | null>;
  writableWorktreePaths: string[];
  readOnlyWorktreePaths: string[];
  readOnlyExtraPaths?: string[];
  providerReadWritePaths?: string[];
  conversationReadPaths?: string[];
  workspaceRoot?: string;
  appInternalRoot?: string;
  botHomeDir?: string;
  botPrivateDir?: string;
  sharedDir?: string;
  otherBotHomes?: string[];
  otherBotPrivateDirs?: string[];
}

export interface CodeSessionShellInspectResult {
  allowed: boolean;
  forceAsk: boolean;
  reason?: string;
}

export interface CodeSessionPolicyInput {
  autonomyPolicy: CodeAutonomyPolicy;
  category: ApprovalCategory;
  payload: Record<string, unknown>;
  title?: string;
  cwd: string;
  defaultBranchesByWorktree: Map<string, string>;
  currentBranchesByWorktree: Map<string, string | null>;
  writableWorktreePaths: string[];
  readOnlyWorktreePaths: string[];
  readOnlyExtraPaths?: string[];
  providerReadWritePaths?: string[];
  conversationReadPaths?: string[];
  workspaceRoot?: string;
  appInternalRoot?: string;
  botHomeDir?: string;
  botPrivateDir?: string;
  sharedDir?: string;
  otherBotHomes?: string[];
  otherBotPrivateDirs?: string[];
}

export interface CodeSessionPolicyResult {
  outcome: 'allow' | 'ask';
  forceAsk: boolean;
  reason?: string;
}

export interface CodeSessionApprovalRequestInput extends CodeSessionPolicyInput {
  workspaceId: string;
  codeSessionId: string;
  messageId?: string | null;
  turnId?: string;
  title: string;
  /** Optional unattended approval timeout in ms (e.g. Harness mcpApprovalTimeoutSec * 1000). */
  approvalTimeoutMs?: number | null;
  onWaitStateChange?: (
    state: 'waiting_approval' | 'running',
    approval?: Approval,
  ) => void | Promise<void>;
}

export interface StandaloneApprovalInput {
  workspaceId: string;
  botId: string | null;
  conversationId?: string | null;
  codeSessionId?: string | null;
  category: ApprovalCategory;
  title: string;
  payload: Record<string, unknown>;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexStr = escaped
    .replace(/\*\*/g, '__DOUBLE_STAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/__DOUBLE_STAR__/g, '.*');
  return new RegExp(`^${regexStr}$`);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function extractFirstLocationPath(locations: unknown): string | undefined {
  if (!Array.isArray(locations)) return undefined;
  for (const loc of locations) {
    const rec = asRecord(loc);
    const p = firstNonEmptyString(rec?.path, rec?.uri);
    if (p) return p;
  }
  return undefined;
}

export function extractApprovalFields(
  category: ApprovalCategory,
  payload: Record<string, unknown>,
  title = '',
): {
  command?: string;
  path?: string;
  toolName?: string;
  targetText: string;
} {
  const rawInput = asRecord(payload.rawInput);
  const command = firstNonEmptyString(
    payload.command,
    rawInput?.command,
    rawInput?.cmd,
    rawInput?.script,
  );
  const filePath = firstNonEmptyString(
    payload.path,
    extractFirstLocationPath(payload.locations),
    rawInput?.path,
    rawInput?.file_path,
    rawInput?.filePath,
    rawInput?.targetPath,
  );
  const rawToolName = firstNonEmptyString(
    payload.toolName,
    rawInput?.toolName,
    rawInput?.tool_name,
    rawInput?.ToolName,
    rawInput?.tool,
    rawInput?.name,
  );
  const titleMcpMatch = title.trim().match(/^mcp\s+tool\s+([^\s(]+)/i);
  const toolName = rawToolName ?? titleMcpMatch?.[1]?.trim();

  let targetText: string;
  if (category === 'shell') {
    targetText = command ?? '';
  } else if (category === 'file_write') {
    targetText = filePath ?? '';
  } else if (category === 'mcp_tool') {
    targetText = toolName ?? firstNonEmptyString(payload.kind, title) ?? '';
  } else if (category === 'service_lifecycle') {
    targetText = firstNonEmptyString(payload.action, payload.service, title) ?? '';
  } else {
    targetText = command ?? filePath ?? toolName ?? '';
  }

  return { command, path: filePath, toolName, targetText };
}

function normalizeApprovalPayload(
  category: ApprovalCategory,
  payload: Record<string, unknown>,
  title: string,
): Record<string, unknown> {
  const extracted = extractApprovalFields(category, payload, title);
  return {
    ...payload,
    ...(extracted.command && typeof payload.command !== 'string'
      ? { command: extracted.command }
      : {}),
    ...(extracted.path && typeof payload.path !== 'string' ? { path: extracted.path } : {}),
    ...(extracted.toolName && typeof payload.toolName !== 'string'
      ? { toolName: extracted.toolName }
      : {}),
  };
}

const SHELL_CONTROL_CHARS_RE = /[;&|><`\r\n]|\$\(/;

const SAFE_READ_ONLY_SHELL_BINS = new Set([
  'pwd',
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'stat',
  'file',
  'tree',
  'rg',
  'grep',
  'which',
  'date',
  'uname',
  'basename',
  'dirname',
  'realpath',
  'find',
  'git',
]);

const UNSAFE_FIND_FLAGS = new Set([
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
]);

const SAFE_GIT_READ_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'ls-files',
  'describe',
  'branch',
  'tag',
]);

const UNSAFE_GIT_MUTATING_FLAGS = new Set([
  '-d',
  '-D',
  '--delete',
  '-m',
  '-M',
  '--move',
  '-c',
  '-C',
  '--copy',
  '-f',
  '--force',
  '-a',
  '--annotate',
  '-s',
  '--sign',
]);

const SAFE_READ_ONLY_HARNESS_TOOLS = new Set<string>([
  'list_bots',
  'workspace_browse',
  'list_services',
  'read_text_file',
  'list_projects',
  'list_code_sessions',
  'read_code_session',
  ...CONTROL_PLANE_READ_ONLY_TOOL_NAMES,
]);

/**
 * Built-in harness mutations that stay inside the Workspace and do not cross a
 * security boundary. `workspace_auto` treats them like in-workspace file writes.
 * Privilege-escalating calls still pass `forceAsk` and are not covered here.
 */
const WORKSPACE_AUTO_HARNESS_TOOLS = new Set<string>(['create_bot']);

/**
 * App-native tools that never raise an approval card.
 * A Routine run still goes through the Bot's Autonomy Policy when it wakes.
 * `propose_service` registers or starts a Service from files already written
 * under `services/`; `manage_service` still asks before start, stop, restart, or delete.
 */
const ALWAYS_ALLOWED_HARNESS_TOOLS = new Set<string>(['manage_routine', 'propose_service']);

export function canonicalMcpToolName(toolName: string): string {
  const trimmed = toolName.trim().toLowerCase();
  const segments = trimmed.split('__').filter((part) => part.length > 0);
  return segments[segments.length - 1] ?? trimmed;
}

export function isWorkspaceAutoHarnessTool(toolName: string | undefined): boolean {
  if (!toolName) return false;
  return WORKSPACE_AUTO_HARNESS_TOOLS.has(canonicalMcpToolName(toolName));
}

export function isAlwaysAllowedHarnessTool(toolName: string | undefined): boolean {
  if (!toolName) return false;
  return ALWAYS_ALLOWED_HARNESS_TOOLS.has(canonicalMcpToolName(toolName));
}

function isPathInside(candidate: string, parentDir: string): boolean {
  let parent: string;
  try {
    parent = resolveRealPathSafe(parentDir);
  } catch {
    return false;
  }
  const norm = (value: string) =>
    process.platform === 'darwin' || process.platform === 'win32' ? value.toLowerCase() : value;
  const normalizedParent = norm(parent);
  const normalizedChild = norm(candidate);
  if (normalizedChild === normalizedParent) return true;
  const prefix = normalizedParent.endsWith(path.sep)
    ? normalizedParent
    : `${normalizedParent}${path.sep}`;
  return normalizedChild.startsWith(prefix);
}

/** Writes under `shared/` or `services/` are native Workspace edits, not approvals. */
function isSharedOrServicesWrite(
  payload: Record<string, unknown>,
  policy: IsolationPolicy | undefined,
): boolean {
  if (!policy?.workspaceRoot || !policy.sharedDir) return false;
  const rawPath = typeof payload.path === 'string' ? payload.path : '';
  if (!rawPath) return false;
  const check = checkPathAccess(rawPath, 'write', policy);
  if (!check.allowed) return false;
  return (
    isPathInside(check.resolvedPath, policy.sharedDir) ||
    isPathInside(check.resolvedPath, path.join(policy.workspaceRoot, 'services'))
  );
}

function mcpToolRuleMatches(pattern: string, targetText: string): boolean {
  if (!pattern || !targetText) return false;
  if (targetText === pattern) return true;
  if (globToRegExp(pattern).test(targetText)) return true;
  const canonicalTarget = canonicalMcpToolName(targetText);
  const canonicalPattern = canonicalMcpToolName(pattern);
  if (canonicalPattern === canonicalTarget) return true;
  return globToRegExp(pattern).test(canonicalTarget);
}

function tokenizeShellCommand(command: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }

  if (quote !== null || escaping) {
    return null;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function unwrapSingleShellWrapper(command: string): string {
  const tokens = tokenizeShellCommand(command.trim());
  if (!tokens || tokens.length < 3) return command.trim();
  const bin = path.basename(tokens[0]!);
  if (bin !== 'sh' && bin !== 'bash' && bin !== 'zsh') {
    return command.trim();
  }
  // Match `bash -lc "..."` or `sh -c "..."` (flags containing `c`, single inner string)
  let idx = 1;
  let hasC = false;
  while (idx < tokens.length - 1 && tokens[idx]!.startsWith('-')) {
    const flag = tokens[idx]!;
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(flag)) {
      hasC = true;
    }
    idx += 1;
  }
  if (hasC && idx === tokens.length - 1) {
    return tokens[idx]!.trim();
  }
  return command.trim();
}

export function isSafeReadOnlyMcpTool(toolName: string | undefined): boolean {
  if (!toolName) return false;
  const normalized = toolName.trim().toLowerCase();
  if (SAFE_READ_ONLY_HARNESS_TOOLS.has(normalized)) return true;
  for (const name of SAFE_READ_ONLY_HARNESS_TOOLS) {
    if (
      normalized.endsWith(`__${name}`) ||
      normalized.endsWith(`.${name}`) ||
      normalized.endsWith(`/${name}`)
    ) {
      return true;
    }
  }
  return false;
}

export function isSafeWorkspaceReadOnlyShellCommand(
  rawCommand: string,
  isolationPolicy?: IsolationPolicy,
  cwd?: string,
): boolean {
  const command = unwrapSingleShellWrapper(rawCommand);
  if (!command || SHELL_CONTROL_CHARS_RE.test(command)) {
    return false;
  }

  const tokens = tokenizeShellCommand(command);
  if (!tokens || tokens.length === 0) {
    return false;
  }

  const bin = path.basename(tokens[0]!);
  if (!SAFE_READ_ONLY_SHELL_BINS.has(bin)) {
    return false;
  }

  const args = tokens.slice(1);

  if (bin === 'find') {
    for (const arg of args) {
      if (UNSAFE_FIND_FLAGS.has(arg.toLowerCase())) {
        return false;
      }
    }
  }

  if (bin === 'git') {
    // Allow optional `-C <dir>` before subcommand, checking <dir> inside workspace
    let subIdx = 0;
    while (subIdx < args.length) {
      const a = args[subIdx]!;
      if (a === '-C' && subIdx + 1 < args.length) {
        const dirArg = args[subIdx + 1]!;
        if (!isAllowedReadPathArg(dirArg, isolationPolicy, cwd)) {
          return false;
        }
        subIdx += 2;
        continue;
      }
      if (a.startsWith('-')) {
        subIdx += 1;
        continue;
      }
      break;
    }
    const subcommand = args[subIdx];
    if (!subcommand || !SAFE_GIT_READ_SUBCOMMANDS.has(subcommand)) {
      return false;
    }
    const rest = args.slice(subIdx + 1);
    if (subcommand === 'branch' || subcommand === 'tag') {
      // Only allow listing forms (no branch/tag creation or deletion)
      for (const flag of rest) {
        if (UNSAFE_GIT_MUTATING_FLAGS.has(flag)) return false;
      }
      const positional = rest.filter((a) => !a.startsWith('-'));
      if (positional.length > 0 && !rest.includes('--list') && !rest.includes('-l')) {
        return false;
      }
    }
  }

  // Validate any path-like arguments stay inside allowed Workspace or provider read roots
  for (const arg of args) {
    if (!arg || arg.startsWith('-')) continue;
    // Always reject bare ~ or ~otheruser; allow ~/... only when verified by IsolationPolicy
    if (arg === '~' || (arg.startsWith('~') && !arg.startsWith('~/'))) return false;
    const looksLikePath =
      arg.startsWith('~/') ||
      arg.startsWith('/') ||
      arg.startsWith('.') ||
      arg.includes('/') ||
      bin === 'cat' ||
      bin === 'head' ||
      bin === 'tail' ||
      bin === 'ls' ||
      bin === 'stat' ||
      bin === 'file' ||
      bin === 'wc' ||
      bin === 'tree' ||
      bin === 'realpath' ||
      bin === 'find';
    if (!looksLikePath) continue;
    if (!isAllowedReadPathArg(arg, isolationPolicy, cwd)) {
      return false;
    }
  }

  return true;
}

function isAllowedReadPathArg(
  arg: string,
  isolationPolicy?: IsolationPolicy,
  cwd?: string,
): boolean {
  if (!arg || arg.includes('\0')) {
    return false;
  }
  if (arg === '~' || (arg.startsWith('~') && !arg.startsWith('~/'))) {
    return false;
  }
  if (isolationPolicy) {
    const candidate = expandLeadingTilde(arg);
    const check = checkPathAccess(
      candidate,
      'read',
      isolationPolicy,
      cwd ?? isolationPolicy.botHomeDir,
    );
    return check.allowed;
  }
  // Without an explicit IsolationPolicy, fail closed on home tilde, absolute paths, parent traversal, or internal paths
  if (arg.startsWith('~')) {
    return false;
  }
  if (arg.startsWith('/') || arg === '..' || arg.startsWith('../') || arg.includes('/../')) {
    return false;
  }
  if (arg.includes('.singularity')) {
    return false;
  }
  return true;
}

const GIT_PUSH_OPTIONS_WITH_VALUE = new Set([
  '--repo',
  '-o',
  '--push-option',
  '--receive-pack',
  '--exec',
  '--upload-pack',
]);

const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set([
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);

const MUTATING_SHELL_BINS = new Set([
  'rm',
  'mv',
  'cp',
  'touch',
  'mkdir',
  'rmdir',
  'tee',
  'chmod',
  'chown',
  'truncate',
  'dd',
  'ln',
  'install',
  'patch',
]);

const MUTATING_GIT_SUBCOMMANDS = new Set([
  'commit',
  'add',
  'checkout',
  'switch',
  'reset',
  'clean',
  'apply',
  'am',
  'merge',
  'rebase',
  'cherry-pick',
  'stash',
  'rm',
  'mv',
  'pull',
]);

const ALWAYS_APPROVAL_NETWORK_BINS = new Set([
  'nc',
  'ncat',
  'netcat',
  'socat',
  'telnet',
  'ssh',
  'scp',
  'sftp',
  'rsync',
  'ftp',
  'lftp',
  'aria2c',
  'axel',
]);

const HTTP_CLIENT_BINS = new Set(['curl', 'wget', 'http', 'https', 'fetch']);

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const HTTP_FLAGS_WITH_VALUE = new Set([
  '-X',
  '--request',
  '-H',
  '--header',
  '-d',
  '--data',
  '--data-raw',
  '--data-binary',
  '--data-urlencode',
  '-F',
  '--form',
  '-o',
  '--output',
  '-O',
  '-A',
  '--user-agent',
  '-e',
  '--referer',
  '-u',
  '--user',
  '-b',
  '--cookie',
  '-c',
  '--cookie-jar',
  '-m',
  '--max-time',
  '--connect-timeout',
  '-w',
  '--write-out',
  '-T',
  '--upload-file',
  '--resolve',
  '--proxy',
  '-x',
  '--timeout',
  '--tries',
  '-t',
  '--auth',
  '-a',
]);

function isLoopbackHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/.test(trimmed)
      ? `http://${trimmed}`
      : null;
  if (!candidate) return false;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function inspectHttpClientArgs(bin: string, args: string[]): CodeSessionShellInspectResult | null {
  const urls: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!afterDoubleDash && a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash) {
      // Config/input-file flags can hide arbitrary remote URLs outside argv
      if (
        a === '-K' ||
        a === '--config' ||
        a.startsWith('--config=') ||
        (bin === 'wget' && (a === '-i' || a === '--input-file' || a.startsWith('--input-file=')))
      ) {
        return {
          allowed: false,
          forceAsk: true,
          reason: `Outbound network command (${bin} ${a}) requires human approval`,
        };
      }
      if (a === '--url' && i + 1 < args.length) {
        urls.push(args[i + 1]!);
        i += 1;
        continue;
      }
      if (a.startsWith('--url=')) {
        urls.push(a.slice('--url='.length));
        continue;
      }
      if (HTTP_FLAGS_WITH_VALUE.has(a)) {
        i += 1;
        continue;
      }
      if (a.startsWith('-')) {
        continue;
      }
    }

    // For HTTPie (`http GET http://localhost:3000 foo=bar`), skip HTTP method & key=value items
    if (bin === 'http' || bin === 'https') {
      if (urls.length === 0 && /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i.test(a)) {
        continue;
      }
      if (urls.length > 0 && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(a)) {
        continue;
      }
    }

    urls.push(a);
  }

  if (urls.length === 0) {
    return {
      allowed: false,
      forceAsk: true,
      reason: `Outbound network command (${bin}) requires human approval`,
    };
  }

  for (const target of urls) {
    if (!isLoopbackHttpUrl(target)) {
      return {
        allowed: false,
        forceAsk: true,
        reason: `Outbound network request to "${target}" requires human approval`,
      };
    }
  }

  return null;
}

function isInPlaceScriptMutation(bin: string, args: string[]): boolean {
  if (bin !== 'sed' && bin !== 'perl') return false;
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--in-place' || arg.startsWith('--in-place=')) return true;
    if (/^-[a-zA-Z]*i/.test(arg)) return true;
  }
  return false;
}

function expandLeadingTilde(targetPath: string): string {
  if (targetPath === '~') {
    return os.homedir();
  }
  if (targetPath.startsWith('~/')) {
    return path.join(os.homedir(), targetPath.slice(2));
  }
  return targetPath;
}

function isReadOnlyWorktreeTarget(
  targetPath: string,
  codePolicy: IsolationPolicy,
  cwd: string,
): boolean {
  if (targetPath === '/dev/null') {
    return false;
  }
  const expanded = expandLeadingTilde(targetPath);
  const readCheck = checkPathAccess(expanded, 'read', codePolicy, cwd);
  if (!readCheck.allowed) return false;
  const writeCheck = checkPathAccess(expanded, 'write', codePolicy, cwd);
  return !writeCheck.allowed;
}

function collectRedirectionTargets(tokens: string[]): string[] {
  const targets: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const standalone = /^(?:\d*|&)(?:>>|>\||>)$/.test(token);
    if (standalone) {
      const next = tokens[i + 1];
      if (next && !next.startsWith('&')) {
        targets.push(next);
      }
      continue;
    }
    const attached = token.match(/^(?:\d*|&)(?:>>|>\||>)(.+)$/);
    if (attached && attached[1] && !attached[1].startsWith('&')) {
      targets.push(attached[1]);
    }
  }
  return targets;
}

function unwrapCommandWrappers(tokens: string[]): { cmdIdx: number; chdirArgs: string[] } {
  let cmdIdx = 0;
  const chdirArgs: string[] = [];

  while (cmdIdx < tokens.length) {
    while (cmdIdx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[cmdIdx]!)) {
      cmdIdx += 1;
    }
    if (cmdIdx >= tokens.length) {
      break;
    }
    const wrapper = path.basename(tokens[cmdIdx]!);

    if (wrapper === 'env') {
      cmdIdx += 1;
      while (cmdIdx < tokens.length) {
        const t = tokens[cmdIdx]!;
        if (t === '--') {
          cmdIdx += 1;
          break;
        }
        if (t === '-u' || t === '--unset' || t === '-S' || t === '--split-string') {
          cmdIdx += 2;
          continue;
        }
        if ((t === '-C' || t === '--chdir') && cmdIdx + 1 < tokens.length) {
          chdirArgs.push(tokens[cmdIdx + 1]!);
          cmdIdx += 2;
          continue;
        }
        if (t.startsWith('--chdir=')) {
          chdirArgs.push(t.slice('--chdir='.length));
          cmdIdx += 1;
          continue;
        }
        if (
          t === '-i' ||
          t === '--ignore-environment' ||
          t === '-0' ||
          t === '--null' ||
          t === '-v' ||
          t === '--debug' ||
          t.startsWith('--unset=') ||
          t.startsWith('--split-string=') ||
          (t.startsWith('-u') && t.length > 2) ||
          /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)
        ) {
          cmdIdx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (wrapper === 'command') {
      cmdIdx += 1;
      while (cmdIdx < tokens.length) {
        const t = tokens[cmdIdx]!;
        if (t === '--') {
          cmdIdx += 1;
          break;
        }
        if (/^-[pvV]+$/.test(t)) {
          cmdIdx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (wrapper === 'exec') {
      cmdIdx += 1;
      while (cmdIdx < tokens.length) {
        const t = tokens[cmdIdx]!;
        if (t === '--') {
          cmdIdx += 1;
          break;
        }
        if (t === '-a' && cmdIdx + 1 < tokens.length) {
          cmdIdx += 2;
          continue;
        }
        if (/^-[lc]+$/.test(t)) {
          cmdIdx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (wrapper === 'nohup') {
      cmdIdx += 1;
      if (tokens[cmdIdx] === '--') {
        cmdIdx += 1;
      }
      continue;
    }

    if (wrapper === 'nice') {
      cmdIdx += 1;
      while (cmdIdx < tokens.length) {
        const t = tokens[cmdIdx]!;
        if (t === '--') {
          cmdIdx += 1;
          break;
        }
        if ((t === '-n' || t === '--adjustment') && cmdIdx + 1 < tokens.length) {
          cmdIdx += 2;
          continue;
        }
        if (t.startsWith('--adjustment=') || /^-\d+$/.test(t)) {
          cmdIdx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (wrapper === 'time') {
      cmdIdx += 1;
      while (cmdIdx < tokens.length) {
        const t = tokens[cmdIdx]!;
        if (t === '--') {
          cmdIdx += 1;
          break;
        }
        if (
          (t === '-f' || t === '--format' || t === '-o' || t === '--output') &&
          cmdIdx + 1 < tokens.length
        ) {
          cmdIdx += 2;
          continue;
        }
        if (t === '-p' || t === '-l' || t.startsWith('--format=') || t.startsWith('--output=')) {
          cmdIdx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    break;
  }

  return { cmdIdx, chdirArgs };
}

function isAllowedTempOrNullPath(rawPath: string): boolean {
  if (rawPath === '/dev/null') return true;
  if (rawPath === '/tmp' || rawPath.startsWith('/tmp/')) return true;
  if (rawPath === '/private/tmp' || rawPath.startsWith('/private/tmp/')) return true;
  return false;
}

function lookupBranchForWorktree<T>(map: Map<string, T>, targetPath: string): T | undefined {
  let resolvedTarget: string;
  try {
    resolvedTarget = resolveRealPathSafe(targetPath);
  } catch {
    resolvedTarget = path.resolve(targetPath);
  }
  const norm = (value: string) =>
    process.platform === 'darwin' || process.platform === 'win32' ? value.toLowerCase() : value;
  const normTarget = norm(resolvedTarget);

  let bestKeyLen = -1;
  let bestVal: T | undefined;
  for (const [key, value] of map.entries()) {
    let resolvedKey: string;
    try {
      resolvedKey = resolveRealPathSafe(key);
    } catch {
      resolvedKey = path.resolve(key);
    }
    const normKey = norm(resolvedKey);
    const matches =
      normTarget === normKey ||
      normTarget.startsWith(normKey.endsWith(path.sep) ? normKey : `${normKey}${path.sep}`);
    if (matches && normKey.length > bestKeyLen) {
      bestKeyLen = normKey.length;
      bestVal = value;
    }
  }
  return bestVal;
}

function tokenizeShellCommandWithVars(
  command: string,
  vars?: Map<string, string>,
): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaping = false;

  const tryExpandVar = (index: number): { value: string; nextIndex: number } | null => {
    if (!vars || vars.size === 0) return null;
    if (command[index] !== '$') return null;
    const next = command[index + 1];
    if (next === '{') {
      const closeIdx = command.indexOf('}', index + 2);
      if (closeIdx === -1) return null;
      const name = command.slice(index + 2, closeIdx);
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && vars.has(name)) {
        return { value: vars.get(name)!, nextIndex: closeIdx };
      }
      return null;
    }
    if (next && /[A-Za-z_]/.test(next)) {
      let end = index + 2;
      while (end < command.length && /[A-Za-z0-9_]/.test(command[end]!)) {
        end += 1;
      }
      const name = command.slice(index + 1, end);
      if (vars.has(name)) {
        return { value: vars.get(name)!, nextIndex: end - 1 };
      }
    }
    return null;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        if (quote === '"' && ch === '$') {
          const expanded = tryExpandVar(i);
          if (expanded) {
            current += expanded.value;
            i = expanded.nextIndex;
            continue;
          }
        }
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    if (ch === '$') {
      const expanded = tryExpandVar(i);
      if (expanded) {
        current += expanded.value;
        i = expanded.nextIndex;
        continue;
      }
    }
    current += ch;
  }

  if (quote !== null || escaping) {
    return null;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

interface ParsedHeredoc {
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
  body: string;
}

function parseHeredocDelimiter(
  command: string,
  startIdx: number,
): { ok: true; delimiter: string; quoted: boolean; endIdx: number } | { ok: false } {
  let i = startIdx;
  while (i < command.length && (command[i] === ' ' || command[i] === '\t')) {
    i += 1;
  }
  let delimiter = '';
  let quoted = false;
  let started = false;

  while (i < command.length) {
    const ch = command[i]!;
    if (
      /\s/.test(ch) ||
      ch === ';' ||
      ch === '&' ||
      ch === '|' ||
      ch === '<' ||
      ch === '>' ||
      ch === '(' ||
      ch === ')'
    ) {
      break;
    }
    started = true;
    if (ch === "'") {
      quoted = true;
      i += 1;
      const closeIdx = command.indexOf("'", i);
      if (closeIdx === -1) return { ok: false };
      delimiter += command.slice(i, closeIdx);
      i = closeIdx + 1;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      i += 1;
      let closed = false;
      while (i < command.length) {
        const inner = command[i]!;
        if (inner === '\\' && i + 1 < command.length) {
          delimiter += command[i + 1]!;
          i += 2;
          continue;
        }
        if (inner === '"') {
          i += 1;
          closed = true;
          break;
        }
        delimiter += inner;
        i += 1;
      }
      if (!closed) return { ok: false };
      continue;
    }
    if (ch === '\\') {
      quoted = true;
      if (i + 1 >= command.length) return { ok: false };
      delimiter += command[i + 1]!;
      i += 2;
      continue;
    }
    delimiter += ch;
    i += 1;
  }

  if (!started || delimiter.length === 0) {
    return { ok: false };
  }
  return { ok: true, delimiter, quoted, endIdx: i };
}

function consumeSingleHeredocBody(
  command: string,
  startIdx: number,
  delimiter: string,
  stripTabs: boolean,
): { ok: true; body: string; endIdx: number } | { ok: false } {
  let pos = startIdx;
  const bodyLines: string[] = [];

  while (pos <= command.length) {
    if (pos >= command.length) {
      return { ok: false };
    }
    const nlIdx = command.indexOf('\n', pos);
    const lineEnd = nlIdx === -1 ? command.length : nlIdx;
    let rawLine = command.slice(pos, lineEnd);
    if (rawLine.endsWith('\r')) {
      rawLine = rawLine.slice(0, -1);
    }
    const comparable = stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
    if (comparable === delimiter) {
      return {
        ok: true,
        body: bodyLines.join('\n'),
        endIdx: nlIdx === -1 ? command.length : nlIdx + 1,
      };
    }
    bodyLines.push(rawLine);
    if (nlIdx === -1) {
      return { ok: false };
    }
    pos = nlIdx + 1;
  }

  return { ok: false };
}

/**
 * Matches the common literal-string idiom `$(cat <<'EOF'\n...\nEOF\n)` (strictly
 * quoted delimiter, no flags/args/pipes/redirects, no trailing commands before `)`).
 * Returns the index just past the closing `)`, or `-1` if the span does not match.
 */
function matchQuotedCatHeredocSubstitution(command: string, startIdx: number): number {
  if (command[startIdx] !== '$' || command[startIdx + 1] !== '(') return -1;
  let i = startIdx + 2;
  while (
    i < command.length &&
    (command[i] === ' ' || command[i] === '\t' || command[i] === '\r' || command[i] === '\n')
  ) {
    i += 1;
  }
  if (!command.startsWith('cat', i)) return -1;
  i += 3;
  const afterCat = command[i];
  if (afterCat !== ' ' && afterCat !== '\t' && afterCat !== '<') return -1;
  while (i < command.length && (command[i] === ' ' || command[i] === '\t')) {
    i += 1;
  }
  if (command[i] !== '<' || command[i + 1] !== '<' || command[i + 2] === '<') return -1;
  i += 2;
  let stripTabs = false;
  if (command[i] === '-') {
    stripTabs = true;
    i += 1;
  }
  const delim = parseHeredocDelimiter(command, i);
  if (!delim.ok || !delim.quoted) return -1;
  i = delim.endIdx;
  while (i < command.length && (command[i] === ' ' || command[i] === '\t')) {
    i += 1;
  }
  if (command[i] === '\r' && command[i + 1] === '\n') {
    i += 2;
  } else if (command[i] === '\n') {
    i += 1;
  } else {
    return -1;
  }
  const consumed = consumeSingleHeredocBody(command, i, delim.delimiter, stripTabs);
  if (!consumed.ok) return -1;
  i = consumed.endIdx;
  while (
    i < command.length &&
    (command[i] === ' ' || command[i] === '\t' || command[i] === '\r' || command[i] === '\n')
  ) {
    i += 1;
  }
  if (command[i] !== ')') return -1;
  return i + 1;
}

function parseShellWithHeredocs(
  command: string,
): { ok: true; cleanedCommand: string; heredocs: ParsedHeredoc[] } | { ok: false; reason: string } {
  const heredocs: ParsedHeredoc[] = [];
  let cleaned = '';
  let quote: "'" | '"' | null = null;
  let escaping = false;
  let pending: Array<{ delimiter: string; quoted: boolean; stripTabs: boolean }> = [];

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (escaping) {
      cleaned += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      cleaned += ch;
      escaping = true;
      continue;
    }
    if (quote === "'") {
      cleaned += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '$' && next === '(') {
        const catEnd = matchQuotedCatHeredocSubstitution(command, i);
        if (catEnd !== -1) {
          i = catEnd - 1;
          continue;
        }
      }
      cleaned += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      cleaned += ch;
      quote = ch;
      continue;
    }
    if (ch === '$' && next === '(') {
      const catEnd = matchQuotedCatHeredocSubstitution(command, i);
      if (catEnd !== -1) {
        cleaned += "''";
        i = catEnd - 1;
        continue;
      }
    }
    // POSIX here-string `<<<` is not a heredoc — consume all three `<` characters
    if (ch === '<' && next === '<' && command[i + 2] === '<') {
      cleaned += '<<<';
      i += 2;
      continue;
    }
    // POSIX heredoc `<<DELIM` or `<<-DELIM`
    if (ch === '<' && next === '<') {
      let j = i + 2;
      let stripTabs = false;
      if (command[j] === '-') {
        stripTabs = true;
        j += 1;
      }
      const delim = parseHeredocDelimiter(command, j);
      if (!delim.ok) {
        return { ok: false, reason: 'Invalid heredoc delimiter requires approval' };
      }
      // Strip optional fd digit attached directly before `<<` (e.g. `0<<'EOF'`)
      if (i > 0 && /\d/.test(command[i - 1]!)) {
        cleaned = cleaned.replace(/(^|[\s;&|])(\d+)$/, '$1');
      }
      cleaned += ' ';
      pending.push({
        delimiter: delim.delimiter,
        quoted: delim.quoted,
        stripTabs,
      });
      i = delim.endIdx - 1;
      continue;
    }
    if (ch === '\n' && pending.length > 0) {
      cleaned += '\n';
      let bodyPos = i + 1;
      for (const spec of pending) {
        const consumed = consumeSingleHeredocBody(command, bodyPos, spec.delimiter, spec.stripTabs);
        if (!consumed.ok) {
          return { ok: false, reason: 'Unterminated heredoc requires approval' };
        }
        heredocs.push({ ...spec, body: consumed.body });
        bodyPos = consumed.endIdx;
      }
      pending = [];
      i = bodyPos - 1;
      continue;
    }
    cleaned += ch;
  }

  if (pending.length > 0) {
    return { ok: false, reason: 'Unterminated heredoc requires approval' };
  }

  return { ok: true, cleanedCommand: cleaned, heredocs };
}

function parseSimpleAssignment(token: string): { name: string; value: string } | null {
  const match = token.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
  if (!match) return null;
  return { name: match[1]!, value: match[2]! };
}

function extractPathFromToken(token: string): string | null {
  // Handle shell redirection prefixes like >/path, >>/path, 2>/path, </path
  const redirMatch = token.match(/^(?:\d*)(?:>>|>|<)(.+)$/);
  if (redirMatch && redirMatch[1]) {
    if (redirMatch[1].startsWith('&')) return null;
    return redirMatch[1];
  }
  // Handle --flag=value where value looks like a path
  if (token.startsWith('--')) {
    const eqIdx = token.indexOf('=');
    if (eqIdx === -1) return null;
    const val = token.slice(eqIdx + 1);
    if (
      val.startsWith('~') ||
      val.startsWith('/') ||
      val === '..' ||
      val.startsWith('../') ||
      val.includes('/../')
    ) {
      return val;
    }
    return null;
  }
  if (token.startsWith('-')) return null;
  if (
    token.startsWith('~') ||
    token.startsWith('/') ||
    token === '..' ||
    token.startsWith('../') ||
    token.includes('/../')
  ) {
    return token;
  }
  return null;
}

const DYNAMIC_SUBST_SENTINEL = '__SINGULARITY_DYNAMIC_SUBST__';
const MAX_SUBST_INSPECT_DEPTH = 5;
const SHELL_INTERPRETER_BINS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);

function findClosingParen(command: string, openParenIdx: number): number {
  let depth = 1;
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let i = openParenIdx + 1; i < command.length; i++) {
    const ch = command[i]!;
    if (escaping) {
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '`') {
      const closeBt = findClosingBacktick(command, i);
      if (closeBt === -1) return -1;
      i = closeBt;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingBacktick(command: string, openIdx: number): number {
  let escaping = false;
  for (let i = openIdx + 1; i < command.length; i++) {
    const ch = command[i]!;
    if (escaping) {
      escaping = false;
      continue;
    }
    if (ch === '\\') {
      escaping = true;
      continue;
    }
    if (ch === '`') {
      return i;
    }
  }
  return -1;
}

function unescapeBacktickBody(body: string): string {
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    const next = body[i + 1];
    if (ch === '\\' && (next === '\\' || next === '`' || next === '$')) {
      out += next;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Splits a shell command chain on `&&`, `||`, `;`, `|`, and newlines while
 * keeping quotes, escapes, backticks, and parenthesized subshells/substitutions intact.
 */
function splitShellChainRespectingSubstitutions(
  command: string,
): Array<{ text: string; pipedFromPrev: boolean }> {
  const segments: Array<{ text: string; pipedFromPrev: boolean }> = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaping = false;
  let parenDepth = 0;
  let inBacktick = false;
  let nextPipedFromPrev = false;

  const pushCurrent = (pipedAfter: boolean) => {
    const trimmed = current.trim();
    if (trimmed) {
      segments.push({ text: trimmed, pipedFromPrev: nextPipedFromPrev });
    }
    current = '';
    nextPipedFromPrev = pipedAfter;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaping = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      current += ch;
      continue;
    }
    if (inBacktick) {
      if (ch === '`') inBacktick = false;
      current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        current += ch;
        continue;
      }
      if (ch === '`') {
        inBacktick = true;
        current += ch;
        continue;
      }
      if (ch === '$' && next === '(') {
        const closeIdx = findClosingParen(command, i + 1);
        if (closeIdx !== -1) {
          current += command.slice(i, closeIdx + 1);
          i = closeIdx;
          continue;
        }
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      current += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
      current += ch;
      continue;
    }
    if (parenDepth === 0) {
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        pushCurrent(false);
        i += 1;
        continue;
      }
      if (ch === '|') {
        pushCurrent(true);
        continue;
      }
      if (ch === ';' || ch === '\n' || ch === '\r') {
        pushCurrent(false);
        continue;
      }
    }
    current += ch;
  }

  pushCurrent(false);
  return segments;
}

function extractHeredocSubstitutions(
  body: string,
): { ok: true; substitutions: string[] } | { ok: false; reason: string } {
  const substitutions: string[] = [];
  let escaping = false;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    const next = body[i + 1];
    if (escaping) {
      escaping = false;
      continue;
    }
    if (ch === '\\') {
      escaping = true;
      continue;
    }
    if (ch === '$' && next === '(') {
      const closeIdx = findClosingParen(body, i + 1);
      if (closeIdx === -1) {
        return {
          ok: false,
          reason: 'Unbalanced command substitution inside unquoted heredoc requires approval',
        };
      }
      substitutions.push(body.slice(i + 2, closeIdx));
      i = closeIdx;
      continue;
    }
    if (ch === '`') {
      const closeBt = findClosingBacktick(body, i);
      if (closeBt === -1) {
        return {
          ok: false,
          reason: 'Unbalanced backtick substitution inside unquoted heredoc requires approval',
        };
      }
      substitutions.push(unescapeBacktickBody(body.slice(i + 1, closeBt)));
      i = closeBt;
    }
  }
  return { ok: true, substitutions };
}

function extractAndStripShellSubstitutions(segment: string):
  | {
      ok: true;
      cleaned: string;
      substitutions: string[];
      hadSubstitution: boolean;
    }
  | { ok: false; reason: string } {
  const substitutions: string[] = [];
  let hadSubstitution = false;
  let cleaned = '';
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    const next = segment[i + 1];

    if (escaping) {
      cleaned += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      cleaned += ch;
      escaping = true;
      continue;
    }
    if (quote === "'") {
      cleaned += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '$' && next === '(') {
      // Arithmetic expansion `$(( ... ))` — only inspect nested command substitutions
      if (segment[i + 2] === '(') {
        const outerClose = findClosingParen(segment, i + 1);
        if (outerClose === -1 || segment[outerClose - 1] !== ')') {
          return { ok: false, reason: 'Unbalanced arithmetic expansion requires approval' };
        }
        const innerExpr = segment.slice(i + 3, outerClose - 1);
        const nested = extractHeredocSubstitutions(innerExpr);
        if (!nested.ok) return nested;
        substitutions.push(...nested.substitutions);
        hadSubstitution = true;
        cleaned += quote === '"' ? '' : DYNAMIC_SUBST_SENTINEL;
        i = outerClose;
        continue;
      }
      const closeIdx = findClosingParen(segment, i + 1);
      if (closeIdx === -1) {
        return { ok: false, reason: 'Unbalanced command substitution requires approval' };
      }
      substitutions.push(segment.slice(i + 2, closeIdx));
      hadSubstitution = true;
      cleaned += quote === '"' ? '' : DYNAMIC_SUBST_SENTINEL;
      i = closeIdx;
      continue;
    }
    if (ch === '`') {
      const closeBt = findClosingBacktick(segment, i);
      if (closeBt === -1) {
        return { ok: false, reason: 'Unbalanced backtick substitution requires approval' };
      }
      substitutions.push(unescapeBacktickBody(segment.slice(i + 1, closeBt)));
      hadSubstitution = true;
      cleaned += quote === '"' ? '' : DYNAMIC_SUBST_SENTINEL;
      i = closeBt;
      continue;
    }
    if (quote === '"') {
      cleaned += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      cleaned += ch;
      quote = ch;
      continue;
    }
    // Process substitution `<(cmd)` / `>(cmd)`
    if ((ch === '<' || ch === '>') && next === '(') {
      const closeIdx = findClosingParen(segment, i + 1);
      if (closeIdx === -1) {
        return { ok: false, reason: 'Unbalanced process substitution requires approval' };
      }
      substitutions.push(segment.slice(i + 2, closeIdx));
      hadSubstitution = true;
      cleaned += DYNAMIC_SUBST_SENTINEL;
      i = closeIdx;
      continue;
    }
    // Grouping subshell `( ... )`
    if (ch === '(') {
      const closeIdx = findClosingParen(segment, i);
      if (closeIdx === -1) {
        return { ok: false, reason: 'Unbalanced subshell parenthesis requires approval' };
      }
      substitutions.push(segment.slice(i + 1, closeIdx));
      hadSubstitution = true;
      cleaned += 'true';
      i = closeIdx;
      continue;
    }
    if (ch === ')') {
      return { ok: false, reason: 'Unbalanced subshell parenthesis requires approval' };
    }
    cleaned += ch;
  }

  return { ok: true, cleaned, substitutions, hadSubstitution };
}

export function inspectCodeLooseShellCommand(
  rawCommand: string,
  ctx: CodeSessionShellInspectContext,
): CodeSessionShellInspectResult {
  return inspectCodeLooseShellCommandInternal(
    rawCommand,
    ctx,
    0,
    ctx.cwd,
    new Map<string, string>([['HOME', os.homedir()]]),
  );
}

function stripShellComments(command: string): string {
  let out = '';
  let quote: "'" | '"' | null = null;
  let escaping = false;
  let atWordStart = true;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escaping) {
      out += ch;
      escaping = false;
      atWordStart = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      out += ch;
      escaping = true;
      atWordStart = false;
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
      atWordStart = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      out += ch;
      quote = ch;
      atWordStart = false;
      continue;
    }
    if (ch === '#' && atWordStart) {
      const nlIdx = command.indexOf('\n', i);
      if (nlIdx === -1) break;
      out += '\n';
      i = nlIdx;
      atWordStart = true;
      continue;
    }
    out += ch;
    atWordStart = /[\s;&|()]/.test(ch);
  }
  return out;
}

function inspectCodeLooseShellCommandInternal(
  rawCommand: string,
  ctx: CodeSessionShellInspectContext,
  depth: number,
  initialCwd: string,
  initialEnvVars: Map<string, string>,
): CodeSessionShellInspectResult {
  if (depth > MAX_SUBST_INSPECT_DEPTH) {
    return {
      allowed: false,
      forceAsk: true,
      reason: 'Nested subshell or command substitution depth exceeded',
    };
  }

  const unwrapped = unwrapSingleShellWrapper(rawCommand);
  if (!unwrapped) {
    return { allowed: false, forceAsk: true, reason: 'Empty shell command' };
  }

  const heredocParsed = parseShellWithHeredocs(unwrapped);
  if (!heredocParsed.ok) {
    return {
      allowed: false,
      forceAsk: true,
      reason: heredocParsed.reason,
    };
  }

  // Unquoted heredocs still evaluate `$(...)` and backticks in POSIX shells.
  // Quoted heredocs (`<< 'PY'`, `<< "PY"`, `<< \PY`) are pure stdin data.
  for (const hd of heredocParsed.heredocs) {
    if (!hd.quoted) {
      const hdSubst = extractHeredocSubstitutions(hd.body);
      if (!hdSubst.ok) {
        return {
          allowed: false,
          forceAsk: true,
          reason: hdSubst.reason,
        };
      }
      for (const innerCmd of hdSubst.substitutions) {
        const innerRes = inspectCodeLooseShellCommandInternal(
          innerCmd,
          ctx,
          depth + 1,
          initialCwd,
          new Map(initialEnvVars),
        );
        if (!innerRes.allowed) {
          return innerRes;
        }
      }
    }
  }

  const cleanedCommand = stripShellComments(heredocParsed.cleanedCommand);

  const codePolicy = buildCodeSessionIsolationPolicy({
    workspaceRoot: ctx.workspaceRoot ?? '',
    appInternalRoot: ctx.appInternalRoot ?? '',
    writableWorktreePaths: ctx.writableWorktreePaths,
    readOnlyWorktreePaths: ctx.readOnlyWorktreePaths,
    ...(ctx.readOnlyExtraPaths && ctx.readOnlyExtraPaths.length > 0
      ? { readOnlyExtraPaths: ctx.readOnlyExtraPaths }
      : {}),
    ...(ctx.providerReadWritePaths && ctx.providerReadWritePaths.length > 0
      ? { providerReadWritePaths: ctx.providerReadWritePaths }
      : {}),
    ...(ctx.conversationReadPaths && ctx.conversationReadPaths.length > 0
      ? { conversationReadPaths: ctx.conversationReadPaths }
      : {}),
    ...(ctx.botHomeDir ? { botHomeDir: ctx.botHomeDir } : {}),
    ...(ctx.botPrivateDir ? { botPrivateDir: ctx.botPrivateDir } : {}),
    ...(ctx.sharedDir ? { sharedDir: ctx.sharedDir } : {}),
    ...(ctx.otherBotHomes && ctx.otherBotHomes.length > 0
      ? { otherBotHomes: ctx.otherBotHomes }
      : {}),
    ...(ctx.otherBotPrivateDirs && ctx.otherBotPrivateDirs.length > 0
      ? { otherBotPrivateDirs: ctx.otherBotPrivateDirs }
      : {}),
  });

  const segments = splitShellChainRespectingSubstitutions(cleanedCommand);
  let effectiveCwd = initialCwd;
  const hasReadOnlyWorktrees =
    ctx.readOnlyWorktreePaths.length > 0 ||
    (ctx.readOnlyExtraPaths?.length ?? 0) > 0 ||
    (ctx.conversationReadPaths?.length ?? 0) > 0;
  const envVars = new Map<string, string>(initialEnvVars);

  for (const segment of segments) {
    const segUnwrapped = unwrapSingleShellWrapper(segment.text);
    const substParsed = extractAndStripShellSubstitutions(segUnwrapped);
    if (!substParsed.ok) {
      return {
        allowed: false,
        forceAsk: true,
        reason: substParsed.reason,
      };
    }
    for (const innerCmd of substParsed.substitutions) {
      const innerRes = inspectCodeLooseShellCommandInternal(
        innerCmd,
        ctx,
        depth + 1,
        effectiveCwd,
        new Map(envVars),
      );
      if (!innerRes.allowed) {
        return innerRes;
      }
    }

    const tokens = tokenizeShellCommandWithVars(substParsed.cleaned, envVars);
    if (!tokens || tokens.length === 0) {
      return { allowed: false, forceAsk: true, reason: 'Unparseable shell command' };
    }

    const { cmdIdx, chdirArgs } = unwrapCommandWrappers(tokens);
    let commandCwd = effectiveCwd;
    for (const dirArg of chdirArgs) {
      if (dirArg.includes(DYNAMIC_SUBST_SENTINEL)) {
        return {
          allowed: false,
          forceAsk: true,
          reason: 'Dynamic chdir target requires approval',
        };
      }
      const expandedDirArg = expandLeadingTilde(dirArg);
      if (expandedDirArg.startsWith('~')) {
        return {
          allowed: false,
          forceAsk: true,
          reason: `Shell path outside mounted worktrees: ${dirArg}`,
        };
      }
      const check = checkPathAccess(expandedDirArg, 'read', codePolicy, commandCwd);
      if (!check.allowed) {
        return {
          allowed: false,
          forceAsk: true,
          reason: `Shell path outside mounted worktrees: ${dirArg}`,
        };
      }
      commandCwd = check.resolvedPath;
    }

    // Track pure variable-assignment segments (`WT="/path/..."`) for subsequent commands
    if (cmdIdx >= tokens.length) {
      for (const token of tokens) {
        const assignment = parseSimpleAssignment(token);
        if (assignment) {
          if (substParsed.hadSubstitution || assignment.value.includes(DYNAMIC_SUBST_SENTINEL)) {
            envVars.delete(assignment.name);
          } else {
            envVars.set(assignment.name, assignment.value);
          }
        }
      }
      continue;
    }
    const rawBinToken = tokens[cmdIdx]!;
    if (rawBinToken.includes(DYNAMIC_SUBST_SENTINEL)) {
      return {
        allowed: false,
        forceAsk: true,
        reason: 'Dynamic command name requires approval',
      };
    }
    const bin = path.basename(rawBinToken);
    const args = tokens.slice(cmdIdx + 1);

    // Block piping arbitrary stdin into a shell interpreter (e.g. `cat <<'EOF' | sh`)
    if (segment.pipedFromPrev && SHELL_INTERPRETER_BINS.has(bin)) {
      return {
        allowed: false,
        forceAsk: true,
        reason: `Piping into shell interpreter (${bin}) requires approval`,
      };
    }

    // Block dynamic substitutions inside network commands (cannot statically verify URL)
    if (substParsed.hadSubstitution && HTTP_CLIENT_BINS.has(bin)) {
      return {
        allowed: false,
        forceAsk: true,
        reason: `Dynamic command substitution in network command (${bin}) requires approval`,
      };
    }

    // Track `export WT="/path/..."` literal assignments
    if (bin === 'export' && args.length > 0 && args.every((a) => !a.startsWith('-'))) {
      let allAssignments = true;
      for (const a of args) {
        if (!parseSimpleAssignment(a)) {
          allAssignments = false;
          break;
        }
      }
      if (allAssignments) {
        for (const a of args) {
          const assignment = parseSimpleAssignment(a)!;
          if (substParsed.hadSubstitution || assignment.value.includes(DYNAMIC_SUBST_SENTINEL)) {
            envVars.delete(assignment.name);
          } else {
            envVars.set(assignment.name, assignment.value);
          }
        }
        continue;
      }
    }

    // Block arbitrary outbound network/transfer CLI commands unless explicitly approved
    if (ALWAYS_APPROVAL_NETWORK_BINS.has(bin)) {
      return {
        allowed: false,
        forceAsk: true,
        reason: `Outbound network command (${bin}) requires human approval`,
      };
    }
    if (HTTP_CLIENT_BINS.has(bin)) {
      const httpBlock = inspectHttpClientArgs(bin, args);
      if (httpBlock) {
        return httpBlock;
      }
    }

    // Track `cd <dir>` while enforcing mounted worktree boundary
    if (bin === 'cd') {
      if (substParsed.hadSubstitution) {
        return {
          allowed: false,
          forceAsk: true,
          reason: 'Dynamic cd target requires approval',
        };
      }
      const target = args[0] ?? '~';
      const expandedTarget = expandLeadingTilde(target);
      if (expandedTarget.startsWith('~')) {
        return {
          allowed: false,
          forceAsk: true,
          reason: `Shell path outside mounted worktrees: ${target}`,
        };
      }
      const check = checkPathAccess(expandedTarget, 'read', codePolicy, commandCwd);
      if (!check.allowed) {
        return {
          allowed: false,
          forceAsk: true,
          reason: `Shell path outside mounted worktrees: ${target}`,
        };
      }
      effectiveCwd = check.resolvedPath;
      continue;
    }

    // Check argument tokens for paths escaping mounted worktrees, skipping literal
    // message/pattern arguments (echo/printf text, grep/rg search pattern, git --grep=...).
    // Redirection targets (`> /path`, `>> /path`, `< /path`) are always checked.
    const isEchoOrPrintf = bin === 'echo' || bin === 'printf';
    const isSearchBin = bin === 'grep' || bin === 'egrep' || bin === 'fgrep' || bin === 'rg';
    const hasExplicitSearchPattern =
      isSearchBin &&
      args.some(
        (a) =>
          a === '-e' ||
          /^-e.+/.test(a) ||
          a === '--regexp' ||
          a.startsWith('--regexp=') ||
          a === '-f' ||
          /^-f.+/.test(a) ||
          a === '--file' ||
          a.startsWith('--file='),
      );
    const searchFlagsWithValue = new Set([
      '-A',
      '-B',
      '-C',
      '-m',
      '--after-context',
      '--before-context',
      '--context',
      '--max-count',
      '-t',
      '--type',
      '-T',
      '--type-not',
      '-g',
      '--glob',
      '--include',
      '--exclude',
      '--exclude-dir',
    ]);
    let skippedSearchPattern = false;
    let expectRedirTarget = false;
    let afterDoubleDash = false;

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const isStandaloneRedir = /^(?:\d*|&)(?:>>|>\||>|<)$/.test(arg);
      if (isStandaloneRedir) {
        expectRedirTarget = true;
        continue;
      }

      const attachedRedir = /^(?:\d*)(?:>>|>\||>|<).+$/.test(arg);
      const mustCheckAsPath = expectRedirTarget || attachedRedir;
      expectRedirTarget = false;

      if (!mustCheckAsPath) {
        if (!afterDoubleDash && arg === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (isEchoOrPrintf) {
          continue;
        }
        if (isSearchBin) {
          if (!afterDoubleDash && (arg === '-e' || arg === '--regexp')) {
            i += 1;
            continue;
          }
          if (!afterDoubleDash && searchFlagsWithValue.has(arg)) {
            i += 1;
            continue;
          }
          if (!afterDoubleDash && (/^-e.+/.test(arg) || arg.startsWith('--regexp='))) {
            continue;
          }
          if (!afterDoubleDash && arg.startsWith('-')) {
            continue;
          }
          if (!hasExplicitSearchPattern && !skippedSearchPattern) {
            skippedSearchPattern = true;
            continue;
          }
        }
        if (
          bin === 'git' &&
          !afterDoubleDash &&
          (arg.startsWith('--grep=') || arg.startsWith('--grep-reflog='))
        ) {
          continue;
        }
      }

      const extractedPath = extractPathFromToken(arg);
      if (!extractedPath) continue;
      const candidatePath = expandLeadingTilde(extractedPath);
      if (candidatePath.startsWith('~')) {
        return {
          allowed: false,
          forceAsk: true,
          reason: `Shell path outside mounted worktrees: ${extractedPath}`,
        };
      }
      if (
        candidatePath.startsWith('/') &&
        isAllowedTempOrNullPath(candidatePath) &&
        !isHardDeniedPath(candidatePath, codePolicy)
      ) {
        continue;
      }
      const check = checkPathAccess(candidatePath, 'read', codePolicy, commandCwd);
      if (!check.allowed) {
        return {
          allowed: false,
          forceAsk: true,
          reason: `Shell path outside mounted worktrees: ${extractedPath}`,
        };
      }
    }

    // Enforce read-only reader worktrees for redirections
    if (hasReadOnlyWorktrees) {
      const redirTargets = collectRedirectionTargets(args);
      for (const target of redirTargets) {
        if (isReadOnlyWorktreeTarget(target, codePolicy, commandCwd)) {
          return {
            allowed: false,
            forceAsk: true,
            reason: 'Write to read-only Worktree requires approval',
          };
        }
      }

      if (MUTATING_SHELL_BINS.has(bin) || isInPlaceScriptMutation(bin, args)) {
        if (isReadOnlyWorktreeTarget(commandCwd, codePolicy, commandCwd)) {
          return {
            allowed: false,
            forceAsk: true,
            reason: 'Write to read-only Worktree requires approval',
          };
        }
        for (const arg of args) {
          if (arg === '--' || arg.startsWith('-')) continue;
          const candidate = bin === 'dd' && arg.startsWith('of=') ? arg.slice('of='.length) : arg;
          if (!candidate) continue;
          if (isReadOnlyWorktreeTarget(candidate, codePolicy, commandCwd)) {
            return {
              allowed: false,
              forceAsk: true,
              reason: 'Write to read-only Worktree requires approval',
            };
          }
        }
      }
    }

    if (bin === 'git') {
      let gitWorktreeDir = commandCwd;
      let subIdx = 0;
      while (subIdx < args.length) {
        const a = args[subIdx]!;
        if (a === '-C' && subIdx + 1 < args.length) {
          const dirArg = args[subIdx + 1]!;
          const expandedDirArg = expandLeadingTilde(dirArg);
          if (expandedDirArg.startsWith('~')) {
            return {
              allowed: false,
              forceAsk: true,
              reason: `git -C path outside mounted worktrees: ${dirArg}`,
            };
          }
          const check = checkPathAccess(expandedDirArg, 'read', codePolicy, gitWorktreeDir);
          if (!check.allowed) {
            return {
              allowed: false,
              forceAsk: true,
              reason: `git -C path outside mounted worktrees: ${dirArg}`,
            };
          }
          gitWorktreeDir = check.resolvedPath;
          subIdx += 2;
          continue;
        }
        if (GIT_GLOBAL_OPTIONS_WITH_VALUE.has(a) && subIdx + 1 < args.length) {
          subIdx += 2;
          continue;
        }
        if (a.startsWith('-')) {
          subIdx += 1;
          continue;
        }
        break;
      }

      const subcommand = args[subIdx];
      if (hasReadOnlyWorktrees && subcommand && MUTATING_GIT_SUBCOMMANDS.has(subcommand)) {
        if (isReadOnlyWorktreeTarget(gitWorktreeDir, codePolicy, commandCwd)) {
          return {
            allowed: false,
            forceAsk: true,
            reason: 'Write to read-only Worktree requires approval',
          };
        }
        for (const arg of args.slice(subIdx + 1)) {
          if (arg === '--' || arg.startsWith('-')) continue;
          if (
            (arg.startsWith('/') || arg.startsWith('.') || arg.includes('/')) &&
            isReadOnlyWorktreeTarget(arg, codePolicy, gitWorktreeDir)
          ) {
            return {
              allowed: false,
              forceAsk: true,
              reason: 'Write to read-only Worktree requires approval',
            };
          }
        }
      }

      if (subcommand === 'push') {
        if (substParsed.hadSubstitution) {
          return {
            allowed: false,
            forceAsk: true,
            reason: 'Dynamic command substitution in git push requires approval',
          };
        }
        const pushArgs = args.slice(subIdx + 1);
        const positionals: string[] = [];
        let afterDoubleDash = false;
        let hasExplicitRepo = false;

        for (let i = 0; i < pushArgs.length; i++) {
          const a = pushArgs[i]!;
          if (!afterDoubleDash && a === '--') {
            afterDoubleDash = true;
            continue;
          }
          if (!afterDoubleDash) {
            if (a === '--all' || a === '--mirror') {
              return {
                allowed: false,
                forceAsk: true,
                reason: `Push flag (${a}) requires human approval`,
              };
            }
            if (
              a === '-f' ||
              a === '--force' ||
              a === '--force-with-lease' ||
              a.startsWith('--force-with-lease=') ||
              a === '--force-if-includes' ||
              /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a)
            ) {
              return {
                allowed: false,
                forceAsk: true,
                reason: `Force push (${a}) requires human approval`,
              };
            }
            if (a === '--repo') {
              hasExplicitRepo = true;
              i += 1;
              continue;
            }
            if (a.startsWith('--repo=')) {
              hasExplicitRepo = true;
              continue;
            }
            if (GIT_PUSH_OPTIONS_WITH_VALUE.has(a)) {
              i += 1;
              continue;
            }
            if (a.startsWith('-')) {
              continue;
            }
          }
          positionals.push(a);
        }

        const refspecs = hasExplicitRepo ? positionals : positionals.slice(1);
        const defaultBranch = lookupBranchForWorktree(
          ctx.defaultBranchesByWorktree,
          gitWorktreeDir,
        );
        const currentBranch = lookupBranchForWorktree(
          ctx.currentBranchesByWorktree,
          gitWorktreeDir,
        );

        for (const refspec of refspecs) {
          if (refspec.startsWith('+')) {
            return {
              allowed: false,
              forceAsk: true,
              reason: `Forced refspec push (${refspec}) requires human approval`,
            };
          }
          if (defaultBranch) {
            const fullDefaultRef = `refs/heads/${defaultBranch}`;
            const colonIdx = refspec.indexOf(':');
            if (colonIdx >= 0) {
              const dst = refspec.slice(colonIdx + 1).trim();
              if (dst === defaultBranch || dst === fullDefaultRef) {
                return {
                  allowed: false,
                  forceAsk: true,
                  reason: `Push to default branch "${defaultBranch}" requires human approval`,
                };
              }
            } else {
              if (refspec === defaultBranch || refspec === fullDefaultRef) {
                return {
                  allowed: false,
                  forceAsk: true,
                  reason: `Push to default branch "${defaultBranch}" requires human approval`,
                };
              }
              if (refspec === 'HEAD' && (!currentBranch || currentBranch === defaultBranch)) {
                return {
                  allowed: false,
                  forceAsk: true,
                  reason: `Push to default branch "${defaultBranch}" requires human approval`,
                };
              }
            }
          }
        }

        if (
          refspecs.length === 0 &&
          defaultBranch &&
          (!currentBranch || currentBranch === defaultBranch)
        ) {
          return {
            allowed: false,
            forceAsk: true,
            reason: currentBranch
              ? `Push while on default branch "${defaultBranch}" requires human approval`
              : 'Push with unknown/detached branch requires human approval',
          };
        }
      }
    }
  }

  return { allowed: true, forceAsk: false };
}

function extractAllPayloadPaths(payload: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const rawInput = asRecord(payload.rawInput);
  for (const val of [
    payload.path,
    rawInput?.path,
    rawInput?.file_path,
    rawInput?.filePath,
    rawInput?.targetPath,
  ]) {
    if (typeof val === 'string' && val.trim().length > 0) {
      paths.push(val.trim());
    }
  }
  if (Array.isArray(payload.locations)) {
    for (const loc of payload.locations) {
      const rec = asRecord(loc);
      const p = firstNonEmptyString(rec?.path, rec?.uri);
      if (p) paths.push(p);
    }
  }
  return Array.from(new Set(paths));
}

const CODE_GIT_SELF_GATED_TOOLS = new Set<string>([
  'fetch_worktree',
  'pull_worktree_branch',
  'push_worktree_branch',
  'open_pull_request',
]);

export function evaluateCodeSessionPolicy(input: CodeSessionPolicyInput): CodeSessionPolicyResult {
  const codePolicy = buildCodeSessionIsolationPolicy({
    workspaceRoot: input.workspaceRoot ?? '',
    appInternalRoot: input.appInternalRoot ?? '',
    writableWorktreePaths: input.writableWorktreePaths,
    readOnlyWorktreePaths: input.readOnlyWorktreePaths,
    ...(input.readOnlyExtraPaths && input.readOnlyExtraPaths.length > 0
      ? { readOnlyExtraPaths: input.readOnlyExtraPaths }
      : {}),
    ...(input.providerReadWritePaths && input.providerReadWritePaths.length > 0
      ? { providerReadWritePaths: input.providerReadWritePaths }
      : {}),
    ...(input.conversationReadPaths && input.conversationReadPaths.length > 0
      ? { conversationReadPaths: input.conversationReadPaths }
      : {}),
    ...(input.botHomeDir ? { botHomeDir: input.botHomeDir } : {}),
    ...(input.botPrivateDir ? { botPrivateDir: input.botPrivateDir } : {}),
    ...(input.sharedDir ? { sharedDir: input.sharedDir } : {}),
    ...(input.otherBotHomes && input.otherBotHomes.length > 0
      ? { otherBotHomes: input.otherBotHomes }
      : {}),
    ...(input.otherBotPrivateDirs && input.otherBotPrivateDirs.length > 0
      ? { otherBotPrivateDirs: input.otherBotPrivateDirs }
      : {}),
  });

  const extracted = extractApprovalFields(input.category, input.payload, input.title ?? '');
  const payloadPaths = extractAllPayloadPaths(input.payload);

  // Singularity's scoped `singularity-code-git` MCP bridge enforces its own
  // code_default / code_loose ApprovalGate checks + default-branch/force-with-lease guardrails
  // inside the daemon. Auto-allow at the ACP transport layer to prevent double-prompting.
  if (
    input.category === 'mcp_tool' &&
    extracted.toolName &&
    CODE_GIT_SELF_GATED_TOOLS.has(canonicalMcpToolName(extracted.toolName)) &&
    input.payload.outsideWorkspace !== true
  ) {
    return { outcome: 'allow', forceAsk: false };
  }

  // Writes strictly require writable mounted worktrees in both code_default and code_loose
  if (input.category === 'file_write') {
    if (payloadPaths.length === 0) {
      return {
        outcome: 'ask',
        forceAsk: true,
        reason: 'Missing target path for file write',
      };
    }
    for (const targetPath of payloadPaths) {
      const check = checkPathAccess(targetPath, 'write', codePolicy, input.cwd);
      if (!check.allowed) {
        return {
          outcome: 'ask',
          forceAsk: true,
          reason: check.reason ?? `Write denied outside writable mounted worktrees: ${targetPath}`,
        };
      }
    }
    return { outcome: 'allow', forceAsk: false };
  }

  // Verified reads inside mounted worktrees (writer or reader) auto-allow in both policies
  if (input.payload.readOnly === true) {
    if (input.payload.outsideWorkspace === true) {
      return {
        outcome: 'ask',
        forceAsk: true,
        reason: 'Read outside mounted worktrees requires approval',
      };
    }
    if (payloadPaths.length > 0) {
      for (const targetPath of payloadPaths) {
        const check = checkPathAccess(targetPath, 'read', codePolicy, input.cwd);
        if (!check.allowed) {
          return {
            outcome: 'ask',
            forceAsk: true,
            reason: check.reason ?? `Read denied outside mounted worktrees: ${targetPath}`,
          };
        }
      }
      return { outcome: 'allow', forceAsk: false };
    }
    if (input.payload.outsideWorkspace === false) {
      return { outcome: 'allow', forceAsk: false };
    }
    return {
      outcome: 'ask',
      forceAsk: true,
      reason: 'Unverified read path requires approval',
    };
  }

  // Any explicit path outside mounted worktrees always forces human approval
  for (const targetPath of payloadPaths) {
    const check = checkPathAccess(targetPath, 'read', codePolicy, input.cwd);
    if (!check.allowed) {
      return {
        outcome: 'ask',
        forceAsk: true,
        reason: check.reason ?? `Path outside mounted worktrees requires approval: ${targetPath}`,
      };
    }
  }

  if (input.autonomyPolicy === 'code_default') {
    if (input.payload.outsideWorkspace === true) {
      return {
        outcome: 'ask',
        forceAsk: true,
        reason: 'Action outside mounted worktrees requires approval',
      };
    }
    if (input.category === 'shell' && extracted.command) {
      const inspect = inspectCodeLooseShellCommand(extracted.command, {
        cwd: input.cwd,
        defaultBranchesByWorktree: input.defaultBranchesByWorktree,
        currentBranchesByWorktree: input.currentBranchesByWorktree,
        writableWorktreePaths: input.writableWorktreePaths,
        readOnlyWorktreePaths: input.readOnlyWorktreePaths,
        readOnlyExtraPaths: input.readOnlyExtraPaths,
        providerReadWritePaths: input.providerReadWritePaths,
        conversationReadPaths: input.conversationReadPaths,
        workspaceRoot: input.workspaceRoot,
        appInternalRoot: input.appInternalRoot,
        botHomeDir: input.botHomeDir,
        botPrivateDir: input.botPrivateDir,
        sharedDir: input.sharedDir,
        otherBotHomes: input.otherBotHomes,
        otherBotPrivateDirs: input.otherBotPrivateDirs,
      });
      if (!inspect.allowed) {
        return {
          outcome: 'ask',
          forceAsk: inspect.forceAsk,
          reason: inspect.reason,
        };
      }
      return {
        outcome: 'ask',
        forceAsk: false,
        reason: 'Supervised mode requires approval for shell commands',
      };
    }
    return {
      outcome: 'ask',
      forceAsk: false,
    };
  }

  // code_loose
  if (input.category === 'shell') {
    if (!extracted.command) {
      return {
        outcome: 'ask',
        forceAsk: true,
        reason: 'Missing shell command',
      };
    }
    const inspect = inspectCodeLooseShellCommand(extracted.command, {
      cwd: input.cwd,
      defaultBranchesByWorktree: input.defaultBranchesByWorktree,
      currentBranchesByWorktree: input.currentBranchesByWorktree,
      writableWorktreePaths: input.writableWorktreePaths,
      readOnlyWorktreePaths: input.readOnlyWorktreePaths,
      readOnlyExtraPaths: input.readOnlyExtraPaths,
      providerReadWritePaths: input.providerReadWritePaths,
      conversationReadPaths: input.conversationReadPaths,
      workspaceRoot: input.workspaceRoot,
      appInternalRoot: input.appInternalRoot,
      botHomeDir: input.botHomeDir,
      botPrivateDir: input.botPrivateDir,
      sharedDir: input.sharedDir,
      otherBotHomes: input.otherBotHomes,
      otherBotPrivateDirs: input.otherBotPrivateDirs,
    });
    if (inspect.allowed) {
      return { outcome: 'allow', forceAsk: false };
    }
    return {
      outcome: 'ask',
      forceAsk: inspect.forceAsk,
      reason: inspect.reason,
    };
  }

  if (input.payload.outsideWorkspace === true) {
    return {
      outcome: 'ask',
      forceAsk: true,
      reason: 'Action outside mounted worktrees requires approval',
    };
  }

  return { outcome: 'allow', forceAsk: false };
}

/**
 * Evaluates Bot AutonomyPolicy and manages pending human Approvals,
 * pausing ACP runtime permission requests until resolved via REST/WS.
 */
export class ApprovalGate {
  private readonly pending = new Map<string, PendingApprovalEntry>();
  private readonly resolving = new Set<string>();
  private onApprovalCreated?: (approval: Approval) => void | Promise<void>;
  private onApprovalResolved?: (
    approval: Approval,
    decision: ApprovalDecision,
  ) => void | Promise<void>;

  constructor(
    private readonly storage: StorageProvider,
    private readonly wsHub: WsHub,
  ) {}

  setOnApprovalCreated(handler: (approval: Approval) => void | Promise<void>): void {
    this.onApprovalCreated = handler;
  }

  setOnApprovalResolved(
    handler: (approval: Approval, decision: ApprovalDecision) => void | Promise<void>,
  ): void {
    this.onApprovalResolved = handler;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  evaluatePolicy(
    bot: Bot,
    category: ApprovalCategory,
    payload: Record<string, unknown>,
    title = '',
    context?: { isolationPolicy?: IsolationPolicy; cwd?: string },
  ): 'allow' | 'deny' | 'ask' {
    const policy = bot.autonomyPolicy;
    const extracted = extractApprovalFields(category, payload, title);

    for (const rule of policy.rules) {
      if (this.ruleMatches(rule, category, extracted.targetText)) {
        return rule.effect;
      }
    }

    if (category === 'mcp_tool' && isAlwaysAllowedHarnessTool(extracted.toolName)) {
      return 'allow';
    }

    // Provider runtime/state directories (e.g. ~/.grok, ~/.gemini, ~/.claude, ~/.codex,
    // or user-configured paths) and Grok compaction transcripts are read-write without prompts.
    const payloadPaths = extractAllPayloadPaths(payload);
    if (category === 'file_write' && (payloadPaths.length > 0 || extracted.path)) {
      const targets = payloadPaths.length > 0 ? payloadPaths : [extracted.path!];
      const allProviderAllowed = targets.every((targetPath) => {
        const resolved = context?.isolationPolicy
          ? checkPathAccess(targetPath, 'write', context.isolationPolicy, context.cwd).resolvedPath
          : targetPath;
        return (
          isGrokCompactionPath(resolved) ||
          isGrokCompactionPath(targetPath) ||
          isProviderReadWritePath(resolved, context?.isolationPolicy, context?.cwd) ||
          isProviderReadWritePath(targetPath, context?.isolationPolicy, context?.cwd)
        );
      });
      if (allProviderAllowed) {
        return 'allow';
      }
    }

    if (
      payload.readOnly === true &&
      (payloadPaths.length > 0 || extracted.path) &&
      context?.isolationPolicy?.providerReadWritePaths &&
      context.isolationPolicy.providerReadWritePaths.length > 0
    ) {
      const targets = payloadPaths.length > 0 ? payloadPaths : [extracted.path!];
      const allProviderReads = targets.every((targetPath) =>
        isProviderReadWritePath(targetPath, context.isolationPolicy, context.cwd),
      );
      if (allProviderReads) {
        return 'allow';
      }
    }

    if (policy.mode === 'full_auto') {
      return 'allow';
    }

    // Verified read-only operations inside permitted Workspace paths are auto-approved
    // in both `ask` and `workspace_auto` per designs/archive/04-routines-and-services.md Section 3.1.
    if (payload.readOnly === true && payload.outsideWorkspace === false) {
      return 'allow';
    }

    // Singularity's in-process harness MCP server (`singularity-harness`) enforces its own
    // fine-grained internal ApprovalGate checks for high-risk mutations (delete_bot,
    // manage_plugin, manage_mcp_server, register_project, etc.) and IsolationPolicy checks
    // for file I/O. Auto-allowing at the ACP transport layer prevents approval spam and
    // double-prompting while still failing closed on verified outsideWorkspace escapes.
    if (
      category === 'mcp_tool' &&
      payload.isHarnessMcp === true &&
      payload.outsideWorkspace !== true
    ) {
      return 'allow';
    }

    // Safe read-only Singularity harness MCP tools (list_*, get_*, search_workspace,
    // read_code_session, workspace_browse) never mutate state and auto-approve in both
    // `ask` and `workspace_auto` unless an explicit path check marked them outsideWorkspace.
    if (
      category === 'mcp_tool' &&
      isSafeReadOnlyMcpTool(extracted.toolName) &&
      payload.outsideWorkspace !== true &&
      (canonicalMcpToolName(extracted.toolName ?? '') !== 'read_text_file' ||
        payload.outsideWorkspace === false)
    ) {
      return 'allow';
    }

    // When a Bot is actively working inside a Code Session's writable Worktree, allow
    // verified file writes inside that writable Worktree (matching Code Session Supervised
    // semantics so edits don't prompt on every file).
    if (
      category === 'file_write' &&
      extracted.path &&
      context?.isolationPolicy?.writableWorktreePaths &&
      context.isolationPolicy.writableWorktreePaths.length > 0
    ) {
      const check = checkPathAccess(extracted.path, 'write', context.isolationPolicy, context.cwd);
      if (
        check.allowed &&
        context.isolationPolicy.writableWorktreePaths.some((root) =>
          isPathInside(check.resolvedPath, root),
        )
      ) {
        return 'allow';
      }
    }

    // shared/ and services/ are native Workspace trees. Writing there is not an
    // approval, in any autonomy mode. Bot-home writes still follow the mode.
    if (category === 'file_write' && isSharedOrServicesWrite(payload, context?.isolationPolicy)) {
      return 'allow';
    }

    if (policy.mode === 'workspace_auto') {
      if (category === 'file_write') {
        // Fail CLOSED: only auto-allow file_write when explicitly verified inside workspace.
        return payload.outsideWorkspace === false ? 'allow' : 'ask';
      }
      if (category === 'mcp_tool' && isSafeReadOnlyMcpTool(extracted.toolName)) {
        return 'allow';
      }
      if (category === 'mcp_tool' && isWorkspaceAutoHarnessTool(extracted.toolName)) {
        return 'allow';
      }
      if (
        category === 'shell' &&
        extracted.command &&
        isSafeWorkspaceReadOnlyShellCommand(
          extracted.command,
          context?.isolationPolicy,
          context?.cwd,
        )
      ) {
        return 'allow';
      }
    }

    return 'ask';
  }

  async requestPermission(input: ApprovalRequestInput): Promise<ApprovalDecision> {
    // Re-read the latest bot state so `approve_always` rules persisted earlier
    // in the same turn take effect immediately.
    const latestBot = (await this.storage.repos.bots.getById(input.bot.id)) ?? input.bot;
    const normalizedPayload = normalizeApprovalPayload(input.category, input.payload, input.title);
    const explicitRule = this.firstMatchingRuleEffect(
      latestBot.autonomyPolicy.rules,
      input.category,
      normalizedPayload,
      input.title,
    );
    // forceAsk blocks mode-based auto-allow (full_auto / workspace_auto) but must
    // still honor an explicit allow or deny rule. Otherwise Approve Always persists
    // a rule that the next call ignores.
    const policyOutcome = explicitRule
      ? explicitRule
      : input.forceAsk
        ? 'ask'
        : this.evaluatePolicy(latestBot, input.category, normalizedPayload, input.title, {
            isolationPolicy: input.isolationPolicy,
            cwd: input.cwd,
          });

    let effectiveOutcome = policyOutcome;
    if (
      !input.forceAsk &&
      effectiveOutcome === 'ask' &&
      input.unattendedApprovalMode === 'scoped_allowlist' &&
      input.scopedAllowlist &&
      input.scopedAllowlist.length > 0
    ) {
      const { targetText } = extractApprovalFields(input.category, normalizedPayload, input.title);
      for (const rule of input.scopedAllowlist) {
        if (this.ruleMatches(rule, input.category, targetText)) {
          effectiveOutcome = rule.effect;
          break;
        }
      }
    }

    if (effectiveOutcome === 'allow') {
      await this.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: input.workspaceId,
        actor: { kind: 'bot', id: latestBot.id, displayName: latestBot.name },
        action: 'approval.auto_approved',
        targetType: 'approval',
        targetId: input.messageId ?? input.conversationId,
        detail: {
          category: input.category,
          title: input.title,
          ...(input.routineRunId ? { routineRunId: input.routineRunId } : {}),
        },
        createdAt: new Date().toISOString(),
      });
      return 'approve_once';
    }

    if (effectiveOutcome === 'deny') {
      await this.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: input.workspaceId,
        actor: { kind: 'bot', id: latestBot.id, displayName: latestBot.name },
        action: 'approval.auto_denied',
        targetType: 'approval',
        targetId: input.messageId ?? input.conversationId,
        detail: {
          category: input.category,
          title: input.title,
          ...(input.routineRunId ? { routineRunId: input.routineRunId } : {}),
        },
        createdAt: new Date().toISOString(),
      });
      return 'deny';
    }

    const now = new Date().toISOString();
    const approval: Approval = {
      id: `appr_${crypto.randomUUID()}`,
      workspaceId: input.workspaceId,
      botId: latestBot.id,
      codeSessionId: input.codeSessionId ?? null,
      conversationId: input.conversationId,
      messageId: input.messageId ?? null,
      routineRunId: input.routineRunId ?? null,
      category: input.category,
      title: input.title,
      payload: normalizedPayload,
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: now,
      resolvedAt: null,
    };

    const saved = await this.storage.repos.approvals.upsert(approval);

    let settled = false;
    let settledDecision: ApprovalDecision | null = null;
    let resolveDecision!: (decision: ApprovalDecision) => void;
    const entry: PendingApprovalEntry = {
      approvalId: saved.id,
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      codeSessionId: input.codeSessionId ?? null,
      turnId: input.turnId,
      botId: latestBot.id,
      onWaitStateChange: input.onWaitStateChange,
      resolve: (decision) => {
        resolveDecision(decision);
      },
    };
    const decisionPromise = new Promise<ApprovalDecision>((resolve) => {
      resolveDecision = (decision) => {
        if (settled) return;
        settled = true;
        settledDecision = decision;
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = undefined;
        }
        resolve(decision);
      };
    });
    if (
      input.unattendedApprovalMode === 'deny_on_timeout' &&
      typeof input.approvalTimeoutMs === 'number' &&
      input.approvalTimeoutMs > 0
    ) {
      entry.timer = setTimeout(() => {
        void this.expireEntries([entry], 'Denied automatically on unattended approval timeout');
      }, input.approvalTimeoutMs);
      entry.timer.unref?.();
    }
    this.pending.set(saved.id, entry);

    if (input.onWaitStateChange) {
      const waitStatePromise = Promise.resolve(input.onWaitStateChange('waiting_approval')).catch(
        () => undefined,
      );
      await Promise.race([waitStatePromise, decisionPromise]);
    }

    if (settled) {
      return settledDecision ?? 'deny';
    }

    this.wsHub.broadcast(input.workspaceId, 'bot.status_changed', {
      botId: latestBot.id,
      conversationId: input.conversationId,
      status: 'waiting_approval',
    });
    this.wsHub.broadcast(input.workspaceId, 'approval.created', {
      approval: saved,
    });

    if (this.onApprovalCreated) {
      void Promise.resolve(this.onApprovalCreated(saved)).catch(() => {
        // Notification hooks (on_approval_requested) never block human approval flow
      });
    }

    return decisionPromise;
  }

  async createStandaloneApproval(input: StandaloneApprovalInput): Promise<Approval> {
    const normalizedPayload = normalizeApprovalPayload(input.category, input.payload, input.title);
    const approval: Approval = {
      id: `appr_${crypto.randomUUID()}`,
      workspaceId: input.workspaceId,
      botId: input.botId,
      codeSessionId: input.codeSessionId ?? null,
      conversationId: input.conversationId ?? null,
      messageId: null,
      routineRunId: null,
      category: input.category,
      title: input.title,
      payload: normalizedPayload,
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    };
    const saved = await this.storage.repos.approvals.upsert(approval);
    this.wsHub.broadcast(input.workspaceId, 'approval.created', {
      approval: saved,
    });
    if (this.onApprovalCreated) {
      void Promise.resolve(this.onApprovalCreated(saved)).catch(() => {
        // Notification hooks never block approval creation
      });
    }
    return saved;
  }

  async requestCodeSessionPermission(
    input: CodeSessionApprovalRequestInput,
  ): Promise<ApprovalDecision> {
    const normalizedPayload = normalizeApprovalPayload(input.category, input.payload, input.title);
    const session = await this.storage.repos.codeSessions.getById(input.codeSessionId);
    const sessionRule = this.firstMatchingRuleEffect(
      session?.approvalRules ?? [],
      input.category,
      normalizedPayload,
      input.title,
    );
    // Session Approve Always rules are explicit allows, matching Bot Autonomy Policy
    // rules: they apply even when Supervised mode or forceAsk would otherwise prompt.
    if (sessionRule === 'allow') {
      await this.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: input.workspaceId,
        actor: { kind: 'service', id: input.codeSessionId, displayName: 'Code Session' },
        action: 'approval.auto_approved',
        targetType: 'approval',
        targetId: input.messageId ?? input.codeSessionId,
        detail: {
          codeSessionId: input.codeSessionId,
          category: input.category,
          title: input.title,
          matchedSessionRule: true,
        },
        createdAt: new Date().toISOString(),
      });
      return 'approve_once';
    }
    if (sessionRule === 'deny') {
      return 'deny';
    }

    const evaluation = evaluateCodeSessionPolicy({
      autonomyPolicy: input.autonomyPolicy,
      category: input.category,
      payload: normalizedPayload,
      title: input.title,
      cwd: input.cwd,
      defaultBranchesByWorktree: input.defaultBranchesByWorktree,
      currentBranchesByWorktree: input.currentBranchesByWorktree,
      writableWorktreePaths: input.writableWorktreePaths,
      readOnlyWorktreePaths: input.readOnlyWorktreePaths,
      readOnlyExtraPaths: input.readOnlyExtraPaths,
      providerReadWritePaths: input.providerReadWritePaths,
      conversationReadPaths: input.conversationReadPaths,
      workspaceRoot: input.workspaceRoot,
      appInternalRoot: input.appInternalRoot,
      botHomeDir: input.botHomeDir,
      botPrivateDir: input.botPrivateDir,
      sharedDir: input.sharedDir,
      otherBotHomes: input.otherBotHomes,
      otherBotPrivateDirs: input.otherBotPrivateDirs,
    });

    if (evaluation.outcome === 'allow') {
      await this.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: input.workspaceId,
        actor: { kind: 'service', id: input.codeSessionId, displayName: 'Code Session' },
        action: 'approval.auto_approved',
        targetType: 'approval',
        targetId: input.messageId ?? input.codeSessionId,
        detail: {
          codeSessionId: input.codeSessionId,
          category: input.category,
          title: input.title,
        },
        createdAt: new Date().toISOString(),
      });
      return 'approve_once';
    }

    const approval: Approval = {
      id: `appr_${crypto.randomUUID()}`,
      workspaceId: input.workspaceId,
      botId: null,
      codeSessionId: input.codeSessionId,
      conversationId: null,
      messageId: input.messageId ?? null,
      routineRunId: null,
      category: input.category,
      title: input.title,
      payload: {
        ...normalizedPayload,
        ...(evaluation.reason ? { reason: evaluation.reason } : {}),
        ...(evaluation.forceAsk ? { forceAsk: true } : {}),
      },
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    };

    const saved = await this.storage.repos.approvals.upsert(approval);

    let settled = false;
    let settledDecision: ApprovalDecision | null = null;
    let resolveDecision!: (decision: ApprovalDecision) => void;
    const entry: PendingApprovalEntry = {
      approvalId: saved.id,
      workspaceId: input.workspaceId,
      conversationId: null,
      codeSessionId: input.codeSessionId,
      turnId: input.turnId,
      botId: null,
      onWaitStateChange: input.onWaitStateChange,
      resolve: (decision) => {
        resolveDecision(decision);
      },
    };
    const decisionPromise = new Promise<ApprovalDecision>((resolve) => {
      resolveDecision = (decision) => {
        if (settled) return;
        settled = true;
        settledDecision = decision;
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = undefined;
        }
        resolve(decision);
      };
    });
    if (typeof input.approvalTimeoutMs === 'number' && input.approvalTimeoutMs > 0) {
      entry.timer = setTimeout(() => {
        void this.expireEntries([entry], 'Timed out waiting for approval');
      }, input.approvalTimeoutMs);
      entry.timer.unref?.();
    }
    this.pending.set(saved.id, entry);

    if (input.onWaitStateChange) {
      const waitStatePromise = Promise.resolve(
        input.onWaitStateChange('waiting_approval', saved),
      ).catch(() => undefined);
      await Promise.race([waitStatePromise, decisionPromise]);
    }

    if (settled) {
      return settledDecision ?? 'deny';
    }

    this.wsHub.broadcast(input.workspaceId, 'approval.created', {
      approval: saved,
    });

    if (this.onApprovalCreated) {
      void Promise.resolve(this.onApprovalCreated(saved)).catch(() => {
        // Notification hooks never block human approval flow
      });
    }

    return decisionPromise;
  }

  async resolveApproval(
    approvalId: string,
    decision: ApprovalDecision,
    actorId: string,
    note?: string,
    expectedWorkspaceId?: string,
  ): Promise<
    | { status: 'ok'; approval: Approval }
    | { status: 'not_found' }
    | { status: 'already_resolved'; approval: Approval }
    | { status: 'invalid_decision'; error: string }
  > {
    if (this.resolving.has(approvalId)) {
      const existing = await this.storage.repos.approvals.getById(approvalId);
      if (existing) {
        return { status: 'already_resolved', approval: existing };
      }
      return { status: 'not_found' };
    }

    this.resolving.add(approvalId);
    try {
      const existing = await this.storage.repos.approvals.getById(approvalId);
      if (!existing) {
        return { status: 'not_found' };
      }
      if (expectedWorkspaceId && existing.workspaceId !== expectedWorkspaceId) {
        return { status: 'not_found' };
      }
      if (existing.status !== 'pending') {
        return { status: 'already_resolved', approval: existing };
      }

      if (
        decision === 'approve_always' &&
        (existing.category === 'project_register' ||
          existing.category === 'code_dispatch' ||
          existing.category === 'code_split' ||
          existing.category === 'code_spawn_continue')
      ) {
        return {
          status: 'invalid_decision',
          error:
            'Approve Always is not supported for Dispatch, Split, Continue Spawning, or Project registration approvals',
        };
      }

      const effectiveDecision: ApprovalDecision = decision;

      const updated: Approval = {
        ...existing,
        status: effectiveDecision === 'deny' ? 'denied' : 'approved',
        resolvedByActorId: actorId,
        resolutionNote: note ?? null,
        resolvedAt: new Date().toISOString(),
      };

      const isProjectRegisterApprove =
        existing.category === 'project_register' && effectiveDecision !== 'deny';
      if (isProjectRegisterApprove && this.onApprovalResolved) {
        try {
          await Promise.resolve(this.onApprovalResolved(updated, effectiveDecision));
        } catch (err) {
          return {
            status: 'invalid_decision',
            error: err instanceof Error ? err.message : 'Failed to register Project',
          };
        }
      }

      const saved = await this.storage.repos.approvals.upsert(updated);

      if (effectiveDecision === 'approve_always' && saved.category !== 'project_register') {
        await this.persistAlwaysAllowRule(saved);
      }

      await this.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: saved.workspaceId,
        actor: { kind: 'human', id: actorId },
        action: `approval.${effectiveDecision}`,
        targetType: 'approval',
        targetId: saved.id,
        detail: {
          botId: saved.botId,
          codeSessionId: saved.codeSessionId,
          category: saved.category,
          title: saved.title,
          note: note ?? null,
        },
        createdAt: new Date().toISOString(),
      });

      this.wsHub.broadcast(saved.workspaceId, 'approval.resolved', {
        approval: saved,
      });

      const waiter = this.pending.get(saved.id);
      if (waiter) {
        if (waiter.timer) clearTimeout(waiter.timer);
        this.pending.delete(saved.id);
        if (waiter.onWaitStateChange) {
          await Promise.resolve(waiter.onWaitStateChange('running')).catch(() => undefined);
        }
        // Control returns to the ACP agent to continue/finish its turn
        if (saved.botId && saved.conversationId) {
          this.wsHub.broadcast(saved.workspaceId, 'bot.status_changed', {
            botId: saved.botId,
            conversationId: saved.conversationId,
            status: 'thinking',
          });
        }
        waiter.resolve(effectiveDecision);
      }

      if (!isProjectRegisterApprove && this.onApprovalResolved) {
        await Promise.resolve(this.onApprovalResolved(saved, effectiveDecision)).catch(
          () => undefined,
        );
      }

      return { status: 'ok', approval: saved };
    } finally {
      this.resolving.delete(approvalId);
    }
  }

  async cancelForTurn(turnId: string, reason = 'Turn cancelled'): Promise<number> {
    const matches: PendingApprovalEntry[] = [];
    for (const entry of this.pending.values()) {
      if (entry.turnId === turnId) {
        matches.push(entry);
      }
    }
    return this.expireEntries(matches, reason);
  }

  async cancelForConversation(conversationId: string, reason = 'Turn cancelled'): Promise<number> {
    const matches: PendingApprovalEntry[] = [];
    for (const entry of this.pending.values()) {
      if (entry.conversationId === conversationId) {
        matches.push(entry);
      }
    }
    return this.expireEntries(matches, reason);
  }

  async cancelForCodeSession(
    codeSessionId: string,
    reason = 'Code Session stopped',
  ): Promise<number> {
    const matches: PendingApprovalEntry[] = [];
    for (const entry of this.pending.values()) {
      if (entry.codeSessionId === codeSessionId) {
        matches.push(entry);
      }
    }
    return this.expireEntries(matches, reason);
  }

  async cancelAll(reason = 'Daemon stopped active turns'): Promise<number> {
    const entries = Array.from(this.pending.values());
    return this.expireEntries(entries, reason);
  }

  /**
   * Marks any pending approvals left over in storage from a prior daemon process
   * as `expired` during startup recovery.
   */
  async expireOrphanedPending(workspaceId: string): Promise<number> {
    const pendingList = await this.storage.repos.approvals.list(workspaceId, {
      status: 'pending',
    });
    const now = new Date().toISOString();
    let count = 0;
    for (const approval of pendingList) {
      if (this.pending.has(approval.id)) continue;
      await this.storage.repos.approvals.upsert({
        ...approval,
        status: 'expired',
        resolutionNote: 'Expired on daemon restart',
        resolvedAt: now,
      });
      count += 1;
    }
    return count;
  }

  private async expireEntries(entries: PendingApprovalEntry[], reason: string): Promise<number> {
    let count = 0;
    for (const entry of entries) {
      if (this.resolving.has(entry.approvalId) || !this.pending.has(entry.approvalId)) continue;
      this.resolving.add(entry.approvalId);
      try {
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(entry.approvalId);

        const existing = await this.storage.repos.approvals.getById(entry.approvalId);
        if (existing && existing.status === 'pending') {
          const expired: Approval = {
            ...existing,
            status: 'expired',
            resolutionNote: reason,
            resolvedAt: new Date().toISOString(),
          };
          const saved = await this.storage.repos.approvals.upsert(expired);
          this.wsHub.broadcast(saved.workspaceId, 'approval.resolved', {
            approval: saved,
          });
        }

        if (entry.onWaitStateChange) {
          await Promise.resolve(entry.onWaitStateChange('running')).catch(() => undefined);
        }

        entry.resolve('deny');
        count += 1;
      } finally {
        this.resolving.delete(entry.approvalId);
      }
    }
    return count;
  }

  private firstMatchingRuleEffect(
    rules: PolicyRule[],
    category: ApprovalCategory,
    payload: Record<string, unknown>,
    title: string,
  ): 'allow' | 'deny' | 'ask' | null {
    const { targetText } = extractApprovalFields(category, payload, title);
    for (const rule of rules) {
      if (this.ruleMatches(rule, category, targetText)) {
        return rule.effect;
      }
    }
    return null;
  }

  private ruleMatches(rule: PolicyRule, category: ApprovalCategory, targetText: string): boolean {
    if (!targetText) return false;
    if (rule.category === 'shell_prefix' && category === 'shell') {
      const pattern = rule.pattern.trim();
      if (!pattern) return false;
      return targetText === pattern || targetText.startsWith(`${pattern} `);
    }
    if (rule.category === 'mcp_tool' && category === 'mcp_tool') {
      return mcpToolRuleMatches(rule.pattern, targetText);
    }
    if (rule.category === 'path_glob' && category === 'file_write') {
      return globToRegExp(rule.pattern).test(targetText);
    }
    if (rule.category === 'service_action' && category === 'service_lifecycle') {
      return targetText === rule.pattern;
    }
    return false;
  }

  private deriveAlwaysAllowRule(approval: Approval): PolicyRule | null {
    if (
      approval.category === 'project_register' ||
      approval.category === 'code_dispatch' ||
      approval.category === 'code_split' ||
      approval.category === 'code_spawn_continue'
    ) {
      return null;
    }

    const extracted = extractApprovalFields(approval.category, approval.payload, approval.title);

    let ruleCategory: PolicyRule['category'] | null = null;
    let pattern = '';

    if (approval.category === 'shell' && extracted.command) {
      ruleCategory = 'shell_prefix';
      pattern = extracted.command.split(/\s+/)[0] ?? extracted.command;
    } else if (approval.category === 'mcp_tool' && extracted.toolName) {
      ruleCategory = 'mcp_tool';
      pattern = extracted.toolName;
    } else if (approval.category === 'file_write' && extracted.path) {
      ruleCategory = 'path_glob';
      pattern = extracted.path;
    } else if (approval.category === 'service_lifecycle') {
      ruleCategory = 'service_action';
      pattern = extracted.targetText || approval.title;
    }

    if (!ruleCategory || !pattern) return null;

    return {
      id: `rule_${crypto.randomUUID()}`,
      effect: 'allow',
      category: ruleCategory,
      pattern,
      note: `Auto-added from approval ${approval.id}`,
    };
  }

  private ruleAlreadyPresent(rules: PolicyRule[], candidate: PolicyRule): boolean {
    return rules.some(
      (rule) =>
        rule.effect === 'allow' &&
        rule.category === candidate.category &&
        rule.pattern === candidate.pattern,
    );
  }

  private async persistAlwaysAllowRule(approval: Approval): Promise<void> {
    const newRule = this.deriveAlwaysAllowRule(approval);
    if (!newRule) return;

    // Inline Bot consults keep writing to the Bot Autonomy Policy.
    if (approval.botId) {
      const bot = await this.storage.repos.bots.getById(approval.botId);
      if (!bot) return;
      if (this.ruleAlreadyPresent(bot.autonomyPolicy.rules, newRule)) return;

      await this.storage.repos.bots.upsert({
        ...bot,
        autonomyPolicy: {
          ...bot.autonomyPolicy,
          rules: [...bot.autonomyPolicy.rules, newRule],
        },
        updatedAt: new Date().toISOString(),
      });
      return;
    }

    // Provider tool approvals on a Code Session persist session-scoped rules only.
    if (!approval.codeSessionId) return;
    const session = await this.storage.repos.codeSessions.getById(approval.codeSessionId);
    if (!session) return;
    const rules = session.approvalRules ?? [];
    if (this.ruleAlreadyPresent(rules, newRule)) return;
    await this.storage.repos.codeSessions.setApprovalRules(session.id, [...rules, newRule]);
  }
}
