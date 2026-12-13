import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ApprovalCategory,
  ApprovalDecision,
  DriverCapabilities,
} from '@singularity/contracts';
import type {
  AcpTurnEvent,
  PermissionRequestHandler,
  PermissionResolution,
} from './events.js';
import {
  checkPathAccess,
  detectSeatbeltDenial,
  type IsolationPolicy,
} from './isolator.js';
import { JsonRpcLocalError, type JsonRpcStdioTransport } from './jsonrpc.js';
import {
  JSON_RPC_ERROR_CODES,
  type AcpFsReadTextFileParams,
  type AcpFsWriteTextFileParams,
  type AcpPermissionOption,
  type AcpPromptResult,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionUpdateParams,
} from './protocol.js';

export interface AcpSessionRuntimeOptions {
  acpSessionId: string;
  capabilities: DriverCapabilities;
  transport: JsonRpcStdioTransport;
  child: ChildProcess;
  cwd: string;
  stderrLog: string[];
  isolationPolicy?: IsolationPolicy;
  fallbackSystemPrompt?: string;
  onPermissionRequest?: PermissionRequestHandler;
  onEvent?: (event: AcpTurnEvent) => void;
  cleanup?: () => void;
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

export function normalizePermissionPayload(params: {
  category: ApprovalCategory;
  toolCall?: AcpRequestPermissionParams['toolCall'];
  cwd: string;
  isolationPolicy?: IsolationPolicy;
}): Record<string, unknown> {
  const { category, toolCall, cwd, isolationPolicy } = params;
  const rawInput = toolCall?.rawInput;
  const inputRecord =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : undefined;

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

  const rawPath =
    (inputRecord
      ? extractFirstString(inputRecord, [
          'path',
          'filePath',
          'file_path',
          'targetPath',
          'target_path',
          'TargetFile',
          'filename',
          'file',
        ])
      : undefined) ??
    toolCall?.locations?.find(
      (loc) => typeof loc?.path === 'string' && loc.path.trim().length > 0,
    )?.path.trim();

  const candidatePaths: string[] = [];
  if (rawPath) candidatePaths.push(rawPath);
  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      if (typeof loc?.path === 'string' && loc.path.trim().length > 0) {
        const trimmed = loc.path.trim();
        if (!candidatePaths.includes(trimmed)) {
          candidatePaths.push(trimmed);
        }
      }
    }
  }

  let normalizedPath = rawPath;
  let outsideWorkspace: boolean | undefined;

  if (candidatePaths.length > 0) {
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
    (inputRecord
      ? extractFirstString(inputRecord, ['toolName', 'tool_name', 'name'])
      : undefined) ??
    (category === 'mcp_tool' &&
    typeof toolCall?.title === 'string' &&
    toolCall.title.trim().length > 0
      ? toolCall.title.trim()
      : undefined);

  return {
    ...(command !== undefined ? { command } : {}),
    ...(normalizedPath !== undefined ? { path: normalizedPath } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(outsideWorkspace !== undefined ? { outsideWorkspace } : {}),
    ...(toolCall?.toolCallId ? { toolCallId: toolCall.toolCallId } : {}),
    ...(toolCall?.kind ? { kind: toolCall.kind } : {}),
    ...(rawInput !== undefined ? { rawInput } : {}),
    ...(toolCall?.locations ? { locations: toolCall.locations } : {}),
  };
}

function inferApprovalCategory(
  kind?: string,
  title?: string,
): ApprovalCategory {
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

  private readonly transport: JsonRpcStdioTransport;
  private readonly child: ChildProcess;
  private readonly cwd: string;
  private readonly isolationPolicy?: IsolationPolicy;
  private readonly fallbackSystemPrompt?: string;
  private readonly onPermissionRequest?: PermissionRequestHandler;
  private readonly cleanup?: () => void;
  private readonly listeners = new Set<(event: AcpTurnEvent) => void>();
  private readonly toolStartTimes = new Map<string, number>();

  private activeTurnId: string | null = null;
  private closed = false;
  private cleanedUp = false;
  private cancelledTurnId: string | null = null;
  private hasSentFirstPrompt = false;

  constructor(options: AcpSessionRuntimeOptions) {
    this.acpSessionId = options.acpSessionId;
    this.capabilities = options.capabilities;
    this.transport = options.transport;
    this.child = options.child;
    this.cwd = options.cwd;
    this.stderrLog = options.stderrLog;
    this.isolationPolicy = options.isolationPolicy;
    this.fallbackSystemPrompt = options.fallbackSystemPrompt;
    this.onPermissionRequest = options.onPermissionRequest;
    this.cleanup = options.cleanup;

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

  public async prompt(text: string, turnId?: string): Promise<void> {
    if (this.closed || !this.isAlive()) {
      throw new Error('ACP session is closed');
    }
    if (this.activeTurnId) {
      throw new Error(`ACP session already has an active turn (${this.activeTurnId})`);
    }

    const id = turnId ?? crypto.randomUUID();
    this.activeTurnId = id;
    this.cancelledTurnId = null;
    this.emit({ type: 'turn.started', turnId: id, acpSessionId: this.acpSessionId });

    const promptText =
      !this.hasSentFirstPrompt && this.fallbackSystemPrompt
        ? `<system_context>\n${this.fallbackSystemPrompt}\n</system_context>\n\n${text}`
        : text;
    this.hasSentFirstPrompt = true;

    try {
      const result = await this.transport.request<AcpPromptResult>('session/prompt', {
        sessionId: this.acpSessionId,
        prompt: [{ type: 'text', text: promptText }],
      });

      const stopReason = result?.stopReason;
      if (stopReason === 'cancelled' || this.cancelledTurnId === id) {
        this.emit({ type: 'turn.interrupted', turnId: id, reason: 'cancelled' });
      } else {
        this.emit({ type: 'turn.completed', turnId: id, stopReason });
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

  private handleNotification(method: string, params: unknown): void {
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
    const updateKind =
      typeof update.sessionUpdate === 'string'
        ? update.sessionUpdate
        : typeof update.type === 'string'
          ? update.type
          : '';

    switch (updateKind) {
      case 'agent_message_chunk': {
        const delta = extractTextFromUpdate(update);
        if (delta) {
          this.emit({ type: 'message.delta', turnId, delta });
        }
        break;
      }
      case 'agent_thought_chunk': {
        const delta = extractTextFromUpdate(update);
        if (delta) {
          this.emit({ type: 'thought.delta', turnId, delta });
        }
        break;
      }
      case 'plan': {
        const entries = Array.isArray(update.entries) ? update.entries : [];
        const steps = entries
          .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
          .map((e) => {
            const statusRaw = e.status;
            const status: 'pending' | 'in_progress' | 'completed' | 'failed' =
              statusRaw === 'in_progress' ||
              statusRaw === 'completed' ||
              statusRaw === 'failed'
                ? statusRaw
                : 'pending';
            return {
              title: typeof e.content === 'string' ? e.content : String(e.title ?? ''),
              status,
            };
          });
        this.emit({ type: 'plan.updated', turnId, steps });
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
        this.emitToolUpdateContent(turnId, callId, update);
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
    throw new JsonRpcLocalError(
      JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
      `Unsupported client RPC method: ${method}`,
    );
  }

  private async handlePermissionRequest(
    params: AcpRequestPermissionParams,
  ): Promise<AcpRequestPermissionResult> {
    const turnId = this.activeTurnId ?? 'unknown';
    const requestId = crypto.randomUUID();
    const options = Array.isArray(params?.options) ? params.options : [];
    const toolCall = params?.toolCall;
    const category = inferApprovalCategory(toolCall?.kind, toolCall?.title);
    const title = toolCall?.title ?? 'Permission requested';
    const payload = normalizePermissionPayload({
      category,
      toolCall,
      cwd: this.cwd,
      isolationPolicy: this.isolationPolicy,
    });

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

    let targetPath = path.resolve(this.cwd, params.path);
    if (this.isolationPolicy) {
      const check = checkPathAccess(params.path, 'read', this.isolationPolicy, this.cwd);
      if (!check.allowed) {
        throw new JsonRpcLocalError(
          JSON_RPC_ERROR_CODES.SERVER_ERROR,
          check.reason ?? 'Path read denied by isolation policy',
        );
      }
      targetPath = check.resolvedPath;
    }

    const raw = await fs.readFile(targetPath, 'utf8');
    if (params.line !== undefined || params.limit !== undefined) {
      const lines = raw.split('\n');
      const start = Math.max(0, (params.line ?? 1) - 1);
      const end = params.limit !== undefined ? start + params.limit : lines.length;
      return { content: lines.slice(start, end).join('\n') };
    }
    return { content: raw };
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

    let targetPath = path.resolve(this.cwd, params.path);
    if (this.isolationPolicy) {
      const check = checkPathAccess(params.path, 'write', this.isolationPolicy, this.cwd);
      if (!check.allowed) {
        throw new JsonRpcLocalError(
          JSON_RPC_ERROR_CODES.SERVER_ERROR,
          check.reason ?? 'Path write denied by isolation policy',
        );
      }
      targetPath = check.resolvedPath;
    }

    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, params.content, 'utf8');
    return {};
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
