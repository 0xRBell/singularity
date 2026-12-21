import { describe, expect, it } from 'vitest';
import { parseBotMentions } from './mentions.js';

describe('Code-block-safe @botname mention parser', () => {
  it('parses valid @slug mentions and @all in order while deduplicating and lowercasing', () => {
    const res = parseBotMentions(
      'Hey @Researcher and @coder_1, please sync with @researcher and @all!',
    );
    expect(res).toEqual({
      mentions: ['researcher', 'coder_1'],
      hasAll: true,
    });
  });

  it('allows punctuation immediately after a mention (comma, period, colon, parens)', () => {
    const res = parseBotMentions(
      '(@architect): check with @writer, @reviewer. Also @builder? Yes!',
    );
    expect(res).toEqual({
      mentions: ['architect', 'writer', 'reviewer', 'builder'],
      hasAll: false,
    });
  });

  it('ignores mentions inside fenced backtick and tilde code blocks (including unclosed fences)', () => {
    const md = [
      'Ping @alpha outside.',
      '```ts',
      '// @beta should be ignored',
      'const handle = "@gamma";',
      '```',
      '~~~bash',
      'echo @delta @all',
      '~~~',
      'Real ping: @epsilon',
      '```',
      '@unclosed_bot should be ignored too',
    ].join('\n');

    expect(parseBotMentions(md)).toEqual({
      mentions: ['alpha', 'epsilon'],
      hasAll: false,
    });
  });

  it('ignores mentions inside single- and multi-backtick inline code spans', () => {
    const md =
      'Use `@ignored_one` or ``some `@ignored_two` code`` then ask @real_bot and `@all`.';
    expect(parseBotMentions(md)).toEqual({
      mentions: ['real_bot'],
      hasAll: false,
    });
  });

  it('ignores email addresses, domain suffixes, and URLs containing @', () => {
    const md = [
      'Email alice@researcher.io or bob+dev@coder.com or <mailto:ops@writer.dev>.',
      'See https://github.com/@builder/repo and [profile](https://example.com/@architect).',
      'Standalone domain @example.com should not trigger.',
      'Actual ping: @reviewer please look.',
    ].join('\n');

    expect(parseBotMentions(md)).toEqual({
      mentions: ['reviewer'],
      hasAll: false,
    });
  });

  it('ignores scoped npm package tokens like @types/node while still matching real @bot mentions', () => {
    const md =
      'Upgrade @types/node and @lucide/svelte and @singularity/contracts, then ask @architect to review.';
    expect(parseBotMentions(md)).toEqual({
      mentions: ['architect'],
      hasAll: false,
    });
  });

  it('handles pathological unclosed markdown links in linear time without ReDoS', () => {
    const start = Date.now();
    const adversarial = `[a](${'a'.repeat(5000)}! @researcher`;
    const res = parseBotMentions(adversarial);
    const elapsedMs = Date.now() - start;
    expect(res).toEqual({ mentions: ['researcher'], hasAll: false });
    expect(elapsedMs).toBeLessThan(200);
  });
});
