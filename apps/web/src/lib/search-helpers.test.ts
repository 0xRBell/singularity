import { describe, expect, it } from 'vitest';
import {
  buildCodeSessionSearchHits,
  buildProjectSearchHits,
  buildQuickJumpTargets,
  parseSearchSnippet,
  resolveProjectJumpTarget,
} from './search-helpers';

describe('parseSearchSnippet', () => {
  it('returns empty array for empty snippet', () => {
    expect(parseSearchSnippet('')).toEqual([]);
  });

  it('returns single unhighlighted segment when there are no delimiters', () => {
    expect(parseSearchSnippet('Plain search result text')).toEqual([
      { text: 'Plain search result text', highlight: false },
    ]);
  });

  it('splits multiple [[...]] highlighted segments safely while keeping HTML literal', () => {
    const input = 'Found [[pricing]] matrix for <script>alert(1)</script> [[launch]]!';
    expect(parseSearchSnippet(input)).toEqual([
      { text: 'Found ', highlight: false },
      { text: 'pricing', highlight: true },
      { text: ' matrix for <script>alert(1)</script> ', highlight: false },
      { text: 'launch', highlight: true },
      { text: '!', highlight: false },
    ]);
  });
});

describe('buildQuickJumpTargets', () => {
  it('assigns slot 1 to Approvals Inbox, then Channels, then Bots, capped at 9 slots', () => {
    const targets = buildQuickJumpTargets({
      channels: [
        { id: 'ch_1', title: 'launch' },
        { id: 'ch_2', title: 'engineering' },
      ],
      bots: [
        { id: 'bot_1', name: 'Researcher', slug: 'researcher' },
        { id: 'bot_2', name: 'Writer', slug: 'writer' },
      ],
    });

    expect(targets).toEqual([
      { slot: 1, kind: 'approvals', id: 'approvals', label: 'Approvals Inbox' },
      { slot: 2, kind: 'channel', id: 'ch_1', label: '#launch' },
      { slot: 3, kind: 'channel', id: 'ch_2', label: '#engineering' },
      { slot: 4, kind: 'bot', id: 'bot_1', label: 'Researcher' },
      { slot: 5, kind: 'bot', id: 'bot_2', label: 'Writer' },
    ]);

    const many = buildQuickJumpTargets({
      channels: Array.from({ length: 12 }, (_, i) => ({ id: `c_${i}`, title: `chan-${i}` })),
      bots: [{ id: 'b_1', name: 'Bot', slug: 'bot' }],
    });
    expect(many).toHaveLength(9);
    expect(many[8]?.slot).toBe(9);
  });
});

describe('Code Surface Cmd+K helpers', () => {
  const projects = [
    { id: 'proj_1', name: 'singularity', rootPath: '/dev/singularity', defaultBranch: 'main' },
    { id: 'proj_2', name: 'docs-site', rootPath: '/dev/docs-site', defaultBranch: 'main' },
  ];
  const sessions = [
    {
      id: 'cs_1',
      title: 'Fix auth bug',
      slug: 'fix-auth-bug',
      status: 'active' as const,
      mounts: [{ worktree: { projectId: 'proj_1' } }],
    },
    {
      id: 'cs_2',
      title: 'Old refactor',
      slug: 'old-refactor',
      status: 'archived' as const,
      mounts: [{ worktree: { projectId: 'proj_1' } }],
    },
  ];

  it('filters Projects and Code Sessions and excludes archived sessions on empty query', () => {
    expect(buildProjectSearchHits(projects, 'doc').map((p) => p.id)).toEqual(['proj_2']);
    expect(buildCodeSessionSearchHits(sessions, '').map((s) => s.id)).toEqual(['cs_1']);
    expect(buildCodeSessionSearchHits(sessions, 'refactor').map((s) => s.id)).toEqual(['cs_2']);
    expect(buildCodeSessionSearchHits(sessions, 'auth')[0]?.projectIds).toEqual(['proj_1']);
  });

  it('resolves project jump to active session or new session modal when empty', () => {
    expect(resolveProjectJumpTarget('proj_1', sessions)).toEqual({
      kind: 'session',
      codeSessionId: 'cs_1',
      projectId: 'proj_1',
    });
    expect(resolveProjectJumpTarget('proj_2', sessions)).toEqual({
      kind: 'new_session',
      projectId: 'proj_2',
    });
  });
});
