import os from 'node:os';
import path from 'node:path';
import {
  createSqliteStorageProvider,
  initAppInternalDirectory,
} from '@singularity/storage';
import { ensureLocalDaemonToken, LocalTokenAuthStrategy } from './auth.js';
import { startDaemonServer } from './server.js';

async function main(): Promise<void> {
  const internalRoot =
    process.env.SINGULARITY_HOME ?? path.join(os.homedir(), '.singularity');
  await initAppInternalDirectory(internalRoot);

  const port = Number(process.env.SINGULARITY_PORT ?? '43010');
  const envWebhookPort = process.env.SINGULARITY_WEBHOOK_PORT
    ? Number(process.env.SINGULARITY_WEBHOOK_PORT)
    : undefined;
  const dbPath = path.join(internalRoot, 'singularity.db');
  const tokenPath = path.join(internalRoot, 'daemon.token');

  const storage = createSqliteStorageProvider({ dbPath });
  await storage.migrate();

  const workspace = await storage.repos.workspaces.getDefault();
  if (workspace) {
    const recovered = await storage.repos.messages.markInFlightInterrupted(workspace.id);
    if (recovered > 0) {
      console.log(`[daemon] Marked ${recovered} interrupted in-flight turn(s) on boot.`);
    }
    const parkedSessions = await storage.repos.sessions.markAllParked(workspace.id);
    if (parkedSessions > 0) {
      console.log(`[daemon] Parked ${parkedSessions} prior warm session(s) on boot.`);
    }
    const interruptedRuns = await storage.repos.routines.markRunningRunsInterrupted(
      workspace.id,
    );
    if (interruptedRuns > 0) {
      console.log(`[daemon] Marked ${interruptedRuns} interrupted routine run(s) on boot.`);
    }
  }

  const token = ensureLocalDaemonToken(tokenPath);
  const auth = new LocalTokenAuthStrategy(token, async () => {
    const ws = await storage.repos.workspaces.getDefault();
    return ws?.id ?? 'default';
  });

  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port,
    webhookPort: envWebhookPort ?? workspace?.settings.webhookPort ?? 43020,
    storage,
    auth,
    appInternalRoot: internalRoot,
  });

  if (workspace) {
    await daemon.pluginManager.initialize(workspace.id);
    const expiredApprovals = await daemon.approvalGate.expireOrphanedPending(workspace.id);
    if (expiredApprovals > 0) {
      console.log(
        `[daemon] Expired ${expiredApprovals} orphaned pending approval(s) on boot.`,
      );
    }
    await daemon.serviceManager.initialize(workspace.id);
    await daemon.routineScheduler.initialize(workspace.id);
  }

  console.log(`[daemon] Singularity control plane listening at ${daemon.url}`);
  if (daemon.webhookUrl) {
    console.log(`[daemon] Singularity isolated webhook receiver listening at ${daemon.webhookUrl}`);
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[daemon] Received ${signal}, shutting down cleanly...`);
    await daemon.close();
    await storage.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void main();
