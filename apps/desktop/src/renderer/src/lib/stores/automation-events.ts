import type { WsEventEnvelope } from '@singularity/contracts';
import type {
  Routine,
  RoutineRun,
  RoutineDeletedPayload,
  RoutineRunUpdatedPayload,
  RoutineUpsertedPayload,
  RoutineTrigger,
  ServiceLogChunkPayload,
  ServiceLogEntry,
  ServiceRecord,
  ServiceStatusChangedPayload,
} from '../api/types';

export const MAX_BUFFERED_SERVICE_LOGS = 1000;

export function upsertRoutineInList(routines: Routine[], incoming: Routine): Routine[] {
  const idx = routines.findIndex((r) => r.id === incoming.id);
  if (idx >= 0) {
    return routines.map((r, i) => (i === idx ? incoming : r));
  }
  return [incoming, ...routines];
}

export function upsertRoutineRunInMap(
  runsByRoutine: Record<string, RoutineRun[]>,
  routineId: string,
  incoming: RoutineRun,
  maxPerRoutine = 100,
): Record<string, RoutineRun[]> {
  const existing = runsByRoutine[routineId] ?? [];
  const idx = existing.findIndex((r) => r.id === incoming.id);
  const next =
    idx >= 0
      ? existing.map((r, i) => (i === idx ? incoming : r))
      : [incoming, ...existing];
  next.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return {
    ...runsByRoutine,
    [routineId]: next.slice(0, maxPerRoutine),
  };
}

export interface RoutineEventState {
  routines: Routine[];
  runsByRoutine: Record<string, RoutineRun[]>;
}

export function applyRoutineWsEvent(
  state: RoutineEventState,
  event: WsEventEnvelope,
): RoutineEventState {
  if (event.type === 'routine.upserted') {
    const payload = event.payload as RoutineUpsertedPayload;
    if (!payload?.routine) return state;
    return {
      ...state,
      routines: upsertRoutineInList(state.routines, payload.routine),
    };
  }

  if (event.type === 'routine.deleted') {
    const payload = event.payload as RoutineDeletedPayload;
    if (!payload?.routineId) return state;
    const runsByRoutine = { ...state.runsByRoutine };
    delete runsByRoutine[payload.routineId];
    return {
      routines: state.routines.filter((routine) => routine.id !== payload.routineId),
      runsByRoutine,
    };
  }

  if (event.type !== 'routine.run_updated') {
    return state;
  }
  const payload = event.payload as RoutineRunUpdatedPayload;
  if (!payload?.routineId || !payload?.run) {
    return state;
  }

  let routines = state.routines;
  if (payload.routine) {
    routines = upsertRoutineInList(routines, payload.routine);
  } else {
    routines = routines.map((r) =>
      r.id === payload.routineId
        ? { ...r, lastRunAt: payload.run.startedAt }
        : r,
    );
  }

  return {
    routines,
    runsByRoutine: upsertRoutineRunInMap(state.runsByRoutine, payload.routineId, payload.run),
  };
}

export function upsertServiceInList(
  services: ServiceRecord[],
  incoming: ServiceRecord,
): ServiceRecord[] {
  const idx = services.findIndex((s) => s.id === incoming.id);
  if (idx >= 0) {
    return services.map((s, i) => (i === idx ? incoming : s));
  }
  return [...services, incoming].sort((a, b) => a.name.localeCompare(b.name));
}

export function appendServiceLogEntry(
  logsByService: Record<string, ServiceLogEntry[]>,
  serviceId: string,
  entry: ServiceLogEntry,
  maxLines = MAX_BUFFERED_SERVICE_LOGS,
): Record<string, ServiceLogEntry[]> {
  const existing = logsByService[serviceId] ?? [];
  if (existing.some((e) => e.seq === entry.seq)) {
    return logsByService;
  }
  const combined = [...existing, entry];
  const trimmed = combined.length > maxLines ? combined.slice(combined.length - maxLines) : combined;
  return {
    ...logsByService,
    [serviceId]: trimmed,
  };
}

export function mergeServiceLogTail(
  existing: ServiceLogEntry[],
  tail: ServiceLogEntry[],
  maxLines = MAX_BUFFERED_SERVICE_LOGS,
): ServiceLogEntry[] {
  const bySeq = new Map<number, ServiceLogEntry>();
  for (const item of tail) bySeq.set(item.seq, item);
  for (const item of existing) bySeq.set(item.seq, item);
  const sorted = Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
  return sorted.length > maxLines ? sorted.slice(sorted.length - maxLines) : sorted;
}

export interface ServiceEventState {
  services: ServiceRecord[];
  logsByService: Record<string, ServiceLogEntry[]>;
}

export function applyServiceWsEvent(
  state: ServiceEventState,
  event: WsEventEnvelope,
): ServiceEventState {
  if (event.type === 'service.status_changed') {
    const payload = event.payload as ServiceStatusChangedPayload;
    if (!payload?.service) return state;
    return {
      ...state,
      services: upsertServiceInList(state.services, payload.service),
    };
  }
  if (event.type === 'service.log_chunk') {
    const payload = event.payload as ServiceLogChunkPayload;
    if (!payload?.serviceId || !payload?.entry) return state;
    return {
      ...state,
      logsByService: appendServiceLogEntry(state.logsByService, payload.serviceId, payload.entry),
    };
  }
  return state;
}

export function describeRoutineTrigger(trigger: RoutineTrigger): string {
  switch (trigger.kind) {
    case 'cron': {
      const expr = trigger.expression.trim();
      if (expr === '* * * * *') return 'Every minute';
      const everyMin = /^\*\/(\d+)\s+\*\s+\*\s+\*\s+\*$/.exec(expr);
      if (everyMin) return `Every ${everyMin[1]} min`;
      const everyHour = /^0\s+\*\/(\d+)\s+\*\s+\*\s+\*$/.exec(expr);
      if (everyHour) return `Every ${everyHour[1]} hr`;
      const daily = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(expr);
      if (daily) {
        const hh = daily[2]!.padStart(2, '0');
        const mm = daily[1]!.padStart(2, '0');
        return `Daily at ${hh}:${mm} (${trigger.timezone})`;
      }
      return `${expr} (${trigger.timezone})`;
    }
    case 'interval': {
      const ms = trigger.intervalMs;
      if (ms < 60_000) {
        const sec = Math.round(ms / 1000);
        return `Every ${sec}s`;
      }
      if (ms < 3_600_000) {
        const min = Math.round(ms / 60_000);
        return `Every ${min} min`;
      }
      const hr = (ms / 3_600_000).toFixed(ms % 3_600_000 === 0 ? 0 : 1);
      return `Every ${hr} hr`;
    }
    case 'webhook':
      return `/hooks/${trigger.slug}`;
    case 'file_watch':
      return `${trigger.path} (${trigger.events.join(', ')})`;
    case 'service_event':
      return `${trigger.serviceId} · ${trigger.eventType}`;
  }
}

export function triggerKindLabel(kind: RoutineTrigger['kind']): string {
  switch (kind) {
    case 'cron':
      return 'Cron';
    case 'interval':
      return 'Interval';
    case 'webhook':
      return 'Webhook';
    case 'file_watch':
      return 'File Watch';
    case 'service_event':
      return 'Service Event';
  }
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || Number.isNaN(ms)) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

export function formatRelativeTime(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return 'Never';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '—';
  const diffSec = Math.round((ts - nowMs) / 1000);
  const abs = Math.abs(diffSec);
  const suffix = diffSec < 0 ? 'ago' : 'from now';
  if (abs < 5) return 'just now';
  if (abs < 60) return `${abs}s ${suffix}`;
  if (abs < 3600) return `${Math.round(abs / 60)}m ${suffix}`;
  if (abs < 86_400) return `${Math.round(abs / 3600)}h ${suffix}`;
  return `${Math.round(abs / 86_400)}d ${suffix}`;
}
