import { BotSlugSchema } from '@singularity/contracts';

export interface ParsedMentions {
  /** Valid, unique, lowercase bot slugs mentioned (excluding @all), in order of appearance. */
  mentions: string[];
  /** True when @all was explicitly mentioned outside code blocks, inline code, URLs, and emails. */
  hasAll: boolean;
}

/**
 * Strips fenced code blocks (``` or ~~~) while preserving line structure.
 */
function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const output: string[] = [];
  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;

  for (const line of lines) {
    if (activeFenceChar === null) {
      const openMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (openMatch && openMatch[1]) {
        const fence = openMatch[1];
        const char = fence[0] as '`' | '~';
        const rest = line.slice(openMatch[0].length);
        // CommonMark: backtick info strings cannot contain backticks
        if (char === '~' || !rest.includes('`')) {
          activeFenceChar = char;
          activeFenceLen = fence.length;
          output.push('');
          continue;
        }
      }
      output.push(line);
    } else {
      const closeRegex = new RegExp(`^\\s{0,3}${activeFenceChar}{${activeFenceLen},}\\s*$`);
      if (closeRegex.test(line)) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      output.push('');
    }
  }

  return output.join('\n');
}

/**
 * Replaces inline code spans (`...`, ``...``, etc.) with spaces so mentions inside code are ignored.
 */
function stripInlineCodeSpans(text: string): string {
  let result = '';
  let i = 0;

  while (i < text.length) {
    if (text[i] === '`') {
      let tickCount = 0;
      while (i + tickCount < text.length && text[i + tickCount] === '`') {
        tickCount += 1;
      }
      const delimiter = '`'.repeat(tickCount);
      const searchStart = i + tickCount;
      let closeIdx = -1;
      let cursor = searchStart;

      while (cursor < text.length) {
        const found = text.indexOf(delimiter, cursor);
        if (found === -1) break;
        const beforeOk = found === 0 || text[found - 1] !== '`';
        const afterOk =
          found + tickCount >= text.length || text[found + tickCount] !== '`';
        if (beforeOk && afterOk) {
          closeIdx = found;
          break;
        }
        cursor = found + 1;
      }

      if (closeIdx !== -1) {
        result += ' ';
        i = closeIdx + tickCount;
        continue;
      }

      // Unmatched backticks are literal text
      result += delimiter;
      i += tickCount;
      continue;
    }

    result += text[i];
    i += 1;
  }

  return result;
}

/**
 * Linear-time O(n) scanner that strips markdown link destinations `[label](dest)`
 * while preserving the visible `label` text. Avoids catastrophic regex backtracking.
 */
function stripMarkdownLinkDestinations(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;

  while (i < n) {
    if (text[i] === '[') {
      const closeBracket = text.indexOf(']', i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        let depth = 1;
        let j = closeBracket + 2;
        while (j < n && depth > 0) {
          const ch = text[j];
          if (ch === '\\' && j + 1 < n) {
            j += 2;
            continue;
          }
          if (ch === '(') depth += 1;
          else if (ch === ')') depth -= 1;
          else if (ch === '\n') break;
          j += 1;
        }
        if (depth === 0) {
          out += text.slice(i + 1, closeBracket);
          i = j;
          continue;
        }
      }
    }
    out += text[i];
    i += 1;
  }

  return out;
}

/**
 * Strips markdown link destinations `[label](url)` (keeping label) and bare URLs
 * so handles inside URLs like `https://example.com/@researcher` are not parsed as mentions.
 */
function stripUrls(text: string): string {
  let cleaned = stripMarkdownLinkDestinations(text);
  // Strip autolinks like <https://example.com/@bot> or <user@example.com>
  cleaned = cleaned.replace(/<(?:https?:\/\/|mailto:)[^>]+>/gi, ' ');
  // Strip bare http(s) and mailto URLs
  cleaned = cleaned.replace(/\b(?:https?:\/\/|mailto:)[^\s)>\]]+/gi, ' ');
  return cleaned;
}

const EMAIL_PREFIX_CHAR = /[a-zA-Z0-9._%+-]/;

/**
 * Code-block-safe, URL-safe, email-safe @botname / @all mention parser.
 */
export function parseBotMentions(markdown: string): ParsedMentions {
  if (!markdown || !markdown.includes('@')) {
    return { mentions: [], hasAll: false };
  }

  const sanitized = stripUrls(stripInlineCodeSpans(stripFencedCodeBlocks(markdown)));
  const seen = new Set<string>();
  const mentions: string[] = [];
  let hasAll = false;

  const regex = /@([a-zA-Z0-9][a-zA-Z0-9_-]*)/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(sanitized)) !== null) {
    const startIdx = match.index;
    const rawHandle = match[1];
    if (!rawHandle) continue;

    // Ignore emails or tokens immediately preceded by word/email characters (e.g. alice@researcher)
    if (startIdx > 0) {
      const prevChar = sanitized[startIdx - 1];
      if (prevChar && EMAIL_PREFIX_CHAR.test(prevChar)) {
        continue;
      }
    }

    // Ignore domain-like suffixes such as @example.com and scoped paths like @types/node while allowing sentence-ending @bot.
    const endIdx = startIdx + match[0].length;
    if (sanitized[endIdx] === '/') {
      continue;
    }
    if (
      sanitized[endIdx] === '.' &&
      endIdx + 1 < sanitized.length &&
      /[a-zA-Z0-9]/.test(sanitized[endIdx + 1] ?? '')
    ) {
      continue;
    }

    const normalized = rawHandle.toLowerCase();
    if (normalized === 'all') {
      hasAll = true;
      continue;
    }

    if (BotSlugSchema.safeParse(normalized).success && !seen.has(normalized)) {
      seen.add(normalized);
      mentions.push(normalized);
    }
  }

  return { mentions, hasAll };
}
