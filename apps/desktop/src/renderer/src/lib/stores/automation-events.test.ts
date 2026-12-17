import { describe, expect, it } from 'vitest';
import type {
  Routine,
  RoutineRun,
  ServiceLogEntry,
  ServiceRecord,
  WsEventEnvelope,
} from '@singularity/contracts';
import {
  appendServiceLogEntry,
  applyRoutineWsEvent,
  applyServiceWsEvent,
  describeRoutineTrigger,
  formatDurationMs,
  formatRelativeTime,
  mergeServiceLogTail,
  triggerKindLabel,
} from './automation-events';

const sampleRoutine: Routine = {
  id: 'rtn_1',
  workspaceId: 'ws_1',
  name: 'Hourly Digest',
  enabled: true,
  trigger: {
    kind: 'cron',
    expression: '*/15 * * * *',
    timezone: 'UTC',
    overlapPolicy: 'skip',
  },
  preCheck: {
    runtime: 'node',
    scriptPath: 'scripts/check.mjs',
    timeoutMs: 15_000,
  },
  target: {
    kind: 'bot',
    botId: 'bot_1',
    destination: { kind: 'channel', id: 'conv_1' },
    promptTemplate: 'Summarize new items',
  },
  overlapPolicy: 'skip',
  retryPolicy: { maxRetries: 0, backoffBaseMs: 1000, maxBackoffMs: 60_000 },
  unattendedApprovalMode: 'pause_and_notify',
  approvalTimeoutMs: null,
  scopedAllowlist: [],
  lastRunAt: null,
  nextRunAt: '2026-01-01T00:15:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const sampleRun: RoutineRun = {
  id: 'run_1',
  workspaceId: 'ws_1',
  routineId: 'rtn_1',
  status: 'skipped',
  preCheckOutput: {
    wake: false,
    exitCode: 0,
    stdout: '{"wake":false}',
    stderr: '',
    durationMs: 42,
    timedOut: false,
  },
  resultConversationId: null,
  resultMessageId: null,
  error: null,
  attempt: 1,
  durationMs: 42,
  startedAt: '2026-01-01T00:15:00.000Z',
  finishedAt: '2026-01-01T00:15:00.042Z',
};

const sampleService: ServiceRecord = {
  id: 'svc_1',
  workspaceId: 'ws_1',
  slug: 'rss-watcher',
  name: 'RSS Watcher',
  description: 'Watches feeds',
  runtime: 'node',
  manifestPath: 'services/rss-watcher/service.json',
  autostart: true,
  assignedPort: 43100,
  desiredState: 'running',
  runtimeStatus: 'running',
  pid: 4242,
  lastHealthAt: '2026-01-01T00:05:00.000Z',
  restartCount: 0,
  lastError: null,
  createdBy: { kind: 'human', id: 'human_local' },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:05:00.000Z',
};

describe('automation-events reducers', () => {
  it('patches routine runs and routine metadata from routine.run_updated events', () => {
    const event: WsEventEnvelope = {
      seq: 12,
      ts: '2026-01-01T00:15:01.000Z',
      workspaceId: 'ws_1',
      type: 'routine.run_updated',
      payload: {
        routineId: 'rtn_1',
        run: sampleRun,
        routine: { ...sampleRoutine, lastRunAt: sampleRun.startedAt },
      },
    };

    const next = applyRoutineWsEvent(
      { routines: [sampleRoutine], runsByRoutine: {} },
      event,
    );
    expect(next.routines[0]!.lastRunAt).toBe(sampleRun.startedAt);
    expect(next.runsByRoutine['rtn_1']).toHaveLength(1);
    expect(next.runsByRoutine['rtn_1']![0]!.status).toBe('skipped');

    // Updating the same run replaces it in place rather than duplicating
    const updatedEvent: WsEventEnvelope = {
      ...event,
      seq: 13,
      payload: {
        routineId: 'rtn_1',
        run: { ...sampleRun, status: 'succeeded', resultConversationId: 'conv_1' },
      },
    };
    const next2 = applyRoutineWsEvent(next, updatedEvent);
    expect(next2.runsByRoutine['rtn_1']).toHaveLength(1);
    expect(next2.runsByRoutine['rtn_1']![0]!.status).toBe('succeeded');
  });

  it('adds and removes routines from catalog events', () => {
    const created = applyRoutineWsEvent(
      { routines: [], runsByRoutine: {} },
      {
        seq: 1,
        ts: '2026-01-01T00:00:01.000Z',
        workspaceId: 'ws_1',
        type: 'routine.upserted',
        payload: { routine: sampleRoutine },
      },
    );
    expect(created.routines.map((routine) => routine.id)).toEqual(['rtn_1']);

    const removed = applyRoutineWsEvent(created, {
      seq: 2,
      ts: '2026-01-01T00:00:02.000Z',
      workspaceId: 'ws_1',
      type: 'routine.deleted',
      payload: { routineId: 'rtn_1' },
    });
    expect(removed.routines).toEqual([]);
  });

  it('patches service status and deduplicates/caps streaming log chunks', () => {
    const statusEvent: WsEventEnvelope = {
      seq: 20,
      ts: '2026-01-01T00:06:00.000Z',
      workspaceId: 'ws_1',
      type: 'service.status_changed',
      payload: {
        serviceId: 'svc_1',
        service: { ...sampleService, runtimeStatus: 'crashed', lastError: 'Exited with code 1' },
      },
    };
    const afterStatus = applyServiceWsEvent(
      { services: [sampleService], logsByService: {} },
      statusEvent,
    );
    expect(afterStatus.services[0]!.runtimeStatus).toBe('crashed');
    expect(afterStatus.services[0]!.lastError).toBe('Exited with code 1');

    const logEntry: ServiceLogEntry = {
      seq: 1,
      ts: '2026-01-01T00:06:00.000Z',
      stream: 'stderr',
      line: 'boom',
    };
    const logEvent: WsEventEnvelope = {
      seq: 21,
      ts: '2026-01-01T00:06:00.000Z',
      workspaceId: 'ws_1',
      type: 'service.log_chunk',
      payload: { serviceId: 'svc_1', entry: logEntry },
    };

    const afterLog1 = applyServiceWsEvent(afterStatus, logEvent);
    const afterDup = applyServiceWsEvent(afterLog1, logEvent);
    expect(afterDup.logsByService['svc_1']).toHaveLength(1);

    // Ring buffer capping
    let map: Record<string, ServiceLogEntry[]> = {};
    for (let i = 1; i <= 5; i += 1) {
      map = appendServiceLogEntry(
        map,
        'svc_1',
        { seq: i, ts: '2026-01-01T00:00:00.000Z', stream: 'stdout', line: `line-${i}` },
        3,
      );
    }
    expect(map['svc_1']!.map((e) => e.seq)).toEqual([3, 4, 5]);
  });

  it('merges tail logs with already streamed entries in sequence order', () => {
    const merged = mergeServiceLogTail(
      [{ seq: 3, ts: '2026-01-01T00:00:03.000Z', stream: 'stdout', line: 'three' }],
      [
        { seq: 1, ts: '2026-01-01T00:00:01.000Z', stream: 'stdout', line: 'one' },
        { seq: 2, ts: '2026-01-01T00:00:02.000Z', stream: 'stdout', line: 'two' },
      ],
    );
    expect(merged.map((e) => e.seq)).toEqual([1, 2, 3]);
  });
});

describe('automation formatting helpers', () => {
  it('formats cron, interval, webhook, file_watch, and service_event triggers', () => {
    expect(
      describeRoutineTrigger({
        kind: 'cron',
        expression: '*/15 * * * *',
        timezone: 'UTC',
        overlapPolicy: 'skip',
      }),
    ).toBe('Every 15 min');
    expect(
      describeRoutineTrigger({
        kind: 'cron',
        expression: '30 9 * * *',
        timezone: 'America/Los_Angeles',
        overlapPolicy: 'skip',
      }),
    ).toBe('Daily at 09:30 (America/Los_Angeles)');
    expect(
      describeRoutineTrigger({
        kind: 'interval',
        intervalMs: 30_000,
        overlapPolicy: 'queue',
      }),
    ).toBe('Every 30s');
    expect(
      describeRoutineTrigger({
        kind: 'webhook',
        slug: 'github-pr',
        authMode: 'hmac-sha256',
        secretRef: 'GH_HOOK',
        providerPreset: 'github',
      }),
    ).toBe('/hooks/github-pr');
    expect(triggerKindLabel('service_event')).toBe('Service Event');
  });

  it('formats durations and relative timestamps cleanly', () => {
    expect(formatDurationMs(null)).toBe('—');
    expect(formatDurationMs(420)).toBe('420ms');
    expect(formatDurationMs(2500)).toBe('2.5s');
    expect(formatDurationMs(125_000)).toBe('2m 5s');

    const now = Date.parse('2026-01-01T12:00:00.000Z');
    expect(formatRelativeTime(null, now)).toBe('Never');
    expect(formatRelativeTime('2026-01-01T11:55:00.000Z', now)).toBe('5m ago');
    expect(formatRelativeTime('2026-01-01T12:10:00.000Z', now)).toBe('10m from now');
  });
});
