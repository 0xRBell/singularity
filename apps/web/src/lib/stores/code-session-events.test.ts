import { describe, expect, it } from 'vitest';
import type {
  AgentRun,
  Approval,
  Checklist,
  CodeMessage,
  CodeSession,
  CodeSessionMountDetail,
  Project,
  Worktree,
  WsEventEnvelope,
} from '@singularity/contracts';
import { DaemonApiError } from '../api/client';
import {
  applyCodeSessionWsEvent,
  countActiveCodeSessionTurns,
  extractDirtyWorktrees,
  extractExistingProjectId,
  extractLockConflict,
  mergeCodeMessages,
  shouldShowApproveAlways,
  type CodeSessionEventState,
} from './code-session-events';

const NOW = '2026-12-21T02:00:00.000Z';
const LATER = '2026-12-21T02:05:00.000Z';

function makeProject(id = 'proj_1', name = 'singularity'): Project {
  return {
    id,
    workspaceId: 'ws_1',
    name,
    rootPath: `/Users/dev/${name}`,
    primaryWorktreeId: `wt_${id}_primary`,
    defaultBranch: 'main',
    createdAt: NOW,
  };
}

function makeWorktree(overrides: Partial<Worktree> = {}): Worktree {
  return {
    id: 'wt_1',
    workspaceId: 'ws_1',
    projectId: 'proj_1',
    origin: 'managed',
    path: '/Users/dev/.singularity/worktrees/proj_1/fix-auth',
    branch: 'singularity/fix-auth',
    createdByCodeSessionId: 'cs_1',
    createdAt: NOW,
    ...overrides,
  };
}

function makeMount(overrides: Partial<CodeSessionMountDetail> = {}): CodeSessionMountDetail {
  const worktree = overrides.worktree ?? makeWorktree();
  return {
    workspaceId: 'ws_1',
    codeSessionId: 'cs_1',
    worktreeId: worktree.id,
    role: 'reader',
    mountedAt: NOW,
    worktree,
    projectName: 'singularity',
    ...overrides,
  };
}

function makeSession(overrides: Partial<CodeSession> = {}): CodeSession {
  return {
    id: 'cs_1',
    workspaceId: 'ws_1',
    parentCodeSessionId: null,
    title: 'Fix auth bug',
    slug: 'fix-auth-bug',
    lifecycle: 'collaborative',
    providerProfileId: 'prof_claude',
    model: 'claude-sonnet-4',
    effort: 'medium',
    autonomyPolicy: 'code_default',
    approvalRules: [],
    codeMode: 'unsupported',
    status: 'active',
    briefJson: null,
    linkedConversationId: null,
    linkedBotId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeEvent<T>(
  seq: number,
  type: WsEventEnvelope['type'],
  payload: T,
  ts = NOW,
): WsEventEnvelope<T> {
  return {
    seq,
    ts,
    workspaceId: 'ws_1',
    type,
    payload,
  };
}

function emptyState(): CodeSessionEventState {
  return {
    projects: [],
    sessions: [],
    messagesBySession: {},
    streamingBySession: {},
    prStatusBySession: {},
  };
}

describe('applyCodeSessionWsEvent', () => {
  it('handles project.created and project.deleted', () => {
    const proj = makeProject();
    const primary = makeWorktree({ id: 'wt_proj_1_primary', origin: 'mounted', branch: 'main' });

    let state = applyCodeSessionWsEvent(
      emptyState(),
      makeEvent(1, 'project.created', { project: proj, primaryWorktree: primary }),
    );
    expect(state.projects).toHaveLength(1);
    expect(state.projects[0]?.worktrees).toHaveLength(1);
    expect(state.projects[0]?.worktrees[0]?.branch).toBe('main');

    state = applyCodeSessionWsEvent(state, makeEvent(2, 'project.deleted', { projectId: proj.id }));
    expect(state.projects).toHaveLength(0);
  });

  it('prunes sessions exclusively attached to a deleted project and keeps multi-project or mountless sessions', () => {
    const proj1 = makeProject('proj_1', 'alpha');
    const proj2 = makeProject('proj_2', 'beta');
    const wt1 = makeWorktree({ id: 'wt_1', projectId: 'proj_1' });
    const wt2 = makeWorktree({ id: 'wt_2', projectId: 'proj_2' });

    const exclusiveMsg: CodeMessage = {
      id: 'msg_e1',
      workspaceId: 'ws_1',
      codeSessionId: 'cs_exclusive',
      counterpartCodeSessionId: null,
      authorKind: 'human',
      authorId: 'human_1',
      turnId: null,
      status: 'completed',
      contentMd: 'hello',
      blocks: [],
      createdAt: NOW,
    };

    const initial: CodeSessionEventState = {
      projects: [
        { ...proj1, worktrees: [wt1] },
        { ...proj2, worktrees: [wt2] },
      ],
      sessions: [
        {
          ...makeSession({ id: 'cs_exclusive' }),
          mounts: [makeMount({ codeSessionId: 'cs_exclusive', worktreeId: 'wt_1', worktree: wt1 })],
          runtimeState: 'idle',
          lastTurnStatus: null,
          pendingApprovalCount: 0,
          pullRequestBindings: [],
          pinnedPullRequest: null,
          primaryPullRequest: null,
        },
        {
          ...makeSession({ id: 'cs_multi' }),
          mounts: [
            makeMount({ codeSessionId: 'cs_multi', worktreeId: 'wt_1', worktree: wt1 }),
            makeMount({
              codeSessionId: 'cs_multi',
              worktreeId: 'wt_2',
              worktree: wt2,
              projectName: 'beta',
            }),
          ],
          runtimeState: 'idle',
          lastTurnStatus: null,
          pendingApprovalCount: 0,
          pullRequestBindings: [],
          pinnedPullRequest: null,
          primaryPullRequest: null,
        },
        {
          ...makeSession({ id: 'cs_archived_no_mounts', status: 'archived' }),
          mounts: [],
          runtimeState: 'idle',
          lastTurnStatus: null,
          pendingApprovalCount: 0,
          pullRequestBindings: [],
          pinnedPullRequest: null,
          primaryPullRequest: null,
        },
      ],
      messagesBySession: {
        cs_exclusive: [exclusiveMsg],
        cs_multi: [],
      },
      streamingBySession: {
        cs_exclusive: {
          messageId: 'msg_s1',
          turnId: 't_1',
          contentMd: 'partial',
          blocks: [],
        },
      },
      prStatusBySession: {
        cs_exclusive: { ghAvailable: true, worktrees: {} },
        cs_multi: { ghAvailable: true, worktrees: {} },
      },
    };

    const next = applyCodeSessionWsEvent(
      initial,
      makeEvent(1, 'project.deleted', { projectId: 'proj_1' }),
    );

    expect(next.projects.map((p) => p.id)).toEqual(['proj_2']);
    expect(next.sessions.map((s) => s.id)).toEqual(['cs_multi', 'cs_archived_no_mounts']);
    expect(next.sessions.find((s) => s.id === 'cs_multi')?.mounts.map((m) => m.worktreeId)).toEqual(
      ['wt_2'],
    );
    expect(next.messagesBySession['cs_exclusive']).toBeUndefined();
    expect(next.streamingBySession['cs_exclusive']).toBeUndefined();
    expect(next.prStatusBySession['cs_exclusive']).toBeUndefined();
    expect(next.messagesBySession['cs_multi']).toBeDefined();
    expect(next.prStatusBySession['cs_multi']).toBeDefined();
  });

  it('tracks pendingApprovalCount and runtimeState on approval.created and approval.resolved', () => {
    const session = makeSession();
    const mount = makeMount();
    let state = applyCodeSessionWsEvent(
      emptyState(),
      makeEvent(1, 'code_session.created', { codeSession: session, mounts: [mount] }),
    );

    const pendingApproval: Approval = {
      id: 'appr_cs_1',
      workspaceId: 'ws_1',
      botId: null,
      codeSessionId: 'cs_1',
      conversationId: null,
      messageId: null,
      routineRunId: null,
      category: 'shell',
      title: 'Run tests',
      payload: { command: 'pnpm test' },
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: NOW,
      resolvedAt: null,
    };

    // Ignores Bot approvals without codeSessionId
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(2, 'approval.created', {
        approval: { ...pendingApproval, id: 'appr_bot_1', codeSessionId: null, botId: 'bot_1' },
      }),
    );
    expect(state.sessions[0]?.pendingApprovalCount).toBe(0);
    expect(state.sessions[0]?.runtimeState).toBe('idle');

    // Ignores non-pending approval.created
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(3, 'approval.created', {
        approval: { ...pendingApproval, id: 'appr_done_1', status: 'approved' },
      }),
    );
    expect(state.sessions[0]?.pendingApprovalCount).toBe(0);

    // Pending approval created for Code Session increments count and sets waiting_approval
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(4, 'approval.created', { approval: pendingApproval }),
    );
    expect(state.sessions[0]?.pendingApprovalCount).toBe(1);
    expect(state.sessions[0]?.runtimeState).toBe('waiting_approval');

    // Second approval
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(5, 'approval.created', { approval: { ...pendingApproval, id: 'appr_cs_2' } }),
    );
    expect(state.sessions[0]?.pendingApprovalCount).toBe(2);

    // Resolve first approval: still waiting_approval with count 1
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(6, 'approval.resolved', {
        approval: { ...pendingApproval, status: 'approved', resolvedAt: LATER },
      }),
    );
    expect(state.sessions[0]?.pendingApprovalCount).toBe(1);
    expect(state.sessions[0]?.runtimeState).toBe('waiting_approval');

    // Resolve second approval: drops to 0 and returns to running
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(7, 'approval.resolved', {
        approval: {
          ...pendingApproval,
          id: 'appr_cs_2',
          status: 'approved',
          resolvedAt: LATER,
        },
      }),
    );
    expect(state.sessions[0]?.pendingApprovalCount).toBe(0);
    expect(state.sessions[0]?.runtimeState).toBe('running');

    // Extra resolved event clamps at 0
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(8, 'approval.resolved', {
        approval: { ...pendingApproval, id: 'appr_cs_extra', status: 'denied', resolvedAt: LATER },
      }),
    );
    expect(state.sessions[0]?.pendingApprovalCount).toBe(0);
  });

  it('streams a full Code Session turn lifecycle (created -> message -> start -> delta -> thought -> block -> completed)', () => {
    const session = makeSession();
    const mount = makeMount();

    let state = applyCodeSessionWsEvent(
      emptyState(),
      makeEvent(1, 'code_session.created', { codeSession: session, mounts: [mount] }),
    );
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0]?.runtimeState).toBe('idle');

    const userMsg: CodeMessage = {
      id: 'msg_u1',
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      counterpartCodeSessionId: null,
      authorKind: 'human',
      authorId: 'human_1',
      turnId: null,
      status: 'completed',
      contentMd: 'Fix the auth bug',
      blocks: [],
      createdAt: NOW,
    };
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(2, 'code_session.message_created', { codeSessionId: 'cs_1', message: userMsg }),
    );
    expect(state.messagesBySession['cs_1']).toHaveLength(1);

    state = applyCodeSessionWsEvent(
      state,
      makeEvent(
        3,
        'code_session.turn_started',
        {
          codeSessionId: 'cs_1',
          messageId: 'msg_p1',
          turnId: 'turn_1',
          providerProfileId: 'prof_claude',
          model: 'claude-sonnet-4',
          effort: 'medium',
        },
        LATER,
      ),
    );
    expect(state.sessions[0]?.runtimeState).toBe('running');
    expect(countActiveCodeSessionTurns(state.sessions)).toBe(1);
    expect(state.streamingBySession['cs_1']?.messageId).toBe('msg_p1');
    expect(state.streamingBySession['cs_1']?.startedAt).toBe(LATER);

    state = applyCodeSessionWsEvent(
      state,
      makeEvent(4, 'code_session.turn_delta', {
        codeSessionId: 'cs_1',
        messageId: 'msg_p1',
        turnId: 'turn_1',
        delta: 'Thinking...',
        channel: 'thought',
      }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(5, 'code_session.turn_delta', {
        codeSessionId: 'cs_1',
        messageId: 'msg_p1',
        turnId: 'turn_1',
        delta: 'Patching ',
      }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(6, 'code_session.turn_delta', {
        codeSessionId: 'cs_1',
        messageId: 'msg_p1',
        turnId: 'turn_1',
        delta: 'auth.ts',
      }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(7, 'code_session.turn_block', {
        codeSessionId: 'cs_1',
        messageId: 'msg_p1',
        turnId: 'turn_1',
        block: {
          kind: 'tool_call',
          callId: 'tc_1',
          name: 'edit_file',
          status: 'completed',
          output: 'Updated auth.ts',
        },
      }),
    );

    const streamingMsg = state.messagesBySession['cs_1']?.find((m) => m.id === 'msg_p1');
    expect(streamingMsg?.contentMd).toBe('Patching auth.ts');
    expect(state.streamingBySession['cs_1']?.startedAt).toBe(LATER);
    expect(streamingMsg?.blocks.some((b) => b.kind === 'thought' && b.text === 'Thinking...')).toBe(
      true,
    );
    expect(streamingMsg?.blocks.some((b) => b.kind === 'tool_call' && b.callId === 'tc_1')).toBe(
      true,
    );

    state = applyCodeSessionWsEvent(
      state,
      makeEvent(
        8,
        'code_session.turn_completed',
        {
          codeSessionId: 'cs_1',
          messageId: 'msg_p1',
          turnId: 'turn_1',
          status: 'completed',
        },
        LATER,
      ),
    );
    expect(state.sessions[0]?.runtimeState).toBe('idle');
    expect(state.streamingBySession['cs_1']).toBeNull();
    expect(countActiveCodeSessionTurns(state.sessions)).toBe(0);
    expect(state.messagesBySession['cs_1']?.find((m) => m.id === 'msg_p1')?.status).toBe(
      'completed',
    );
  });

  it('handles turn_interrupted, turn_failed, handoff, pr_updated, updated, archived, reopened, and deleted', () => {
    const session = makeSession();
    const mount = makeMount();

    let state = applyCodeSessionWsEvent(
      emptyState(),
      makeEvent(1, 'code_session.created', { codeSession: session, mounts: [mount] }),
    );

    // Interrupted turn
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(2, 'code_session.turn_started', {
        codeSessionId: 'cs_1',
        messageId: 'msg_i1',
        turnId: 'turn_i1',
        providerProfileId: 'prof_claude',
      }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(3, 'code_session.turn_interrupted', {
        codeSessionId: 'cs_1',
        messageId: 'msg_i1',
        turnId: 'turn_i1',
        reason: 'stopped',
      }),
    );
    expect(state.sessions[0]?.runtimeState).toBe('idle');
    expect(state.messagesBySession['cs_1']?.[0]?.status).toBe('interrupted');

    // Failed turn
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(4, 'code_session.turn_started', {
        codeSessionId: 'cs_1',
        messageId: 'msg_f1',
        turnId: 'turn_f1',
        providerProfileId: 'prof_claude',
      }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(5, 'code_session.turn_failed', {
        codeSessionId: 'cs_1',
        messageId: 'msg_f1',
        turnId: 'turn_f1',
        error: 'process exited',
      }),
    );
    expect(state.sessions[0]?.runtimeState).toBe('idle');
    const failed = state.messagesBySession['cs_1']?.find((m) => m.id === 'msg_f1');
    expect(failed?.status).toBe('failed');
    expect(failed?.contentMd).toBe('');
    expect(failed?.blocks).toEqual([{ kind: 'error', message: 'process exited' }]);

    // Handoff marker
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(6, 'code_session.handoff', {
        codeSessionId: 'cs_1',
        fromProviderProfileId: 'prof_claude',
        toProviderProfileId: 'prof_codex',
        toProviderProfileName: 'Codex Work',
      }),
    );
    expect(state.sessions[0]?.providerProfileId).toBe('prof_codex');
    expect(
      state.messagesBySession['cs_1']?.some((m) =>
        m.blocks.some((b) => b.kind === 'handoff' && b.toProviderProfileName === 'Codex Work'),
      ),
    ).toBe(true);

    // PR updated
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(7, 'code_session.pr_updated', {
        codeSessionId: 'cs_1',
        worktreeId: 'wt_1',
        prStatus: {
          number: 42,
          title: 'Fix auth bug',
          url: 'https://github.com/org/repo/pull/42',
          state: 'OPEN',
          isDraft: false,
          checksStatus: 'passing',
        },
      }),
    );
    expect(state.prStatusBySession['cs_1']?.worktrees['wt_1']?.number).toBe(42);

    // Updated (waiting approval)
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(8, 'code_session.updated', {
        codeSession: { ...session, autonomyPolicy: 'code_loose' },
        runtimeState: 'waiting_approval',
        pendingApprovalCount: 2,
      }),
    );
    expect(state.sessions[0]?.autonomyPolicy).toBe('code_loose');
    expect(state.sessions[0]?.runtimeState).toBe('waiting_approval');
    expect(state.sessions[0]?.pendingApprovalCount).toBe(2);
    expect(countActiveCodeSessionTurns(state.sessions)).toBe(1);

    // Archived removes removedWorktreeIds
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(9, 'code_session.archived', {
        codeSession: { ...session, status: 'archived' },
        removedWorktreeIds: ['wt_1'],
      }),
    );
    expect(state.sessions[0]?.status).toBe('archived');
    expect(state.sessions[0]?.mounts).toHaveLength(0);
    expect(state.sessions[0]?.runtimeState).toBe('idle');

    // Reopened restores mounts
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(10, 'code_session.reopened', {
        codeSession: { ...session, status: 'active' },
        mounts: [mount],
        warnings: [],
      }),
    );
    expect(state.sessions[0]?.status).toBe('active');
    expect(state.sessions[0]?.mounts).toHaveLength(1);

    // Deleted cleans everything
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(11, 'code_session.deleted', {
        codeSessionId: 'cs_1',
        removedWorktreeIds: ['wt_1'],
      }),
    );
    expect(state.sessions).toHaveLength(0);
    expect(state.messagesBySession['cs_1']).toBeUndefined();
    expect(state.prStatusBySession['cs_1']).toBeUndefined();
  });

  it('keeps runtimeState running across parallel bot_reply consult turns until all finish', () => {
    const session = makeSession();
    const mount = makeMount();

    let state = applyCodeSessionWsEvent(
      emptyState(),
      makeEvent(1, 'code_session.created', { codeSession: session, mounts: [mount] }),
    );

    const bot1Msg: CodeMessage = {
      id: 'msg_bot1',
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      counterpartCodeSessionId: null,
      authorKind: 'bot_reply',
      authorId: 'bot_1',
      turnId: 'turn_b1',
      status: 'streaming',
      contentMd: '',
      blocks: [],
      createdAt: NOW,
    };
    const bot2Msg: CodeMessage = {
      id: 'msg_bot2',
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      counterpartCodeSessionId: null,
      authorKind: 'bot_reply',
      authorId: 'bot_2',
      turnId: 'turn_b2',
      status: 'streaming',
      contentMd: '',
      blocks: [],
      createdAt: LATER,
    };

    state = applyCodeSessionWsEvent(
      state,
      makeEvent(2, 'code_session.message_created', { codeSessionId: 'cs_1', message: bot1Msg }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(3, 'code_session.message_created', { codeSessionId: 'cs_1', message: bot2Msg }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(4, 'code_session.turn_started', {
        codeSessionId: 'cs_1',
        messageId: 'msg_bot1',
        turnId: 'turn_b1',
        providerProfileId: 'prof_claude',
      }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(5, 'code_session.turn_started', {
        codeSessionId: 'cs_1',
        messageId: 'msg_bot2',
        turnId: 'turn_b2',
        providerProfileId: 'prof_claude',
      }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(6, 'code_session.turn_delta', {
        codeSessionId: 'cs_1',
        messageId: 'msg_bot1',
        turnId: 'turn_b1',
        delta: 'Bot 1 advice',
      }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(7, 'code_session.turn_delta', {
        codeSessionId: 'cs_1',
        messageId: 'msg_bot2',
        turnId: 'turn_b2',
        delta: 'Bot 2 advice',
      }),
    );

    // Bot 1 finishes while Bot 2 is still streaming
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(8, 'code_session.turn_completed', {
        codeSessionId: 'cs_1',
        messageId: 'msg_bot1',
        turnId: 'turn_b1',
        status: 'completed',
      }),
    );
    expect(state.sessions[0]?.runtimeState).toBe('running');
    expect(state.streamingBySession['cs_1']?.messageId).toBe('msg_bot2');

    // Bot 2 finishes -> runtimeState flips to idle
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(9, 'code_session.turn_completed', {
        codeSessionId: 'cs_1',
        messageId: 'msg_bot2',
        turnId: 'turn_b2',
        status: 'completed',
      }),
    );
    expect(state.sessions[0]?.runtimeState).toBe('idle');
    expect(state.streamingBySession['cs_1']).toBeNull();
    expect(state.messagesBySession['cs_1']?.find((m) => m.id === 'msg_bot1')?.contentMd).toBe(
      'Bot 1 advice',
    );
    expect(state.messagesBySession['cs_1']?.find((m) => m.id === 'msg_bot2')?.contentMd).toBe(
      'Bot 2 advice',
    );
  });

  it('interleaves text blocks in both messagesBySession and streamingBySession and finalizes in-flight tools on interrupt/fail', () => {
    const session = makeSession();
    const mount = makeMount();

    let state = applyCodeSessionWsEvent(
      emptyState(),
      makeEvent(1, 'code_session.created', { codeSession: session, mounts: [mount] }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(2, 'code_session.turn_started', {
        codeSessionId: 'cs_1',
        messageId: 'msg_interleaved',
        turnId: 'turn_1',
        providerProfileId: 'prof_claude',
      }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(3, 'code_session.turn_delta', {
        codeSessionId: 'cs_1',
        messageId: 'msg_interleaved',
        turnId: 'turn_1',
        delta: 'Inspecting code.',
      }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(4, 'code_session.turn_block', {
        codeSessionId: 'cs_1',
        messageId: 'msg_interleaved',
        turnId: 'turn_1',
        block: {
          kind: 'tool_call',
          callId: 'tc_run',
          name: 'run_command',
          status: 'running',
        },
      }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(5, 'code_session.turn_delta', {
        codeSessionId: 'cs_1',
        messageId: 'msg_interleaved',
        turnId: 'turn_1',
        delta: 'Done.',
      }),
    );

    const streaming = state.streamingBySession['cs_1'];
    expect(streaming?.contentMd).toBe('Inspecting code.\n\nDone.');
    expect(streaming?.blocks).toEqual([
      { kind: 'text', text: 'Inspecting code.' },
      { kind: 'tool_call', callId: 'tc_run', name: 'run_command', status: 'running' },
      { kind: 'text', text: 'Done.' },
    ]);

    // Fallback interrupt cancels running tool
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(6, 'code_session.turn_interrupted', {
        codeSessionId: 'cs_1',
        messageId: 'msg_interleaved',
        turnId: 'turn_1',
        reason: 'cancelled',
      }),
    );
    const interrupted = state.messagesBySession['cs_1']?.find((m) => m.id === 'msg_interleaved');
    expect(interrupted?.status).toBe('interrupted');
    expect(interrupted?.blocks).toEqual([
      { kind: 'text', text: 'Inspecting code.' },
      { kind: 'tool_call', callId: 'tc_run', name: 'run_command', status: 'cancelled' },
      { kind: 'text', text: 'Done.' },
    ]);

    // Snapshot upsert on turn_failed replaces message cleanly
    const failedSnapshot: CodeMessage = {
      id: 'msg_snap_fail',
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 'turn_2',
      status: 'failed',
      contentMd: 'Partial',
      blocks: [
        { kind: 'text', text: 'Partial' },
        { kind: 'tool_call', callId: 'tc_2', name: 'bash', status: 'failed' },
        { kind: 'error', message: 'Command timed out' },
      ],
      createdAt: LATER,
    };
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(7, 'code_session.turn_started', {
        codeSessionId: 'cs_1',
        messageId: 'msg_snap_fail',
        turnId: 'turn_2',
        providerProfileId: 'prof_claude',
      }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(8, 'code_session.turn_failed', {
        codeSessionId: 'cs_1',
        messageId: 'msg_snap_fail',
        turnId: 'turn_2',
        error: 'Command timed out',
        message: failedSnapshot,
      }),
    );
    const failedMsg = state.messagesBySession['cs_1']?.find((m) => m.id === 'msg_snap_fail');
    expect(failedMsg).toEqual(failedSnapshot);
    expect(failedMsg?.blocks.some((b) => b.kind === 'tool_call' && b.status === 'running')).toBe(
      false,
    );
  });
});

describe('shouldShowApproveAlways', () => {
  it('shows Approve Always on Code Session provider tool approvals', () => {
    expect(shouldShowApproveAlways({ botId: null, codeSessionId: 'cs_1', category: 'shell' })).toBe(
      true,
    );
    expect(
      shouldShowApproveAlways({ botId: null, codeSessionId: 'cs_1', category: 'file_write' }),
    ).toBe(true);
    expect(
      shouldShowApproveAlways({ botId: null, codeSessionId: 'cs_1', category: 'mcp_tool' }),
    ).toBe(true);
    expect(
      shouldShowApproveAlways({
        botId: null,
        codeSessionId: 'cs_1',
        category: 'service_lifecycle',
      }),
    ).toBe(true);
  });

  it('omits Approve Always on project_register, code_split, code_dispatch, and code_spawn_continue approvals', () => {
    expect(
      shouldShowApproveAlways({
        botId: 'bot_1',
        codeSessionId: null,
        category: 'project_register',
      }),
    ).toBe(false);
    expect(
      shouldShowApproveAlways({ botId: 'bot_1', codeSessionId: null, category: 'code_dispatch' }),
    ).toBe(false);
    expect(
      shouldShowApproveAlways({ botId: 'bot_1', codeSessionId: 'cs_1', category: 'code_split' }),
    ).toBe(false);
    expect(
      shouldShowApproveAlways({
        botId: 'bot_1',
        codeSessionId: null,
        category: 'code_spawn_continue',
      }),
    ).toBe(false);
    expect(
      shouldShowApproveAlways({
        botId: null,
        codeSessionId: 'cs_1',
        category: 'code_dispatch',
      }),
    ).toBe(false);
  });

  it('keeps Approve Always on normal Bot approvals and inline Bot consults inside a Code Session', () => {
    expect(
      shouldShowApproveAlways({ botId: 'bot_1', codeSessionId: null, category: 'shell' }),
    ).toBe(true);
    expect(
      shouldShowApproveAlways({ botId: 'bot_1', codeSessionId: null, category: 'mcp_tool' }),
    ).toBe(true);
    expect(
      shouldShowApproveAlways({ botId: 'bot_1', codeSessionId: 'cs_1', category: 'mcp_tool' }),
    ).toBe(true);
  });
});

describe('lastTurnStatus & linkedConversationId WS transitions', () => {
  it('tracks lastTurnStatus across turn_started, turn_completed, turn_interrupted, turn_failed, and code_session.updated', () => {
    const session = makeSession({
      linkedConversationId: 'conv_1',
      linkedBotId: 'bot_1',
    });
    const mount = makeMount();

    let state = applyCodeSessionWsEvent(
      emptyState(),
      makeEvent(1, 'code_session.created', { codeSession: session, mounts: [mount] }),
    );
    expect(state.sessions[0]?.lastTurnStatus).toBeNull();

    // Failed turn sets lastTurnStatus = 'failed'
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(2, 'code_session.turn_started', {
        codeSessionId: 'cs_1',
        messageId: 'msg_1',
        turnId: 'turn_1',
        providerProfileId: 'prof_claude',
      }),
    );
    expect(state.sessions[0]?.lastTurnStatus).toBeNull();

    state = applyCodeSessionWsEvent(
      state,
      makeEvent(3, 'code_session.turn_failed', {
        codeSessionId: 'cs_1',
        messageId: 'msg_1',
        turnId: 'turn_1',
        error: 'command failed',
      }),
    );
    expect(state.sessions[0]?.lastTurnStatus).toBe('failed');

    // Starting a new turn clears lastTurnStatus back to null while running
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(4, 'code_session.turn_started', {
        codeSessionId: 'cs_1',
        messageId: 'msg_2',
        turnId: 'turn_2',
        providerProfileId: 'prof_claude',
      }),
    );
    expect(state.sessions[0]?.runtimeState).toBe('running');
    expect(state.sessions[0]?.lastTurnStatus).toBeNull();

    // Interrupting sets lastTurnStatus = 'interrupted'
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(5, 'code_session.turn_interrupted', {
        codeSessionId: 'cs_1',
        messageId: 'msg_2',
        turnId: 'turn_2',
        reason: 'stopped',
      }),
    );
    expect(state.sessions[0]?.lastTurnStatus).toBe('interrupted');

    // Completing sets lastTurnStatus = 'completed'
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(6, 'code_session.turn_started', {
        codeSessionId: 'cs_1',
        messageId: 'msg_3',
        turnId: 'turn_3',
        providerProfileId: 'prof_claude',
      }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(7, 'code_session.turn_completed', {
        codeSessionId: 'cs_1',
        messageId: 'msg_3',
        turnId: 'turn_3',
        status: 'completed',
      }),
    );
    expect(state.sessions[0]?.lastTurnStatus).toBe('completed');

    // turn_completed with status 'failed' or 'interrupted' preserves that terminal status
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(8, 'code_session.turn_completed', {
        codeSessionId: 'cs_1',
        messageId: 'msg_3',
        turnId: 'turn_3',
        status: 'interrupted',
      }),
    );
    expect(state.sessions[0]?.lastTurnStatus).toBe('interrupted');

    // code_session.updated updates lastTurnStatus when provided and preserves when omitted
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(9, 'code_session.updated', {
        codeSession: { ...session, title: 'Renamed' },
        lastTurnStatus: 'failed',
      }),
    );
    expect(state.sessions[0]?.lastTurnStatus).toBe('failed');

    state = applyCodeSessionWsEvent(
      state,
      makeEvent(10, 'code_session.updated', {
        codeSession: { ...session, title: 'Renamed again' },
      }),
    );
    expect(state.sessions[0]?.lastTurnStatus).toBe('failed');

    // Unlink via code_session.updated clears linkedConversationId to null while keeping linkedBotId
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(11, 'code_session.updated', {
        codeSession: { ...session, linkedConversationId: null },
        lastTurnStatus: null,
      }),
    );
    expect(state.sessions[0]?.linkedConversationId).toBeNull();
    expect(state.sessions[0]?.linkedBotId).toBe('bot_1');
    expect(state.sessions[0]?.lastTurnStatus).toBeNull();
  });
});

describe('mergeCodeMessages', () => {
  function makeMsg(overrides: Partial<CodeMessage> & Pick<CodeMessage, 'id'>): CodeMessage {
    return {
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 'turn_1',
      status: 'completed',
      contentMd: '',
      blocks: [],
      createdAt: NOW,
      ...overrides,
    };
  }

  it('preserves concurrent WS-delivered messages not yet in fetched response and sorts chronologically', () => {
    const existing: CodeMessage[] = [
      makeMsg({
        id: 'msg_2',
        status: 'streaming',
        contentMd: 'partial ws delta longer text',
        blocks: [{ kind: 'thought', text: 'thinking deeply' }],
        createdAt: '2026-12-21T02:01:00.000Z',
      }),
      makeMsg({
        id: 'msg_ws_3',
        status: 'streaming',
        contentMd: 'brand new WS message',
        createdAt: '2026-12-21T02:02:00.000Z',
      }),
    ];

    const fetched: CodeMessage[] = [
      makeMsg({
        id: 'msg_1',
        authorKind: 'human',
        authorId: 'human_1',
        turnId: null,
        status: 'completed',
        contentMd: 'User prompt',
        createdAt: '2026-12-21T02:00:00.000Z',
      }),
      makeMsg({
        id: 'msg_2',
        status: 'streaming',
        contentMd: 'partial ws',
        blocks: [],
        createdAt: '2026-12-21T02:01:00.000Z',
      }),
    ];

    const merged = mergeCodeMessages(existing, fetched);
    expect(merged.map((m) => m.id)).toEqual(['msg_1', 'msg_2', 'msg_ws_3']);
    expect(merged[1]?.contentMd).toBe('partial ws delta longer text');
    expect(merged[1]?.blocks).toEqual([{ kind: 'thought', text: 'thinking deeply' }]);
    expect(merged[2]?.contentMd).toBe('brand new WS message');
  });

  it('prefers terminal status over streaming while keeping richer content and blocks', () => {
    const existing = [
      makeMsg({
        id: 'msg_a',
        status: 'completed',
        contentMd: 'Finished output',
        blocks: [
          {
            kind: 'tool_call',
            callId: 'tc_1',
            name: 'edit_file',
            status: 'completed',
            output: 'ok',
          },
        ],
      }),
    ];
    const fetched = [
      makeMsg({
        id: 'msg_a',
        status: 'streaming',
        contentMd: 'Fin',
        blocks: [{ kind: 'tool_call', callId: 'tc_1', name: 'edit_file', status: 'running' }],
      }),
    ];

    const merged = mergeCodeMessages(existing, fetched);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.status).toBe('completed');
    expect(merged[0]?.contentMd).toBe('Finished output');
    expect(merged[0]?.blocks).toEqual(existing[0]?.blocks);

    // Reverse: fetched is terminal with richer content
    const mergedReverse = mergeCodeMessages(fetched, existing);
    expect(mergedReverse[0]?.status).toBe('completed');
    expect(mergedReverse[0]?.contentMd).toBe('Finished output');
    expect(mergedReverse[0]?.blocks).toEqual(existing[0]?.blocks);
  });

  it('does not reintroduce running tools when merging a terminal DB message with a stale local streaming message', () => {
    const staleLocalStreaming = [
      makeMsg({
        id: 'msg_term',
        status: 'streaming',
        contentMd: 'Working on it...',
        blocks: [
          { kind: 'text', text: 'Working on it...' },
          { kind: 'tool_call', callId: 'tc_1', name: 'run_command', status: 'running' },
          { kind: 'tool_call', callId: 'tc_2', name: 'edit_file', status: 'running' },
        ],
      }),
    ];
    const terminalFetched = [
      makeMsg({
        id: 'msg_term',
        status: 'interrupted',
        contentMd: 'Working on it...',
        blocks: [{ kind: 'tool_call', callId: 'tc_1', name: 'run_command', status: 'cancelled' }],
      }),
    ];

    const merged = mergeCodeMessages(staleLocalStreaming, terminalFetched);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.status).toBe('interrupted');
    expect(merged[0]?.blocks).toEqual(terminalFetched[0]?.blocks);
    expect(merged[0]?.blocks.some((b) => b.kind === 'tool_call' && b.status === 'running')).toBe(
      false,
    );

    // When terminal message has empty blocks, fallback finalizes in-flight tools from streaming copy
    const emptyTerminalFailed = [
      makeMsg({
        id: 'msg_term',
        status: 'failed',
        contentMd: 'Working on it...',
        blocks: [],
      }),
    ];
    const mergedFallback = mergeCodeMessages(staleLocalStreaming, emptyTerminalFailed);
    expect(mergedFallback[0]?.status).toBe('failed');
    expect(
      mergedFallback[0]?.blocks.some((b) => b.kind === 'tool_call' && b.status === 'running'),
    ).toBe(false);
    expect(mergedFallback[0]?.blocks.filter((b) => b.kind === 'tool_call')).toEqual([
      { kind: 'tool_call', callId: 'tc_1', name: 'run_command', status: 'failed' },
      { kind: 'tool_call', callId: 'tc_2', name: 'edit_file', status: 'failed' },
    ]);
  });

  it('breaks createdAt ties deterministically by id', () => {
    const merged = mergeCodeMessages(
      [makeMsg({ id: 'msg_b', createdAt: NOW })],
      [makeMsg({ id: 'msg_a', createdAt: NOW })],
    );
    expect(merged.map((m) => m.id)).toEqual(['msg_a', 'msg_b']);
  });
});

describe('error payload extraction helpers', () => {
  it('extracts DIRTY_WORKTREES payload', () => {
    const err = new DaemonApiError('Dirty worktrees', 409, 'DIRTY_WORKTREES', undefined, {
      error: 'Dirty worktrees',
      code: 'DIRTY_WORKTREES',
      dirtyWorktrees: [
        {
          worktreeId: 'wt_1',
          projectId: 'proj_1',
          projectName: 'singularity',
          path: '/tmp/wt_1',
          branch: 'singularity/fix-auth',
          stagedCount: 1,
          unstagedCount: 2,
          untrackedCount: 0,
          summary: '1 staged, 2 unstaged',
        },
      ],
    });
    const dirty = extractDirtyWorktrees(err);
    expect(dirty).toHaveLength(1);
    expect(dirty?.[0]?.projectName).toBe('singularity');
  });

  it('extracts lock conflict and existingProjectId', () => {
    const lockErr = new DaemonApiError('Worktree locked', 409, 'WORKTREE_LOCKED', undefined, {
      code: 'WORKTREE_LOCKED',
      lockedByCodeSessionId: 'cs_2',
      lockedByTitle: 'Refactor router',
      worktreeId: 'wt_1',
    });
    expect(extractLockConflict(lockErr)).toEqual({
      lockedByCodeSessionId: 'cs_2',
      lockedByTitle: 'Refactor router',
      worktreeId: 'wt_1',
    });

    const dupErr = new DaemonApiError('Duplicate', 409, undefined, undefined, {
      error: 'Project already registered',
      existingProjectId: 'proj_99',
    });
    expect(extractExistingProjectId(dupErr)).toBe('proj_99');
  });
});

describe('code_session.pull_requests_updated WS event', () => {
  it('replaces pull request association fields for that session without touching prStatusBySession and preserves them across other events', () => {
    const session = makeSession({ id: 'cs_pr_1' });
    const mount = makeMount({ codeSessionId: 'cs_pr_1' });
    const binding1 = {
      host: 'github.com',
      owner: '0xrbell',
      repo: 'singularity',
      number: 42,
      url: 'https://github.com/0xRBell/singularity/pull/42',
      title: 'Fix auth redirect',
      state: 'OPEN' as const,
      isDraft: false,
      reviewDecision: 'APPROVED',
      checksStatus: 'passing' as const,
      mergeable: 'MERGEABLE' as const,
      mergeStateStatus: 'CLEAN',
      headRefName: 'fix-auth',
      baseRefName: 'main',
      githubUpdatedAt: LATER,
      origin: 'manual' as const,
      fetchedAt: LATER,
      glance: 'ready' as const,
    };
    const pin = {
      host: 'github.com',
      owner: '0xrbell',
      repo: 'singularity',
      number: 42,
    };

    let state = applyCodeSessionWsEvent(
      emptyState(),
      makeEvent(1, 'code_session.created', { codeSession: session, mounts: [mount] }),
    );
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(2, 'code_session.pr_updated', {
        codeSessionId: 'cs_pr_1',
        worktreeId: 'wt_1',
        prStatus: {
          number: 99,
          title: 'Inspector PR',
          url: 'https://github.com/0xRBell/singularity/pull/99',
          state: 'OPEN',
          isDraft: false,
          checksStatus: 'pending',
        },
      }),
    );

    state = applyCodeSessionWsEvent(
      state,
      makeEvent(3, 'code_session.pull_requests_updated', {
        codeSessionId: 'cs_pr_1',
        pullRequestBindings: [binding1],
        pinnedPullRequest: pin,
        primaryPullRequest: binding1,
      }),
    );

    expect(state.sessions[0]?.pullRequestBindings).toEqual([binding1]);
    expect(state.sessions[0]?.pinnedPullRequest).toEqual(pin);
    expect(state.sessions[0]?.primaryPullRequest).toEqual(binding1);
    // prStatusBySession stays completely untouched
    expect(state.prStatusBySession['cs_pr_1']?.worktrees['wt_1']?.number).toBe(99);

    // Other session events preserve association fields
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(4, 'code_session.updated', {
        codeSession: { ...session, title: 'Renamed session' },
      }),
    );
    expect(state.sessions[0]?.title).toBe('Renamed session');
    expect(state.sessions[0]?.pullRequestBindings).toEqual([binding1]);
    expect(state.sessions[0]?.pinnedPullRequest).toEqual(pin);
    expect(state.sessions[0]?.primaryPullRequest).toEqual(binding1);

    state = applyCodeSessionWsEvent(
      state,
      makeEvent(5, 'code_session.archived', {
        codeSession: { ...session, status: 'archived' },
        removedWorktreeIds: ['wt_1'],
      }),
    );
    expect(state.sessions[0]?.status).toBe('archived');
    expect(state.sessions[0]?.pullRequestBindings).toEqual([binding1]);
    expect(state.sessions[0]?.pinnedPullRequest).toEqual(pin);
    expect(state.sessions[0]?.primaryPullRequest).toEqual(binding1);

    state = applyCodeSessionWsEvent(
      state,
      makeEvent(6, 'code_session.reopened', {
        codeSession: { ...session, status: 'active' },
        mounts: [mount],
        warnings: [],
      }),
    );
    expect(state.sessions[0]?.status).toBe('active');
    expect(state.sessions[0]?.pullRequestBindings).toEqual([binding1]);
    expect(state.sessions[0]?.pinnedPullRequest).toEqual(pin);
    expect(state.sessions[0]?.primaryPullRequest).toEqual(binding1);
  });
});

describe('code_session.checklist_updated WS event', () => {
  it('updates and clears checklist on the matching session and preserves it across code_session.updated (including checklist: null) and code_session.archived', () => {
    const session = makeSession({ id: 'cs_chk_1' });
    const mount = makeMount({ codeSessionId: 'cs_chk_1' });
    const checklist: Checklist = {
      items: [
        { title: 'Add schemas', status: 'completed' },
        { title: 'Wire UI', status: 'in_progress' },
      ],
      actorBotId: null,
      actorBotSlug: null,
      turnId: 'turn_1',
      updatedAt: LATER,
    };

    let state = applyCodeSessionWsEvent(
      emptyState(),
      makeEvent(1, 'code_session.created', { codeSession: session, mounts: [mount] }),
    );
    expect(state.sessions[0]?.checklist).toBeNull();

    state = applyCodeSessionWsEvent(
      state,
      makeEvent(2, 'code_session.checklist_updated', {
        codeSessionId: 'cs_chk_1',
        checklist,
      }),
    );
    expect(state.sessions[0]?.checklist).toEqual(checklist);

    // Omitted checklist on code_session.updated preserves existing checklist
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(3, 'code_session.updated', {
        codeSession: { ...session, title: 'Renamed with checklist' },
      }),
    );
    expect(state.sessions[0]?.title).toBe('Renamed with checklist');
    expect(state.sessions[0]?.checklist).toEqual(checklist);

    // Explicit checklist: null on code_session.updated (matching daemon wire payloads) preserves live checklist
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(4, 'code_session.updated', {
        codeSession: { ...session, title: 'Updated metadata', checklist: null },
        runtimeState: 'running',
      }),
    );
    expect(state.sessions[0]?.title).toBe('Updated metadata');
    expect(state.sessions[0]?.checklist).toEqual(checklist);

    // code_session.archived with checklist: null preserves already-delivered checklist
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(5, 'code_session.archived', {
        codeSession: { ...session, status: 'archived', checklist: null },
        removedWorktreeIds: ['wt_1'],
      }),
    );
    expect(state.sessions[0]?.status).toBe('archived');
    expect(state.sessions[0]?.checklist).toEqual(checklist);

    // Clearing checklist sets it to null
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(6, 'code_session.checklist_updated', {
        codeSessionId: 'cs_chk_1',
        checklist: null,
      }),
    );
    expect(state.sessions[0]?.checklist).toBeNull();
  });

  it('restores a persisted checklist cleanly on code_session.reopened', () => {
    const session = makeSession({ id: 'cs_chk_reopen', status: 'archived' });
    const mount = makeMount({ codeSessionId: 'cs_chk_reopen' });
    const persistedChecklist: Checklist = {
      items: [
        { title: 'Draft migration', status: 'completed' },
        { title: 'Verify rollback', status: 'skipped' },
      ],
      actorBotId: null,
      actorBotSlug: null,
      turnId: 'turn_old',
      updatedAt: LATER,
    };

    let state = applyCodeSessionWsEvent(
      emptyState(),
      makeEvent(1, 'code_session.created', {
        codeSession: { ...session, checklist: null },
        mounts: [],
      }),
    );
    expect(state.sessions[0]?.checklist).toBeNull();

    state = applyCodeSessionWsEvent(
      state,
      makeEvent(2, 'code_session.reopened', {
        codeSession: { ...session, status: 'active', checklist: persistedChecklist },
        mounts: [mount],
        warnings: [],
      }),
    );
    expect(state.sessions[0]?.status).toBe('active');
    expect(state.sessions[0]?.mounts).toHaveLength(1);
    expect(state.sessions[0]?.checklist).toEqual(persistedChecklist);
  });

  it('applies child_spawned, counterpart_message, and children_stopped tree events', () => {
    const parent = makeSession({ id: 'cs_parent', title: 'Parent' });
    const parentMount = makeMount({ codeSessionId: 'cs_parent' });
    let state = applyCodeSessionWsEvent(
      emptyState(),
      makeEvent(1, 'code_session.created', { codeSession: parent, mounts: [parentMount] }),
    );

    const child = makeSession({
      id: 'cs_child',
      parentCodeSessionId: 'cs_parent',
      title: 'Child',
      slug: 'child',
      autonomyPolicy: 'code_loose',
    });
    const childMount = makeMount({
      codeSessionId: 'cs_child',
      worktree: makeWorktree({ id: 'wt_child', createdByCodeSessionId: 'cs_child' }),
    });
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(2, 'code_session.child_spawned', {
        parentCodeSessionId: 'cs_parent',
        child,
        mounts: [childMount],
      }),
    );
    expect(state.sessions.map((session) => session.id).sort()).toEqual(['cs_child', 'cs_parent']);
    expect(state.sessions.find((session) => session.id === 'cs_parent')?.childCount).toBe(1);
    expect(state.sessions.find((session) => session.id === 'cs_child')?.parentCodeSessionId).toBe(
      'cs_parent',
    );

    const counterpart = {
      id: 'msg_tree_1',
      workspaceId: 'ws_1',
      codeSessionId: 'cs_parent',
      counterpartCodeSessionId: 'cs_child',
      authorKind: 'provider' as const,
      authorId: null,
      turnId: null,
      status: 'completed' as const,
      contentMd: 'Please inspect the API slice.',
      blocks: [],
      createdAt: LATER,
    };
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(3, 'code_session.counterpart_message', {
        fromCodeSessionId: 'cs_parent',
        toCodeSessionId: 'cs_child',
        message: counterpart,
      }),
    );
    expect(state.messagesBySession['cs_parent']?.[0]?.id).toBe('msg_tree_1');
    expect(state.messagesBySession['cs_child']?.[0]?.id).toBe('msg_tree_1');

    state = {
      ...state,
      sessions: state.sessions.map((session) =>
        session.id === 'cs_child' ? { ...session, runtimeState: 'running' } : session,
      ),
    };
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(4, 'code_session.children_stopped', {
        codeSessionId: 'cs_parent',
        stoppedSessionIds: ['cs_child'],
      }),
    );
    expect(state.sessions.find((session) => session.id === 'cs_child')?.runtimeState).toBe('idle');
  });

  it('updates Harness Agent runtime state, lastTurnStatus, and runsBySession on agent_run.updated events', () => {
    const harnessSession = makeSession({
      id: 'cs_harness_1',
      title: 'MCP Review',
      createdByActorKind: 'harness',
      createdByActorId: 'claude-code',
    });
    let state = applyCodeSessionWsEvent(
      emptyState(),
      makeEvent(1, 'code_session.created', { codeSession: harnessSession, mounts: [] }),
    );

    const baseRun: AgentRun = {
      id: 'run_1',
      workspaceId: 'ws_1',
      codeSessionId: 'cs_harness_1',
      turnId: 'turn_1',
      initiatorKind: 'harness',
      initiatorId: 'claude-code',
      status: 'running',
      output: null,
      stopReason: null,
      error: null,
      durationMs: 0,
      toolCallCount: 0,
      startedAt: NOW,
      completedAt: null,
      updatedAt: NOW,
    };

    // Run started
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(2, 'agent_run.updated', { run: baseRun, pendingApproval: null }),
    );
    expect(state.sessions[0]?.runtimeState).toBe('running');
    expect(state.runsBySession?.['cs_harness_1']?.map((r) => r.id)).toEqual(['run_1']);

    // Run pauses on Approval
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(3, 'agent_run.updated', {
        run: { ...baseRun, status: 'waiting_approval', updatedAt: LATER },
        pendingApproval: { id: 'appr_1', category: 'shell', title: 'Run git status' },
      }),
    );
    expect(state.sessions[0]?.runtimeState).toBe('waiting_approval');
    expect(state.sessions[0]?.pendingApprovalCount).toBe(1);

    // Approval resolved, run resumes
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(4, 'agent_run.updated', {
        run: { ...baseRun, status: 'running', updatedAt: LATER },
        pendingApproval: null,
      }),
    );
    expect(state.sessions[0]?.runtimeState).toBe('running');
    expect(state.sessions[0]?.pendingApprovalCount).toBe(0);

    // Run completes
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(5, 'agent_run.updated', {
        run: {
          ...baseRun,
          status: 'completed',
          output: 'All checks passed',
          durationMs: 12_500,
          toolCallCount: 4,
          completedAt: LATER,
          updatedAt: LATER,
        },
        pendingApproval: null,
      }),
    );
    expect(state.sessions[0]?.runtimeState).toBe('idle');
    expect(state.sessions[0]?.lastTurnStatus).toBe('completed');
    expect(state.runsBySession?.['cs_harness_1']?.[0]?.durationMs).toBe(12_500);

    // Start newer run_2, then receive stale cancelled event for run_1: run_2 must stay running
    const run2: AgentRun = {
      ...baseRun,
      id: 'run_2',
      turnId: 'turn_2',
      status: 'running',
      startedAt: LATER,
      updatedAt: LATER,
    };
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(6, 'agent_run.updated', { run: run2, pendingApproval: null }),
    );
    expect(state.sessions[0]?.runtimeState).toBe('running');

    state = applyCodeSessionWsEvent(
      state,
      makeEvent(7, 'agent_run.updated', {
        run: { ...baseRun, status: 'cancelled', updatedAt: LATER },
        pendingApproval: null,
      }),
    );
    expect(state.sessions[0]?.runtimeState).toBe('running');

    // Run_2 fails
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(8, 'agent_run.updated', {
        run: { ...run2, status: 'failed', error: 'Provider crashed', updatedAt: LATER },
        pendingApproval: null,
      }),
    );
    expect(state.sessions[0]?.runtimeState).toBe('idle');
    expect(state.sessions[0]?.lastTurnStatus).toBe('failed');

    // Deleting session cleans up runsBySession
    state = applyCodeSessionWsEvent(
      state,
      makeEvent(9, 'code_session.deleted', {
        codeSessionId: 'cs_harness_1',
        removedWorktreeIds: [],
      }),
    );
    expect(state.runsBySession?.['cs_harness_1']).toBeUndefined();
  });
});
