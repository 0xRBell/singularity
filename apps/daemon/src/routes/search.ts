import { Hono } from 'hono';
import type {
  Bot,
  CodeSession,
  CodeSessionMount,
  Conversation,
  GlobalSearchResponse,
  Project,
  Routine,
  SearchBotHit,
  SearchCodeSessionHit,
  SearchConversationHit,
  SearchProjectHit,
  SearchRoutineHit,
  SearchServiceHit,
  ServiceRecord,
  Worktree,
} from '@singularity/contracts';
import { searchWorkspaceFiles, type StorageProvider } from '@singularity/storage';
import type { DaemonAppEnv } from './helpers.js';

export interface SearchRoutesOptions {
  storage: StorageProvider;
}

function scoreTextMatch(query: string, primary: string, secondary = ''): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const terms = q.split(/\s+/).filter(Boolean);
  const p = primary.toLowerCase();
  const s = secondary.toLowerCase();
  const combined = `${p} ${s}`;

  if (!terms.every((t) => combined.includes(t))) {
    return 0;
  }
  if (p === q) return 100;
  if (p.startsWith(q)) return 80;
  if (p.includes(q)) return 60;
  if (s.startsWith(q)) return 45;
  return 30;
}

function rankBots(bots: Bot[], query: string, limit: number): SearchBotHit[] {
  const scored: Array<{ score: number; hit: SearchBotHit }> = [];
  for (const bot of bots) {
    const score = Math.max(
      scoreTextMatch(query, bot.slug, `${bot.name} ${bot.description}`),
      scoreTextMatch(query, bot.name, `${bot.slug} ${bot.description}`),
    );
    if (score <= 0) continue;
    scored.push({
      score,
      hit: {
        id: bot.id,
        slug: bot.slug,
        name: bot.name,
        description: bot.description,
        avatar: bot.avatar,
      },
    });
  }
  scored.sort((a, b) => b.score - a.score || a.hit.name.localeCompare(b.hit.name));
  return scored.slice(0, limit).map((item) => item.hit);
}

function rankConversations(
  conversations: Conversation[],
  query: string,
  limit: number,
): SearchConversationHit[] {
  const scored: Array<{ score: number; hit: SearchConversationHit }> = [];
  for (const conv of conversations) {
    const score = scoreTextMatch(query, conv.title, `${conv.topic} ${conv.kind}`);
    if (score <= 0) continue;
    scored.push({
      score,
      hit: {
        id: conv.id,
        kind: conv.kind,
        title: conv.title,
        topic: conv.topic,
        parentConversationId: conv.parentConversationId,
        defaultResponderBotId: conv.defaultResponderBotId,
      },
    });
  }
  scored.sort((a, b) => b.score - a.score || a.hit.title.localeCompare(b.hit.title));
  return scored.slice(0, limit).map((item) => item.hit);
}

function rankRoutines(routines: Routine[], query: string, limit: number): SearchRoutineHit[] {
  const scored: Array<{ score: number; hit: SearchRoutineHit }> = [];
  for (const routine of routines) {
    const triggerDetail =
      routine.trigger.kind === 'webhook'
        ? routine.trigger.slug
        : routine.trigger.kind === 'cron'
          ? routine.trigger.expression
          : routine.trigger.kind === 'file_watch'
            ? routine.trigger.path
            : routine.trigger.kind === 'service_event'
              ? routine.trigger.eventType
              : '';
    const score = scoreTextMatch(
      query,
      routine.name,
      `${routine.trigger.kind} ${triggerDetail}`,
    );
    if (score <= 0) continue;
    scored.push({
      score,
      hit: {
        id: routine.id,
        name: routine.name,
        enabled: routine.enabled,
        triggerKind: routine.trigger.kind,
      },
    });
  }
  scored.sort((a, b) => b.score - a.score || a.hit.name.localeCompare(b.hit.name));
  return scored.slice(0, limit).map((item) => item.hit);
}

function rankServices(services: ServiceRecord[], query: string, limit: number): SearchServiceHit[] {
  const scored: Array<{ score: number; hit: SearchServiceHit }> = [];
  for (const svc of services) {
    const score = Math.max(
      scoreTextMatch(query, svc.name, `${svc.slug} ${svc.description} ${svc.runtime}`),
      scoreTextMatch(query, svc.slug, `${svc.name} ${svc.description}`),
    );
    if (score <= 0) continue;
    scored.push({
      score,
      hit: {
        id: svc.id,
        slug: svc.slug,
        name: svc.name,
        description: svc.description,
        runtime: svc.runtime,
        runtimeStatus: svc.runtimeStatus,
        assignedPort: svc.assignedPort,
      },
    });
  }
  scored.sort((a, b) => b.score - a.score || a.hit.name.localeCompare(b.hit.name));
  return scored.slice(0, limit).map((item) => item.hit);
}

function rankProjects(projects: Project[], query: string, limit: number): SearchProjectHit[] {
  const scored: Array<{ score: number; hit: SearchProjectHit }> = [];
  for (const project of projects) {
    const score = scoreTextMatch(
      query,
      project.name,
      `${project.rootPath} ${project.defaultBranch}`,
    );
    if (score <= 0) continue;
    scored.push({
      score,
      hit: {
        id: project.id,
        name: project.name,
        rootPath: project.rootPath,
        defaultBranch: project.defaultBranch,
      },
    });
  }
  scored.sort((a, b) => b.score - a.score || a.hit.name.localeCompare(b.hit.name));
  return scored.slice(0, limit).map((item) => item.hit);
}

function rankCodeSessions(
  sessions: CodeSession[],
  mounts: CodeSessionMount[],
  worktrees: Worktree[],
  query: string,
  limit: number,
): SearchCodeSessionHit[] {
  const projectIdByWorktree = new Map<string, string>();
  for (const wt of worktrees) {
    projectIdByWorktree.set(wt.id, wt.projectId);
  }
  const projectIdsBySession = new Map<string, Set<string>>();
  for (const mount of mounts) {
    const projectId = projectIdByWorktree.get(mount.worktreeId);
    if (!projectId) continue;
    let set = projectIdsBySession.get(mount.codeSessionId);
    if (!set) {
      set = new Set<string>();
      projectIdsBySession.set(mount.codeSessionId, set);
    }
    set.add(projectId);
  }

  const scored: Array<{ score: number; hit: SearchCodeSessionHit }> = [];
  for (const session of sessions) {
    const score = Math.max(
      scoreTextMatch(query, session.title, `${session.slug} ${session.status}`),
      scoreTextMatch(query, session.slug, `${session.title} ${session.status}`),
    );
    if (score <= 0) continue;
    scored.push({
      score,
      hit: {
        id: session.id,
        title: session.title,
        slug: session.slug,
        status: session.status,
        projectIds: Array.from(projectIdsBySession.get(session.id) ?? []),
      },
    });
  }
  scored.sort((a, b) => b.score - a.score || a.hit.title.localeCompare(b.hit.title));
  return scored.slice(0, limit).map((item) => item.hit);
}

export function createSearchRoutes(options: SearchRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  router.get('/', async (c) => {
    const ctx = c.get('requestContext');
    const ws =
      (await options.storage.repos.workspaces.getDefault()) ??
      (await options.storage.repos.workspaces.getById(ctx.workspaceId));
    const workspaceId = ws?.id ?? ctx.workspaceId;

    const rawQuery = c.req.query('q') ?? '';
    const query = rawQuery.trim();
    const limitRaw = c.req.query('limit');
    const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 12, 1), 50) : 12;

    const [messages, bots, conversations, routines, services, files, projects, codeSessions, codeMounts, worktrees] =
      await Promise.all([
        query.length > 0
          ? options.storage.repos.messages.search(workspaceId, query, limit)
          : Promise.resolve([]),
        options.storage.repos.bots.list(workspaceId),
        options.storage.repos.conversations.list(workspaceId),
        options.storage.repos.routines.list(workspaceId),
        options.storage.repos.services.list(workspaceId),
        ws?.rootPath
          ? searchWorkspaceFiles(ws.rootPath, query, { limit })
          : Promise.resolve([]),
        options.storage.repos.projects.list(workspaceId),
        options.storage.repos.codeSessions.list(workspaceId, { status: 'all' }),
        options.storage.repos.codeSessions.listMountsByWorkspace(workspaceId),
        options.storage.repos.worktrees.listByWorkspace(workspaceId),
      ]);

    const payload: GlobalSearchResponse = {
      query,
      messages,
      bots: rankBots(bots, query, limit),
      conversations: rankConversations(conversations, query, limit),
      routines: rankRoutines(routines, query, limit),
      services: rankServices(services, query, limit),
      files,
      projects: rankProjects(projects, query, limit),
      codeSessions: rankCodeSessions(codeSessions, codeMounts, worktrees, query, limit),
    };

    return c.json(payload);
  });

  return router;
}
