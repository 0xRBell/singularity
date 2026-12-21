import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BotSlugSchema,
  type RulesDocument,
  type RulesScope,
} from '@singularity/contracts';

function assertInsideWorkspace(workspaceRoot: string, targetPath: string): string {
  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Rules path "${targetPath}" escapes workspace root`);
  }
  return resolvedTarget;
}

export function resolveRulesPath(params: {
  workspaceRoot: string;
  scope: RulesScope;
  botSlug?: string;
}): string {
  if (params.scope === 'user') {
    throw new Error(
      'User Layer rules (~/.agents/) are read-only; use readUserRulesDocument() instead',
    );
  }
  const resolvedRoot = path.resolve(params.workspaceRoot);
  if (params.scope === 'workspace') {
    return assertInsideWorkspace(resolvedRoot, path.join(resolvedRoot, 'AGENTS.md'));
  }

  if (!params.botSlug) {
    throw new Error('botSlug is required when scope is "bot"');
  }
  const parsedSlug = BotSlugSchema.safeParse(params.botSlug);
  if (!parsedSlug.success) {
    throw new Error(`Invalid bot slug "${params.botSlug}"`);
  }
  return assertInsideWorkspace(
    resolvedRoot,
    path.join(resolvedRoot, 'bots', parsedSlug.data, 'AGENTS.md'),
  );
}

export async function readRulesDocument(params: {
  workspaceRoot: string;
  scope: RulesScope;
  botId?: string;
  botSlug?: string;
}): Promise<RulesDocument> {
  const filePath = resolveRulesPath(params);
  try {
    const [stat, content] = await Promise.all([
      fs.stat(filePath),
      fs.readFile(filePath, 'utf8'),
    ]);
    return {
      scope: params.scope,
      ...(params.botId ? { botId: params.botId } : {}),
      ...(params.botSlug ? { botSlug: params.botSlug } : {}),
      path: filePath,
      exists: true,
      content,
      updatedAt: stat.mtime.toISOString(),
      readOnly: false,
      truncated: false,
    };
  } catch (err) {
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: string }).code === 'ENOENT'
    ) {
      return {
        scope: params.scope,
        ...(params.botId ? { botId: params.botId } : {}),
        ...(params.botSlug ? { botSlug: params.botSlug } : {}),
        path: filePath,
        exists: false,
        content: '',
        updatedAt: null,
        readOnly: false,
        truncated: false,
      };
    }
    throw err;
  }
}

export async function writeRulesDocument(params: {
  workspaceRoot: string;
  scope: RulesScope;
  botId?: string;
  botSlug?: string;
  content: string;
}): Promise<RulesDocument> {
  if (params.scope === 'user') {
    throw new Error('User Layer rules (~/.agents/) are read-only');
  }
  const filePath = resolveRulesPath(params);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, params.content, 'utf8');
  const stat = await fs.stat(filePath);
  return {
    scope: params.scope,
    ...(params.botId ? { botId: params.botId } : {}),
    ...(params.botSlug ? { botSlug: params.botSlug } : {}),
    path: filePath,
    exists: true,
    content: params.content,
    updatedAt: stat.mtime.toISOString(),
    readOnly: false,
    truncated: false,
  };
}
