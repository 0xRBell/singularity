import type { ChecklistItem, ChecklistItemStatus } from '@singularity/contracts';

const CHECKLIST_TOOL_NAMES = new Set([
  'todowrite',
  'todo_write',
  'update_plan',
  'update_steps',
]);

const CHECKLIST_INPUT_ARRAY_KEYS = [
  'todos',
  'plan',
  'steps',
  'items',
  'entries',
] as const;

const MCP_TOOL_PREFIX_RE = /^mcp__[^_]+__/;

/**
 * Returns true if `rawName` (after trimming, lowercasing, stripping an optional
 * `mcp__<server>__` prefix, and normalizing whitespace/hyphens to underscores)
 * matches one of the recognized agent checklist tool names.
 */
export function isChecklistToolName(rawName: string): boolean {
  if (typeof rawName !== 'string') return false;
  const normalized = rawName
    .trim()
    .toLowerCase()
    .replace(MCP_TOOL_PREFIX_RE, '')
    .replace(/[\s-]+/g, '_');
  return CHECKLIST_TOOL_NAMES.has(normalized);
}

/**
 * Maps provider-specific status aliases to the canonical 5-value ChecklistItemStatus.
 */
export function normalizeChecklistStatus(raw: unknown): ChecklistItemStatus {
  if (typeof raw !== 'string') return 'pending';
  switch (raw.trim().toLowerCase()) {
    case 'in_progress':
    case 'in-progress':
    case 'inprogress':
    case 'running':
    case 'active':
      return 'in_progress';
    case 'completed':
    case 'complete':
    case 'done':
      return 'completed';
    case 'skipped':
    case 'skip':
    case 'cancelled':
    case 'canceled':
      return 'skipped';
    case 'failed':
    case 'fail':
    case 'error':
      return 'failed';
    case 'pending':
    case 'todo':
    case 'not_started':
    case 'open':
    default:
      return 'pending';
  }
}

function extractEntryTitle(entry: Record<string, unknown>): string | null {
  for (const candidate of [entry.content, entry.title, entry.step]) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return null;
}

/**
 * Normalizes a raw `plan` entries array into `ChecklistItem[]`.
 * - Returns `[]` for an explicit empty array (`entries.length === 0`).
 * - Returns `null` if `entries` is not an array, or if a non-empty array
 *   contained zero valid non-blank entries (preventing accidental clears).
 */
export function normalizePlanEntries(entries: unknown): ChecklistItem[] | null {
  if (!Array.isArray(entries)) return null;
  if (entries.length === 0) return [];

  const items: ChecklistItem[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const title = extractEntryTitle(record);
    if (!title) continue;
    items.push({
      title,
      status: normalizeChecklistStatus(record.status),
    });
  }

  return items.length > 0 ? items : null;
}

/**
 * Extracts and normalizes `ChecklistItem[]` from a checklist tool call's `rawInput`
 * (object or JSON-stringified object). Returns `null` if unparseable or invalid.
 */
export function extractChecklistStepsFromToolInput(
  rawInput: unknown,
): ChecklistItem[] | null {
  let parsed: unknown = rawInput;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  for (const key of CHECKLIST_INPUT_ARRAY_KEYS) {
    if (Array.isArray(record[key])) {
      return normalizePlanEntries(record[key]);
    }
  }

  return null;
}
