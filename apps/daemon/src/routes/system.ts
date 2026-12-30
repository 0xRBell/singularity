import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import {
  DEFAULT_APP_BASE_PROMPT,
  InitializeWorkspaceInputSchema,
  UpdateWorkspaceSettingsInputSchema,
  WorkspaceSettingsSchema,
  type McpConfigSnippetResponse,
  type SystemHealth,
  type Workspace,
} from '@singularity/contracts';
import {
  expandHomePath,
  initWorkspaceFilesystem,
  type StorageProvider,
} from '@singularity/storage';
import type { WsHub } from '../ws-hub.js';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';

export type StopAllResult =
  | number
  | {
      cancelledCount: number;
      stoppedBotTurns?: number;
      stoppedCodeSessionTurns?: number;
    };

export interface SystemRoutesOptions {
  storage: StorageProvider;
  wsHub?: WsHub;
  version: string;
  startedAt: number;
  buildMtimeMs?: number;
  daemonUrl?: string;
  getDaemonUrl?: () => string;
  onStopAll?: () => Promise<StopAllResult>;
  onSettingsUpdated?: () => Promise<void>;
  onWorkspaceInitialized?: (workspaceId: string) => Promise<void>;
  onShutdown?: () => Promise<void> | void;
}

export function createSystemRoutes(options: SystemRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  router.get('/health', async (c) => {
    const ws = await options.storage.repos.workspaces.getDefault();
    const health: SystemHealth = {
      ok: true,
      version: options.version,
      uptimeSec: Math.floor((Date.now() - options.startedAt) / 1000),
      initialized: Boolean(ws?.initialized),
      workspaceId: ws?.id ?? null,
      storageAdapter: options.storage.kind,
      ...(typeof options.buildMtimeMs === 'number' ? { buildMtimeMs: options.buildMtimeMs } : {}),
    };
    return c.json(health);
  });

  router.post('/initialize', async (c) => {
    const body = await parseJsonBody(c, InitializeWorkspaceInputSchema);
    if (!body.ok) return body.response;

    const ctx = c.get('requestContext');
    const existing = await options.storage.repos.workspaces.getDefault();
    const now = new Date().toISOString();

    const rawRootPath =
      body.data.rootPath ?? existing?.rootPath ?? path.join(os.homedir(), 'Singularity');
    const resolvedRootPath = path.resolve(expandHomePath(rawRootPath));
    await initWorkspaceFilesystem(resolvedRootPath);

    const baseSettings = existing?.settings ?? WorkspaceSettingsSchema.parse({});
    const mergedSettings = WorkspaceSettingsSchema.parse({
      ...baseSettings,
      ...(body.data.keepDaemonOnQuit !== undefined
        ? { keepDaemonOnQuit: body.data.keepDaemonOnQuit }
        : {}),
      ...(body.data.launchAtLogin !== undefined ? { launchAtLogin: body.data.launchAtLogin } : {}),
    });

    const workspace: Workspace = {
      id: existing?.id ?? ctx.workspaceId,
      name: body.data.name ?? existing?.name ?? 'Singularity',
      rootPath: resolvedRootPath,
      baseSystemPrompt:
        body.data.baseSystemPrompt ?? existing?.baseSystemPrompt ?? DEFAULT_APP_BASE_PROMPT,
      maxAutonomousHops: existing?.maxAutonomousHops ?? 6,
      isolationGlobalEnabled: existing?.isolationGlobalEnabled ?? true,
      settings: mergedSettings,
      initialized: true,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    const saved = await options.storage.repos.workspaces.upsert(workspace);
    if (options.onWorkspaceInitialized) {
      await options.onWorkspaceInitialized(saved.id);
    }
    return c.json(saved);
  });

  router.get('/workspace', async (c) => {
    const ws = await options.storage.repos.workspaces.getDefault();
    if (!ws) {
      return c.json({ error: 'Workspace not initialized' }, 404);
    }
    return c.json(ws);
  });

  router.get('/settings', async (c) => {
    const ws = await options.storage.repos.workspaces.getDefault();
    if (!ws) {
      return c.json({ error: 'Workspace not initialized' }, 404);
    }
    return c.json(ws);
  });

  router.patch('/settings', async (c) => {
    const body = await parseJsonBody(c, UpdateWorkspaceSettingsInputSchema);
    if (!body.ok) return body.response;

    const ws = await options.storage.repos.workspaces.getDefault();
    if (!ws) {
      return c.json({ error: 'Workspace not initialized' }, 404);
    }

    let mergedSettings = ws.settings;
    if (body.data.settings) {
      const patch: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(body.data.settings)) {
        if (value !== undefined) {
          patch[key] = value;
        }
      }
      if (body.data.settings.sessionRotation !== undefined) {
        const rotationPatch: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(body.data.settings.sessionRotation)) {
          if (value !== undefined) {
            rotationPatch[key] = value;
          }
        }
        patch.sessionRotation = {
          ...(ws.settings.sessionRotation ?? {}),
          ...rotationPatch,
        };
      }
      mergedSettings = WorkspaceSettingsSchema.parse({
        ...ws.settings,
        ...patch,
      });
    }

    // Never allow storing code_loose as the MCP default autonomy policy when
    // Harness Auto policy is disabled.
    if (
      mergedSettings.mcpAllowAutoPolicy !== true &&
      mergedSettings.mcpDefaultAutonomyPolicy === 'code_loose'
    ) {
      mergedSettings = {
        ...mergedSettings,
        mcpDefaultAutonomyPolicy: 'code_default',
      };
    }

    const updated: Workspace = {
      ...ws,
      name: body.data.name ?? ws.name,
      baseSystemPrompt: body.data.baseSystemPrompt ?? ws.baseSystemPrompt,
      maxAutonomousHops: body.data.maxAutonomousHops ?? ws.maxAutonomousHops,
      isolationGlobalEnabled: body.data.isolationGlobalEnabled ?? ws.isolationGlobalEnabled,
      settings: mergedSettings,
      updatedAt: new Date().toISOString(),
    };

    const saved = await options.storage.repos.workspaces.upsert(updated);
    if (options.onSettingsUpdated) {
      await options.onSettingsUpdated();
    }
    options.wsHub?.broadcast(saved.id, 'workspace.settings_updated', { workspace: saved });
    return c.json(saved);
  });

  router.post('/stop-all', async (c) => {
    if (!options.onStopAll) {
      return c.json({ ok: true, cancelledCount: 0 });
    }
    const res = await options.onStopAll();
    if (typeof res === 'number') {
      return c.json({ ok: true, cancelledCount: res });
    }
    return c.json({
      ok: true,
      cancelledCount: res.cancelledCount,
      ...(res.stoppedBotTurns !== undefined ? { stoppedBotTurns: res.stoppedBotTurns } : {}),
      ...(res.stoppedCodeSessionTurns !== undefined
        ? { stoppedCodeSessionTurns: res.stoppedCodeSessionTurns }
        : {}),
    });
  });

  router.get('/mcp-config', (c) => {
    const ctx = c.get('requestContext');
    if ((ctx.actor.kind as string) !== 'human') {
      return c.json({ error: 'Only human actors may view MCP configuration' }, 403);
    }

    const configuredUrl = (options.getDaemonUrl?.() ?? options.daemonUrl ?? '').replace(/\/+$/, '');
    let daemonUrl = configuredUrl;
    if (!daemonUrl || /:0$/.test(daemonUrl)) {
      try {
        daemonUrl = new URL(c.req.url).origin;
      } catch {
        daemonUrl = 'http://127.0.0.1:43010';
      }
    }
    const mcpUrl = `${daemonUrl}/mcp`;
    const stdioCommand = 'singularity stdio';
    const stdioJsonSnippet = JSON.stringify(
      {
        mcpServers: {
          singularity: {
            command: 'singularity',
            args: ['stdio'],
          },
        },
      },
      null,
      2,
    );
    const codexSnippet = [
      '[mcp_servers.singularity]',
      'command = "singularity"',
      'args = ["stdio"]',
    ].join('\n');
    const streamableHttpSnippet = JSON.stringify(
      {
        mcpServers: {
          singularity: {
            type: 'http',
            url: mcpUrl,
            headers: {
              Authorization: 'Bearer <token from ~/.singularity/daemon.token>',
            },
          },
        },
      },
      null,
      2,
    );

    const response: McpConfigSnippetResponse = {
      daemonUrl,
      mcpUrl,
      stdioCommand,
      snippets: {
        claudeDesktop: stdioJsonSnippet,
        cursor: stdioJsonSnippet,
        codex: codexSnippet,
        streamableHttp: streamableHttpSnippet,
      },
    };
    return c.json(response, 200);
  });

  router.post('/shutdown', (c) => {
    if (!options.onShutdown) {
      return c.json({ ok: false, error: 'Shutdown handler not configured' }, 501);
    }
    const timer = setTimeout(() => {
      void options.onShutdown?.();
    }, 50);
    timer.unref?.();
    return c.json({ ok: true });
  });

  return router;
}
