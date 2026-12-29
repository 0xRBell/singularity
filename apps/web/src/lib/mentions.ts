import type { BotAvatar } from '@singularity/contracts';

export interface MentionTriggerMatch {
  query: string;
  startIndex: number;
  endIndex: number;
}

export interface ComposerBotRef {
  id: string;
  slug: string;
  name: string;
  description: string;
  avatar?: BotAvatar | null;
}

export interface MentionPlainSegment {
  kind: 'text';
  text: string;
}

export interface MentionBotSegment {
  kind: 'mention';
  /** Exact substring from the text, including the leading `@`. */
  text: string;
  handle: string;
  bot: ComposerBotRef | null;
  isAll: boolean;
  start: number;
  end: number;
}

export type MentionTextSegment = MentionPlainSegment | MentionBotSegment;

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

const COMMITTED_MENTION_RE = /(^|[\s([{"'])(@([a-zA-Z0-9_-]+))(?=$|[^a-zA-Z0-9_./-])/g;

/**
 * Splits text into plain runs and committed `@bot` (or `@all`) mentions matching
 * known Workspace Bots. Skips emails (`alice@bot.io`), domains (`@bot.com`),
 * scoped npm packages (`@types/node`), unknown handles, and any active
 * autocomplete range (`excludeStart..excludeEnd`).
 */
export function segmentBotMentions(
  text: string,
  bots: readonly ComposerBotRef[],
  options?: {
    allowAll?: boolean;
    excludeStart?: number | null;
    excludeEnd?: number | null;
  },
): MentionTextSegment[] {
  if (!text) return [];

  const bySlug = new Map<string, ComposerBotRef>();
  for (const bot of bots) {
    const slug = bot.slug.trim().toLowerCase();
    if (slug.length > 0) bySlug.set(slug, bot);
  }
  const allowAll = Boolean(options?.allowAll);
  if (bySlug.size === 0 && !allowAll) {
    return [{ kind: 'text', text }];
  }

  const excludeStart = options?.excludeStart;
  const excludeEnd = options?.excludeEnd;
  const hasExclude = excludeStart != null && excludeEnd != null;

  const matches: MentionBotSegment[] = [];
  for (const match of text.matchAll(COMMITTED_MENTION_RE)) {
    const prefix = match[1] ?? '';
    const token = match[2] ?? '';
    const rawHandle = (match[3] ?? '').toLowerCase();
    const isAll = allowAll && rawHandle === 'all';
    const bot = isAll ? null : (bySlug.get(rawHandle) ?? null);
    if (!isAll && !bot) continue;

    const start = (match.index ?? 0) + prefix.length;
    const end = start + token.length;
    if (hasExclude && start < excludeEnd && end > excludeStart) continue;

    matches.push({
      kind: 'mention',
      text: token,
      handle: isAll ? 'all' : bot!.slug,
      bot,
      isAll,
      start,
      end,
    });
  }

  if (matches.length === 0) {
    return [{ kind: 'text', text }];
  }

  const segments: MentionTextSegment[] = [];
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

/** Hit-tests a caret offset against committed `@mention` segments. */
export function mentionSegmentAtOffset(
  segments: readonly MentionTextSegment[],
  offset: number,
): MentionBotSegment | null {
  for (const segment of segments) {
    if (segment.kind === 'mention' && offset >= segment.start && offset <= segment.end) {
      return segment;
    }
  }
  return null;
}
