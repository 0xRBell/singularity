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
 * Host credential variables that isolated Agent and Bot processes must not inherit.
 * Filesystem isolation already denies `~/.ssh`, `~/.aws`, `~/.kube`, and related trees;
 * these env vars would otherwise bypass that boundary.
 */
const HOST_CREDENTIAL_ENV_KEYS = new Set([
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'SSH_ASKPASS',
  'SSH_ASKPASS_REQUIRE',
  'GPG_AGENT_INFO',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_SECURITY_TOKEN',
  'AWS_PROFILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_ROLE_ARN',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE',
  'AZURE_CLIENT_SECRET',
  'AZURE_CLIENT_CERTIFICATE_PATH',
  'KUBECONFIG',
  'DOCKER_CONFIG',
  'DOCKER_AUTH_CONFIG',
  'NETRC',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITLAB_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
]);

export interface SanitizeSpawnEnvOptions {
  /** When true, also strip host credentials such as `SSH_AUTH_SOCK`. */
  stripHostCredentials?: boolean;
}

function isBlockedSpawnEnvKey(key: string, stripHostCredentials: boolean): boolean {
  const upper = key.toUpperCase();
  if (BLOCKED_SPAWN_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
    return true;
  }
  return stripHostCredentials && HOST_CREDENTIAL_ENV_KEYS.has(upper);
}

function applySanitizedEnvEntries(
  target: NodeJS.ProcessEnv,
  source: NodeJS.ProcessEnv | Record<string, string>,
  stripHostCredentials: boolean,
): void {
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (isBlockedSpawnEnvKey(key, stripHostCredentials)) continue;
    target[key] = value;
  }
}

/**
 * Builds a sanitized child-process environment for ACP agent and probe subprocesses.
 * Strips Singularity-internal daemon/control-plane variables (`SINGULARITY_*`) from the
 * inherited parent environment while preserving host runtime variables needed by provider
 * CLIs and applying explicit caller overrides. Overrides are sanitized with the same
 * blocked-prefix rules so they cannot reintroduce stripped keys. Isolated spawns can
 * additionally drop host credentials such as `SSH_AUTH_SOCK`.
 */
export function sanitizeSpawnEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  overrides?: Record<string, string>,
  options?: SanitizeSpawnEnvOptions,
): NodeJS.ProcessEnv {
  const stripHostCredentials = options?.stripHostCredentials === true;
  const sanitized: NodeJS.ProcessEnv = {};
  applySanitizedEnvEntries(sanitized, baseEnv, stripHostCredentials);
  if (overrides) {
    applySanitizedEnvEntries(sanitized, overrides, stripHostCredentials);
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
