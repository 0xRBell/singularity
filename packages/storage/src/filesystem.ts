import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BotSlugSchema } from '@singularity/contracts';

export interface WorkspaceFilesystemPaths {
  rootPath: string;
  agentsMdPath: string;
  sharedDir: string;
  sharedSkillsDir: string;
  botsDir: string;
  servicesDir: string;
}

export interface BotWorkspacePaths {
  botHomeDir: string;
  memoryDir: string;
  skillsDir: string;
  artifactsDir: string;
  privateDir: string;
}

export interface AppInternalPaths {
  appInternalRoot: string;
  configPath: string;
  tokenPath: string;
  defaultDbPath: string;
  logsDir: string;
  pluginsDir: string;
  runDir: string;
}

function assertSafePathInput(inputPath: string, label: string): string {
  if (!inputPath || inputPath.trim().length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  if (inputPath.includes('\0')) {
    throw new Error(`${label} must not contain null bytes`);
  }
  return inputPath;
}

/**
 * Expands a leading `~` or `~/` to the current user's home directory.
 */
export function expandHomePath(inputPath: string): string {
  assertSafePathInput(inputPath, 'Path');
  if (inputPath === '~') {
    return os.homedir();
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

/**
 * Ensures `targetPath` resolves inside `parentDir` (preventing `..` traversal escapes).
 */
export function assertPathWithin(parentDir: string, targetPath: string): string {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const relative = path.relative(resolvedParent, resolvedTarget);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Path "${targetPath}" escapes base directory "${parentDir}"`);
  }
  return resolvedTarget;
}

/**
 * Purely resolves the standard Workspace directory layout without touching disk.
 */
export function resolveWorkspacePaths(rootPath: string): WorkspaceFilesystemPaths {
  const resolvedRoot = path.resolve(expandHomePath(rootPath));
  return {
    rootPath: resolvedRoot,
    agentsMdPath: path.join(resolvedRoot, 'AGENTS.md'),
    sharedDir: path.join(resolvedRoot, 'shared'),
    sharedSkillsDir: path.join(resolvedRoot, 'shared', 'skills'),
    botsDir: path.join(resolvedRoot, 'bots'),
    servicesDir: path.join(resolvedRoot, 'services'),
  };
}

/**
 * Validates `botSlug` and resolves a Bot's home directory paths without touching disk.
 */
export function resolveBotWorkspacePaths(
  workspaceRoot: string,
  botSlug: string,
): BotWorkspacePaths {
  const parsedSlug = BotSlugSchema.safeParse(botSlug);
  if (!parsedSlug.success) {
    throw new Error(
      `Invalid bot slug "${botSlug}": ${parsedSlug.error.issues[0]?.message ?? 'invalid format'}`,
    );
  }

  const wsPaths = resolveWorkspacePaths(workspaceRoot);
  const botHomeDir = assertPathWithin(
    wsPaths.botsDir,
    path.join(wsPaths.botsDir, parsedSlug.data),
  );

  return {
    botHomeDir,
    memoryDir: path.join(botHomeDir, 'memory'),
    skillsDir: path.join(botHomeDir, 'skills'),
    artifactsDir: path.join(botHomeDir, 'artifacts'),
    privateDir: path.join(botHomeDir, 'private'),
  };
}

/**
 * Purely resolves the internal daemon directory (`~/.singularity`) layout.
 */
export function resolveAppInternalPaths(appInternalRoot: string): AppInternalPaths {
  const resolvedRoot = path.resolve(expandHomePath(appInternalRoot));
  return {
    appInternalRoot: resolvedRoot,
    configPath: path.join(resolvedRoot, 'config.json'),
    tokenPath: path.join(resolvedRoot, 'daemon.token'),
    defaultDbPath: path.join(resolvedRoot, 'singularity.db'),
    logsDir: path.join(resolvedRoot, 'logs'),
    pluginsDir: path.join(resolvedRoot, 'plugins'),
    runDir: path.join(resolvedRoot, 'run'),
  };
}

/**
 * Scaffolds the visible Workspace directory (`~/Singularity/{shared,bots,services}`).
 */
export async function initWorkspaceFilesystem(
  rootPath: string,
): Promise<WorkspaceFilesystemPaths> {
  const paths = resolveWorkspacePaths(rootPath);

  await Promise.all([
    fs.mkdir(paths.rootPath, { recursive: true }),
    fs.mkdir(paths.sharedDir, { recursive: true }),
    fs.mkdir(paths.sharedSkillsDir, { recursive: true }),
    fs.mkdir(paths.botsDir, { recursive: true }),
    fs.mkdir(paths.servicesDir, { recursive: true }),
  ]);

  return paths;
}

/**
 * Resolves and scaffolds a Bot's home directory (`bots/<slug>/{memory,skills,artifacts,private}`).
 */
export async function initBotHomeDirectory(
  workspaceRoot: string,
  botSlug: string,
): Promise<BotWorkspacePaths> {
  const paths = resolveBotWorkspacePaths(workspaceRoot, botSlug);

  await Promise.all([
    fs.mkdir(paths.botHomeDir, { recursive: true }),
    fs.mkdir(paths.memoryDir, { recursive: true }),
    fs.mkdir(paths.skillsDir, { recursive: true }),
    fs.mkdir(paths.artifactsDir, { recursive: true }),
    fs.mkdir(paths.privateDir, { recursive: true, mode: 0o700 }),
  ]);

  return paths;
}

/**
 * Scaffolds the internal daemon directory (`~/.singularity/{logs,plugins,run}`).
 */
export async function initAppInternalDirectory(
  appInternalRoot: string,
): Promise<AppInternalPaths> {
  const paths = resolveAppInternalPaths(appInternalRoot);

  await fs.mkdir(paths.appInternalRoot, { recursive: true, mode: 0o700 });
  await Promise.all([
    fs.mkdir(paths.logsDir, { recursive: true }),
    fs.mkdir(paths.pluginsDir, { recursive: true }),
    fs.mkdir(paths.runDir, { recursive: true, mode: 0o700 }),
  ]);

  return paths;
}
