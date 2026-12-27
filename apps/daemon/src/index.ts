import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSqliteStorageProvider,
  expandHomePath,
  initAppInternalDirectory,
  readDaemonConfig,
} from '@singularity/storage';
import { ensureLocalDaemonToken, LocalTokenAuthStrategy } from './auth.js';
import { runBootCrashRecovery } from './recovery.js';
import { startDaemonServer } from './server.js';

async function main(): Promise<void> {
  const internalRoot =
    process.env.SINGULARITY_HOME ?? path.join(os.homedir(), '.singularity');
  await initAppInternalDirectory(internalRoot);

  const configPath = path.join(internalRoot, 'config.json');
  const daemonConfig = await readDaemonConfig(configPath);

  const port = Number(process.env.SINGULARITY_PORT ?? String(daemonConfig.port));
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

  const daemon = await startDaemonServer({
    host: daemonConfig.host,
    port,
    webhookPort: envWebhookPort ?? workspace?.settings.webhookPort ?? 43020,
    buildMtimeMs,
    onShutdown: () => shutdown('HTTP_SHUTDOWN'),
    storage,
    auth,
    appInternalRoot: internalRoot,
  });
  daemonRef = daemon;

  if (workspace) {
    await daemon.pluginManager.initialize(workspace.id);
    const recovery = await runBootCrashRecovery({
      storage,
      workspaceId: workspace.id,
      approvalGate: daemon.approvalGate,
      codeSessionOrchestrator: daemon.codeSessionOrchestrator,
      botSdlcOrchestrator: daemon.botSdlcOrchestrator,
    });
    if (recovery.interruptedMessages > 0) {
      console.log(
        `[daemon] Marked ${recovery.interruptedMessages} interrupted in-flight turn(s) on boot.`,
      );
    }
    if (recovery.parkedSessions > 0) {
      console.log(
        `[daemon] Parked ${recovery.parkedSessions} prior warm session(s) on boot.`,
      );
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

    await daemon.serviceManager.initialize(workspace.id);
    await daemon.routineScheduler.initialize(workspace.id);
    daemon.agentVacuum.start(workspace.id);
  }

  console.log(`[daemon] Singularity control plane listening at ${daemon.url}`);
  if (daemon.webhookUrl) {
    console.log(`[daemon] Singularity isolated webhook receiver listening at ${daemon.webhookUrl}`);
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void main();
