import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createExecutionIsolator,
  type AcpSessionHandle,
  type ExecutionIsolator,
  type IsolationPolicy,
} from '@singularity/acp';
import {
  BotMemorySettingsSchema,
  type Bot,
  type Conversation,
  type MemoryGardenRun,
  type MemoryGardenRunTrigger,
  type Message,
  type ProviderProfile,
  type Workspace,
} from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import {
  isMemoryOnlyPermissionAllowed,
  MAX_MEMORY_INDEX_CHARS,
  MAX_MEMORY_INDEX_FILES,
  type TurnOrchestrator,
} from '../orchestrator.js';
import { EPISODIC_DECAY_DAYS, formatGardenFileList } from '../bot-memory.js';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import type { WsHub } from '../ws-hub.js';
import { parseCronExpression, validateTimezone, type ParsedCronExpression } from './cron.js';

export const DEFAULT_GARDENING_CRON = '0 3 * * 0';
export const DEFAULT_CHECK_INTERVAL_MS = 60 * 60 * 1000;
export const DEFAULT_BUSY_DEFER_MS = 60_000;
export const DEFAULT_MAX_BUSY_DEFERS = 5;
export const DEFAULT_CATCHUP_STAGGER_MS = 15_000;
export const DEFAULT_GARDENING_TIMEOUT_MS = 120_000;

const MAX_SUMMARY_CHARS = 500;
const MAX_SCAN_DEPTH = 4;
const MAX_SCAN_FILES = 1_000;
const HANDOFF_ARCHIVE_FILE_RE = /^handoff-.*\.md$/i;

export function buildMemoryGardenPrompt(input: { botSlug: string; activeFiles: string[] }): string {
  const grouped = formatGardenFileList(input.activeFiles);
  return [
    `You are performing a scheduled Memory Gardening pass for @${input.botSlug}.`,
    `Your working directory is bots/${input.botSlug}/memory/. You may ONLY read and write files inside bots/${input.botSlug}/memory/.`,
    '',
    `Active memory files (${input.activeFiles.length}):`,
    ...(grouped.length > 0 ? grouped : input.activeFiles.map((f) => `- ${f}`)),
    '',
    'Cognitive memory types:',
    '- Semantic Memory: durable facts, user preferences, architectural/domain invariants. Store as memory/semantic/<topic>.md.',
    '- Procedural Memory: how-to workflows, verification steps, recurring pitfalls, tool-usage patterns. Store as memory/procedural/<topic>.md.',
    '- Episodic Memory: significant dated events, decisions, and lessons. Store as memory/episodic/YYYY-MM-DD-<slug>.md.',
    '- Working Memory (live chat, Session Handoff tails, handoff-*.md transcripts) is NOT durable memory. Never copy it into MEMORY.md.',
    '',
    'Instructions:',
    '1. Review MEMORY.md and the active topic files. Classify unclassified notes into semantic/, procedural/, or episodic/ when the type is clear. Leave a file unclassified only when the type is genuinely mixed or unclear.',
    '2. Apply ADD / UPDATE / SUPERSEDE / NOOP. Consolidate duplicates into one canonical note. Overwrite superseded facts in place. Move completed, stale, superseded, chat-summary, Pull Request changelog, CSS-token, and stale-status residue to bots/' +
      input.botSlug +
      '/memory/archive/ (never hard-delete valuable history).',
    `3. Decay Episodic Memory: archive episodic notes older than ${EPISODIC_DECAY_DAYS} days unless they still bind a current decision. Before archiving, promote any reusable lesson into Procedural Memory or any still-true fact into Semantic Memory.`,
    '4. Rewrite MEMORY.md as a Hot index with recommended sections Semantic, Procedural, Working Priorities, and Topic Index. Keep only durable pointers and standing rules. Strip chat summaries, Pull Request changelogs, CSS tokens, and stale status snapshots.',
    `5. Keep MEMORY.md concise and well under ${MAX_MEMORY_INDEX_CHARS.toLocaleString()} characters, and keep active topic files <= ${MAX_MEMORY_INDEX_FILES}.`,
    '6. Salience gate: durable memory keeps only notes that will still matter after the current conversation ends. If a candidate is chatter, NOOP.',
    '7. Do NOT run shell commands, external MCP tools, or access private/, shared/, or any path outside bots/' +
      input.botSlug +
      '/memory/.',
    '8. If a contradiction has a clear winner, UPDATE or SUPERSEDE. If genuine unresolved contradictions remain, DO NOT silently guess. List them at the end of your response under a `CONTRADICTIONS:` heading with one bullet (`- ...`) per contradiction. If there are none, omit that heading.',
    '9. Provide a concise 1-2 sentence summary of what you classified, updated, promoted, or archived.',
  ].join('\n');
}

export class MemoryGardenConflictError extends Error {
  public readonly statusCode = 409;
  public readonly status = 409;

  constructor(message = 'Memory Gardening is already running for this Bot') {
    super(message);
    this.name = 'MemoryGardenConflictError';
  }
}

export class MemoryGardenNotFoundError extends Error {
  public readonly statusCode = 404;
  public readonly status = 404;

  constructor(message = 'Bot not found') {
    super(message);
    this.name = 'MemoryGardenNotFoundError';
  }
}

export interface MemoryGardenerOptions {
  storage: StorageProvider;
  runtime: ProviderRuntimeAdapter;
  wsHub: WsHub;
  orchestrator?: Pick<TurnOrchestrator, 'getSessionPool' | 'ensureDirectChatForBot'>;
  isBotBusy?: (botId: string) => boolean;
  resolveWorkspaceId?: () => Promise<string | null>;
  resolveProviderEnv?: (
    workspaceId: string,
    profile: ProviderProfile,
  ) => Promise<Record<string, string>>;
  redactText?: (text: string) => string;
  isolator?: ExecutionIsolator;
  appInternalRoot?: string;
  timezone?: string;
  now?: () => number;
  checkIntervalMs?: number;
  busyDeferMs?: number;
  maxBusyDefers?: number;
  catchUpStaggerMs?: number;
  gardeningTimeoutMs?: number;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dayOfWeek: number;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

function getZonedParts(date: Date, timezone: string): ZonedParts {
  if (timezone === 'UTC') {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      dayOfWeek: date.getUTCDay(),
    };
  }

  const parts = getZonedFormatter(timezone).formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dayOfWeek = 0;

  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'weekday') dayOfWeek = WEEKDAY_MAP[part.value] ?? 0;
  }

  return { year, month, day, hour, minute, dayOfWeek };
}

function matchesCronDay(parsed: ParsedCronExpression, day: number, dayOfWeek: number): boolean {
  const domMatches = parsed.dayOfMonth.values.has(day);
  const dowMatches = parsed.dayOfWeek.values.has(dayOfWeek);

  if (parsed.dayOfMonth.wildcard && parsed.dayOfWeek.wildcard) {
    return true;
  }
  if (parsed.dayOfMonth.wildcard) {
    return dowMatches;
  }
  if (parsed.dayOfWeek.wildcard) {
    return domMatches;
  }
  return domMatches || dowMatches;
}

/**
 * Computes the most recent UTC timestamp (ms) <= `nowMs` matching `expression` in `timezone`.
 * Defaults to the local system timezone (falling back to UTC).
 */
export function computeLastCronRunMs(
  expression: string,
  nowMs: number,
  timezone?: string,
): number | null {
  const parsed = parseCronExpression(expression);
  const resolvedTz = validateTimezone(
    timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC',
  );

  let cursorMs = Math.floor(nowMs / 60_000) * 60_000;
  const minCursorMs = cursorMs - 5 * 366 * 24 * 60 * 60_000;

  while (cursorMs >= minCursorMs) {
    const candidate = new Date(cursorMs);
    const parts = getZonedParts(candidate, resolvedTz);

    if (!parsed.month.values.has(parts.month)) {
      const elapsedInDay = parts.hour * 60 + parts.minute;
      const jumpMinutes = Math.max(1, elapsedInDay + 1 - (resolvedTz === 'UTC' ? 0 : 60));
      cursorMs -= jumpMinutes * 60_000;
      continue;
    }

    if (!matchesCronDay(parsed, parts.day, parts.dayOfWeek)) {
      const elapsedInDay = parts.hour * 60 + parts.minute;
      const jumpMinutes = Math.max(1, elapsedInDay + 1 - (resolvedTz === 'UTC' ? 0 : 60));
      cursorMs -= jumpMinutes * 60_000;
      continue;
    }

    if (!parsed.hour.values.has(parts.hour)) {
      const jumpMinutes = Math.max(1, parts.minute + 1);
      cursorMs -= jumpMinutes * 60_000;
      continue;
    }

    if (!parsed.minute.values.has(parts.minute)) {
      cursorMs -= 60_000;
      continue;
    }

    return cursorMs;
  }

  return null;
}

interface MemorySnapshot {
  activeHashes: Map<string, string>;
  archiveFiles: Set<string>;
}

async function resolveBotMemoryDir(workspaceRoot: string, botSlug: string): Promise<string | null> {
  const rawBotHome = path.join(workspaceRoot, 'bots', botSlug);
  const rawMemoryDir = path.join(rawBotHome, 'memory');
  try {
    const [realWsRoot, realBotHome, realMemoryDir] = await Promise.all([
      fs.realpath(workspaceRoot),
      fs.realpath(rawBotHome),
      fs.realpath(rawMemoryDir),
    ]);
    const wsPrefix = realWsRoot.endsWith(path.sep) ? realWsRoot : `${realWsRoot}${path.sep}`;
    if (!realBotHome.startsWith(wsPrefix)) {
      return null;
    }
    if (realMemoryDir !== path.join(realBotHome, 'memory')) {
      return null;
    }
    const stat = await fs.stat(realMemoryDir);
    if (!stat.isDirectory()) return null;
    return realMemoryDir;
  } catch {
    return null;
  }
}

async function snapshotMemoryDirectory(realMemoryDir: string): Promise<MemorySnapshot> {
  const activeHashes = new Map<string, string>();
  const archiveFiles = new Set<string>();
  const prefix = realMemoryDir.endsWith(path.sep) ? realMemoryDir : `${realMemoryDir}${path.sep}`;

  let totalScanned = 0;

  const walk = async (dir: string, depth: number, inArchive: boolean): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH || totalScanned >= MAX_SCAN_FILES) return;
    let dirents;
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirents) {
      if (totalScanned >= MAX_SCAN_FILES) break;
      if (dirent.name.startsWith('.')) continue;

      const candidate = path.join(dir, dirent.name);
      let realCandidate: string;
      try {
        realCandidate = await fs.realpath(candidate);
      } catch {
        continue;
      }
      if (!realCandidate.startsWith(prefix)) continue;

      let stat;
      try {
        stat = await fs.stat(realCandidate);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        const nextInArchive = inArchive || (depth === 1 && dirent.name === 'archive');
        await walk(realCandidate, depth + 1, nextInArchive);
      } else if (stat.isFile()) {
        totalScanned += 1;
        const rel = path.relative(realMemoryDir, realCandidate).split(path.sep).join('/');
        if (!rel) continue;

        if (inArchive) {
          archiveFiles.add(rel);
        } else {
          if (HANDOFF_ARCHIVE_FILE_RE.test(dirent.name)) continue;
          try {
            const buf = await fs.readFile(realCandidate);
            const hash = crypto.createHash('sha256').update(buf).digest('hex');
            activeHashes.set(rel, hash);
          } catch {
            // Skip unreadable files
          }
        }
      }
    }
  };

  await walk(realMemoryDir, 1, false);
  return { activeHashes, archiveFiles };
}

function isPlaceholderContradiction(text: string): boolean {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, '');
  return (
    !normalized ||
    normalized === 'none' ||
    normalized === 'n/a' ||
    normalized === 'no contradictions' ||
    normalized === 'no contradictions found' ||
    normalized === 'no unresolved contradictions'
  );
}

/**
 * Extracts unresolved contradictions flagged by the Bot at the end of its Memory Gardening response.
 * Supports either a `CONTRADICTIONS:` / `## Open Contradictions` bullet section or a JSON block
 * containing `{ "contradictions": [...] }`.
 */
export function parseContradictionsFromResponse(responseText: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();

  const addItem = (raw: string) => {
    const cleaned = raw
      .trim()
      .replace(/^[-*•]\s+/, '')
      .trim();
    if (!cleaned || isPlaceholderContradiction(cleaned)) return;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      found.push(cleaned);
    }
  };

  // 1. Check fenced JSON blocks for { "contradictions": [...] }
  const jsonBlockRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let jsonMatch: RegExpExecArray | null;
  while ((jsonMatch = jsonBlockRe.exec(responseText)) !== null) {
    const block = jsonMatch[1]?.trim();
    if (!block) continue;
    try {
      const parsed = JSON.parse(block) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        'contradictions' in parsed &&
        Array.isArray((parsed as { contradictions: unknown }).contradictions)
      ) {
        for (const item of (parsed as { contradictions: unknown[] }).contradictions) {
          if (typeof item === 'string') {
            addItem(item);
          }
        }
      }
    } catch {
      // Ignore non-JSON fenced blocks
    }
  }

  // 2. Check Markdown/plain-text `CONTRADICTIONS:` or `## Open Contradictions` section
  const lines = responseText.split(/\r?\n/);
  let inSection = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:#{1,4}\s*)?(?:open\s+)?contradictions\s*:?\s*$/i.test(trimmed)) {
      inSection = true;
      continue;
    }
    if (inSection) {
      if (!trimmed) {
        if (found.length > 0) {
          inSection = false;
        }
        continue;
      }
      if (/^#{1,4}\s+/.test(trimmed) || /^[A-Z][A-Z0-9 _-]+:\s*$/.test(trimmed)) {
        inSection = false;
        continue;
      }
      const bulletMatch = /^[-*•]\s+(.+)$/.exec(trimmed) ?? /^\d+\.\s+(.+)$/.exec(trimmed);
      if (bulletMatch?.[1]) {
        addItem(bulletMatch[1]);
      } else if (found.length === 0 && !isPlaceholderContradiction(trimmed)) {
        // Single-line contradiction directly under header
        if (!trimmed.startsWith('```')) {
          addItem(trimmed);
        }
      } else {
        inSection = false;
      }
    }
  }

  return found;
}

function buildGardenSummary(
  responseText: string,
  filesUpdated: number,
  filesArchived: number,
  contradictionsCount: number,
): string {
  // Strip fenced JSON and CONTRADICTIONS section to extract a clean prose summary if available
  const cleaned = responseText
    .replace(/```[\s\S]*?```/g, '')
    .replace(/(?:^|\n)(?:#{1,4}\s*)?(?:open\s+)?contradictions\s*:?[\s\S]*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  let summary = cleaned;
  if (!summary) {
    const parts: string[] = [];
    if (filesUpdated > 0) {
      parts.push(`Updated ${filesUpdated} memory file${filesUpdated === 1 ? '' : 's'}`);
    }
    if (filesArchived > 0) {
      parts.push(`archived ${filesArchived} stale file${filesArchived === 1 ? '' : 's'}`);
    }
    if (contradictionsCount > 0) {
      parts.push(
        `flagged ${contradictionsCount} contradiction${contradictionsCount === 1 ? '' : 's'}`,
      );
    }
    summary = parts.length > 0 ? parts.join(', ') : 'Reviewed memory; no changes needed';
  }

  if (summary.length > MAX_SUMMARY_CHARS) {
    return `${summary.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…`;
  }
  return summary;
}

type DriverTerminalState =
  | { kind: 'completed' }
  | { kind: 'interrupted'; reason?: string }
  | { kind: 'failed'; error: string }
  | null;

export class MemoryGardener {
  private readonly options: MemoryGardenerOptions;
  private readonly now: () => number;
  private readonly checkIntervalMs: number;
  private readonly busyDeferMs: number;
  private readonly maxBusyDefers: number;
  private readonly catchUpStaggerMs: number;
  private readonly gardeningTimeoutMs: number;
  private readonly appInternalRoot: string;

  private readonly inFlightBots = new Set<string>();
  private readonly scheduledBots = new Set<string>();
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private stopped = false;

  constructor(options: MemoryGardenerOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.busyDeferMs = options.busyDeferMs ?? DEFAULT_BUSY_DEFER_MS;
    this.maxBusyDefers = options.maxBusyDefers ?? DEFAULT_MAX_BUSY_DEFERS;
    this.catchUpStaggerMs = options.catchUpStaggerMs ?? DEFAULT_CATCHUP_STAGGER_MS;
    this.gardeningTimeoutMs = options.gardeningTimeoutMs ?? DEFAULT_GARDENING_TIMEOUT_MS;
    this.appInternalRoot =
      options.appInternalRoot ??
      process.env.SINGULARITY_HOME ??
      path.join(os.homedir(), '.singularity');
  }

  private async resolveWorkspace(workspaceId?: string): Promise<Workspace | null> {
    if (workspaceId) {
      const ws = await this.options.storage.repos.workspaces.getById(workspaceId);
      if (ws) return ws;
    }
    if (this.options.resolveWorkspaceId) {
      const resolvedId = await this.options.resolveWorkspaceId();
      if (resolvedId) {
        const ws = await this.options.storage.repos.workspaces.getById(resolvedId);
        if (ws) return ws;
      }
    }
    return this.options.storage.repos.workspaces.getDefault();
  }

  public isBotGardening(botId: string): boolean {
    for (const key of this.inFlightBots) {
      if (key === botId || key.endsWith(`:${botId}`)) {
        return true;
      }
    }
    return false;
  }

  private checkBotBusy(botId: string): boolean {
    if (this.options.isBotBusy) {
      return this.options.isBotBusy(botId);
    }
    if (this.options.orchestrator) {
      return this.options.orchestrator
        .getSessionPool()
        .listEntries()
        .some((entry) => entry.botId === botId && entry.busy);
    }
    return false;
  }

  private redactText(text: string): string {
    return this.options.redactText ? this.options.redactText(text) : text;
  }

  private scheduleTimer(fn: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.pendingTimers.delete(timer);
      if (!this.stopped) {
        fn();
      }
    }, delayMs);
    timer.unref?.();
    this.pendingTimers.add(timer);
    return timer;
  }

  public async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;

    const ws = await this.resolveWorkspace();
    if (ws) {
      await this.options.storage.repos.memoryGardenRuns.markRunningFailedOnBoot(ws.id);
    }

    // Trigger initial missed-run catch-up sweep
    void this.checkDueBots().catch((err) => {
      console.warn('[memory-gardener] Initial due-bot check failed:', err);
    });

    if (this.checkIntervalMs > 0) {
      this.intervalTimer = setInterval(() => {
        void this.checkDueBots().catch((err) => {
          console.warn('[memory-gardener] Periodic due-bot check failed:', err);
        });
      }, this.checkIntervalMs);
      this.intervalTimer.unref?.();
    }
  }

  public stop(): void {
    this.stopped = true;
    this.started = false;
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    for (const timer of this.pendingTimers) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    this.scheduledBots.clear();
  }

  public async checkDueBots(nowMs?: number): Promise<string[]> {
    if (this.stopped) return [];
    const ws = await this.resolveWorkspace();
    if (!ws) return [];

    const currentMs = nowMs ?? this.now();
    const bots = await this.options.storage.repos.bots.list(ws.id, {
      includeArchived: false,
    });

    const dueBots: Bot[] = [];
    for (const bot of bots) {
      const memSettings = BotMemorySettingsSchema.parse(bot.memorySettings ?? {});
      if (memSettings.gardening.enabled === false) continue;

      const botKey = `${ws.id}:${bot.id}`;
      if (this.inFlightBots.has(botKey) || this.scheduledBots.has(botKey)) {
        continue;
      }

      const cronExpr = memSettings.gardening.cron || DEFAULT_GARDENING_CRON;
      let lastScheduledMs: number | null;
      try {
        lastScheduledMs = computeLastCronRunMs(cronExpr, currentMs, this.options.timezone);
      } catch (err) {
        console.warn(
          `[memory-gardener] Invalid cron "${cronExpr}" for @${bot.slug}:`,
          err instanceof Error ? err.message : err,
        );
        continue;
      }
      if (lastScheduledMs === null) continue;

      if (!bot.lastGardenedAt) {
        const realMemoryDir = await resolveBotMemoryDir(ws.rootPath, bot.slug);
        if (!realMemoryDir) continue;
        const snapshot = await snapshotMemoryDirectory(realMemoryDir);
        if (snapshot.activeHashes.size === 0) continue;
        dueBots.push(bot);
      } else {
        const lastGardenedMs = Date.parse(bot.lastGardenedAt);
        if (!Number.isFinite(lastGardenedMs) || lastGardenedMs < lastScheduledMs) {
          dueBots.push(bot);
        }
      }
    }

    const scheduledIds: string[] = [];
    for (let i = 0; i < dueBots.length; i += 1) {
      const bot = dueBots[i]!;
      const botKey = `${ws.id}:${bot.id}`;
      this.scheduledBots.add(botKey);
      scheduledIds.push(bot.id);
      const staggerDelay = i * this.catchUpStaggerMs;
      this.enqueueScheduledRun(ws.id, bot.id, staggerDelay, 0);
    }

    return scheduledIds;
  }

  private enqueueScheduledRun(
    workspaceId: string,
    botId: string,
    delayMs: number,
    deferCount: number,
  ): void {
    const botKey = `${workspaceId}:${botId}`;
    const execute = () => {
      if (this.stopped) {
        this.scheduledBots.delete(botKey);
        return;
      }

      if (this.checkBotBusy(botId)) {
        if (deferCount < this.maxBusyDefers) {
          this.enqueueScheduledRun(workspaceId, botId, this.busyDeferMs, deferCount + 1);
        } else {
          this.scheduledBots.delete(botKey);
        }
        return;
      }

      this.scheduledBots.delete(botKey);
      void this.runGardenForBot(workspaceId, botId, 'scheduled').catch((err) => {
        if (!(err instanceof MemoryGardenConflictError)) {
          console.warn(`[memory-gardener] Scheduled gardening failed for ${botId}:`, err);
        }
      });
    };

    if (delayMs <= 0) {
      this.scheduleTimer(execute, 0);
    } else {
      this.scheduleTimer(execute, delayMs);
    }
  }

  private async ensureDirectChat(workspaceId: string, bot: Bot): Promise<Conversation> {
    if (this.options.orchestrator) {
      return this.options.orchestrator.ensureDirectChatForBot(workspaceId, bot);
    }

    const existing = await this.options.storage.repos.conversations.findDirectChat(
      workspaceId,
      bot.id,
    );
    if (existing) return existing;

    const nowIso = new Date(this.now()).toISOString();
    const conv: Conversation = {
      id: `conv_${crypto.randomUUID()}`,
      workspaceId,
      kind: 'direct_chat',
      title: bot.name,
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: bot.id,
      checklist: null,
      archivedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const saved = await this.options.storage.repos.conversations.upsert(conv);
    await this.options.storage.repos.conversations.addMember({
      conversationId: saved.id,
      actorKind: 'human',
      actorId: 'local_human',
      role: 'owner',
      joinedAt: nowIso,
    });
    await this.options.storage.repos.conversations.addMember({
      conversationId: saved.id,
      actorKind: 'bot',
      actorId: bot.id,
      role: 'member',
      joinedAt: nowIso,
    });
    return saved;
  }

  private async notifyContradictions(
    workspaceId: string,
    bot: Bot,
    contradictions: string[],
  ): Promise<void> {
    if (contradictions.length === 0) return;

    const directChat = await this.ensureDirectChat(workspaceId, bot);
    const nowIso = new Date(this.now()).toISOString();
    const contentMd = [
      `During Memory Gardening, I found ${
        contradictions.length === 1 ? 'a contradiction' : `${contradictions.length} contradictions`
      } in my memory that need your input:`,
      '',
      ...contradictions.map((c) => `- ${c}`),
      '',
      'Which rule should win? Reply here and I will update my memory.',
    ].join('\n');

    const message: Message = {
      id: `msg_${crypto.randomUUID()}`,
      workspaceId,
      conversationId: directChat.id,
      actor: { kind: 'bot', id: bot.id, displayName: bot.name },
      turnId: null,
      providerProfileId: bot.defaultProviderProfileId,
      status: 'completed',
      contentMd,
      blocks: [{ kind: 'text', text: contentMd }],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const saved = await this.options.storage.repos.messages.upsert(message);
    this.options.wsHub.broadcast(workspaceId, 'message.created', {
      conversationId: directChat.id,
      message: saved,
    });
  }

  public async runGardenForBot(
    workspaceId: string,
    botId: string,
    trigger: MemoryGardenRunTrigger,
  ): Promise<MemoryGardenRun> {
    const ws = await this.resolveWorkspace(workspaceId);
    if (!ws) {
      throw new MemoryGardenNotFoundError('Workspace not initialized');
    }

    const bot = await this.options.storage.repos.bots.getById(botId);
    if (!bot || bot.workspaceId !== ws.id) {
      throw new MemoryGardenNotFoundError('Bot not found');
    }

    const botKey = `${ws.id}:${bot.id}`;
    if (this.inFlightBots.has(botKey)) {
      throw new MemoryGardenConflictError();
    }
    const existingRunning = await this.options.storage.repos.memoryGardenRuns.getRunningByBot(
      ws.id,
      bot.id,
    );
    if (existingRunning) {
      throw new MemoryGardenConflictError();
    }
    if (this.checkBotBusy(bot.id)) {
      throw new MemoryGardenConflictError(
        'Bot is currently mid-turn; wait for completion before gardening memory',
      );
    }

    this.inFlightBots.add(botKey);
    try {
      const realMemoryDir = await resolveBotMemoryDir(ws.rootPath, bot.slug);
      const beforeSnapshot = realMemoryDir
        ? await snapshotMemoryDirectory(realMemoryDir)
        : { activeHashes: new Map<string, string>(), archiveFiles: new Set<string>() };

      // Zero-file short-circuit: spend ZERO LLM turns
      if (!realMemoryDir || beforeSnapshot.activeHashes.size === 0) {
        const nowIso = new Date(this.now()).toISOString();
        const skippedRun: MemoryGardenRun = {
          id: `mg_${crypto.randomUUID()}`,
          workspaceId: ws.id,
          botId: bot.id,
          trigger,
          status: 'skipped',
          summary: 'No memory files to garden',
          filesUpdated: 0,
          filesArchived: 0,
          contradictionsFlagged: 0,
          error: null,
          startedAt: nowIso,
          finishedAt: nowIso,
        };
        const savedRun = await this.options.storage.repos.memoryGardenRuns.upsert(skippedRun);
        await this.options.storage.repos.bots.upsert({
          ...bot,
          lastGardenedAt: nowIso,
          lastGardenSummary: savedRun.summary,
          updatedAt: nowIso,
        });
        this.options.wsHub.broadcast(ws.id, 'bot.memory_gardened', {
          botId: bot.id,
          run: savedRun,
          lastGardenedAt: nowIso,
          summary: savedRun.summary,
        });
        return savedRun;
      }

      const startedAtIso = new Date(this.now()).toISOString();
      const runningRun: MemoryGardenRun = {
        id: `mg_${crypto.randomUUID()}`,
        workspaceId: ws.id,
        botId: bot.id,
        trigger,
        status: 'running',
        summary: '',
        filesUpdated: 0,
        filesArchived: 0,
        contradictionsFlagged: 0,
        error: null,
        startedAt: startedAtIso,
        finishedAt: null,
      };
      await this.options.storage.repos.memoryGardenRuns.upsert(runningRun);

      const failRun = async (errorMessage: string): Promise<MemoryGardenRun> => {
        const finishedAtIso = new Date(this.now()).toISOString();
        const failedRun: MemoryGardenRun = {
          ...runningRun,
          status: 'failed',
          error: this.redactText(errorMessage),
          finishedAt: finishedAtIso,
        };
        const saved = await this.options.storage.repos.memoryGardenRuns.upsert(failedRun);
        this.options.wsHub.broadcast(ws.id, 'bot.memory_gardened', {
          botId: bot.id,
          run: saved,
          lastGardenedAt: bot.lastGardenedAt ?? null,
          summary: saved.summary,
        });
        return saved;
      };

      const profile = await this.options.storage.repos.providerProfiles.getById(
        bot.defaultProviderProfileId,
      );
      if (!profile) {
        return failRun(`Provider profile "${bot.defaultProviderProfileId}" not found`);
      }

      const driver = this.options.runtime.getDriver(profile.driverId);
      if (!driver) {
        return failRun(`Provider driver "${profile.driverId}" is not available`);
      }

      const activeFileList = Array.from(beforeSnapshot.activeHashes.keys()).sort((a, b) =>
        a.localeCompare(b),
      );
      const gardenPrompt = buildMemoryGardenPrompt({
        botSlug: bot.slug,
        activeFiles: activeFileList,
      });

      const allBots = await this.options.storage.repos.bots.list(ws.id, {
        includeArchived: true,
      });
      const isolationPolicy: IsolationPolicy = {
        workspaceRoot: ws.rootPath,
        appInternalRoot: this.appInternalRoot,
        botHomeDir: realMemoryDir,
        botPrivateDir: '',
        otherBotHomes: [],
        otherBotPrivateDirs: allBots
          .filter((other) => other.id !== bot.id)
          .map((other) => path.join(ws.rootPath, 'bots', other.slug, 'private')),
        sharedDir: '',
        extraReadWritePaths: [],
      };
      const isolator =
        this.options.isolator ??
        createExecutionIsolator(Boolean(ws.isolationGlobalEnabled && bot.isolationEnabled));
      const providerEnv = this.options.resolveProviderEnv
        ? await this.options.resolveProviderEnv(ws.id, profile)
        : {};
      const gardenTurnId = `garden_${crypto.randomUUID()}`;

      let handle: AcpSessionHandle | null = null;
      let driverTerminal: DriverTerminalState = null;
      let responseText = '';
      let timedOut = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

      try {
        const timeoutPromise = new Promise<'timeout'>((resolve) => {
          timeoutTimer = setTimeout(() => {
            timedOut = true;
            resolve('timeout');
          }, this.gardeningTimeoutMs);
          timeoutTimer.unref?.();
        });

        const workPromise = (async (): Promise<'done'> => {
          const spawned = await driver.spawnSession({
            profile,
            botId: bot.id,
            cwd: realMemoryDir,
            mcpServers: [],
            model: bot.defaultModel ?? profile.defaultModel ?? undefined,
            reasoningLevel:
              bot.defaultReasoningLevel ?? null ?? profile.defaultReasoningLevel ?? undefined,
            isolator,
            isolationPolicy,
            env: providerEnv,
            onEvent: (event) => {
              if (event.type === 'message.delta') {
                responseText += event.delta;
              } else if (event.type === 'turn.completed') {
                driverTerminal = { kind: 'completed' };
              } else if (event.type === 'turn.interrupted') {
                driverTerminal = { kind: 'interrupted', reason: event.reason };
              } else if (event.type === 'turn.failed') {
                driverTerminal = {
                  kind: 'failed',
                  error: this.redactText(event.error),
                };
              }
            },
            onPermissionRequest: async (request) => {
              const allowed = isMemoryOnlyPermissionAllowed(request, realMemoryDir, realMemoryDir);
              return { decision: allowed ? 'approve_once' : 'deny' };
            },
          });

          if (timedOut) {
            await spawned.close().catch(() => undefined);
            return 'done';
          }

          handle = spawned;
          await handle.prompt(gardenPrompt, gardenTurnId);
          return 'done';
        })();

        const raceResult = await Promise.race([workPromise, timeoutPromise]);
        if (raceResult === 'timeout' || timedOut) {
          const activeHandle = handle as AcpSessionHandle | null;
          try {
            await activeHandle?.cancel();
          } catch {
            // Ignore cancel error on timeout
          }
          try {
            await activeHandle?.close();
          } catch {
            // Ignore close error on timeout
          }
          handle = null;
          void workPromise.catch(() => undefined);
          return await failRun(`Memory Gardening timed out after ${this.gardeningTimeoutMs}ms`);
        }

        const terminal = driverTerminal as DriverTerminalState;
        if (terminal?.kind === 'failed') {
          return await failRun(terminal.error || 'Memory Gardening turn failed');
        }
        if (terminal?.kind === 'interrupted') {
          return await failRun(terminal.reason || 'Memory Gardening turn interrupted');
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return await failRun(message);
      } finally {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (handle) {
          try {
            await (handle as AcpSessionHandle).close();
          } catch {
            // Ignore close error
          }
        }
      }

      // Compute deterministic diff counts from filesystem snapshot
      const afterSnapshot = await snapshotMemoryDirectory(realMemoryDir);
      let filesUpdated = 0;
      for (const [rel, hash] of afterSnapshot.activeHashes.entries()) {
        const prevHash = beforeSnapshot.activeHashes.get(rel);
        if (prevHash === undefined || prevHash !== hash) {
          filesUpdated += 1;
        }
      }
      let filesArchived = 0;
      for (const rel of afterSnapshot.archiveFiles) {
        if (!beforeSnapshot.archiveFiles.has(rel)) {
          filesArchived += 1;
        }
      }

      const contradictions = parseContradictionsFromResponse(responseText);
      const summary = buildGardenSummary(
        responseText,
        filesUpdated,
        filesArchived,
        contradictions.length,
      );
      const finishedAtIso = new Date(this.now()).toISOString();

      const completedRun: MemoryGardenRun = {
        ...runningRun,
        status: 'completed',
        summary,
        filesUpdated,
        filesArchived,
        contradictionsFlagged: contradictions.length,
        error: null,
        finishedAt: finishedAtIso,
      };
      const savedRun = await this.options.storage.repos.memoryGardenRuns.upsert(completedRun);

      const latestBot = (await this.options.storage.repos.bots.getById(bot.id)) ?? bot;
      const updatedBot = await this.options.storage.repos.bots.upsert({
        ...latestBot,
        lastGardenedAt: finishedAtIso,
        lastGardenSummary: summary,
        updatedAt: finishedAtIso,
      });

      const memSettings = BotMemorySettingsSchema.parse(updatedBot.memorySettings ?? {});
      if (contradictions.length > 0 && memSettings.gardening.notifyOnContradictions !== false) {
        await this.notifyContradictions(ws.id, updatedBot, contradictions);
      }

      this.options.wsHub.broadcast(ws.id, 'bot.memory_gardened', {
        botId: updatedBot.id,
        run: savedRun,
        lastGardenedAt: finishedAtIso,
        summary,
      });

      return savedRun;
    } finally {
      this.inFlightBots.delete(botKey);
    }
  }
}
