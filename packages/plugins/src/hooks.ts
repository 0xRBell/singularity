import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import {
  HookDecisionSchema,
  type HookConfig,
  type HookDecision,
  type HookEvent,
  type PluginRecord,
} from '@singularity/contracts';

export interface RegisteredHook {
  pluginId: string;
  pluginRoot: string;
  config: HookConfig;
  source?: 'plugin' | 'user';
}

export interface HookInvocationResult {
  pluginId: string;
  command: string;
  decision: HookDecision;
  durationMs: number;
  error?: string;
}

export interface HookRunOutcome {
  decision: HookDecision;
  matchedHooks: number;
  warnings: string[];
  results: HookInvocationResult[];
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexStr = escaped
    .replace(/\*\*/g, '__DOUBLE_STAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/__DOUBLE_STAR__/g, '.*');
  return new RegExp(`^${regexStr}$`);
}

export function matchesHookMatcher(
  matcher: string | undefined,
  target: string | undefined,
): boolean {
  if (!matcher || matcher.trim() === '' || matcher.trim() === '*') {
    return true;
  }
  if (!target) {
    return false;
  }
  const patterns = matcher
    .split(/[|,]/)
    .map((p) => p.trim())
    .filter(Boolean);
  for (const pattern of patterns) {
    if (pattern === '*' || pattern === target) {
      return true;
    }
    if (globToRegExp(pattern).test(target)) {
      return true;
    }
  }
  return false;
}

export function resolveEffectiveFailMode(
  event: HookEvent,
  explicitMode?: 'fail_closed' | 'fail_open',
): 'fail_closed' | 'fail_open' {
  if (explicitMode) {
    return explicitMode;
  }
  return event === 'before_tool' ? 'fail_closed' : 'fail_open';
}

export function collectRegisteredHooks(plugins: PluginRecord[]): RegisteredHook[] {
  const hooks: RegisteredHook[] = [];
  for (const plugin of plugins) {
    if (!plugin.enabled) continue;
    for (const config of plugin.manifest.contributes.hooks) {
      hooks.push({
        pluginId: plugin.pluginId,
        pluginRoot: plugin.installPath,
        config,
      });
    }
  }
  return hooks;
}

export function assertHookWithinPluginRoot(pluginRoot: string, candidatePath: string): string {
  const resolvedRoot = path.resolve(pluginRoot);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Hook path "${candidatePath}" escapes plugin root "${pluginRoot}"`);
  }
  return resolvedCandidate;
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveHookCommand(
  pluginRoot: string,
  rawCommand: string,
): Promise<{ command: string; args: string[]; cwd: string }> {
  const trimmed = rawCommand.trim();
  const cwd = path.resolve(pluginRoot);

  // Simple whitespace split when command has explicit arguments (no shell execution)
  const parts = trimmed.split(/\s+/);
  const first = parts[0] ?? trimmed;
  const rest = parts.slice(1);

  if (first.startsWith('./') || first.startsWith('../') || path.isAbsolute(first)) {
    const resolvedScript = first.startsWith('.')
      ? assertHookWithinPluginRoot(cwd, path.resolve(cwd, first))
      : first;

    const ext = path.extname(resolvedScript).toLowerCase();
    const executable = await isExecutableFile(resolvedScript);
    if (!executable && (ext === '.mjs' || ext === '.js' || ext === '.cjs')) {
      return {
        command: process.execPath,
        args: [resolvedScript, ...rest],
        cwd,
      };
    }
    return {
      command: resolvedScript,
      args: rest,
      cwd,
    };
  }

  return {
    command: first,
    args: rest,
    cwd,
  };
}

async function invokeSingleHook(
  hook: RegisteredHook,
  event: HookEvent,
  payload: Record<string, unknown>,
  target?: string,
): Promise<{ decision?: HookDecision; durationMs: number; error?: string }> {
  const startedAt = Date.now();
  const timeoutMs = hook.config.timeoutMs ?? 5_000;

  let resolved: { command: string; args: string[]; cwd: string };
  try {
    resolved = await resolveHookCommand(hook.pluginRoot, hook.config.command);
  } catch (err) {
    return {
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const child = spawn(resolved.command, resolved.args, {
      cwd: resolved.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Only pass minimal safe environment (no daemon tokens or secrets)
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        TMPDIR: process.env.TMPDIR ?? '',
        NODE_ENV: process.env.NODE_ENV ?? 'production',
        SINGULARITY_HOOK_EVENT: event,
        SINGULARITY_PLUGIN_ID: hook.pluginId,
      },
    });

    const finish = (res: { decision?: HookDecision; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ...res,
        durationMs: Date.now() - startedAt,
      });
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 250).unref();
      finish({ error: `Hook timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      finish({ error: `Hook spawn failed: ${err.message}` });
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        finish({
          error: `Hook exited with code ${code ?? 'null'}${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
        });
        return;
      }

      const trimmedOut = stdout.trim();
      if (!trimmedOut) {
        finish({ decision: { action: 'allow' } });
        return;
      }

      try {
        const parsedJson = JSON.parse(trimmedOut) as unknown;
        const parsed = HookDecisionSchema.safeParse(parsedJson);
        if (!parsed.success) {
          finish({
            error: `Invalid hook decision JSON: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          });
          return;
        }
        finish({ decision: parsed.data });
      } catch (err) {
        finish({
          error: `Failed to parse hook stdout JSON: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    });

    const stdinPayload = JSON.stringify({
      event,
      timestamp: new Date().toISOString(),
      ...(target ? { target } : {}),
      ...payload,
    });
    child.stdin.on('error', () => {
      // Ignore EPIPE if child closed stdin early
    });
    child.stdin.end(stdinPayload);
  });
}

export class HookRunner {
  private hooks: RegisteredHook[] = [];

  constructor(initialHooks: RegisteredHook[] = []) {
    this.hooks = [...initialHooks];
  }

  setHooks(hooks: RegisteredHook[]): void {
    this.hooks = [...hooks];
  }

  getHooks(): RegisteredHook[] {
    return [...this.hooks];
  }

  async run(
    event: HookEvent,
    payload: Record<string, unknown>,
    opts?: { target?: string; hooks?: RegisteredHook[] },
  ): Promise<HookRunOutcome> {
    const sourceHooks = opts?.hooks ?? this.hooks;
    const matching = sourceHooks.filter(
      (h) => h.config.event === event && matchesHookMatcher(h.config.matcher, opts?.target),
    );

    if (matching.length === 0) {
      return {
        decision: { action: 'allow' },
        matchedHooks: 0,
        warnings: [],
        results: [],
      };
    }

    const warnings: string[] = [];
    const results: HookInvocationResult[] = [];
    let currentPayload: Record<string, unknown> = { ...payload };
    let mergedPatch: Record<string, unknown> | undefined;
    let escalatedReason: string | undefined;
    let sawEscalate = false;

    for (const hook of matching) {
      const failMode = resolveEffectiveFailMode(event, hook.config.failMode);
      const res = await invokeSingleHook(hook, event, currentPayload, opts?.target);

      if (res.error || !res.decision) {
        const errMsg = res.error ?? 'Unknown hook failure';
        if (failMode === 'fail_closed') {
          const denyDecision: HookDecision = {
            action: 'deny',
            reason: `Hook "${hook.pluginId}" failed (fail_closed): ${errMsg}`,
          };
          results.push({
            pluginId: hook.pluginId,
            command: hook.config.command,
            decision: denyDecision,
            durationMs: res.durationMs,
            error: errMsg,
          });
          return {
            decision: denyDecision,
            matchedHooks: matching.length,
            warnings,
            results,
          };
        }

        warnings.push(`Hook "${hook.pluginId}" (${hook.config.command}) failed open: ${errMsg}`);
        results.push({
          pluginId: hook.pluginId,
          command: hook.config.command,
          decision: { action: 'allow', reason: `fail_open: ${errMsg}` },
          durationMs: res.durationMs,
          error: errMsg,
        });
        continue;
      }

      results.push({
        pluginId: hook.pluginId,
        command: hook.config.command,
        decision: res.decision,
        durationMs: res.durationMs,
      });

      if (res.decision.action === 'deny') {
        return {
          decision: res.decision,
          matchedHooks: matching.length,
          warnings,
          results,
        };
      }

      if (res.decision.action === 'escalate') {
        sawEscalate = true;
        if (res.decision.reason) {
          escalatedReason = res.decision.reason;
        }
      }

      if (res.decision.action === 'modify' && res.decision.patch) {
        mergedPatch = { ...(mergedPatch ?? {}), ...res.decision.patch };
        currentPayload = { ...currentPayload, ...res.decision.patch };
      }
    }

    if (sawEscalate) {
      return {
        decision: {
          action: 'escalate',
          ...(escalatedReason ? { reason: escalatedReason } : {}),
          ...(mergedPatch ? { patch: mergedPatch } : {}),
        },
        matchedHooks: matching.length,
        warnings,
        results,
      };
    }

    if (mergedPatch) {
      return {
        decision: {
          action: 'modify',
          patch: mergedPatch,
        },
        matchedHooks: matching.length,
        warnings,
        results,
      };
    }

    return {
      decision: { action: 'allow' },
      matchedHooks: matching.length,
      warnings,
      results,
    };
  }
}
