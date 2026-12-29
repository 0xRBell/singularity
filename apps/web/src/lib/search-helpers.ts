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

export interface ProjectLike {
  id: string;
  name: string;
  rootPath: string;
  defaultBranch: string;
}

export interface CodeSessionLike {
  id: string;
  title: string;
  slug: string;
  status: 'active' | 'archived';
  mounts: Array<{ worktree: { projectId: string } }>;
}

export function buildProjectSearchHits(
  projects: ProjectLike[],
  query: string,
  limit = 6,
): Array<{ id: string; name: string; rootPath: string; defaultBranch: string }> {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? projects.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.rootPath.toLowerCase().includes(q) ||
          p.defaultBranch.toLowerCase().includes(q),
      )
    : projects;
  return filtered.slice(0, limit).map((p) => ({
    id: p.id,
    name: p.name,
    rootPath: p.rootPath,
    defaultBranch: p.defaultBranch,
  }));
}

export function buildCodeSessionSearchHits(
  sessions: CodeSessionLike[],
  query: string,
  limit = 6,
): Array<{
  id: string;
  title: string;
  slug: string;
  status: 'active' | 'archived';
  projectIds: string[];
}> {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? sessions.filter(
        (s) => s.title.toLowerCase().includes(q) || s.slug.toLowerCase().includes(q),
      )
    : sessions.filter((s) => s.status === 'active');
  return filtered.slice(0, limit).map((s) => ({
    id: s.id,
    title: s.title,
    slug: s.slug,
    status: s.status,
    projectIds: Array.from(new Set(s.mounts.map((m) => m.worktree.projectId))),
  }));
}

export function resolveProjectJumpTarget(
  projectId: string,
  sessions: CodeSessionLike[],
): { kind: 'session'; codeSessionId: string; projectId: string } | { kind: 'new_session'; projectId: string } {
  const active = sessions.find(
    (s) => s.status === 'active' && s.mounts.some((m) => m.worktree.projectId === projectId),
  );
  if (active) {
    return { kind: 'session', codeSessionId: active.id, projectId };
  }
  const anySession = sessions.find((s) =>
    s.mounts.some((m) => m.worktree.projectId === projectId),
  );
  if (anySession) {
    return { kind: 'session', codeSessionId: anySession.id, projectId };
  }
  return { kind: 'new_session', projectId };
}
