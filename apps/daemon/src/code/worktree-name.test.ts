import { describe, expect, it } from 'vitest';
import {
  generateManagedWorktreeName,
  WORKTREE_NAME_ADJECTIVES,
  WORKTREE_NAME_NOUNS,
  WORKTREE_NAME_PATTERN,
  WORKTREE_NAME_VERBS,
} from './worktree-name.js';

describe('generateManagedWorktreeName', () => {
  it('builds adjective-verb-noun-number names from the word lists', () => {
    const picks = [0, 1, 2, 32];
    const name = generateManagedWorktreeName(() => {
      const next = picks.shift();
      if (next === undefined) {
        throw new Error('generateManagedWorktreeName requested too many random values');
      }
      return next;
    });

    expect(name).toBe(
      `${WORKTREE_NAME_ADJECTIVES[0]}-${WORKTREE_NAME_VERBS[1]}-${WORKTREE_NAME_NOUNS[2]}-42`,
    );
    expect(name).toMatch(WORKTREE_NAME_PATTERN);
    expect(picks).toEqual([]);
  });

  it('keeps generated names git-safe and independent of prompt text', () => {
    const names = new Set<string>();
    for (let i = 0; i < 40; i += 1) {
      const name = generateManagedWorktreeName();
      expect(name).toMatch(WORKTREE_NAME_PATTERN);
      expect(name.includes('ux-guru')).toBe(false);
      names.add(name);
    }
    expect(names.size).toBeGreaterThan(1);
  });
});
