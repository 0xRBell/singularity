import type { CodeMessage } from '@singularity/contracts';
import { parseGitHubPrUrl } from './markdown';

export type AgentWakeEntryKind = 'completed' | 'failed' | 'message';

export interface AgentWakePullRequest {
  url: string;
  number: number | null;
  label: string;
}

export interface AgentWakeEntry {
  kind: AgentWakeEntryKind;
  sourceSessionId: string | null;
  title: string;
  isFallbackId: boolean;
  branch: string | null;
  commitSummary: string | null;
  diffStat: string | null;
  checklistProgress: string | null;
  pullRequest: AgentWakePullRequest | null;
  pullRequests: AgentWakePullRequest[];
  summary: string;
}

export interface AgentWakeStillRunningItem {
  sessionId: string | null;
  title: string;
}

export interface ParsedAgentWakeMessage {
  entries: AgentWakeEntry[];
  stillRunning: AgentWakeStillRunningItem[];
  rawFallback: string | null;
}

export type ResolveAgentTitle = (sessionId: string) => string | null | undefined;
export type ResolveAgentIdByTitle = (title: string) => string | null | undefined;

const WAKE_HEADER_RE =
  /^##\s+(?:Queued\s+(?:Code\s+Session|Agent)\s+[Ww]akes|Agent\s+Updates(?:\s+for\s+@[^\s]+)?)[ \t]*(?:\r?\n|$)/;
const RAW_SESSION_ID_RE = /^cs_[A-Za-z0-9-]+$/;
const BOT_WAKE_ENTRY_RE = /^-\s+\[(Completed|Failed|Escalation|Update|Message)\]\s+(.+)$/i;
const BOT_WAKE_META_HINT_RE =
  /\b(?:id:|branch:|Pull Request|checklist:|commits? ahead|uncommitted|clean working tree)\b/i;
const BOT_WAKE_FOOTER_RE = /^Review what landed, coordinate next steps or steer if needed\b.*$/i;
const BOT_WAKE_INTRO_RE = /^The following managed root Agent update\(s\) settled\b.*$/i;
const STILL_RUNNING_MANAGED_LINE_RE = /^Still running managed roots:\s*(.*)$/im;
const RUNTIME_STATE_RE = /^(running|idle|waiting_approval)$/i;

// New structured format:
// ### Fix wake UX — Completed (Agent ID: `cs_abc123`)
const STRUCTURED_ENTRY_HEADER_RE =
  /^###\s+(.+?)\s+[—–-]\s+(Completed|Failed|Message)\s+\((?:Agent ID:\s*)?`?(cs_[^\s)`]+)`?\)\s*$/;

// Alternate structured heading ordering:
// ### Completed — Fix wake UX (Agent ID: `cs_abc123`)
const STRUCTURED_ENTRY_ALT_HEADER_RE =
  /^###\s+(Completed|Failed|Message)\s+[—–-]\s+(.+?)\s+\((?:Agent ID:\s*)?`?(cs_[^\s)`]+)`?\)\s*$/;

// Legacy bracketed format (from PR #50):
// - [child_completed] Title (cs_abc123) [branch: singularity/foo · 1 commit ahead of main]
const BRACKETED_LEGACY_HEADER_RE =
  /^-\s+\[(child_completed|child_failed|message)\]\s+(.+?)(?:\s+\[([^\]]+)\])?\s*$/i;

// Original legacy bullet format:
// - child_completed from cs_abc123: summary
// - child_failed from cs_abc123: summary
// - Message from cs_abc123: summary
const LEGACY_ENTRY_HEADER_RE =
  /^-\s+(child_completed|child_failed|Message)\s+from\s+([^\s:]+)\s*:\s*(.*)$/i;

const META_BRANCH_RE = /^(?:-\s+|\s+)?Branch:\s*(.+)$/i;
const META_COMMITS_RE = /^(?:-\s+|\s+)?Commits:\s*(.+)$/i;
const META_DIFF_RE = /^(?:-\s+|\s+)?Working tree:\s*(.+)$/i;
const META_CHECKLIST_RE = /^(?:-\s+|\s+)?Checklist:\s*(.+)$/i;
const META_PR_RE = /^(?:-\s+|\s+)?Pull Request(?:\s+#\d+[^:]*)?:\s*(.+)$/i;
const META_SUMMARY_PREFIX_RE = /^(?:-\s+|\s+)?(?:Summary|Message):\s*(.*)$/i;

const STILL_RUNNING_LIST_ITEM_RE = /^-\s+(.+?)(?:\s+\((?:Agent ID:\s*)?`?(cs_[^\s)`]+)`?\))?\s*$/;

const TRAILING_STILL_RUNNING_NONE_RE = /\n*Still running:\s*none\s*$/i;
const TRAILING_STILL_RUNNING_BLOCK_RE = /\n*Still running:\s*\n((?:- .+(?:\n|$))+)\s*$/i;
const TRAILING_STILL_RUNNING_INLINE_RE = /(?:^|\n)Still running:\s*(.+?)\s*$/i;

export function isWakePromptContent(contentMd: string): boolean {
  return WAKE_HEADER_RE.test(contentMd.trimStart());
}

export function isAgentWakeMessage(
  msg: Pick<CodeMessage, 'authorKind' | 'authorId' | 'contentMd'>,
): boolean {
  if (!isWakePromptContent(msg.contentMd)) return false;
  if (msg.authorKind === 'system') return true;
  return msg.authorKind === 'provider' && !msg.authorId;
}

function normalizeWakeKind(raw: string): AgentWakeEntryKind {
  const lower = raw.trim().toLowerCase();
  if (lower === 'child_failed' || lower === 'failed') return 'failed';
  if (lower === 'message') return 'message';
  return 'completed';
}

function stripOuterBackticks(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function resolveTitle(
  parsedTitle: string | null,
  sourceSessionId: string | null,
  resolveAgentTitle?: ResolveAgentTitle,
): { title: string; isFallbackId: boolean } {
  const cleanParsed = parsedTitle?.replace(/\s+/g, ' ').trim() || null;
  const parsedLooksLikeId =
    cleanParsed !== null &&
    ((sourceSessionId !== null && cleanParsed === sourceSessionId) ||
      RAW_SESSION_ID_RE.test(cleanParsed));

  const liveTitle = sourceSessionId
    ? resolveAgentTitle?.(sourceSessionId)?.replace(/\s+/g, ' ').trim() || null
    : null;
  if (liveTitle) {
    return { title: liveTitle, isFallbackId: false };
  }
  if (cleanParsed && !parsedLooksLikeId) {
    return { title: cleanParsed, isFallbackId: false };
  }
  if (sourceSessionId) {
    return { title: sourceSessionId, isFallbackId: true };
  }
  return { title: cleanParsed || 'Agent', isFallbackId: false };
}

function parsePullRequestMeta(raw: string, fullLine?: string): AgentWakePullRequest | null {
  const trimmed = stripOuterBackticks(raw);
  if (!trimmed) return null;

  const urlMatch = trimmed.match(/https?:\/\/[^\s)>]+/);
  const url = urlMatch ? urlMatch[0].replace(/[.,;]+$/, '') : null;
  if (!url) return null;

  let prNumber: number | null = null;
  const parsedGh = parseGitHubPrUrl(url);
  if (parsedGh) {
    prNumber = parsedGh.number;
  } else {
    const hashSource = fullLine ?? trimmed;
    const hashMatch = hashSource.match(/#(\d+)\b/);
    if (hashMatch?.[1]) {
      const n = Number(hashMatch[1]);
      if (Number.isSafeInteger(n) && n > 0) prNumber = n;
    }
  }

  return {
    url,
    number: prNumber,
    label: prNumber !== null ? `#${prNumber}` : 'Pull Request',
  };
}

function normalizeSummary(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '(no summary)' || trimmed === '(missing message)') {
    return '';
  }
  return trimmed;
}

function parseStillRunningItem(
  raw: string,
  resolveAgentTitle?: ResolveAgentTitle,
): AgentWakeStillRunningItem | null {
  const clean = raw.trim();
  if (!clean) return null;

  const withIdAndState = /^(.+?)\s+\((cs_[^\s,)]+)\s*,\s*([^)]+)\)\s*$/.exec(clean);
  if (withIdAndState?.[1] && withIdAndState[2]) {
    const sessionId = withIdAndState[2].trim();
    const { title } = resolveTitle(withIdAndState[1], sessionId, resolveAgentTitle);
    return { sessionId, title };
  }

  const withParen = /^(.+?)\s+\((?:Agent ID:\s*)?`?([^)`]+)`?\)\s*$/.exec(clean);
  if (withParen?.[1] && withParen[2]) {
    const inner = withParen[2].trim();
    if (RAW_SESSION_ID_RE.test(inner)) {
      const { title } = resolveTitle(withParen[1], inner, resolveAgentTitle);
      return { sessionId: inner, title };
    }
    if (RUNTIME_STATE_RE.test(inner)) {
      const { title } = resolveTitle(withParen[1], null, resolveAgentTitle);
      return { sessionId: null, title };
    }
  }

  const isId = RAW_SESSION_ID_RE.test(clean);
  const sessionId = isId ? clean : null;
  const { title } = resolveTitle(isId ? null : clean, sessionId, resolveAgentTitle);
  return { sessionId, title };
}

function splitStillRunningItems(raw: string): string[] {
  const items: string[] = [];
  let current = '';
  let depth = 0;
  for (const ch of raw) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      if (current.trim()) items.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function parseStillRunningList(
  rawList: string,
  resolveAgentTitle?: ResolveAgentTitle,
): AgentWakeStillRunningItem[] {
  const raw = rawList.trim();
  if (!raw || raw.toLowerCase() === 'none') return [];

  const items: AgentWakeStillRunningItem[] = [];
  for (const part of splitStillRunningItems(raw)) {
    const parsed = parseStillRunningItem(part, resolveAgentTitle);
    if (parsed) items.push(parsed);
  }
  return items;
}

function extractStillRunning(
  body: string,
  resolveAgentTitle?: ResolveAgentTitle,
): { bodyWithoutStillRunning: string; stillRunning: AgentWakeStillRunningItem[] } {
  const normalized = body.replace(/\r\n/g, '\n');

  const withoutFooter = normalized
    .split('\n')
    .filter((line) => !BOT_WAKE_FOOTER_RE.test(line.trim()))
    .join('\n');
  const managedMatch = STILL_RUNNING_MANAGED_LINE_RE.exec(withoutFooter);
  if (managedMatch) {
    const lineIndex = withoutFooter.search(STILL_RUNNING_MANAGED_LINE_RE);
    return {
      bodyWithoutStillRunning: withoutFooter.slice(0, Math.max(0, lineIndex)).trimEnd(),
      stillRunning: parseStillRunningList(managedMatch[1] ?? '', resolveAgentTitle),
    };
  }

  if (TRAILING_STILL_RUNNING_NONE_RE.test(normalized)) {
    return {
      bodyWithoutStillRunning: normalized.replace(TRAILING_STILL_RUNNING_NONE_RE, '').trimEnd(),
      stillRunning: [],
    };
  }

  const blockMatch = TRAILING_STILL_RUNNING_BLOCK_RE.exec(normalized);
  if (blockMatch && blockMatch[1]) {
    const items: AgentWakeStillRunningItem[] = [];
    for (const rawLine of blockMatch[1].split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const m = STILL_RUNNING_LIST_ITEM_RE.exec(line);
      if (!m) continue;
      const sessionId = m[2]?.trim() || null;
      const { title } = resolveTitle(m[1] ?? null, sessionId, resolveAgentTitle);
      items.push({ sessionId, title });
    }
    return {
      bodyWithoutStillRunning: normalized.slice(0, blockMatch.index).trimEnd(),
      stillRunning: items,
    };
  }

  const inlineMatch = TRAILING_STILL_RUNNING_INLINE_RE.exec(normalized);
  if (inlineMatch && inlineMatch[1]) {
    const rawList = inlineMatch[1].trim();
    if (rawList.toLowerCase() === 'none') {
      return {
        bodyWithoutStillRunning: normalized.slice(0, inlineMatch.index).trimEnd(),
        stillRunning: [],
      };
    }

    return {
      bodyWithoutStillRunning: normalized.slice(0, inlineMatch.index).trimEnd(),
      stillRunning: parseStillRunningList(rawList, resolveAgentTitle),
    };
  }

  return { bodyWithoutStillRunning: normalized, stillRunning: [] };
}

function matchStructuredHeader(
  line: string,
): { rawTitle: string; kind: AgentWakeEntryKind; sourceSessionId: string } | null {
  const primary = STRUCTURED_ENTRY_HEADER_RE.exec(line);
  if (primary && primary[1] && primary[2] && primary[3]) {
    return {
      rawTitle: primary[1].trim(),
      kind: normalizeWakeKind(primary[2]),
      sourceSessionId: primary[3].trim(),
    };
  }
  const alt = STRUCTURED_ENTRY_ALT_HEADER_RE.exec(line);
  if (alt && alt[1] && alt[2] && alt[3]) {
    return {
      kind: normalizeWakeKind(alt[1]),
      rawTitle: alt[2].trim(),
      sourceSessionId: alt[3].trim(),
    };
  }
  return null;
}

function parseStructuredEntries(
  body: string,
  resolveAgentTitle?: ResolveAgentTitle,
): AgentWakeEntry[] {
  const lines = body.split('\n');
  const sections: Array<{
    header: { rawTitle: string; kind: AgentWakeEntryKind; sourceSessionId: string };
    lines: string[];
  }> = [];

  for (const line of lines) {
    const matched = matchStructuredHeader(line.trim());
    if (matched) {
      sections.push({ header: matched, lines: [] });
    } else if (sections.length > 0) {
      sections[sections.length - 1]!.lines.push(line);
    }
  }

  if (sections.length === 0) return [];

  return sections.map((section) => {
    let branch: string | null = null;
    let commitSummary: string | null = null;
    let diffStat: string | null = null;
    let checklistProgress: string | null = null;
    const pullRequests: AgentWakePullRequest[] = [];
    const summaryLines: string[] = [];
    let parsingMeta = true;

    for (const rawLine of section.lines) {
      const trimmed = rawLine.trim();
      if (parsingMeta) {
        if (!trimmed) continue;
        const branchMatch = META_BRANCH_RE.exec(trimmed);
        if (branchMatch?.[1]) {
          branch = stripOuterBackticks(branchMatch[1]) || null;
          continue;
        }
        const commitsMatch = META_COMMITS_RE.exec(trimmed);
        if (commitsMatch?.[1]) {
          commitSummary = commitsMatch[1].trim() || null;
          continue;
        }
        const diffMatch = META_DIFF_RE.exec(trimmed);
        if (diffMatch?.[1]) {
          diffStat = diffMatch[1].trim() || null;
          continue;
        }
        const checklistMatch = META_CHECKLIST_RE.exec(trimmed);
        if (checklistMatch?.[1]) {
          checklistProgress = checklistMatch[1].trim() || null;
          continue;
        }
        const prMatch = META_PR_RE.exec(trimmed);
        if (prMatch?.[1]) {
          const parsedPr = parsePullRequestMeta(prMatch[1], trimmed);
          if (parsedPr) pullRequests.push(parsedPr);
          continue;
        }
        const summaryPrefixMatch = META_SUMMARY_PREFIX_RE.exec(trimmed);
        if (summaryPrefixMatch) {
          parsingMeta = false;
          if (summaryPrefixMatch[1]?.trim()) {
            summaryLines.push(summaryPrefixMatch[1].trim());
          }
          continue;
        }
        parsingMeta = false;
      }
      summaryLines.push(rawLine);
    }

    const { title, isFallbackId } = resolveTitle(
      section.header.rawTitle,
      section.header.sourceSessionId,
      resolveAgentTitle,
    );

    return {
      kind: section.header.kind,
      sourceSessionId: section.header.sourceSessionId,
      title,
      isFallbackId,
      branch,
      commitSummary,
      diffStat,
      checklistProgress,
      pullRequest: pullRequests[0] ?? null,
      pullRequests,
      summary: normalizeSummary(summaryLines.join('\n')),
    };
  });
}

function parseLegacyEntries(body: string, resolveAgentTitle?: ResolveAgentTitle): AgentWakeEntry[] {
  const lines = body.split('\n');
  const chunks: Array<{
    kind: AgentWakeEntryKind;
    sourceSessionId: string | null;
    rawTitle: string | null;
    branch: string | null;
    commitSummary: string | null;
    diffStat: string | null;
    checklistProgress: string | null;
    lines: string[];
  }> = [];

  for (const line of lines) {
    const bracketed = BRACKETED_LEGACY_HEADER_RE.exec(line);
    if (bracketed && bracketed[1] && bracketed[2]) {
      const titlePart = bracketed[2].trim();
      const idParen = /^(.*?)\s*\((?:Agent ID:\s*)?`?(cs_[^\s)`]+)`?\)$/.exec(titlePart);
      let rawTitle: string | null = null;
      let sourceSessionId: string | null = null;
      if (idParen && idParen[2]) {
        rawTitle = idParen[1]?.trim() || null;
        sourceSessionId = idParen[2].trim();
      } else if (RAW_SESSION_ID_RE.test(titlePart)) {
        sourceSessionId = titlePart;
      } else {
        rawTitle = titlePart;
      }

      let branch: string | null = null;
      let commitSummary: string | null = null;
      let diffStat: string | null = null;
      let checklistProgress: string | null = null;
      if (bracketed[3]) {
        for (const part of bracketed[3].split('·')) {
          const clean = part.trim();
          if (!clean) continue;
          if (/^branch:\s*/i.test(clean)) {
            branch = stripOuterBackticks(clean.replace(/^branch:\s*/i, '')) || null;
          } else if (/^checklist:\s*/i.test(clean)) {
            checklistProgress = clean.replace(/^checklist:\s*/i, '').trim() || null;
          } else if (/uncommitted file/i.test(clean)) {
            diffStat = clean;
          } else if (/commits? ahead/i.test(clean)) {
            commitSummary = clean;
          }
        }
      }

      chunks.push({
        kind: normalizeWakeKind(bracketed[1]),
        sourceSessionId,
        rawTitle,
        branch,
        commitSummary,
        diffStat,
        checklistProgress,
        lines: [],
      });
      continue;
    }

    const legacy = LEGACY_ENTRY_HEADER_RE.exec(line);
    if (legacy && legacy[1] && legacy[2]) {
      const rawSource = stripOuterBackticks(legacy[2]);
      const sourceSessionId = RAW_SESSION_ID_RE.test(rawSource) ? rawSource : null;
      chunks.push({
        kind: normalizeWakeKind(legacy[1]),
        sourceSessionId,
        rawTitle: sourceSessionId ? null : rawSource,
        branch: null,
        commitSummary: null,
        diffStat: null,
        checklistProgress: null,
        lines: legacy[3] !== undefined && legacy[3].length > 0 ? [legacy[3]] : [],
      });
      continue;
    }

    if (chunks.length > 0) {
      chunks[chunks.length - 1]!.lines.push(line);
    }
  }

  if (chunks.length === 0) return [];

  return chunks.map((chunk) => {
    let branch = chunk.branch;
    const pullRequests: AgentWakePullRequest[] = [];
    const summaryLines: string[] = [];

    for (const line of chunk.lines) {
      const branchMatch = /^\s+Branch:\s*(.+)$/i.exec(line);
      if (branchMatch?.[1]) {
        branch = stripOuterBackticks(branchMatch[1]) || null;
        continue;
      }
      const prMatch = /^\s+Pull Request(?:\s+#\d+[^:]*)?:\s*(.+)$/i.exec(line);
      if (prMatch?.[1]) {
        const parsedPr = parsePullRequestMeta(prMatch[1], line);
        if (parsedPr) pullRequests.push(parsedPr);
        continue;
      }
      const summaryMatch = /^\s+Summary:\s*(.*)$/i.exec(line);
      if (summaryMatch) {
        if (summaryMatch[1]?.trim()) summaryLines.push(summaryMatch[1].trim());
        continue;
      }
      summaryLines.push(line);
    }

    const { title, isFallbackId } = resolveTitle(
      chunk.rawTitle,
      chunk.sourceSessionId,
      resolveAgentTitle,
    );

    return {
      kind: chunk.kind,
      sourceSessionId: chunk.sourceSessionId,
      title,
      isFallbackId,
      branch,
      commitSummary: chunk.commitSummary,
      diffStat: chunk.diffStat,
      checklistProgress: chunk.checklistProgress,
      pullRequest: pullRequests[0] ?? null,
      pullRequests,
      summary: normalizeSummary(summaryLines.join('\n')),
    };
  });
}

function splitBotWakeTitleAndMeta(rest: string): { rawTitle: string; meta: string } {
  const trimmed = rest.trim();
  const idx = trimmed.indexOf(' (');
  if (idx <= 0) return { rawTitle: trimmed, meta: '' };
  const maybeMeta = trimmed
    .slice(idx + 2)
    .replace(/\)\s*$/, '')
    .trim();
  if (!maybeMeta) return { rawTitle: trimmed, meta: '' };
  if (
    BOT_WAKE_META_HINT_RE.test(maybeMeta) ||
    maybeMeta.startsWith('id:') ||
    maybeMeta.startsWith('branch:')
  ) {
    return { rawTitle: trimmed.slice(0, idx).trim(), meta: maybeMeta };
  }
  return { rawTitle: trimmed, meta: '' };
}

function parseBotWakeMeta(meta: string): {
  sourceSessionId: string | null;
  branch: string | null;
  commitSummary: string | null;
  diffStat: string | null;
  checklistProgress: string | null;
  pullRequests: AgentWakePullRequest[];
} {
  let sourceSessionId: string | null = null;
  let branch: string | null = null;
  let commitSummary: string | null = null;
  let diffStat: string | null = null;
  let checklistProgress: string | null = null;
  const pullRequests: AgentWakePullRequest[] = [];
  if (!meta) {
    return { sourceSessionId, branch, commitSummary, diffStat, checklistProgress, pullRequests };
  }

  const idMatch = /\bid:\s*`?(cs_[^\s`·)]+)`?/i.exec(meta);
  if (idMatch?.[1]) sourceSessionId = idMatch[1].trim();

  for (const part of meta.split('·')) {
    const clean = part.trim();
    if (!clean) continue;
    if (/^id:\s*/i.test(clean)) continue;
    if (/^branch:\s*/i.test(clean)) {
      branch = stripOuterBackticks(clean.replace(/^branch:\s*/i, '')) || null;
      continue;
    }
    if (/^checklist:\s*/i.test(clean)) {
      checklistProgress = clean.replace(/^checklist:\s*/i, '').trim() || null;
      continue;
    }
    if (/^Pull Request\b/i.test(clean)) {
      const parsedPr = parsePullRequestMeta(clean, clean);
      if (parsedPr) pullRequests.push(parsedPr);
      continue;
    }
    if (/uncommitted file/i.test(clean) || /clean working tree/i.test(clean)) {
      diffStat = clean;
      continue;
    }
    if (/commits? ahead/i.test(clean) || /^0 commits ahead/i.test(clean)) {
      commitSummary = clean;
    }
  }

  return { sourceSessionId, branch, commitSummary, diffStat, checklistProgress, pullRequests };
}

function normalizeBotWakeKind(raw: string): AgentWakeEntryKind {
  const lower = raw.trim().toLowerCase();
  if (lower === 'failed') return 'failed';
  if (lower === 'escalation' || lower === 'update' || lower === 'message') return 'message';
  return 'completed';
}

function parseBotWakeEntries(
  body: string,
  resolveAgentTitle?: ResolveAgentTitle,
): AgentWakeEntry[] {
  const lines = body.split('\n');
  const chunks: Array<{
    kind: AgentWakeEntryKind;
    sourceSessionId: string | null;
    rawTitle: string;
    branch: string | null;
    commitSummary: string | null;
    diffStat: string | null;
    checklistProgress: string | null;
    pullRequests: AgentWakePullRequest[];
    lines: string[];
  }> = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || BOT_WAKE_INTRO_RE.test(trimmed) || BOT_WAKE_FOOTER_RE.test(trimmed)) {
      if (chunks.length > 0 && !trimmed) chunks[chunks.length - 1]!.lines.push(line);
      continue;
    }
    const matched = BOT_WAKE_ENTRY_RE.exec(trimmed);
    if (matched?.[1] && matched[2]) {
      const { rawTitle, meta } = splitBotWakeTitleAndMeta(matched[2]);
      const parsedMeta = parseBotWakeMeta(meta);
      chunks.push({
        kind: normalizeBotWakeKind(matched[1]),
        sourceSessionId: parsedMeta.sourceSessionId,
        rawTitle,
        branch: parsedMeta.branch,
        commitSummary: parsedMeta.commitSummary,
        diffStat: parsedMeta.diffStat,
        checklistProgress: parsedMeta.checklistProgress,
        pullRequests: parsedMeta.pullRequests,
        lines: [],
      });
      continue;
    }
    if (chunks.length > 0) {
      chunks[chunks.length - 1]!.lines.push(line);
    }
  }

  if (chunks.length === 0) return [];

  return chunks.map((chunk) => {
    const pullRequests = [...chunk.pullRequests];
    const summaryLines: string[] = [];
    for (const line of chunk.lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const childPrMatch = /^Child Pull Requests:\s*(.+)$/i.exec(trimmed);
      if (childPrMatch?.[1]) {
        for (const part of childPrMatch[1].split(',')) {
          const parsedPr = parsePullRequestMeta(part, part);
          if (parsedPr) pullRequests.push(parsedPr);
        }
        continue;
      }
      const summaryMatch = /^(?:Summary|Message|Error):\s*(.*)$/i.exec(trimmed);
      if (summaryMatch) {
        if (summaryMatch[1]?.trim()) summaryLines.push(summaryMatch[1].trim());
        continue;
      }
      summaryLines.push(trimmed);
    }

    const { title, isFallbackId } = resolveTitle(
      chunk.rawTitle,
      chunk.sourceSessionId,
      resolveAgentTitle,
    );

    return {
      kind: chunk.kind,
      sourceSessionId: chunk.sourceSessionId,
      title,
      isFallbackId,
      branch: chunk.branch,
      commitSummary: chunk.commitSummary,
      diffStat: chunk.diffStat,
      checklistProgress: chunk.checklistProgress,
      pullRequest: pullRequests[0] ?? null,
      pullRequests,
      summary: normalizeSummary(summaryLines.join('\n')),
    };
  });
}

export function parseWakePromptContent(
  contentMd: string,
  resolveAgentTitle?: ResolveAgentTitle,
): ParsedAgentWakeMessage | null {
  if (!isWakePromptContent(contentMd)) return null;

  const trimmed = contentMd.trimStart();
  const afterHeader = trimmed.replace(WAKE_HEADER_RE, '').trim();
  const { bodyWithoutStillRunning, stillRunning } = extractStillRunning(
    afterHeader,
    resolveAgentTitle,
  );

  let entries = parseStructuredEntries(bodyWithoutStillRunning, resolveAgentTitle);
  if (entries.length === 0) {
    entries = parseBotWakeEntries(bodyWithoutStillRunning, resolveAgentTitle);
  }
  if (entries.length === 0) {
    entries = parseLegacyEntries(bodyWithoutStillRunning, resolveAgentTitle);
  }

  const fallbackBody = bodyWithoutStillRunning
    .split('\n')
    .filter((line) => {
      const trimmedLine = line.trim();
      return (
        trimmedLine.length > 0 &&
        !BOT_WAKE_INTRO_RE.test(trimmedLine) &&
        !BOT_WAKE_FOOTER_RE.test(trimmedLine)
      );
    })
    .join('\n')
    .trim();

  return {
    entries,
    stillRunning,
    rawFallback: entries.length === 0 ? fallbackBody || null : null,
  };
}

export function parseAgentWakeMessage(
  msg: Pick<CodeMessage, 'authorKind' | 'authorId' | 'contentMd'>,
  resolveAgentTitle?: ResolveAgentTitle,
): ParsedAgentWakeMessage | null {
  if (!isAgentWakeMessage(msg)) return null;
  return parseWakePromptContent(msg.contentMd, resolveAgentTitle);
}

export function uniqueSessionIdForTitle(
  sessions: ReadonlyArray<{ id: string; title: string }>,
  title: string,
): string | null {
  const needle = title.replace(/\s+/g, ' ').trim();
  if (!needle) return null;
  const matches = sessions.filter(
    (session) => session.title.replace(/\s+/g, ' ').trim() === needle,
  );
  return matches.length === 1 ? (matches[0]?.id ?? null) : null;
}

export function resolveWakeSessionIds(
  parsed: ParsedAgentWakeMessage,
  resolveIdByTitle?: ResolveAgentIdByTitle,
  resolveAgentTitle?: ResolveAgentTitle,
): ParsedAgentWakeMessage {
  if (!resolveIdByTitle) return parsed;

  const hydrateId = (sessionId: string | null, title: string): string | null => {
    if (sessionId) return sessionId;
    return resolveIdByTitle(title)?.trim() || null;
  };

  return {
    ...parsed,
    entries: parsed.entries.map((entry) => {
      const sourceSessionId = hydrateId(entry.sourceSessionId, entry.title);
      const { title, isFallbackId } = resolveTitle(entry.title, sourceSessionId, resolveAgentTitle);
      return { ...entry, sourceSessionId, title, isFallbackId };
    }),
    stillRunning: parsed.stillRunning.map((item) => {
      const sessionId = hydrateId(item.sessionId, item.title);
      const { title } = resolveTitle(item.title, sessionId, resolveAgentTitle);
      return { sessionId, title };
    }),
  };
}

/**
 * Demotes ATX headings and strips thematic breaks inside wake summaries so
 * compact wake cards preserve inline markdown (PR links, file refs, code spans,
 * lists) without blowing up visual hierarchy.
 */
export function normalizeWakeSummaryMarkdown(summary: string): string {
  if (!summary) return '';
  let inFence = false;
  return summary
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        return '';
      }
      const heading = /^(\s*)#{1,6}\s+(.+?)\s*#*$/.exec(line);
      if (heading && heading[2]) {
        return `${heading[1] ?? ''}**${heading[2].trim()}**`;
      }
      return line;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function shouldCollapseWakeSummary(summary: string): boolean {
  const trimmed = summary.trim();
  if (!trimmed) return false;
  if (trimmed.length > 180) return true;
  return trimmed.split('\n').length > 2;
}
