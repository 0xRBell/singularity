import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import {
  areChecklistItemsEqual,
  type ApprovalCategory,
  type ApprovalDecision,
  type ChecklistItem,
  type ContextUsage,
  type DriverCapabilities,
  type ProviderModelCatalog,
  type TurnUsage,
} from '@singularity/contracts';
import {
  extractChecklistStepsFromToolInput,
  isChecklistToolName,
  normalizePlanEntries,
} from './checklist-normalizer.js';
import {
  COMPACTION_CONTINUE_PROMPT,
  isCompactingStatusText,
  isCompactionToolName,
  isGrokSessionNotificationMethod,
  isManualCompactPrompt,
  parseAutoContinueCompleted,
  parseCompactionSignal,
  parseCompactionSignalFromText,
  sessionIdFromNotification,
  type CompactionSignal,
} from './compaction.js';
import {
  extractModelCatalog,
  extractSessionModeCatalog,
  resolveAcpModeForPermissionMode,
  type AcpPermissionMode,
  type AcpSessionModeCatalog,
} from './config-options.js';
import type {
  AcpTurnEvent,
  PermissionRequestHandler,
  PermissionResolution,
} from './events.js';
import {
  checkPathAccess,
  detectSeatbeltDenial,
  PathAccessDeniedError,
  readGuardedTextFile,
  writeGuardedTextFile,
  type IsolationPolicy,
} from './isolator.js';
import {
  JsonRpcLocalError,
  JsonRpcRemoteError,
  type JsonRpcStdioTransport,
} from './jsonrpc.js';
import {
  JSON_RPC_ERROR_CODES,
  type AcpFsReadTextFileParams,
  type AcpFsWriteTextFileParams,
  type AcpPermissionOption,
  type AcpPromptResult,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionConfigOption,
  type AcpSessionUpdateParams,
  type AcpSetConfigOptionResult,
} from './protocol.js';
import { parseContextUsage, parseTurnUsage } from './usage.js';

export type PromptContentBlock =
  | { type: 'text'; text: string }
  | { type: 'resource_link'; uri: string; name?: string; mimeType?: string; title?: string }
  | { type: 'image'; mimeType: string; data: string };

export function normalizePromptContent(content: string | PromptContentBlock[]): PromptContentBlock[] {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  return content;
}

export function promptContentToText(content: string | PromptContentBlock[]): string {
  if (typeof content === 'string') return content;
  return content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n\n');
}

export interface AcpSessionRuntimeOptions {
  acpSessionId: string;
  capabilities: DriverCapabilities;
  modelCatalog?: ProviderModelCatalog;
  activeModel?: string | null;
  activeReasoningLevel?: string | null;
  optionWarnings?: string[];
  modeCatalog?: AcpSessionModeCatalog;
  activeModeId?: string | null;
  transport: JsonRpcStdioTransport;
  child: ChildProcess;
  cwd: string;
  stderrLog: string[];
  isolationPolicy?: IsolationPolicy;
  fallbackSystemPrompt?: string;
  onPermissionRequest?: PermissionRequestHandler;
  onEvent?: (event: AcpTurnEvent) => void;
  cleanup?: () => void;
  autoContinueGraceMs?: number;
  compactionSettleTimeoutMs?: number;
}

function extractFirstString(
  record: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    if (
      Array.isArray(val) &&
      val.length > 0 &&
      val.every((item) => typeof item === 'string')
    ) {
      const joined = val.join(' ').trim();
      if (joined.length > 0) return joined;
    }
  }
  return undefined;
}

const READ_ONLY_TOOL_KINDS = new Set(['read', 'search', 'think', 'fetch']);
const WRITE_TOOL_KINDS = new Set(['edit', 'delete', 'move']);
const SHELL_TOOL_KINDS = new Set(['execute']);

const READ_ONLY_HARNESS_TOOL_NAMES = new Set([
  'list_bots',
  'workspace_browse',
  'list_services',
  'read_text_file',
  'list_projects',
  'list_code_sessions',
  'read_code_session',
  'list_children',
  'read_child_session',
  'get_bot',
  'list_conversations',
  'get_messages',
  'search_workspace',
  'list_routines',
  'get_service_logs',
  'list_plugins_and_mcp',
  'list_providers',
  'get_workspace_settings',
]);

const READ_ONLY_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'read_text_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'list_files',
  'ls',
  'glob',
  'grep',
  'grep_search',
  'find_by_name',
  'search_files',
  ...READ_ONLY_HARNESS_TOOL_NAMES,
  ...Array.from(READ_ONLY_HARNESS_TOOL_NAMES, (name) => `singularity-harness__${name}`),
]);

const MUTATION_KEYWORDS_RE =
  /\b(write|edit|delete|remove|patch|create|modify|move|rename|exec|execute|shell|bash|command|terminal|run)\b/i;

const MCP_TITLE_PREFIX_RE = /^mcp\s+tool\s+([^\s(]+)/i;

function extractMcpToolInfo(toolCall?: AcpRequestPermissionParams['toolCall']): {
  isMcp: boolean;
  serverName?: string;
  toolName?: string;
  argsRecord?: Record<string, unknown>;
} {
  const rawInput = toolCall?.rawInput;
  const inputRecord =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : undefined;

  const serverName = inputRecord
    ? extractFirstString(inputRecord, [
        'serverName',
        'server_name',
        'ServerName',
        'mcpServer',
        'server',
      ])
    : undefined;

  const rawToolName = inputRecord
    ? extractFirstString(inputRecord, ['toolName', 'tool_name', 'ToolName', 'tool', 'name'])
    : undefined;

  const titleMatch =
    typeof toolCall?.title === 'string' ? toolCall.title.trim().match(MCP_TITLE_PREFIX_RE) : null;
  const titleToolName = titleMatch?.[1]?.trim() || undefined;

  const rawArgs = inputRecord?.Arguments ?? inputRecord?.arguments;
  const argsRecord =
    rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : undefined;

  const toolName = rawToolName ?? titleToolName;
  const lowerTool = toolName?.toLowerCase() ?? '';
  const isMcp = Boolean(
    serverName ||
      titleToolName ||
      lowerTool.startsWith('mcp__') ||
      lowerTool.startsWith('singularity-harness__') ||
      (inputRecord && typeof inputRecord.ToolName === 'string' && inputRecord.ToolName.trim().length > 0),
  );

  return { isMcp, serverName, toolName, argsRecord };
}

function isReadOnlyHarnessToolName(rawName: string): boolean {
  const normalized = rawName.trim().toLowerCase();
  if (!normalized) return false;
  if (READ_ONLY_HARNESS_TOOL_NAMES.has(normalized)) return true;
  for (const suffix of READ_ONLY_HARNESS_TOOL_NAMES) {
    if (
      normalized.endsWith(`__${suffix}`) ||
      normalized.endsWith(`.${suffix}`) ||
      normalized.endsWith(`/${suffix}`)
    ) {
      return true;
    }
  }
  return false;
}

export function isReadOnlyToolCall(toolCall?: AcpRequestPermissionParams['toolCall']): boolean {
  const kind = toolCall?.kind?.trim().toLowerCase();
  const mcpInfo = extractMcpToolInfo(toolCall);

  if (mcpInfo.isMcp) {
    const candidateName = mcpInfo.toolName ?? '';
    if (isReadOnlyHarnessToolName(candidateName)) {
      return true;
    }
    if (kind && READ_ONLY_TOOL_KINDS.has(kind)) {
      return true;
    }
    return false;
  }

  if (kind && READ_ONLY_TOOL_KINDS.has(kind)) {
    return true;
  }
  if (kind && (WRITE_TOOL_KINDS.has(kind) || SHELL_TOOL_KINDS.has(kind))) {
    return false;
  }

  const rawInput = toolCall?.rawInput;
  const inputRecord =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : undefined;
  const rawName = (
    (inputRecord
      ? extractFirstString(inputRecord, ['toolName', 'tool_name', 'ToolName', 'name'])
      : undefined) ??
    toolCall?.title ??
    ''
  )
    .trim()
    .toLowerCase();

  if (!rawName) return false;
  if (READ_ONLY_TOOL_NAMES.has(rawName)) return true;
  if (isReadOnlyHarnessToolName(rawName)) return true;

  if (
    !MUTATION_KEYWORDS_RE.test(rawName) &&
    /^(read|view|list|search|find|glob|grep|inspect)\b/i.test(rawName)
  ) {
    return true;
  }

  return false;
}

export function normalizePermissionPayload(params: {
  category: ApprovalCategory;
  toolCall?: AcpRequestPermissionParams['toolCall'];
  cwd: string;
  isolationPolicy?: IsolationPolicy;
}): Record<string, unknown> {
  const { category, toolCall, cwd, isolationPolicy } = params;
  const readOnly = category !== 'shell' && category !== 'file_write' && isReadOnlyToolCall(toolCall);
  const rawInput = toolCall?.rawInput;
  const inputRecord =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : undefined;
  const mcpInfo = extractMcpToolInfo(toolCall);
  const pathLookupRecord = mcpInfo.argsRecord ?? inputRecord;

  const command =
    (inputRecord
      ? extractFirstString(inputRecord, [
          'command',
          'cmd',
          'commandLine',
          'CommandLine',
          'script',
        ])
      : undefined) ??
    (category === 'shell' && typeof rawInput === 'string' && rawInput.trim().length > 0
      ? rawInput.trim()
      : undefined);

  const pathFieldKeys = [
    'path',
    'filePath',
    'file_path',
    'targetPath',
    'target_path',
    'TargetFile',
    'AbsolutePath',
    'filename',
    'file',
    'uri',
    'directory',
    'dir',
    'DirectoryPath',
    'SearchPath',
  ];
  const rawPath =
    (pathLookupRecord ? extractFirstString(pathLookupRecord, pathFieldKeys) : undefined) ??
    (inputRecord && pathLookupRecord !== inputRecord
      ? extractFirstString(inputRecord, pathFieldKeys)
      : undefined) ??
    toolCall?.locations?.find(
      (loc) => typeof loc?.path === 'string' && loc.path.trim().length > 0,
    )?.path.trim();

  const candidatePaths: string[] = [];
  const pushPath = (p: unknown) => {
    if (typeof p === 'string' && p.trim().length > 0) {
      const trimmed = p.trim();
      if (!candidatePaths.includes(trimmed)) {
        candidatePaths.push(trimmed);
      }
    }
  };
  if (rawPath) pushPath(rawPath);
  for (const rec of [pathLookupRecord, inputRecord]) {
    if (!rec) continue;
    for (const key of ['files', 'paths']) {
      const arr = rec[key];
      if (Array.isArray(arr)) {
        for (const item of arr) {
          pushPath(item);
        }
      }
    }
  }
  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      pushPath(loc?.path);
    }
  }

  let normalizedPath = rawPath;
  let outsideWorkspace: boolean | undefined;

  if (readOnly) {
    if (candidatePaths.length > 0) {
      if (isolationPolicy) {
        const checks = candidatePaths.map((p) =>
          checkPathAccess(p, 'read', isolationPolicy, cwd),
        );
        normalizedPath = checks[0]?.resolvedPath ?? rawPath;
        outsideWorkspace = checks.some((c) => !c.allowed);
      } else {
        outsideWorkspace = true;
      }
    } else if (toolCall?.kind?.trim().toLowerCase() === 'fetch') {
      // External network fetches are not local workspace reads; keep outsideWorkspace undefined so policy can decide
      outsideWorkspace = undefined;
    } else {
      // Pathless read-only inspection (e.g., list_bots, list_services, think, cwd search)
      outsideWorkspace = false;
    }
  } else if (candidatePaths.length > 0) {
    if (isolationPolicy) {
      const checks = candidatePaths.map((p) =>
        checkPathAccess(p, 'write', isolationPolicy, cwd),
      );
      normalizedPath = checks[0]?.resolvedPath ?? rawPath;
      outsideWorkspace = checks.some((c) => !c.allowed);
    } else if (category === 'file_write') {
      outsideWorkspace = true;
    }
  } else if (category === 'file_write') {
    outsideWorkspace = true;
  }

  const toolName =
    (mcpInfo.serverName && mcpInfo.toolName && !mcpInfo.toolName.includes('__')
      ? `${mcpInfo.serverName}__${mcpInfo.toolName}`
      : mcpInfo.toolName) ??
    (inputRecord
      ? extractFirstString(inputRecord, ['toolName', 'tool_name', 'ToolName', 'name'])
      : undefined) ??
    (category === 'mcp_tool' &&
    typeof toolCall?.title === 'string' &&
    toolCall.title.trim().length > 0
      ? toolCall.title.trim()
      : undefined);

  const isHarnessMcp = Boolean(
    mcpInfo.serverName?.toLowerCase() === 'singularity-harness' ||
      toolName?.toLowerCase().startsWith('singularity-harness__') ||
      toolName?.toLowerCase().startsWith('mcp__singularity-harness__'),
  );

  return {
    ...(command !== undefined ? { command } : {}),
    ...(normalizedPath !== undefined ? { path: normalizedPath } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(isHarnessMcp ? { isHarnessMcp: true } : {}),
    ...(readOnly ? { readOnly: true } : {}),
    ...(outsideWorkspace !== undefined ? { outsideWorkspace } : {}),
    ...(toolCall?.toolCallId ? { toolCallId: toolCall.toolCallId } : {}),
    ...(toolCall?.kind ? { kind: toolCall.kind } : {}),
    ...(rawInput !== undefined ? { rawInput } : {}),
    ...(toolCall?.locations ? { locations: toolCall.locations } : {}),
  };
}

/**
 * Isolated Bots may only touch the filesystem through ACP `fs/*` or harness
 * `read_text_file` / `write_text_file`, both of which run `checkPathAccess`.
 * Native Read/Write that resolved outside the IsolationPolicy is hard-denied
 * here so AutonomyPolicy (including `full_auto`) cannot approve an escape.
 */
export function shouldHardDenyIsolatedFilesystemAccess(
  payload: Record<string, unknown>,
  category: ApprovalCategory,
): boolean {
  if (category === 'shell') return false;
  if (payload.outsideWorkspace !== true) return false;
  return category === 'file_write' || payload.readOnly === true;
}

export function inferApprovalCategory(
  kind?: string,
  title?: string,
  toolCall?: AcpRequestPermissionParams['toolCall'],
): ApprovalCategory {
  const effectiveToolCall = toolCall ?? { toolCallId: '', kind, title };
  if (extractMcpToolInfo(effectiveToolCall).isMcp) {
    return 'mcp_tool';
  }

  const normKind = kind?.trim().toLowerCase() ?? '';
  if (SHELL_TOOL_KINDS.has(normKind)) {
    return 'shell';
  }
  if (WRITE_TOOL_KINDS.has(normKind)) {
    return 'file_write';
  }
  if (READ_ONLY_TOOL_KINDS.has(normKind)) {
    return 'mcp_tool';
  }

  if (isReadOnlyToolCall(effectiveToolCall)) {
    return 'mcp_tool';
  }

  const normalized = `${kind ?? ''} ${title ?? ''}`.toLowerCase();
  if (
    normalized.includes('exec') ||
    normalized.includes('shell') ||
    normalized.includes('bash') ||
    normalized.includes('command') ||
    normalized.includes('terminal')
  ) {
    return 'shell';
  }
  if (
    normalized.includes('write') ||
    normalized.includes('edit') ||
    normalized.includes('file') ||
    normalized.includes('patch') ||
    normalized.includes('delete')
  ) {
    return 'file_write';
  }
  return 'mcp_tool';
}

function selectPermissionOption(
  options: AcpPermissionOption[],
  decision: ApprovalDecision,
): AcpRequestPermissionResult {
  if (decision === 'deny') {
    const rejectOpt =
      options.find((o) => o.kind === 'reject_once') ??
      options.find((o) => o.kind === 'reject_always') ??
      options.find((o) => o.kind.startsWith('reject'));
    if (rejectOpt) {
      return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }

  if (decision === 'approve_always') {
    const allowAlways =
      options.find((o) => o.kind === 'allow_always') ??
      options.find((o) => o.kind === 'allow_once') ??
      options.find((o) => o.kind.startsWith('allow'));
    if (allowAlways) {
      return { outcome: { outcome: 'selected', optionId: allowAlways.optionId } };
    }
  }

  const allowOnce =
    options.find((o) => o.kind === 'allow_once') ??
    options.find((o) => o.kind === 'allow_always') ??
    options.find((o) => o.kind.startsWith('allow'));

  if (allowOnce) {
    return { outcome: { outcome: 'selected', optionId: allowOnce.optionId } };
  }

  return { outcome: { outcome: 'cancelled' } };
}

function extractTextFromUpdate(update: Record<string, unknown>): string {
  const content = update.content;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const text = (content as Record<string, unknown>).text;
    if (typeof text === 'string') return text;
  }
  if (typeof update.text === 'string') return update.text;
  if (typeof update.delta === 'string') return update.delta;
  return '';
}

function mapToolStatus(
  raw: unknown,
): 'completed' | 'failed' | 'denied' | undefined {
  if (raw === 'completed' || raw === 'succeeded' || raw === 'done') {
    return 'completed';
  }
  if (raw === 'failed' || raw === 'error') {
    return 'failed';
  }
  if (raw === 'denied' || raw === 'cancelled' || raw === 'rejected') {
    return 'denied';
  }
  return undefined;
}

export class AcpSessionRuntime {
  public readonly acpSessionId: string;
  public readonly capabilities: DriverCapabilities;
  public readonly stderrLog: string[];
  public modelCatalog?: ProviderModelCatalog;
  public activeModel: string | null = null;
  public activeReasoningLevel: string | null = null;
  public readonly optionWarnings: string[];
  public modeCatalog?: AcpSessionModeCatalog;
  public activeModeId: string | null = null;
  public lastContextUsage: ContextUsage | null = null;
  private lastTurnUsage: TurnUsage | null = null;

  private readonly transport: JsonRpcStdioTransport;
  private readonly child: ChildProcess;
  private readonly cwd: string;
  private readonly isolationPolicy?: IsolationPolicy;
  private readonly fallbackSystemPrompt?: string;
  private readonly onPermissionRequest?: PermissionRequestHandler;
  private readonly cleanup?: () => void;
  private readonly listeners = new Set<(event: AcpTurnEvent) => void>();
  private readonly toolStartTimes = new Map<string, number>();
  private readonly suppressedChecklistToolCallIds = new Set<string>();
  private lastEmittedChecklistSteps: ChecklistItem[] | null = null;
  private readonly suppressedCompactionToolCallIds = new Set<string>();
  private readonly autoContinueGraceMs: number;
  private readonly compactionSettleTimeoutMs: number;

  private activeTurnId: string | null = null;
  private closed = false;
  private cleanedUp = false;
  private cancelledTurnId: string | null = null;
  private hasSentFirstPrompt = false;
  private compactionPhase: CompactionSignal['phase'] | null = null;
  private compactionSummary: string | undefined;
  private compactionError: string | undefined;
  private sawCompactionThisTurn = false;
  private sawWorkAfterCompaction = false;
  private autoContinueCompleted = false;
  private lastTurnActivityAt = 0;

  constructor(options: AcpSessionRuntimeOptions) {
    this.acpSessionId = options.acpSessionId;
    this.capabilities = options.capabilities;
    this.modelCatalog = options.modelCatalog;
    this.activeModel =
      options.activeModel ?? options.modelCatalog?.currentModelId ?? null;
    this.activeReasoningLevel =
      options.activeReasoningLevel ?? options.modelCatalog?.currentReasoningLevel ?? null;
    this.optionWarnings = options.optionWarnings ? [...options.optionWarnings] : [];
    this.modeCatalog = options.modeCatalog;
    this.activeModeId = options.activeModeId ?? options.modeCatalog?.currentModeId ?? null;
    this.transport = options.transport;
    this.child = options.child;
    this.cwd = options.cwd;
    this.stderrLog = options.stderrLog;
    this.isolationPolicy = options.isolationPolicy;
    this.fallbackSystemPrompt = options.fallbackSystemPrompt;
    this.onPermissionRequest = options.onPermissionRequest;
    this.cleanup = options.cleanup;
    this.autoContinueGraceMs = options.autoContinueGraceMs ?? 1_200;
    this.compactionSettleTimeoutMs = options.compactionSettleTimeoutMs ?? 180_000;

    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }

    this.transport.onNotification((method, params) => {
      this.handleNotification(method, params);
    });

    this.transport.onRequest(async (method, params) => {
      return this.handleIncomingRequest(method, params);
    });

    this.child.once('close', (code, signal) => {
      if (!this.closed) {
        const reason = this.formatExitDiagnostic(code, signal);
        this.transport.close(reason);
      }
      this.runCleanupOnce();
    });
  }

  public isAlive(): boolean {
    return (
      !this.closed &&
      !this.transport.isClosed &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    );
  }

  public onEvent(listener: (event: AcpTurnEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public async prompt(content: string | PromptContentBlock[], turnId?: string): Promise<void> {
    if (this.closed || !this.isAlive()) {
      throw new Error('ACP session is closed');
    }
    if (this.activeTurnId) {
      throw new Error(`ACP session already has an active turn (${this.activeTurnId})`);
    }

    const id = turnId ?? crypto.randomUUID();
    this.activeTurnId = id;
    this.cancelledTurnId = null;
    this.lastTurnUsage = null;
    this.resetCompactionState();
    this.emit({ type: 'turn.started', turnId: id, acpSessionId: this.acpSessionId });

    const incoming = normalizePromptContent(content);
    const text = promptContentToText(incoming);
    const promptBlocks = incoming.map((block) => ({ ...block }));
    if (!this.hasSentFirstPrompt && this.fallbackSystemPrompt) {
      const systemPrefix = `<system_context>\n${this.fallbackSystemPrompt}\n</system_context>\n\n`;
      const firstText = promptBlocks.find((block) => block.type === 'text');
      if (firstText && firstText.type === 'text') {
        firstText.text = `${systemPrefix}${firstText.text}`;
      } else {
        promptBlocks.unshift({ type: 'text', text: systemPrefix.trimEnd() });
      }
    }
    this.hasSentFirstPrompt = true;

    try {
      let result = await this.transport.request<AcpPromptResult>('session/prompt', {
        sessionId: this.acpSessionId,
        prompt: promptBlocks,
      });
      this.lastTurnUsage = parseTurnUsage(result);
      result = await this.continueAfterCompactionIfNeeded(id, text, result);
      this.lastTurnUsage = parseTurnUsage(result) ?? this.lastTurnUsage;

      const stopReason = result?.stopReason;
      const usage = this.lastTurnUsage ?? undefined;
      if (stopReason === 'cancelled' || this.cancelledTurnId === id) {
        this.emit({ type: 'turn.interrupted', turnId: id, reason: 'cancelled' });
      } else {
        this.emit({
          type: 'turn.completed',
          turnId: id,
          stopReason,
          ...(usage ? { usage } : {}),
        });
      }
    } catch (err) {
      if (this.cancelledTurnId === id || this.closed) {
        this.emit({
          type: 'turn.interrupted',
          turnId: id,
          reason: this.closed ? 'session_closed' : 'cancelled',
        });
      } else {
        const message = err instanceof Error ? err.message : String(err);
        this.emit({ type: 'turn.failed', turnId: id, error: message });
        throw err;
      }
    } finally {
      if (this.activeTurnId === id) {
        this.activeTurnId = null;
      }
      this.toolStartTimes.clear();
      this.suppressedChecklistToolCallIds.clear();
      this.suppressedCompactionToolCallIds.clear();
      this.lastEmittedChecklistSteps = null;
      this.resetCompactionState();
    }
  }

  public async cancel(): Promise<void> {
    if (this.closed) return;
    if (this.activeTurnId) {
      this.cancelledTurnId = this.activeTurnId;
    }
    this.transport.notify('session/cancel', {
      sessionId: this.acpSessionId,
    });
  }

  public async setConfigOption(configId: string, value: string): Promise<boolean> {
    if (this.closed || !this.isAlive()) return false;
    try {
      const result = await this.transport.request<AcpSetConfigOptionResult>(
        'session/set_config_option',
        {
          sessionId: this.acpSessionId,
          configId,
          value,
        },
        { timeoutMs: 10_000 },
      );
      if (Array.isArray(result?.configOptions)) {
        this.applyUpdatedConfigOptions(result.configOptions);
      }
      return true;
    } catch (err) {
      if (
        err instanceof JsonRpcRemoteError &&
        (err.code === JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND ||
          err.code === JSON_RPC_ERROR_CODES.INVALID_PARAMS)
      ) {
        return false;
      }
      return false;
    }
  }

  public async setModel(modelId: string): Promise<boolean> {
    if (this.closed || !this.isAlive()) return false;
    const configId = this.modelCatalog?.modelConfigId;
    if (configId) {
      const ok = await this.setConfigOption(configId, modelId);
      if (ok) {
        this.activeModel = this.modelCatalog?.currentModelId ?? modelId;
        return true;
      }
    }
    // Fallback for ACP drivers implementing legacy session/set_model
    try {
      await this.transport.request(
        'session/set_model',
        {
          sessionId: this.acpSessionId,
          modelId,
        },
        { timeoutMs: 10_000 },
      );
      this.activeModel = modelId;
      if (this.modelCatalog) {
        this.modelCatalog = {
          ...this.modelCatalog,
          currentModelId: modelId,
        };
      }
      return true;
    } catch {
      return false;
    }
  }

  public async setReasoningLevel(level: string): Promise<boolean> {
    if (this.closed || !this.isAlive()) return false;
    const configId = this.modelCatalog?.reasoningConfigId;
    if (!configId) return false;
    const ok = await this.setConfigOption(configId, level);
    if (ok) {
      this.activeReasoningLevel = this.modelCatalog?.currentReasoningLevel ?? level;
      return true;
    }
    return false;
  }

  public async setPermissionMode(mode: AcpPermissionMode): Promise<boolean> {
    if (this.closed || !this.isAlive()) return false;
    const targetModeId = resolveAcpModeForPermissionMode(this.modeCatalog, mode);
    if (!targetModeId) return false;
    if (targetModeId === this.activeModeId) return true;

    const configId = this.modeCatalog?.modeConfigId;
    if (configId) {
      const ok = await this.setConfigOption(configId, targetModeId);
      if (ok) {
        this.activeModeId = this.modeCatalog?.currentModeId ?? targetModeId;
        return true;
      }
    }

    try {
      await this.transport.request(
        'session/set_mode',
        {
          sessionId: this.acpSessionId,
          modeId: targetModeId,
        },
        { timeoutMs: 10_000 },
      );
      this.activeModeId = targetModeId;
      if (this.modeCatalog) {
        this.modeCatalog = {
          ...this.modeCatalog,
          currentModeId: targetModeId,
        };
      }
      return true;
    } catch {
      return false;
    }
  }

  private applyUpdatedConfigOptions(configOptions: AcpSessionConfigOption[]): void {
    const nextCatalog = extractModelCatalog({
      configOptions,
      previous: this.modelCatalog,
    });
    this.modelCatalog = nextCatalog;
    if (nextCatalog.currentModelId) {
      this.activeModel = nextCatalog.currentModelId;
    }
    if (nextCatalog.currentReasoningLevel) {
      this.activeReasoningLevel = nextCatalog.currentReasoningLevel;
    }
    const nextModeCatalog = extractSessionModeCatalog({
      configOptions,
      previous: this.modeCatalog,
    });
    if (nextModeCatalog.modes.length > 0 || nextModeCatalog.currentModeId) {
      this.modeCatalog = nextModeCatalog;
      if (nextModeCatalog.currentModeId) {
        this.activeModeId = nextModeCatalog.currentModeId;
      }
    }
    if (nextCatalog.models.length > 0) {
      this.capabilities.supportsModelSelection = true;
    }
    if (nextCatalog.reasoningLevels.length > 0) {
      this.capabilities.supportsReasoningSelection = true;
    }
    this.emit({ type: 'config.updated', modelCatalog: nextCatalog });
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.transport.close('session closed');

    try {
      if (
        this.child.exitCode === null &&
        this.child.signalCode === null &&
        !this.child.killed
      ) {
        this.child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (this.child.exitCode === null && this.child.signalCode === null) {
              this.child.kill('SIGKILL');
            }
            resolve();
          }, 1500);
          timer.unref?.();
          this.child.once('close', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    } finally {
      this.runCleanupOnce();
    }
  }

  private runCleanupOnce(): void {
    if (this.cleanedUp) return;
    this.cleanedUp = true;
    try {
      this.cleanup?.();
    } catch {
      // Ignore cleanup errors
    }
  }

  private formatExitDiagnostic(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): string {
    const seatbeltHint = detectSeatbeltDenial(this.stderrLog);
    const tail = this.stderrLog.slice(-5).join(' | ');
    const base = `ACP process exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
    if (seatbeltHint) {
      return `${base}: ${seatbeltHint}`;
    }
    return tail ? `${base}: ${tail}` : base;
  }

  private emit(event: AcpTurnEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener errors
      }
    }
  }

  private emitNormalizedPlanIfChanged(
    turnId: string,
    steps: ChecklistItem[] | null,
  ): void {
    if (steps === null) return;
    if (
      this.lastEmittedChecklistSteps !== null &&
      areChecklistItemsEqual(this.lastEmittedChecklistSteps, steps)
    ) {
      return;
    }
    this.lastEmittedChecklistSteps = steps.map((s) => ({ ...s }));
    this.emit({ type: 'plan.updated', turnId, steps });
  }

  private emitToolUpdateContent(
    turnId: string,
    callId: string,
    update: Record<string, unknown>,
  ): void {
    const contentItems = Array.isArray(update.content) ? update.content : [];
    let outputText = '';

    for (const item of contentItems) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      if (record.type === 'diff') {
        const diffPath = typeof record.path === 'string' ? record.path : '';
        const unifiedDiff =
          typeof record.unifiedDiff === 'string'
            ? record.unifiedDiff
            : formatSimpleDiff(record.oldText, record.newText);
        if (diffPath && unifiedDiff) {
          this.emit({
            type: 'diff.proposed',
            turnId,
            path: diffPath,
            unifiedDiff,
          });
        }
      } else if (
        record.type === 'content' &&
        record.content &&
        typeof record.content === 'object'
      ) {
        const inner = record.content as Record<string, unknown>;
        if (typeof inner.text === 'string') {
          outputText += inner.text;
        }
      } else if (typeof record.text === 'string') {
        outputText += record.text;
      }
    }

    if (!outputText && update.rawOutput !== undefined) {
      outputText =
        typeof update.rawOutput === 'string'
          ? update.rawOutput
          : JSON.stringify(update.rawOutput);
    }

    if (outputText) {
      this.emit({ type: 'tool.output', turnId, callId, output: outputText });
    }

    const completedStatus = mapToolStatus(update.status);
    if (completedStatus) {
      const startedAt = this.toolStartTimes.get(callId);
      this.toolStartTimes.delete(callId);
      this.emit({
        type: 'tool.completed',
        turnId,
        callId,
        status: completedStatus,
        output: outputText || undefined,
        durationMs: startedAt ? Date.now() - startedAt : undefined,
      });
    }
  }

  private resetCompactionState(): void {
    this.compactionPhase = null;
    this.compactionSummary = undefined;
    this.compactionError = undefined;
    this.sawCompactionThisTurn = false;
    this.sawWorkAfterCompaction = false;
    this.autoContinueCompleted = false;
    this.lastTurnActivityAt = Date.now();
  }

  private markTurnActivity(): void {
    this.lastTurnActivityAt = Date.now();
    if (this.compactionPhase === 'completed') {
      this.sawWorkAfterCompaction = true;
    }
  }

  private applyCompactionSignal(turnId: string, signal: CompactionSignal): void {
    this.sawCompactionThisTurn = true;
    this.lastTurnActivityAt = Date.now();
    if (signal.summary) this.compactionSummary = signal.summary;
    if (signal.error) this.compactionError = signal.error;

    if (signal.phase === 'started') {
      if (this.compactionPhase === 'started') return;
      this.compactionPhase = 'started';
      this.sawWorkAfterCompaction = false;
      this.emit({ type: 'compaction.started', turnId });
      return;
    }

    if (signal.phase === 'completed') {
      if (this.compactionPhase !== 'started') {
        this.emit({ type: 'compaction.started', turnId });
      }
      this.compactionPhase = 'completed';
      this.sawWorkAfterCompaction = false;
      this.emit({
        type: 'compaction.completed',
        turnId,
        ...(this.compactionSummary ? { summary: this.compactionSummary } : {}),
      });
      return;
    }

    if (signal.phase === 'failed') {
      this.compactionPhase = 'failed';
      this.emit({
        type: 'compaction.failed',
        turnId,
        ...(this.compactionError ? { error: this.compactionError } : {}),
      });
      return;
    }

    this.compactionPhase = 'cancelled';
    this.emit({ type: 'compaction.cancelled', turnId });
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
  }

  private async waitUntil(
    predicate: () => boolean,
    timeoutMs: number,
  ): Promise<boolean> {
    if (predicate()) return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.closed || (this.activeTurnId && this.cancelledTurnId === this.activeTurnId)) {
        return predicate();
      }
      await this.sleep(25);
      if (predicate()) return true;
    }
    return predicate();
  }

  private compactionSettled(): boolean {
    return (
      this.compactionPhase === 'completed' ||
      this.compactionPhase === 'failed' ||
      this.compactionPhase === 'cancelled'
    );
  }

  private providerAlreadyContinued(): boolean {
    return this.autoContinueCompleted || this.sawWorkAfterCompaction;
  }

  private async continueAfterCompactionIfNeeded(
    turnId: string,
    originalPrompt: string,
    result: AcpPromptResult,
  ): Promise<AcpPromptResult> {
    if (this.cancelledTurnId === turnId || this.closed) return result;
    if (!this.sawCompactionThisTurn) return result;
    if (isManualCompactPrompt(originalPrompt)) return result;
    if (result?.stopReason === 'cancelled') return result;

    if (this.compactionPhase === 'started') {
      await this.waitUntil(() => this.compactionSettled(), this.compactionSettleTimeoutMs);
    }
    if (this.cancelledTurnId === turnId || this.closed) return result;
    if (this.compactionPhase === 'failed' || this.compactionPhase === 'cancelled') {
      return result;
    }
    if (this.providerAlreadyContinued()) {
      return result;
    }

    const continued = await this.waitUntil(
      () => this.providerAlreadyContinued(),
      this.autoContinueGraceMs,
    );
    if (this.cancelledTurnId === turnId || this.closed) return result;
    if (continued) {
      await this.waitUntil(
        () =>
          this.autoContinueCompleted ||
          Date.now() - this.lastTurnActivityAt >= this.autoContinueGraceMs,
        this.compactionSettleTimeoutMs,
      );
      return result;
    }

    let next = result;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.cancelledTurnId === turnId || this.closed) return next;
      this.sawWorkAfterCompaction = false;
      this.autoContinueCompleted = false;
      next = await this.transport.request<AcpPromptResult>('session/prompt', {
        sessionId: this.acpSessionId,
        prompt: [{ type: 'text', text: COMPACTION_CONTINUE_PROMPT }],
      });
      this.lastTurnUsage = parseTurnUsage(next) ?? this.lastTurnUsage;
      if (next?.stopReason === 'cancelled' || this.cancelledTurnId === turnId) {
        return next;
      }
      if (this.compactionPhase === 'started') {
        await this.waitUntil(() => this.compactionSettled(), this.compactionSettleTimeoutMs);
      }
      if (this.providerAlreadyContinued() || this.compactionPhase !== 'completed') {
        return next;
      }
      if (!this.sawCompactionThisTurn) return next;
    }
    return next;
  }

  private handleNotification(method: string, params: unknown): void {
    if (isGrokSessionNotificationMethod(method)) {
      this.handleGrokSessionNotification(params);
      return;
    }
    if (method !== 'session/update' || !params || typeof params !== 'object') {
      return;
    }
    const payload = params as AcpSessionUpdateParams;
    if (payload.sessionId && payload.sessionId !== this.acpSessionId) {
      return;
    }
    const update = payload.update;
    if (!update || typeof update !== 'object') return;

    const turnId = this.activeTurnId ?? 'unknown';
    const compactionSignal = parseCompactionSignal({ update });
    if (compactionSignal) {
      this.applyCompactionSignal(turnId, compactionSignal);
      if (
        update.sessionUpdate === 'compaction_update' ||
        update.sessionUpdate === 'compaction_summary_chunk' ||
        update.type === 'compaction_update' ||
        update.type === 'compaction_summary_chunk'
      ) {
        return;
      }
    }
    if (parseAutoContinueCompleted({ update })) {
      this.autoContinueCompleted = true;
      this.lastTurnActivityAt = Date.now();
      return;
    }

    const updateKind =
      typeof update.sessionUpdate === 'string'
        ? update.sessionUpdate
        : typeof update.type === 'string'
          ? update.type
          : '';

    switch (updateKind) {
      case 'agent_message_chunk': {
        const delta = extractTextFromUpdate(update);
        if (!delta) break;
        const textSignal = parseCompactionSignalFromText(delta);
        if (textSignal) {
          this.applyCompactionSignal(turnId, textSignal);
          if (isCompactingStatusText(delta)) break;
        }
        this.markTurnActivity();
        this.emit({ type: 'message.delta', turnId, delta });
        break;
      }
      case 'agent_thought_chunk': {
        const delta = extractTextFromUpdate(update);
        if (delta) {
          this.markTurnActivity();
          this.emit({ type: 'thought.delta', turnId, delta });
        }
        break;
      }
      case 'plan': {
        this.emitNormalizedPlanIfChanged(
          turnId,
          normalizePlanEntries(update.entries),
        );
        break;
      }
      case 'tool_call': {
        const callId =
          typeof update.toolCallId === 'string'
            ? update.toolCallId
            : crypto.randomUUID();
        const name =
          typeof update.title === 'string'
            ? update.title
            : typeof update.name === 'string'
              ? update.name
              : 'tool';
        if (
          isChecklistToolName(name) ||
          (typeof update.name === 'string' && isChecklistToolName(update.name)) ||
          (typeof update.title === 'string' && isChecklistToolName(update.title))
        ) {
          this.suppressedChecklistToolCallIds.add(callId);
          this.emitNormalizedPlanIfChanged(
            turnId,
            extractChecklistStepsFromToolInput(update.rawInput),
          );
          break;
        }
        if (
          isCompactionToolName(name) ||
          (typeof update.name === 'string' && isCompactionToolName(update.name)) ||
          (typeof update.title === 'string' && isCompactionToolName(update.title))
        ) {
          this.suppressedCompactionToolCallIds.add(callId);
          this.applyCompactionSignal(turnId, { phase: 'started' });
          const completedStatus = mapToolStatus(update.status);
          if (completedStatus === 'completed') {
            this.applyCompactionSignal(turnId, { phase: 'completed' });
          } else if (completedStatus === 'failed') {
            this.applyCompactionSignal(turnId, { phase: 'failed' });
          } else if (completedStatus === 'denied') {
            this.applyCompactionSignal(turnId, { phase: 'cancelled' });
          }
          break;
        }
        this.markTurnActivity();
        this.toolStartTimes.set(callId, Date.now());
        this.emit({
          type: 'tool.started',
          turnId,
          callId,
          name,
          kind: typeof update.kind === 'string' ? update.kind : undefined,
          input: update.rawInput,
        });
        if (
          Array.isArray(update.content) ||
          update.rawOutput !== undefined ||
          mapToolStatus(update.status) !== undefined
        ) {
          this.emitToolUpdateContent(turnId, callId, update);
        }
        break;
      }
      case 'tool_call_update': {
        const callId =
          typeof update.toolCallId === 'string'
            ? update.toolCallId
            : crypto.randomUUID();
        if (this.suppressedChecklistToolCallIds.has(callId)) {
          if (update.rawInput !== undefined) {
            this.emitNormalizedPlanIfChanged(
              turnId,
              extractChecklistStepsFromToolInput(update.rawInput),
            );
          }
          break;
        }
        if (this.suppressedCompactionToolCallIds.has(callId)) {
          const completedStatus = mapToolStatus(update.status);
          if (completedStatus === 'completed') {
            this.applyCompactionSignal(turnId, { phase: 'completed' });
          } else if (completedStatus === 'failed') {
            this.applyCompactionSignal(turnId, { phase: 'failed' });
          } else if (completedStatus === 'denied') {
            this.applyCompactionSignal(turnId, { phase: 'cancelled' });
          }
          break;
        }
        this.markTurnActivity();
        this.emitToolUpdateContent(turnId, callId, update);
        break;
      }
      case 'config_option_update': {
        const options = Array.isArray(update.configOptions)
          ? (update.configOptions as AcpSessionConfigOption[])
          : null;
        if (options) {
          this.applyUpdatedConfigOptions(options);
        }
        break;
      }
      case 'usage_update': {
        const context = parseContextUsage(update);
        if (context) {
          this.lastContextUsage = context;
          this.emit({ type: 'context.updated', turnId, context });
        }
        break;
      }
      case 'current_mode_update': {
        const modeId =
          typeof update.currentModeId === 'string' && update.currentModeId.trim()
            ? update.currentModeId.trim()
            : typeof update.modeId === 'string' && update.modeId.trim()
              ? update.modeId.trim()
              : null;
        if (modeId) {
          this.activeModeId = modeId;
          if (this.modeCatalog) {
            this.modeCatalog = {
              ...this.modeCatalog,
              currentModeId: modeId,
            };
          }
        }
        break;
      }
      default:
        break;
    }
  }

  private async handleIncomingRequest(
    method: string,
    params: unknown,
  ): Promise<unknown> {
    if (method === 'session/request_permission') {
      return this.handlePermissionRequest(params as AcpRequestPermissionParams);
    }
    if (method === 'fs/read_text_file') {
      return this.handleFsRead(params as AcpFsReadTextFileParams);
    }
    if (method === 'fs/write_text_file') {
      return this.handleFsWrite(params as AcpFsWriteTextFileParams);
    }
    if (isGrokSessionNotificationMethod(method)) {
      this.handleGrokSessionNotification(params);
      return {};
    }
    throw new JsonRpcLocalError(
      JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
      `Unsupported client RPC method: ${method}`,
    );
  }

  private handleGrokSessionNotification(params: unknown): void {
    const sessionId = sessionIdFromNotification(params);
    if (sessionId && sessionId !== this.acpSessionId) {
      return;
    }
    const turnId = this.activeTurnId ?? 'unknown';
    if (parseAutoContinueCompleted(params)) {
      this.autoContinueCompleted = true;
      this.lastTurnActivityAt = Date.now();
      return;
    }
    const signal = parseCompactionSignal(params);
    if (signal) {
      this.applyCompactionSignal(turnId, signal);
    }
  }

  private async handlePermissionRequest(
    params: AcpRequestPermissionParams,
  ): Promise<AcpRequestPermissionResult> {
    const turnId = this.activeTurnId ?? 'unknown';
    const requestId = crypto.randomUUID();
    const options = Array.isArray(params?.options) ? params.options : [];
    const toolCall = params?.toolCall;
    const category = inferApprovalCategory(toolCall?.kind, toolCall?.title, toolCall);
    const title = toolCall?.title ?? 'Permission requested';
    const payload = normalizePermissionPayload({
      category,
      toolCall,
      cwd: this.cwd,
      isolationPolicy: this.isolationPolicy,
    });

    if (this.isolationPolicy && shouldHardDenyIsolatedFilesystemAccess(payload, category)) {
      return selectPermissionOption(options, 'deny');
    }

    this.emit({
      type: 'approval.requested',
      turnId,
      requestId,
      category,
      title,
      payload,
      options,
    });

    let resolution: PermissionResolution;
    let cancelled = false;
    if (this.onPermissionRequest) {
      try {
        resolution = await this.onPermissionRequest({
          requestId,
          turnId,
          acpSessionId: this.acpSessionId,
          category,
          title,
          payload,
          options,
        });
      } catch {
        cancelled = true;
        resolution = { decision: 'deny', note: 'Permission request cancelled' };
      }
    } else {
      resolution = { decision: 'deny', note: 'No permission handler configured' };
    }

    if (this.closed || this.cancelledTurnId === turnId) {
      cancelled = true;
    }

    this.emit({
      type: 'approval.resolved',
      turnId,
      requestId,
      decision: resolution.decision,
    });

    if (cancelled) {
      return { outcome: { outcome: 'cancelled' } };
    }

    return selectPermissionOption(options, resolution.decision);
  }

  private async handleFsRead(
    params: AcpFsReadTextFileParams,
  ): Promise<{ content: string }> {
    if (!params || typeof params.path !== 'string' || params.path.length === 0) {
      throw new JsonRpcLocalError(
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        'fs/read_text_file requires a non-empty string path',
      );
    }
    if (
      params.line !== undefined &&
      (typeof params.line !== 'number' || !Number.isInteger(params.line) || params.line < 1)
    ) {
      throw new JsonRpcLocalError(
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        'fs/read_text_file line must be a positive integer',
      );
    }
    if (
      params.limit !== undefined &&
      (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 0)
    ) {
      throw new JsonRpcLocalError(
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        'fs/read_text_file limit must be a non-negative integer',
      );
    }

    try {
      const { content } = await readGuardedTextFile({
        targetPath: params.path,
        baseDir: this.cwd,
        policy: this.isolationPolicy,
        line: params.line,
        limit: params.limit,
      });
      return { content };
    } catch (err) {
      if (err instanceof PathAccessDeniedError) {
        throw new JsonRpcLocalError(
          JSON_RPC_ERROR_CODES.SERVER_ERROR,
          err.message,
        );
      }
      throw err;
    }
  }

  private async handleFsWrite(
    params: AcpFsWriteTextFileParams,
  ): Promise<Record<string, never>> {
    if (
      !params ||
      typeof params.path !== 'string' ||
      params.path.length === 0 ||
      typeof params.content !== 'string'
    ) {
      throw new JsonRpcLocalError(
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        'fs/write_text_file requires non-empty string path and string content',
      );
    }

    try {
      await writeGuardedTextFile({
        targetPath: params.path,
        baseDir: this.cwd,
        content: params.content,
        policy: this.isolationPolicy,
      });
      return {};
    } catch (err) {
      if (err instanceof PathAccessDeniedError) {
        throw new JsonRpcLocalError(
          JSON_RPC_ERROR_CODES.SERVER_ERROR,
          err.message,
        );
      }
      throw err;
    }
  }
}

function formatSimpleDiff(oldText: unknown, newText: unknown): string {
  const oldStr = typeof oldText === 'string' ? oldText : '';
  const newStr = typeof newText === 'string' ? newText : '';
  if (!oldStr && !newStr) return '';
  const oldLines = oldStr.split('\n').map((l) => `- ${l}`);
  const newLines = newStr.split('\n').map((l) => `+ ${l}`);
  return [...oldLines, ...newLines].join('\n');
}
