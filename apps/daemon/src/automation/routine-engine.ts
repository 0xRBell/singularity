import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  Conversation,
  Routine,
  RoutineOverlapPolicy,
  RoutinePreCheckOutput,
  RoutineRun,
  RoutineRunStatus,
  ServiceRecord,
  Workspace,
} from '@singularity/contracts';
import {
  checkPathAccess,
  createExecutionIsolator,
  resolveRealPathSafe,
  type ExecutionIsolator,
  type IsolationPolicy,
} from '@singularity/acp';
import { assertPathWithin, type StorageProvider } from '@singularity/storage';
import type { TurnOrchestrator } from '../orchestrator.js';
import type { PluginManager } from '../plugin-manager.js';
import type { WsHub } from '../ws-hub.js';

const MAX_QUEUED_RUNS_PER_ROUTINE = 50;
const MAX_CAPTURE_BYTES = 64 * 1024;

export interface RoutineServiceLookup {
  getServiceByIdOrSlug(workspaceId: string, idOrSlug: string): Promise<ServiceRecord | null>;
}

export interface RoutineEngineOptions {
  storage: StorageProvider;
  wsHub: WsHub;
  orchestrator: TurnOrchestrator;
  pluginManager?: PluginManager;
  serviceLookup?: RoutineServiceLookup;
  isolator?: ExecutionIsolator;
  appInternalRoot?: string;
  fetchImpl?: typeof fetch;
}

interface ActiveRunControl {
  runId: string;
  cancelled: boolean;
  cancel: () => Promise<void>;
  settled: Promise<RoutineRun>;
}

interface QueuedTriggerEntry {
  routine: Routine;
  triggerPayload: unknown;
  initialRun: RoutineRun;
}

function getEffectiveOverlapPolicy(routine: Routine): RoutineOverlapPolicy {
  if (routine.trigger.kind === 'cron' || routine.trigger.kind === 'interval') {
    return routine.trigger.overlapPolicy ?? routine.overlapPolicy ?? 'skip';
  }
  return routine.overlapPolicy ?? 'skip';
}

function resolveRuntimeCommand(
  runtime: 'node' | 'python' | 'shell',
  scriptPath: string,
): {
  command: string;
  args: string[];
} {
  if (runtime === 'node') {
    return { command: process.execPath, args: [scriptPath] };
  }
  if (runtime === 'python') {
    return { command: 'python3', args: [scriptPath] };
  }
  return { command: '/bin/sh', args: [scriptPath] };
}

function getNestedValue(obj: unknown, dotPath: string): unknown {
  let cursor: unknown = obj;
  for (const seg of dotPath.split('.')) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  return cursor;
}

export function renderRoutinePromptTemplate(
  template: string,
  context: {
    routine: Routine;
    payload: unknown;
    preCheckPayload?: unknown;
    timestamp: string;
  },
): string {
  const effectivePayload =
    context.preCheckPayload !== undefined ? context.preCheckPayload : context.payload;
  const formatVal = (val: unknown): string => {
    if (val === undefined || val === null) return '';
    if (typeof val === 'string') return val;
    return JSON.stringify(val);
  };

  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    if (key === 'payload') return formatVal(effectivePayload);
    if (key === 'triggerPayload') return formatVal(context.payload);
    if (key === 'timestamp') return context.timestamp;
    if (key === 'routine.id') return context.routine.id;
    if (key === 'routine.name') return context.routine.name;
    if (key.startsWith('payload.')) {
      return formatVal(getNestedValue(effectivePayload, key.slice('payload.'.length)));
    }
    if (key.startsWith('precheck.')) {
      return formatVal(getNestedValue(context.preCheckPayload, key.slice('precheck.'.length)));
    }
    return '';
  });
}

function parsePreCheckStdout(stdout: string): { wake: boolean; payload?: unknown } {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error('Pre-check script produced empty stdout; expected JSON { "wake": boolean }');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Fallback: inspect the last non-empty JSON line (scripts occasionally print logs before final JSON)
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const lastLine = lines[lines.length - 1];
    if (!lastLine) {
      throw new Error('Pre-check script produced no parseable JSON output');
    }
    try {
      parsed = JSON.parse(lastLine);
    } catch {
      throw new Error(`Pre-check script stdout is not valid JSON: ${lastLine.slice(0, 200)}`);
    }
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    typeof (parsed as { wake?: unknown }).wake !== 'boolean'
  ) {
    throw new Error('Pre-check script JSON must be an object containing boolean "wake" field');
  }

  const rec = parsed as { wake: boolean; payload?: unknown };
  return { wake: rec.wake, payload: rec.payload };
}

export class RoutineEngine {
  private readonly activeByRoutine = new Map<string, ActiveRunControl>();
  private readonly drainingByRoutine = new Map<string, Promise<void>>();
  private readonly queueByRoutine = new Map<string, QueuedTriggerEntry[]>();
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly appInternalRoot: string;
  private readonly fetchImpl: typeof fetch;
  private closed = false;

  constructor(private readonly options: RoutineEngineOptions) {
    this.appInternalRoot =
      options.appInternalRoot ??
      process.env.SINGULARITY_HOME ??
      path.join(os.homedir(), '.singularity');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public isRunning(routineId: string): boolean {
    return this.activeByRoutine.has(routineId) || this.drainingByRoutine.has(routineId);
  }

  public getQueuedCount(routineId: string): number {
    return this.queueByRoutine.get(routineId)?.length ?? 0;
  }

  public async waitForRoutineIdle(routineId: string): Promise<void> {
    while (true) {
      const active = this.activeByRoutine.get(routineId);
      if (active) {
        await active.settled.catch(() => undefined);
        continue;
      }
      const draining = this.drainingByRoutine.get(routineId);
      if (draining) {
        await draining.catch(() => undefined);
        continue;
      }
      return;
    }
  }

  public async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.retryTimers) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    this.queueByRoutine.clear();

    const drainingRuns = Array.from(this.drainingByRoutine.values());
    if (drainingRuns.length > 0) {
      await Promise.allSettled(drainingRuns);
    }
    const activeRuns = Array.from(this.activeByRoutine.values());
    await Promise.allSettled(activeRuns.map((run) => run.cancel()));
    await Promise.allSettled(activeRuns.map((run) => run.settled));
  }

  /**
   * Fires a Routine according to its overlapPolicy (`skip` | `queue` | `cancel_previous`).
   * Persists the initial `RoutineRun` record synchronously and starts execution asynchronously
   * unless `awaitCompletion: true` is passed.
   */
  public async fire(
    routine: Routine,
    triggerPayload?: unknown,
    opts?: { awaitCompletion?: boolean },
  ): Promise<RoutineRun> {
    if (this.closed) {
      throw new Error('RoutineEngine is closed');
    }

    const latestRoutine =
      (await this.options.storage.repos.routines.getById(routine.id)) ?? routine;
    const overlapPolicy = getEffectiveOverlapPolicy(latestRoutine);
    const now = new Date().toISOString();

    const existingActive = this.activeByRoutine.get(latestRoutine.id);
    if (existingActive) {
      if (overlapPolicy === 'skip') {
        const skippedRun: RoutineRun = {
          id: `run_${crypto.randomUUID()}`,
          workspaceId: latestRoutine.workspaceId,
          routineId: latestRoutine.id,
          status: 'skipped',
          triggerPayload,
          preCheckOutput: null,
          resultConversationId: null,
          resultMessageId: null,
          error: 'Skipped due to overlap policy (previous run still active)',
          attempt: 1,
          durationMs: 0,
          startedAt: now,
          finishedAt: now,
        };
        await this.persistAndBroadcastRun(skippedRun, latestRoutine);
        return skippedRun;
      }

      if (overlapPolicy === 'queue') {
        const queue = this.queueByRoutine.get(latestRoutine.id) ?? [];
        if (queue.length >= MAX_QUEUED_RUNS_PER_ROUTINE) {
          const droppedRun: RoutineRun = {
            id: `run_${crypto.randomUUID()}`,
            workspaceId: latestRoutine.workspaceId,
            routineId: latestRoutine.id,
            status: 'skipped',
            triggerPayload,
            preCheckOutput: null,
            resultConversationId: null,
            resultMessageId: null,
            error: `Skipped: routine queue limit (${MAX_QUEUED_RUNS_PER_ROUTINE}) reached`,
            attempt: 1,
            durationMs: 0,
            startedAt: now,
            finishedAt: now,
          };
          await this.persistAndBroadcastRun(droppedRun, latestRoutine);
          return droppedRun;
        }

        const queuedRun: RoutineRun = {
          id: `run_${crypto.randomUUID()}`,
          workspaceId: latestRoutine.workspaceId,
          routineId: latestRoutine.id,
          status: 'running',
          triggerPayload,
          preCheckOutput: null,
          resultConversationId: null,
          resultMessageId: null,
          error: null,
          attempt: 1,
          durationMs: null,
          startedAt: now,
          finishedAt: null,
        };
        await this.persistAndBroadcastRun(queuedRun, latestRoutine);
        queue.push({ routine: latestRoutine, triggerPayload, initialRun: queuedRun });
        this.queueByRoutine.set(latestRoutine.id, queue);

        if (opts?.awaitCompletion) {
          await this.waitForRoutineIdle(latestRoutine.id);
          return (await this.options.storage.repos.routines.getRunById(queuedRun.id)) ?? queuedRun;
        }
        return queuedRun;
      }

      if (overlapPolicy === 'cancel_previous') {
        await existingActive.cancel();
        await existingActive.settled.catch(() => undefined);
      }
    }

    const initialRun: RoutineRun = {
      id: `run_${crypto.randomUUID()}`,
      workspaceId: latestRoutine.workspaceId,
      routineId: latestRoutine.id,
      status: 'running',
      triggerPayload,
      preCheckOutput: null,
      resultConversationId: null,
      resultMessageId: null,
      error: null,
      attempt: 1,
      durationMs: null,
      startedAt: now,
      finishedAt: null,
    };

    const updatedRoutine: Routine = {
      ...latestRoutine,
      lastRunAt: now,
      updatedAt: now,
    };
    await this.options.storage.repos.routines.upsert(updatedRoutine);
    await this.persistAndBroadcastRun(initialRun, updatedRoutine);

    const settled = this.startActiveRun(updatedRoutine, initialRun, triggerPayload);
    if (opts?.awaitCompletion) {
      return settled;
    }
    return initialRun;
  }

  private startActiveRun(
    routine: Routine,
    initialRun: RoutineRun,
    triggerPayload: unknown,
  ): Promise<RoutineRun> {
    let cancelCurrentStep: (() => Promise<void>) | null = null;
    const control: ActiveRunControl = {
      runId: initialRun.id,
      cancelled: false,
      cancel: async () => {
        if (control.cancelled) return;
        control.cancelled = true;
        if (cancelCurrentStep) {
          await cancelCurrentStep().catch(() => undefined);
        }
      },
      settled: Promise.resolve(initialRun),
    };

    const runPromise = this.executeRunWithRetries(
      routine,
      initialRun,
      triggerPayload,
      control,
      (fn) => {
        cancelCurrentStep = fn;
      },
    ).finally(() => {
      if (this.activeByRoutine.get(routine.id)?.runId === initialRun.id) {
        this.activeByRoutine.delete(routine.id);
      }
      this.drainQueue(routine.id);
    });

    control.settled = runPromise;
    this.activeByRoutine.set(routine.id, control);
    return runPromise;
  }

  private drainQueue(routineId: string): void {
    if (this.closed) return;
    if (this.activeByRoutine.has(routineId) || this.drainingByRoutine.has(routineId)) return;
    const queue = this.queueByRoutine.get(routineId);
    const next = queue?.shift();
    if (queue && queue.length === 0) {
      this.queueByRoutine.delete(routineId);
    }
    if (!next) return;

    const drainPromise = (async () => {
      if (this.closed) return;
      const latestRoutine =
        (await this.options.storage.repos.routines.getById(routineId)) ?? next.routine;
      if (this.closed) return;
      const now = new Date().toISOString();
      const updatedRoutine: Routine = {
        ...latestRoutine,
        lastRunAt: now,
        updatedAt: now,
      };
      await this.options.storage.repos.routines.upsert(updatedRoutine);
      if (this.closed) return;
      const startedRun: RoutineRun = {
        ...next.initialRun,
        startedAt: now,
      };
      await this.persistAndBroadcastRun(startedRun, updatedRoutine);
      if (this.closed) return;
      void this.startActiveRun(updatedRoutine, startedRun, next.triggerPayload);
    })().finally(() => {
      if (this.drainingByRoutine.get(routineId) === drainPromise) {
        this.drainingByRoutine.delete(routineId);
      }
    });
    this.drainingByRoutine.set(routineId, drainPromise);
  }

  private async executeRunWithRetries(
    routine: Routine,
    initialRun: RoutineRun,
    triggerPayload: unknown,
    control: ActiveRunControl,
    setStepCanceller: (fn: (() => Promise<void>) | null) => void,
  ): Promise<RoutineRun> {
    const startMs = Date.now();
    const maxRetries = Math.max(0, routine.retryPolicy?.maxRetries ?? 0);
    const backoffBaseMs = routine.retryPolicy?.backoffBaseMs ?? 1_000;
    const maxBackoffMs = routine.retryPolicy?.maxBackoffMs ?? 60_000;

    let currentRun: RoutineRun = { ...initialRun };

    if (this.options.pluginManager) {
      void this.options.pluginManager
        .runHooks(
          routine.workspaceId,
          'on_routine_trigger',
          {
            workspaceId: routine.workspaceId,
            routineId: routine.id,
            routineName: routine.name,
            runId: currentRun.id,
            trigger: routine.trigger,
            payload: triggerPayload,
          },
          { target: routine.name },
        )
        .catch(() => undefined);
    }

    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      if (control.cancelled || this.closed) {
        return this.finalizeRun(currentRun, routine, {
          status: 'interrupted',
          error: 'Cancelled by newer run or shutdown',
          attempt,
          startMs,
        });
      }

      if (attempt > 1) {
        currentRun = {
          ...currentRun,
          status: 'running',
          attempt,
          error: null,
        };
        await this.persistAndBroadcastRun(currentRun, routine);
      }

      try {
        const outcome = await this.executeSingleAttempt(
          routine,
          currentRun,
          triggerPayload,
          control,
          setStepCanceller,
        );

        currentRun = outcome.run;

        if (control.cancelled || outcome.status === 'interrupted') {
          return this.finalizeRun(currentRun, routine, {
            status: 'interrupted',
            error: outcome.error ?? 'Interrupted',
            attempt,
            startMs,
          });
        }

        if (outcome.status === 'skipped') {
          return this.finalizeRun(currentRun, routine, {
            status: 'skipped',
            error: null,
            attempt,
            startMs,
          });
        }

        if (outcome.status === 'succeeded') {
          return this.finalizeRun(currentRun, routine, {
            status: 'succeeded',
            error: null,
            attempt,
            startMs,
          });
        }

        // Failed attempt — retry if attempts remain
        if (attempt <= maxRetries && !control.cancelled && !this.closed) {
          const delayMs = Math.min(backoffBaseMs * Math.pow(2, attempt - 1), maxBackoffMs);
          currentRun = {
            ...currentRun,
            attempt,
            error: `Attempt ${attempt} failed (${outcome.error ?? 'Unknown error'}); retrying in ${delayMs}ms`,
          };
          await this.persistAndBroadcastRun(currentRun, routine);

          const waited = await this.sleepCancellable(delayMs, control, setStepCanceller);
          if (!waited || control.cancelled || this.closed) {
            return this.finalizeRun(currentRun, routine, {
              status: 'interrupted',
              error: 'Cancelled during retry backoff',
              attempt,
              startMs,
            });
          }
          continue;
        }

        return this.finalizeRun(currentRun, routine, {
          status: 'failed',
          error: outcome.error ?? 'Routine execution failed',
          attempt,
          startMs,
        });
      } catch (err) {
        const msg = this.redactText(err instanceof Error ? err.message : String(err));
        if (control.cancelled || this.closed) {
          return this.finalizeRun(currentRun, routine, {
            status: 'interrupted',
            error: 'Cancelled',
            attempt,
            startMs,
          });
        }

        if (attempt <= maxRetries) {
          const delayMs = Math.min(backoffBaseMs * Math.pow(2, attempt - 1), maxBackoffMs);
          currentRun = {
            ...currentRun,
            attempt,
            error: `Attempt ${attempt} failed (${msg}); retrying in ${delayMs}ms`,
          };
          await this.persistAndBroadcastRun(currentRun, routine);

          const waited = await this.sleepCancellable(delayMs, control, setStepCanceller);
          if (!waited || control.cancelled || this.closed) {
            return this.finalizeRun(currentRun, routine, {
              status: 'interrupted',
              error: 'Cancelled during retry backoff',
              attempt,
              startMs,
            });
          }
          continue;
        }

        return this.finalizeRun(currentRun, routine, {
          status: 'failed',
          error: msg,
          attempt,
          startMs,
        });
      } finally {
        setStepCanceller(null);
      }
    }

    return this.finalizeRun(currentRun, routine, {
      status: 'failed',
      error: 'Exhausted retry attempts',
      attempt: maxRetries + 1,
      startMs,
    });
  }

  private async executeSingleAttempt(
    routine: Routine,
    run: RoutineRun,
    triggerPayload: unknown,
    control: ActiveRunControl,
    setStepCanceller: (fn: (() => Promise<void>) | null) => void,
  ): Promise<{
    status: 'succeeded' | 'skipped' | 'failed' | 'interrupted';
    run: RoutineRun;
    error?: string;
  }> {
    let mutableRun = { ...run };
    const ws = await this.resolveWorkspace(routine.workspaceId);

    // 1. Optional Deterministic Pre-Check (zero-token short-circuit)
    let preCheckPayload: unknown = undefined;
    if (routine.preCheck) {
      if (!ws?.rootPath) {
        return {
          status: 'failed',
          run: mutableRun,
          error: 'Workspace root path is not initialized for pre-check execution',
        };
      }

      const preCheckResult = await this.runPreCheck(
        ws,
        routine,
        triggerPayload,
        control,
        setStepCanceller,
      );

      mutableRun = {
        ...mutableRun,
        preCheckOutput: preCheckResult,
      };
      await this.persistAndBroadcastRun(mutableRun, routine);

      if (control.cancelled) {
        return { status: 'interrupted', run: mutableRun, error: 'Pre-check cancelled' };
      }

      if (preCheckResult.error) {
        return {
          status: 'failed',
          run: mutableRun,
          error: preCheckResult.error,
        };
      }

      if (!preCheckResult.wake) {
        // Zero-token short-circuit: do NOT wake Bot or invoke Service
        return { status: 'skipped', run: mutableRun };
      }

      preCheckPayload = preCheckResult.payload;
    }

    if (control.cancelled) {
      return { status: 'interrupted', run: mutableRun };
    }

    // 2. Execute Target
    if (routine.target.kind === 'bot') {
      const bot = await this.options.storage.repos.bots.getById(routine.target.botId);
      if (!bot || bot.workspaceId !== routine.workspaceId || bot.archivedAt) {
        return {
          status: 'failed',
          run: mutableRun,
          error: `Target Bot not found or archived: ${routine.target.botId}`,
        };
      }

      const conversation = await this.resolveDestinationConversation(routine, bot.id);
      const renderedPrompt = this.redactText(
        renderRoutinePromptTemplate(routine.target.promptTemplate, {
          routine,
          payload: triggerPayload,
          preCheckPayload,
          timestamp: new Date().toISOString(),
        }),
      );

      const effectivePayload = preCheckPayload !== undefined ? preCheckPayload : triggerPayload;
      const sessionMode = routine.target.sessionMode ?? 'fresh';
      const defaultRecentContext = routine.target.destination.kind === 'run_log' ? 0 : 3;
      const recentContextMessages = routine.target.recentContextMessages ?? defaultRecentContext;

      const handle = await this.options.orchestrator.triggerRoutineBotTurn({
        workspaceId: routine.workspaceId,
        routineId: routine.id,
        routineName: routine.name,
        routineRunId: mutableRun.id,
        conversation,
        bot,
        providerProfileId: routine.target.providerProfileId,
        promptText: renderedPrompt,
        routineTriggerPayload: effectivePayload,
        sessionMode,
        recentContextMessages,
        unattendedApprovalMode: routine.unattendedApprovalMode,
        approvalTimeoutMs: routine.approvalTimeoutMs,
        scopedAllowlist: routine.scopedAllowlist,
        onApprovalWaitChange: async (waitState) => {
          if (control.cancelled) return;
          mutableRun = {
            ...mutableRun,
            status: waitState,
          };
          await this.persistAndBroadcastRun(mutableRun, routine);
        },
      });

      mutableRun = {
        ...mutableRun,
        resultConversationId: handle.conversationId,
        resultMessageId: handle.assistantMessageId,
      };
      await this.persistAndBroadcastRun(mutableRun, routine);

      setStepCanceller(async () => {
        await handle.cancel();
      });

      if (control.cancelled) {
        await handle.cancel();
      }

      await handle.settledPromise;
      setStepCanceller(null);

      if (control.cancelled) {
        return { status: 'interrupted', run: mutableRun, error: 'Routine run cancelled' };
      }

      const outcome = await handle.getOutcome();
      if (outcome.status === 'completed') {
        return { status: 'succeeded', run: mutableRun };
      }
      if (outcome.status === 'interrupted') {
        return { status: 'interrupted', run: mutableRun, error: 'Bot turn interrupted' };
      }
      return {
        status: 'failed',
        run: mutableRun,
        error: this.redactText(outcome.error ?? 'Bot turn failed'),
      };
    }

    // Target kind === 'service'
    const svc = this.options.serviceLookup
      ? await this.options.serviceLookup.getServiceByIdOrSlug(
          routine.workspaceId,
          routine.target.serviceId,
        )
      : ((await this.options.storage.repos.services.getById(routine.target.serviceId)) ??
        (await this.options.storage.repos.services.getBySlug(
          routine.workspaceId,
          routine.target.serviceId,
        )));

    if (!svc || svc.workspaceId !== routine.workspaceId) {
      return {
        status: 'failed',
        run: mutableRun,
        error: `Target Service not found: ${routine.target.serviceId}`,
      };
    }
    if (svc.runtimeStatus !== 'running' || !svc.assignedPort) {
      return {
        status: 'failed',
        run: mutableRun,
        error: `Target Service "${svc.slug}" is not running with an HTTP port (status: ${svc.runtimeStatus})`,
      };
    }

    const endpoint = routine.target.endpoint.startsWith('/')
      ? routine.target.endpoint
      : `/${routine.target.endpoint}`;
    const url = `http://127.0.0.1:${svc.assignedPort}${endpoint}`;
    const abortController = new AbortController();
    const timeoutTimer = setTimeout(() => abortController.abort(), 30_000);
    setStepCanceller(async () => {
      abortController.abort();
    });

    try {
      const effectivePayload = preCheckPayload !== undefined ? preCheckPayload : triggerPayload;
      const res = await this.fetchImpl(url, {
        method: routine.target.method,
        headers:
          routine.target.method === 'POST' ? { 'content-type': 'application/json' } : undefined,
        body:
          routine.target.method === 'POST'
            ? JSON.stringify({
                routineId: routine.id,
                routineName: routine.name,
                payload: effectivePayload ?? null,
                firedAt: new Date().toISOString(),
              })
            : undefined,
        signal: abortController.signal,
      });

      if (!res.ok) {
        const text = this.redactText((await res.text()).slice(0, 500));
        return {
          status: 'failed',
          run: mutableRun,
          error: `Service "${svc.slug}" returned HTTP ${res.status}: ${text}`,
        };
      }
      return { status: 'succeeded', run: mutableRun };
    } catch (err) {
      if (control.cancelled) {
        return { status: 'interrupted', run: mutableRun, error: 'Service call cancelled' };
      }
      return {
        status: 'failed',
        run: mutableRun,
        error: this.redactText(err instanceof Error ? err.message : 'Service HTTP request failed'),
      };
    } finally {
      clearTimeout(timeoutTimer);
      setStepCanceller(null);
    }
  }

  private async runPreCheck(
    ws: Workspace,
    routine: Routine,
    triggerPayload: unknown,
    control: ActiveRunControl,
    setStepCanceller: (fn: (() => Promise<void>) | null) => void,
  ): Promise<RoutinePreCheckOutput> {
    const preCheck = routine.preCheck!;
    const startedMs = Date.now();
    const realWsRoot = resolveRealPathSafe(ws.rootPath);

    let resolvedScript: string;
    try {
      const candidate = path.isAbsolute(preCheck.scriptPath)
        ? path.resolve(preCheck.scriptPath)
        : path.resolve(realWsRoot, preCheck.scriptPath);
      resolvedScript = assertPathWithin(realWsRoot, resolveRealPathSafe(candidate));
    } catch (err) {
      return {
        wake: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        durationMs: Date.now() - startedMs,
        timedOut: false,
        error: err instanceof Error ? err.message : 'Pre-check script escapes Workspace root',
      };
    }

    // Build IsolationPolicy that protects ~/.singularity and all Bots' private/ directories
    const allBots = await this.options.storage.repos.bots.list(routine.workspaceId, {
      includeArchived: true,
    });
    const sharedDir = path.join(realWsRoot, 'shared');
    const policy: IsolationPolicy = {
      workspaceRoot: realWsRoot,
      appInternalRoot: this.appInternalRoot,
      botHomeDir: sharedDir,
      botPrivateDir: path.join(sharedDir, '.routine-scratch'),
      otherBotHomes: allBots.map((b) => path.join(realWsRoot, 'bots', b.slug)),
      otherBotPrivateDirs: allBots.map((b) => path.join(realWsRoot, 'bots', b.slug, 'private')),
      sharedDir,
      extraReadWritePaths: [],
    };

    const accessCheck = checkPathAccess(resolvedScript, 'read', policy, realWsRoot);
    if (!accessCheck.allowed) {
      return {
        wake: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        durationMs: Date.now() - startedMs,
        timedOut: false,
        error: accessCheck.reason ?? 'Pre-check script path is not readable under isolation policy',
      };
    }

    try {
      const stat = await fs.stat(resolvedScript);
      if (!stat.isFile()) {
        return {
          wake: false,
          exitCode: null,
          stdout: '',
          stderr: '',
          durationMs: Date.now() - startedMs,
          timedOut: false,
          error: `Pre-check script is not a regular file: ${preCheck.scriptPath}`,
        };
      }
    } catch {
      return {
        wake: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        durationMs: Date.now() - startedMs,
        timedOut: false,
        error: `Pre-check script not found: ${preCheck.scriptPath}`,
      };
    }

    const { command, args } = resolveRuntimeCommand(preCheck.runtime, resolvedScript);
    const isolator = this.options.isolator ?? createExecutionIsolator(ws.isolationGlobalEnabled);
    const wrapped = isolator.wrapSpawn(command, args, policy);

    const stdinPayload = JSON.stringify({
      routineId: routine.id,
      routineName: routine.name,
      trigger: routine.trigger,
      payload: triggerPayload ?? null,
      firedAt: new Date().toISOString(),
    });

    // Minimal clean environment (never forward secrets into pre-check scripts)
    const safeEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: os.homedir(),
      TMPDIR: os.tmpdir(),
      SINGULARITY_WORKSPACE_ROOT: realWsRoot,
      SINGULARITY_ROUTINE_ID: routine.id,
    };

    return new Promise<RoutinePreCheckOutput>((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      let child: ChildProcess;

      const finish = (result: RoutinePreCheckOutput) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        setStepCanceller(null);
        wrapped.cleanup?.();
        resolve(result);
      };

      try {
        child = spawn(wrapped.command, wrapped.args, {
          cwd: realWsRoot,
          env: safeEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        finish({
          wake: false,
          exitCode: null,
          stdout: '',
          stderr: '',
          durationMs: Date.now() - startedMs,
          timedOut: false,
          error: this.redactText(
            err instanceof Error ? err.message : 'Failed to spawn pre-check process',
          ),
        });
        return;
      }

      const killChild = () => {
        try {
          child.kill('SIGTERM');
          const hardKill = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 1500);
          hardKill.unref?.();
        } catch {
          // ignore
        }
      };

      setStepCanceller(async () => {
        killChild();
      });

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, preCheck.timeoutMs);

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_CAPTURE_BYTES) {
          stdout += chunk.toString('utf8').slice(0, MAX_CAPTURE_BYTES - stdout.length);
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_CAPTURE_BYTES) {
          stderr += chunk.toString('utf8').slice(0, MAX_CAPTURE_BYTES - stderr.length);
        }
      });

      child.on('error', (err) => {
        finish({
          wake: false,
          exitCode: null,
          stdout: this.redactText(stdout),
          stderr: this.redactText(stderr),
          durationMs: Date.now() - startedMs,
          timedOut,
          error: this.redactText(err.message),
        });
      });

      child.on('close', (code) => {
        const durationMs = Date.now() - startedMs;
        const safeStdout = this.redactText(stdout);
        const safeStderr = this.redactText(stderr);

        if (control.cancelled) {
          finish({
            wake: false,
            exitCode: code,
            stdout: safeStdout,
            stderr: safeStderr,
            durationMs,
            timedOut: false,
            error: 'Pre-check cancelled',
          });
          return;
        }

        if (timedOut) {
          finish({
            wake: false,
            exitCode: code,
            stdout: safeStdout,
            stderr: safeStderr,
            durationMs,
            timedOut: true,
            error: `Pre-check script timed out after ${preCheck.timeoutMs}ms`,
          });
          return;
        }

        if (code !== 0) {
          finish({
            wake: false,
            exitCode: code,
            stdout: safeStdout,
            stderr: safeStderr,
            durationMs,
            timedOut: false,
            error: `Pre-check script exited with code ${String(code)}${safeStderr.trim() ? `: ${safeStderr.trim().slice(0, 300)}` : ''}`,
          });
          return;
        }

        try {
          const decision = parsePreCheckStdout(safeStdout);
          finish({
            wake: decision.wake,
            payload: decision.payload,
            exitCode: code,
            stdout: safeStdout,
            stderr: safeStderr,
            durationMs,
            timedOut: false,
          });
        } catch (err) {
          finish({
            wake: false,
            exitCode: code,
            stdout: safeStdout,
            stderr: safeStderr,
            durationMs,
            timedOut: false,
            error: err instanceof Error ? err.message : 'Invalid pre-check output',
          });
        }
      });

      if (child.stdin) {
        child.stdin.on('error', () => {
          // Ignore EPIPE if script exits before reading stdin
        });
        child.stdin.end(stdinPayload);
      }
    });
  }

  private async resolveDestinationConversation(
    routine: Routine,
    botId: string,
  ): Promise<Conversation> {
    if (routine.target.kind !== 'bot') {
      throw new Error('Routine target is not a Bot');
    }

    const dest = routine.target.destination;

    if (dest.kind === 'channel') {
      if (!dest.id) {
        throw new Error('Routine destination kind "channel" requires destination.id');
      }
      const conv = await this.options.storage.repos.conversations.getById(dest.id);
      if (!conv || conv.workspaceId !== routine.workspaceId) {
        throw new Error(`Destination conversation not found: ${dest.id}`);
      }
      return conv;
    }

    if (dest.kind === 'direct_chat') {
      if (dest.id) {
        const conv = await this.options.storage.repos.conversations.getById(dest.id);
        if (conv && conv.workspaceId === routine.workspaceId) {
          return conv;
        }
      }
      const existing = await this.options.storage.repos.conversations.findDirectChat(
        routine.workspaceId,
        botId,
      );
      if (existing) return existing;

      const bot = await this.options.storage.repos.bots.getById(botId);
      const now = new Date().toISOString();
      const created = await this.options.storage.repos.conversations.upsert({
        id: `conv_${crypto.randomUUID()}`,
        workspaceId: routine.workspaceId,
        kind: 'direct_chat',
        title: bot?.name ?? 'Direct Chat',
        topic: '',
        parentConversationId: null,
        parentMessageId: null,
        defaultResponderBotId: botId,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      });
      await this.options.storage.repos.conversations.addMember({
        conversationId: created.id,
        actorKind: 'bot',
        actorId: botId,
        role: 'member',
        joinedAt: now,
      });
      return created;
    }

    // dest.kind === 'run_log'
    if (dest.id) {
      const conv = await this.options.storage.repos.conversations.getById(dest.id);
      if (conv && conv.workspaceId === routine.workspaceId) {
        return conv;
      }
    }

    const logConvId = `conv_routine_${routine.id}`;
    const existingLog = await this.options.storage.repos.conversations.getById(logConvId);
    if (existingLog) {
      return existingLog;
    }

    const now = new Date().toISOString();
    const created = await this.options.storage.repos.conversations.upsert({
      id: logConvId,
      workspaceId: routine.workspaceId,
      kind: 'channel',
      title: `routine:${routine.name}`,
      topic: `Automated run log for Routine "${routine.name}" (${routine.id})`,
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: botId,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await this.options.storage.repos.conversations.addMember({
      conversationId: created.id,
      actorKind: 'bot',
      actorId: botId,
      role: 'member',
      joinedAt: now,
    });
    return created;
  }

  private async finalizeRun(
    run: RoutineRun,
    routine: Routine,
    patch: {
      status: RoutineRunStatus;
      error: string | null;
      attempt: number;
      startMs: number;
    },
  ): Promise<RoutineRun> {
    const finishedAt = new Date().toISOString();
    const finalized: RoutineRun = {
      ...run,
      status: patch.status,
      error: patch.error,
      attempt: patch.attempt,
      durationMs: Math.max(0, Date.now() - patch.startMs),
      finishedAt,
    };
    await this.persistAndBroadcastRun(finalized, routine);
    return finalized;
  }

  private async persistAndBroadcastRun(run: RoutineRun, routine?: Routine): Promise<void> {
    await this.options.storage.repos.routines.upsertRun(run);
    this.options.wsHub.broadcast(run.workspaceId, 'routine.run_updated', {
      routineId: run.routineId,
      run,
      ...(routine ? { routine } : {}),
    });
  }

  private async resolveWorkspace(workspaceId: string): Promise<Workspace | null> {
    return (
      (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
      (await this.options.storage.repos.workspaces.getDefault())
    );
  }

  private redactText(text: string): string {
    return this.options.pluginManager ? this.options.pluginManager.redactText(text) : text;
  }

  private sleepCancellable(
    delayMs: number,
    control: ActiveRunControl,
    setStepCanceller: (fn: (() => Promise<void>) | null) => void,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (control.cancelled || this.closed) {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        setStepCanceller(null);
        resolve(!control.cancelled && !this.closed);
      }, delayMs);
      timer.unref?.();
      this.retryTimers.add(timer);
      setStepCanceller(async () => {
        clearTimeout(timer);
        this.retryTimers.delete(timer);
        resolve(false);
      });
    });
  }
}
