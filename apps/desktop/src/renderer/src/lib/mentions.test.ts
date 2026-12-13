import { describe, expect, it } from 'vitest';
import { applyMentionSelection, findMentionTrigger } from './mentions';

describe('Composer @mention autocomplete helpers', () => {
  it('detects @ trigger at start of input or after whitespace/punctuation', () => {
    expect(findMentionTrigger('@res', 4)).toEqual({
      query: 'res',
      startIndex: 0,
      endIndex: 4,
    });
    expect(findMentionTrigger('Hey @co', 7)).toEqual({
      query: 'co',
      startIndex: 4,
      endIndex: 7,
    });
    expect(findMentionTrigger('(@', 2)).toEqual({
      query: '',
      startIndex: 1,
      endIndex: 2,
    });
  });

  it('does not trigger inside email addresses or mid-word', () => {
    expect(findMentionTrigger('alice@example', 13)).toBeNull();
    expect(findMentionTrigger('foo@bar', 7)).toBeNull();
  });

  it('applies mention selection and advances cursor past trailing space', () => {
    const text = 'Ask @re to check pricing';
    const match = findMentionTrigger(text, 7)!;
    expect(match).not.toBeNull();
    const res = applyMentionSelection(text, match, 'researcher');
    expect(res).toEqual({
      text: 'Ask @researcher  to check pricing',
      cursorPos: 16,
    });
  });
});
