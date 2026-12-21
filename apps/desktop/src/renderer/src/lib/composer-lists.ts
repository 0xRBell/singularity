export type ComposerListKind = 'bullet' | 'numbered';

export interface ComposerListLine {
  kind: ComposerListKind;
  indent: string;
  marker: string;
  number?: number;
  content: string;
  lineStart: number;
  lineEnd: number;
  isEmptyItem: boolean;
}

export interface ComposerListEditResult {
  value: string;
  cursorPos: number;
}

const BULLET_LINE_RE = /^([ \t]*)([-*]) (.*)$/;
const NUMBERED_LINE_RE = /^([ \t]*)(\d+)\. (.*)$/;

function clampIndex(value: string, pos: number): number {
  return Math.max(0, Math.min(pos, value.length));
}

/**
 * Inspects the line containing `cursorPos` and returns list metadata if it
 * starts with a markdown bullet (`- `, `* `) or numbered (`N. `) marker.
 */
export function detectListLine(value: string, cursorPos: number): ComposerListLine | null {
  const pos = clampIndex(value, cursorPos);
  const prevNewline = pos === 0 ? -1 : value.lastIndexOf('\n', pos - 1);
  const lineStart = prevNewline === -1 ? 0 : prevNewline + 1;
  const nextNewline = value.indexOf('\n', pos);
  const lineEnd = nextNewline === -1 ? value.length : nextNewline;
  const line = value.slice(lineStart, lineEnd);

  const bulletMatch = BULLET_LINE_RE.exec(line);
  if (bulletMatch) {
    const indent = bulletMatch[1] ?? '';
    const bulletChar = bulletMatch[2] ?? '-';
    const marker = `${bulletChar} `;
    const content = bulletMatch[3] ?? '';
    return {
      kind: 'bullet',
      indent,
      marker,
      content,
      lineStart,
      lineEnd,
      isEmptyItem: content.trim().length === 0,
    };
  }

  const numberedMatch = NUMBERED_LINE_RE.exec(line);
  if (numberedMatch) {
    const indent = numberedMatch[1] ?? '';
    const rawNum = numberedMatch[2] ?? '0';
    const number = Number.parseInt(rawNum, 10);
    const marker = `${rawNum}. `;
    const content = numberedMatch[3] ?? '';
    return {
      kind: 'numbered',
      indent,
      marker,
      number,
      content,
      lineStart,
      lineEnd,
      isEmptyItem: content.trim().length === 0,
    };
  }

  return null;
}

/**
 * Handles `Shift+Enter` on a list line: continues bullet/numbered lists while
 * preserving indentation, or clears an empty item's marker to exit the list.
 */
export function handleListShiftEnter(
  value: string,
  selectionStart: number,
  selectionEnd: number,
): ComposerListEditResult | null {
  const start = clampIndex(value, Math.min(selectionStart, selectionEnd));
  const end = clampIndex(value, Math.max(selectionStart, selectionEnd));
  const workingValue = start !== end ? value.slice(0, start) + value.slice(end) : value;
  const cursor = start;

  const info = detectListLine(workingValue, cursor);
  if (!info) return null;

  const markerEnd = info.lineStart + info.indent.length + info.marker.length;
  if (cursor < markerEnd) return null;

  if (info.isEmptyItem) {
    return {
      value: workingValue.slice(0, info.lineStart) + workingValue.slice(info.lineEnd),
      cursorPos: info.lineStart,
    };
  }

  const nextMarker = info.kind === 'bullet' ? info.marker : `${(info.number ?? 0) + 1}. `;
  const insertion = `\n${info.indent}${nextMarker}`;
  return {
    value: workingValue.slice(0, cursor) + insertion + workingValue.slice(cursor),
    cursorPos: cursor + insertion.length,
  };
}

/**
 * Handles `Tab` / `Shift+Tab` on a list line by indenting (`+ '  '`) or
 * outdenting (removing up to 2 leading spaces or 1 leading tab).
 */
export function handleListTab(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  outdent: boolean,
): ComposerListEditResult | null {
  const pos = clampIndex(value, Math.min(selectionStart, selectionEnd));
  const info = detectListLine(value, pos);
  if (!info) return null;

  if (!outdent) {
    return {
      value: value.slice(0, info.lineStart) + '  ' + value.slice(info.lineStart),
      cursorPos: pos + 2,
    };
  }

  let removeCount = 0;
  if (info.indent.startsWith('\t')) {
    removeCount = 1;
  } else if (info.indent.startsWith('  ')) {
    removeCount = 2;
  } else if (info.indent.startsWith(' ')) {
    removeCount = 1;
  }

  if (removeCount === 0) {
    return { value, cursorPos: pos };
  }

  return {
    value: value.slice(0, info.lineStart) + value.slice(info.lineStart + removeCount),
    cursorPos: Math.max(info.lineStart, pos - removeCount),
  };
}
