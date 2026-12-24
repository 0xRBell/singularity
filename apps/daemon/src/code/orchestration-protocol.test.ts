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
  it('includes solo work, wave splits, branch-ref inspection, and no silent guesses', () => {
    expect(ORCHESTRATION_PROTOCOL).toContain('Work solo');
    expect(ORCHESTRATION_PROTOCOL).toContain('1–12 children');
    expect(ORCHESTRATION_PROTOCOL).toContain('git diff');
    expect(ORCHESTRATION_PROTOCOL).toContain('Never silently guess');
  });

  it('records a proposed split so a denial can leave it in the parent transcript', () => {
    const text = formatProposedSplitNote([
      { title: 'denied-child', brief: { ...brief, owns: ['src/denied'] } },
    ]);
    expect(text).toContain('## Proposed split');
    expect(text).toContain('denied-child: Add the tree runtime');
    expect(text).toContain('Owns: src/denied');
  });

  it('formats a snapshot Brief opening context', () => {
    const text = formatBriefOpeningContext(brief);
    expect(text).toContain('Goal: Add the tree runtime');
    expect(text).toContain('Owns: apps/daemon/src/code');
    expect(text).toContain('This Brief is a snapshot');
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
