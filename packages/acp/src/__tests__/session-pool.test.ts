import type { ProviderProfile, SessionPointer } from '@singularity/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { AcpSessionHandle, ProviderDriver, SpawnSessionParams } from '../driver.js';
import { NoopIsolator } from '../isolator.js';
import { makeSessionKey, SessionPool } from '../session-pool.js';

function makeProfile(
  overrides: Partial<ProviderProfile> & { id: string; name: string },
): ProviderProfile {
  const now = new Date().toISOString();
  return {
    workspaceId: 'ws_1',
    driverId: 'mock',
    commandOverride: null,
    args: [],
    defaultModel: null,
    childDefaultModel: null,
    envSecretRefs: {},
    capabilities: {
      supportsLoadSession: true,
      supportsSystemPrompt: 'append',
      supportsMcpStdio: true,
      supportsMcpHttp: true,
      supportsMultimodal: false,
      supportsModelSelection: false,
      supportsPermissionRequests: true,
    },
    authStatus: 'authenticated',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeFakeHandle(sessionId: string): AcpSessionHandle & { closed: boolean } {
  const handle = {
    acpSessionId: sessionId,
    capabilities: {
      supportsLoadSession: true,
      supportsSystemPrompt: 'append' as const,
      supportsMcpStdio: true,
      supportsMcpHttp: true,
      supportsMultimodal: false,
      supportsModelSelection: false,
      supportsPermissionRequests: true,
    },
    closed: false,
    isAlive() {
      return !this.closed;
    },
    async prompt() {},
    async cancel() {},
    async close() {
      this.closed = true;
    },
  };
  return handle;
}

function makeFakeDriver(opts?: { resumeFails?: boolean }): {
  driver: ProviderDriver;
  spawnMock: ReturnType<typeof vi.fn>;
  resumeMock: ReturnType<typeof vi.fn>;
  handles: Array<AcpSessionHandle & { closed: boolean }>;
} {
  let seq = 0;
  const handles: Array<AcpSessionHandle & { closed: boolean }> = [];
  const spawnMock = vi.fn(async () => {
    seq += 1;
    const h = makeFakeHandle(`acp_spawn_${seq}`);
    handles.push(h);
    return h;
  });
  const resumeMock = vi.fn(async (params: { acpSessionId: string }) => {
    if (opts?.resumeFails) {
      throw new Error('session not found on driver');
    }
    const h = makeFakeHandle(params.acpSessionId);
    handles.push(h);
    return h;
  });

  const driver: ProviderDriver = {
    id: 'mock',
    displayName: 'Mock',
    transport: 'acp-stdio',
    detectInstallation: async () => ({ driverId: 'mock', installed: true }),
    checkAuth: async () => 'authenticated',
    buildAuthFlow: () => ({ kind: 'pty-command', command: 'mock', args: [] }),
    spawnSession: spawnMock,
    resumeSession: resumeMock,
  };

  return { driver, spawnMock, resumeMock, handles };
}

function buildDummySpawn(profile: ProviderProfile): SpawnSessionParams {
  return {
    profile,
    botId: 'bot_1',
    cwd: '/tmp',
    mcpServers: [],
    isolator: new NoopIsolator(),
    env: {},
  };
}

describe('SessionPool lifecycle, idle reaping & lazy session/load rehydration', () => {
  it('reuses warm sessions and reaps idle sessions after TTL while skipping busy ones', async () => {
    let clock = 1_000;
    const parkedKeys: string[] = [];
    const pool = new SessionPool({
      idleTtlMs: 15 * 60 * 1000,
      now: () => clock,
      onPark: (entry) => {
        parkedKeys.push(entry.key);
      },
    });

    const profile = makeProfile({ id: 'prof_a', name: 'Profile A' });
    const { driver, spawnMock, handles } = makeFakeDriver();

    const first = await pool.acquire({
      workspaceId: 'ws_1',
      botId: 'bot_1',
      contextType: 'channel',
      contextId: 'conv_1',
      profile,
      driver,
      buildSpawnParams: () => buildDummySpawn(profile),
      onEvent: () => {},
      onPermissionRequest: async () => ({ decision: 'deny' }),
    });
    expect(first.reused).toBe(false);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // Warm reuse
    clock += 1000;
    const second = await pool.acquire({
      workspaceId: 'ws_1',
      botId: 'bot_1',
      contextType: 'channel',
      contextId: 'conv_1',
      profile,
      driver,
      buildSpawnParams: () => buildDummySpawn(profile),
      onEvent: () => {},
      onPermissionRequest: async () => ({ decision: 'deny' }),
    });
    expect(second.reused).toBe(true);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // Busy session must NOT be reaped even if TTL elapsed
    clock += 20 * 60 * 1000;
    const reapedWhileBusy = await pool.reapIdle();
    expect(reapedWhileBusy).toHaveLength(0);
    expect(pool.size).toBe(1);

    // Mark idle -> advance TTL -> reaped and parked cleanly
    pool.markIdle(first.key);
    clock += 15 * 60 * 1000;
    const reaped = await pool.reapIdle();
    expect(reaped).toHaveLength(1);
    expect(reaped[0]?.acpSessionId).toBe('acp_spawn_1');
    expect(parkedKeys).toEqual([makeSessionKey('ws_1', 'bot_1', 'channel', 'conv_1')]);
    expect(handles[0]?.closed).toBe(true);
    expect(pool.size).toBe(0);
  });

  it('rehydrates parked sessions via lazy session/load and falls back to handoff if session/load fails', async () => {
    const profile = makeProfile({ id: 'prof_a', name: 'Profile A' });
    const pointer: SessionPointer = {
      id: 'sess_1',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      contextType: 'direct_chat',
      contextId: 'conv_1',
      providerProfileId: 'prof_a',
      acpSessionId: 'acp_saved_42',
      state: 'parked',
      lastActiveAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };

    // Case 1: session/load succeeds
    const poolOk = new SessionPool();
    const okDriver = makeFakeDriver({ resumeFails: false });
    const loaded = await poolOk.acquire({
      workspaceId: 'ws_1',
      botId: 'bot_1',
      contextType: 'direct_chat',
      contextId: 'conv_1',
      profile,
      driver: okDriver.driver,
      existingPointer: pointer,
      buildSpawnParams: () => buildDummySpawn(profile),
      onEvent: () => {},
      onPermissionRequest: async () => ({ decision: 'deny' }),
    });
    expect(loaded.rehydrated).toBe(true);
    expect(loaded.needsHandoffContext).toBe(false);
    expect(loaded.handle.acpSessionId).toBe('acp_saved_42');
    expect(okDriver.resumeMock).toHaveBeenCalledTimes(1);
    expect(okDriver.spawnMock).toHaveBeenCalledTimes(0);

    // Case 2: session/load fails -> seamless fallback to spawnSession + needsHandoffContext
    const poolFallback = new SessionPool();
    const failDriver = makeFakeDriver({ resumeFails: true });
    const fellBack = await poolFallback.acquire({
      workspaceId: 'ws_1',
      botId: 'bot_1',
      contextType: 'direct_chat',
      contextId: 'conv_1',
      profile,
      driver: failDriver.driver,
      existingPointer: pointer,
      buildSpawnParams: () => buildDummySpawn(profile),
      onEvent: () => {},
      onPermissionRequest: async () => ({ decision: 'deny' }),
    });
    expect(fellBack.rehydrated).toBe(false);
    expect(fellBack.needsHandoffContext).toBe(true);
    expect(failDriver.resumeMock).toHaveBeenCalledTimes(1);
    expect(failDriver.spawnMock).toHaveBeenCalledTimes(1);
  });

  it('closes old warm session and flags Session Handoff when switching Provider Profiles', async () => {
    const pool = new SessionPool();
    const profA = makeProfile({ id: 'prof_a', name: 'Antigravity' });
    const profB = makeProfile({ id: 'prof_b', name: 'Claude Work' });
    const { driver, handles } = makeFakeDriver();

    const first = await pool.acquire({
      workspaceId: 'ws_1',
      botId: 'bot_1',
      contextType: 'thread',
      contextId: 'thread_1',
      profile: profA,
      driver,
      buildSpawnParams: () => buildDummySpawn(profA),
      onEvent: () => {},
      onPermissionRequest: async () => ({ decision: 'deny' }),
    });
    pool.markIdle(first.key);

    const switched = await pool.acquire({
      workspaceId: 'ws_1',
      botId: 'bot_1',
      contextType: 'thread',
      contextId: 'thread_1',
      profile: profB,
      driver,
      buildSpawnParams: () => buildDummySpawn(profB),
      onEvent: () => {},
      onPermissionRequest: async () => ({ decision: 'deny' }),
    });

    expect(handles[0]?.closed).toBe(true);
    expect(switched.needsHandoffContext).toBe(true);
    expect(switched.handoffFromProfileId).toBe('prof_a');
    expect(switched.handoffFromProfileName).toBe('Antigravity');
    expect(switched.entry.providerProfileId).toBe('prof_b');
  });
});
