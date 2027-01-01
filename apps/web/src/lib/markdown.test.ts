import { describe, expect, it } from 'vitest';
import {
  parseFileRef,
  parseGitHubPrUrl,
  parseMarkdownBlocks,
  parseMarkdownBlocksCached,
} from './markdown';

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
    expect(blocks[1]).toEqual({
      kind: 'paragraph',
      spans: [
        { kind: 'text', text: 'Here is ' },
        { kind: 'bold', children: [{ kind: 'text', text: 'bold' }] },
        { kind: 'text', text: ' and ' },
        { kind: 'code', text: 'inline()' },
        { kind: 'text', text: ' code.' },
      ],
    });
    expect(blocks[2]).toMatchObject({ kind: 'list', ordered: false });
    expect(blocks[3]).toEqual({ kind: 'code', lang: 'ts', code: 'const x = 1;' });
  });

  it('handles unclosed streaming code fences gracefully', () => {
    const blocks = parseMarkdownBlocks('```bash\npnpm test');
    expect(blocks).toEqual([{ kind: 'code', lang: 'bash', code: 'pnpm test' }]);
  });

  it('parses GFM tables, including alignment and inline code in cells', () => {
    const md = [
      '| Path | Result |',
      '|---|---|',
      '| Workspace (`bots/neal/...`) | OK |',
      '| `/etc/hosts` | OK (typical allow) |',
      '| ~/.ssh/config | EPERM |',
      '| ~/Documents | EPERM |',
      '| ps | operation not permitted |',
    ].join('\n');

    expect(parseMarkdownBlocks(md)).toEqual([
      {
        kind: 'table',
        align: [null, null],
        header: [[{ kind: 'text', text: 'Path' }], [{ kind: 'text', text: 'Result' }]],
        rows: [
          [
            [
              { kind: 'text', text: 'Workspace (' },
              { kind: 'code', text: 'bots/neal/...' },
              { kind: 'text', text: ')' },
            ],
            [{ kind: 'text', text: 'OK' }],
          ],
          [[{ kind: 'code', text: '/etc/hosts' }], [{ kind: 'text', text: 'OK (typical allow)' }]],
          [[{ kind: 'text', text: '~/.ssh/config' }], [{ kind: 'text', text: 'EPERM' }]],
          [[{ kind: 'text', text: '~/Documents' }], [{ kind: 'text', text: 'EPERM' }]],
          [[{ kind: 'text', text: 'ps' }], [{ kind: 'text', text: 'operation not permitted' }]],
        ],
      },
    ]);

    expect(parseMarkdownBlocks('| L | C | R |\n|:--|:-:|--:|\n| a | b | c |')).toMatchObject({
      0: { kind: 'table', align: ['left', 'center', 'right'] },
    });
  });

  it('keeps a partial table readable until the delimiter row arrives', () => {
    expect(parseMarkdownBlocks('| Path | Result |')).toEqual([
      {
        kind: 'paragraph',
        spans: [{ kind: 'text', text: '| Path | Result |' }],
      },
    ]);

    expect(parseMarkdownBlocks('| Path | Result |\n|---|---|')).toEqual([
      {
        kind: 'table',
        align: [null, null],
        header: [[{ kind: 'text', text: 'Path' }], [{ kind: 'text', text: 'Result' }]],
        rows: [],
      },
    ]);
  });

  it('parses ordered, nested, and task lists', () => {
    expect(parseMarkdownBlocks('1. One\n2. Two')).toEqual([
      {
        kind: 'list',
        ordered: true,
        start: 1,
        items: [
          {
            checked: null,
            blocks: [{ kind: 'paragraph', spans: [{ kind: 'text', text: 'One' }] }],
          },
          {
            checked: null,
            blocks: [{ kind: 'paragraph', spans: [{ kind: 'text', text: 'Two' }] }],
          },
        ],
      },
    ]);

    const nested = parseMarkdownBlocks('- First\n  - Nested\n- Second');
    expect(nested).toMatchObject({
      0: {
        kind: 'list',
        ordered: false,
        items: [
          {
            blocks: [
              { kind: 'paragraph', spans: [{ kind: 'text', text: 'First' }] },
              {
                kind: 'list',
                items: [
                  {
                    blocks: [{ kind: 'paragraph', spans: [{ kind: 'text', text: 'Nested' }] }],
                  },
                ],
              },
            ],
          },
          {
            blocks: [{ kind: 'paragraph', spans: [{ kind: 'text', text: 'Second' }] }],
          },
        ],
      },
    });

    expect(parseMarkdownBlocks('- [ ] Todo\n- [x] Done')).toEqual([
      {
        kind: 'list',
        ordered: false,
        start: 1,
        items: [
          {
            checked: false,
            blocks: [{ kind: 'paragraph', spans: [{ kind: 'text', text: 'Todo' }] }],
          },
          {
            checked: true,
            blocks: [{ kind: 'paragraph', spans: [{ kind: 'text', text: 'Done' }] }],
          },
        ],
      },
    ]);
  });

  it('parses strikethrough, nested emphasis, autolinks, and thematic breaks', () => {
    expect(parseMarkdownBlocks('~~gone~~ and **bold `code`**')).toEqual([
      {
        kind: 'paragraph',
        spans: [
          { kind: 'strikethrough', children: [{ kind: 'text', text: 'gone' }] },
          { kind: 'text', text: ' and ' },
          {
            kind: 'bold',
            children: [
              { kind: 'text', text: 'bold ' },
              { kind: 'code', text: 'code' },
            ],
          },
        ],
      },
    ]);

    expect(parseMarkdownBlocks('See https://example.com/docs now')).toEqual([
      {
        kind: 'paragraph',
        spans: [
          { kind: 'text', text: 'See ' },
          {
            kind: 'link',
            href: 'https://example.com/docs',
            children: [{ kind: 'text', text: 'https://example.com/docs' }],
          },
          { kind: 'text', text: ' now' },
        ],
      },
    ]);

    expect(parseMarkdownBlocks('---')).toEqual([{ kind: 'thematicBreak' }]);
    expect(parseMarkdownBlocks('#### Details')).toMatchObject({
      0: { kind: 'heading', level: 4 },
    });
  });

  it('only creates links for http/https URLs and ignores javascript: URIs', () => {
    expect(parseMarkdownBlocks('[Docs](https://example.com/docs)')).toEqual([
      {
        kind: 'paragraph',
        spans: [
          {
            kind: 'link',
            href: 'https://example.com/docs',
            children: [{ kind: 'text', text: 'Docs' }],
          },
        ],
      },
    ]);

    expect(parseMarkdownBlocks('[Click](javascript:alert(1))')).toEqual([
      {
        kind: 'paragraph',
        spans: [{ kind: 'text', text: 'Click' }],
      },
    ]);

    expect(parseMarkdownBlocks('[Mail](mailto:a@example.com)')).toEqual([
      {
        kind: 'paragraph',
        spans: [{ kind: 'text', text: 'Mail' }],
      },
    ]);
  });

  it('renders raw HTML as text and images as alt text', () => {
    expect(parseMarkdownBlocks('<script>alert(1)</script>\n\nHello <b>x</b>')).toEqual([
      {
        kind: 'paragraph',
        spans: [{ kind: 'text', text: '<script>alert(1)</script>' }],
      },
      {
        kind: 'paragraph',
        spans: [{ kind: 'text', text: 'Hello <b>x</b>' }],
      },
    ]);

    expect(parseMarkdownBlocks('![diagram](https://example.com/a.png)')).toEqual([
      {
        kind: 'paragraph',
        spans: [{ kind: 'text', text: 'diagram' }],
      },
    ]);
  });

  it('parses leading > lines into blockquote blocks with inline formatting', () => {
    expect(parseMarkdownBlocks('> Quoted **Channel** summary')).toEqual([
      {
        kind: 'blockquote',
        blocks: [
          {
            kind: 'paragraph',
            spans: [
              { kind: 'text', text: 'Quoted ' },
              { kind: 'bold', children: [{ kind: 'text', text: 'Channel' }] },
              { kind: 'text', text: ' summary' },
            ],
          },
        ],
      },
    ]);
  });

  it('parses bare GitHub PR URLs, subpaths, anchors, and raw-URL markdown links into pr_link nodes', () => {
    expect(parseMarkdownBlocks('Check https://github.com/org/repo/pull/123 for details')).toEqual([
      {
        kind: 'paragraph',
        spans: [
          { kind: 'text', text: 'Check ' },
          {
            kind: 'pr_link',
            href: 'https://github.com/org/repo/pull/123',
            owner: 'org',
            repo: 'repo',
            number: 123,
          },
          { kind: 'text', text: ' for details' },
        ],
      },
    ]);

    expect(parseMarkdownBlocks('<https://www.github.com/my-org/my_repo.v2/pull/42>')).toEqual([
      {
        kind: 'paragraph',
        spans: [
          {
            kind: 'pr_link',
            href: 'https://www.github.com/my-org/my_repo.v2/pull/42',
            owner: 'my-org',
            repo: 'my_repo.v2',
            number: 42,
          },
        ],
      },
    ]);

    expect(
      parseMarkdownBlocks(
        'Diff https://github.com/org/repo/pull/123/files and https://github.com/org/repo/pull/123/commits and https://github.com/org/repo/pull/123#discussion_r99',
      ),
    ).toEqual([
      {
        kind: 'paragraph',
        spans: [
          { kind: 'text', text: 'Diff ' },
          {
            kind: 'pr_link',
            href: 'https://github.com/org/repo/pull/123/files',
            owner: 'org',
            repo: 'repo',
            number: 123,
            subpath: 'files',
          },
          { kind: 'text', text: ' and ' },
          {
            kind: 'pr_link',
            href: 'https://github.com/org/repo/pull/123/commits',
            owner: 'org',
            repo: 'repo',
            number: 123,
            subpath: 'commits',
          },
          { kind: 'text', text: ' and ' },
          {
            kind: 'pr_link',
            href: 'https://github.com/org/repo/pull/123#discussion_r99',
            owner: 'org',
            repo: 'repo',
            number: 123,
          },
        ],
      },
    ]);

    expect(
      parseMarkdownBlocks(
        '[https://github.com/org/repo/pull/123](https://github.com/org/repo/pull/123)',
      ),
    ).toEqual([
      {
        kind: 'paragraph',
        spans: [
          {
            kind: 'pr_link',
            href: 'https://github.com/org/repo/pull/123',
            owner: 'org',
            repo: 'repo',
            number: 123,
          },
        ],
      },
    ]);

    expect(
      parseMarkdownBlocks(
        '[https://github.com/org/repo/pull/123/](https://github.com/org/repo/pull/123)',
      ),
    ).toEqual([
      {
        kind: 'paragraph',
        spans: [
          {
            kind: 'pr_link',
            href: 'https://github.com/org/repo/pull/123',
            owner: 'org',
            repo: 'repo',
            number: 123,
          },
        ],
      },
    ]);

    // Trailing sentence punctuation stays outside the PR link
    expect(parseMarkdownBlocks('Merged in https://github.com/org/repo/pull/123.')).toEqual([
      {
        kind: 'paragraph',
        spans: [
          { kind: 'text', text: 'Merged in ' },
          {
            kind: 'pr_link',
            href: 'https://github.com/org/repo/pull/123',
            owner: 'org',
            repo: 'repo',
            number: 123,
          },
          { kind: 'text', text: '.' },
        ],
      },
    ]);

    // Uppercase scheme/host and query params
    expect(parseMarkdownBlocks('<HTTPS://GITHUB.COM/org/repo/pull/123>')).toEqual([
      {
        kind: 'paragraph',
        spans: [
          {
            kind: 'pr_link',
            href: 'HTTPS://GITHUB.COM/org/repo/pull/123',
            owner: 'org',
            repo: 'repo',
            number: 123,
          },
        ],
      },
    ]);

    expect(
      parseMarkdownBlocks('Ignore whitespace diff: https://github.com/org/repo/pull/123?w=1'),
    ).toEqual([
      {
        kind: 'paragraph',
        spans: [
          { kind: 'text', text: 'Ignore whitespace diff: ' },
          {
            kind: 'pr_link',
            href: 'https://github.com/org/repo/pull/123?w=1',
            owner: 'org',
            repo: 'repo',
            number: 123,
          },
        ],
      },
    ]);
  });

  it('keeps custom-labeled PR links, non-GitHub URLs, bare tokens, and unsafe schemes out of pr_link', () => {
    expect(parseMarkdownBlocks('[fix PR](https://github.com/org/repo/pull/123)')).toEqual([
      {
        kind: 'paragraph',
        spans: [
          {
            kind: 'link',
            href: 'https://github.com/org/repo/pull/123',
            children: [{ kind: 'text', text: 'fix PR' }],
          },
        ],
      },
    ]);

    expect(parseMarkdownBlocks('See https://gitlab.com/org/repo/-/merge_requests/12')).toEqual([
      {
        kind: 'paragraph',
        spans: [
          { kind: 'text', text: 'See ' },
          {
            kind: 'link',
            href: 'https://gitlab.com/org/repo/-/merge_requests/12',
            children: [{ kind: 'text', text: 'https://gitlab.com/org/repo/-/merge_requests/12' }],
          },
        ],
      },
    ]);

    expect(parseMarkdownBlocks('Issue #123 and org/repo#123')).toEqual([
      {
        kind: 'paragraph',
        spans: [{ kind: 'text', text: 'Issue #123 and org/repo#123' }],
      },
    ]);

    expect(
      parseMarkdownBlocks('[https://github.com/org/repo/pull/123](javascript:alert(1))'),
    ).toEqual([
      {
        kind: 'paragraph',
        spans: [{ kind: 'text', text: 'https://github.com/org/repo/pull/123' }],
      },
    ]);
  });
});

describe('parseGitHubPrUrl', () => {
  it('validates GitHub PR URLs and rejects invalid hosts, paths, and schemes', () => {
    expect(parseGitHubPrUrl('https://github.com/org/repo/pull/123')).toEqual({
      href: 'https://github.com/org/repo/pull/123',
      owner: 'org',
      repo: 'repo',
      number: 123,
    });
    expect(parseGitHubPrUrl('http://www.github.com/org/repo/pull/123/files')).toEqual({
      href: 'http://www.github.com/org/repo/pull/123/files',
      owner: 'org',
      repo: 'repo',
      number: 123,
      subpath: 'files',
    });
    expect(parseGitHubPrUrl('https://github.com/org/repo/pull/123/')).toEqual({
      href: 'https://github.com/org/repo/pull/123/',
      owner: 'org',
      repo: 'repo',
      number: 123,
    });

    expect(parseGitHubPrUrl('https://gitlab.com/org/repo/-/merge_requests/12')).toBeNull();
    expect(parseGitHubPrUrl('https://gist.github.com/org/123')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/org/repo/issues/123')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/org/repo/pull/0')).toBeNull();
    expect(parseGitHubPrUrl('javascript:alert(1)')).toBeNull();
    expect(parseGitHubPrUrl('#123')).toBeNull();
  });
});

describe('parseFileRef', () => {
  it('recognizes common source, config, and documentation file references', () => {
    expect(parseFileRef('MarkdownContent.svelte')).toEqual({
      path: 'MarkdownContent.svelte',
      basename: 'MarkdownContent.svelte',
      ext: 'svelte',
      icon: 'svelte',
    });
    expect(parseFileRef('apps/desktop/src/main.ts')).toEqual({
      path: 'apps/desktop/src/main.ts',
      basename: 'main.ts',
      ext: 'ts',
      icon: 'ts',
    });
    expect(parseFileRef('package.json')).toEqual({
      path: 'package.json',
      basename: 'package.json',
      ext: 'json',
      icon: 'json',
    });
    expect(parseFileRef('app.css')).toEqual({
      path: 'app.css',
      basename: 'app.css',
      ext: 'css',
      icon: 'css',
    });
    expect(parseFileRef('06-ui-ux-design.md')).toEqual({
      path: '06-ui-ux-design.md',
      basename: '06-ui-ux-design.md',
      ext: 'md',
      icon: 'md',
    });
    expect(parseFileRef('.env.local')).toEqual({
      path: '.env.local',
      basename: '.env.local',
      ext: 'env',
      icon: 'config',
    });
  });

  it('keeps relative dot-slash paths, URLs, flags, identifiers, and unknown extensions as plain code', () => {
    expect(parseFileRef('./app.css')).toBeNull();
    expect(parseFileRef('../utils.ts')).toBeNull();
    expect(parseFileRef('https://example.com/file.ts')).toBeNull();
    expect(parseFileRef('tabular-nums')).toBeNull();
    expect(parseFileRef('--font-mono')).toBeNull();
    expect(parseFileRef('node.text')).toBeNull();
    expect(parseFileRef('parseFileRef(text)')).toBeNull();
    expect(parseFileRef('.ts')).toBeNull();
    expect(parseFileRef('foo bar.ts')).toBeNull();
    expect(parseFileRef('archive.zip')).toBeNull();
  });
});

describe('parseMarkdownBlocksCached', () => {
  it('matches a full parse while reusing completed blocks across streaming appends', () => {
    const chunks = [
      '# Title\n\nHello',
      '# Title\n\nHello world',
      '# Title\n\nHello world\n\n- one',
      '# Title\n\nHello world\n\n- one\n- two',
    ];
    let cache = parseMarkdownBlocksCached(null, '');
    for (const chunk of chunks) {
      cache = parseMarkdownBlocksCached(cache, chunk);
      expect(cache.blocks).toEqual(parseMarkdownBlocks(chunk));
    }
  });
});
