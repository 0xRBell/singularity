import { lexer, type Token, type Tokens } from 'marked';

export type TableAlign = 'left' | 'center' | 'right' | null;

export type GitHubPrLink = {
  href: string;
  owner: string;
  repo: string;
  number: number;
  subpath?: string;
};

export type FileIconKind =
  | 'svelte'
  | 'ts'
  | 'js'
  | 'json'
  | 'css'
  | 'md'
  | 'markup'
  | 'config'
  | 'shell'
  | 'py'
  | 'sql'
  | 'code';

export type FileRefInfo = {
  path: string;
  basename: string;
  ext: string;
  icon: FileIconKind;
};

export type InlineNode =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'bold'; children: InlineNode[] }
  | { kind: 'italic'; children: InlineNode[] }
  | { kind: 'strikethrough'; children: InlineNode[] }
  | { kind: 'link'; href: string; children: InlineNode[] }
  | ({ kind: 'pr_link' } & GitHubPrLink)
  | { kind: 'break' };

export type MarkdownListItem = {
  checked: boolean | null;
  blocks: MarkdownBlock[];
};

export type MarkdownBlock =
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; spans: InlineNode[] }
  | { kind: 'blockquote'; blocks: MarkdownBlock[] }
  | { kind: 'list'; ordered: boolean; start: number; items: MarkdownListItem[] }
  | { kind: 'paragraph'; spans: InlineNode[] }
  | {
      kind: 'table';
      align: TableAlign[];
      header: InlineNode[][];
      rows: InlineNode[][][];
    }
  | { kind: 'thematicBreak' };

const LEXER_OPTIONS = { gfm: true, breaks: false } as const;

export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
  if (!input) return [];
  return mapBlocks(lexer(input, LEXER_OPTIONS));
}

export interface MarkdownParseCache {
  content: string;
  blocks: MarkdownBlock[];
  stablePrefix: string;
  stableBlocks: MarkdownBlock[];
}

function tokenRaw(token: Token): string {
  return typeof token.raw === 'string' ? token.raw : '';
}

function buildMarkdownParseCache(
  input: string,
  tokens: Token[],
  blocks: MarkdownBlock[],
): MarkdownParseCache {
  const lastRaw = tokens.length > 0 ? tokenRaw(tokens[tokens.length - 1]!) : '';
  if (!lastRaw || !input.endsWith(lastRaw) || tokens.length < 2) {
    return { content: input, blocks, stablePrefix: '', stableBlocks: [] };
  }
  const stablePrefix = input.slice(0, input.length - lastRaw.length);
  return {
    content: input,
    blocks,
    stablePrefix,
    stableBlocks: mapBlocks(tokens.slice(0, -1)),
  };
}

/**
 * Reuses completed markdown blocks when `input` is a streaming append of the
 * previous parse. Falls back to a full parse when the prefix is not stable.
 */
export function parseMarkdownBlocksCached(
  cache: MarkdownParseCache | null,
  input: string,
): MarkdownParseCache {
  if (cache && cache.content === input) return cache;
  if (!input) {
    return { content: '', blocks: [], stablePrefix: '', stableBlocks: [] };
  }

  if (
    cache &&
    cache.stablePrefix.length > 0 &&
    input.startsWith(cache.content) &&
    input.startsWith(cache.stablePrefix)
  ) {
    const tail = input.slice(cache.stablePrefix.length);
    const tailTokens = lexer(tail, LEXER_OPTIONS);
    const tailBlocks = mapBlocks(tailTokens);
    const blocks = [...cache.stableBlocks, ...tailBlocks];
    const lastRaw = tailTokens.length > 0 ? tokenRaw(tailTokens[tailTokens.length - 1]!) : '';
    if (lastRaw && tail.endsWith(lastRaw) && tailTokens.length >= 1) {
      const stableTailPrefix = tail.slice(0, tail.length - lastRaw.length);
      return {
        content: input,
        blocks,
        stablePrefix: `${cache.stablePrefix}${stableTailPrefix}`,
        stableBlocks:
          tailTokens.length >= 2
            ? [...cache.stableBlocks, ...mapBlocks(tailTokens.slice(0, -1))]
            : cache.stableBlocks,
      };
    }
    return {
      content: input,
      blocks,
      stablePrefix: cache.stablePrefix,
      stableBlocks: cache.stableBlocks,
    };
  }

  const tokens = lexer(input, LEXER_OPTIONS);
  return buildMarkdownParseCache(input, tokens, mapBlocks(tokens));
}

function mapBlocks(tokens: Token[]): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  for (const token of tokens) {
    const mapped = mapBlock(token);
    if (mapped) blocks.push(...mapped);
  }
  return blocks;
}

function mapBlock(token: Token): MarkdownBlock[] | null {
  switch (token.type) {
    case 'space':
    case 'def':
      return null;
    case 'hr':
      return [{ kind: 'thematicBreak' }];
    case 'heading': {
      const heading = token as Tokens.Heading;
      return [
        {
          kind: 'heading',
          level: clampHeadingLevel(heading.depth),
          spans: mapInlineTokens(heading.tokens ?? []),
        },
      ];
    }
    case 'code': {
      const code = token as Tokens.Code;
      return [{ kind: 'code', lang: languageLabel(code.lang), code: code.text }];
    }
    case 'blockquote': {
      const quote = token as Tokens.Blockquote;
      return [{ kind: 'blockquote', blocks: mapBlocks(quote.tokens ?? []) }];
    }
    case 'list': {
      const list = token as Tokens.List;
      return [
        {
          kind: 'list',
          ordered: list.ordered,
          start: typeof list.start === 'number' ? list.start : 1,
          items: list.items.map(mapListItem),
        },
      ];
    }
    case 'table': {
      const table = token as Tokens.Table;
      return [
        {
          kind: 'table',
          align: table.align.map(normalizeAlign),
          header: table.header.map((cell) => mapInlineTokens(cell.tokens ?? [])),
          rows: table.rows.map((row) => row.map((cell) => mapInlineTokens(cell.tokens ?? []))),
        },
      ];
    }
    case 'paragraph': {
      const paragraph = token as Tokens.Paragraph;
      return [{ kind: 'paragraph', spans: mapInlineTokens(paragraph.tokens ?? []) }];
    }
    case 'text': {
      const text = token as Tokens.Text;
      if (text.tokens?.length) {
        return [{ kind: 'paragraph', spans: mapInlineTokens(text.tokens) }];
      }
      return [{ kind: 'paragraph', spans: [{ kind: 'text', text: text.text }] }];
    }
    case 'html': {
      const html = token as Tokens.HTML;
      return [{ kind: 'paragraph', spans: [{ kind: 'text', text: html.text || html.raw }] }];
    }
    default:
      if ('text' in token && typeof token.text === 'string' && token.text.length > 0) {
        return [{ kind: 'paragraph', spans: [{ kind: 'text', text: token.text }] }];
      }
      if (token.raw) {
        return [{ kind: 'paragraph', spans: [{ kind: 'text', text: token.raw }] }];
      }
      return null;
  }
}

function mapListItem(item: Tokens.ListItem): MarkdownListItem {
  return {
    checked: item.task ? Boolean(item.checked) : null,
    blocks: mapListItemBlocks(item.tokens ?? []),
  };
}

function mapListItemBlocks(tokens: Token[]): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let inlineBuffer: InlineNode[] = [];

  const flushInlines = () => {
    if (inlineBuffer.length === 0) return;
    blocks.push({ kind: 'paragraph', spans: mergeTextNodes(inlineBuffer) });
    inlineBuffer = [];
  };

  for (const token of tokens) {
    if (token.type === 'checkbox' || token.type === 'space' || token.type === 'def') {
      continue;
    }
    if (isInlineToken(token)) {
      inlineBuffer.push(...mapInlineToken(token));
      continue;
    }
    flushInlines();
    const mapped = mapBlock(token);
    if (mapped) blocks.push(...mapped);
  }

  flushInlines();
  return blocks;
}

function mapInlineTokens(tokens: Token[]): InlineNode[] {
  const nodes: InlineNode[] = [];
  for (const token of tokens) {
    nodes.push(...mapInlineToken(token));
  }
  return mergeTextNodes(nodes);
}

function mapInlineToken(token: Token): InlineNode[] {
  switch (token.type) {
    case 'text': {
      const text = token as Tokens.Text;
      if (text.tokens?.length) return mapInlineTokens(text.tokens);
      return [{ kind: 'text', text: text.text }];
    }
    case 'escape': {
      const escape = token as Tokens.Escape;
      return [{ kind: 'text', text: escape.text }];
    }
    case 'codespan': {
      const code = token as Tokens.Codespan;
      return [{ kind: 'code', text: code.text }];
    }
    case 'strong': {
      const strong = token as Tokens.Strong;
      return [{ kind: 'bold', children: mapInlineTokens(strong.tokens ?? []) }];
    }
    case 'em': {
      const em = token as Tokens.Em;
      return [{ kind: 'italic', children: mapInlineTokens(em.tokens ?? []) }];
    }
    case 'del': {
      const del = token as Tokens.Del;
      return [{ kind: 'strikethrough', children: mapInlineTokens(del.tokens ?? []) }];
    }
    case 'br':
      return [{ kind: 'break' }];
    case 'link': {
      const link = token as Tokens.Link;
      const children = mapInlineTokens(link.tokens ?? []);
      if (!isSafeHref(link.href)) {
        return children.length > 0 ? children : [{ kind: 'text', text: link.text }];
      }
      const prLink = parseGitHubPrUrl(link.href);
      if (prLink && isAutolinkOrRawUrlLabel(link, children)) {
        return [{ kind: 'pr_link', ...prLink }];
      }
      return [{ kind: 'link', href: link.href, children }];
    }
    case 'image': {
      const image = token as Tokens.Image;
      const alt = image.text || flattenInlineText(mapInlineTokens(image.tokens ?? []));
      return alt ? [{ kind: 'text', text: alt }] : [];
    }
    case 'html': {
      const html = token as Tokens.HTML | Tokens.Tag;
      return [{ kind: 'text', text: html.text || html.raw }];
    }
    case 'checkbox':
      return [];
    default:
      if ('text' in token && typeof token.text === 'string') {
        return [{ kind: 'text', text: token.text }];
      }
      return token.raw ? [{ kind: 'text', text: token.raw }] : [];
  }
}

function isInlineToken(token: Token): boolean {
  switch (token.type) {
    case 'text':
    case 'escape':
    case 'codespan':
    case 'strong':
    case 'em':
    case 'del':
    case 'br':
    case 'link':
    case 'image':
    case 'html':
    case 'checkbox':
      return true;
    default:
      return false;
  }
}

const GITHUB_PR_PATH_RE = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/(.*))?$/;

export function parseGitHubPrUrl(href: string): GitHubPrLink | null {
  if (!isSafeHref(href)) return null;
  try {
    const url = new URL(href);
    const hostname = url.hostname.toLowerCase();
    if (hostname !== 'github.com' && hostname !== 'www.github.com') return null;
    const match = GITHUB_PR_PATH_RE.exec(url.pathname);
    if (!match) return null;
    const [, owner, repo, numberText, rawSubpath] = match;
    if (!owner || !repo || !numberText) return null;
    const prNumber = Number(numberText);
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return null;
    const subpath = rawSubpath?.replace(/\/+$/, '') || undefined;
    return {
      href,
      owner,
      repo,
      number: prNumber,
      ...(subpath !== undefined ? { subpath } : {}),
    };
  } catch {
    return null;
  }
}

const FILE_ICON_BY_EXT: Record<string, FileIconKind> = {
  svelte: 'svelte',
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'ts',
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'js',
  json: 'json',
  jsonc: 'json',
  css: 'css',
  scss: 'css',
  sass: 'css',
  less: 'css',
  md: 'md',
  mdx: 'md',
  html: 'markup',
  htm: 'markup',
  xml: 'markup',
  svg: 'markup',
  yml: 'config',
  yaml: 'config',
  toml: 'config',
  ini: 'config',
  env: 'config',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  fish: 'shell',
  py: 'py',
  sql: 'sql',
  db: 'sql',
  sqlite: 'sql',
  go: 'code',
  rs: 'code',
  java: 'code',
  kt: 'code',
  swift: 'code',
  c: 'code',
  cpp: 'code',
  h: 'code',
};

const FILE_REF_RE = /^[A-Za-z0-9_@.-][A-Za-z0-9_@./-]*$/;

export function parseFileRef(raw: string): FileRefInfo | null {
  const value = raw.trim();
  if (!value || value.length > 160) return null;
  if (value.includes('://') || value.startsWith('./') || value.startsWith('../')) return null;
  if (!FILE_REF_RE.test(value)) return null;

  const segments = value.split('/').filter(Boolean);
  const basename = segments[segments.length - 1];
  if (!basename || basename === '.' || basename === '..') return null;

  // Allow .env and .env.local style dotfiles explicitly
  if (/^\.env(\.[A-Za-z0-9_-]+)?$/i.test(basename)) {
    return { path: value, basename, ext: 'env', icon: 'config' };
  }

  const dotIdx = basename.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === basename.length - 1) return null;

  const ext = basename.slice(dotIdx + 1).toLowerCase();
  const icon = FILE_ICON_BY_EXT[ext];
  if (!icon) return null;

  return { path: value, basename, ext, icon };
}

function isAutolinkOrRawUrlLabel(link: Tokens.Link, children: InlineNode[]): boolean {
  if (link.autolink) return true;
  const label = stripTrailingSlash(flattenInlineText(children).trim());
  const href = stripTrailingSlash(link.href.trim());
  return label.length > 0 && label === href;
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function isSafeHref(href: string): boolean {
  try {
    const url = new URL(href);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function languageLabel(lang: string | undefined): string {
  return (lang ?? '').trim().split(/\s+/, 1)[0] ?? '';
}

function clampHeadingLevel(depth: number): 1 | 2 | 3 | 4 | 5 | 6 {
  if (depth <= 1) return 1;
  if (depth >= 6) return 6;
  return depth as 2 | 3 | 4 | 5;
}

function normalizeAlign(align: TableAlign | undefined): TableAlign {
  return align ?? null;
}

function mergeTextNodes(nodes: InlineNode[]): InlineNode[] {
  const merged: InlineNode[] = [];
  for (const node of nodes) {
    const prev = merged[merged.length - 1];
    if (node.kind === 'text' && prev?.kind === 'text') {
      prev.text += node.text;
      continue;
    }
    merged.push(node);
  }
  return merged;
}

function flattenInlineText(nodes: InlineNode[]): string {
  return nodes
    .map((node) => {
      switch (node.kind) {
        case 'text':
        case 'code':
          return node.text;
        case 'pr_link':
          return node.href;
        case 'break':
          return '\n';
        case 'bold':
        case 'italic':
        case 'strikethrough':
        case 'link':
          return flattenInlineText(node.children);
      }
    })
    .join('');
}
