export const ACP_CLIENT_CAPABILITIES = {
  fs: { readTextFile: true, writeTextFile: true },
  terminal: false,
  session: { compaction: {} },
} as const;

export const COMPACTION_CONTINUE_PROMPT =
  'Continue the previous task from where you left off. The conversation was compacted to free context. Do not repeat completed work.';

export type CompactionPhase = 'started' | 'completed' | 'failed' | 'cancelled';

export interface CompactionSignal {
  phase: CompactionPhase;
  summary?: string;
  error?: string;
}

const GROK_SESSION_NOTIFICATION_METHODS = new Set([
  'x.ai/session_notification',
  '_x.ai/session_notification',
]);

const COMPACTING_TEXT_RE =
  /(?:^|\b)(?:compacting(?:\s+conversation)?|context\s+\d+%\s+full\.\s*compacting)\b/i;
const COMPACTED_TEXT_RE = /\b(?:context compacted|compaction completed|conversation compacted)\b/i;
const COMPACTION_FAILED_TEXT_RE = /\bcompaction failed\b/i;
const COMPACTION_CANCELLED_TEXT_RE = /\bcompaction cancelled\b/i;
const COMPACT_TOOL_RE = /\bcompact(?:ing)?(?:\s+conversation|\s+context|\s+history)?\b/i;

export function isGrokSessionNotificationMethod(method: string): boolean {
  return GROK_SESSION_NOTIFICATION_METHODS.has(method);
}

export function isManualCompactPrompt(text: string): boolean {
  const trimmed = text.trim();
  return /^\/compact\b/i.test(trimmed);
}

export function isCompactionToolName(name: string | undefined): boolean {
  if (!name) return false;
  return COMPACT_TOOL_RE.test(name.trim());
}

export function isCompactingStatusText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    COMPACTING_TEXT_RE.test(trimmed) ||
    COMPACTED_TEXT_RE.test(trimmed) ||
    COMPACTION_FAILED_TEXT_RE.test(trimmed) ||
    COMPACTION_CANCELLED_TEXT_RE.test(trimmed)
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function notificationKind(record: Record<string, unknown>): string {
  return (
    firstString(record, ['sessionUpdate', 'type', 'subtype', 'kind', 'event']) ?? ''
  ).toLowerCase();
}

function extractUpdateRecord(params: unknown): Record<string, unknown> | null {
  const payload = asRecord(params);
  if (!payload) return null;
  const nested = asRecord(payload.update);
  if (nested) return nested;
  return payload;
}

function isCompactionKind(kind: string): boolean {
  return kind.includes('compact');
}

function phaseFromKind(kind: string): CompactionPhase | null {
  if (
    kind === 'auto_compact_started' ||
    kind === 'compaction_started' ||
    kind === 'compaction_update' ||
    kind === 'compact_boundary'
  ) {
    return 'started';
  }
  if (
    kind === 'auto_compact_completed' ||
    kind === 'compaction_completed' ||
    kind === 'compaction_summary_chunk'
  ) {
    return 'completed';
  }
  if (kind === 'auto_compact_failed' || kind === 'compaction_failed') {
    return 'failed';
  }
  if (kind === 'auto_compact_cancelled' || kind === 'compaction_cancelled') {
    return 'cancelled';
  }
  return null;
}

function phaseFromStatus(status: string | undefined): CompactionPhase | null {
  if (!status) return null;
  const normalized = status.trim().toLowerCase();
  if (
    normalized === 'in_progress' ||
    normalized === 'started' ||
    normalized === 'running' ||
    normalized === 'pending'
  ) {
    return 'started';
  }
  if (normalized === 'completed' || normalized === 'done' || normalized === 'succeeded') {
    return 'completed';
  }
  if (normalized === 'failed' || normalized === 'error') {
    return 'failed';
  }
  if (normalized === 'cancelled' || normalized === 'canceled') {
    return 'cancelled';
  }
  return null;
}

export function parseCompactionSignal(params: unknown): CompactionSignal | null {
  const update = extractUpdateRecord(params);
  if (!update) return null;

  const kind = notificationKind(update);
  if (!isCompactionKind(kind)) return null;
  const statusPhase = phaseFromStatus(firstString(update, ['status', 'state']));
  const kindPhase = phaseFromKind(kind);
  const phase =
    kind === 'compaction_update' ? (statusPhase ?? kindPhase) : (kindPhase ?? statusPhase);
  if (!phase) return null;

  const summary = firstString(update, [
    'summary_preview',
    'summaryPreview',
    'summary',
    'text',
  ]);
  const error = firstString(update, ['error', 'message', 'reason']);
  return {
    phase,
    ...(summary ? { summary } : {}),
    ...(error && phase === 'failed' ? { error } : {}),
  };
}

export function parseAutoContinueCompleted(params: unknown): boolean {
  const update = extractUpdateRecord(params);
  if (!update) return false;
  return notificationKind(update) === 'auto_continue_completed';
}

export function parseCompactionSignalFromText(text: string): CompactionSignal | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (COMPACTION_FAILED_TEXT_RE.test(trimmed)) {
    return { phase: 'failed', error: trimmed };
  }
  if (COMPACTION_CANCELLED_TEXT_RE.test(trimmed)) {
    return { phase: 'cancelled' };
  }
  if (COMPACTED_TEXT_RE.test(trimmed)) {
    return { phase: 'completed', summary: trimmed };
  }
  if (COMPACTING_TEXT_RE.test(trimmed)) {
    return { phase: 'started' };
  }
  return null;
}

export function sessionIdFromNotification(params: unknown): string | undefined {
  const payload = asRecord(params);
  if (!payload) return undefined;
  return firstString(payload, ['sessionId', 'session_id']);
}
