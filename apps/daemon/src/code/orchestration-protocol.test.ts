import { describe, expect, it } from 'vitest';
import {
  detectOwnsOverlapWarnings,
  formatBriefOpeningContext,
  formatProposedSplitNote,
  ORCHESTRATION_PROTOCOL,
  parseStoredBrief,
} from './orchestration-protocol.js';

const brief = {
  goal: 'Add the tree runtime',
  owns: ['apps/daemon/src/code'],
  constraints: ['Stay inside the worktree'],
  acceptanceCheck: 'daemon tests pass',
  sharedDecisions: ['Children start in Auto'],
};

describe('orchestration protocol', () => {
  it('includes solo work, branch topology, provider discovery, inspection, human-readable Agent titles, and safe archiving', () => {
    expect(ORCHESTRATION_PROTOCOL).toContain('Work solo');
    expect(ORCHESTRATION_PROTOCOL).toContain('1–12 children');
    expect(ORCHESTRATION_PROTOCOL).toContain('do NOT merge unrelated child branches');
    expect(ORCHESTRATION_PROTOCOL).toContain('list_providers');
    expect(ORCHESTRATION_PROTOCOL).toContain('list_children');
    expect(ORCHESTRATION_PROTOCOL).toContain('read_child_session');
    expect(ORCHESTRATION_PROTOCOL).toContain('git diff');
    expect(ORCHESTRATION_PROTOCOL).toContain('Never silently guess');
    expect(ORCHESTRATION_PROTOCOL).toContain(
      'Do NOT call `archive_code_session` while a child has an open Pull Request',
    );
    expect(ORCHESTRATION_PROTOCOL).toContain('human-readable title');
    expect(ORCHESTRATION_PROTOCOL).toContain(
      'reserve raw `cs_...` IDs strictly for MCP tool calls',
    );
  });

  it('records a proposed split so a denial can leave it in the parent transcript', () => {
    const text = formatProposedSplitNote([
      { title: 'denied-child', brief: { ...brief, owns: ['src/denied'] } },
    ]);
    expect(text).toContain('## Proposed split');
    expect(text).toContain('denied-child: Add the tree runtime');
    expect(text).toContain('Owns: src/denied');
  });

  it('formats a snapshot Brief opening context including delivery mode', () => {
    const text = formatBriefOpeningContext({ ...brief, delivery: 'open_pr' });
    expect(text).toContain('Goal: Add the tree runtime');
    expect(text).toContain('Owns: apps/daemon/src/code');
    expect(text).toContain('Delivery: open_pr');
    expect(text).toContain('This Brief is a snapshot');

    expect(formatBriefOpeningContext({ ...brief, delivery: 'draft_pr' })).toContain(
      'Delivery: draft_pr',
    );
    expect(formatBriefOpeningContext({ ...brief, delivery: 'branch_only' })).toContain(
      'Delivery: branch_only',
    );
    expect(formatBriefOpeningContext({ ...brief, delivery: 'none' })).toContain('Delivery: none');
  });

  it('warns on overlapping owns without requiring a spawn block', () => {
    const warnings = detectOwnsOverlapWarnings([
      {
        title: 'api',
        brief: { ...brief, owns: ['packages/contracts'] },
      },
      {
        title: 'storage',
        brief: { ...brief, owns: ['packages/contracts/src/code-sessions.ts'] },
      },
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('api and storage overlap');
  });

  it('parses a stored Brief snapshot and ignores invalid JSON', () => {
    expect(parseStoredBrief(JSON.stringify(brief))?.goal).toBe(brief.goal);
    expect(parseStoredBrief('{')).toBeNull();
    expect(parseStoredBrief(null)).toBeNull();
  });
});
