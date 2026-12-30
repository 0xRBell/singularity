import { describe, expect, it } from 'vitest';
import type {
  Checklist,
  CodeMessage,
  CodeSessionSummary,
  Message,
  MessageBlock,
} from '@singularity/contracts';
import { projectChatCodeSessions } from './chat-code-sessions';
import {
  classifyWorkingPhaseFromTool,
  createStatusSmoother,
  deriveCodeSessionWorkingStatus,
  deriveConversationWorkingStatus,
  deriveSessionsChipWorkingStatus,
  deriveTurnWorkingStatus,
  formatElapsedTime,
  type WorkingStatusModel,
} from './working-status';

const T0 = '2026-12-26T12:00:00.000Z';

function makeChecklist(items: Checklist['items']): Checklist {
  return {
    items,
    actorBotId: null,
    actorBotSlug: null,
    turnId: 'turn_1',
    updatedAt: T0,
  };
}

function makeSession(overrides: Partial<CodeSessionSummary> = {}): CodeSessionSummary {
  return {
    id: 'cs_1',
    workspaceId: 'ws_1',
    parentCodeSessionId: null,
    title: 'Upgrade working indicators',
    slug: 'upgrade-working-indicators',
    lifecycle: 'collaborative',
    providerProfileId: 'prof_1',
    model: 'claude-sonnet-4',
    effort: 'medium',
    autonomyPolicy: 'code_default',
    approvalRules: [],
    codeMode: 'unsupported',
    status: 'active',
    briefJson: null,
    linkedConversationId: 'conv_1',
    linkedBotId: 'bot_1',
    checklist: null,
    createdAt: T0,
    updatedAt: T0,
    mounts: [],
    runtimeState: 'idle',
    lastTurnStatus: null,
    pendingApprovalCount: 0,
    pullRequestBindings: [],
    pinnedPullRequest: null,
    primaryPullRequest: null,
    ...overrides,
  };
}

describe('classifyWorkingPhaseFromTool', () => {
  it('classifies file reads, searches, edits, test runners, build/git commands, and fallback tools', () => {
    expect(
      classifyWorkingPhaseFromTool('read_file', { path: 'apps/desktop/src/App.svelte' }),
    ).toEqual({
      phase: 'reading',
      label: 'Reading App.svelte…',
      announcement: 'Reading files',
    });

    expect(classifyWorkingPhaseFromTool('list_dir')).toEqual({
      phase: 'reading',
      label: 'Reading files…',
      announcement: 'Reading files',
    });

    expect(classifyWorkingPhaseFromTool('grep_search', { query: 'animate-pulse' })).toEqual({
      phase: 'searching',
      label: 'Searching codebase…',
      announcement: 'Searching codebase',
    });

    expect(classifyWorkingPhaseFromTool('search_web', { query: 'daisyui v5' })).toEqual({
      phase: 'searching',
      label: 'Searching web…',
      announcement: 'Searching web',
    });

    expect(
      classifyWorkingPhaseFromTool('edit_file', { filePath: 'src/lib/working-status.ts' }),
    ).toEqual({
      phase: 'editing',
      label: 'Editing working-status.ts…',
      announcement: 'Editing files',
    });

    expect(
      classifyWorkingPhaseFromTool('run_command', { command: 'mise exec -- pnpm test' }),
    ).toEqual({
      phase: 'running_tests',
      label: 'Running tests…',
      announcement: 'Running tests',
    });

    expect(classifyWorkingPhaseFromTool('bash', { cmd: 'npx vitest run src/foo.test.ts' })).toEqual(
      {
        phase: 'running_tests',
        label: 'Running tests…',
        announcement: 'Running tests',
      },
    );

    expect(
      classifyWorkingPhaseFromTool('run_command', { command: 'mise exec -- pnpm typecheck' }),
    ).toEqual({
      phase: 'running_tests',
      label: 'Running typecheck…',
      announcement: 'Running typecheck',
    });

    expect(
      classifyWorkingPhaseFromTool('run_command', { command: 'mise exec -- pnpm build' }),
    ).toEqual({
      phase: 'running_command',
      label: 'Building project…',
      announcement: 'Building project',
    });

    expect(classifyWorkingPhaseFromTool('run_command', { command: 'git status' })).toEqual({
      phase: 'reading',
      label: 'Inspecting Git status…',
      announcement: 'Inspecting Git status',
    });

    expect(classifyWorkingPhaseFromTool('open_pull_request')).toEqual({
      phase: 'running_command',
      label: 'Opening Pull Request…',
      announcement: 'Opening Pull Request',
    });

    expect(classifyWorkingPhaseFromTool('run_command', { command: 'ls -la' })).toEqual({
      phase: 'running_command',
      label: 'Running command…',
      announcement: 'Running command',
    });

    expect(classifyWorkingPhaseFromTool('linear_create_issue')).toEqual({
      phase: 'running_command',
      label: 'Running linear_create_issue…',
      announcement: 'Running tool',
    });
  });
});

describe('deriveTurnWorkingStatus', () => {
  it('prioritizes waiting_approval over running blocks', () => {
    const status = deriveTurnWorkingStatus({
      blocks: [
        {
          kind: 'tool_call',
          callId: 'c1',
          name: 'run_command',
          input: { command: 'pnpm test' },
          status: 'running',
        },
      ],
      status: 'streaming',
      pendingApprovalCount: 1,
      startedAt: T0,
    });
    expect(status.phase).toBe('waiting_approval');
    expect(status.label).toBe('Waiting for Approval');
    expect(status.animation).toBe('steady_warn');
    expect(status.shimmerLabel).toBe(false);
    expect(status.isActive).toBe(false);
  });

  it('derives active tool status with real checklist counter and falls back cleanly', () => {
    const checklist = makeChecklist([
      { title: 'Inspect indicators', status: 'completed' },
      { title: 'Implement shared indicator', status: 'in_progress' },
      { title: 'Verify build', status: 'pending' },
    ]);

    const editing = deriveTurnWorkingStatus({
      blocks: [
        {
          kind: 'tool_call',
          callId: 'c1',
          name: 'edit_file',
          input: { path: 'WorkingIndicator.svelte' },
          status: 'running',
        },
      ],
      status: 'streaming',
      checklist,
      startedAt: T0,
    });
    expect(editing).toMatchObject({
      phase: 'editing',
      label: 'Editing WorkingIndicator.svelte…',
      animation: 'edit',
      shimmerLabel: true,
      isActive: true,
      checklistCounter: '1/3',
      startedAt: T0,
    });

    // When no tool is actively running, uses real active checklist step title
    const betweenTools = deriveTurnWorkingStatus({
      blocks: [
        {
          kind: 'tool_call',
          callId: 'c1',
          name: 'edit_file',
          input: { path: 'WorkingIndicator.svelte' },
          status: 'completed',
        },
      ],
      status: 'streaming',
      checklist,
    });
    expect(betweenTools).toMatchObject({
      phase: 'working',
      label: 'Implement shared indicator',
      checklistCounter: '1/3',
      isActive: true,
    });

    // Trailing thought with no active checklist item -> Thinking…
    const thinking = deriveTurnWorkingStatus({
      blocks: [{ kind: 'thought', text: 'Weighing motion curves' }],
      status: 'streaming',
    });
    expect(thinking).toMatchObject({
      phase: 'thinking',
      label: 'Thinking…',
      animation: 'dot_wave',
      isActive: true,
    });

    // Streaming final text after completed tool work -> Finishing up…
    const finishing = deriveTurnWorkingStatus({
      blocks: [
        { kind: 'tool_call', callId: 'c1', name: 'read_file', status: 'completed' },
        { kind: 'text', text: 'Here is what I updated.' },
      ],
      status: 'streaming',
    });
    expect(finishing).toMatchObject({
      phase: 'finishing',
      label: 'Finishing up…',
      animation: 'breathe_ring',
      isActive: true,
    });

    // No signals yet -> honest generic Working…
    const generic = deriveTurnWorkingStatus({
      blocks: [],
      status: 'streaming',
    });
    expect(generic).toMatchObject({
      phase: 'working',
      label: 'Working…',
      animation: 'breathe_ring',
      isActive: true,
    });
  });

  it('returns static semantic states for failed, interrupted, and completed turns', () => {
    const failed = deriveTurnWorkingStatus({ blocks: [], status: 'failed' });
    expect(failed).toMatchObject({
      phase: 'error',
      label: 'Failed',
      animation: 'static',
      tone: 'error',
      isActive: false,
      shimmerLabel: false,
    });

    const interrupted = deriveTurnWorkingStatus({ blocks: [], status: 'interrupted' });
    expect(interrupted).toMatchObject({
      phase: 'interrupted',
      label: 'Stopped',
      animation: 'static',
      isActive: false,
    });

    const done = deriveTurnWorkingStatus({ blocks: [], status: 'completed' });
    expect(done).toMatchObject({
      phase: 'done',
      label: 'Done',
      animation: 'static',
      tone: 'success',
      isActive: false,
    });
  });
});

describe('deriveCodeSessionWorkingStatus & deriveConversationWorkingStatus', () => {
  it('reads live streaming blocks or fallback streaming message for a running Code Session', () => {
    const session = makeSession({
      runtimeState: 'running',
      checklist: makeChecklist([
        { title: 'Run tests', status: 'in_progress' },
        { title: 'Open PR', status: 'pending' },
      ]),
    });

    const fromStream = deriveCodeSessionWorkingStatus({
      session,
      streaming: {
        messageId: 'm1',
        turnId: 't1',
        contentMd: '',
        startedAt: T0,
        blocks: [
          {
            kind: 'tool_call',
            callId: 'tc1',
            name: 'run_command',
            input: { command: 'pnpm test' },
            status: 'running',
          },
        ],
      },
    });
    expect(fromStream).toMatchObject({
      phase: 'running_tests',
      label: 'Running tests…',
      checklistCounter: '0/2',
      startedAt: T0,
    });

    const fallbackMsg: CodeMessage = {
      id: 'm1',
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 't1',
      status: 'streaming',
      contentMd: '',
      blocks: [{ kind: 'tool_call', callId: 'tc2', name: 'grep', status: 'running' }],
      createdAt: T0,
    };

    const fromLoadedMessages = deriveCodeSessionWorkingStatus({
      session,
      streaming: null,
      messages: [fallbackMsg],
    });
    expect(fromLoadedMessages).toMatchObject({
      phase: 'searching',
      label: 'Searching codebase…',
      startedAt: T0,
    });
  });

  it('derives archived, idle, failed, and waiting_approval states for Code Sessions', () => {
    expect(
      deriveCodeSessionWorkingStatus({ session: makeSession({ status: 'archived' }) }).phase,
    ).toBe('archived');
    expect(
      deriveCodeSessionWorkingStatus({ session: makeSession({ runtimeState: 'idle' }) }).phase,
    ).toBe('idle');
    expect(
      deriveCodeSessionWorkingStatus({
        session: makeSession({ runtimeState: 'idle', lastTurnStatus: 'failed' }),
      }).phase,
    ).toBe('error');
    expect(
      deriveCodeSessionWorkingStatus({
        session: makeSession({ runtimeState: 'running' }),
        pendingApprovalCount: 2,
      }).phase,
    ).toBe('waiting_approval');
  });

  it('derives conversation status from active turns, streaming blocks, and multi-bot channels', () => {
    const blocks: MessageBlock[] = [
      {
        kind: 'tool_call',
        callId: 'c1',
        name: 'read_file',
        input: { path: 'README.md' },
        status: 'running',
      },
    ];
    const msg: Message = {
      id: 'msg_1',
      workspaceId: 'ws_1',
      conversationId: 'conv_1',
      actor: { kind: 'bot', id: 'bot_1' },
      turnId: 'turn_1',
      providerProfileId: 'prof_1',
      status: 'streaming',
      contentMd: '',
      blocks,
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: T0,
      updatedAt: T0,
    };

    const singleBot = deriveConversationWorkingStatus({
      botStatus: 'thinking',
      activeTurns: [{ turnId: 'turn_1', messageId: 'msg_1', botId: 'bot_1', startedAt: T0 }],
      messages: [msg],
    });
    expect(singleBot).toMatchObject({
      phase: 'reading',
      label: 'Reading README.md…',
      startedAt: T0,
    });

    const multiBotChannel = deriveConversationWorkingStatus({
      isChannel: true,
      activeTurns: [
        { turnId: 't1', messageId: 'm1', botId: 'bot_1', startedAt: T0 },
        { turnId: 't2', messageId: 'm2', botId: 'bot_2', startedAt: T0 },
      ],
    });
    expect(multiBotChannel).toMatchObject({
      phase: 'working',
      label: '2 Bots working…',
    });
  });

  it('inherits the active phase for the sessions chip when a single Agent is running', () => {
    const session = makeSession({ runtimeState: 'running' });
    const projection = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'direct_chat',
      directChatBotId: 'bot_1',
      sessions: [session],
    });
    const chipStatus = deriveSessionsChipWorkingStatus({
      projection,
      streamingBySession: {
        cs_1: {
          messageId: 'm1',
          turnId: 't1',
          contentMd: '',
          blocks: [{ kind: 'tool_call', callId: 'c1', name: 'edit_file', status: 'running' }],
        },
      },
    });
    expect(chipStatus.phase).toBe('editing');
    expect(chipStatus.label).toBe(projection.chip.label);
  });
});

describe('formatElapsedTime', () => {
  it('formats elapsed durations in seconds, minutes, and hours without flashing 0s', () => {
    const base = Date.parse(T0);
    expect(formatElapsedTime(T0, base + 400)).toBeNull();
    expect(formatElapsedTime(T0, base + 5_000)).toBe('5s');
    expect(formatElapsedTime(T0, base + 65_000)).toBe('1m 05s');
    expect(formatElapsedTime(T0, base + 3_720_000)).toBe('1h 02m');
    expect(formatElapsedTime('invalid', base)).toBeNull();
  });
});

describe('createStatusSmoother', () => {
  it('commits fallback upgrades and approval/terminal changes immediately while throttling rapid tool swaps', () => {
    let clock = 1000;
    const scheduled: Array<() => void> = [];
    let scheduledDelay = 0;
    const updates: Array<{ status: WorkingStatusModel; announcement: string | null }> = [];

    const smoother = createStatusSmoother({
      minDwellMs: 320,
      announceCooldownMs: 1600,
      now: () => clock,
      schedule: (fn, ms) => {
        scheduled.push(fn);
        scheduledDelay = ms;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      cancel: () => {
        scheduled.length = 0;
      },
      onChange: (status, announcement) => {
        updates.push({ status, announcement });
      },
    });

    // 1. Initial generic Working… commits immediately
    const working = deriveTurnWorkingStatus({ blocks: [], status: 'streaming' });
    smoother.push(working);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.status.label).toBe('Working…');
    expect(updates[0]?.announcement).toBe('Working');

    // 2. Fast upgrade from generic Working… -> Reading a.ts… commits immediately
    clock += 40;
    const readingA = deriveTurnWorkingStatus({
      blocks: [
        {
          kind: 'tool_call',
          callId: 'c1',
          name: 'read_file',
          input: { path: 'a.ts' },
          status: 'running',
        },
      ],
      status: 'streaming',
    });
    smoother.push(readingA);
    expect(updates).toHaveLength(2);
    expect(updates[1]?.status.label).toBe('Reading a.ts…');
    // Screen reader announcement respects cooldown (doesn't spam after 40ms)
    expect(updates[1]?.announcement).toBe('Working');

    // 3. Rapid lateral swaps within dwell window are coalesced, not strobed
    clock += 50;
    const readingB = deriveTurnWorkingStatus({
      blocks: [
        {
          kind: 'tool_call',
          callId: 'c2',
          name: 'read_file',
          input: { path: 'b.ts' },
          status: 'running',
        },
      ],
      status: 'streaming',
    });
    smoother.push(readingB);
    expect(updates).toHaveLength(2);
    expect(scheduledDelay).toBe(270);

    clock += 50;
    const editingC = deriveTurnWorkingStatus({
      blocks: [
        {
          kind: 'tool_call',
          callId: 'c3',
          name: 'edit_file',
          input: { path: 'c.ts' },
          status: 'running',
        },
      ],
      status: 'streaming',
    });
    smoother.push(editingC);
    expect(updates).toHaveLength(2);

    // Dwell window elapses -> commits latest coalesced status (Editing c.ts…)
    clock += 270;
    const flush = scheduled.shift();
    expect(flush).toBeDefined();
    flush?.();
    expect(updates).toHaveLength(3);
    expect(updates[2]?.status.label).toBe('Editing c.ts…');

    // 4. Waiting for Approval ALWAYS bypasses dwell window and announces immediately
    clock += 20;
    const approval = deriveTurnWorkingStatus({
      blocks: [],
      status: 'streaming',
      pendingApprovalCount: 1,
    });
    smoother.push(approval);
    expect(updates).toHaveLength(4);
    expect(updates[3]?.status.phase).toBe('waiting_approval');
    expect(updates[3]?.announcement).toBe('Waiting for Approval');

    smoother.dispose();
  });
});
