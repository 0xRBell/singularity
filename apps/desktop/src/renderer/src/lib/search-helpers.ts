export interface SnippetSegment {
  text: string;
  highlight: boolean;
}

/**
 * Parses an FTS5 snippet delimited with `[[` and `]]` into plain text segments
 * so Svelte can render highlights safely without `{@html}`.
 */
export function parseSearchSnippet(snippet: string): SnippetSegment[] {
  if (!snippet) return [];
  const segments: SnippetSegment[] = [];
  const regex = /\[\[([\s\S]*?)\]\]/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(snippet)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        text: snippet.slice(lastIndex, match.index),
        highlight: false,
      });
    }
    const inner = match[1] ?? '';
    if (inner.length > 0) {
      segments.push({
        text: inner,
        highlight: true,
      });
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < snippet.length) {
    segments.push({
      text: snippet.slice(lastIndex),
      highlight: false,
    });
  }

  return segments;
}

export interface QuickJumpTarget {
  slot: number; // 1..9
  kind: 'approvals' | 'channel' | 'bot';
  id: string;
  label: string;
}

/**
 * Computes deterministic Cmd+1..9 quick-jump targets matching Left Rail order:
 * Slot 1 = Approvals Inbox, followed by Channels, then Bots (Direct Chats).
 */
export function buildQuickJumpTargets(params: {
  channels: Array<{ id: string; title: string }>;
  bots: Array<{ id: string; name: string; slug: string }>;
}): QuickJumpTarget[] {
  const targets: QuickJumpTarget[] = [
    { slot: 1, kind: 'approvals', id: 'approvals', label: 'Approvals Inbox' },
  ];

  for (const ch of params.channels) {
    if (targets.length >= 9) break;
    targets.push({
      slot: targets.length + 1,
      kind: 'channel',
      id: ch.id,
      label: `#${ch.title}`,
    });
  }

  for (const bot of params.bots) {
    if (targets.length >= 9) break;
    targets.push({
      slot: targets.length + 1,
      kind: 'bot',
      id: bot.id,
      label: bot.name,
    });
  }

  return targets;
}
