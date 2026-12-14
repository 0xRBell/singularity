import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Routine, RoutineRun } from '@singularity/contracts';
import { resolveRealPathSafe } from '@singularity/acp';
import { assertPathWithin, type StorageProvider } from '@singularity/storage';
import { computeNextCronRun, validateCronExpression } from './cron.js';
import type { RoutineEngine } from './routine-engine.js';

const MAX_TIMEOUT_MS = 2_147_483_000;

export interface RoutineSchedulerOptions {
  storage: StorageProvider;
  engine: RoutineEngine;
  now?: () => Date;
}

interface ScheduledEntry {
  routine: Routine;
  timer?: ReturnType<typeof setTimeout>;
  watcher?: fsSync.FSWatcher;
  debounceTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Drives cron, interval, file_watch, service_event, and webhook Routine registrations.
 */
export class RoutineScheduler {
  private readonly entries = new Map<string, ScheduledEntry>();
  private readonly nowFn: () => Date;
  private closed = false;

  constructor(private readonly options: RoutineSchedulerOptions) {
    this.nowFn = options.now ?? (() => new Date());
  }

  public async initialize(workspaceId: string): Promise<void> {
    const routines = await this.options.storage.repos.routines.list(workspaceId);
    for (const routine of routines) {
      await this.syncRoutine(routine);
    }
  }

  public computeInitialNextRunAt(routine: Routine): string | null {
    if (!routine.enabled) return null;
    const now = this.nowFn();
    if (routine.trigger.kind === 'cron') {
      validateCronExpression(routine.trigger.expression, routine.trigger.timezone);
      return computeNextCronRun(
        routine.trigger.expression,
        routine.trigger.timezone,
        now,
      ).toISOString();
    }
    if (routine.trigger.kind === 'interval') {
      return new Date(now.getTime() + routine.trigger.intervalMs).toISOString();
    }
    return null;
  }

  public async syncRoutine(routine: Routine): Promise<Routine> {
    this.clearEntry(routine.id);

    if (this.closed || !routine.enabled) {
      if (routine.nextRunAt !== null) {
        const cleared: Routine = {
          ...routine,
          nextRunAt: null,
          updatedAt: new Date().toISOString(),
        };
        await this.options.storage.repos.routines.upsert(cleared);
        return cleared;
      }
      return routine;
    }

    const entry: ScheduledEntry = { routine };
    this.entries.set(routine.id, entry);

    if (routine.trigger.kind === 'cron') {
      const nextDate = computeNextCronRun(
        routine.trigger.expression,
        routine.trigger.timezone,
        this.nowFn(),
      );
      const updated: Routine = {
        ...routine,
        nextRunAt: nextDate.toISOString(),
      };
      entry.routine = updated;
      await this.options.storage.repos.routines.upsert(updated);
      this.scheduleAt(entry, nextDate.getTime(), async () => {
        if (this.closed || !this.entries.has(updated.id)) return;
        const latest =
          (await this.options.storage.repos.routines.getById(updated.id)) ?? entry.routine;
        if (!latest.enabled || latest.trigger.kind !== 'cron') return;

        // Compute and arm the next tick before firing so schedule never drifts
        const following = computeNextCronRun(
          latest.trigger.expression,
          latest.trigger.timezone,
          this.nowFn(),
        );
        const withNext: Routine = {
          ...latest,
          nextRunAt: following.toISOString(),
          updatedAt: new Date().toISOString(),
        };
        entry.routine = withNext;
        await this.options.storage.repos.routines.upsert(withNext);
        this.armCronNext(entry, following.getTime());

        void this.options.engine
          .fire(withNext, {
            source: 'cron',
            expression: withNext.trigger.kind === 'cron' ? withNext.trigger.expression : '',
            scheduledAt: nextDate.toISOString(),
          })
          .catch(() => undefined);
      });
      return updated;
    }

    if (routine.trigger.kind === 'interval') {
      const intervalMs = routine.trigger.intervalMs;
      const nextMs = this.nowFn().getTime() + intervalMs;
      const updated: Routine = {
        ...routine,
        nextRunAt: new Date(nextMs).toISOString(),
      };
      entry.routine = updated;
      await this.options.storage.repos.routines.upsert(updated);
      this.armIntervalNext(entry, intervalMs, nextMs);
      return updated;
    }

    if (routine.trigger.kind === 'file_watch') {
      await this.attachFileWatcher(entry);
    }

    return routine;
  }

  public removeRoutine(routineId: string): void {
    this.clearEntry(routineId);
  }

  public findWebhookRoutine(slug: string, workspaceId?: string): Routine | null {
    for (const entry of this.entries.values()) {
      const r = entry.routine;
      if (!r.enabled) continue;
      if (workspaceId && r.workspaceId !== workspaceId) continue;
      if (r.trigger.kind === 'webhook' && r.trigger.slug === slug) {
        return r;
      }
    }
    return null;
  }

  public async emitServiceEvent(
    workspaceId: string,
    serviceId: string,
    serviceSlug: string,
    eventType: string,
    payload?: unknown,
  ): Promise<RoutineRun[]> {
    const matching: Routine[] = [];
    for (const entry of this.entries.values()) {
      const r = entry.routine;
      if (!r.enabled || r.workspaceId !== workspaceId) continue;
      if (r.trigger.kind !== 'service_event') continue;
      const serviceMatch =
        r.trigger.serviceId === serviceId ||
        r.trigger.serviceId === serviceSlug ||
        r.trigger.serviceId === '*';
      const eventMatch = r.trigger.eventType === eventType || r.trigger.eventType === '*';
      if (serviceMatch && eventMatch) {
        matching.push(r);
      }
    }

    const runs: RoutineRun[] = [];
    for (const routine of matching) {
      const run = await this.options.engine.fire(routine, {
        source: 'service_event',
        serviceId,
        serviceSlug,
        eventType,
        payload: payload ?? null,
      });
      runs.push(run);
    }
    return runs;
  }

  public close(): void {
    this.closed = true;
    for (const routineId of Array.from(this.entries.keys())) {
      this.clearEntry(routineId);
    }
  }

  private armCronNext(entry: ScheduledEntry, targetMs: number): void {
    this.scheduleAt(entry, targetMs, async () => {
      if (this.closed || !this.entries.has(entry.routine.id)) return;
      const latest =
        (await this.options.storage.repos.routines.getById(entry.routine.id)) ?? entry.routine;
      if (!latest.enabled || latest.trigger.kind !== 'cron') return;

      const following = computeNextCronRun(
        latest.trigger.expression,
        latest.trigger.timezone,
        this.nowFn(),
      );
      const withNext: Routine = {
        ...latest,
        nextRunAt: following.toISOString(),
        updatedAt: new Date().toISOString(),
      };
      entry.routine = withNext;
      await this.options.storage.repos.routines.upsert(withNext);
      this.armCronNext(entry, following.getTime());

      void this.options.engine
        .fire(withNext, {
          source: 'cron',
          expression: latest.trigger.expression,
          scheduledAt: new Date(targetMs).toISOString(),
        })
        .catch(() => undefined);
    });
  }

  private armIntervalNext(
    entry: ScheduledEntry,
    intervalMs: number,
    targetMs: number,
  ): void {
    this.scheduleAt(entry, targetMs, async () => {
      if (this.closed || !this.entries.has(entry.routine.id)) return;
      const latest =
        (await this.options.storage.repos.routines.getById(entry.routine.id)) ?? entry.routine;
      if (!latest.enabled || latest.trigger.kind !== 'interval') return;

      const nextMs = this.nowFn().getTime() + latest.trigger.intervalMs;
      const withNext: Routine = {
        ...latest,
        nextRunAt: new Date(nextMs).toISOString(),
        updatedAt: new Date().toISOString(),
      };
      entry.routine = withNext;
      await this.options.storage.repos.routines.upsert(withNext);
      this.armIntervalNext(entry, latest.trigger.intervalMs, nextMs);

      void this.options.engine
        .fire(withNext, {
          source: 'interval',
          intervalMs: latest.trigger.intervalMs,
          scheduledAt: new Date(targetMs).toISOString(),
        })
        .catch(() => undefined);
    });
  }

  private scheduleAt(
    entry: ScheduledEntry,
    targetMs: number,
    onDue: () => Promise<void>,
  ): void {
    if (this.closed) return;
    const delayMs = Math.max(10, targetMs - this.nowFn().getTime());
    if (delayMs > MAX_TIMEOUT_MS) {
      entry.timer = setTimeout(() => {
        this.scheduleAt(entry, targetMs, onDue);
      }, MAX_TIMEOUT_MS);
      entry.timer.unref?.();
      return;
    }

    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void onDue();
    }, delayMs);
    entry.timer.unref?.();
  }

  private async attachFileWatcher(entry: ScheduledEntry): Promise<void> {
    const routine = entry.routine;
    if (routine.trigger.kind !== 'file_watch') return;

    const ws =
      (await this.options.storage.repos.workspaces.getById(routine.workspaceId)) ??
      (await this.options.storage.repos.workspaces.getDefault());
    if (!ws?.rootPath) return;

    const realWsRoot = resolveRealPathSafe(ws.rootPath);
    let resolvedWatchPath: string;
    try {
      const candidate = path.isAbsolute(routine.trigger.path)
        ? path.resolve(routine.trigger.path)
        : path.resolve(realWsRoot, routine.trigger.path);
      resolvedWatchPath = assertPathWithin(realWsRoot, resolveRealPathSafe(candidate));
    } catch {
      return;
    }

    // Never allow watching any Bot's private/ directory
    const rel = path.relative(realWsRoot, resolvedWatchPath).split(path.sep).join('/');
    if (/^bots\/[^/]+\/private(\/|$)/.test(rel)) {
      return;
    }

    try {
      await fs.access(resolvedWatchPath);
    } catch {
      // Path does not exist yet; stays inert until re-synced
      return;
    }

    const knownFiles = new Set<string>();
    try {
      const stat = await fs.stat(resolvedWatchPath);
      if (stat.isDirectory()) {
        const items = await fs.readdir(resolvedWatchPath);
        for (const item of items) knownFiles.add(item);
      }
    } catch {
      // ignore
    }

    const triggerCfg = routine.trigger;
    let pendingEvent: { event: 'create' | 'modify' | 'delete'; file: string } | null = null;

    try {
      entry.watcher = fsSync.watch(resolvedWatchPath, (fsEvent, filename) => {
        const name = filename ? String(filename) : path.basename(resolvedWatchPath);
        const fullTarget =
          name === path.basename(resolvedWatchPath)
            ? resolvedWatchPath
            : path.join(resolvedWatchPath, name);

        void (async () => {
          let exists = false;
          try {
            await fs.access(fullTarget);
            exists = true;
          } catch {
            exists = false;
          }

          let mapped: 'create' | 'modify' | 'delete';
          if (!exists) {
            knownFiles.delete(name);
            mapped = 'delete';
          } else if (fsEvent === 'rename' && !knownFiles.has(name)) {
            knownFiles.add(name);
            mapped = 'create';
          } else {
            knownFiles.add(name);
            mapped = 'modify';
          }

          if (!triggerCfg.events.includes(mapped)) return;
          pendingEvent = {
            event: mapped,
            file: path.relative(realWsRoot, fullTarget).split(path.sep).join('/'),
          };

          if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
          entry.debounceTimer = setTimeout(() => {
            entry.debounceTimer = undefined;
            const snapshot = pendingEvent;
            pendingEvent = null;
            if (!snapshot || this.closed) return;
            void this.options.engine
              .fire(entry.routine, {
                source: 'file_watch',
                path: snapshot.file,
                event: snapshot.event,
              })
              .catch(() => undefined);
          }, triggerCfg.debounceMs);
          entry.debounceTimer.unref?.();
        })();
      });

      entry.watcher.on('error', () => {
        // Ignore transient watcher errors
      });
    } catch {
      // Watcher unavailable
    }
  }

  private clearEntry(routineId: string): void {
    const existing = this.entries.get(routineId);
    if (!existing) return;
    if (existing.timer) clearTimeout(existing.timer);
    if (existing.debounceTimer) clearTimeout(existing.debounceTimer);
    if (existing.watcher) {
      try {
        existing.watcher.close();
      } catch {
        // ignore
      }
    }
    this.entries.delete(routineId);
  }
}
