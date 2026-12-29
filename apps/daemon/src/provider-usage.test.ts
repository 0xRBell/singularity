import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProviderQuota, ProviderUsageDashboard } from '@singularity/contracts';
import type { DetectionResult, ProviderDriver } from '@singularity/acp';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { LocalTokenAuthStrategy } from './auth.js';
import type { ProviderRuntimeAdapter } from './routes/providers.js';
import { createDaemonApp } from './server.js';

function createQuotaDriver(opts: {
  id: string;
  fetchQuota?: ProviderDriver['fetchQuota'];
}): ProviderDriver {
  return {
    id: opts.id,
    displayName: opts.id,
    transport: 'acp-stdio',
    async detectInstallation(): Promise<DetectionResult> {
      return { driverId: opts.id, installed: true };
    },
    async checkAuth() {
      return 'authenticated';
    },
    buildAuthFlow() {
      return { kind: 'acp-authenticate' };
    },
    async spawnSession() {
      throw new Error('spawnSession is unused in quota tests');
    },
    async resumeSession() {
      throw new Error('resumeSession is unused in quota tests');
    },
    ...(opts.fetchQuota ? { fetchQuota: opts.fetchQuota } : {}),
  };
}

function createRuntime(...drivers: ProviderDriver[]): ProviderRuntimeAdapter {
  return {
    listDrivers: () => drivers,
    getDriver: (id) => drivers.find((driver) => driver.id === id),
  };
}

describe('provider usage API', () => {
  let tempDir: string;
  let storage: StorageProvider;
  const token = 'usage-test-token';
  const now = '2026-12-28T17:00:00.000Z';

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-usage-'));
    storage = createSqliteStorageProvider({ dbPath: path.join(tempDir, 'test.db') });
    await storage.migrate();
  });

  afterEach(async () => {
    await storage.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('returns per-profile series and leaves unconfirmed quota blank', async () => {
    const app = createDaemonApp({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime: createRuntime(createQuotaDriver({ id: 'grok' })),
    });
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const init = await app.request('/api/v1/system/initialize', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Usage', rootPath: path.join(tempDir, 'workspace') }),
    });
    expect(init.status).toBe(200);
    const workspace = (await init.json()) as { id: string };

    await storage.repos.providerProfiles.upsert({
      id: 'prof_usage',
      workspaceId: workspace.id,
      driverId: 'grok',
      name: 'Grok Personal',
      commandOverride: null,
      args: ['agent', 'stdio'],
      defaultModel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: true,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: false,
        supportsModelSelection: true,
        supportsPermissionRequests: true,
      },
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.conversations.upsert({
      id: 'conv_usage',
      workspaceId: workspace.id,
      kind: 'direct_chat',
      title: 'Usage',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.messages.upsert({
      id: 'msg_usage',
      workspaceId: workspace.id,
      conversationId: 'conv_usage',
      actor: { kind: 'bot', id: 'bot_usage' },
      turnId: 'turn_usage',
      providerProfileId: 'prof_usage',
      status: 'completed',
      contentMd: 'ok',
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      usage: { inputTokens: 9, outputTokens: 3, totalTokens: 12 },
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.providerUsage.upsertContext({
      providerProfileId: 'prof_usage',
      workspaceId: workspace.id,
      used: 200,
      size: 1000,
      cost: null,
      updatedAt: now,
    });

    const res = await app.request('/api/v1/providers/usage', { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProviderUsageDashboard;
    expect(body.profiles).toHaveLength(1);
    expect(body.profiles[0]?.series).toEqual([
      {
        messageId: 'msg_usage',
        providerProfileId: 'prof_usage',
        source: 'conversation',
        recordedAt: now,
        usage: { inputTokens: 9, outputTokens: 3, totalTokens: 12 },
      },
    ]);
    expect(body.profiles[0]?.latestContext).toMatchObject({ used: 200, size: 1000 });
    expect(body.profiles[0]?.quota).toEqual({ status: 'unavailable' });
    expect(body.profiles[0]?.quota.creditUsagePercent).toBeUndefined();
    expect(body.profiles[0]?.quota.buckets).toBeUndefined();
  });

  it('omits messages with missing usage and leaves missing quota blank', async () => {
    const app = createDaemonApp({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime: createRuntime(createQuotaDriver({ id: 'agy' })),
    });
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const init = await app.request('/api/v1/system/initialize', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Usage', rootPath: path.join(tempDir, 'workspace') }),
    });
    expect(init.status).toBe(200);
    const workspace = (await init.json()) as { id: string };

    await storage.repos.providerProfiles.upsert({
      id: 'prof_blank',
      workspaceId: workspace.id,
      driverId: 'agy',
      name: 'Antigravity Personal',
      commandOverride: null,
      args: ['acp', '--stdio'],
      defaultModel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: true,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: true,
        supportsModelSelection: true,
        supportsPermissionRequests: true,
      },
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.conversations.upsert({
      id: 'conv_blank',
      workspaceId: workspace.id,
      kind: 'direct_chat',
      title: 'Usage',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.messages.upsert({
      id: 'msg_blank',
      workspaceId: workspace.id,
      conversationId: 'conv_blank',
      actor: { kind: 'bot', id: 'bot_usage' },
      turnId: 'turn_blank',
      providerProfileId: 'prof_blank',
      status: 'completed',
      contentMd: 'no usage reported',
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });

    const res = await app.request('/api/v1/providers/usage', { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProviderUsageDashboard;
    expect(body.profiles).toHaveLength(1);
    expect(body.profiles[0]?.series).toEqual([]);
    expect(body.profiles[0]?.latestContext).toBeNull();
    expect(body.profiles[0]?.quota).toEqual({ status: 'unavailable' });
    expect(body.profiles[0]?.quota.creditUsagePercent).toBeUndefined();
    expect(body.profiles[0]?.quota.prepaidBalance).toBeUndefined();
    expect(body.profiles[0]?.quota.buckets).toBeUndefined();
  });

  it('returns parsed quota from fetchQuota and fails open on probe errors', async () => {
    const grokQuota: ProviderQuota = {
      status: 'available',
      creditUsagePercent: 42.42686890574215,
      currentPeriod: 'weekly',
      subscriptionTier: 'Premium',
      resetAt: '2027-01-01T02:30:17Z',
      payAsYouGo: { mode: 'limited', usedCents: 0, limitCents: 100 },
    };
    let grokCalls = 0;
    const app = createDaemonApp({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime: createRuntime(
        createQuotaDriver({
          id: 'grok',
          fetchQuota: async () => {
            grokCalls += 1;
            return grokQuota;
          },
        }),
        createQuotaDriver({
          id: 'agy',
          fetchQuota: async () => {
            throw new Error('agy usage probe failed');
          },
        }),
      ),
    });
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const init = await app.request('/api/v1/system/initialize', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Usage', rootPath: path.join(tempDir, 'workspace') }),
    });
    expect(init.status).toBe(200);
    const workspace = (await init.json()) as { id: string };

    const grokProfile = {
      workspaceId: workspace.id,
      commandOverride: null,
      args: [] as string[],
      defaultModel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: true,
        supportsSystemPrompt: 'append' as const,
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: false,
        supportsModelSelection: true,
        supportsPermissionRequests: true,
      },
      authStatus: 'authenticated' as const,
      createdAt: now,
      updatedAt: now,
    };
    await storage.repos.providerProfiles.upsert({
      ...grokProfile,
      id: 'prof_grok_quota',
      driverId: 'grok',
      name: 'Grok Personal',
    });
    await storage.repos.providerProfiles.upsert({
      ...grokProfile,
      id: 'prof_agy_quota',
      driverId: 'agy',
      name: 'Antigravity Personal',
    });

    const res = await app.request('/api/v1/providers/usage', { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProviderUsageDashboard;
    const grokPanel = body.profiles.find((panel) => panel.providerProfileId === 'prof_grok_quota');
    const agyPanel = body.profiles.find((panel) => panel.providerProfileId === 'prof_agy_quota');
    expect(grokPanel?.quota).toEqual(grokQuota);
    expect(agyPanel?.quota).toEqual({ status: 'unavailable' });
    expect(grokCalls).toBe(1);

    const cached = await app.request('/api/v1/providers/usage', { headers });
    expect(cached.status).toBe(200);
    expect(grokCalls).toBe(1);

    const refreshed = await app.request('/api/v1/providers/usage?refresh=1', { headers });
    expect(refreshed.status).toBe(200);
    expect(grokCalls).toBe(2);
    const refreshedBody = (await refreshed.json()) as ProviderUsageDashboard;
    expect(
      refreshedBody.profiles.find((panel) => panel.providerProfileId === 'prof_grok_quota')?.quota,
    ).toEqual(grokQuota);
  });
});
