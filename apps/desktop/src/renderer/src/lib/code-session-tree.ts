import {
  selectParentPrimaryPullRequest,
  type CodeSessionSummary,
  type PullRequestBinding,
  type SpawnChildSpec,
} from '@singularity/contracts';

export interface CodeSessionRailRow {
  session: CodeSessionSummary;
  depth: number;
  childCount: number;
  expanded: boolean;
  parentBadge: string | null;
}

export function childrenOf(
  sessions: readonly CodeSessionSummary[],
  parentId: string,
  status?: CodeSessionSummary['status'],
): CodeSessionSummary[] {
  return sessions
    .filter(
      (session) =>
        session.parentCodeSessionId === parentId && (status ? session.status === status : true),
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function descendantSessions(
  sessions: readonly CodeSessionSummary[],
  rootId: string,
): CodeSessionSummary[] {
  const out: CodeSessionSummary[] = [];
  const walk = (parentId: string) => {
    for (const child of childrenOf(sessions, parentId)) {
      out.push(child);
      walk(child.id);
    }
  };
  walk(rootId);
  return out;
}

export function hasLiveDescendantTurn(
  sessions: readonly CodeSessionSummary[],
  rootId: string,
): boolean {
  return descendantSessions(sessions, rootId).some(
    (session) =>
      session.status === 'active' &&
      (session.runtimeState === 'running' || session.runtimeState === 'waiting_approval'),
  );
}

export function descendantSignal(
  sessions: readonly CodeSessionSummary[],
  rootId: string,
): { count: number; running: number } {
  const descendants = descendantSessions(sessions, rootId).filter(
    (session) => session.status === 'active',
  );
  return {
    count: descendants.length,
    running: descendants.filter(
      (session) =>
        session.runtimeState === 'running' || session.runtimeState === 'waiting_approval',
    ).length,
  };
}

function pullRequestKey(binding: PullRequestBinding): string {
  return `${binding.host.toLowerCase()}/${binding.owner.toLowerCase()}/${binding.repo.toLowerCase()}#${binding.number}`;
}

export function treePullRequestBindings(
  session: CodeSessionSummary,
  sessions: readonly CodeSessionSummary[],
): PullRequestBinding[] {
  const seen = new Set<string>();
  const out: PullRequestBinding[] = [];
  const push = (binding: PullRequestBinding) => {
    const key = pullRequestKey(binding);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(binding);
  };
  for (const binding of session.pullRequestBindings ?? []) push(binding);
  for (const child of descendantSessions(sessions, session.id)) {
    for (const binding of child.pullRequestBindings ?? []) push(binding);
  }
  return out;
}

export function parentGlancePullRequest(
  session: CodeSessionSummary,
  sessions: readonly CodeSessionSummary[],
): PullRequestBinding | null {
  const descendants = descendantSessions(sessions, session.id);
  if (descendants.length === 0) return session.primaryPullRequest ?? null;
  const descendantBindings = descendants.flatMap((child) => child.pullRequestBindings ?? []);
  const defaultHead =
    session.mounts.find((mount) => mount.worktree.origin === 'managed')?.worktree.branch ??
    session.mounts[0]?.worktree.branch ??
    null;
  return selectParentPrimaryPullRequest(
    session.pullRequestBindings ?? [],
    session.pinnedPullRequest,
    defaultHead,
    descendantBindings,
  );
}

function sessionMountedOnProject(session: CodeSessionSummary, projectId: string): boolean {
  return session.mounts.some((mount) => mount.worktree.projectId === projectId);
}

export function flattenCodeSessionRail(
  sessions: readonly CodeSessionSummary[],
  opts: {
    projectId: string;
    archived: boolean;
    expandedIds: ReadonlySet<string>;
  },
): CodeSessionRailRow[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const status = opts.archived ? 'archived' : 'active';
  const inProject = sessions.filter(
    (session) => session.status === status && sessionMountedOnProject(session, opts.projectId),
  );

  const isTopLevel = (session: CodeSessionSummary): boolean => {
    if (!session.parentCodeSessionId) return true;
    const parent = byId.get(session.parentCodeSessionId);
    if (!parent) return true;
    if (!opts.archived && parent.status === 'archived') return true;
    if (opts.archived && parent.status === 'active') return true;
    return parent.status !== status || !sessionMountedOnProject(parent, opts.projectId);
  };

  const rows: CodeSessionRailRow[] = [];
  const walk = (session: CodeSessionSummary, depth: number) => {
    const kids = childrenOf(sessions, session.id, status).filter((child) =>
      sessionMountedOnProject(child, opts.projectId),
    );
    const expanded = kids.length > 0 && opts.expandedIds.has(session.id);
    const parent =
      session.parentCodeSessionId != null ? byId.get(session.parentCodeSessionId) : undefined;
    const parentBadge =
      !opts.archived && parent?.status === 'archived' ? parent.title : null;
    rows.push({
      session,
      depth,
      childCount: kids.length,
      expanded,
      parentBadge,
    });
    if (expanded) {
      for (const child of kids) walk(child, depth + 1);
    }
  };

  for (const session of inProject.filter(isTopLevel).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    walk(session, 0);
  }
  return rows;
}

export function counterpartJumpTarget(
  message: { codeSessionId: string; counterpartCodeSessionId: string | null },
  viewingSessionId: string,
): string | null {
  if (!message.counterpartCodeSessionId) return null;
  if (message.codeSessionId === viewingSessionId) return message.counterpartCodeSessionId;
  if (message.counterpartCodeSessionId === viewingSessionId) return message.codeSessionId;
  return message.counterpartCodeSessionId;
}

export function detectSplitOwnsOverlap(children: readonly SpawnChildSpec[]): string[] {
  const owners = new Map<string, string[]>();
  for (const child of children) {
    for (const owned of child.brief.owns) {
      const key = owned.trim();
      if (!key) continue;
      const list = owners.get(key) ?? [];
      list.push(child.title);
      owners.set(key, list);
    }
  }
  return [...owners.entries()]
    .filter(([, titles]) => titles.length > 1)
    .map(([path, titles]) => `${path} is owned by ${titles.join(', ')}`);
}

export function parseSplitChildren(payload: Record<string, unknown> | undefined): SpawnChildSpec[] {
  const raw = payload?.children;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is SpawnChildSpec => {
    if (!item || typeof item !== 'object') return false;
    const child = item as Partial<SpawnChildSpec>;
    return typeof child.title === 'string' && Boolean(child.brief);
  });
}

export function clampCodeSpawnPause(value: number): number {
  if (!Number.isFinite(value)) return 8;
  return Math.min(100, Math.max(1, Math.round(value)));
}

export function splitBriefLines(value: string): string[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export interface ManualChildForm {
  title: string;
  goal: string;
  owns: string;
  constraints: string;
  acceptanceCheck: string;
  sharedDecisions: string;
  projectId: string;
  baseBranch: string;
  providerProfileId: string;
  model: string;
  effort: string;
}

export function buildManualChildSpec(form: ManualChildForm): SpawnChildSpec {
  const projectId = form.projectId.trim();
  const baseBranch = form.baseBranch.trim();
  const providerProfileId = form.providerProfileId.trim();
  const model = form.model.trim();
  const effort = form.effort.trim();
  return {
    title: form.title.trim(),
    ...(projectId ? { projectId } : {}),
    ...(baseBranch ? { baseBranch } : {}),
    ...(providerProfileId ? { providerProfileId } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    brief: {
      goal: form.goal.trim(),
      owns: splitBriefLines(form.owns),
      constraints: splitBriefLines(form.constraints),
      acceptanceCheck: form.acceptanceCheck.trim(),
      sharedDecisions: splitBriefLines(form.sharedDecisions),
      ...(projectId ? { projectId } : {}),
      ...(baseBranch ? { baseBranch } : {}),
    },
  };
}

export function editedSplitPayload(children: readonly SpawnChildSpec[]): {
  children: SpawnChildSpec[];
} {
  return {
    children: children.map((child) => ({
      ...child,
      title: child.title.trim(),
      brief: {
        ...child.brief,
        goal: child.brief.goal.trim(),
        owns: child.brief.owns.map((item) => item.trim()).filter(Boolean),
        constraints: child.brief.constraints.map((item) => item.trim()).filter(Boolean),
        acceptanceCheck: child.brief.acceptanceCheck.trim(),
        sharedDecisions: child.brief.sharedDecisions.map((item) => item.trim()).filter(Boolean),
      },
    })),
  };
}

export function counterpartRowLabel(
  message: { codeSessionId: string; counterpartCodeSessionId: string | null },
  viewingSessionId: string,
  counterpartTitle: string | null,
): string {
  const direction = message.codeSessionId === viewingSessionId ? 'To' : 'From';
  return `${direction} ${counterpartTitle ?? 'counterpart'}`;
}
