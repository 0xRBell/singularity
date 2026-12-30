import { describe, expect, it } from 'vitest';
import {
  classifyBotMemoryPath,
  formatGardenFileList,
  groupBotMemoryFiles,
} from './bot-memory.js';

describe('classifyBotMemoryPath', () => {
  it('classifies Hot, typed Warm, Cold, handoff, and legacy files', () => {
    expect(classifyBotMemoryPath('MEMORY.md')).toBe('index');
    expect(classifyBotMemoryPath('semantic/preferences.md')).toBe('semantic');
    expect(classifyBotMemoryPath('procedural/verify-build.md')).toBe('procedural');
    expect(classifyBotMemoryPath('episodic/2026-12-30-rotation.md')).toBe('episodic');
    expect(classifyBotMemoryPath('archive/old.md')).toBe('archive');
    expect(classifyBotMemoryPath('handoff-conv1.md')).toBe('handoff');
    expect(classifyBotMemoryPath('topics/dns.md')).toBe('unclassified');
    expect(classifyBotMemoryPath('preferences.md')).toBe('unclassified');
  });
});

describe('groupBotMemoryFiles', () => {
  it('groups active files by cognitive type and drops handoff artifacts', () => {
    const groups = groupBotMemoryFiles([
      'MEMORY.md',
      'semantic/preferences.md',
      'procedural/release.md',
      'episodic/2026-01-01-kickoff.md',
      'legacy.md',
      'archive/old.md',
      'handoff-conv.md',
    ]);
    expect(groups.index).toEqual(['MEMORY.md']);
    expect(groups.semantic).toEqual(['semantic/preferences.md']);
    expect(groups.procedural).toEqual(['procedural/release.md']);
    expect(groups.episodic).toEqual(['episodic/2026-01-01-kickoff.md']);
    expect(groups.unclassified).toEqual(['legacy.md']);
    expect(groups.archive).toEqual(['archive/old.md']);
  });
});

describe('formatGardenFileList', () => {
  it('renders typed sections for the gardening prompt', () => {
    const lines = formatGardenFileList([
      'MEMORY.md',
      'legacy.md',
      'semantic/preferences.md',
    ]);
    expect(lines).toEqual([
      'Hot index (1):',
      '- MEMORY.md',
      'Semantic Memory (1):',
      '- semantic/preferences.md',
      'Unclassified Warm files (1):',
      '- legacy.md',
    ]);
  });
});
