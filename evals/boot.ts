import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  Bot,
  Conversation,
  ProviderProfile,
  Workspace,
} from '../packages/contracts/src/index.ts';
import { createSqliteStorageProvider, type StorageProvider } from '../packages/storage/src/index.ts';
import {
  ensureLocalDaemonToken,
  LocalTokenAuthStrategy,
} from '../apps/daemon/src/auth.ts';
import { startDaemonServer, type RunningDaemon } from '../apps/daemon/src/server.ts';
import { BOT_SLUG } from './types.ts';
import { connectWs } from './ws.ts';
import type { WsEventEnvelope } from '../packages/contracts/src/index.ts';

export interface LiveDaemon {
  tmpDir: string;
  workspaceRoot: string;
  appInternalRoot: string;
  token: string;
  storage: StorageProvider;
  daemon: RunningDaemon;
  ws: WebSocket;
  events: WsEventEnvelope[];
  headers: Record<string, string>;
  workspace: Workspace;
  profile: ProviderProfile;
  bot: Bot;
  directChat: Conversation;
}

async function api<T>(
  daemonUrl: string,
  headers: Record<string, string>,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const response = await fetch(`${daemonUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await response.json()) as T;
  return { status: response.status, data };
}

export async function bootLiveDaemon(driverId: string): Promise<LiveDaemon> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-scorecard-'));
  const workspaceRoot = path.join(tmpDir, 'workspace');
  const appInternalRoot = path.join(tmpDir, 'internal');
  await fs.mkdir(workspaceRoot, { recursive: true });
  await fs.mkdir(appInternalRoot, { recursive: true });

  const storage = createSqliteStorageProvider({
    dbPath: path.join(appInternalRoot, 'scorecard.db'),
  });
  await storage.migrate();

  const token = ensureLocalDaemonToken(path.join(appInternalRoot, 'daemon.token'));
  const auth = new LocalTokenAuthStrategy(token, async () => {
    const workspace = await storage.repos.workspaces.getDefault();
    return workspace?.id ?? 'default';
  });

  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    webhookPort: 0,
    startWebhookListener: false,
    storage,
    auth,
    secretStoreBackend: 'memory',
    appInternalRoot,
  });

  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  const init = await api<Workspace>(daemon.url, headers, 'POST', '/api/v1/system/initialize', {
    name: 'Scorecard Workspace',
    rootPath: workspaceRoot,
  });
  if (init.status !== 200) {
    throw new Error(`Workspace initialize failed (${init.status}): ${JSON.stringify(init.data)}`);
  }

  const profileRes = await api<ProviderProfile>(
    daemon.url,
    headers,
    'POST',
    '/api/v1/providers/profiles',
    { driverId, name: 'Scorecard Profile' },
  );
  if (profileRes.status !== 201) {
    throw new Error(
      `Provider Profile create failed (${profileRes.status}): ${JSON.stringify(profileRes.data)}`,
    );
  }

  const botRes = await api<Bot>(daemon.url, headers, 'POST', '/api/v1/bots', {
    slug: BOT_SLUG,
    name: 'Scorecard',
    avatar: { kind: 'emoji', value: '📋' },
    defaultProviderProfileId: profileRes.data.id,
    autonomyPolicy: { mode: 'full_auto', rules: [] },
  });
  if (botRes.status !== 201) {
    throw new Error(`Bot create failed (${botRes.status}): ${JSON.stringify(botRes.data)}`);
  }

  const chatRes = await api<Conversation>(daemon.url, headers, 'POST', '/api/v1/conversations', {
    kind: 'direct_chat',
    botId: botRes.data.id,
  });
  if (chatRes.status !== 201 && chatRes.status !== 200) {
    throw new Error(
      `Direct Chat create failed (${chatRes.status}): ${JSON.stringify(chatRes.data)}`,
    );
  }

  const wsUrl = `${daemon.url.replace('http://', 'ws://')}/api/v1/ws?token=${token}`;
  const { ws, events } = await connectWs(wsUrl);

  return {
    tmpDir,
    workspaceRoot,
    appInternalRoot,
    token,
    storage,
    daemon,
    ws,
    events,
    headers,
    workspace: init.data,
    profile: profileRes.data,
    bot: botRes.data,
    directChat: chatRes.data,
  };
}

export async function closeLiveDaemon(live: LiveDaemon | null): Promise<void> {
  if (!live) return;
  try {
    live.ws.close();
  } catch {
    // Socket may already be closed.
  }
  await live.daemon.close();
  await live.storage.close();
  await fs.rm(live.tmpDir, { recursive: true, force: true });
}

export async function liveApi<T>(
  live: LiveDaemon,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  return api<T>(live.daemon.url, live.headers, method, urlPath, body);
}
