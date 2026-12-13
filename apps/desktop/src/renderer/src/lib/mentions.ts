export interface MentionTriggerMatch {
  query: string;
  startIndex: number;
  endIndex: number;
}

/**
 * Detects an active `@query` mention token immediately before `cursorPos`
 * when preceded by start-of-string or whitespace/punctuation (never email prefixes).
 */
export function findMentionTrigger(
  text: string,
  cursorPos: number,
): MentionTriggerMatch | null {
  const clamped = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, clamped);
  const match = before.match(/(?:^|[\s([{"'])@([a-zA-Z0-9_-]*)$/);
  if (!match) return null;

  const query = match[1] ?? '';
  const atIndex = before.lastIndexOf('@');
  if (atIndex < 0) return null;

  return {
    query: query.toLowerCase(),
    startIndex: atIndex,
    endIndex: clamped,
  };
}

/**
 * Replaces the active `@query` range with `@handle ` and returns the new text and cursor index.
 */
export function applyMentionSelection(
  text: string,
  match: MentionTriggerMatch,
  handle: string,
): { text: string; cursorPos: number } {
  const inserted = `@${handle} `;
  const nextText = text.slice(0, match.startIndex) + inserted + text.slice(match.endIndex);
  return {
    text: nextText,
    cursorPos: match.startIndex + inserted.length,
  };
}
