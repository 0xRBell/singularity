import {
  summarizeChecklistProgress,
  type Checklist,
  type CodeMessage,
  type CodeSessionSummary,
  type Message,
  type MessageBlock,
  type MessageStatus,
} from '@singularity/contracts';
import type { BotRuntimeStatus } from './api/types';
import type { ChatCodeSessionsProjection } from './chat-code-sessions';
import type { CodeSessionStreamingState } from './stores/code-session-events';
import type { ActiveTurnInfo } from './stores/conversation-events';

export type WorkingPhase =
  | 'thinking'
  | 'reading'
  | 'searching'
  | 'editing'
  | 'running_command'
  | 'running_tests'
  | 'compacting'
  | 'finishing'
  | 'working'
  | 'waiting_approval'
  | 'error'
  | 'interrupted'
  | 'done'
  | 'idle'
  | 'archived';

export type WorkingAnimationKind =
  'dot_wave' | 'breathe_ring' | 'scan' | 'edit' | 'execute' | 'steady_warn' | 'static';

export type WorkingTone = 'primary' | 'warning' | 'error' | 'success' | 'neutral';

export interface WorkingStatusModel {
  phase: WorkingPhase;
  label: string;
  /** Coarse status summary safe for polite screen-reader announcements without per-tool spam. */
  announcement: string | null;
  animation: WorkingAnimationKind;
  tone: WorkingTone;
  isActive: boolean;
  /** Whether the status label should render with the calm directional shimmer sweep. */
  shimmerLabel: boolean;
  /** Optional real checklist progress counter such as "2/5" (tabular-nums). */
  checklistCounter: string | null;
  /** Optional real ISO start timestamp for elapsed time display. */
  startedAt: string | null;
}

const READ_TOOLS = new Set([
  'read_file',
  'read',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'open_file',
  'cat',
  'read_resource',
  'get_file',
  'list_dir',
  'list_files',
  'ls',
]);

const EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'edit',
  'write',
  'replace_file_content',
  'multi_replace_file_content',
  'patch',
  'apply_patch',
  'create_file',
  'delete_file',
  'str_replace_editor',
  'notebook_edit',
]);

const COMMAND_TOOLS = new Set([
  'run_command',
  'bash',
  'shell',
  'exec',
  'terminal',
  'execute_command',
  'run_shell',
]);

const SEARCH_TOOLS = new Set([
  'grep',
  'grep_search',
  'search',
  'find',
  'find_by_name',
  'glob',
  'ripgrep',
  'codebase_search',
  'search_files',
  'search_web',
  'web_search',
  'fetch_url',
  'read_url',
]);

const TEST_CMD_RE =
  /\b(vitest|jest|pytest|mocha|rspec|ava|unittest|playwright\s+test|cypress|cargo\s+test|go\s+test|(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:--filter\s+\S+\s+)?test\b)/i;
const TYPECHECK_CMD_RE = /\b(typecheck|tsc|svelte-check|mypy|pyright)\b/i;
const LINT_CMD_RE = /\b(eslint|biome|oxlint|ruff|flake8|clippy|lint)\b/i;
const BUILD_CMD_RE =
  /\b((?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:--filter\s+\S+\s+)?build\b|vite\s+build|cargo\s+build|go\s+build|webpack|esbuild|turbo\s+build)/i;

const PHASE_META: Record<
  WorkingPhase,
  {
    animation: WorkingAnimationKind;
    tone: WorkingTone;
    isActive: boolean;
    shimmerLabel: boolean;
    coarseAnnouncement: string | null;
  }
> = {
  thinking: {
    animation: 'dot_wave',
    tone: 'primary',
    isActive: true,
    shimmerLabel: true,
    coarseAnnouncement: 'Thinking',
  },
  reading: {
    animation: 'scan',
    tone: 'primary',
    isActive: true,
    shimmerLabel: true,
    coarseAnnouncement: 'Reading files',
  },
  searching: {
    animation: 'scan',
    tone: 'primary',
    isActive: true,
    shimmerLabel: true,
    coarseAnnouncement: 'Searching codebase',
  },
  editing: {
    animation: 'edit',
    tone: 'primary',
    isActive: true,
    shimmerLabel: true,
    coarseAnnouncement: 'Editing files',
  },
  running_command: {
    animation: 'execute',
    tone: 'primary',
    isActive: true,
    shimmerLabel: true,
    coarseAnnouncement: 'Running command',
  },
  running_tests: {
    animation: 'execute',
    tone: 'primary',
    isActive: true,
    shimmerLabel: true,
    coarseAnnouncement: 'Running tests',
  },
  compacting: {
    animation: 'breathe_ring',
    tone: 'primary',
    isActive: true,
    shimmerLabel: true,
    coarseAnnouncement: 'Compacting conversation',
  },
  finishing: {
    animation: 'breathe_ring',
    tone: 'primary',
    isActive: true,
    shimmerLabel: true,
    coarseAnnouncement: 'Finishing response',
  },
  working: {
    animation: 'breathe_ring',
    tone: 'primary',
    isActive: true,
    shimmerLabel: true,
    coarseAnnouncement: 'Working',
  },
  waiting_approval: {
    animation: 'steady_warn',
    tone: 'warning',
    isActive: false,
    shimmerLabel: false,
    coarseAnnouncement: 'Waiting for Approval',
  },
  error: {
    animation: 'static',
    tone: 'error',
    isActive: false,
    shimmerLabel: false,
    coarseAnnouncement: 'Failed',
  },
  interrupted: {
    animation: 'static',
    tone: 'neutral',
    isActive: false,
    shimmerLabel: false,
    coarseAnnouncement: 'Stopped',
  },
  done: {
    animation: 'static',
    tone: 'success',
    isActive: false,
    shimmerLabel: false,
    coarseAnnouncement: 'Done',
  },
  idle: {
    animation: 'static',
    tone: 'neutral',
    isActive: false,
    shimmerLabel: false,
    coarseAnnouncement: null,
  },
  archived: {
    animation: 'static',
    tone: 'neutral',
    isActive: false,
    shimmerLabel: false,
    coarseAnnouncement: null,
  },
};

export function buildWorkingStatus(params: {
  phase: WorkingPhase;
  label: string;
  announcement?: string | null;
  checklistCounter?: string | null;
  startedAt?: string | null;
}): WorkingStatusModel {
  const meta = PHASE_META[params.phase];
  return {
    phase: params.phase,
    label: params.label,
    announcement: params.announcement !== undefined ? params.announcement : meta.coarseAnnouncement,
    animation: meta.animation,
    tone: meta.tone,
    isActive: meta.isActive,
    shimmerLabel: meta.shimmerLabel,
    checklistCounter: params.checklistCounter ?? null,
    startedAt: params.startedAt ?? null,
  };
}

function normalizeToolName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function truncateClean(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean
    .slice(0, Math.max(1, maxLen - 1))
    .replace(/…+$/, '')
    .trimEnd()}…`;
}

function extractFileBasename(input: unknown): string | null {
  const rec = asRecord(input);
  if (!rec) return null;
  const raw =
    rec.path ??
    rec.file_path ??
    rec.filePath ??
    rec.target_file ??
    rec.targetFile ??
    rec.filename ??
    rec.AbsolutePath ??
    rec.Path;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]/);
  const base = parts[parts.length - 1]?.trim();
  if (!base) return null;
  return truncateClean(base, 28);
}

function extractRawCommand(input: unknown): string | null {
  let raw: unknown = null;
  if (typeof input === 'string') {
    raw = input;
  } else {
    const rec = asRecord(input);
    if (rec) {
      raw = rec.command ?? rec.cmd ?? rec.CommandLine;
    }
  }
  if (typeof raw !== 'string') return null;
  const firstLine = raw.trim().split(/\r?\n/)[0]?.trim() ?? '';
  return firstLine.length > 0 ? firstLine : null;
}

export function formatChecklistCounter(checklist: Checklist | null | undefined): string | null {
  const progress = summarizeChecklistProgress(checklist);
  if (!progress || progress.total <= 0) return null;
  return `${progress.completed}/${progress.total}`;
}

export function getActiveChecklistItemTitle(
  checklist: Checklist | null | undefined,
): string | null {
  if (!checklist || checklist.items.length === 0) return null;
  const active = checklist.items.find((item) => item.status === 'in_progress');
  if (!active) return null;
  return truncateClean(active.title, 44);
}

export function classifyWorkingPhaseFromTool(
  name: string,
  input?: unknown,
): { phase: WorkingPhase; label: string; announcement: string } {
  const norm = normalizeToolName(name);

  if (
    norm === 'open_pull_request' ||
    norm === 'create_pull_request' ||
    norm.endsWith('__open_pull_request')
  ) {
    return {
      phase: 'running_command',
      label: 'Opening Pull Request…',
      announcement: 'Opening Pull Request',
    };
  }
  if (norm === 'fetch_worktree' || norm.endsWith('__fetch_worktree')) {
    return {
      phase: 'running_command',
      label: 'Fetching updates…',
      announcement: 'Fetching updates',
    };
  }
  if (norm === 'pull_worktree_branch' || norm.endsWith('__pull_worktree_branch')) {
    return {
      phase: 'running_command',
      label: 'Pulling branch…',
      announcement: 'Pulling branch',
    };
  }
  if (norm === 'push_worktree_branch' || norm.endsWith('__push_worktree_branch')) {
    return {
      phase: 'running_command',
      label: 'Pushing branch…',
      announcement: 'Pushing branch',
    };
  }
  if (norm.includes('checklist')) {
    return {
      phase: 'thinking',
      label: 'Updating checklist…',
      announcement: 'Updating checklist',
    };
  }
  if (norm === 'spawn_code_session' || norm === 'dispatch_code_session') {
    return {
      phase: 'working',
      label: 'Starting Agent…',
      announcement: 'Starting Agent',
    };
  }
  if (norm === 'delegate_to_bot') {
    return {
      phase: 'working',
      label: 'Delegating to Bot…',
      announcement: 'Delegating to Bot',
    };
  }

  if (READ_TOOLS.has(norm) || norm.includes('read_file') || norm.includes('view_file')) {
    const file = extractFileBasename(input);
    return {
      phase: 'reading',
      label: file ? `Reading ${file}…` : 'Reading files…',
      announcement: 'Reading files',
    };
  }

  if (
    SEARCH_TOOLS.has(norm) ||
    norm.includes('grep') ||
    norm.includes('ripgrep') ||
    norm.includes('glob')
  ) {
    if (norm.includes('web') || norm.includes('url')) {
      return {
        phase: 'searching',
        label: 'Searching web…',
        announcement: 'Searching web',
      };
    }
    return {
      phase: 'searching',
      label: 'Searching codebase…',
      announcement: 'Searching codebase',
    };
  }

  if (
    EDIT_TOOLS.has(norm) ||
    norm.includes('edit_file') ||
    norm.includes('write_file') ||
    norm.includes('patch')
  ) {
    const file = extractFileBasename(input);
    return {
      phase: 'editing',
      label: file ? `Editing ${file}…` : 'Editing files…',
      announcement: 'Editing files',
    };
  }

  if (
    COMMAND_TOOLS.has(norm) ||
    norm.includes('bash') ||
    norm.includes('shell') ||
    norm.includes('run_command')
  ) {
    const cmd = extractRawCommand(input);
    if (cmd) {
      if (TEST_CMD_RE.test(cmd)) {
        return {
          phase: 'running_tests',
          label: 'Running tests…',
          announcement: 'Running tests',
        };
      }
      if (TYPECHECK_CMD_RE.test(cmd)) {
        return {
          phase: 'running_tests',
          label: 'Running typecheck…',
          announcement: 'Running typecheck',
        };
      }
      if (LINT_CMD_RE.test(cmd)) {
        return {
          phase: 'running_tests',
          label: 'Running linter…',
          announcement: 'Running linter',
        };
      }
      if (BUILD_CMD_RE.test(cmd)) {
        return {
          phase: 'running_command',
          label: 'Building project…',
          announcement: 'Building project',
        };
      }
      if (/^gh\s+pr\b/i.test(cmd)) {
        return {
          phase: 'running_command',
          label: 'Checking Pull Request…',
          announcement: 'Checking Pull Request',
        };
      }
      if (/^git\s+fetch\b/i.test(cmd)) {
        return {
          phase: 'running_command',
          label: 'Fetching updates…',
          announcement: 'Fetching updates',
        };
      }
      if (/^git\s+pull\b/i.test(cmd)) {
        return {
          phase: 'running_command',
          label: 'Pulling branch…',
          announcement: 'Pulling branch',
        };
      }
      if (/^git\s+push\b/i.test(cmd)) {
        return {
          phase: 'running_command',
          label: 'Pushing branch…',
          announcement: 'Pushing branch',
        };
      }
      if (/^git\s+commit\b/i.test(cmd)) {
        return {
          phase: 'running_command',
          label: 'Committing changes…',
          announcement: 'Committing changes',
        };
      }
      if (/^git\s+(status|diff|log|show|branch)\b/i.test(cmd)) {
        return {
          phase: 'reading',
          label: 'Inspecting Git status…',
          announcement: 'Inspecting Git status',
        };
      }
    }
    return {
      phase: 'running_command',
      label: 'Running command…',
      announcement: 'Running command',
    };
  }

  const cleanName = truncateClean(name.trim() || 'tool', 24);
  return {
    phase: 'running_command',
    label: `Running ${cleanName}…`,
    announcement: 'Running tool',
  };
}

function hasTrailingThought(blocks: readonly MessageBlock[]): boolean {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]!;
    if (block.kind === 'thought') return true;
    if (block.kind === 'text' && block.text.trim().length > 0) return false;
    if (block.kind === 'tool_call' || block.kind === 'diff') return false;
  }
  return false;
}

function isFinishingAfterWork(blocks: readonly MessageBlock[], contentMd?: string): boolean {
  let sawWork = false;
  let sawTrailingText = false;
  for (const block of blocks) {
    if (block.kind === 'tool_call' || block.kind === 'diff') {
      sawWork = true;
      sawTrailingText = false;
    } else if (block.kind === 'text' && block.text.trim().length > 0) {
      if (sawWork) sawTrailingText = true;
    }
  }
  if (sawTrailingText) return true;
  // Legacy fallback: work blocks present without text blocks, while contentMd has streamed
  const hasAnyTextBlock = blocks.some((b) => b.kind === 'text');
  return sawWork && !hasAnyTextBlock && Boolean(contentMd && contentMd.trim().length > 0);
}

/**
 * Derives live working status for an in-flight or settled turn strictly from real
 * blocks, checklist state, pending Approval count, and turn status.
 */
export function deriveTurnWorkingStatus(params: {
  blocks: readonly MessageBlock[];
  contentMd?: string;
  status: MessageStatus;
  checklist?: Checklist | null;
  pendingApprovalCount?: number;
  startedAt?: string | null;
  preferThinkingFallback?: boolean;
}): WorkingStatusModel {
  const checklistCounter = formatChecklistCounter(params.checklist);
  const startedAt = params.startedAt ?? null;

  if ((params.pendingApprovalCount ?? 0) > 0) {
    return buildWorkingStatus({
      phase: 'waiting_approval',
      label: 'Waiting for Approval',
      checklistCounter,
      startedAt,
    });
  }

  if (params.status === 'failed') {
    return buildWorkingStatus({
      phase: 'error',
      label: 'Failed',
      checklistCounter,
    });
  }

  if (params.status === 'interrupted') {
    return buildWorkingStatus({
      phase: 'interrupted',
      label: 'Stopped',
      checklistCounter,
    });
  }

  if (params.status === 'completed') {
    return buildWorkingStatus({
      phase: 'done',
      label: 'Done',
      checklistCounter,
    });
  }

  // Active streaming turn: check real live blocks from most recent backwards
  const { blocks } = params;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]!;
    if (block.kind === 'compaction' && block.status === 'running') {
      return buildWorkingStatus({
        phase: 'compacting',
        label: 'Compacting conversation…',
        checklistCounter,
        startedAt,
      });
    }
    if (block.kind === 'tool_call' && block.status === 'running') {
      const classified = classifyWorkingPhaseFromTool(block.name, block.input);
      return buildWorkingStatus({
        phase: classified.phase,
        label: classified.label,
        announcement: classified.announcement,
        checklistCounter,
        startedAt,
      });
    }
    if (block.kind === 'delegation' && block.status === 'running') {
      return buildWorkingStatus({
        phase: 'working',
        label: `Waiting on @${block.targetBotSlug}…`,
        announcement: 'Waiting on delegated Bot',
        checklistCounter,
        startedAt,
      });
    }
  }

  const trailingThought = hasTrailingThought(blocks);
  const activeChecklistTitle = getActiveChecklistItemTitle(params.checklist);

  if (activeChecklistTitle) {
    return buildWorkingStatus({
      phase: trailingThought ? 'thinking' : 'working',
      label: activeChecklistTitle,
      announcement: trailingThought ? 'Thinking' : 'Working',
      checklistCounter,
      startedAt,
    });
  }

  if (trailingThought) {
    return buildWorkingStatus({
      phase: 'thinking',
      label: 'Thinking…',
      checklistCounter,
      startedAt,
    });
  }

  if (isFinishingAfterWork(blocks, params.contentMd)) {
    return buildWorkingStatus({
      phase: 'finishing',
      label: 'Finishing up…',
      checklistCounter,
      startedAt,
    });
  }

  if (params.preferThinkingFallback) {
    return buildWorkingStatus({
      phase: 'thinking',
      label: 'Thinking…',
      checklistCounter,
      startedAt,
    });
  }

  return buildWorkingStatus({
    phase: 'working',
    label: 'Working…',
    checklistCounter,
    startedAt,
  });
}

/**
 * Derives live working status for an Agent (Code Session) from its summary,
 * live streaming buffer, loaded messages, and pending Approval count.
 */
export function deriveCodeSessionWorkingStatus(params: {
  session: Pick<
    CodeSessionSummary,
    'status' | 'runtimeState' | 'lastTurnStatus' | 'pendingApprovalCount' | 'checklist'
  >;
  streaming?: CodeSessionStreamingState | null;
  messages?: readonly CodeMessage[];
  pendingApprovalCount?: number;
}): WorkingStatusModel {
  const { session, streaming, messages } = params;
  const checklistCounter = formatChecklistCounter(session.checklist);

  if (session.status === 'archived') {
    return buildWorkingStatus({
      phase: 'archived',
      label: 'Archived',
      checklistCounter: null,
    });
  }

  const pendingApprovals =
    params.pendingApprovalCount !== undefined
      ? params.pendingApprovalCount
      : session.pendingApprovalCount;

  if (pendingApprovals > 0 || session.runtimeState === 'waiting_approval') {
    return buildWorkingStatus({
      phase: 'waiting_approval',
      label: 'Waiting for Approval',
      checklistCounter,
      startedAt: streaming?.startedAt ?? null,
    });
  }

  if (session.runtimeState === 'running') {
    let blocks: readonly MessageBlock[] = [];
    let contentMd = '';
    let startedAt: string | null = streaming?.startedAt ?? null;

    if (streaming) {
      blocks = streaming.blocks;
      contentMd = streaming.contentMd;
    }

    if (messages && messages.length > 0) {
      const streamingMsg = [...messages].reverse().find((m) => m.status === 'streaming');
      if (streamingMsg) {
        if (streamingMsg.blocks.length >= blocks.length) {
          blocks = streamingMsg.blocks;
        }
        if (streamingMsg.contentMd.length >= contentMd.length) {
          contentMd = streamingMsg.contentMd;
        }
        if (!startedAt) {
          startedAt = streamingMsg.createdAt;
        }
      }
    }

    return deriveTurnWorkingStatus({
      blocks,
      contentMd,
      status: 'streaming',
      checklist: session.checklist,
      pendingApprovalCount: 0,
      startedAt,
    });
  }

  if (session.lastTurnStatus === 'failed') {
    return buildWorkingStatus({
      phase: 'error',
      label: 'Failed',
      checklistCounter,
    });
  }

  if (session.lastTurnStatus === 'interrupted') {
    return buildWorkingStatus({
      phase: 'interrupted',
      label: 'Stopped',
      checklistCounter,
    });
  }

  return buildWorkingStatus({
    phase: 'idle',
    label: 'Idle',
    checklistCounter,
  });
}

/**
 * Derives live working status for a Direct Chat Bot or Channel conversation.
 */
export function deriveConversationWorkingStatus(params: {
  botStatus?: BotRuntimeStatus;
  activeTurns?: readonly ActiveTurnInfo[];
  messages?: readonly Message[];
  checklist?: Checklist | null;
  pendingApprovalCount?: number;
  isChannel?: boolean;
}): WorkingStatusModel {
  const checklistCounter = formatChecklistCounter(params.checklist);
  const pendingApprovals = params.pendingApprovalCount ?? 0;

  if (pendingApprovals > 0 || params.botStatus === 'waiting_approval') {
    return buildWorkingStatus({
      phase: 'waiting_approval',
      label: 'Waiting for Approval',
      checklistCounter,
    });
  }

  const activeTurns = params.activeTurns ?? [];
  const latestTurn = activeTurns[activeTurns.length - 1];

  if (params.isChannel && activeTurns.length > 1) {
    return buildWorkingStatus({
      phase: 'working',
      label: `${activeTurns.length} Bots working…`,
      announcement: `${activeTurns.length} Bots working`,
      checklistCounter,
      startedAt: latestTurn?.startedAt ?? null,
    });
  }

  if (latestTurn || params.botStatus === 'thinking') {
    const messages = params.messages ?? [];
    const streamingMsg = latestTurn
      ? messages.find((m) => m.id === latestTurn.messageId)
      : [...messages].reverse().find((m) => m.status === 'streaming');

    return deriveTurnWorkingStatus({
      blocks: streamingMsg?.blocks ?? [],
      contentMd: streamingMsg?.contentMd ?? '',
      status: 'streaming',
      checklist: params.checklist,
      pendingApprovalCount: 0,
      startedAt: latestTurn?.startedAt ?? streamingMsg?.createdAt ?? null,
      preferThinkingFallback: !latestTurn && params.botStatus === 'thinking',
    });
  }

  if (params.botStatus === 'error') {
    return buildWorkingStatus({
      phase: 'error',
      label: 'Error',
      checklistCounter,
    });
  }

  return buildWorkingStatus({
    phase: 'idle',
    label: 'Idle',
    checklistCounter,
  });
}

/**
 * Maps an aggregate chat-linked Agents projection to a WorkingStatusModel for the
 * compact header chip and composer pill.
 */
export function deriveSessionsChipWorkingStatus(params: {
  projection: ChatCodeSessionsProjection;
  streamingBySession?: Record<string, CodeSessionStreamingState | null>;
  messagesBySession?: Record<string, CodeMessage[]>;
}): WorkingStatusModel {
  const { projection, streamingBySession, messagesBySession } = params;
  const { chip } = projection;

  if (chip.tone === 'warn') {
    return buildWorkingStatus({
      phase: 'waiting_approval',
      label: chip.label,
    });
  }

  if (chip.tone === 'accent') {
    // If exactly one Agent is running, inherit its real live phase so the compact
    // chip glyph reflects whether it is reading, editing, running tests, or thinking.
    const runningRows = projection.activeRows.filter((r) => r.attentionState === 'running');
    if (runningRows.length === 1) {
      const only = runningRows[0]!;
      const derived = deriveCodeSessionWorkingStatus({
        session: only.session,
        streaming: streamingBySession?.[only.session.id] ?? null,
        messages: messagesBySession?.[only.session.id],
        pendingApprovalCount: only.pendingApprovalCount,
      });
      return {
        ...derived,
        label: chip.label,
      };
    }
    return buildWorkingStatus({
      phase: 'working',
      label: chip.label,
    });
  }

  if (chip.tone === 'err') {
    return buildWorkingStatus({
      phase: chip.failedCount > 0 ? 'error' : 'interrupted',
      label: chip.label,
    });
  }

  return buildWorkingStatus({
    phase: 'idle',
    label: chip.label,
  });
}

/**
 * Formats real elapsed time from an ISO timestamp. Returns null for invalid dates
 * or sub-second intervals so ultra-fast steps never flash "0s".
 */
export function formatElapsedTime(
  startedAt: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!startedAt) return null;
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return null;
  const diffSec = Math.floor((nowMs - startMs) / 1000);
  if (diffSec < 1) return null;
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins < 60) {
    return `${mins}m ${String(secs).padStart(2, '0')}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${String(remMins).padStart(2, '0')}m`;
}

function isGenericActiveFallback(status: WorkingStatusModel): boolean {
  return (
    status.isActive &&
    ((status.phase === 'working' && status.label === 'Working…') ||
      (status.phase === 'thinking' && status.label === 'Thinking…'))
  );
}

export interface StatusSmootherOptions {
  /** Minimum dwell time before swapping between active labels (prevents rapid tool flicker). */
  minDwellMs?: number;
  /** Minimum interval between non-urgent screen-reader live announcements. */
  announceCooldownMs?: number;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancel?: (handle: ReturnType<typeof setTimeout>) => void;
  onChange: (displayed: WorkingStatusModel, announcement: string | null) => void;
}

export interface StatusSmoother {
  push: (next: WorkingStatusModel) => void;
  dispose: () => void;
}

/**
 * Anti-flicker status smoother for live agent indicators.
 * - Commits terminal, approval, idle<->active, and fallback->specific upgrades immediately.
 * - Throttles rapid lateral tool-call swaps using a minimum dwell window, always coalescing
 *   to the latest incoming status without queuing stale intermediate labels.
 * - Deduplicates & rate-limits polite screen-reader announcements.
 */
export function createStatusSmoother(options: StatusSmootherOptions): StatusSmoother {
  const minDwellMs = options.minDwellMs ?? 320;
  const announceCooldownMs = options.announceCooldownMs ?? 1600;
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = options.cancel ?? ((handle) => clearTimeout(handle));

  let displayed: WorkingStatusModel | null = null;
  let lastCommittedAt = 0;
  let pending: WorkingStatusModel | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastAnnounced: string | null = null;
  let lastAnnouncedAt = -Infinity;
  let disposed = false;

  function clearTimer(): void {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  }

  function resolveAnnouncement(next: WorkingStatusModel, ts: number): string | null {
    const candidate = next.announcement;
    if (!candidate || candidate === lastAnnounced) {
      return lastAnnounced;
    }
    const urgent = next.phase === 'waiting_approval' || next.phase === 'error' || !next.isActive;
    if (urgent || ts - lastAnnouncedAt >= announceCooldownMs) {
      lastAnnounced = candidate;
      lastAnnouncedAt = ts;
    }
    return lastAnnounced;
  }

  function commit(next: WorkingStatusModel, ts: number, updateTimestamp: boolean): void {
    displayed = next;
    if (updateTimestamp) {
      lastCommittedAt = ts;
    }
    const announcement = resolveAnnouncement(next, ts);
    options.onChange(next, announcement);
  }

  function shouldCommitImmediately(prev: WorkingStatusModel, next: WorkingStatusModel): boolean {
    if (minDwellMs <= 0) return true;
    if (prev.isActive !== next.isActive) return true;
    if (prev.phase === 'waiting_approval' || next.phase === 'waiting_approval') return true;
    if (isGenericActiveFallback(prev) && !isGenericActiveFallback(next)) return true;
    return false;
  }

  return {
    push(next: WorkingStatusModel): void {
      if (disposed) return;
      const ts = now();

      if (!displayed) {
        clearTimer();
        pending = null;
        commit(next, ts, true);
        return;
      }

      // Same phase & label: pass through metadata updates (elapsed startedAt / checklistCounter)
      // immediately without resetting the dwell timer.
      if (displayed.phase === next.phase && displayed.label === next.label) {
        if (pending) {
          pending = next;
          return;
        }
        if (
          displayed.checklistCounter !== next.checklistCounter ||
          displayed.startedAt !== next.startedAt
        ) {
          commit(next, ts, false);
        }
        return;
      }

      const elapsed = ts - lastCommittedAt;
      if (shouldCommitImmediately(displayed, next) || elapsed >= minDwellMs) {
        clearTimer();
        pending = null;
        commit(next, ts, true);
        return;
      }

      pending = next;
      if (timer === null) {
        const remaining = Math.max(1, minDwellMs - elapsed);
        timer = schedule(() => {
          timer = null;
          if (disposed || !pending) return;
          const toCommit = pending;
          pending = null;
          commit(toCommit, now(), true);
        }, remaining);
      }
    },

    dispose(): void {
      disposed = true;
      clearTimer();
      pending = null;
    },
  };
}
