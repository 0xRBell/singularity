import { describe, expect, it } from 'vitest';
import { parseInlineSpans, parseMarkdownBlocks } from './markdown';

describe('parseMarkdownBlocks', () => {
  it('parses headings, lists, paragraphs, and fenced code blocks', () => {
    const md = [
      '## Summary',
      '',
      'Here is **bold** and `inline()` code.',
      '',
      '- First item',
      '- Second *italic* item',
      '',
      '```ts',
      'const x = 1;',
      '```',
    ].join('\n');

    const blocks = parseMarkdownBlocks(md);
    expect(blocks).toHaveLength(4);
    expect(blocks[0]).toMatchObject({ kind: 'heading', level: 2 });
    expect(blocks[1]).toMatchObject({ kind: 'paragraph' });
    expect(blocks[2]).toMatchObject({ kind: 'list' });
    expect(blocks[3]).toEqual({ kind: 'code', lang: 'ts', code: 'const x = 1;' });
  });

  it('handles unclosed streaming code fences gracefully', () => {
    const blocks = parseMarkdownBlocks('```bash\npnpm test');
    expect(blocks).toEqual([{ kind: 'code', lang: 'bash', code: 'pnpm test' }]);
  });

  it.each(['```typescript title=example', '````', '## title\u2028suffix'])(
    'consumes an unsupported block marker as text: %j',
    (line) => {
      expect(parseMarkdownBlocks(line)).toEqual([
        { kind: 'paragraph', spans: [{ kind: 'text', text: line }] },
      ]);
      const paragraph = `Intro\n${line}\nMore text`;
      expect(parseMarkdownBlocks(`${paragraph}\n## Next\n\`\`\`ts\ncode\n\`\`\``)).toEqual([
        { kind: 'paragraph', spans: [{ kind: 'text', text: paragraph }] },
        { kind: 'heading', level: 2, spans: [{ kind: 'text', text: 'Next' }] },
        { kind: 'code', lang: 'ts', code: 'code' },
      ]);
    },
  );

  it('only creates links for http/https URLs and ignores javascript: URIs', () => {
    const safe = parseInlineSpans('[Docs](https://example.com/docs)');
    expect(safe).toEqual([
      { kind: 'link', text: 'Docs', href: 'https://example.com/docs' },
    ]);

    const unsafe = parseInlineSpans('[Click](javascript:alert(1))');
    expect(unsafe.every((s) => s.kind !== 'link')).toBe(true);
  });

  it('parses leading > lines into blockquote blocks with inline formatting', () => {
    const blocks = parseMarkdownBlocks('> Quoted **Channel** summary');
    expect(blocks).toEqual([
      {
        kind: 'blockquote',
        spans: [
          { kind: 'text', text: 'Quoted ' },
          { kind: 'bold', text: 'Channel' },
          { kind: 'text', text: ' summary' },
        ],
      },
    ]);
  });
});
