export interface SkillTriggerMatch {
  query: string;
  startIndex: number;
  endIndex: number;
}

/**
 * Detects an active `/query` skill token immediately before `cursorPos`
 * when preceded by start-of-string or whitespace (never inside URLs or file paths like `foo/bar`).
 */
export function findSkillTrigger(text: string, cursorPos: number): SkillTriggerMatch | null {
  const clamped = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, clamped);
  const match = before.match(/(?:^|\s)\/([a-zA-Z0-9._-]*)$/);
  if (!match) return null;

  const query = match[1] ?? '';
  const slashIndex = before.lastIndexOf('/');
  if (slashIndex < 0) return null;

  return {
    query: query.toLowerCase(),
    startIndex: slashIndex,
    endIndex: clamped,
  };
}

/**
 * Replaces the active `/query` range with `/skillName ` and returns the new text and cursor index.
 */
export function applySkillSelection(
  text: string,
  match: SkillTriggerMatch,
  skillName: string,
): { text: string; cursorPos: number } {
  const inserted = `/${skillName} `;
  const nextText = text.slice(0, match.startIndex) + inserted + text.slice(match.endIndex);
  return {
    text: nextText,
    cursorPos: match.startIndex + inserted.length,
  };
}
