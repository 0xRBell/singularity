import { closeTabInList } from './workbench-state';

export const THREAD_TAB_CAP = 6;

export interface ThreadWorkingSet {
  openThreadIds: string[];
  activeThreadId: string | null;
}

export function emptyThreadWorkingSet(): ThreadWorkingSet {
  return { openThreadIds: [], activeThreadId: null };
}

function cloneThreadWorkingSet(set: ThreadWorkingSet | undefined): ThreadWorkingSet {
  if (!set) return emptyThreadWorkingSet();
  return {
    openThreadIds: [...set.openThreadIds],
    activeThreadId: set.activeThreadId,
  };
}

export function openThreadInSet(
  set: ThreadWorkingSet,
  threadId: string,
  cap = THREAD_TAB_CAP,
): { next: ThreadWorkingSet; opened: boolean; reason?: 'cap' } {
  const current = cloneThreadWorkingSet(set);
  if (!threadId) {
    return { next: current, opened: false };
  }
  if (current.openThreadIds.includes(threadId)) {
    return {
      next: { openThreadIds: current.openThreadIds, activeThreadId: threadId },
      opened: true,
    };
  }
  if (current.openThreadIds.length >= cap) {
    return { next: current, opened: false, reason: 'cap' };
  }
  return {
    next: {
      openThreadIds: [...current.openThreadIds, threadId],
      activeThreadId: threadId,
    },
    opened: true,
  };
}

export function activateThreadInSet(set: ThreadWorkingSet, threadId: string): ThreadWorkingSet {
  const current = cloneThreadWorkingSet(set);
  if (!threadId || !current.openThreadIds.includes(threadId)) return current;
  return { openThreadIds: current.openThreadIds, activeThreadId: threadId };
}

export function closeThreadInSet(set: ThreadWorkingSet, threadId: string): ThreadWorkingSet {
  const current = cloneThreadWorkingSet(set);
  const { nextTabs, nextActiveSessionId } = closeTabInList(
    current.openThreadIds,
    threadId,
    current.activeThreadId,
  );
  return {
    openThreadIds: nextTabs,
    activeThreadId: nextActiveSessionId,
  };
}

export function pruneThreadWorkingSets(
  sets: Record<string, ThreadWorkingSet>,
  validThreadIds: ReadonlySet<string>,
  validParentIds: ReadonlySet<string>,
): Record<string, ThreadWorkingSet> {
  const next: Record<string, ThreadWorkingSet> = {};
  for (const [parentId, set] of Object.entries(sets)) {
    if (!validParentIds.has(parentId)) continue;
    const openThreadIds = set.openThreadIds.filter((id) => validThreadIds.has(id));
    if (openThreadIds.length === 0) continue;
    const activeThreadId =
      set.activeThreadId && openThreadIds.includes(set.activeThreadId)
        ? set.activeThreadId
        : (openThreadIds[0] ?? null);
    next[parentId] = { openThreadIds, activeThreadId };
  }
  return next;
}

export function writeThreadWorkingSet(
  sets: Record<string, ThreadWorkingSet>,
  parentId: string,
  set: ThreadWorkingSet,
): Record<string, ThreadWorkingSet> {
  const next = { ...sets };
  if (!parentId || set.openThreadIds.length === 0) {
    delete next[parentId];
    return next;
  }
  next[parentId] = cloneThreadWorkingSet(set);
  return next;
}

export function findParentIdForThread(
  sets: Record<string, ThreadWorkingSet>,
  threadId: string,
): string | null {
  if (!threadId) return null;
  for (const [parentId, set] of Object.entries(sets)) {
    if (set.openThreadIds.includes(threadId)) return parentId;
  }
  return null;
}
