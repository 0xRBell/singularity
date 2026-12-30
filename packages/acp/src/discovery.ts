import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ProbeCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

export function getCandidateSearchPaths(extraPaths: string[] = []): string[] {
  const home = os.homedir();
  const envPath = process.env.PATH ? process.env.PATH.split(path.delimiter) : [];
  const standardPaths = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.grok', 'bin'),
    path.join(home, '.gemini', 'antigravity', 'bin'),
    path.join(home, '.local', 'share', 'mise', 'shims'),
    path.join(home, 'Library', 'pnpm'),
    path.join(home, '.local', 'share', 'pnpm'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.cargo', 'bin'),
  ];

  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const dir of [...extraPaths, ...envPath, ...standardPaths]) {
    if (!dir) continue;
    const normalized = path.resolve(dir);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      ordered.push(normalized);
    }
  }
  return ordered;
}

export function findBinary(binaryName: string, extraPaths: string[] = []): string | undefined {
  if (!binaryName) return undefined;

  if (path.isAbsolute(binaryName) || binaryName.includes(path.sep)) {
    try {
      fs.accessSync(binaryName, fs.constants.X_OK);
      const stat = fs.statSync(binaryName);
      if (stat.isFile()) return binaryName;
    } catch {
      return undefined;
    }
    return undefined;
  }

  const dirs = getCandidateSearchPaths(extraPaths);
  for (const dir of dirs) {
    const candidate = path.join(dir, binaryName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // Not found or not executable in this directory
    }
  }

  return undefined;
}

const BLOCKED_SPAWN_ENV_PREFIXES = ['SINGULARITY_'] as const;

/**
 * Builds a sanitized child-process environment for ACP agent and probe subprocesses.
 * Strips Singularity-internal daemon/control-plane variables (`SINGULARITY_*`) from the
 * inherited parent environment while preserving host runtime variables needed by provider
 * CLIs and applying explicit caller overrides.
 */
export function sanitizeSpawnEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  overrides?: Record<string, string>,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (BLOCKED_SPAWN_ENV_PREFIXES.some((prefix) => key.toUpperCase().startsWith(prefix))) {
      continue;
    }
    sanitized[key] = value;
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) continue;
      sanitized[key] = value;
    }
  }
  return sanitized;
}

const MAX_PROBE_OUTPUT_BYTES = 64 * 1024;

export function runProbeCommand(
  command: string,
  args: string[],
  options?: { timeoutMs?: number; env?: Record<string, string> },
): Promise<ProbeCommandResult> {
  const timeoutMs = options?.timeoutMs ?? 4000;

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    let child;
    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: sanitizeSpawnEnv(process.env, options?.env),
      });
    } catch (err) {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < MAX_PROBE_OUTPUT_BYTES) {
        stdout += chunk.toString().slice(0, MAX_PROBE_OUTPUT_BYTES - stdout.length);
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < MAX_PROBE_OUTPUT_BYTES) {
        stderr += chunk.toString().slice(0, MAX_PROBE_OUTPUT_BYTES - stderr.length);
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: null,
        stdout,
        stderr,
        timedOut,
        error: err.message,
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        timedOut,
      });
    });
  });
}

export function extractVersion(output: string): string | undefined {
  const match = output.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/);
  return match?.[0];
}
