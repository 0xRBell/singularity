import fs from 'node:fs/promises';
import path from 'node:path';
import type { ScorecardReport, TaskScore } from './types.ts';

const FORBIDDEN_REPORT_KEYS = ['dollars', 'tokens', 'cost', 'usd', 'tokenCount', 'costUsd'];

export function assertNoCostFields(value: unknown, trail = 'report'): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoCostFields(entry, `${trail}[${index}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    if (FORBIDDEN_REPORT_KEYS.includes(key)) {
      throw new Error(`Scorecard report must not record ${key} (${trail})`);
    }
    assertNoCostFields(nested, `${trail}.${key}`);
  }
}

export function formatScorecardTable(report: ScorecardReport): string {
  if (report.skipped) {
    return `Live scorecard skipped: ${report.skipReason ?? 'Driver unavailable'}`;
  }

  const header = ['task', 'success', 'wallClockMs', 'toolCallCount', 'model'];
  const rows = report.tasks.map((task) => [
    task.id,
    task.success ? 'pass' : 'fail',
    String(task.wallClockMs),
    String(task.toolCallCount),
    task.model ?? '',
  ]);
  const widths = header.map((cell, index) =>
    Math.max(cell.length, ...rows.map((row) => row[index]?.length ?? 0)),
  );
  const render = (cells: string[]) =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? cell.length)).join('  ');
  return [
    `Live scorecard  driver=${report.driverId ?? 'none'}  profile=${report.providerProfileId ?? 'none'}`,
    render(header),
    render(widths.map((width) => '-'.repeat(width))),
    ...rows.map(render),
  ].join('\n');
}

export function formatScorecardMarkdown(report: ScorecardReport): string {
  const lines = [
    '# Live scorecard',
    '',
    `- Started: ${report.startedAt}`,
    `- Finished: ${report.finishedAt}`,
    `- Driver: ${report.driverId ?? 'none'}`,
    `- Provider Profile: ${report.providerProfileId ?? 'none'}`,
    `- Skipped: ${report.skipped ? 'yes' : 'no'}`,
  ];
  if (report.skipReason) {
    lines.push(`- Skip reason: ${report.skipReason}`);
  }
  lines.push(
    '',
    '| Task | Success | Wall clock (ms) | Tool calls | Model |',
    '| --- | --- | --- | --- | --- |',
  );
  for (const task of report.tasks) {
    lines.push(
      `| ${task.id} | ${task.success ? 'pass' : 'fail'} | ${task.wallClockMs} | ${task.toolCallCount} | ${task.model ?? ''} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

export function skippedTask(id: TaskScore['id'], driverId: string | null): TaskScore {
  return {
    id,
    success: false,
    wallClockMs: 0,
    toolCallCount: 0,
    driverId: driverId ?? '',
    providerProfileId: null,
    model: null,
    skipped: true,
  };
}

export async function writeScorecardReport(
  report: ScorecardReport,
  outputDir: string,
): Promise<{ jsonPath: string; markdownPath: string }> {
  assertNoCostFields(report);
  await fs.mkdir(outputDir, { recursive: true });
  const jsonPath = path.join(outputDir, '.last-run.json');
  const markdownPath = path.join(outputDir, '.last-run.md');
  await fs.writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  await fs.writeFile(markdownPath, formatScorecardMarkdown(report), 'utf8');
  return { jsonPath, markdownPath };
}
