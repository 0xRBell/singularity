import { Hono } from 'hono';
import { WriteFileInputSchema } from '@singularity/contracts';
import {
  listWorkspaceTree,
  readWorkspaceFile,
  writeWorkspaceFile,
  type StorageProvider,
} from '@singularity/storage';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';

export interface FileRoutesOptions {
  storage: StorageProvider;
}

function classifyFsErrorStatus(err: unknown): 400 | 403 | 404 | 500 {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: string }).code;
    if (code === 'ENOENT') return 404;
    if (code === 'EACCES' || code === 'EPERM') return 403;
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : '';
  if (msg.includes('escapes') || msg.includes('symlink loop')) return 403;
  if (
    msg.includes('null') ||
    msg.includes('relative') ||
    msg.includes('required') ||
    msg.includes('not a file') ||
    msg.includes('not a directory') ||
    msg.includes('is a directory') ||
    msg.includes('cannot write to workspace root')
  ) {
    return 400;
  }
  return 500;
}

export function createFileRoutes(options: FileRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  const requireWorkspaceRoot = async (workspaceId: string) => {
    const ws =
      (await options.storage.repos.workspaces.getById(workspaceId)) ??
      (await options.storage.repos.workspaces.getDefault());
    return ws?.rootPath ?? null;
  };

  router.get('/tree', async (c) => {
    const rootPath = await requireWorkspaceRoot(c.get('requestContext').workspaceId);
    if (!rootPath) {
      return c.json({ error: 'Workspace not initialized' }, 404);
    }

    const relPath = c.req.query('path') ?? '';
    const depthRaw = c.req.query('depth');
    const maxDepth = depthRaw ? Number(depthRaw) : undefined;

    try {
      const entries = await listWorkspaceTree(rootPath, relPath, {
        ...(maxDepth && Number.isFinite(maxDepth) ? { maxDepth } : {}),
      });
      return c.json({
        rootPath,
        path: relPath,
        entries,
      });
    } catch (err) {
      const status = classifyFsErrorStatus(err);
      return c.json(
        { error: err instanceof Error ? err.message : 'Failed to list Workspace files' },
        status,
      );
    }
  });

  router.get('/read', async (c) => {
    const rootPath = await requireWorkspaceRoot(c.get('requestContext').workspaceId);
    if (!rootPath) {
      return c.json({ error: 'Workspace not initialized' }, 404);
    }

    const relPath = c.req.query('path') ?? '';
    if (!relPath.trim()) {
      return c.json({ error: 'Query parameter "path" is required' }, 400);
    }

    try {
      const result = await readWorkspaceFile(rootPath, relPath);
      return c.json(result);
    } catch (err) {
      const status = classifyFsErrorStatus(err);
      return c.json(
        { error: err instanceof Error ? err.message : 'Failed to read file' },
        status,
      );
    }
  });

  router.put('/write', async (c) => {
    const rootPath = await requireWorkspaceRoot(c.get('requestContext').workspaceId);
    if (!rootPath) {
      return c.json({ error: 'Workspace not initialized' }, 404);
    }

    const body = await parseJsonBody(c, WriteFileInputSchema);
    if (!body.ok) return body.response;

    try {
      const result = await writeWorkspaceFile(rootPath, body.data.path, body.data.content);
      return c.json(result);
    } catch (err) {
      const status = classifyFsErrorStatus(err);
      return c.json(
        { error: err instanceof Error ? err.message : 'Failed to write file' },
        status,
      );
    }
  });

  return router;
}
