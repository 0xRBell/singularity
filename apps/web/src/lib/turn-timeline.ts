import type { MessageBlock, MessageStatus } from '@singularity/contracts';

export type ToolCallBlock = Extract<MessageBlock, { kind: 'tool_call' }>;
export type ThoughtBlock = Extract<MessageBlock, { kind: 'thought' }>;
export type DiffBlock = Extract<MessageBlock, { kind: 'diff' }>;
export type SessionRotationBlock = Extract<MessageBlock, { kind: 'session_rotation' }>;
export type WorkStepStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface SessionRotationDividerInfo {
  label: string;
  caption: string | null;
  title: string;
}

export function formatSessionRotationDivider(
  block: SessionRotationBlock,
): SessionRotationDividerInfo {
  const label = block.distilled
    ? 'Session rotated · distilled into memory'
    : 'Session rotated · fresh context';

  const reasonLabel =
    block.reason === 'manual'
      ? 'Manual reset'
      : block.reason === 'idle_age'
        ? 'Idle timeout'
        : 'Turn limit';

  const skipLabel = !block.distilled
    ? block.distillationSkippedReason === 'below_min_turns'
      ? 'Distillation skipped (few turns)'
      : block.distillationSkippedReason === 'timeout'
        ? 'Distillation timed out (fail-open)'
        : block.distillationSkippedReason === 'failed'
          ? 'Distillation failed (fail-open)'
          : null
    : null;

  const titleParts = [`@${block.botSlug}`, reasonLabel];
  if (skipLabel) titleParts.push(skipLabel);
  if (block.archivePath) titleParts.push(`Archive: ${block.archivePath}`);

  const caption =
    block.reason === 'manual' ? null : block.reason === 'idle_age' ? 'idle' : 'turn limit';

  return {
    label,
    caption,
    title: titleParts.join(' · '),
  };
}

export interface TurnWorkStep {
  id: string;
  narrationMd?: string;
  toolCalls: ToolCallBlock[];
  thoughts: ThoughtBlock[];
  diffs: DiffBlock[];
  summaryLabel: string;
  status: WorkStepStatus;
  durationMs?: number;
}

export interface TurnTimelineModel {
  workSteps: TurnWorkStep[];
  finalResponseMd: string;
  activeStatusLabel: string | null;
  errorMessage: string | null;
  totalToolCalls: number;
  totalDiffs: number;
}

export const LONG_TURN_FOLD_THRESHOLD = 4;
export const LONG_TURN_VISIBLE_TAIL = 2;

type ToolCategory = 'read' | 'edit' | 'command' | 'search' | 'other';

const READ_TOOLS = new Set([
  'read_file',
  'read',
  'view_file',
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
]);

function normalizeToolName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function classifyTool(name: string): ToolCategory {
  const norm = normalizeToolName(name);
  if (READ_TOOLS.has(norm)) return 'read';
  if (EDIT_TOOLS.has(norm)) return 'edit';
  if (COMMAND_TOOLS.has(norm)) return 'command';
  if (SEARCH_TOOLS.has(norm)) return 'search';
  if (norm.includes('read_file') || norm.includes('view_file')) return 'read';
  if (norm.includes('edit_file') || norm.includes('write_file') || norm.includes('patch')) {
    return 'edit';
  }
  if (norm.includes('bash') || norm.includes('shell') || norm.includes('run_command')) {
    return 'command';
  }
  if (norm.includes('grep') || norm.includes('ripgrep') || norm.includes('glob')) {
    return 'search';
  }
  return 'other';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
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
  return base && base.length > 0 ? base : null;
}

function extractCommandPreview(input: unknown): string | null {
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
  if (!firstLine) return null;
  return firstLine.length > 36 ? `${firstLine.slice(0, 35)}…` : firstLine;
}

export function formatDurationMs(durationMs: number): string {
  if (durationMs < 1000) {
    return `${Math.max(0, Math.round(durationMs))}ms`;
  }
  return `${(durationMs / 1000).toFixed(1)}s`;
}

export function buildStepSummaryLabel(
  toolCalls: readonly ToolCallBlock[],
  thoughts: readonly ThoughtBlock[],
  diffs: readonly DiffBlock[],
): string {
  const reads: ToolCallBlock[] = [];
  const edits: ToolCallBlock[] = [];
  const commands: ToolCallBlock[] = [];
  const searches: ToolCallBlock[] = [];
  const others: ToolCallBlock[] = [];

  for (const tc of toolCalls) {
    const cat = classifyTool(tc.name);
    if (cat === 'read') reads.push(tc);
    else if (cat === 'edit') edits.push(tc);
    else if (cat === 'command') commands.push(tc);
    else if (cat === 'search') searches.push(tc);
    else others.push(tc);
  }

  const parts: string[] = [];

  if (reads.length === 1) {
    const file = extractFileBasename(reads[0]!.input);
    parts.push(file ? `Read ${file}` : 'Read 1 file');
  } else if (reads.length > 1) {
    parts.push(`Read ${reads.length} files`);
  }

  if (searches.length === 1) {
    parts.push('Searched codebase');
  } else if (searches.length > 1) {
    parts.push(`Searched codebase (${searches.length})`);
  }

  if (edits.length === 1) {
    const file = extractFileBasename(edits[0]!.input);
    parts.push(file ? `Edited ${file}` : 'Edited 1 file');
  } else if (edits.length > 1) {
    parts.push(`Edited ${edits.length} files`);
  }

  if (commands.length === 1) {
    const cmd = extractCommandPreview(commands[0]!.input);
    parts.push(cmd ? `Ran ${cmd}` : 'Ran command');
  } else if (commands.length > 1) {
    parts.push(`Ran ${commands.length} commands`);
  }

  if (others.length > 0) {
    parts.push(`${others.length} tool ${others.length === 1 ? 'call' : 'calls'}`);
  }

  if (diffs.length > 0) {
    parts.push(`${diffs.length} ${diffs.length === 1 ? 'file diff' : 'file diffs'}`);
  }

  if (parts.length === 0 && thoughts.length > 0) {
    return 'Thought';
  }

  return parts.join(' · ') || 'Step';
}

function computeStepStatus(
  toolCalls: readonly ToolCallBlock[],
  thoughts: readonly ThoughtBlock[],
  turnStatus: MessageStatus,
  isLastStepWithNoTrailingText: boolean,
): WorkStepStatus {
  const hasRunning = toolCalls.some((tc) => tc.status === 'running');
  if (hasRunning) {
    if (turnStatus === 'streaming') return 'running';
    if (turnStatus === 'interrupted') return 'cancelled';
    if (turnStatus === 'failed') return 'failed';
    return 'completed';
  }
  if (toolCalls.some((tc) => tc.status === 'failed' || tc.status === 'denied')) {
    return 'failed';
  }
  if (toolCalls.some((tc) => tc.status === 'cancelled')) {
    return 'cancelled';
  }
  if (
    turnStatus === 'streaming' &&
    isLastStepWithNoTrailingText &&
    toolCalls.length === 0 &&
    thoughts.length > 0
  ) {
    return 'running';
  }
  return 'completed';
}

function sumStepDurationMs(toolCalls: readonly ToolCallBlock[]): number | undefined {
  let total = 0;
  let hasAny = false;
  for (const tc of toolCalls) {
    if (typeof tc.durationMs === 'number' && Number.isFinite(tc.durationMs)) {
      total += tc.durationMs;
      hasAny = true;
    }
  }
  return hasAny ? total : undefined;
}

function deriveActiveStatusLabel(
  blocks: readonly MessageBlock[],
  turnStatus: MessageStatus,
): string | null {
  if (turnStatus !== 'streaming') return null;

  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]!;
    if (block.kind === 'compaction' && block.status === 'running') {
      return 'Compacting conversation…';
    }
    if (block.kind === 'tool_call' && block.status === 'running') {
      const cat = classifyTool(block.name);
      if (cat === 'read') {
        const file = extractFileBasename(block.input);
        return file ? `Reading ${file}…` : 'Reading files…';
      }
      if (cat === 'edit') {
        const file = extractFileBasename(block.input);
        return file ? `Editing ${file}…` : 'Editing files…';
      }
      if (cat === 'command') {
        const cmd = extractCommandPreview(block.input);
        return cmd ? `Running ${cmd.replace(/…+$/, '')}…` : 'Running command…';
      }
      if (cat === 'search') {
        return 'Searching codebase…';
      }
      return `Running ${block.name}…`;
    }
  }

  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]!;
    if (block.kind === 'thought') {
      return 'Thinking…';
    }
    if (block.kind === 'text' && block.text.trim().length > 0) {
      break;
    }
    if (block.kind === 'tool_call' || block.kind === 'diff') {
      break;
    }
  }

  return 'Working…';
}

function isStepWorkBlock(block: MessageBlock): block is ToolCallBlock | ThoughtBlock | DiffBlock {
  return block.kind === 'tool_call' || block.kind === 'thought' || block.kind === 'diff';
}

function extractLegacyFailedError(text: string): {
  cleanedText: string;
  errorMessage: string | null;
} {
  const trailingMatch = /\n\nError:\s*([\s\S]+)$/.exec(text);
  if (trailingMatch && trailingMatch[1]?.trim()) {
    return {
      cleanedText: text.slice(0, trailingMatch.index).trimEnd(),
      errorMessage: trailingMatch[1].trim(),
    };
  }
  const leadingMatch = /^Error:\s*([\s\S]+)$/.exec(text.trim());
  if (leadingMatch && leadingMatch[1]?.trim()) {
    return {
      cleanedText: '',
      errorMessage: leadingMatch[1].trim(),
    };
  }
  return { cleanedText: text, errorMessage: null };
}

function applyLegacyErrorFallback(
  finalResponseMd: string,
  contentMd: string,
  status: MessageStatus,
  errorMessage: string | null,
): { finalResponseMd: string; errorMessage: string | null } {
  if (status !== 'failed' || errorMessage !== null) {
    return { finalResponseMd, errorMessage };
  }
  const fromFinal = extractLegacyFailedError(finalResponseMd);
  if (fromFinal.errorMessage) {
    return {
      finalResponseMd: fromFinal.cleanedText,
      errorMessage: fromFinal.errorMessage,
    };
  }
  if (contentMd !== finalResponseMd) {
    const fromContent = extractLegacyFailedError(contentMd);
    if (fromContent.errorMessage) {
      return {
        finalResponseMd,
        errorMessage: fromContent.errorMessage,
      };
    }
  }
  return { finalResponseMd, errorMessage };
}

export interface TurnTimelineCache {
  blocks: readonly MessageBlock[];
  contentMd: string;
  status: MessageStatus;
  timeline: TurnTimelineModel;
}

function sameWorkBlock(a: MessageBlock, b: MessageBlock): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'text' && b.kind === 'text') return a.text === b.text;
  if (a.kind === 'thought' && b.kind === 'thought') return a.text === b.text;
  if (a.kind === 'tool_call' && b.kind === 'tool_call') {
    return (
      a.callId === b.callId &&
      a.status === b.status &&
      a.name === b.name &&
      a.output === b.output &&
      a.durationMs === b.durationMs
    );
  }
  if (a.kind === 'diff' && b.kind === 'diff') {
    return a.path === b.path && a.unifiedDiff === b.unifiedDiff;
  }
  return false;
}

function canReuseStreamingTimeline(
  cache: TurnTimelineCache,
  params: { blocks: readonly MessageBlock[]; contentMd: string; status: MessageStatus },
): boolean {
  if (cache.status !== params.status) return false;
  if (params.blocks.length !== cache.blocks.length) return false;
  if (params.blocks.length === 0) {
    return params.contentMd.startsWith(cache.contentMd) || params.contentMd === cache.contentMd;
  }
  for (let i = 0; i < params.blocks.length - 1; i += 1) {
    if (!sameWorkBlock(cache.blocks[i]!, params.blocks[i]!)) return false;
  }
  const prevLast = cache.blocks[params.blocks.length - 1]!;
  const nextLast = params.blocks[params.blocks.length - 1]!;
  if (prevLast.kind !== 'text' || nextLast.kind !== 'text') return false;
  if (!nextLast.text.startsWith(prevLast.text)) return false;
  return params.contentMd.startsWith(cache.contentMd) || params.contentMd === nextLast.text;
}

export function buildTurnTimelineCached(
  cache: TurnTimelineCache | null,
  params: {
    blocks: readonly MessageBlock[];
    contentMd: string;
    status: MessageStatus;
  },
): TurnTimelineCache {
  if (
    cache &&
    cache.status === params.status &&
    cache.contentMd === params.contentMd &&
    cache.blocks === params.blocks
  ) {
    return cache;
  }

  if (cache && canReuseStreamingTimeline(cache, params)) {
    return {
      blocks: params.blocks,
      contentMd: params.contentMd,
      status: params.status,
      timeline: refreshStreamingTimelineTail(cache.timeline, params),
    };
  }

  return {
    blocks: params.blocks,
    contentMd: params.contentMd,
    status: params.status,
    timeline: buildTurnTimeline(params),
  };
}

function trailingTextAfterWork(blocks: readonly MessageBlock[]): string {
  const pendingNarration: string[] = [];
  let sawWork = false;
  for (const block of blocks) {
    if (block.kind === 'text') {
      pendingNarration.push(block.text);
    } else if (isStepWorkBlock(block)) {
      sawWork = true;
      pendingNarration.length = 0;
    }
  }
  if (!sawWork) {
    const textFromBlocks = blocks
      .filter((block): block is Extract<MessageBlock, { kind: 'text' }> => block.kind === 'text')
      .map((block) => block.text)
      .join('\n\n');
    return textFromBlocks;
  }
  return pendingNarration.join('\n\n').trim();
}

function refreshStreamingTimelineTail(
  previous: TurnTimelineModel,
  params: {
    blocks: readonly MessageBlock[];
    contentMd: string;
    status: MessageStatus;
  },
): TurnTimelineModel {
  const { blocks, contentMd, status } = params;
  let errorMessage: string | null = previous.errorMessage;
  for (const block of blocks) {
    if (block.kind === 'error') errorMessage = block.message;
  }
  const hasWorkBlock = previous.workSteps.length > 0;
  const textFromBlocks = trailingTextAfterWork(blocks);
  const resolved = applyLegacyErrorFallback(
    hasWorkBlock ? textFromBlocks : textFromBlocks.length > 0 ? textFromBlocks : contentMd,
    contentMd,
    status,
    errorMessage,
  );
  return {
    ...previous,
    finalResponseMd: resolved.finalResponseMd,
    activeStatusLabel: deriveActiveStatusLabel(blocks, status),
    errorMessage: resolved.errorMessage,
  };
}

export function buildTurnTimeline(params: {
  blocks: readonly MessageBlock[];
  contentMd: string;
  status: MessageStatus;
}): TurnTimelineModel {
  const { blocks, contentMd, status } = params;

  let errorMessage: string | null = null;
  let hasWorkBlock = false;
  let hasTextBlock = false;

  for (const block of blocks) {
    if (block.kind === 'error') {
      errorMessage = block.message;
    } else if (block.kind === 'text') {
      hasTextBlock = true;
    } else if (isStepWorkBlock(block)) {
      hasWorkBlock = true;
    }
  }

  const activeStatusLabel = deriveActiveStatusLabel(blocks, status);

  // Case 1: Text-only turn (no tool calls, thoughts, or diffs) -> zero work rail chrome
  if (!hasWorkBlock) {
    const textFromBlocks = hasTextBlock
      ? blocks
          .filter((b): b is Extract<MessageBlock, { kind: 'text' }> => b.kind === 'text')
          .map((b) => b.text)
          .join('\n\n')
      : '';
    const resolved = applyLegacyErrorFallback(
      textFromBlocks.length > 0 ? textFromBlocks : contentMd,
      contentMd,
      status,
      errorMessage,
    );
    return {
      workSteps: [],
      finalResponseMd: resolved.finalResponseMd,
      activeStatusLabel,
      errorMessage: resolved.errorMessage,
      totalToolCalls: 0,
      totalDiffs: 0,
    };
  }

  // Case 2: Legacy fallback mode (work blocks present, zero 'text' blocks)
  if (!hasTextBlock) {
    const toolCalls: ToolCallBlock[] = [];
    const thoughts: ThoughtBlock[] = [];
    const diffs: DiffBlock[] = [];
    for (const block of blocks) {
      if (block.kind === 'tool_call') toolCalls.push(block);
      else if (block.kind === 'thought') thoughts.push(block);
      else if (block.kind === 'diff') diffs.push(block);
    }
    const resolved = applyLegacyErrorFallback(contentMd, contentMd, status, errorMessage);
    const durationMs = sumStepDurationMs(toolCalls);
    const step: TurnWorkStep = {
      id: 'step-0',
      toolCalls,
      thoughts,
      diffs,
      summaryLabel: buildStepSummaryLabel(toolCalls, thoughts, diffs),
      status: computeStepStatus(
        toolCalls,
        thoughts,
        status,
        resolved.finalResponseMd.trim().length === 0,
      ),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
    return {
      workSteps: [step],
      finalResponseMd: resolved.finalResponseMd,
      activeStatusLabel,
      errorMessage: resolved.errorMessage,
      totalToolCalls: toolCalls.length,
      totalDiffs: diffs.length,
    };
  }

  // Case 3: Interleaved chronological mode
  interface RawStep {
    narrationMd?: string;
    toolCalls: ToolCallBlock[];
    thoughts: ThoughtBlock[];
    diffs: DiffBlock[];
  }

  const rawSteps: RawStep[] = [];
  let pendingNarration: string[] = [];
  let currentStep: RawStep | null = null;

  for (const block of blocks) {
    if (block.kind === 'text') {
      if (currentStep) {
        rawSteps.push(currentStep);
        currentStep = null;
      }
      pendingNarration.push(block.text);
    } else if (isStepWorkBlock(block)) {
      if (!currentStep) {
        const narration = pendingNarration.join('\n\n').trim();
        pendingNarration = [];
        currentStep = {
          ...(narration.length > 0 ? { narrationMd: narration } : {}),
          toolCalls: [],
          thoughts: [],
          diffs: [],
        };
      }
      if (block.kind === 'tool_call') currentStep.toolCalls.push(block);
      else if (block.kind === 'thought') currentStep.thoughts.push(block);
      else if (block.kind === 'diff') currentStep.diffs.push(block);
    }
  }

  if (currentStep) {
    rawSteps.push(currentStep);
  }

  const resolved = applyLegacyErrorFallback(
    pendingNarration.join('\n\n').trim(),
    contentMd,
    status,
    errorMessage,
  );
  const finalResponseMd = resolved.finalResponseMd;

  let totalToolCalls = 0;
  let totalDiffs = 0;

  const workSteps: TurnWorkStep[] = rawSteps.map((raw, idx) => {
    totalToolCalls += raw.toolCalls.length;
    totalDiffs += raw.diffs.length;
    const isLast = idx === rawSteps.length - 1;
    const durationMs = sumStepDurationMs(raw.toolCalls);
    return {
      id: `step-${idx}`,
      ...(raw.narrationMd ? { narrationMd: raw.narrationMd } : {}),
      toolCalls: raw.toolCalls,
      thoughts: raw.thoughts,
      diffs: raw.diffs,
      summaryLabel: buildStepSummaryLabel(raw.toolCalls, raw.thoughts, raw.diffs),
      status: computeStepStatus(
        raw.toolCalls,
        raw.thoughts,
        status,
        isLast && finalResponseMd.length === 0,
      ),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  });

  return {
    workSteps,
    finalResponseMd,
    activeStatusLabel,
    errorMessage: resolved.errorMessage,
    totalToolCalls,
    totalDiffs,
  };
}

/**
 * Computes which work steps are visible vs folded for a given turn state and surface mode.
 */
export function computeVisibleWorkSteps(params: {
  workSteps: readonly TurnWorkStep[];
  status: MessageStatus;
  compact: boolean;
  showAllSteps: boolean;
  compactExpanded: boolean;
}): {
  compactCollapsed: boolean;
  foldedCount: number;
  visibleSteps: readonly TurnWorkStep[];
} {
  const { workSteps, status, compact, showAllSteps, compactExpanded } = params;

  if (compact && status !== 'streaming' && workSteps.length > 0 && !compactExpanded) {
    return {
      compactCollapsed: true,
      foldedCount: 0,
      visibleSteps: [],
    };
  }

  if (
    !compact &&
    status !== 'streaming' &&
    workSteps.length > LONG_TURN_FOLD_THRESHOLD &&
    !showAllSteps
  ) {
    const foldedCount = workSteps.length - LONG_TURN_VISIBLE_TAIL;
    return {
      compactCollapsed: false,
      foldedCount,
      visibleSteps: workSteps.slice(foldedCount),
    };
  }

  return {
    compactCollapsed: false,
    foldedCount: 0,
    visibleSteps: workSteps,
  };
}
