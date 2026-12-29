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

export interface ComposerSkillRef {
  name: string;
  description: string;
}

export interface ComposerTextSegment {
  kind: 'text';
  text: string;
}

export interface ComposerSkillSegment {
  kind: 'skill';
  /** Exact substring from the composer, including the leading slash. */
  text: string;
  name: string;
  description: string;
  start: number;
  end: number;
}

export type ComposerSegment = ComposerTextSegment | ComposerSkillSegment;

const COMMITTED_SKILL_RE = /(^|\s)(\/[a-zA-Z0-9._-]+)(?=\s|$)/g;

/**
 * Splits composer text into plain runs and committed Skill tokens.
 * A token counts once it exactly matches an enabled Skill and is bounded by
 * whitespace (or the ends of the string). The active autocomplete range is
 * left as plain text so a Skill still being typed stays editable.
 */
export function segmentComposerSkills(
  text: string,
  skills: readonly ComposerSkillRef[],
  options?: { excludeStart?: number | null; excludeEnd?: number | null },
): ComposerSegment[] {
  const byName = new Map<string, ComposerSkillRef>();
  for (const skill of skills) {
    const name = skill.name.trim().toLowerCase();
    if (name.length > 0) byName.set(name, skill);
  }

  const excludeStart = options?.excludeStart;
  const excludeEnd = options?.excludeEnd;
  const hasExclude = excludeStart != null && excludeEnd != null;

  const matches: ComposerSkillSegment[] = [];
  for (const match of text.matchAll(COMMITTED_SKILL_RE)) {
    const prefix = match[1] ?? '';
    const token = match[2] ?? '';
    const skill = byName.get(token.slice(1).toLowerCase());
    if (!skill) continue;
    const start = (match.index ?? 0) + prefix.length;
    const end = start + token.length;
    if (hasExclude && start < excludeEnd && end > excludeStart) continue;
    matches.push({
      kind: 'skill',
      text: token,
      name: skill.name,
      description: skill.description,
      start,
      end,
    });
  }

  if (matches.length === 0) {
    return text.length > 0 ? [{ kind: 'text', text }] : [];
  }

  const segments: ComposerSegment[] = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.start > cursor) {
      segments.push({ kind: 'text', text: text.slice(cursor, match.start) });
    }
    segments.push(match);
    cursor = match.end;
  }
  if (cursor < text.length) {
    segments.push({ kind: 'text', text: text.slice(cursor) });
  }
  return segments;
}

/** Hit-tests a caret offset, including the boundary just after the token. */
export function skillSegmentAtOffset(
  segments: readonly ComposerSegment[],
  offset: number,
): ComposerSkillSegment | null {
  for (const segment of segments) {
    if (segment.kind === 'skill' && offset >= segment.start && offset <= segment.end) {
      return segment;
    }
  }
  return null;
}
