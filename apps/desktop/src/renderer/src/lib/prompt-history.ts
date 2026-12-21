import type { CodeMessage, Message } from '@singularity/contracts';

export interface PromptHistoryState {
  /** Index into `entries` (0 = oldest, entries.length - 1 = most recent), or null when editing live draft. */
  index: number | null;
  /** Draft text captured before entering history navigation. */
  draft: string;
}

export interface PromptHistoryStepResult {
  handled: boolean;
  nextState: PromptHistoryState;
  nextText: string;
  nextCursorPos: number;
}

export function createPromptHistoryState(): PromptHistoryState {
  return { index: null, draft: '' };
}

/**
 * Extracts non-empty human prompts from a conversation's canonical message list
 * (ordered oldest -> newest), collapsing consecutive identical entries so
 * Up/Down stepping always lands on a distinct prompt.
 */
function collapsePromptHistory(texts: readonly string[]): string[] {
  const entries: string[] = [];
  for (const raw of texts) {
    const text = raw.trim();
    if (!text) continue;
    if (entries.length === 0 || entries[entries.length - 1] !== text) {
      entries.push(text);
    }
  }
  return entries;
}

/**
 * Extracts non-empty human prompts from a conversation's canonical message list
 * (ordered oldest -> newest), collapsing consecutive identical entries so
 * Up/Down stepping always lands on a distinct prompt.
 */
export function extractPromptHistory(messages: readonly Message[]): string[] {
  return collapsePromptHistory(
    messages.filter((msg) => msg.actor.kind === 'human').map((msg) => msg.contentMd),
  );
}

/**
 * Extracts non-empty human prompts from a Code Session transcript
 * (ordered oldest -> newest), collapsing consecutive identical entries.
 */
export function extractCodePromptHistory(messages: readonly CodeMessage[]): string[] {
  return collapsePromptHistory(
    messages.filter((msg) => msg.authorKind === 'human').map((msg) => msg.contentMd),
  );
}

export function isCaretOnFirstLine(text: string, selectionStart: number): boolean {
  const pos = Math.max(0, Math.min(selectionStart, text.length));
  return !text.slice(0, pos).includes('\n');
}

export function isCaretOnLastLine(text: string, selectionEnd: number): boolean {
  const pos = Math.max(0, Math.min(selectionEnd, text.length));
  return !text.slice(pos).includes('\n');
}

/**
 * Pure Up/Down arrow history navigation step for a multiline composer textarea.
 * Only intercepts ArrowUp on the first line (with no active selection) and ArrowDown
 * on the last line while already browsing history, preserving any in-progress draft.
 */
export function stepPromptHistory(params: {
  direction: 'up' | 'down';
  entries: readonly string[];
  state: PromptHistoryState;
  currentText: string;
  selectionStart: number;
  selectionEnd: number;
}): PromptHistoryStepResult {
  const { direction, entries, state, currentText, selectionStart, selectionEnd } = params;
  const noop: PromptHistoryStepResult = {
    handled: false,
    nextState: state,
    nextText: currentText,
    nextCursorPos: selectionStart,
  };

  if (selectionStart !== selectionEnd || entries.length === 0) {
    return noop;
  }

  if (direction === 'up') {
    if (!isCaretOnFirstLine(currentText, selectionStart)) {
      return noop;
    }
    if (state.index === null) {
      const nextIndex = entries.length - 1;
      const entry = entries[nextIndex]!;
      return {
        handled: true,
        nextState: { index: nextIndex, draft: currentText },
        nextText: entry,
        nextCursorPos: entry.includes('\n') ? 0 : entry.length,
      };
    }
    const nextIndex = Math.max(0, Math.min(state.index - 1, entries.length - 1));
    const entry = entries[nextIndex]!;
    return {
      handled: true,
      nextState: { index: nextIndex, draft: state.draft },
      nextText: entry,
      nextCursorPos: entry.includes('\n') ? 0 : entry.length,
    };
  }

  // direction === 'down'
  if (state.index === null) {
    return noop;
  }
  if (!isCaretOnLastLine(currentText, selectionEnd)) {
    return noop;
  }

  if (state.index < entries.length - 1) {
    const nextIndex = state.index + 1;
    const entry = entries[nextIndex]!;
    return {
      handled: true,
      nextState: { index: nextIndex, draft: state.draft },
      nextText: entry,
      nextCursorPos: entry.length,
    };
  }

  return {
    handled: true,
    nextState: createPromptHistoryState(),
    nextText: state.draft,
    nextCursorPos: state.draft.length,
  };
}
