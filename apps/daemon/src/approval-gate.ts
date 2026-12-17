import crypto from 'node:crypto';
import path from 'node:path';
import type {
  Approval,
  ApprovalCategory,
  ApprovalDecision,
  Bot,
  PolicyRule,
  UnattendedApprovalMode,
} from '@singularity/contracts';
import { checkPathAccess, resolveRealPathSafe, type IsolationPolicy } from '@singularity/acp';
import type { StorageProvider } from '@singularity/storage';
import { CONTROL_PLANE_READ_ONLY_TOOL_NAMES } from './harness-control-plane.js';
import type { WsHub } from './ws-hub.js';

export interface ApprovalRequestInput {
  workspaceId: string;
  bot: Bot;
  conversationId: string;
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
  conversationId: string;
  turnId?: string;
  botId: string;
  timer?: ReturnType<typeof setTimeout>;
  onWaitStateChange?: (state: 'waiting_approval' | 'running') => void | Promise<void>;
  resolve: (decision: ApprovalDecision) => void;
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
  const toolName = firstNonEmptyString(
    payload.toolName,
    rawInput?.toolName,
    rawInput?.tool,
    rawInput?.name,
  );

  let targetText = '';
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
    ...(extracted.path && typeof payload.path !== 'string'
      ? { path: extracted.path }
      : {}),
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

  // Validate any path-like arguments stay inside allowed Workspace read roots
  for (const arg of args) {
    if (!arg || arg.startsWith('-')) continue;
    // Always reject home tilde or explicit private/internal references
    if (arg.startsWith('~')) return false;
    const looksLikePath =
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
  if (!arg || arg.startsWith('~') || arg.includes('\0')) {
    return false;
  }
  if (isolationPolicy) {
    const check = checkPathAccess(arg, 'read', isolationPolicy, cwd ?? isolationPolicy.botHomeDir);
    return check.allowed;
  }
  // Without an explicit IsolationPolicy, fail closed on absolute paths, parent traversal, or internal paths
  if (arg.startsWith('/') || arg === '..' || arg.startsWith('../') || arg.includes('/../')) {
    return false;
  }
  if (arg.includes('.singularity')) {
    return false;
  }
  return true;
}

/**
 * Evaluates Bot AutonomyPolicy and manages pending human Approvals,
 * pausing ACP runtime permission requests until resolved via REST/WS.
 */
export class ApprovalGate {
  private readonly pending = new Map<string, PendingApprovalEntry>();
  private readonly resolving = new Set<string>();
  private onApprovalCreated?: (approval: Approval) => void | Promise<void>;

  constructor(
    private readonly storage: StorageProvider,
    private readonly wsHub: WsHub,
  ) {}

  setOnApprovalCreated(handler: (approval: Approval) => void | Promise<void>): void {
    this.onApprovalCreated = handler;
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

    if (policy.mode === 'full_auto') {
      return 'allow';
    }

    // Verified read-only operations inside permitted Workspace paths are auto-approved
    // in both `ask` and `workspace_auto` per designs/04-routines-and-services.md Section 3.1.
    if (payload.readOnly === true && payload.outsideWorkspace === false) {
      return 'allow';
    }

    // shared/ and services/ are native Workspace trees. Writing there is not an
    // approval, in any autonomy mode. Bot-home writes still follow the mode.
    if (
      category === 'file_write' &&
      isSharedOrServicesWrite(payload, context?.isolationPolicy)
    ) {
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
    const normalizedPayload = normalizeApprovalPayload(
      input.category,
      input.payload,
      input.title,
    );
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
        : this.evaluatePolicy(
            latestBot,
            input.category,
            normalizedPayload,
            input.title,
            {
              isolationPolicy: input.isolationPolicy,
              cwd: input.cwd,
            },
          );

    let effectiveOutcome = policyOutcome;
    if (
      !input.forceAsk &&
      effectiveOutcome === 'ask' &&
      input.unattendedApprovalMode === 'scoped_allowlist' &&
      input.scopedAllowlist &&
      input.scopedAllowlist.length > 0
    ) {
      const { targetText } = extractApprovalFields(
        input.category,
        normalizedPayload,
        input.title,
      );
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

    if (input.onWaitStateChange) {
      await Promise.resolve(input.onWaitStateChange('waiting_approval')).catch(() => undefined);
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

    return new Promise<ApprovalDecision>((resolve) => {
      const entry: PendingApprovalEntry = {
        approvalId: saved.id,
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
        turnId: input.turnId,
        botId: latestBot.id,
        onWaitStateChange: input.onWaitStateChange,
        resolve,
      };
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
    });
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

      const updated: Approval = {
        ...existing,
        status: decision === 'deny' ? 'denied' : 'approved',
        resolvedByActorId: actorId,
        resolutionNote: note ?? null,
        resolvedAt: new Date().toISOString(),
      };

      const saved = await this.storage.repos.approvals.upsert(updated);

      if (decision === 'approve_always') {
        await this.persistAlwaysAllowRule(saved);
      }

      await this.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: saved.workspaceId,
        actor: { kind: 'human', id: actorId },
        action: `approval.${decision}`,
        targetType: 'approval',
        targetId: saved.id,
        detail: {
          botId: saved.botId,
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
        if (saved.conversationId) {
          this.wsHub.broadcast(saved.workspaceId, 'bot.status_changed', {
            botId: saved.botId,
            conversationId: saved.conversationId,
            status: 'thinking',
          });
        }
        waiter.resolve(decision);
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

  async cancelForConversation(
    conversationId: string,
    reason = 'Turn cancelled',
  ): Promise<number> {
    const matches: PendingApprovalEntry[] = [];
    for (const entry of this.pending.values()) {
      if (entry.conversationId === conversationId) {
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

  private async expireEntries(
    entries: PendingApprovalEntry[],
    reason: string,
  ): Promise<number> {
    let count = 0;
    for (const entry of entries) {
      if (!this.pending.has(entry.approvalId)) continue;
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(entry.approvalId);
      if (entry.onWaitStateChange) {
        await Promise.resolve(entry.onWaitStateChange('running')).catch(() => undefined);
      }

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

      entry.resolve('deny');
      count += 1;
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

  private ruleMatches(
    rule: PolicyRule,
    category: ApprovalCategory,
    targetText: string,
  ): boolean {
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

  private async persistAlwaysAllowRule(approval: Approval): Promise<void> {
    const bot = await this.storage.repos.bots.getById(approval.botId);
    if (!bot) return;

    const extracted = extractApprovalFields(
      approval.category,
      approval.payload,
      approval.title,
    );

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

    if (!ruleCategory || !pattern) return;

    const alreadyExists = bot.autonomyPolicy.rules.some(
      (r) =>
        r.effect === 'allow' &&
        r.category === ruleCategory &&
        r.pattern === pattern,
    );
    if (alreadyExists) return;

    const newRule: PolicyRule = {
      id: `rule_${crypto.randomUUID()}`,
      effect: 'allow',
      category: ruleCategory,
      pattern,
      note: `Auto-added from approval ${approval.id}`,
    };

    await this.storage.repos.bots.upsert({
      ...bot,
      autonomyPolicy: {
        ...bot.autonomyPolicy,
        rules: [...bot.autonomyPolicy.rules, newRule],
      },
      updatedAt: new Date().toISOString(),
    });
  }
}
