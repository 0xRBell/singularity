import type { MessageBlock } from './conversations.js';

/**
 * Appends a streamed text delta to the chronological block list.
 * Merges into the trailing `'text'` block when consecutive, or starts a new
 * `'text'` block whenever a non-text activity block intervened.
 */
export function appendTextBlock(
  blocks: readonly MessageBlock[],
  delta: string,
): MessageBlock[] {
  if (!delta) return [...blocks];
  const last = blocks[blocks.length - 1];
  if (last && last.kind === 'text') {
    return [...blocks.slice(0, -1), { kind: 'text', text: last.text + delta }];
  }
  return [...blocks, { kind: 'text', text: delta }];
}

/**
 * Transitions any in-flight (`status === 'running'`) tool calls or delegations
 * and any in-flight (`status === 'in_progress'`) plan steps to the terminal
 * status so completed/interrupted/failed turns never retain orphaned active
 * indicators.
 */
export function finalizeInFlightBlocks(
  blocks: readonly MessageBlock[],
  terminal: 'cancelled' | 'failed',
): MessageBlock[] {
  let changed = false;
  const next = blocks.map((block): MessageBlock => {
    if (block.kind === 'tool_call' && block.status === 'running') {
      changed = true;
      return { ...block, status: terminal };
    }
    if (block.kind === 'compaction' && block.status === 'running') {
      changed = true;
      return {
        ...block,
        status: terminal === 'failed' ? 'failed' : 'cancelled',
      };
    }
    if (block.kind === 'plan') {
      if (block.steps.some((step) => step.status === 'in_progress')) {
        changed = true;
        const nextStatus = terminal === 'failed' ? 'failed' : 'pending';
        return {
          ...block,
          steps: block.steps.map((step) =>
            step.status === 'in_progress' ? { ...step, status: nextStatus } : { ...step },
          ),
        };
      }
    }
    if (block.kind === 'delegation') {
      let delegationChanged = false;
      let nextStatus = block.status;
      if (nextStatus === 'running') {
        nextStatus = 'failed';
        delegationChanged = true;
      }
      let nextToolCalls = block.toolCalls;
      if (block.toolCalls?.some((tc) => tc.status === 'running')) {
        nextToolCalls = block.toolCalls.map((tc) =>
          tc.status === 'running' ? { ...tc, status: terminal } : tc,
        );
        delegationChanged = true;
      }
      if (delegationChanged) {
        changed = true;
        return {
          ...block,
          status: nextStatus,
          ...(nextToolCalls ? { toolCalls: nextToolCalls } : {}),
        };
      }
    }
    return block;
  });
  return changed ? next : [...blocks];
}

export function upsertCompactionBlock(
  blocks: MessageBlock[],
  next: Extract<MessageBlock, { kind: 'compaction' }>,
): MessageBlock {
  const existingIdx = [...blocks]
    .map((block, idx) => ({ block, idx }))
    .reverse()
    .find(({ block }) => block.kind === 'compaction')?.idx;
  if (existingIdx !== undefined) {
    blocks[existingIdx] = next;
  } else {
    blocks.push(next);
  }
  return { ...next };
}

/**
 * Removes trailing `{ kind: 'error' }` blocks (used when resuming a failed turn).
 */
export function stripTrailingErrorBlocks(
  blocks: readonly MessageBlock[],
): MessageBlock[] {
  let end = blocks.length;
  while (end > 0 && blocks[end - 1]?.kind === 'error') {
    end -= 1;
  }
  return blocks.slice(0, end);
}

function isWorkBlock(block: MessageBlock): boolean {
  return (
    block.kind === 'tool_call' ||
    block.kind === 'thought' ||
    block.kind === 'diff' ||
    block.kind === 'delegation' ||
    block.kind === 'compaction'
  );
}

/**
 * Extracts the final response markdown for the `Copy` action:
 * returns the trailing `'text'` block(s) after the last work block
 * (`tool_call`, `thought`, `diff`, `delegation`), falling back to
 * `fallbackContentMd` when no work blocks or no trailing text exist.
 */
export function extractFinalResponseMd(
  blocks: readonly MessageBlock[],
  fallbackContentMd: string,
): string {
  let lastWorkIdx = -1;
  for (let i = 0; i < blocks.length; i += 1) {
    if (isWorkBlock(blocks[i]!)) {
      lastWorkIdx = i;
    }
  }
  if (lastWorkIdx === -1) {
    return fallbackContentMd;
  }
  const trailingText = blocks
    .slice(lastWorkIdx + 1)
    .filter((b): b is Extract<MessageBlock, { kind: 'text' }> => b.kind === 'text')
    .map((b) => b.text)
    .join('\n\n')
    .trim();
  return trailingText.length > 0 ? trailingText : fallbackContentMd;
}
