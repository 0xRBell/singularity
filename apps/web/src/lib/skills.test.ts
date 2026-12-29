import { describe, expect, it } from 'vitest';
import {
  applySkillSelection,
  findSkillTrigger,
  segmentComposerSkills,
  skillSegmentAtOffset,
} from './skills';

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

const skills = [
  { name: 'pr-review', description: 'Review PRs carefully' },
  { name: 'issue-triage', description: 'Sort incoming issues' },
];

describe('segmentComposerSkills', () => {
  it('marks whitespace-bounded exact skill names and preserves surrounding text', () => {
    const segments = segmentComposerSkills('Run /pr-review on #42', skills);
    expect(segments).toEqual([
      { kind: 'text', text: 'Run ' },
      {
        kind: 'skill',
        text: '/pr-review',
        name: 'pr-review',
        description: 'Review PRs carefully',
        start: 4,
        end: 14,
      },
      { kind: 'text', text: ' on #42' },
    ]);
  });

  it('matches skill names case-insensitively without rewriting the typed token', () => {
    const segments = segmentComposerSkills('/PR-Review\nthen /issue-triage ', skills);
    expect(segments.map((segment) => segment.text)).toEqual([
      '/PR-Review',
      '\nthen ',
      '/issue-triage',
      ' ',
    ]);
    expect(segments[0]).toMatchObject({ kind: 'skill', name: 'pr-review' });
  });

  it('leaves prefixes, unknown tokens, and the active autocomplete range as plain text', () => {
    expect(segmentComposerSkills('/pr please', skills)).toEqual([
      { kind: 'text', text: '/pr please' },
    ]);
    expect(segmentComposerSkills('see /missing next', skills)).toEqual([
      { kind: 'text', text: 'see /missing next' },
    ]);
    expect(segmentComposerSkills('/pr-review', skills, { excludeStart: 0, excludeEnd: 10 })).toEqual([
      { kind: 'text', text: '/pr-review' },
    ]);
  });

  it('hit-tests the token and the boundary just after it', () => {
    const segments = segmentComposerSkills('/pr-review next', skills);
    expect(skillSegmentAtOffset(segments, 0)?.name).toBe('pr-review');
    expect(skillSegmentAtOffset(segments, 10)?.name).toBe('pr-review');
    expect(skillSegmentAtOffset(segments, 11)).toBeNull();
  });
});
