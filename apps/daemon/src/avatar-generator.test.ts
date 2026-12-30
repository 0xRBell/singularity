import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NoopIsolator, type ProviderDriver, type SpawnSessionParams } from '@singularity/acp';
import { WorkspaceSettingsSchema } from '@singularity/contracts';
import { InMemorySecretStore } from '@singularity/plugins';
import { createSqliteStorageProvider } from '@singularity/storage';
import { LocalTokenAuthStrategy } from './auth.js';
import {
  detectRasterMime,
  generateBotAvatar,
  generateProceduralAvatarSvg,
  sanitizeGeneratedSvg,
} from './avatar-generator.js';
import { createDaemonApp } from './server.js';

const TINY_PNG_BUFFER = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('avatar-generator', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function createTestStorage() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-avatar-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    const storage = await createSqliteStorageProvider({ dbPath });
    await storage.migrate();
    const now = new Date().toISOString();
    await storage.repos.workspaces.upsert({
      id: 'ws_default',
      name: 'Test Workspace',
      rootPath: path.join(dir, 'workspace'),
      baseSystemPrompt: '',
      isolationGlobalEnabled: false,
      maxAutonomousHops: 6,
      settings: WorkspaceSettingsSchema.parse({}),
      initialized: true,
      createdAt: now,
      updatedAt: now,
    });
    return { dir, storage };
  }

  it('sanitizes untrusted SVG output by stripping scripts, events, and external refs', () => {
    const dirty = [
      '```svg',
      '<svg width="256" height="256" onload="alert(1)">',
      '<defs><linearGradient id="g1"><stop offset="0%" stop-color="#111"/></linearGradient></defs>',
      '<script>alert("xss")</script>',
      '<foreignObject><div>bad</div></foreignObject>',
      '<rect width="256" height="256" fill="url(#g1)" onclick="steal()" />',
      '<image href="https://evil.example/track.png" width="10" height="10" />',
      '<circle cx="128" cy="128" r="40" fill="url(https://evil.example/x)" />',
      '<use href="#g1" />',
      '</svg>',
      '```',
    ].join('\n');

    const clean = sanitizeGeneratedSvg(dirty);
    expect(clean).not.toBeNull();
    expect(clean).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(clean).toContain('viewBox="0 0 256 256"');
    expect(clean).toContain('fill="url(#g1)"');
    expect(clean).toContain('href="#g1"');
    expect(clean).not.toContain('<script');
    expect(clean).not.toContain('foreignObject');
    expect(clean).not.toContain('onload');
    expect(clean).not.toContain('onclick');
    expect(clean).not.toContain('https://evil.example');
  });

  it('detects raster image magic bytes accurately', () => {
    expect(detectRasterMime(TINY_PNG_BUFFER)).toBe('image/png');
    expect(detectRasterMime(Buffer.from('not an image at all'))).toBeNull();
  });

  it('generates procedural local SVG avatars across all styles', () => {
    for (const style of ['illustrated', 'mascot', 'minimalist', 'photorealistic'] as const) {
      const svg = generateProceduralAvatarSvg('cobalt architect owl', style, 'Architect', 'seed1');
      expect(svg.startsWith('<svg ')).toBe(true);
      expect(svg.endsWith('</svg>')).toBe(true);
      expect(sanitizeGeneratedSvg(svg)).not.toBeNull();
    }
  });

  it('uses OPENAI_API_KEY from SecretStore when configured', async () => {
    const { storage } = await createTestStorage();
    try {
      const secrets = new InMemorySecretStore();
      await secrets.set('OPENAI_API_KEY', 'sk-test-secret-123');

      let capturedAuth = '';
      const fakeFetch: typeof fetch = async (_url, init) => {
        const headers = new Headers(init?.headers);
        capturedAuth = headers.get('authorization') ?? '';
        return new Response(
          JSON.stringify({
            data: [{ b64_json: TINY_PNG_BUFFER.toString('base64') }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      const result = await generateBotAvatar(
        'ws_default',
        { prompt: 'minimalist brass owl', style: 'illustrated', botName: 'Researcher' },
        {
          storage,
          fetchImpl: fakeFetch,
          getSecretStore: () => secrets,
        },
      );

      expect(capturedAuth).toBe('Bearer sk-test-secret-123');
      expect(result.engine).toBe('OpenAI Images');
      expect(result.avatar.kind).toBe('image');
      expect(result.avatar.value.startsWith('data:image/png;base64,')).toBe(true);
    } finally {
      await storage.close();
    }
  });

  it('falls back to connected ACP provider SVG or generated file when no image API key exists', async () => {
    const { storage } = await createTestStorage();
    try {
      const now = new Date().toISOString();
      const profile = await storage.repos.providerProfiles.upsert({
        id: 'prof_acp',
        workspaceId: 'ws_default',
        driverId: 'mock-acp',
        name: 'Mock ACP',
        commandOverride: null,
        args: [],
        defaultModel: null,
        envSecretRefs: {},
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'none',
          supportsMcpStdio: true,
          supportsMcpHttp: false,
          supportsMultimodal: false,
          supportsModelSelection: false,
          supportsPermissionRequests: true,
        },
        authStatus: 'authenticated',
        createdAt: now,
        updatedAt: now,
      });

      const mockSvgDriver: ProviderDriver = {
        id: 'mock-acp',
        displayName: 'Mock ACP',
        transport: 'acp-stdio',
        detectInstallation: async () => ({ driverId: 'mock-acp', installed: true }),
        checkAuth: async () => 'authenticated',
        buildAuthFlow: () => ({ kind: 'acp-authenticate' }),
        spawnSession: async (params: SpawnSessionParams) => ({
          acpSessionId: 'sess_1',
          capabilities: profile.capabilities,
          prompt: async () => {
            params.onEvent?.({
              type: 'message.delta',
              turnId: 'turn_avatar_1',
              delta:
                '<svg viewBox="0 0 256 256"><rect width="256" height="256" fill="#222"/><circle cx="128" cy="128" r="64" fill="#f5a623"/></svg>',
            });
          },
          cancel: async () => {},
          close: async () => {},
        }),
        resumeSession: async () => {
          throw new Error('not implemented');
        },
      };

      const res = await generateBotAvatar(
        'ws_default',
        { prompt: 'amber geometric sun', style: 'minimalist', providerProfileId: profile.id },
        {
          storage,
          isolator: new NoopIsolator(),
          runtime: {
            listDrivers: () => [mockSvgDriver],
            getDriver: (id) => (id === 'mock-acp' ? mockSvgDriver : undefined),
          },
          getSecretStore: () => new InMemorySecretStore(),
        },
      );

      expect(res.engine).toBe('Mock ACP');
      expect(res.avatar.value.startsWith('data:image/svg+xml;base64,')).toBe(true);

      // Also verify file output inside scratch directory takes precedence
      const mockFileDriver: ProviderDriver = {
        ...mockSvgDriver,
        spawnSession: async (params: SpawnSessionParams) => ({
          acpSessionId: 'sess_2',
          capabilities: profile.capabilities,
          prompt: async () => {
            await fs.writeFile(path.join(params.cwd, 'avatar.png'), TINY_PNG_BUFFER);
          },
          cancel: async () => {},
          close: async () => {},
        }),
      };

      const fileRes = await generateBotAvatar(
        'ws_default',
        { prompt: 'studio portrait', style: 'photorealistic', providerProfileId: profile.id },
        {
          storage,
          isolator: new NoopIsolator(),
          runtime: {
            listDrivers: () => [mockFileDriver],
            getDriver: (id) => (id === 'mock-acp' ? mockFileDriver : undefined),
          },
          getSecretStore: () => new InMemorySecretStore(),
        },
      );

      expect(fileRes.engine).toBe('Mock ACP');
      expect(fileRes.avatar.value.startsWith('data:image/png;base64,')).toBe(true);
    } finally {
      await storage.close();
    }
  });

  it('serves POST /api/v1/bots/generate-avatar and persists Horizon & image avatars on Bots', async () => {
    const { dir, storage } = await createTestStorage();
    const prevKeys = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
      XAI_API_KEY: process.env.XAI_API_KEY,
    };
    delete process.env.OPENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.XAI_API_KEY;

    try {
      const now = new Date().toISOString();
      const profile = await storage.repos.providerProfiles.upsert({
        id: 'prof_1',
        workspaceId: 'ws_default',
        driverId: 'agy',
        name: 'Antigravity',
        commandOverride: null,
        args: [],
        defaultModel: null,
        envSecretRefs: {},
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'none',
          supportsMcpStdio: true,
          supportsMcpHttp: false,
          supportsMultimodal: false,
          supportsModelSelection: false,
          supportsPermissionRequests: true,
        },
        authStatus: 'unknown',
        createdAt: now,
        updatedAt: now,
      });

      const app = createDaemonApp({
        port: 0,
        storage,
        auth: new LocalTokenAuthStrategy('test-token'),
        appInternalRoot: path.join(dir, 'internal'),
        secretStore: new InMemorySecretStore(),
        runtime: {
          listDrivers: () => [],
          getDriver: () => undefined,
        },
      });

      const headers = {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      };

      // Generate avatar (local fallback when no keys or active runtime driver)
      const genRes = await app.request('/api/v1/bots/generate-avatar', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          prompt: 'friendly cobalt engineer bot',
          style: 'mascot',
          botName: 'Architect',
        }),
      });
      expect(genRes.status).toBe(200);
      const genBody = (await genRes.json()) as {
        avatar: { kind: string; value: string };
        engine: string;
      };
      expect(genBody.avatar.kind).toBe('image');
      expect(genBody.avatar.value.startsWith('data:image/svg+xml;base64,')).toBe(true);
      expect(genBody.engine).toBe('Local Generator');

      // Create bot with Horizon mascot variation
      const createRes = await app.request('/api/v1/bots', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          slug: 'architect',
          name: 'Architect',
          avatar: { kind: 'horizon', value: 'cobalt' },
          defaultProviderProfileId: profile.id,
        }),
      });
      expect(createRes.status).toBe(201);
      const bot = (await createRes.json()) as {
        id: string;
        avatar: { kind: string; value: string };
      };
      expect(bot.avatar).toEqual({ kind: 'horizon', value: 'cobalt' });

      // Update bot with generated image avatar
      const patchRes = await app.request(`/api/v1/bots/${bot.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ avatar: genBody.avatar }),
      });
      expect(patchRes.status).toBe(200);
      const updated = (await patchRes.json()) as { avatar: { kind: string; value: string } };
      expect(updated.avatar).toEqual(genBody.avatar);

      // Reject unsafe image URL
      const badRes = await app.request(`/api/v1/bots/${bot.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ avatar: { kind: 'image', value: 'javascript:alert(1)' } }),
      });
      expect(badRes.status).toBe(400);
    } finally {
      if (prevKeys.OPENAI_API_KEY !== undefined)
        process.env.OPENAI_API_KEY = prevKeys.OPENAI_API_KEY;
      if (prevKeys.GEMINI_API_KEY !== undefined)
        process.env.GEMINI_API_KEY = prevKeys.GEMINI_API_KEY;
      if (prevKeys.GOOGLE_API_KEY !== undefined)
        process.env.GOOGLE_API_KEY = prevKeys.GOOGLE_API_KEY;
      if (prevKeys.XAI_API_KEY !== undefined) process.env.XAI_API_KEY = prevKeys.XAI_API_KEY;
      await storage.close();
    }
  });
});
