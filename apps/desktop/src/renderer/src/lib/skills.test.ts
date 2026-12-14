import { describe, expect, it } from 'vitest';
import { applySkillSelection, findSkillTrigger } from './skills';

describe('Composer /skill autocomplete helpers', () => {
  it('detects / trigger at start of input or after whitespace', () => {
    expect(findSkillTrigger('/', 1)).toEqual({
      query: '',
      startIndex: 0,
      endIndex: 1,
    });
    expect(findSkillTrigger('/pr-rev', 7)).toEqual({
      query: 'pr-rev',
      startIndex: 0,
      endIndex: 7,
    });
    expect(findSkillTrigger('Please run /deploy', 18)).toEqual({
      query: 'deploy',
      startIndex: 11,
      endIndex: 18,
    });
    expect(findSkillTrigger('Line 1\n/code.rev', 16)).toEqual({
      query: 'code.rev',
      startIndex: 7,
      endIndex: 16,
    });
  });

  it('does not trigger inside URLs or file paths', () => {
    expect(findSkillTrigger('https://example.com/foo', 23)).toBeNull();
    expect(findSkillTrigger('shared/pricing.md', 17)).toBeNull();
    expect(findSkillTrigger('./skills/pr-review', 18)).toBeNull();
  });

  it('applies skill selection and advances cursor past trailing space', () => {
    const text = 'Run /pr on #42';
    const match = findSkillTrigger(text, 7)!;
    expect(match).not.toBeNull();
    const res = applySkillSelection(text, match, 'pr-review');
    expect(res).toEqual({
      text: 'Run /pr-review  on #42',
      cursorPos: 15,
    });
  });

  it('handles cursor at the middle of text without altering trailing characters', () => {
    const text = '/iss please triage';
    const match = findSkillTrigger(text, 4)!;
    const res = applySkillSelection(text, match, 'issue-triage');
    expect(res).toEqual({
      text: '/issue-triage  please triage',
      cursorPos: 14,
    });
  });
});
