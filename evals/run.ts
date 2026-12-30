import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultDriverRegistry } from '../packages/acp/src/index.ts';
import { bootLiveDaemon, closeLiveDaemon, type LiveDaemon } from './boot.ts';
import { resolveScorecardDriver } from './detect.ts';
import { formatScorecardTable, skippedTask, writeScorecardReport } from './report.ts';
import {
  runChannelMention,
  runCodeSessionEdit,
  runDirectChatRead,
  runDirectChatWrite,
} from './tasks.ts';
import {
  DEFAULT_TASK_TIMEOUT_MS,
  SCORECARD_TASK_IDS,
  type ScorecardReport,
  type TaskScore,
} from './types.ts';

const evalsDir = path.dirname(fileURLToPath(import.meta.url));

function timeoutMsFromEnv(): number {
  const raw = process.env.SCORECARD_TIMEOUT_MS;
  if (!raw) return DEFAULT_TASK_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TASK_TIMEOUT_MS;
}

async function runLiveTasks(live: LiveDaemon, timeoutMs: number): Promise<TaskScore[]> {
  return [
    await runDirectChatWrite(live, timeoutMs),
    await runDirectChatRead(live, timeoutMs),
    await runChannelMention(live, timeoutMs),
    await runCodeSessionEdit(live, timeoutMs),
  ];
}

export async function runScorecard(): Promise<ScorecardReport> {
  const startedAt = new Date().toISOString();
  const registry = createDefaultDriverRegistry();
  await registry.detectAll();
  const resolved = await resolveScorecardDriver(registry, process.env.SCORECARD_DRIVER);

  if (!resolved.ok) {
    const report: ScorecardReport = {
      startedAt,
      finishedAt: new Date().toISOString(),
      skipped: true,
      skipReason: resolved.reason,
      driverId: process.env.SCORECARD_DRIVER?.trim() || null,
      providerProfileId: null,
      tasks: SCORECARD_TASK_IDS.map((id) => skippedTask(id, process.env.SCORECARD_DRIVER ?? null)),
    };
    await writeScorecardReport(report, evalsDir);
    console.log(formatScorecardTable(report));
    return report;
  }

  let live: LiveDaemon | null = null;
  try {
    live = await bootLiveDaemon(resolved.driverId);
    const tasks = await runLiveTasks(live, timeoutMsFromEnv());
    const report: ScorecardReport = {
      startedAt,
      finishedAt: new Date().toISOString(),
      skipped: false,
      skipReason: null,
      driverId: resolved.driverId,
      providerProfileId: live.profile.id,
      tasks,
    };
    await writeScorecardReport(report, evalsDir);
    console.log(formatScorecardTable(report));
    return report;
  } finally {
    await closeLiveDaemon(live);
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  runScorecard()
    .then((report) => {
      if (report.skipped) {
        process.exitCode = 0;
        return;
      }
      process.exitCode = report.tasks.every((task) => task.success) ? 0 : 1;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? (error.stack ?? error.message) : error);
      process.exitCode = 1;
    });
}
