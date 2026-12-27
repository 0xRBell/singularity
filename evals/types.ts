import type { MessageBlock } from '../packages/contracts/src/index.ts';

export const SCORECARD_TASK_IDS = [
  'direct-chat-write',
  'direct-chat-read',
  'channel-mention',
  'code-session-edit',
] as const;

export type ScorecardTaskId = (typeof SCORECARD_TASK_IDS)[number];

export const DEFAULT_TASK_TIMEOUT_MS = 180_000;
export const BOT_SLUG = 'scorecard';
export const FACT_TOKEN = 'navy-otter-17';
export const WRITE_TOKEN = 'scorecard-ok';
export const CHANNEL_REPLY = 'pong';
export const CODE_ANSWER = 'right';

export type DriverResolution =
  | { ok: true; driverId: string }
  | { ok: false; skipped: true; reason: string };

export interface TaskScore {
  id: ScorecardTaskId;
  success: boolean;
  wallClockMs: number;
  toolCallCount: number;
  driverId: string;
  providerProfileId: string | null;
  model: string | null;
  skipped: boolean;
  error?: string;
}

export interface ScorecardReport {
  startedAt: string;
  finishedAt: string;
  skipped: boolean;
  skipReason: string | null;
  driverId: string | null;
  providerProfileId: string | null;
  tasks: TaskScore[];
}

export interface OracleMessage {
  status: string;
  contentMd: string;
  blocks: MessageBlock[];
  actorKind?: string;
  authorKind?: string;
  providerProfileId?: string | null;
  model?: string | null;
}
