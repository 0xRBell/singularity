export type InlineSpan =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'italic'; text: string }
  | { kind: 'link'; text: string; href: string };

export type MarkdownBlock =
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'heading'; level: 1 | 2 | 3; spans: InlineSpan[] }
  | { kind: 'blockquote'; spans: InlineSpan[] }
  | { kind: 'list'; items: InlineSpan[][] }
  | { kind: 'paragraph'; spans: InlineSpan[] };

const INLINE_PATTERN =
  /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\((https?:\/\/[^)\s]+)\)|\*[^*\n]+\*)/g;
const FENCE_START = /^```([a-zA-Z0-9_+-]*)\s*$/;
const HEADING = /^(#{1,3})\s+(.+)$/;

export function parseInlineSpans(text: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
  let cursor = 0;

  for (const match of text.matchAll(INLINE_PATTERN)) {
    const index = match.index ?? 0;
    if (index > cursor) {
      spans.push({ kind: 'text', text: text.slice(cursor, index) });
    }

    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      spans.push({ kind: 'code', text: token.slice(1, -1) });
    } else if (token.startsWith('**') && token.endsWith('**')) {
      spans.push({ kind: 'bold', text: token.slice(2, -2) });
    } else if (token.startsWith('[') && match[2]) {
      const closeBracket = token.indexOf('](');
      const label = closeBracket > 1 ? token.slice(1, closeBracket) : match[2];
      spans.push({ kind: 'link', text: label, href: match[2] });
    } else if (token.startsWith('*') && token.endsWith('*')) {
      spans.push({ kind: 'italic', text: token.slice(1, -1) });
    } else {
      spans.push({ kind: 'text', text: token });
    }

    cursor = index + token.length;
  }

  if (cursor < text.length) {
    spans.push({ kind: 'text', text: text.slice(cursor) });
  }

  return spans;
}

export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
  if (!input) return [];

  const lines = input.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    // Fenced code block (handles unclosed fences gracefully while streaming)
    const fenceMatch = line.match(FENCE_START);
    if (fenceMatch) {
      const lang = fenceMatch[1] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').match(/^```\s*$/)) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) {
        i += 1; // consume closing ```
      }
      blocks.push({ kind: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    // Blank line
    if (line.trim() === '') {
      i += 1;
      continue;
    }

    // Headings
    const headingMatch = line.match(HEADING);
    if (headingMatch) {
      const level = headingMatch[1]!.length as 1 | 2 | 3;
      blocks.push({
        kind: 'heading',
        level,
        spans: parseInlineSpans(headingMatch[2]!),
      });
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? '')) {
        quoteLines.push((lines[i] ?? '').replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push({
        kind: 'blockquote',
        spans: parseInlineSpans(quoteLines.join('\n')),
      });
      continue;
    }

    // Bullet list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: InlineSpan[][] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i] ?? '')) {
        const itemText = (lines[i] ?? '').replace(/^\s*[-*]\s+/, '');
        items.push(parseInlineSpans(itemText));
        i += 1;
      }
      blocks.push({ kind: 'list', items });
      continue;
    }

    // Consume the current line before looking ahead for the next block.
    const paraLines = [line];
    i += 1;
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() !== '' &&
      !FENCE_START.test(lines[i] ?? '') &&
      !HEADING.test(lines[i] ?? '') &&
      !/^\s*>\s?/.test(lines[i] ?? '') &&
      !/^\s*[-*]\s+/.test(lines[i] ?? '')
    ) {
      paraLines.push(lines[i] ?? '');
      i += 1;
    }
    blocks.push({
      kind: 'paragraph',
      spans: parseInlineSpans(paraLines.join('\n')),
    });
  }

  return blocks;
}
