import {
  appendTextBlock,
  finalizeInFlightBlocks,
  type AgentRun,
  type AgentRunUpdatedPayload,
  type Approval,
  type ApprovalCreatedPayload,
  type ApprovalResolvedPayload,
  type CodeMessage,
  type CodeSession,
  type CodeSessionArchivedPayload,
  type CodeSessionChecklistUpdatedPayload,
  type CodeSessionCreatedPayload,
  type CodeSessionDeletedPayload,
  type CodeSessionHandoffPayload,
  type CodeSessionLastTurnStatus,
  type CodeSessionMessageCreatedPayload,
  type CodeSessionPrStatusResponse,
  type CodeSessionPullRequestsUpdatedPayload,
  type CodeSessionReopenedPayload,
  type CodeSessionRuntimeState,
  type CodeSessionSummary,
  type CodeSessionTurnBlockPayload,
  type CodeSessionTurnCompletedPayload,
  type CodeSessionTurnDeltaPayload,
  type CodeSessionTurnFailedPayload,
  type CodeSessionTurnInterruptedPayload,
  type CodeSessionTurnStartedPayload,
  type CodeSessionUpdatedPayload,
  type CodeSessionChildSpawnedPayload,
  type CodeSessionChildrenStoppedPayload,
  type CodeSessionCounterpartMessagePayload,
  type DirtyWorktreeInfo,
  type MessageBlock,
  type ProjectCreatedPayload,
  type ProjectDeletedPayload,
  type ProjectWithWorktrees,
  type PullRequestStatus,
  type WsEventEnvelope,
} from '@singularity/contracts';
import { DaemonApiError } from '../api/client';
import { appendDeltaToContentMd, mergeMessageBlock } from './conversation-events';

export interface CodeSessionStreamingState {
  messageId: string;
  turnId: string;
  contentMd: string;
  blocks: MessageBlock[];
  startedAt?: string;
}

export interface CodeSessionEventState {
  projects: ProjectWithWorktrees[];
  sessions: CodeSessionSummary[];
  messagesBySession: Record<string, CodeMessage[]>;
  streamingBySession: Record<string, CodeSessionStreamingState | null>;
  prStatusBySession: Record<string, CodeSessionPrStatusResponse>;
  runsBySession?: Record<string, AgentRun[]>;
}

export interface CodeSessionLockConflict {
  lockedByCodeSessionId: string;
  lockedByTitle: string;
  worktreeId?: string;
}

/**
 * Rule from designs/archive/07-code-sessions.md §1 & §5 and designs/archive/13-unified-workbench-and-autonomous-sdlc.md §2:
 * Never show "Approve Always" on Code Session approvals, project_register, code_split, or code_dispatch approvals.
 * Persistent loosening for Code Sessions is strictly the human code_default -> code_loose toggle.
 */
export function shouldShowApproveAlways(
  approval: Pick<Approval, 'codeSessionId' | 'category'> & { botId?: string | null },
): boolean {
  if (approval.codeSessionId && !approval.botId) return false;
  if (approval.category === 'project_register') return false;
  if (
    approval.category === 'code_dispatch' ||
    approval.category === 'code_split' ||
    approval.category === 'code_spawn_continue'
  ) {
    return false;
  }
  return true;
}

export function extractDirtyWorktrees(err: unknown): DirtyWorktreeInfo[] | null {
  if (!(err instanceof DaemonApiError) || err.status !== 409) return null;
  if (err.code !== 'DIRTY_WORKTREES') return null;
  const raw = err.data?.dirtyWorktrees;
  if (!Array.isArray(raw)) return null;
  return raw as DirtyWorktreeInfo[];
}

export function extractLockConflict(err: unknown): CodeSessionLockConflict | null {
  if (!(err instanceof DaemonApiError) || err.status !== 409) return null;
  const data = err.data;
  if (!data) return null;
  const lockedByCodeSessionId =
    typeof data.lockedByCodeSessionId === 'string' ? data.lockedByCodeSessionId : null;
  const lockedByTitle = typeof data.lockedByTitle === 'string' ? data.lockedByTitle : null;
  if (!lockedByCodeSessionId && !lockedByTitle && err.code !== 'WORKTREE_LOCKED') {
    return null;
  }
  return {
    lockedByCodeSessionId: lockedByCodeSessionId ?? '',
    lockedByTitle: lockedByTitle ?? 'another Code Session',
    ...(typeof data.worktreeId === 'string' ? { worktreeId: data.worktreeId } : {}),
  };
}

export function extractExistingProjectId(err: unknown): string | null {
  if (!(err instanceof DaemonApiError) || err.status !== 409) return null;
  const id = err.data?.existingProjectId;
  return typeof id === 'string' ? id : null;
}

export function upsertProjectInList(
  projects: ProjectWithWorktrees[],
  incoming: ProjectWithWorktrees,
): ProjectWithWorktrees[] {
  const idx = projects.findIndex((p) => p.id === incoming.id);
  if (idx >= 0) {
    return projects.map((p, i) => (i === idx ? incoming : p));
  }
  return [...projects, incoming].sort((a, b) => a.name.localeCompare(b.name));
}

export function sortCodeSessions(sessions: CodeSessionSummary[]): CodeSessionSummary[] {
  return [...sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function upsertCodeSessionInList(
  sessions: CodeSessionSummary[],
  incoming: CodeSessionSummary,
): CodeSessionSummary[] {
  const idx = sessions.findIndex((s) => s.id === incoming.id);
  const next =
    idx >= 0 ? sessions.map((s, i) => (i === idx ? incoming : s)) : [incoming, ...sessions];
  return sortCodeSessions(next);
}

export function upsertCodeMessageInMap(
  map: Record<string, CodeMessage[]>,
  codeSessionId: string,
  incoming: CodeMessage,
): Record<string, CodeMessage[]> {
  const existing = map[codeSessionId] ?? [];
  const idx = existing.findIndex((m) => m.id === incoming.id);
  const next =
    idx >= 0 ? existing.map((m, i) => (i === idx ? incoming : m)) : [...existing, incoming];
  return {
    ...map,
    [codeSessionId]: next,
  };
}

export function upsertAgentRunInMap(
  map: Record<string, AgentRun[]>,
  codeSessionId: string,
  incoming: AgentRun,
): Record<string, AgentRun[]> {
  const existing = map[codeSessionId] ?? [];
  const idx = existing.findIndex((r) => r.id === incoming.id);
  const next =
    idx >= 0 ? existing.map((r, i) => (i === idx ? incoming : r)) : [incoming, ...existing];
  next.sort(
    (a, b) =>
      b.startedAt.localeCompare(a.startedAt) ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      b.id.localeCompare(a.id),
  );
  return {
    ...map,
    [codeSessionId]: next,
  };
}

function messageStatusRank(status: CodeMessage['status']): number {
  return status === 'streaming' ? 0 : 1;
}

function mergeTwoCodeMessages(existing: CodeMessage, fetched: CodeMessage): CodeMessage {
  const existingRank = messageStatusRank(existing.status);
  const fetchedRank = messageStatusRank(fetched.status);
  const base = fetchedRank >= existingRank ? fetched : existing;
  const other = base === fetched ? existing : fetched;

  const contentMd =
    other.contentMd.length > base.contentMd.length ? other.contentMd : base.contentMd;

  const baseIsTerminal = base.status !== 'streaming';
  const otherIsStreaming = other.status === 'streaming';

  let blocks = base.blocks;
  if (baseIsTerminal && otherIsStreaming) {
    if (base.blocks.length === 0 && other.blocks.length > 0) {
      blocks = finalizeInFlightBlocks(
        other.blocks,
        base.status === 'failed' ? 'failed' : 'cancelled',
      );
    }
  } else if (other.blocks.length > base.blocks.length) {
    blocks = other.blocks;
  } else if (other.blocks.length === base.blocks.length && other.blocks.length > 0) {
    if (JSON.stringify(other.blocks).length > JSON.stringify(base.blocks).length) {
      blocks = other.blocks;
    }
  }

  return {
    ...base,
    contentMd,
    blocks,
    turnId: base.turnId ?? other.turnId,
    authorId: base.authorId ?? other.authorId,
    counterpartCodeSessionId: base.counterpartCodeSessionId ?? other.counterpartCodeSessionId,
  };
}

/**
 * Merges fetched messages with any locally cached / WS-delivered messages by id,
 * preserving newer WS messages not yet present in `fetched` and keeping the
 * richer/non-empty status, content, and blocks when both exist.
 */
export function mergeCodeMessages(existing: CodeMessage[], fetched: CodeMessage[]): CodeMessage[] {
  const byId = new Map<string, CodeMessage>();
  for (const msg of existing) {
    byId.set(msg.id, msg);
  }
  for (const msg of fetched) {
    const prev = byId.get(msg.id);
    byId.set(msg.id, prev ? mergeTwoCodeMessages(prev, msg) : msg);
  }
  return Array.from(byId.values()).sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
}

export function pruneDeletedProjectFromState(
  state: CodeSessionEventState,
  projectId: string,
): { state: CodeSessionEventState; prunedSessionIds: string[] } {
  const prunedSessionIds: string[] = [];
  const remainingSessions: CodeSessionSummary[] = [];

  for (const session of state.sessions) {
    const isExclusivelyDeletedProject =
      session.mounts.length > 0 && session.mounts.every((m) => m.worktree.projectId === projectId);
    if (isExclusivelyDeletedProject) {
      prunedSessionIds.push(session.id);
      continue;
    }
    const hasMountInDeletedProject = session.mounts.some((m) => m.worktree.projectId === projectId);
    remainingSessions.push(
      hasMountInDeletedProject
        ? {
            ...session,
            mounts: session.mounts.filter((m) => m.worktree.projectId !== projectId),
          }
        : session,
    );
  }

  let messagesBySession = state.messagesBySession;
  let streamingBySession = state.streamingBySession;
  let prStatusBySession = state.prStatusBySession;
  let runsBySession = state.runsBySession;

  if (prunedSessionIds.length > 0) {
    messagesBySession = { ...state.messagesBySession };
    streamingBySession = { ...state.streamingBySession };
    prStatusBySession = { ...state.prStatusBySession };
    runsBySession = state.runsBySession ? { ...state.runsBySession } : undefined;
    for (const id of prunedSessionIds) {
      delete messagesBySession[id];
      delete streamingBySession[id];
      delete prStatusBySession[id];
      if (runsBySession) delete runsBySession[id];
    }
  }

  return {
    state: {
      projects: state.projects.filter((proj) => proj.id !== projectId),
      sessions: remainingSessions,
      messagesBySession,
      streamingBySession,
      prStatusBySession,
      ...(runsBySession !== undefined ? { runsBySession } : {}),
    },
    prunedSessionIds,
  };
}

function updateCodeMessageInMap(
  map: Record<string, CodeMessage[]>,
  codeSessionId: string,
  messageId: string,
  updater: (msg: CodeMessage) => CodeMessage,
): Record<string, CodeMessage[]> {
  const existing = map[codeSessionId];
  if (!existing) return map;
  const idx = existing.findIndex((m) => m.id === messageId);
  if (idx < 0) return map;
  return {
    ...map,
    [codeSessionId]: existing.map((m, i) => (i === idx ? updater(m) : m)),
  };
}

function updateSessionSummary(
  sessions: CodeSessionSummary[],
  codeSessionId: string,
  updater: (summary: CodeSessionSummary) => CodeSessionSummary,
): CodeSessionSummary[] {
  const idx = sessions.findIndex((s) => s.id === codeSessionId);
  if (idx < 0) return sessions;
  return sortCodeSessions(sessions.map((s, i) => (i === idx ? updater(s) : s)));
}

function mergeCodeSessionPatch(
  existing: CodeSessionSummary | undefined,
  session: CodeSession,
  overrides?: {
    mounts?: CodeSessionSummary['mounts'];
    runtimeState?: CodeSessionRuntimeState;
    lastTurnStatus?: CodeSessionLastTurnStatus | null;
    pendingApprovalCount?: number;
    pullRequestBindings?: CodeSessionSummary['pullRequestBindings'];
    pinnedPullRequest?: CodeSessionSummary['pinnedPullRequest'];
    primaryPullRequest?: CodeSessionSummary['primaryPullRequest'];
    preserveChecklist?: boolean;
  },
): CodeSessionSummary {
  const checklist = overrides?.preserveChecklist
    ? existing
      ? (existing.checklist ?? null)
      : (session.checklist ?? null)
    : (session.checklist ?? existing?.checklist ?? null);

  return {
    ...session,
    checklist,
    mounts: overrides?.mounts ?? existing?.mounts ?? [],
    runtimeState: overrides?.runtimeState ?? existing?.runtimeState ?? 'idle',
    lastTurnStatus:
      overrides?.lastTurnStatus !== undefined
        ? overrides.lastTurnStatus
        : (existing?.lastTurnStatus ?? null),
    pendingApprovalCount: overrides?.pendingApprovalCount ?? existing?.pendingApprovalCount ?? 0,
    pullRequestBindings: overrides?.pullRequestBindings ?? existing?.pullRequestBindings ?? [],
    pinnedPullRequest:
      overrides?.pinnedPullRequest !== undefined
        ? overrides.pinnedPullRequest
        : (existing?.pinnedPullRequest ?? null),
    primaryPullRequest:
      overrides?.primaryPullRequest !== undefined
        ? overrides.primaryPullRequest
        : (existing?.primaryPullRequest ?? null),
  };
}

export function countActiveCodeSessionTurns(sessions: CodeSessionSummary[]): number {
  return sessions.filter(
    (s) => s.runtimeState === 'running' || s.runtimeState === 'waiting_approval',
  ).length;
}

export function filterPendingApprovalsForCodeSession(
  approvals: Approval[],
  codeSessionId: string,
): Approval[] {
  return approvals.filter((a) => a.codeSessionId === codeSessionId && a.status === 'pending');
}

export function applyCodeSessionWsEvent(
  state: CodeSessionEventState,
  event: WsEventEnvelope,
): CodeSessionEventState {
  switch (event.type) {
    case 'project.created': {
      const p = event.payload as ProjectCreatedPayload;
      if (!p?.project) return state;
      const existing = state.projects.find((proj) => proj.id === p.project.id);
      const worktrees = p.primaryWorktree
        ? existing
          ? existing.worktrees.some((w) => w.id === p.primaryWorktree!.id)
            ? existing.worktrees
            : [...existing.worktrees, p.primaryWorktree]
          : [p.primaryWorktree]
        : (existing?.worktrees ?? []);
      return {
        ...state,
        projects: upsertProjectInList(state.projects, { ...p.project, worktrees }),
      };
    }

    case 'project.deleted': {
      const p = event.payload as ProjectDeletedPayload;
      if (!p?.projectId) return state;
      return pruneDeletedProjectFromState(state, p.projectId).state;
    }

    case 'approval.created': {
      const p = event.payload as ApprovalCreatedPayload;
      const approval = p?.approval;
      if (!approval?.codeSessionId || approval.status !== 'pending') return state;
      return {
        ...state,
        sessions: updateSessionSummary(state.sessions, approval.codeSessionId, (s) => ({
          ...s,
          pendingApprovalCount: s.pendingApprovalCount + 1,
          runtimeState: s.status === 'active' ? 'waiting_approval' : s.runtimeState,
        })),
      };
    }

    case 'approval.resolved': {
      const p = event.payload as ApprovalResolvedPayload;
      const approval = p?.approval;
      if (!approval?.codeSessionId) return state;
      return {
        ...state,
        sessions: updateSessionSummary(state.sessions, approval.codeSessionId, (s) => {
          const nextCount = Math.max(0, s.pendingApprovalCount - 1);
          return {
            ...s,
            pendingApprovalCount: nextCount,
            runtimeState:
              nextCount === 0 && s.runtimeState === 'waiting_approval' ? 'running' : s.runtimeState,
          };
        }),
      };
    }

    case 'code_session.created': {
      const p = event.payload as CodeSessionCreatedPayload;
      if (!p?.codeSession) return state;
      const existing = state.sessions.find((s) => s.id === p.codeSession.id);
      const summary = mergeCodeSessionPatch(existing, p.codeSession, {
        mounts: p.mounts ?? [],
      });
      return {
        ...state,
        sessions: upsertCodeSessionInList(state.sessions, summary),
      };
    }

    case 'code_session.updated': {
      const p = event.payload as CodeSessionUpdatedPayload;
      if (!p?.codeSession) return state;
      const existing = state.sessions.find((s) => s.id === p.codeSession.id);
      const summary = mergeCodeSessionPatch(existing, p.codeSession, {
        mounts: p.mounts,
        runtimeState: p.runtimeState,
        lastTurnStatus: p.lastTurnStatus,
        pendingApprovalCount: p.pendingApprovalCount,
        preserveChecklist: true,
      });
      return {
        ...state,
        sessions: upsertCodeSessionInList(state.sessions, summary),
      };
    }

    case 'code_session.archived': {
      const p = event.payload as CodeSessionArchivedPayload;
      if (!p?.codeSession) return state;
      const existing = state.sessions.find((s) => s.id === p.codeSession.id);
      const removed = new Set(p.removedWorktreeIds ?? []);
      const remainingMounts = (existing?.mounts ?? []).filter((m) => !removed.has(m.worktreeId));
      const summary = mergeCodeSessionPatch(existing, p.codeSession, {
        mounts: remainingMounts,
        runtimeState: 'idle',
        preserveChecklist: true,
      });
      return {
        ...state,
        sessions: upsertCodeSessionInList(state.sessions, summary),
        streamingBySession: {
          ...state.streamingBySession,
          [p.codeSession.id]: null,
        },
      };
    }

    case 'code_session.reopened': {
      const p = event.payload as CodeSessionReopenedPayload;
      if (!p?.codeSession) return state;
      const existing = state.sessions.find((s) => s.id === p.codeSession.id);
      const summary = mergeCodeSessionPatch(existing, p.codeSession, {
        mounts: p.mounts ?? [],
        runtimeState: 'idle',
      });
      return {
        ...state,
        sessions: upsertCodeSessionInList(state.sessions, summary),
      };
    }

    case 'code_session.deleted': {
      const p = event.payload as CodeSessionDeletedPayload;
      if (!p?.codeSessionId) return state;
      const messagesBySession = { ...state.messagesBySession };
      delete messagesBySession[p.codeSessionId];
      const streamingBySession = { ...state.streamingBySession };
      delete streamingBySession[p.codeSessionId];
      const prStatusBySession = { ...state.prStatusBySession };
      delete prStatusBySession[p.codeSessionId];
      const runsBySession = state.runsBySession ? { ...state.runsBySession } : undefined;
      if (runsBySession) delete runsBySession[p.codeSessionId];
      return {
        ...state,
        sessions: state.sessions.filter((s) => s.id !== p.codeSessionId),
        messagesBySession,
        streamingBySession,
        prStatusBySession,
        ...(runsBySession !== undefined ? { runsBySession } : {}),
      };
    }

    case 'code_session.message_created': {
      const p = event.payload as CodeSessionMessageCreatedPayload;
      if (!p?.codeSessionId || !p?.message) return state;
      return {
        ...state,
        messagesBySession: upsertCodeMessageInMap(
          state.messagesBySession,
          p.codeSessionId,
          p.message,
        ),
        sessions: updateSessionSummary(state.sessions, p.codeSessionId, (s) => ({
          ...s,
          updatedAt: p.message.createdAt > s.updatedAt ? p.message.createdAt : s.updatedAt,
        })),
      };
    }

    case 'code_session.turn_started': {
      const p = event.payload as CodeSessionTurnStartedPayload;
      if (!p?.codeSessionId) return state;
      const existingMessages = state.messagesBySession[p.codeSessionId] ?? [];
      let messagesBySession = state.messagesBySession;
      if (!existingMessages.some((m) => m.id === p.messageId)) {
        const placeholder: CodeMessage = {
          id: p.messageId,
          workspaceId: event.workspaceId,
          codeSessionId: p.codeSessionId,
          counterpartCodeSessionId: null,
          authorKind: 'provider',
          authorId: null,
          turnId: p.turnId,
          status: 'streaming',
          contentMd: '',
          blocks: [],
          createdAt: event.ts,
        };
        messagesBySession = upsertCodeMessageInMap(messagesBySession, p.codeSessionId, placeholder);
      } else {
        messagesBySession = updateCodeMessageInMap(
          messagesBySession,
          p.codeSessionId,
          p.messageId,
          (m) => ({
            ...m,
            turnId: p.turnId,
            status: 'streaming',
          }),
        );
      }

      return {
        ...state,
        messagesBySession,
        streamingBySession: {
          ...state.streamingBySession,
          [p.codeSessionId]: {
            messageId: p.messageId,
            turnId: p.turnId,
            contentMd: '',
            blocks: [],
            startedAt: event.ts,
          },
        },
        sessions: updateSessionSummary(state.sessions, p.codeSessionId, (s) => ({
          ...s,
          runtimeState: 'running',
          lastTurnStatus: null,
          updatedAt: event.ts,
        })),
      };
    }

    case 'code_session.turn_delta': {
      const p = event.payload as CodeSessionTurnDeltaPayload;
      if (!p?.codeSessionId) return state;
      const prevStream = state.streamingBySession[p.codeSessionId];
      let nextStream: CodeSessionStreamingState;
      if (prevStream && prevStream.messageId === p.messageId) {
        if (p.channel === 'thought') {
          const last = prevStream.blocks[prevStream.blocks.length - 1];
          const nextThought: MessageBlock =
            last && last.kind === 'thought'
              ? { kind: 'thought', text: last.text + p.delta }
              : { kind: 'thought', text: p.delta };
          nextStream = {
            ...prevStream,
            blocks: mergeMessageBlock(prevStream.blocks, nextThought),
          };
        } else {
          nextStream = {
            ...prevStream,
            contentMd: appendDeltaToContentMd(prevStream.contentMd, prevStream.blocks, p.delta),
            blocks: appendTextBlock(prevStream.blocks, p.delta),
          };
        }
      } else {
        nextStream = {
          messageId: p.messageId,
          turnId: p.turnId,
          contentMd: p.channel === 'thought' ? '' : p.delta,
          blocks:
            p.channel === 'thought'
              ? [{ kind: 'thought', text: p.delta }]
              : appendTextBlock([], p.delta),
          startedAt: event.ts,
        };
      }

      const messagesBySession = updateCodeMessageInMap(
        state.messagesBySession,
        p.codeSessionId,
        p.messageId,
        (m) => {
          if (p.channel === 'thought') {
            const last = m.blocks[m.blocks.length - 1];
            const nextThought: MessageBlock =
              last && last.kind === 'thought'
                ? { kind: 'thought', text: last.text + p.delta }
                : { kind: 'thought', text: p.delta };
            return {
              ...m,
              status: 'streaming',
              blocks: mergeMessageBlock(m.blocks, nextThought),
            };
          }
          return {
            ...m,
            status: 'streaming',
            contentMd: appendDeltaToContentMd(m.contentMd, m.blocks, p.delta),
            blocks: appendTextBlock(m.blocks, p.delta),
          };
        },
      );

      return {
        ...state,
        messagesBySession,
        streamingBySession: {
          ...state.streamingBySession,
          [p.codeSessionId]: nextStream,
        },
      };
    }

    case 'code_session.turn_block': {
      const p = event.payload as CodeSessionTurnBlockPayload;
      if (!p?.codeSessionId || !p?.block) return state;
      const prevStream = state.streamingBySession[p.codeSessionId];
      const nextStream: CodeSessionStreamingState =
        prevStream && prevStream.messageId === p.messageId
          ? {
              ...prevStream,
              blocks: mergeMessageBlock(prevStream.blocks, p.block),
            }
          : {
              messageId: p.messageId,
              turnId: p.turnId,
              contentMd: '',
              blocks: [p.block],
              startedAt: event.ts,
            };

      const messagesBySession = updateCodeMessageInMap(
        state.messagesBySession,
        p.codeSessionId,
        p.messageId,
        (m) => ({
          ...m,
          blocks: mergeMessageBlock(m.blocks, p.block),
        }),
      );

      return {
        ...state,
        messagesBySession,
        streamingBySession: {
          ...state.streamingBySession,
          [p.codeSessionId]: nextStream,
        },
      };
    }

    case 'code_session.turn_completed': {
      const p = event.payload as CodeSessionTurnCompletedPayload;
      if (!p?.codeSessionId) return state;
      const messagesBySession = p.message
        ? upsertCodeMessageInMap(state.messagesBySession, p.codeSessionId, p.message)
        : updateCodeMessageInMap(state.messagesBySession, p.codeSessionId, p.messageId, (m) => ({
            ...m,
            status: p.status ?? 'completed',
          }));
      const stillStreaming = (messagesBySession[p.codeSessionId] ?? []).some(
        (m) => m.status === 'streaming',
      );
      const prevStream = state.streamingBySession[p.codeSessionId];
      const nextLastTurnStatus: CodeSessionLastTurnStatus =
        p.status === 'failed' || p.status === 'interrupted' ? p.status : 'completed';
      return {
        ...state,
        messagesBySession,
        streamingBySession: {
          ...state.streamingBySession,
          [p.codeSessionId]: prevStream && prevStream.messageId !== p.messageId ? prevStream : null,
        },
        sessions: updateSessionSummary(state.sessions, p.codeSessionId, (s) => ({
          ...s,
          runtimeState: stillStreaming ? s.runtimeState : 'idle',
          lastTurnStatus: nextLastTurnStatus,
          updatedAt: event.ts,
        })),
      };
    }

    case 'code_session.turn_interrupted': {
      const p = event.payload as CodeSessionTurnInterruptedPayload;
      if (!p?.codeSessionId) return state;
      const messagesBySession = p.message
        ? upsertCodeMessageInMap(state.messagesBySession, p.codeSessionId, p.message)
        : updateCodeMessageInMap(state.messagesBySession, p.codeSessionId, p.messageId, (m) => ({
            ...m,
            status: 'interrupted',
            blocks: finalizeInFlightBlocks(m.blocks, 'cancelled'),
          }));
      const stillStreaming = (messagesBySession[p.codeSessionId] ?? []).some(
        (m) => m.status === 'streaming',
      );
      const prevStream = state.streamingBySession[p.codeSessionId];
      return {
        ...state,
        messagesBySession,
        streamingBySession: {
          ...state.streamingBySession,
          [p.codeSessionId]: prevStream && prevStream.messageId !== p.messageId ? prevStream : null,
        },
        sessions: updateSessionSummary(state.sessions, p.codeSessionId, (s) => ({
          ...s,
          runtimeState: stillStreaming ? s.runtimeState : 'idle',
          lastTurnStatus: 'interrupted',
          updatedAt: event.ts,
        })),
      };
    }

    case 'code_session.turn_failed': {
      const p = event.payload as CodeSessionTurnFailedPayload;
      if (!p?.codeSessionId) return state;
      const messagesBySession = p.message
        ? upsertCodeMessageInMap(state.messagesBySession, p.codeSessionId, p.message)
        : updateCodeMessageInMap(state.messagesBySession, p.codeSessionId, p.messageId, (m) => {
            const finalizedBlocks = finalizeInFlightBlocks(m.blocks, 'failed');
            const lastBlock = finalizedBlocks[finalizedBlocks.length - 1];
            const nextBlocks: MessageBlock[] =
              lastBlock && lastBlock.kind === 'error'
                ? finalizedBlocks
                : [...finalizedBlocks, { kind: 'error', message: p.error }];
            return {
              ...m,
              status: 'failed',
              blocks: nextBlocks,
            };
          });
      const stillStreaming = (messagesBySession[p.codeSessionId] ?? []).some(
        (m) => m.status === 'streaming',
      );
      const prevStream = state.streamingBySession[p.codeSessionId];
      return {
        ...state,
        messagesBySession,
        streamingBySession: {
          ...state.streamingBySession,
          [p.codeSessionId]: prevStream && prevStream.messageId !== p.messageId ? prevStream : null,
        },
        sessions: updateSessionSummary(state.sessions, p.codeSessionId, (s) => ({
          ...s,
          runtimeState: stillStreaming ? s.runtimeState : 'idle',
          lastTurnStatus: 'failed',
          updatedAt: event.ts,
        })),
      };
    }

    case 'code_session.handoff': {
      const p = event.payload as CodeSessionHandoffPayload;
      if (!p?.codeSessionId) return state;
      const handoffBlock: MessageBlock = {
        kind: 'handoff',
        fromProviderProfileId: p.fromProviderProfileId,
        toProviderProfileId: p.toProviderProfileId,
        toProviderProfileName: p.toProviderProfileName,
      };
      const stream = state.streamingBySession[p.codeSessionId];
      const existingList = state.messagesBySession[p.codeSessionId] ?? [];
      let messagesBySession = state.messagesBySession;

      if (stream && existingList.some((m) => m.id === stream.messageId)) {
        messagesBySession = updateCodeMessageInMap(
          messagesBySession,
          p.codeSessionId,
          stream.messageId,
          (m) => ({
            ...m,
            blocks: mergeMessageBlock(m.blocks, handoffBlock),
          }),
        );
      } else {
        const marker: CodeMessage = {
          id: `handoff_${event.seq}_${p.toProviderProfileId}`,
          workspaceId: event.workspaceId,
          codeSessionId: p.codeSessionId,
          counterpartCodeSessionId: null,
          authorKind: 'provider',
          authorId: null,
          turnId: null,
          status: 'completed',
          contentMd: '',
          blocks: [handoffBlock],
          createdAt: event.ts,
        };
        messagesBySession = upsertCodeMessageInMap(messagesBySession, p.codeSessionId, marker);
      }

      return {
        ...state,
        messagesBySession,
        sessions: updateSessionSummary(state.sessions, p.codeSessionId, (s) => ({
          ...s,
          providerProfileId: p.toProviderProfileId,
          updatedAt: event.ts,
        })),
      };
    }

    case 'code_session.pr_updated': {
      const p = event.payload as CodeSessionPrStatusResponse & {
        codeSessionId: string;
        worktreeId: string;
        prStatus: PullRequestStatus | null;
      };
      if (!p?.codeSessionId || !p?.worktreeId) return state;
      const existing = state.prStatusBySession[p.codeSessionId];
      return {
        ...state,
        prStatusBySession: {
          ...state.prStatusBySession,
          [p.codeSessionId]: {
            ghAvailable: existing?.ghAvailable ?? true,
            worktrees: {
              ...(existing?.worktrees ?? {}),
              [p.worktreeId]: p.prStatus ?? null,
            },
          },
        },
      };
    }

    case 'code_session.checklist_updated': {
      const p = event.payload as CodeSessionChecklistUpdatedPayload;
      if (!p?.codeSessionId) return state;
      return {
        ...state,
        sessions: updateSessionSummary(state.sessions, p.codeSessionId, (s) => ({
          ...s,
          checklist: p.checklist ?? null,
        })),
      };
    }

    case 'code_session.pull_requests_updated': {
      const p = event.payload as CodeSessionPullRequestsUpdatedPayload;
      if (!p?.codeSessionId) return state;
      return {
        ...state,
        sessions: updateSessionSummary(state.sessions, p.codeSessionId, (s) => ({
          ...s,
          pullRequestBindings: p.pullRequestBindings ?? [],
          pinnedPullRequest: p.pinnedPullRequest ?? null,
          primaryPullRequest: p.primaryPullRequest ?? null,
        })),
      };
    }

    case 'code_session.child_spawned': {
      const p = event.payload as CodeSessionChildSpawnedPayload;
      if (!p?.child) return state;
      const existing = state.sessions.find((s) => s.id === p.child.id);
      const summary = mergeCodeSessionPatch(existing, p.child, {
        mounts: p.mounts ?? [],
      });
      const parent = state.sessions.find((s) => s.id === p.parentCodeSessionId);
      let sessions = upsertCodeSessionInList(state.sessions, summary);
      if (parent) {
        sessions = updateSessionSummary(sessions, parent.id, (s) => ({
          ...s,
          childCount: (s.childCount ?? 0) + (existing ? 0 : 1),
        }));
      }
      return { ...state, sessions };
    }

    case 'code_session.counterpart_message': {
      const p = event.payload as CodeSessionCounterpartMessagePayload;
      if (!p?.message) return state;
      let messagesBySession = upsertCodeMessageInMap(
        state.messagesBySession,
        p.fromCodeSessionId,
        p.message,
      );
      messagesBySession = upsertCodeMessageInMap(messagesBySession, p.toCodeSessionId, p.message);
      return { ...state, messagesBySession };
    }

    case 'code_session.children_stopped': {
      const p = event.payload as CodeSessionChildrenStoppedPayload;
      if (!p?.stoppedSessionIds) return state;
      let sessions = state.sessions;
      const streamingBySession = { ...state.streamingBySession };
      for (const id of p.stoppedSessionIds) {
        sessions = updateSessionSummary(sessions, id, (s) => ({
          ...s,
          runtimeState: 'idle',
          lastTurnStatus: s.lastTurnStatus ?? 'interrupted',
        }));
        streamingBySession[id] = null;
      }
      return { ...state, sessions, streamingBySession };
    }

    case 'agent_run.updated': {
      const p = event.payload as AgentRunUpdatedPayload;
      const run = p?.run;
      if (!run?.codeSessionId) return state;

      const runsBySession = upsertAgentRunInMap(state.runsBySession ?? {}, run.codeSessionId, run);
      const sessionRuns = runsBySession[run.codeSessionId] ?? [];
      const otherActiveRun = sessionRuns.find(
        (r) => r.id !== run.id && (r.status === 'running' || r.status === 'waiting_approval'),
      );

      const sessions = updateSessionSummary(state.sessions, run.codeSessionId, (s) => {
        if (s.status === 'archived') {
          return {
            ...s,
            runtimeState: 'idle',
            pendingApprovalCount: 0,
            updatedAt: run.updatedAt > s.updatedAt ? run.updatedAt : s.updatedAt,
          };
        }

        let runtimeState: CodeSessionRuntimeState = s.runtimeState;
        let lastTurnStatus: CodeSessionLastTurnStatus | null = s.lastTurnStatus;
        let pendingApprovalCount = s.pendingApprovalCount;

        if (run.status === 'waiting_approval') {
          runtimeState = 'waiting_approval';
          pendingApprovalCount = Math.max(1, s.pendingApprovalCount);
        } else if (run.status === 'running') {
          runtimeState = 'running';
          lastTurnStatus = null;
          if (p.pendingApproval === null && s.runtimeState === 'waiting_approval') {
            pendingApprovalCount = 0;
          }
        } else if (!otherActiveRun) {
          runtimeState = 'idle';
          pendingApprovalCount = 0;
          if (run.status === 'completed') {
            lastTurnStatus = 'completed';
          } else if (run.status === 'failed') {
            lastTurnStatus = 'failed';
          } else if (run.status === 'cancelled' || run.status === 'interrupted') {
            lastTurnStatus = 'interrupted';
          }
        }

        return {
          ...s,
          runtimeState,
          lastTurnStatus,
          pendingApprovalCount,
          updatedAt: run.updatedAt > s.updatedAt ? run.updatedAt : s.updatedAt,
        };
      });

      return {
        ...state,
        sessions,
        runsBySession,
      };
    }

    default:
      return state;
  }
}
