import crypto from 'node:crypto';
import { Hono } from 'hono';
import {
  RegisterProjectInputSchema,
  type Project,
  type ProjectWithWorktrees,
  type Worktree,
} from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import { GitWorktreeError, GitWorktreeService } from '../code/git-worktree.js';
import type { WsHub } from '../ws-hub.js';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';

export interface ProjectRoutesOptions {
  storage: StorageProvider;
  gitWorktree?: GitWorktreeService;
  wsHub?: WsHub;
}

export function createProjectRoutes(options: ProjectRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();
  const gitWorktree = options.gitWorktree ?? new GitWorktreeService();

  const resolveWorkspace = async (ctxWorkspaceId: string) => {
    const ws = await options.storage.repos.workspaces.getDefault();
    return { ws, workspaceId: ws?.id ?? ctxWorkspaceId };
  };

  router.get('/', async (c) => {
    const { workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const projects = await options.storage.repos.projects.list(workspaceId);
    const withWorktrees: ProjectWithWorktrees[] = await Promise.all(
      projects.map(async (project) => {
        const worktrees = await options.storage.repos.worktrees.listByProject(project.id);
        return { ...project, worktrees };
      }),
    );
    return c.json({ projects: withWorktrees });
  });

  router.post('/', async (c) => {
    const ctx = c.get('requestContext');
    if ((ctx.actor.kind as string) !== 'human') {
      return c.json({ error: 'Only human actors may register Projects directly' }, 403);
    }

    const body = await parseJsonBody(c, RegisterProjectInputSchema);
    if (!body.ok) return body.response;

    const { workspaceId } = await resolveWorkspace(ctx.workspaceId);

    let normalized;
    try {
      normalized = await gitWorktree.normalizeRepoRoot(body.data.path);
    } catch (err) {
      if (err instanceof GitWorktreeError) {
        return c.json({ error: err.message, code: err.code }, err.status);
      }
      return c.json(
        { error: err instanceof Error ? err.message : 'Failed to inspect git repository' },
        400,
      );
    }

    const existing = await options.storage.repos.projects.getByRootPath(
      workspaceId,
      normalized.rootPath,
    );
    if (existing) {
      return c.json(
        {
          error: 'Project already registered',
          existingProjectId: existing.id,
        },
        409,
      );
    }

    const now = new Date().toISOString();
    const projectId = `proj_${crypto.randomUUID()}`;
    const primaryWorktreeId = `wt_${crypto.randomUUID()}`;

    const result = await options.storage.transaction(async (repos) => {
      const initialProject: Project = {
        id: projectId,
        workspaceId,
        name: body.data.name ?? normalized.name,
        rootPath: normalized.rootPath,
        primaryWorktreeId: null,
        defaultBranch: normalized.defaultBranch,
        createdAt: now,
      };
      await repos.projects.upsert(initialProject);

      const primaryWorktree: Worktree = {
        id: primaryWorktreeId,
        workspaceId,
        projectId,
        origin: 'mounted',
        path: normalized.rootPath,
        branch: normalized.currentBranch,
        createdByCodeSessionId: null,
        createdAt: now,
      };
      const savedWorktree = await repos.worktrees.upsert(primaryWorktree);

      const savedProject = await repos.projects.upsert({
        ...initialProject,
        primaryWorktreeId: savedWorktree.id,
      });

      return { project: savedProject, primaryWorktree: savedWorktree };
    });

    options.wsHub?.broadcast(workspaceId, 'project.created', {
      project: result.project,
      primaryWorktree: result.primaryWorktree,
    });

    return c.json(result, 201);
  });

  router.delete('/:id', async (c) => {
    const { workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const id = c.req.param('id');
    const project = await options.storage.repos.projects.getById(id);
    if (!project || project.workspaceId !== workspaceId) {
      return c.json({ error: 'Project not found' }, 404);
    }

    const worktrees = await options.storage.repos.worktrees.listByProject(project.id);
    const activeCodeSessionIds = new Set<string>();
    const checkedSessions = new Map<string, boolean>();

    for (const wt of worktrees) {
      const mounts = await options.storage.repos.codeSessions.listMountsByWorktree(wt.id);
      for (const mount of mounts) {
        if (!checkedSessions.has(mount.codeSessionId)) {
          const session = await options.storage.repos.codeSessions.getById(mount.codeSessionId);
          checkedSessions.set(mount.codeSessionId, session?.status === 'active');
        }
        if (checkedSessions.get(mount.codeSessionId)) {
          activeCodeSessionIds.add(mount.codeSessionId);
        }
      }
    }

    if (activeCodeSessionIds.size > 0) {
      return c.json(
        {
          error: 'Project has active Code Sessions',
          activeCodeSessionIds: Array.from(activeCodeSessionIds),
        },
        409,
      );
    }

    await options.storage.repos.projects.delete(project.id);
    options.wsHub?.broadcast(workspaceId, 'project.deleted', { projectId: project.id });
    return c.json({ deleted: true });
  });

  router.get('/:id/worktrees', async (c) => {
    const { workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const id = c.req.param('id');
    const project = await options.storage.repos.projects.getById(id);
    if (!project || project.workspaceId !== workspaceId) {
      return c.json({ error: 'Project not found' }, 404);
    }

    const existingWorktrees = await options.storage.repos.worktrees.listByProject(project.id);
    const byPath = new Map<string, Worktree>();
    for (const wt of existingWorktrees) {
      byPath.set(wt.path, wt);
    }

    try {
      const liveWorktrees = await gitWorktree.listGitWorktrees(project.rootPath);
      const now = new Date().toISOString();
      for (const live of liveWorktrees) {
        if (live.bare) continue;
        const existing = byPath.get(live.path);
        if (!existing) {
          const created = await options.storage.repos.worktrees.upsert({
            id: `wt_${crypto.randomUUID()}`,
            workspaceId,
            projectId: project.id,
            origin: 'mounted',
            path: live.path,
            branch: live.branch,
            createdByCodeSessionId: null,
            createdAt: now,
          });
          byPath.set(created.path, created);
        } else if (existing.branch !== live.branch) {
          const updated = await options.storage.repos.worktrees.upsert({
            ...existing,
            branch: live.branch,
          });
          byPath.set(updated.path, updated);
        }
      }
    } catch {
      // Return persisted worktrees even if git inspection fails transiently
    }

    const worktrees = await options.storage.repos.worktrees.listByProject(project.id);
    return c.json({ worktrees });
  });

  router.get('/:id/branches', async (c) => {
    const { workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const id = c.req.param('id');
    const project = await options.storage.repos.projects.getById(id);
    if (!project || project.workspaceId !== workspaceId) {
      return c.json({ error: 'Project not found' }, 404);
    }

    try {
      const result = await gitWorktree.listLocalBranches(project.rootPath, project.defaultBranch);
      return c.json(result);
    } catch {
      return c.json({
        branches: [],
        currentBranch: null,
        defaultBranch: project.defaultBranch,
      });
    }
  });

  return router;
}
