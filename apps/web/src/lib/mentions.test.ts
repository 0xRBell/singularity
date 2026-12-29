import { describe, expect, it } from 'vitest';
import {
  applyMentionSelection,
  findMentionTrigger,
  mentionSegmentAtOffset,
  segmentBotMentions,
  type ComposerBotRef,
} from './mentions';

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

const bots: ComposerBotRef[] = [
  { id: 'bot_1', slug: 'architect', name: 'Architect', description: 'System design' },
  { id: 'bot_2', slug: 'reviewer', name: 'Reviewer', description: 'Code reviews' },
];

describe('segmentBotMentions', () => {
  it('segments known @bot mentions case-insensitively including trailing punctuation', () => {
    const segments = segmentBotMentions('Hey @Architect, check with (@reviewer)!', bots);
    expect(segments).toEqual([
      { kind: 'text', text: 'Hey ' },
      {
        kind: 'mention',
        text: '@Architect',
        handle: 'architect',
        bot: bots[0],
        isAll: false,
        start: 4,
        end: 14,
      },
      { kind: 'text', text: ', check with (' },
      {
        kind: 'mention',
        text: '@reviewer',
        handle: 'reviewer',
        bot: bots[1],
        isAll: false,
        start: 28,
        end: 37,
      },
      { kind: 'text', text: ')!' },
    ]);
  });

  it('ignores emails, domains, scoped npm packages, unknown handles, and excluded active ranges', () => {
    expect(
      segmentBotMentions(
        'Email alice@architect.io or @architect.com or @architect/pkg or @unknown',
        bots,
      ),
    ).toEqual([
      {
        kind: 'text',
        text: 'Email alice@architect.io or @architect.com or @architect/pkg or @unknown',
      },
    ]);

    expect(
      segmentBotMentions('@architect', bots, { excludeStart: 0, excludeEnd: 10 }),
    ).toEqual([{ kind: 'text', text: '@architect' }]);
  });

  it('matches @all only when allowAll is enabled and hit-tests offsets', () => {
    expect(segmentBotMentions('Ping @all please', bots)).toEqual([
      { kind: 'text', text: 'Ping @all please' },
    ]);
    const withAll = segmentBotMentions('Ping @all please', bots, { allowAll: true });
    expect(withAll[1]).toMatchObject({
      kind: 'mention',
      text: '@all',
      handle: 'all',
      bot: null,
      isAll: true,
      start: 5,
      end: 9,
    });
    expect(mentionSegmentAtOffset(withAll, 5)?.isAll).toBe(true);
    expect(mentionSegmentAtOffset(withAll, 9)?.isAll).toBe(true);
    expect(mentionSegmentAtOffset(withAll, 10)).toBeNull();
  });
});
