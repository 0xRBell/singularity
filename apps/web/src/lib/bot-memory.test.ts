import { describe, expect, it } from 'vitest';
import {
  classifyBotMemoryPath,
  groupActiveBotMemoryFiles,
  typedMemoryPath,
} from './bot-memory';

describe('classifyBotMemoryPath', () => {
  it('classifies Hot, typed, archive, handoff, and legacy paths', () => {
    expect(classifyBotMemoryPath('MEMORY.md')).toBe('index');
    expect(classifyBotMemoryPath('semantic/preferences.md')).toBe('semantic');
    expect(classifyBotMemoryPath('procedural/release.md')).toBe('procedural');
    expect(classifyBotMemoryPath('episodic/2026-12-30-decision.md')).toBe('episodic');
    expect(classifyBotMemoryPath('archive/old.md')).toBe('archive');
    expect(classifyBotMemoryPath('handoff-conv.md')).toBe('handoff');
    expect(classifyBotMemoryPath('topics/dns.md')).toBe('unclassified');
  });
});

describe('groupActiveBotMemoryFiles', () => {
  it('groups Warm files and omits the Hot index', () => {
    expect(
      groupActiveBotMemoryFiles([
        'MEMORY.md',
        'semantic/preferences.md',
        'legacy.md',
        'episodic/2026-01-01-kickoff.md',
      ]),
    ).toEqual({
      semantic: ['semantic/preferences.md'],
      procedural: [],
      episodic: ['episodic/2026-01-01-kickoff.md'],
      unclassified: ['legacy.md'],
    });
  });
});

describe('typedMemoryPath', () => {
  it('prefixes typed notes and leaves unclassified names unchanged', () => {
    expect(typedMemoryPath('semantic', 'preferences')).toBe('semantic/preferences.md');
    expect(typedMemoryPath('procedural', 'procedural/release.md')).toBe(
      'procedural/release.md',
    );
    expect(typedMemoryPath('unclassified', 'topics/dns.md')).toBe('topics/dns.md');
  });
});
