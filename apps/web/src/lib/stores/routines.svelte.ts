import type { WsEventEnvelope } from '@singularity/contracts';
import { daemonClient } from '../api/client';
import type {
  CreateRoutineInput,
  Routine,
  RoutineRun,
  TriggerRoutineInput,
  UpdateRoutineInput,
  WebhookIngressStatus,
} from '../api/types';
import {
  applyRoutineWsEvent,
  upsertRoutineInList,
  upsertRoutineRunInMap,
} from './automation-events';

class RoutinesStore {
  routines = $state<Routine[]>([]);
  runsByRoutine = $state<Record<string, RoutineRun[]>>({});
  webhookStatus = $state<WebhookIngressStatus | null>(null);
  loading = $state(false);
  loadingRuns = $state<Record<string, boolean>>({});
  triggeringIds = $state<Record<string, boolean>>({});
  hydratedOnce = $state(false);
  error = $state<string | null>(null);

  enabledCount = $derived(this.routines.filter((r) => r.enabled).length);

  async hydrate(): Promise<void> {
    this.loading = true;
    this.error = null;
    try {
      const [routines, webhookStatus] = await Promise.all([
        daemonClient.listRoutines().catch(() => [] as Routine[]),
        daemonClient.getWebhookIngressStatus().catch(() => null),
      ]);
      this.routines = routines;
      this.webhookStatus = webhookStatus;
      this.hydratedOnce = true;
    } catch (err) {
      this.error = err instanceof Error ? err.message : 'Failed to load Routines';
    } finally {
      this.loading = false;
    }
  }

  async loadRuns(routineId: string, limit = 50): Promise<RoutineRun[]> {
    this.loadingRuns = { ...this.loadingRuns, [routineId]: true };
    try {
      const runs = await daemonClient.listRoutineRuns(routineId, limit);
      this.runsByRoutine = { ...this.runsByRoutine, [routineId]: runs };
      return runs;
    } finally {
      const next = { ...this.loadingRuns };
      delete next[routineId];
      this.loadingRuns = next;
    }
  }

  getRuns(routineId: string): RoutineRun[] {
    return this.runsByRoutine[routineId] ?? [];
  }

  getLatestRun(routineId: string): RoutineRun | null {
    return this.runsByRoutine[routineId]?.[0] ?? null;
  }

  async createRoutine(input: CreateRoutineInput): Promise<Routine> {
    const created = await daemonClient.createRoutine(input);
    this.routines = upsertRoutineInList(this.routines, created);
    return created;
  }

  async updateRoutine(id: string, patch: UpdateRoutineInput): Promise<Routine> {
    const updated = await daemonClient.updateRoutine(id, patch);
    this.routines = upsertRoutineInList(this.routines, updated);
    return updated;
  }

  async toggleEnabled(routine: Routine): Promise<Routine> {
    return this.updateRoutine(routine.id, { enabled: !routine.enabled });
  }

  async deleteRoutine(id: string): Promise<void> {
    await daemonClient.deleteRoutine(id);
    this.routines = this.routines.filter((r) => r.id !== id);
    const nextRuns = { ...this.runsByRoutine };
    delete nextRuns[id];
    this.runsByRoutine = nextRuns;
  }

  async triggerRoutine(id: string, input?: TriggerRoutineInput): Promise<RoutineRun> {
    this.triggeringIds = { ...this.triggeringIds, [id]: true };
    try {
      const run = await daemonClient.triggerRoutine(id, input);
      this.runsByRoutine = upsertRoutineRunInMap(this.runsByRoutine, id, run);
      return run;
    } finally {
      const next = { ...this.triggeringIds };
      delete next[id];
      this.triggeringIds = next;
    }
  }

  applyWsEvent(event: WsEventEnvelope): void {
    const next = applyRoutineWsEvent(
      { routines: this.routines, runsByRoutine: this.runsByRoutine },
      event,
    );
    if (next.routines !== this.routines) {
      this.routines = next.routines;
    }
    if (next.runsByRoutine !== this.runsByRoutine) {
      this.runsByRoutine = next.runsByRoutine;
    }
  }
}

export const routinesStore = new RoutinesStore();
