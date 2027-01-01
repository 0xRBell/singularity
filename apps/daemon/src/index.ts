#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { Workspace } from '@singularity/contracts';
import {
  createSqliteStorageProvider,
  expandHomePath,
  initAppInternalDirectory,
  readDaemonConfig,
  type StorageProvider,
} from '@singularity/storage';
import { ensureLocalDaemonToken, LocalTokenAuthStrategy } from './auth.js';
import { runBootCrashRecovery, type BootCrashRecoverySummary } from './recovery.js';
import { formatHostForUrl, isLoopbackHost } from './security.js';
import { startDaemonServer, type DaemonServerOptions, type RunningDaemon } from './server.js';

export interface BootDaemonRuntimeOptions {
  storage: StorageProvider;
  workspace: Workspace | null;
  server: DaemonServerOptions;
  onPrepared?: (daemon: RunningDaemon) => void;
}

export interface BootDaemonRuntimeResult {
  daemon: RunningDaemon;
  recovery: BootCrashRecoverySummary | null;
}

/**
 * Builds the daemon runtime, finishes boot crash recovery, then accepts traffic.
 * HTTP/WS, webhook ingress, and Memory Gardener stay down until recovery completes.
 */
export async function bootDaemonRuntime(
  options: BootDaemonRuntimeOptions,
): Promise<BootDaemonRuntimeResult> {
  const daemon = await startDaemonServer({
    ...options.server,
    deferListen: true,
  });
  options.onPrepared?.(daemon);

  let recovery: BootCrashRecoverySummary | null = null;
  try {
    if (options.workspace) {
      await daemon.pluginManager.initialize(options.workspace.id);
      recovery = await runBootCrashRecovery({
        storage: options.storage,
        workspaceId: options.workspace.id,
        approvalGate: daemon.approvalGate,
        codeSessionOrchestrator: daemon.codeSessionOrchestrator,
        botSdlcOrchestrator: daemon.botSdlcOrchestrator,
      });
    }

    await daemon.listen();

    if (options.workspace) {
      await daemon.serviceManager.initialize(options.workspace.id);
      await daemon.routineScheduler.initialize(options.workspace.id);
      daemon.agentVacuum.start(options.workspace.id);
    }

    return { daemon, recovery };
  } catch (error) {
    await daemon.close();
    throw error;
  }
}

export interface ParsedDaemonCliArgs {
  host: string;
  port: number;
  webDir?: string;
  open: boolean;
  allowNonLoopback: boolean;
}

export function parseDaemonCliArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  defaults: { host: string; port: number } = { host: '127.0.0.1', port: 43010 },
): ParsedDaemonCliArgs {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      'web-dir': { type: 'string' },
      open: { type: 'boolean' },
      'no-open': { type: 'boolean' },
      'allow-non-loopback': { type: 'boolean' },
    },
  });

  const rawPort = values.port ?? env.SINGULARITY_PORT ?? String(defaults.port);
  if (!/^\d+$/.test(rawPort.trim())) {
    throw new Error(`Invalid port "${rawPort}". Expected an integer between 1024 and 65535.`);
  }
  const port = Number(rawPort.trim());
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Invalid port "${rawPort}". Expected an integer between 1024 and 65535.`);
  }

  const host = (values.host ?? env.SINGULARITY_HOST ?? defaults.host).trim();
  if (!host) {
    throw new Error('Host cannot be empty.');
  }

  const rawWebDir = values['web-dir'] ?? env.SINGULARITY_WEB_DIR;
  const webDir = rawWebDir && rawWebDir.trim().length > 0 ? rawWebDir.trim() : undefined;

  let open = false;
  if (values.open && values['no-open']) {
    open = argv.lastIndexOf('--open') > argv.lastIndexOf('--no-open');
  } else if (values.open) {
    open = true;
  } else if (values['no-open']) {
    open = false;
  }

  const allowNonLoopback =
    Boolean(values['allow-non-loopback']) || env.SINGULARITY_ALLOW_NON_LOOPBACK === '1';

  return {
    host,
    port,
    ...(webDir !== undefined ? { webDir } : {}),
    open,
    allowNonLoopback,
  };
}

export type ValidateBindHostResult = { ok: true; warning?: string } | { ok: false; error: string };

export function validateBindHost(host: string, allowNonLoopback: boolean): ValidateBindHostResult {
  if (isLoopbackHost(host)) {
    return { ok: true };
  }
  if (!allowNonLoopback) {
    return {
      ok: false,
      error: `Refusing to bind non-loopback host "${host}" without --allow-non-loopback (or SINGULARITY_ALLOW_NON_LOOPBACK=1). Singularity serves cleartext HTTP; only expose non-loopback behind TLS or a private VPN.`,
    };
  }
  return {
    ok: true,
    warning: `[daemon] WARNING: Binding non-loopback host "${host}" over cleartext HTTP. Put Singularity behind TLS or a private VPN and configure SINGULARITY_ALLOWED_HOSTS for custom hostnames.`,
  };
}

export function shouldMintBootstrapCode(options: { open: boolean; isTTY: boolean }): boolean {
  return Boolean(options.open || options.isTTY);
}

export function formatDisplayHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed === '0.0.0.0') return '127.0.0.1';
  if (trimmed === '::' || trimmed === '[::]') return '[::1]';
  return formatHostForUrl(trimmed);
}

export function openBrowserUrl(
  url: string,
  options?: { platform?: NodeJS.Platform; spawnImpl?: typeof spawn },
): void {
  const platform = options?.platform ?? process.platform;
  const spawnImpl = options?.spawnImpl ?? spawn;

  let cmd: string;
  let args: string[];
  if (platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else if (platform === 'win32') {
    cmd = 'cmd';
    args = ['/c', 'start', '', url];
  } else {
    cmd = 'xdg-open';
    args = [url];
  }

  try {
    const child = spawnImpl(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // Best-effort browser launch; ignore missing opener binaries
    });
    child.unref?.();
  } catch {
    // Best-effort browser launch
  }
}

async function main(): Promise<void> {
  const internalRoot = process.env.SINGULARITY_HOME ?? path.join(os.homedir(), '.singularity');
  await initAppInternalDirectory(internalRoot);

  const configPath = path.join(internalRoot, 'config.json');
  const daemonConfig = await readDaemonConfig(configPath);

  let cli: ParsedDaemonCliArgs;
  try {
    cli = parseDaemonCliArgs(process.argv.slice(2), process.env, {
      host: daemonConfig.host,
      port: daemonConfig.port,
    });
  } catch (err) {
    console.error(`[daemon] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
    return;
  }

  const bindCheck = validateBindHost(cli.host, cli.allowNonLoopback);
  if (!bindCheck.ok) {
    console.error(`[daemon] ${bindCheck.error}`);
    process.exit(1);
    return;
  }
  if (bindCheck.warning) {
    console.error(bindCheck.warning);
  }

  const envWebhookPort = process.env.SINGULARITY_WEBHOOK_PORT
    ? Number(process.env.SINGULARITY_WEBHOOK_PORT)
    : undefined;
  const dbPath = process.env.SINGULARITY_HOME
    ? path.join(internalRoot, 'singularity.db')
    : path.resolve(expandHomePath(daemonConfig.storage.sqlite.path));
  const tokenPath = path.join(internalRoot, 'daemon.token');

  const storage = createSqliteStorageProvider({ dbPath });
  await storage.migrate();

  const workspace = await storage.repos.workspaces.getDefault();

  const token = ensureLocalDaemonToken(tokenPath);
  const auth = new LocalTokenAuthStrategy(token, async () => {
    const ws = await storage.repos.workspaces.getDefault();
    return ws?.id ?? 'default';
  });

  let buildMtimeMs: number | undefined;
  try {
    buildMtimeMs = Math.floor(fs.statSync(fileURLToPath(import.meta.url)).mtimeMs);
  } catch {
    buildMtimeMs = undefined;
  }

  let shuttingDown = false;
  let daemonRef: Awaited<ReturnType<typeof startDaemonServer>> | null = null;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[daemon] Received ${signal}, shutting down cleanly...`);
    if (daemonRef) {
      await daemonRef.close();
    }
    await storage.close();
    process.exit(0);
  };

  const { daemon, recovery } = await bootDaemonRuntime({
    storage,
    workspace,
    onPrepared: (prepared) => {
      daemonRef = prepared;
    },
    server: {
      host: cli.host,
      port: cli.port,
      ...(cli.webDir !== undefined ? { webDir: cli.webDir } : {}),
      webhookPort: envWebhookPort ?? workspace?.settings.webhookPort ?? 43020,
      buildMtimeMs,
      onShutdown: () => shutdown('HTTP_SHUTDOWN'),
      storage,
      auth,
      appInternalRoot: internalRoot,
    },
  });
  daemonRef = daemon;

  if (recovery) {
    if (recovery.interruptedMessages > 0) {
      console.log(
        `[daemon] Marked ${recovery.interruptedMessages} interrupted in-flight turn(s) on boot.`,
      );
    }
    if (recovery.parkedSessions > 0) {
      console.log(`[daemon] Parked ${recovery.parkedSessions} prior warm session(s) on boot.`);
    }
    if (recovery.interruptedRoutineRuns > 0) {
      console.log(
        `[daemon] Marked ${recovery.interruptedRoutineRuns} interrupted routine run(s) on boot.`,
      );
    }
    if (recovery.expiredApprovals > 0) {
      console.log(
        `[daemon] Expired ${recovery.expiredApprovals} orphaned pending approval(s) on boot.`,
      );
    }
  }

  console.log(`[daemon] Singularity control plane listening at ${daemon.url}`);
  if (daemon.webhookUrl) {
    console.log(`[daemon] Singularity isolated webhook receiver listening at ${daemon.webhookUrl}`);
  }

  const isTTY = Boolean(process.stdout.isTTY);
  if (shouldMintBootstrapCode({ open: cli.open, isTTY })) {
    const code = daemon.bootstrapCodes.mint();
    const displayHost = formatDisplayHost(cli.host);
    const signInUrl = `http://${displayHost}:${daemon.port}/#code=${code}`;
    if (isTTY) {
      console.log(`[daemon] Open Singularity UI: ${signInUrl}`);
    }
    if (cli.open) {
      openBrowserUrl(signInUrl);
    }
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

const isMainModule = (() => {
  try {
    const argvPath = process.argv[1];
    if (!argvPath) return false;
    return fs.realpathSync(argvPath) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMainModule) {
  void main();
}
