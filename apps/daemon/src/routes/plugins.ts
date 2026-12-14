import { Hono } from 'hono';
import {
  CreateMcpServerInputSchema,
  FetchPluginCatalogInputSchema,
  ImportMcpJsonInputSchema,
  InstallPluginInputSchema,
  PluginPreviewInputSchema,
  PutSecretInputSchema,
  UpdateMcpServerInputSchema,
  UpdatePluginInputSchema,
  UpdateRulesDocumentInputSchema,
} from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import {
  CapabilityReviewRequiredError,
  type PluginManager,
} from '../plugin-manager.js';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';

export interface PluginRoutesOptions {
  storage: StorageProvider;
  pluginManager: PluginManager;
}

async function resolveWorkspaceId(
  storage: StorageProvider,
  ctxWorkspaceId: string,
): Promise<string> {
  const ws = await storage.repos.workspaces.getDefault();
  return ws?.id ?? ctxWorkspaceId;
}

export function createPluginRoutes(options: PluginRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  router.get('/', async (c) => {
    const workspaceId = await resolveWorkspaceId(
      options.storage,
      c.get('requestContext').workspaceId,
    );
    const plugins = await options.pluginManager.listPlugins(workspaceId);
    return c.json({ plugins });
  });

  router.post('/catalog', async (c) => {
    const body = await parseJsonBody(c, FetchPluginCatalogInputSchema);
    if (!body.ok) return body.response;

    try {
      const catalog = await options.pluginManager.fetchCatalog(body.data.sourceUri);
      return c.json({ catalog });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'Failed to load plugin catalog' },
        400,
      );
    }
  });

  router.post('/preview', async (c) => {
    const body = await parseJsonBody(c, PluginPreviewInputSchema);
    if (!body.ok) return body.response;

    const workspaceId = await resolveWorkspaceId(
      options.storage,
      c.get('requestContext').workspaceId,
    );
    try {
      const review = await options.pluginManager.previewPlugin(workspaceId, body.data);
      return c.json({ review });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'Failed to inspect plugin' },
        400,
      );
    }
  });

  router.post('/install', async (c) => {
    const body = await parseJsonBody(c, InstallPluginInputSchema);
    if (!body.ok) return body.response;

    const reqCtx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(options.storage, reqCtx.workspaceId);

    try {
      const result = await options.pluginManager.installPlugin(
        workspaceId,
        body.data,
        reqCtx.actor,
      );
      return c.json(result, 201);
    } catch (err) {
      if (err instanceof CapabilityReviewRequiredError) {
        return c.json(
          {
            error: err.message,
            code: err.code,
            review: err.review,
          },
          428,
        );
      }
      return c.json(
        { error: err instanceof Error ? err.message : 'Failed to install plugin' },
        400,
      );
    }
  });

  router.patch('/:id', async (c) => {
    const body = await parseJsonBody(c, UpdatePluginInputSchema);
    if (!body.ok) return body.response;

    const reqCtx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(options.storage, reqCtx.workspaceId);
    if (body.data.enabled === undefined) {
      const existing = await options.storage.repos.plugins.getPluginById(c.req.param('id'));
      if (!existing || existing.workspaceId !== workspaceId) {
        return c.json({ error: 'Plugin not found' }, 404);
      }
      return c.json({ plugin: existing });
    }

    const updated = await options.pluginManager.updatePluginEnabled(
      workspaceId,
      c.req.param('id'),
      body.data.enabled,
      reqCtx.actor,
    );
    if (!updated) {
      return c.json({ error: 'Plugin not found' }, 404);
    }
    return c.json({ plugin: updated });
  });

  router.post('/:id/update', async (c) => {
    const reqCtx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(options.storage, reqCtx.workspaceId);

    try {
      const result = await options.pluginManager.updateInstalledPlugin(
        workspaceId,
        c.req.param('id'),
        reqCtx.actor,
      );
      if (!result) {
        return c.json({ error: 'Plugin not found' }, 404);
      }
      return c.json(result);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'Failed to update plugin' },
        400,
      );
    }
  });

  router.delete('/:id', async (c) => {
    const reqCtx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(options.storage, reqCtx.workspaceId);

    const removed = await options.pluginManager.uninstallPlugin(
      workspaceId,
      c.req.param('id'),
      reqCtx.actor,
    );
    if (!removed) {
      return c.json({ error: 'Plugin not found' }, 404);
    }
    return c.json({ ok: true });
  });

  return router;
}

export function createMcpServerRoutes(options: PluginRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  router.get('/', async (c) => {
    const workspaceId = await resolveWorkspaceId(
      options.storage,
      c.get('requestContext').workspaceId,
    );
    const mcpServers = await options.pluginManager.listMcpServers(workspaceId);
    return c.json({ mcpServers });
  });

  router.post('/', async (c) => {
    const body = await parseJsonBody(c, CreateMcpServerInputSchema);
    if (!body.ok) return body.response;

    const reqCtx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(options.storage, reqCtx.workspaceId);

    const mcpServer = await options.pluginManager.createMcpServer(
      workspaceId,
      body.data,
      reqCtx.actor,
    );
    return c.json({ mcpServer }, 201);
  });

  router.post('/import', async (c) => {
    const body = await parseJsonBody(c, ImportMcpJsonInputSchema);
    if (!body.ok) return body.response;

    const reqCtx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(options.storage, reqCtx.workspaceId);

    try {
      const imported = await options.pluginManager.importMcpJson(
        workspaceId,
        body.data,
        reqCtx.actor,
      );
      return c.json({ imported }, 201);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'Failed to import MCP JSON' },
        400,
      );
    }
  });

  router.patch('/:id', async (c) => {
    const body = await parseJsonBody(c, UpdateMcpServerInputSchema);
    if (!body.ok) return body.response;

    const reqCtx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(options.storage, reqCtx.workspaceId);

    const mcpServer = await options.pluginManager.updateMcpServer(
      workspaceId,
      c.req.param('id'),
      body.data,
      reqCtx.actor,
    );
    if (!mcpServer) {
      return c.json({ error: 'MCP server not found' }, 404);
    }
    return c.json({ mcpServer });
  });

  router.delete('/:id', async (c) => {
    const reqCtx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(options.storage, reqCtx.workspaceId);

    const result = await options.pluginManager.deleteMcpServer(
      workspaceId,
      c.req.param('id'),
      reqCtx.actor,
    );
    if (result === 'not_found') {
      return c.json({ error: 'MCP server not found' }, 404);
    }
    if (result === 'owned_by_plugin') {
      return c.json(
        { error: 'Cannot delete plugin-contributed MCP server directly; disable it or uninstall its plugin.' },
        409,
      );
    }
    return c.json({ ok: true });
  });

  router.post('/:id/test', async (c) => {
    const reqCtx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(options.storage, reqCtx.workspaceId);

    const result = await options.pluginManager.testMcpServer(
      workspaceId,
      c.req.param('id'),
      reqCtx.actor,
    );
    if (!result) {
      return c.json({ error: 'MCP server not found' }, 404);
    }
    return c.json(result);
  });

  return router;
}

export function createSkillRoutes(options: PluginRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  router.get('/', async (c) => {
    const workspaceId = await resolveWorkspaceId(
      options.storage,
      c.get('requestContext').workspaceId,
    );
    const botId = c.req.query('botId') || undefined;
    const includeShadowed = c.req.query('includeShadowed') === 'true';

    const skills = await options.pluginManager.listSkills(workspaceId, {
      botId,
      includeShadowed,
    });
    return c.json({ skills });
  });

  return router;
}

export function createRulesRoutes(options: PluginRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  router.get('/', async (c) => {
    const workspaceId = await resolveWorkspaceId(
      options.storage,
      c.get('requestContext').workspaceId,
    );
    const botId = c.req.query('botId') || undefined;
    const rules = await options.pluginManager.getRules(workspaceId, { botId });
    if (!rules) {
      return c.json({ error: botId ? 'Bot or workspace not found' : 'Workspace not initialized' }, 404);
    }
    return c.json({ rules });
  });

  router.put('/', async (c) => {
    const body = await parseJsonBody(c, UpdateRulesDocumentInputSchema);
    if (!body.ok) return body.response;

    const reqCtx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(options.storage, reqCtx.workspaceId);

    try {
      const rules = await options.pluginManager.updateRules(
        workspaceId,
        body.data,
        reqCtx.actor,
      );
      if (!rules) {
        return c.json({ error: 'Target workspace or bot not found' }, 404);
      }
      return c.json({ rules });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'Failed to update rules' },
        400,
      );
    }
  });

  return router;
}

export function createSecretRoutes(options: PluginRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  router.get('/', async (c) => {
    const workspaceId = await resolveWorkspaceId(
      options.storage,
      c.get('requestContext').workspaceId,
    );
    const secrets = await options.pluginManager.listSecretsMetadata(workspaceId);
    return c.json({ secrets });
  });

  router.put('/:ref', async (c) => {
    const body = await parseJsonBody(c, PutSecretInputSchema);
    if (!body.ok) return body.response;

    const reqCtx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(options.storage, reqCtx.workspaceId);
    const ref = decodeURIComponent(c.req.param('ref'));

    try {
      const secret = await options.pluginManager.putSecret(
        workspaceId,
        ref,
        body.data.value,
        reqCtx.actor,
      );
      return c.json({ secret });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'Invalid secret reference' },
        400,
      );
    }
  });

  router.delete('/:ref', async (c) => {
    const reqCtx = c.get('requestContext');
    const workspaceId = await resolveWorkspaceId(options.storage, reqCtx.workspaceId);
    const ref = decodeURIComponent(c.req.param('ref'));

    try {
      await options.pluginManager.deleteSecret(workspaceId, ref, reqCtx.actor);
      return c.json({ ok: true });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'Invalid secret reference' },
        400,
      );
    }
  });

  return router;
}
