import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveRealPathSafe } from '@singularity/acp';
import type {
  DirtyWorktreeInfo,
  OpenPullRequestResponse,
  Project,
  PullRequestStatus,
  PushWorktreeBranchResponse,
  Worktree,
  WorktreeDiffResponse,
  WorktreeFileEntry,
} from '@singularity/contracts';
import { generateManagedWorktreeName } from './worktree-name.js';
import { createConcurrencyLimiter } from './pull-request-bindings.js';

const execFileAsync = promisify(nodeExecFile);

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const PR_CACHE_TTL_MS = 30_000;
const GH_TIMEOUT_MS = 5_000;
const GIT_PUSH_TIMEOUT_MS = 60_000;
const GH_MUTATE_TIMEOUT_MS = 30_000;
const GH_PR_LOOKUP_CONCURRENCY = 4;
const GH_PR_JSON_FIELDS =
  'number,title,url,state,isDraft,reviewDecision,statusCheckRollup,headRefName,baseRefName,updatedAt,mergeable,mergeStateStatus';

const ghPrLookupSemaphore = createConcurrencyLimiter(GH_PR_LOOKUP_CONCURRENCY);

export interface ExecFileResult {
  stdout: string;
  stderr: string;
}

export type ExecFileRunner = (
  file: string,
  args: string[],
  options?: { cwd?: string; timeout?: number },
) => Promise<ExecFileResult>;

const defaultExecFileRunner: ExecFileRunner = async (file, args, options) => {
  const res = await execFileAsync(file, args, {
    cwd: options?.cwd,
    timeout: options?.timeout,
    maxBuffer: 20 * 1024 * 1024,
    encoding: 'utf8',
  });
  return {
    stdout: typeof res.stdout === 'string' ? res.stdout : String(res.stdout),
    stderr: typeof res.stderr === 'string' ? res.stderr : String(res.stderr),
  };
};

export type GitWorktreeErrorCode =
  'NOT_A_GIT_REPO' | 'BARE_REPO' | 'PATH_NOT_FOUND' | 'WORKTREE_ERROR' | 'INVALID_PATH';

export class GitWorktreeError extends Error {
  public readonly code: GitWorktreeErrorCode;
  public readonly status: 400 | 409 | 500;

  constructor(code: GitWorktreeErrorCode, message: string, status: 400 | 409 | 500 = 400) {
    super(message);
    this.name = 'GitWorktreeError';
    this.code = code;
    this.status = status;
  }
}

export interface NormalizedRepoRoot {
  rootPath: string;
  name: string;
  defaultBranch: string;
  currentBranch: string | null;
}

export interface ResolvedGitRepo {
  kind: 'git';
  canonicalPath: string;
  projectRootPath: string;
  projectName: string;
  defaultBranch: string;
  projectBranch: string | null;
  worktreePath: string;
  worktreeBranch: string | null;
}

export interface ResolvedNonGitDir {
  kind: 'non_git';
  canonicalPath: string;
}

export type ResolvedRepoOrDir = ResolvedGitRepo | ResolvedNonGitDir;

export interface ParsedGitWorktree {
  path: string;
  head: string;
  branch: string | null;
  bare: boolean;
}

export interface CreateManagedWorktreeResult {
  reusedExisting: boolean;
  path: string;
  branch: string;
  warnings: string[];
}

export type RecreateManagedWorktreeResult =
  | { kind: 'recreated'; path: string; branch: string; warnings: string[] }
  | { kind: 'mounted_existing'; path: string; branch: string }
  | { kind: 'missing_branch'; warning: string };

export interface BranchCommitSummary {
  branch: string | null;
  baseRef: string;
  commitsAhead: number;
  filesChanged: number;
  insertions: number;
  deletions: number;
  pushed: boolean;
  unpushedCommits: number;
}

export interface WorktreeIncludeCopyResult {
  copied: string[];
  warnings: string[];
}

export interface PrStatusCacheResult {
  ghAvailable: boolean;
  prStatus: PullRequestStatus | null;
}

export interface PrIdentityLookupResult {
  ghAvailable: boolean;
  notFound?: boolean;
  prStatus: PullRequestStatus | null;
}

export interface PrListForHeadResult {
  ghAvailable: boolean;
  pullRequests: PullRequestStatus[];
}

export interface RepoIdentity {
  host: string;
  owner: string;
  repo: string;
}

export interface FetchWorktreeResponse {
  remote: string;
  branch?: string;
  pruned?: boolean;
  fetched: true;
  output: string;
}

export interface PullWorktreeBranchResponse {
  branch: string;
  remote: string;
  remoteBranch: string;
  mode: 'ff-only' | 'rebase';
  pulled: true;
  headBefore: string | null;
  headAfter: string | null;
  updated: boolean;
  output: string;
}

const INVALID_GIT_REF_RE = /[\s:~^?*[\\]|\.\.|@\{|\/\/|\/\./;
const INVALID_GIT_REMOTE_RE = /[\s:~^?*[\\]/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function assertValidGitBranchName(branch: string, label = 'branch name'): string {
  const trimmed = branch.trim();
  if (
    !trimmed ||
    trimmed === '@' ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('+') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('.') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('.lock') ||
    hasControlChar(trimmed) ||
    INVALID_GIT_REF_RE.test(trimmed)
  ) {
    throw new GitWorktreeError('INVALID_PATH', `Invalid ${label}: ${branch}`, 400);
  }
  return trimmed;
}

function assertValidGitRemoteName(remote: string): string {
  const trimmed = remote.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('+') ||
    hasControlChar(trimmed) ||
    INVALID_GIT_REMOTE_RE.test(trimmed)
  ) {
    throw new GitWorktreeError('INVALID_PATH', `Invalid git remote name: ${remote}`, 400);
  }
  return trimmed;
}

interface PrCacheEntry<T> {
  expiresAt: number;
  value: T;
}

interface RawGhPullRequest {
  number: number;
  title: string;
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft?: boolean;
  reviewDecision?: string | null;
  statusCheckRollup?: unknown;
  headRefName?: string;
  baseRefName?: string;
  updatedAt?: string;
  mergeable?: string | null;
  mergeStateStatus?: string | null;
}

function mapMergeable(raw: unknown): PullRequestStatus['mergeable'] | undefined {
  if (raw === 'MERGEABLE' || raw === 'CONFLICTING' || raw === 'UNKNOWN') {
    return raw;
  }
  return undefined;
}

function mapGhPullRequest(parsed: RawGhPullRequest): PullRequestStatus {
  const mergeable = mapMergeable(parsed.mergeable);
  const mergeStateStatus =
    typeof parsed.mergeStateStatus === 'string' && parsed.mergeStateStatus.length > 0
      ? parsed.mergeStateStatus
      : undefined;

  return {
    number: parsed.number,
    title: parsed.title,
    url: parsed.url,
    state: parsed.state,
    isDraft: Boolean(parsed.isDraft),
    ...(parsed.reviewDecision !== undefined ? { reviewDecision: parsed.reviewDecision } : {}),
    checksStatus: mapChecksStatus(parsed.statusCheckRollup),
    ...(mergeable !== undefined ? { mergeable } : {}),
    ...(mergeStateStatus !== undefined ? { mergeStateStatus } : {}),
    ...(parsed.headRefName ? { headRefName: parsed.headRefName } : {}),
    ...(parsed.baseRefName ? { baseRefName: parsed.baseRefName } : {}),
    ...(parsed.updatedAt ? { updatedAt: parsed.updatedAt } : {}),
  };
}

function isGhNotFoundError(message: string): boolean {
  return /could not resolve|not found|no pull requests? found|\b404\b/i.test(message);
}

export function expandTilde(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === '~') {
    return os.homedir();
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function normalizeForComparison(p: string): string {
  return CASE_INSENSITIVE_FS ? p.toLowerCase() : p;
}

function isInsideRoot(candidate: string, root: string, allowEqual = true): boolean {
  const normCandidate = normalizeForComparison(candidate);
  const normRoot = normalizeForComparison(root);
  if (normCandidate === normRoot) {
    return allowEqual;
  }
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normCandidate.startsWith(prefix);
}

function hasParentTraversal(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return normalized.split('/').some((seg) => seg === '..');
}

function isAbsoluteOrDrivePath(p: string): boolean {
  return path.isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p);
}

export function deriveCodeSessionSlug(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return cleaned.length > 0 ? cleaned : 'session';
}

function formatErrorMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
    const stderr = typeof rec.stderr === 'string' ? rec.stderr.trim() : '';
    if (stderr) return stderr;
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message.trim();
  }
  return String(err);
}

function unquoteGitPath(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

function mapChecksStatus(rollup: unknown): PullRequestStatus['checksStatus'] {
  if (!Array.isArray(rollup) || rollup.length === 0) {
    return 'unknown';
  }
  let hasPending = false;
  let hasPassing = false;

  for (const item of rollup) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { conclusion?: unknown; state?: unknown; status?: unknown };
    const conclusion = typeof rec.conclusion === 'string' ? rec.conclusion.toUpperCase() : '';
    const state = typeof rec.state === 'string' ? rec.state.toUpperCase() : '';
    const status = typeof rec.status === 'string' ? rec.status.toUpperCase() : '';

    const combined = conclusion || state;
    if (
      combined === 'FAILURE' ||
      combined === 'ERROR' ||
      combined === 'CANCELLED' ||
      combined === 'TIMED_OUT' ||
      combined === 'ACTION_REQUIRED' ||
      combined === 'STARTUP_FAILURE'
    ) {
      return 'failing';
    }
    if (
      status === 'IN_PROGRESS' ||
      status === 'QUEUED' ||
      status === 'PENDING' ||
      status === 'WAITING' ||
      status === 'REQUESTED' ||
      state === 'PENDING' ||
      state === 'EXPECTED' ||
      (status !== '' && status !== 'COMPLETED' && conclusion === '')
    ) {
      hasPending = true;
      continue;
    }
    if (combined === 'SUCCESS' || combined === 'NEUTRAL' || combined === 'SKIPPED') {
      hasPassing = true;
      continue;
    }
  }

  if (hasPending) return 'pending';
  if (hasPassing) return 'passing';
  return 'unknown';
}

function parsePorcelainStatus(stdout: string): {
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  untracked: string[];
} {
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  const untracked: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 2) continue;
    if (rawLine.startsWith('?? ')) {
      untrackedCount += 1;
      untracked.push(unquoteGitPath(rawLine.slice(3)));
      continue;
    }
    if (rawLine.startsWith('!! ')) continue;
    const x = rawLine[0];
    const y = rawLine[1];
    if (x && x !== ' ') stagedCount += 1;
    if (y && y !== ' ') unstagedCount += 1;
  }

  return { stagedCount, unstagedCount, untrackedCount, untracked };
}

function parseNumstat(
  stdout: string,
  changedFiles: Set<string>,
): {
  insertions: number;
  deletions: number;
} {
  let insertions = 0;
  let deletions = 0;

  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const ins = parts[0] === '-' ? 0 : Number.parseInt(parts[0] ?? '0', 10);
    const del = parts[1] === '-' ? 0 : Number.parseInt(parts[1] ?? '0', 10);
    const filePath = parts.slice(2).join('\t');
    if (Number.isFinite(ins)) insertions += ins;
    if (Number.isFinite(del)) deletions += del;
    if (filePath) changedFiles.add(filePath);
  }

  return { insertions, deletions };
}

export class GitWorktreeService {
  private readonly runExec: ExecFileRunner;
  private readonly prCache = new Map<string, PrCacheEntry<PrStatusCacheResult>>();
  private readonly prIdentityCache = new Map<string, PrCacheEntry<PrIdentityLookupResult>>();
  private readonly now: () => number;

  constructor(options?: { execFile?: ExecFileRunner; now?: () => number }) {
    this.runExec = options?.execFile ?? defaultExecFileRunner;
    this.now = options?.now ?? (() => Date.now());
  }

  async normalizeRepoRoot(inputPath: string): Promise<NormalizedRepoRoot> {
    if (!inputPath || inputPath.includes('\0')) {
      throw new GitWorktreeError(
        'INVALID_PATH',
        'Repository path is empty or contains NUL byte',
        400,
      );
    }
    const expanded = path.resolve(expandTilde(inputPath));

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(expanded);
    } catch {
      throw new GitWorktreeError('PATH_NOT_FOUND', `Path does not exist: ${expanded}`, 400);
    }
    if (!stat.isDirectory()) {
      throw new GitWorktreeError('INVALID_PATH', `Path is not a directory: ${expanded}`, 400);
    }

    let isBareOut: string;
    try {
      const res = await this.runExec('git', ['-C', expanded, 'rev-parse', '--is-bare-repository']);
      isBareOut = res.stdout.trim();
    } catch {
      throw new GitWorktreeError(
        'NOT_A_GIT_REPO',
        `Directory is not a git repository: ${expanded}`,
        400,
      );
    }

    if (isBareOut === 'true') {
      throw new GitWorktreeError(
        'BARE_REPO',
        `Bare git repositories cannot be registered as Projects: ${expanded}`,
        400,
      );
    }

    let insideWorkTreeOut: string;
    try {
      const res = await this.runExec('git', ['-C', expanded, 'rev-parse', '--is-inside-work-tree']);
      insideWorkTreeOut = res.stdout.trim();
    } catch {
      throw new GitWorktreeError(
        'NOT_A_GIT_REPO',
        `Directory is not inside a git work tree: ${expanded}`,
        400,
      );
    }

    if (insideWorkTreeOut !== 'true') {
      throw new GitWorktreeError(
        'NOT_A_GIT_REPO',
        `Directory is not inside a git work tree: ${expanded}`,
        400,
      );
    }

    const toplevelRes = await this.runExec('git', ['-C', expanded, 'rev-parse', '--show-toplevel']);
    const rootPath = await fs.promises.realpath(toplevelRes.stdout.trim());
    const currentBranch = await this.getCurrentBranch(rootPath);
    const defaultBranch = await this.detectDefaultBranch(rootPath, currentBranch);

    return {
      rootPath,
      name: path.basename(rootPath),
      defaultBranch,
      currentBranch,
    };
  }

  async resolveRepoAndWorktree(inputPath: string): Promise<ResolvedRepoOrDir> {
    if (!inputPath || !inputPath.trim() || inputPath.includes('\0')) {
      throw new GitWorktreeError('INVALID_PATH', 'Path is empty or contains NUL byte', 400);
    }
    const expanded = path.resolve(expandTilde(inputPath));

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(expanded);
    } catch {
      throw new GitWorktreeError('PATH_NOT_FOUND', `Path does not exist: ${expanded}`, 400);
    }
    if (!stat.isDirectory()) {
      throw new GitWorktreeError('INVALID_PATH', `Path is not a directory: ${expanded}`, 400);
    }

    const canonicalPath = await fs.promises.realpath(expanded);

    let isBareOut: string;
    try {
      const res = await this.runExec('git', [
        '-C',
        canonicalPath,
        'rev-parse',
        '--is-bare-repository',
      ]);
      isBareOut = res.stdout.trim();
    } catch {
      return { kind: 'non_git', canonicalPath };
    }

    if (isBareOut === 'true') {
      throw new GitWorktreeError(
        'BARE_REPO',
        `Bare git repositories cannot be registered as Projects: ${canonicalPath}`,
        400,
      );
    }

    let insideWorkTreeOut: string;
    try {
      const res = await this.runExec('git', [
        '-C',
        canonicalPath,
        'rev-parse',
        '--is-inside-work-tree',
      ]);
      insideWorkTreeOut = res.stdout.trim();
    } catch {
      return { kind: 'non_git', canonicalPath };
    }

    if (insideWorkTreeOut !== 'true') {
      return { kind: 'non_git', canonicalPath };
    }

    const toplevelRes = await this.runExec('git', [
      '-C',
      canonicalPath,
      'rev-parse',
      '--show-toplevel',
    ]);
    const worktreePath = await fs.promises.realpath(toplevelRes.stdout.trim());

    let projectRootPath = worktreePath;
    try {
      const worktrees = await this.listGitWorktrees(worktreePath);
      const mainWorktree = worktrees.find((wt) => !wt.bare);
      if (mainWorktree) {
        projectRootPath = mainWorktree.path;
      } else {
        const gitDirs = await this.resolveWorktreeGitDirs(worktreePath);
        if (gitDirs && path.basename(gitDirs.gitCommonDir) === '.git') {
          projectRootPath = await fs.promises.realpath(path.dirname(gitDirs.gitCommonDir));
        }
      }
    } catch {
      const gitDirs = await this.resolveWorktreeGitDirs(worktreePath);
      if (gitDirs && path.basename(gitDirs.gitCommonDir) === '.git') {
        try {
          projectRootPath = await fs.promises.realpath(path.dirname(gitDirs.gitCommonDir));
        } catch {
          projectRootPath = path.dirname(gitDirs.gitCommonDir);
        }
      }
    }

    const worktreeBranch = await this.getCurrentBranch(worktreePath);
    const projectBranch =
      projectRootPath === worktreePath
        ? worktreeBranch
        : await this.getCurrentBranch(projectRootPath);
    const defaultBranch = await this.detectDefaultBranch(projectRootPath, projectBranch);

    return {
      kind: 'git',
      canonicalPath,
      projectRootPath,
      projectName: path.basename(projectRootPath),
      defaultBranch,
      projectBranch,
      worktreePath,
      worktreeBranch,
    };
  }

  async listGitWorktrees(repoRoot: string): Promise<ParsedGitWorktree[]> {
    const res = await this.runExec('git', ['-C', repoRoot, 'worktree', 'list', '--porcelain']);
    const entries: ParsedGitWorktree[] = [];
    const blocks = res.stdout.split(/\r?\n\r?\n/);

    for (const block of blocks) {
      const lines = block
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (lines.length === 0) continue;

      let wtPath = '';
      let head = '';
      let branch: string | null = null;
      let bare = false;

      for (const line of lines) {
        if (line.startsWith('worktree ')) {
          wtPath = line.slice('worktree '.length);
        } else if (line.startsWith('HEAD ')) {
          head = line.slice('HEAD '.length);
        } else if (line.startsWith('branch ')) {
          const ref = line.slice('branch '.length);
          branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
        } else if (line === 'bare') {
          bare = true;
        } else if (line === 'detached') {
          branch = null;
        }
      }

      if (!wtPath) continue;
      let canonicalPath: string;
      try {
        canonicalPath = await fs.promises.realpath(wtPath);
      } catch {
        canonicalPath = path.resolve(wtPath);
      }
      entries.push({ path: canonicalPath, head, branch, bare });
    }

    return entries;
  }

  async listLocalBranches(
    repoRoot: string,
    knownDefaultBranch?: string,
  ): Promise<{ branches: string[]; currentBranch: string | null; defaultBranch: string }> {
    const [currentBranch, refRes] = await Promise.all([
      this.getCurrentBranch(repoRoot),
      this.runExec('git', [
        '-C',
        repoRoot,
        'for-each-ref',
        '--format=%(refname:short)',
        'refs/heads',
      ]),
    ]);

    const defaultBranch =
      knownDefaultBranch?.trim() || (await this.detectDefaultBranch(repoRoot, currentBranch));

    const seen = new Set<string>();
    const rawBranches: string[] = [];
    for (const line of refRes.stdout.split(/\r?\n/)) {
      const name = line.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      rawBranches.push(name);
    }

    rawBranches.sort((a, b) => a.localeCompare(b));

    const pinned: string[] = [];
    if (seen.has(defaultBranch)) {
      pinned.push(defaultBranch);
    }
    if (currentBranch && currentBranch !== defaultBranch && seen.has(currentBranch)) {
      pinned.push(currentBranch);
    }

    const pinnedSet = new Set(pinned);
    const branches = [...pinned, ...rawBranches.filter((b) => !pinnedSet.has(b))];

    return {
      branches,
      currentBranch,
      defaultBranch,
    };
  }

  async createManagedWorktree(opts: {
    project: Project;
    appInternalRoot: string;
    slug?: string;
    baseBranch?: string;
    explicitBranch?: string;
  }): Promise<CreateManagedWorktreeResult> {
    const managedParent = path.join(opts.appInternalRoot, 'worktrees', opts.project.id);
    await fs.promises.mkdir(managedParent, { recursive: true });

    const requestedSlug = opts.slug?.trim() ?? '';
    const baseSlug = requestedSlug
      ? deriveCodeSessionSlug(requestedSlug)
      : generateManagedWorktreeName();

    if (opts.explicitBranch) {
      const explicitBranch = assertValidGitBranchName(opts.explicitBranch);
      if (opts.baseBranch) {
        assertValidGitBranchName(opts.baseBranch, 'base branch');
      }
      const existingWorktrees = await this.listGitWorktrees(opts.project.rootPath);
      const checkedOut = existingWorktrees.find((wt) => wt.branch === explicitBranch);
      if (checkedOut) {
        return {
          reusedExisting: true,
          path: checkedOut.path,
          branch: explicitBranch,
          warnings: [],
        };
      }

      const targetPath = this.pickFreeDirectory(managedParent, baseSlug);
      const existsLocally = await this.localBranchExists(opts.project.rootPath, explicitBranch);
      if (existsLocally) {
        await this.runExec('git', [
          '-C',
          opts.project.rootPath,
          'worktree',
          'add',
          '--',
          targetPath,
          explicitBranch,
        ]);
      } else {
        const baseRef = await this.resolveManagedWorktreeBaseRef(
          opts.project.rootPath,
          opts.baseBranch,
          opts.project.defaultBranch,
        );
        await this.runExec('git', [
          '-C',
          opts.project.rootPath,
          'worktree',
          'add',
          '-b',
          explicitBranch,
          '--',
          targetPath,
          baseRef,
        ]);
      }

      const includeResult = await this.copyWorktreeIncludes(opts.project.rootPath, targetPath);
      const realTargetPath = await fs.promises.realpath(targetPath);
      return {
        reusedExisting: false,
        path: realTargetPath,
        branch: explicitBranch,
        warnings: includeResult.warnings,
      };
    }

    let suffix = 1;
    let candidate = baseSlug;
    let branchName = `singularity/${candidate}`;
    let targetPath = path.join(managedParent, candidate);

    while (
      fs.existsSync(targetPath) ||
      (await this.localBranchExists(opts.project.rootPath, branchName))
    ) {
      suffix += 1;
      candidate = `${baseSlug}-${suffix}`;
      branchName = `singularity/${candidate}`;
      targetPath = path.join(managedParent, candidate);
    }

    const baseRef = await this.resolveManagedWorktreeBaseRef(
      opts.project.rootPath,
      opts.baseBranch,
      opts.project.defaultBranch,
    );

    try {
      await this.runExec('git', [
        '-C',
        opts.project.rootPath,
        'worktree',
        'add',
        '-b',
        branchName,
        '--',
        targetPath,
        baseRef,
      ]);
    } catch (err) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        `Failed to create managed worktree: ${formatErrorMessage(err)}`,
        500,
      );
    }

    const includeResult = await this.copyWorktreeIncludes(opts.project.rootPath, targetPath);
    const realTargetPath = await fs.promises.realpath(targetPath);
    return {
      reusedExisting: false,
      path: realTargetPath,
      branch: branchName,
      warnings: includeResult.warnings,
    };
  }

  async copyWorktreeIncludes(
    primaryRoot: string,
    targetWorktreePath: string,
  ): Promise<WorktreeIncludeCopyResult> {
    const copied: string[] = [];
    const warnings: string[] = [];

    const realPrimaryRoot = await fs.promises.realpath(primaryRoot);
    const realTargetRoot = await fs.promises.realpath(targetWorktreePath);
    const includeFile = path.join(realPrimaryRoot, '.worktreeinclude');

    let raw: string;
    try {
      raw = await fs.promises.readFile(includeFile, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { copied, warnings };
      }
      warnings.push(`Failed to read .worktreeinclude: ${formatErrorMessage(err)}`);
      return { copied, warnings };
    }

    const lines = raw.split(/\r?\n/);
    for (const rawLine of lines) {
      const entry = rawLine.trim();
      if (!entry || entry.startsWith('#')) continue;

      if (entry.includes('\0')) {
        warnings.push(`Skipped invalid .worktreeinclude entry containing NUL byte`);
        continue;
      }
      if (isAbsoluteOrDrivePath(entry)) {
        warnings.push(`Skipped unsafe .worktreeinclude entry (absolute path): ${entry}`);
        continue;
      }
      if (hasParentTraversal(entry)) {
        warnings.push(`Skipped unsafe .worktreeinclude entry (path traversal): ${entry}`);
        continue;
      }

      const candidateSrc = path.resolve(realPrimaryRoot, entry);
      if (!isInsideRoot(candidateSrc, realPrimaryRoot, false)) {
        warnings.push(`Skipped unsafe .worktreeinclude entry (escapes repository): ${entry}`);
        continue;
      }

      let srcLstat: fs.Stats;
      try {
        srcLstat = await fs.promises.lstat(candidateSrc);
      } catch {
        warnings.push(`Skipped missing .worktreeinclude entry: ${entry}`);
        continue;
      }

      let realSrc: string;
      try {
        realSrc = await fs.promises.realpath(candidateSrc);
      } catch {
        warnings.push(`Skipped broken symlink in .worktreeinclude: ${entry}`);
        continue;
      }

      if (!isInsideRoot(realSrc, realPrimaryRoot, true)) {
        warnings.push(
          `Skipped unsafe .worktreeinclude entry (symlink escapes repository): ${entry}`,
        );
        continue;
      }

      const candidateDest = path.resolve(realTargetRoot, entry);
      if (!isInsideRoot(candidateDest, realTargetRoot, false)) {
        warnings.push(`Skipped unsafe .worktreeinclude destination: ${entry}`);
        continue;
      }

      if (
        srcLstat.isDirectory() ||
        (srcLstat.isSymbolicLink() && (await fs.promises.stat(realSrc)).isDirectory())
      ) {
        await this.copyDirectorySafe(
          realSrc,
          candidateDest,
          realPrimaryRoot,
          realTargetRoot,
          warnings,
          new Set(),
        );
        copied.push(entry);
      } else {
        await fs.promises.mkdir(path.dirname(candidateDest), { recursive: true });
        await fs.promises.copyFile(realSrc, candidateDest);
        copied.push(entry);
      }
    }

    return { copied, warnings };
  }

  async recreateManagedWorktree(opts: {
    project: Project;
    worktreePath: string;
    branch: string | null;
  }): Promise<RecreateManagedWorktreeResult> {
    if (!opts.branch) {
      return {
        kind: 'missing_branch',
        warning: 'Cannot recreate detached HEAD managed worktree',
      };
    }

    const branch = assertValidGitBranchName(opts.branch);
    const existingWorktrees = await this.listGitWorktrees(opts.project.rootPath);
    const checkedOut = existingWorktrees.find((wt) => wt.branch === branch);
    if (checkedOut) {
      return {
        kind: 'mounted_existing',
        path: checkedOut.path,
        branch,
      };
    }

    const existsLocally = await this.localBranchExists(opts.project.rootPath, branch);
    if (!existsLocally) {
      return {
        kind: 'missing_branch',
        warning: `Branch "${branch}" no longer exists`,
      };
    }

    await fs.promises.mkdir(path.dirname(opts.worktreePath), { recursive: true });
    await this.runExec('git', [
      '-C',
      opts.project.rootPath,
      'worktree',
      'add',
      '--',
      opts.worktreePath,
      branch,
    ]);

    const includeResult = await this.copyWorktreeIncludes(opts.project.rootPath, opts.worktreePath);
    const realPath = await fs.promises.realpath(opts.worktreePath);
    return {
      kind: 'recreated',
      path: realPath,
      branch,
      warnings: includeResult.warnings,
    };
  }

  async inspectDirtyWorktree(
    worktree: Worktree,
    projectName: string,
  ): Promise<DirtyWorktreeInfo | null> {
    if (!fs.existsSync(worktree.path)) {
      return null;
    }
    const res = await this.runExec('git', ['-C', worktree.path, 'status', '--porcelain=v1']);
    const parsed = parsePorcelainStatus(res.stdout);
    if (parsed.stagedCount === 0 && parsed.unstagedCount === 0 && parsed.untrackedCount === 0) {
      return null;
    }

    const parts: string[] = [];
    if (parsed.stagedCount > 0) parts.push(`${parsed.stagedCount} staged`);
    if (parsed.unstagedCount > 0) parts.push(`${parsed.unstagedCount} unstaged`);
    if (parsed.untrackedCount > 0) parts.push(`${parsed.untrackedCount} untracked`);

    return {
      worktreeId: worktree.id,
      projectId: worktree.projectId,
      projectName,
      path: worktree.path,
      branch: worktree.branch,
      stagedCount: parsed.stagedCount,
      unstagedCount: parsed.unstagedCount,
      untrackedCount: parsed.untrackedCount,
      summary: parts.join(', '),
    };
  }

  async removeManagedWorktree(opts: {
    repoRoot: string;
    appInternalRoot: string;
    worktreePath: string;
    force: boolean;
  }): Promise<void> {
    const managedBase = resolveRealPathSafe(path.join(opts.appInternalRoot, 'worktrees'));
    const resolvedTarget = resolveRealPathSafe(opts.worktreePath);

    if (!isInsideRoot(resolvedTarget, managedBase, false)) {
      throw new GitWorktreeError(
        'INVALID_PATH',
        `Refusing to remove non-managed worktree outside ${managedBase}: ${resolvedTarget}`,
        400,
      );
    }

    if (fs.existsSync(resolvedTarget)) {
      const args = ['-C', opts.repoRoot, 'worktree', 'remove'];
      if (opts.force) args.push('--force');
      args.push(resolvedTarget);
      try {
        await this.runExec('git', args);
      } catch (err) {
        throw new GitWorktreeError(
          'WORKTREE_ERROR',
          `Failed to remove managed worktree: ${formatErrorMessage(err)}`,
          409,
        );
      }
    } else {
      try {
        await this.runExec('git', ['-C', opts.repoRoot, 'worktree', 'prune']);
      } catch {
        // Best-effort prune when worktree dir was already deleted
      }
    }
  }

  async listWorktreeFiles(worktreePath: string, relPath = ''): Promise<WorktreeFileEntry[]> {
    if (relPath.includes('\0')) {
      throw new GitWorktreeError('INVALID_PATH', 'Path contains NUL byte', 400);
    }
    if (relPath && (isAbsoluteOrDrivePath(relPath) || hasParentTraversal(relPath))) {
      throw new GitWorktreeError('INVALID_PATH', `Invalid relative path: ${relPath}`, 400);
    }

    const realRoot = await fs.promises.realpath(worktreePath);
    const candidateDir = relPath ? path.resolve(realRoot, relPath) : realRoot;
    if (!isInsideRoot(candidateDir, realRoot, true)) {
      throw new GitWorktreeError('INVALID_PATH', `Path escapes worktree root: ${relPath}`, 400);
    }

    let realDir: string;
    try {
      realDir = await fs.promises.realpath(candidateDir);
    } catch {
      throw new GitWorktreeError('PATH_NOT_FOUND', `Directory not found: ${relPath}`, 400);
    }
    if (!isInsideRoot(realDir, realRoot, true)) {
      throw new GitWorktreeError('INVALID_PATH', `Symlink escapes worktree root: ${relPath}`, 400);
    }

    const dirents = await fs.promises.readdir(realDir, { withFileTypes: true });
    const entries: WorktreeFileEntry[] = [];

    for (const dirent of dirents) {
      if (dirent.name === '.git') continue;
      const fullPath = path.join(realDir, dirent.name);
      const entryRel = path.posix.join(relPath ? relPath.replace(/\\/g, '/') : '', dirent.name);

      let kind: 'file' | 'directory' = dirent.isDirectory() ? 'directory' : 'file';
      let size: number | undefined;

      try {
        const lstat = await fs.promises.lstat(fullPath);
        if (lstat.isDirectory()) {
          kind = 'directory';
        } else if (lstat.isFile()) {
          kind = 'file';
          size = lstat.size;
        } else if (lstat.isSymbolicLink()) {
          try {
            const targetReal = await fs.promises.realpath(fullPath);
            if (!isInsideRoot(targetReal, realRoot, true)) {
              continue;
            }
            const targetStat = await fs.promises.stat(targetReal);
            if (targetStat.isDirectory()) {
              kind = 'directory';
            } else {
              kind = 'file';
              size = targetStat.size;
            }
          } catch {
            // Skip broken symlinks
            continue;
          }
        }
      } catch {
        continue;
      }

      entries.push({
        name: dirent.name,
        path: entryRel,
        kind,
        ...(kind === 'file' && size !== undefined ? { size } : {}),
      });
    }

    entries.sort((a, b) => {
      if (a.kind !== b.kind) {
        return a.kind === 'directory' ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });

    return entries;
  }

  async getWorktreeDiff(worktreePath: string): Promise<WorktreeDiffResponse> {
    const [branch, headSha, stagedRes, unstagedRes, stagedStatRes, unstagedStatRes, statusRes] =
      await Promise.all([
        this.getCurrentBranch(worktreePath),
        this.getHeadSha(worktreePath),
        this.runExec('git', ['-C', worktreePath, 'diff', '--cached']).catch(() => ({
          stdout: '',
          stderr: '',
        })),
        this.runExec('git', ['-C', worktreePath, 'diff']).catch(() => ({
          stdout: '',
          stderr: '',
        })),
        this.runExec('git', ['-C', worktreePath, 'diff', '--cached', '--numstat']).catch(() => ({
          stdout: '',
          stderr: '',
        })),
        this.runExec('git', ['-C', worktreePath, 'diff', '--numstat']).catch(() => ({
          stdout: '',
          stderr: '',
        })),
        this.runExec('git', ['-C', worktreePath, 'status', '--porcelain=v1']).catch(() => ({
          stdout: '',
          stderr: '',
        })),
      ]);

    const parsedStatus = parsePorcelainStatus(statusRes.stdout);
    const changedFiles = new Set<string>(parsedStatus.untracked);
    const stagedNum = parseNumstat(stagedStatRes.stdout, changedFiles);
    const unstagedNum = parseNumstat(unstagedStatRes.stdout, changedFiles);

    return {
      branch,
      headSha,
      staged: stagedRes.stdout,
      unstaged: unstagedRes.stdout,
      untracked: parsedStatus.untracked,
      summary: {
        filesChanged: changedFiles.size,
        insertions: stagedNum.insertions + unstagedNum.insertions,
        deletions: stagedNum.deletions + unstagedNum.deletions,
      },
    };
  }

  async getWorktreeDiffSummary(worktreePath: string): Promise<{
    branch: string | null;
    headSha: string | null;
    untracked: string[];
    changedFiles: string[];
    summary: WorktreeDiffResponse['summary'];
  }> {
    const [branch, headSha, stagedStatRes, unstagedStatRes, statusRes] = await Promise.all([
      this.getCurrentBranch(worktreePath),
      this.getHeadSha(worktreePath),
      this.runExec('git', ['-C', worktreePath, 'diff', '--cached', '--numstat']).catch(() => ({
        stdout: '',
        stderr: '',
      })),
      this.runExec('git', ['-C', worktreePath, 'diff', '--numstat']).catch(() => ({
        stdout: '',
        stderr: '',
      })),
      this.runExec('git', ['-C', worktreePath, 'status', '--porcelain=v1']).catch(() => ({
        stdout: '',
        stderr: '',
      })),
    ]);

    const parsedStatus = parsePorcelainStatus(statusRes.stdout);
    const changedFiles = new Set<string>();
    const stagedNum = parseNumstat(stagedStatRes.stdout, changedFiles);
    const unstagedNum = parseNumstat(unstagedStatRes.stdout, changedFiles);
    for (const filePath of parsedStatus.untracked) changedFiles.add(filePath);
    const orderedChangedFiles = [...changedFiles];

    return {
      branch,
      headSha,
      untracked: parsedStatus.untracked,
      changedFiles: orderedChangedFiles,
      summary: {
        filesChanged: changedFiles.size,
        insertions: stagedNum.insertions + unstagedNum.insertions,
        deletions: stagedNum.deletions + unstagedNum.deletions,
      },
    };
  }

  async getPullRequestStatus(
    worktreePath: string,
    opts?: { refresh?: boolean },
  ): Promise<PrStatusCacheResult> {
    const cacheKey = normalizeForComparison(resolveRealPathSafe(worktreePath));
    const currentTime = this.now();

    if (!opts?.refresh) {
      const cached = this.prCache.get(cacheKey);
      if (cached && cached.expiresAt > currentTime) {
        return cached.value;
      }
    }

    const result = await ghPrLookupSemaphore(async (): Promise<PrStatusCacheResult> => {
      try {
        const res = await this.runExec('gh', ['pr', 'view', '--json', GH_PR_JSON_FIELDS], {
          cwd: worktreePath,
          timeout: GH_TIMEOUT_MS,
        });
        const parsed = JSON.parse(res.stdout) as RawGhPullRequest;
        return { ghAvailable: true, prStatus: mapGhPullRequest(parsed) };
      } catch (err) {
        const msg = formatErrorMessage(err);
        if (/no pull requests? found/i.test(msg)) {
          return { ghAvailable: true, prStatus: null };
        }
        return { ghAvailable: false, prStatus: null };
      }
    });

    this.prCache.set(cacheKey, {
      expiresAt: currentTime + PR_CACHE_TTL_MS,
      value: result,
    });
    return result;
  }

  async resolveRepoIdentity(worktreePath: string): Promise<RepoIdentity | null> {
    try {
      const res = await this.runExec('gh', ['repo', 'view', '--json', 'nameWithOwner,url'], {
        cwd: worktreePath,
        timeout: GH_TIMEOUT_MS,
      });
      const parsed = JSON.parse(res.stdout) as { nameWithOwner?: unknown; url?: unknown };
      const nameWithOwner =
        typeof parsed.nameWithOwner === 'string' ? parsed.nameWithOwner.trim() : '';
      const slashIdx = nameWithOwner.indexOf('/');
      if (slashIdx <= 0 || slashIdx >= nameWithOwner.length - 1) {
        return null;
      }
      const owner = nameWithOwner.slice(0, slashIdx).trim().toLowerCase();
      const repo = nameWithOwner
        .slice(slashIdx + 1)
        .trim()
        .toLowerCase();
      if (!owner || !repo || repo.includes('/')) {
        return null;
      }

      let host = 'github.com';
      if (typeof parsed.url === 'string' && parsed.url.trim().length > 0) {
        try {
          const u = new URL(parsed.url.trim());
          if (u.hostname) {
            host = u.hostname.toLowerCase();
          }
        } catch {
          // Keep default github.com
        }
      }

      return { host, owner, repo };
    } catch {
      return null;
    }
  }

  async listPullRequestsForHead(
    worktreePath: string,
    headRefName: string,
  ): Promise<PrListForHeadResult> {
    const trimmedHead = headRefName.trim();
    if (!trimmedHead) {
      return { ghAvailable: true, pullRequests: [] };
    }
    assertValidGitBranchName(trimmedHead, 'head branch');

    return ghPrLookupSemaphore(async (): Promise<PrListForHeadResult> => {
      try {
        const openRes = await this.runExec(
          'gh',
          ['pr', 'list', '--head', trimmedHead, '--state', 'open', '--json', GH_PR_JSON_FIELDS],
          { cwd: worktreePath, timeout: GH_TIMEOUT_MS },
        );
        const openParsed = JSON.parse(openRes.stdout) as RawGhPullRequest[];
        if (Array.isArray(openParsed) && openParsed.length > 0) {
          return {
            ghAvailable: true,
            pullRequests: openParsed.map(mapGhPullRequest),
          };
        }

        const allRes = await this.runExec(
          'gh',
          [
            'pr',
            'list',
            '--head',
            trimmedHead,
            '--state',
            'all',
            '--limit',
            '20',
            '--json',
            GH_PR_JSON_FIELDS,
          ],
          { cwd: worktreePath, timeout: GH_TIMEOUT_MS },
        );
        const allParsed = JSON.parse(allRes.stdout) as RawGhPullRequest[];
        const historical = Array.isArray(allParsed)
          ? allParsed
              .filter((item) => item.state === 'MERGED' || item.state === 'CLOSED')
              .map(mapGhPullRequest)
          : [];
        if (historical.length === 0) {
          return { ghAvailable: true, pullRequests: [] };
        }
        historical.sort((a, b) => {
          const aTime = a.updatedAt ? Date.parse(a.updatedAt) : Number.NEGATIVE_INFINITY;
          const bTime = b.updatedAt ? Date.parse(b.updatedAt) : Number.NEGATIVE_INFINITY;
          const safeA = Number.isNaN(aTime) ? Number.NEGATIVE_INFINITY : aTime;
          const safeB = Number.isNaN(bTime) ? Number.NEGATIVE_INFINITY : bTime;
          if (safeA !== safeB) return safeB - safeA;
          return b.number - a.number;
        });
        return {
          ghAvailable: true,
          pullRequests: historical.slice(0, 1),
        };
      } catch {
        return { ghAvailable: false, pullRequests: [] };
      }
    });
  }

  async getPullRequestByIdentity(
    identity: { host: string; owner: string; repo: string; number: number },
    opts?: { refresh?: boolean },
  ): Promise<PrIdentityLookupResult> {
    const host = identity.host.trim().toLowerCase();
    const owner = identity.owner.trim().toLowerCase();
    const repo = identity.repo.trim().toLowerCase();
    const repoSlug = `${host}/${owner}/${repo}`;
    const cacheKey = `identity:${repoSlug}#${identity.number}`;
    const currentTime = this.now();

    if (!opts?.refresh) {
      const cached = this.prIdentityCache.get(cacheKey);
      if (cached && cached.expiresAt > currentTime) {
        return cached.value;
      }
    }

    const result = await ghPrLookupSemaphore(async (): Promise<PrIdentityLookupResult> => {
      try {
        const res = await this.runExec(
          'gh',
          ['pr', 'view', String(identity.number), '--repo', repoSlug, '--json', GH_PR_JSON_FIELDS],
          { timeout: GH_TIMEOUT_MS },
        );
        const parsed = JSON.parse(res.stdout) as RawGhPullRequest;
        return { ghAvailable: true, prStatus: mapGhPullRequest(parsed) };
      } catch (err) {
        const msg = formatErrorMessage(err);
        if (isGhNotFoundError(msg)) {
          return { ghAvailable: true, notFound: true, prStatus: null };
        }
        return { ghAvailable: false, prStatus: null };
      }
    });

    this.prIdentityCache.set(cacheKey, {
      expiresAt: currentTime + PR_CACHE_TTL_MS,
      value: result,
    });
    return result;
  }

  async resolveWorktreeGitDirs(
    worktreePath: string,
  ): Promise<{ gitDir: string; gitCommonDir: string } | null> {
    try {
      const res = await this.runExec(
        'git',
        ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'],
        { cwd: worktreePath },
      );
      const lines = res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const rawGitDir = lines[0];
      const rawCommonDir = lines[1];
      if (!rawGitDir || !rawCommonDir) return null;
      return {
        gitDir: resolveRealPathSafe(rawGitDir),
        gitCommonDir: resolveRealPathSafe(rawCommonDir),
      };
    } catch {
      return null;
    }
  }

  public async assertCleanWorktree(worktreePath: string): Promise<void> {
    let res: ExecFileResult;
    try {
      res = await this.runExec('git', ['-C', worktreePath, 'status', '--porcelain=v1']);
    } catch (err) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        `Failed to inspect worktree status before pull: ${formatErrorMessage(err)}`,
        500,
      );
    }
    const parsed = parsePorcelainStatus(res.stdout);
    if (parsed.stagedCount > 0 || parsed.unstagedCount > 0 || parsed.untrackedCount > 0) {
      const parts: string[] = [];
      if (parsed.stagedCount > 0) parts.push(`${parsed.stagedCount} staged`);
      if (parsed.unstagedCount > 0) parts.push(`${parsed.unstagedCount} unstaged`);
      if (parsed.untrackedCount > 0) parts.push(`${parsed.untrackedCount} untracked`);
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        `Refusing to pull into a dirty worktree (${parts.join(', ')}). Commit or stash your changes first.`,
        409,
      );
    }
  }

  async fetchWorktree(params: {
    worktreePath: string;
    remote?: string;
    branch?: string;
    prune?: boolean;
  }): Promise<FetchWorktreeResponse> {
    const remote = assertValidGitRemoteName(params.remote ?? 'origin');
    const branch =
      params.branch !== undefined ? assertValidGitBranchName(params.branch) : undefined;
    const prune = Boolean(params.prune);

    const gitArgs = ['fetch'];
    if (prune) {
      gitArgs.push('--prune');
    }
    gitArgs.push('--', remote);
    if (branch) {
      gitArgs.push(branch);
    }

    try {
      const res = await this.runExec('git', gitArgs, {
        cwd: params.worktreePath,
        timeout: GIT_PUSH_TIMEOUT_MS,
      });
      const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n');
      return {
        remote,
        ...(branch ? { branch } : {}),
        ...(prune ? { pruned: true } : {}),
        fetched: true,
        output: combined,
      };
    } catch (err) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        `git fetch failed: ${formatErrorMessage(err)}`,
        500,
      );
    }
  }

  async pullWorktreeBranch(params: {
    worktreePath: string;
    remote?: string;
    branch?: string;
    rebase?: boolean;
  }): Promise<PullWorktreeBranchResponse> {
    const remote = assertValidGitRemoteName(params.remote ?? 'origin');
    const currentBranch = await this.getCurrentBranch(params.worktreePath);
    if (!currentBranch) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        'Cannot pull into a detached HEAD. Checkout a branch first.',
        400,
      );
    }
    assertValidGitBranchName(currentBranch);

    const remoteBranch =
      params.branch !== undefined ? assertValidGitBranchName(params.branch) : currentBranch;

    await this.assertCleanWorktree(params.worktreePath);

    const rebase = Boolean(params.rebase);
    const mode: 'ff-only' | 'rebase' = rebase ? 'rebase' : 'ff-only';
    const gitArgs = rebase
      ? ['pull', '--rebase', '--', remote, remoteBranch]
      : ['pull', '--ff-only', '--', remote, remoteBranch];

    const headBefore = await this.getHeadSha(params.worktreePath);

    try {
      const res = await this.runExec('git', gitArgs, {
        cwd: params.worktreePath,
        timeout: GIT_PUSH_TIMEOUT_MS,
      });
      const headAfter = await this.getHeadSha(params.worktreePath);
      const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n');
      const updated =
        headBefore !== null && headAfter !== null
          ? headBefore !== headAfter
          : !/already up to date/i.test(combined);
      return {
        branch: currentBranch,
        remote,
        remoteBranch,
        mode,
        pulled: true,
        headBefore,
        headAfter,
        updated,
        output: combined,
      };
    } catch (err) {
      const msg = formatErrorMessage(err);
      if (
        !rebase &&
        /not possible to fast-forward|diverging branches|cannot fast-forward/i.test(msg)
      ) {
        throw new GitWorktreeError(
          'WORKTREE_ERROR',
          `git pull --ff-only failed because the branch cannot be fast-forwarded (pass rebase: true or use fetch_worktree + git rebase): ${msg}`,
          409,
        );
      }
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        `git pull ${rebase ? '--rebase' : '--ff-only'} failed: ${msg}`,
        500,
      );
    }
  }

  async pushWorktreeBranch(params: {
    worktreePath: string;
    defaultBranch: string;
    remote?: string;
    force?: boolean;
  }): Promise<PushWorktreeBranchResponse> {
    const remote = assertValidGitRemoteName(params.remote ?? 'origin');

    const branch = await this.getCurrentBranch(params.worktreePath);
    if (!branch) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        'Cannot push from a detached HEAD. Checkout a feature branch first.',
        400,
      );
    }
    if (branch === params.defaultBranch) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        `Refusing to push directly to default branch "${params.defaultBranch}" from Code Session.`,
        400,
      );
    }
    assertValidGitBranchName(branch);
    assertValidGitBranchName(params.defaultBranch, 'default branch');

    const force = Boolean(params.force);
    const gitArgs = force
      ? ['push', '--force-with-lease', '-u', '--', remote, branch]
      : ['push', '-u', '--', remote, branch];

    try {
      const res = await this.runExec('git', gitArgs, {
        cwd: params.worktreePath,
        timeout: GIT_PUSH_TIMEOUT_MS,
      });
      this.invalidatePrCache(params.worktreePath);
      const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n');
      return {
        branch,
        remote,
        pushed: true,
        ...(force ? { forced: true } : {}),
        output: combined,
      };
    } catch (err) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        `git push failed: ${formatErrorMessage(err)}`,
        500,
      );
    }
  }

  async openOrEditPullRequest(params: {
    worktreePath: string;
    defaultBranch: string;
    title: string;
    body?: string;
    draft?: boolean;
    base?: string;
    pushFirst?: boolean;
    forcePush?: boolean;
  }): Promise<OpenPullRequestResponse> {
    if (params.forcePush && !params.pushFirst) {
      throw new GitWorktreeError('WORKTREE_ERROR', 'forcePush requires pushFirst: true.', 400);
    }

    const currentBranch = await this.getCurrentBranch(params.worktreePath);
    if (!currentBranch) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        'Cannot open a pull request from a detached HEAD.',
        400,
      );
    }
    const branch = assertValidGitBranchName(currentBranch);
    const defaultBranch = assertValidGitBranchName(params.defaultBranch, 'base branch');
    if (branch === defaultBranch) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        `Refusing to open a pull request from default branch "${defaultBranch}".`,
        400,
      );
    }
    assertValidGitBranchName(branch);
    if (params.base) {
      assertValidGitBranchName(params.base, 'base branch');
    }
    assertValidGitBranchName(params.defaultBranch, 'default branch');

    let pushed = false;
    if (params.pushFirst) {
      await this.pushWorktreeBranch({
        worktreePath: params.worktreePath,
        defaultBranch: params.defaultBranch,
        ...(params.forcePush ? { force: true } : {}),
      });
      pushed = true;
    }

    const existing = await this.getPullRequestStatus(params.worktreePath, { refresh: true });
    let action: 'created' | 'updated' = 'created';

    if (existing.prStatus && existing.prStatus.state === 'OPEN') {
      action = 'updated';
      const args = ['pr', 'edit', String(existing.prStatus.number), '--title', params.title];
      if (params.body !== undefined) {
        args.push('--body', params.body);
      }
      if (params.base) {
        args.push('--base', assertValidGitBranchName(params.base, 'base branch'));
      }
      try {
        await this.runExec('gh', args, {
          cwd: params.worktreePath,
          timeout: GH_MUTATE_TIMEOUT_MS,
        });
      } catch (err) {
        throw new GitWorktreeError(
          'WORKTREE_ERROR',
          `gh pr edit failed: ${formatErrorMessage(err)}`,
          500,
        );
      }
    } else {
      const baseBranch = assertValidGitBranchName(params.base ?? defaultBranch, 'base branch');
      const args = [
        'pr',
        'create',
        '--title',
        params.title,
        '--body',
        params.body ?? '',
        '--base',
        baseBranch,
        '--head',
        branch,
      ];
      if (params.draft) {
        args.push('--draft');
      }
      try {
        await this.runExec('gh', args, {
          cwd: params.worktreePath,
          timeout: GH_MUTATE_TIMEOUT_MS,
        });
      } catch (err) {
        throw new GitWorktreeError(
          'WORKTREE_ERROR',
          `gh pr create failed: ${formatErrorMessage(err)}`,
          500,
        );
      }
    }

    const refreshed = await this.getPullRequestStatus(params.worktreePath, { refresh: true });
    if (!refreshed.prStatus) {
      throw new GitWorktreeError(
        'WORKTREE_ERROR',
        `Pull request ${action}, but failed to fetch updated PR status via gh pr view.`,
        500,
      );
    }
    return {
      action,
      prStatus: refreshed.prStatus,
      ...(pushed ? { pushed: true } : {}),
    };
  }

  invalidatePrCache(worktreePath?: string): void {
    if (!worktreePath) {
      this.prCache.clear();
      this.prIdentityCache.clear();
      return;
    }
    const cacheKey = normalizeForComparison(resolveRealPathSafe(worktreePath));
    this.prCache.delete(cacheKey);
  }

  private pickFreeDirectory(parentDir: string, baseSlug: string): string {
    let candidate = baseSlug;
    let suffix = 1;
    while (fs.existsSync(path.join(parentDir, candidate))) {
      suffix += 1;
      candidate = `${baseSlug}-${suffix}`;
    }
    return path.join(parentDir, candidate);
  }

  private async copyDirectorySafe(
    realSrcDir: string,
    destDir: string,
    realPrimaryRoot: string,
    realTargetRoot: string,
    warnings: string[],
    visitedDirs: Set<string>,
  ): Promise<void> {
    const normSrc = normalizeForComparison(realSrcDir);
    if (visitedDirs.has(normSrc)) {
      return;
    }
    visitedDirs.add(normSrc);

    if (!isInsideRoot(destDir, realTargetRoot, false)) {
      warnings.push(`Skipped unsafe .worktreeinclude destination: ${destDir}`);
      return;
    }

    await fs.promises.mkdir(destDir, { recursive: true });
    const dirents = await fs.promises.readdir(realSrcDir, { withFileTypes: true });

    for (const dirent of dirents) {
      const childSrc = path.join(realSrcDir, dirent.name);
      const childDest = path.join(destDir, dirent.name);

      let lstat: fs.Stats;
      try {
        lstat = await fs.promises.lstat(childSrc);
      } catch {
        continue;
      }

      let realChild: string;
      try {
        realChild = await fs.promises.realpath(childSrc);
      } catch {
        warnings.push(`Skipped broken symlink inside .worktreeinclude directory: ${dirent.name}`);
        continue;
      }

      if (!isInsideRoot(realChild, realPrimaryRoot, true)) {
        warnings.push(`Skipped escaping symlink inside .worktreeinclude directory: ${childSrc}`);
        continue;
      }

      if (lstat.isDirectory()) {
        await this.copyDirectorySafe(
          realChild,
          childDest,
          realPrimaryRoot,
          realTargetRoot,
          warnings,
          visitedDirs,
        );
      } else if (lstat.isSymbolicLink()) {
        const targetStat = await fs.promises.stat(realChild);
        if (targetStat.isDirectory()) {
          await this.copyDirectorySafe(
            realChild,
            childDest,
            realPrimaryRoot,
            realTargetRoot,
            warnings,
            visitedDirs,
          );
        } else {
          await fs.promises.copyFile(realChild, childDest);
        }
      } else if (lstat.isFile()) {
        await fs.promises.copyFile(realChild, childDest);
      }
    }
  }

  public async getCurrentBranch(repoPath: string): Promise<string | null> {
    try {
      const res = await this.runExec('git', ['-C', repoPath, 'symbolic-ref', '--short', 'HEAD']);
      const branch = res.stdout.trim();
      return branch.length > 0 ? branch : null;
    } catch {
      return null;
    }
  }

  public async refExists(repoRoot: string, ref: string): Promise<boolean> {
    const trimmed = ref.trim();
    if (!trimmed) return false;
    try {
      await this.runExec('git', [
        '-C',
        repoRoot,
        'rev-parse',
        '--verify',
        '--quiet',
        `${trimmed}^{commit}`,
      ]);
      return true;
    } catch {
      return false;
    }
  }

  private async getHeadSha(repoPath: string): Promise<string | null> {
    try {
      const res = await this.runExec('git', ['-C', repoPath, 'rev-parse', 'HEAD']);
      const sha = res.stdout.trim();
      return sha.length > 0 ? sha : null;
    } catch {
      return null;
    }
  }

  private async detectDefaultBranch(
    repoRoot: string,
    currentBranch: string | null,
  ): Promise<string> {
    try {
      const res = await this.runExec('git', [
        '-C',
        repoRoot,
        'symbolic-ref',
        'refs/remotes/origin/HEAD',
      ]);
      const ref = res.stdout.trim();
      const prefix = 'refs/remotes/origin/';
      if (ref.startsWith(prefix) && ref.length > prefix.length) {
        return ref.slice(prefix.length);
      }
    } catch {
      // No origin/HEAD configured
    }

    if (await this.localBranchExists(repoRoot, 'main')) {
      return 'main';
    }
    if (await this.localBranchExists(repoRoot, 'master')) {
      return 'master';
    }
    if (currentBranch) {
      return currentBranch;
    }
    return 'main';
  }

  private async localBranchExists(repoRoot: string, branchName: string): Promise<boolean> {
    try {
      await this.runExec('git', [
        '-C',
        repoRoot,
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${branchName}`,
      ]);
      return true;
    } catch {
      return false;
    }
  }

  public async getBranchCommitSummary(
    worktreePath: string,
    baseRef: string,
  ): Promise<BranchCommitSummary | null> {
    if (!fs.existsSync(worktreePath)) return null;
    const branch = await this.getCurrentBranch(worktreePath);
    const trimmedBase = baseRef.trim();
    if (!trimmedBase) return null;

    let resolvedBase: string | null = null;
    for (const candidate of [trimmedBase, `origin/${trimmedBase}`]) {
      if (await this.refExists(worktreePath, candidate)) {
        resolvedBase = candidate;
        break;
      }
    }
    if (!resolvedBase) return null;

    let commitsAhead: number;
    try {
      const countRes = await this.runExec('git', [
        '-C',
        worktreePath,
        'rev-list',
        '--count',
        `${resolvedBase}..HEAD`,
      ]);
      const parsed = Number.parseInt(countRes.stdout.trim(), 10);
      commitsAhead = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    } catch {
      return null;
    }

    let filesChanged = 0;
    let insertions = 0;
    let deletions = 0;
    if (commitsAhead > 0) {
      try {
        const numstatRes = await this.runExec('git', [
          '-C',
          worktreePath,
          'diff',
          '--numstat',
          `${resolvedBase}...HEAD`,
        ]);
        const changedFiles = new Set<string>();
        const totals = parseNumstat(numstatRes.stdout, changedFiles);
        filesChanged = changedFiles.size;
        insertions = totals.insertions;
        deletions = totals.deletions;
      } catch {
        // Best-effort diffstat
      }
    }

    let pushed = false;
    let unpushedCommits = commitsAhead;
    if (branch) {
      const remoteRef = `refs/remotes/origin/${branch}`;
      const hasRemoteBranch = await this.refExists(worktreePath, remoteRef);
      if (hasRemoteBranch) {
        try {
          const unpushedRes = await this.runExec('git', [
            '-C',
            worktreePath,
            'rev-list',
            '--count',
            `${remoteRef}..HEAD`,
          ]);
          const parsed = Number.parseInt(unpushedRes.stdout.trim(), 10);
          unpushedCommits = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
          pushed = unpushedCommits === 0;
        } catch {
          pushed = false;
        }
      }
    }

    return {
      branch,
      baseRef: resolvedBase,
      commitsAhead,
      filesChanged,
      insertions,
      deletions,
      pushed,
      unpushedCommits,
    };
  }

  /**
   * Counts commits on HEAD that are not reachable from any existing ref in
   * `candidateRefs` (e.g. origin/<branch>, <defaultBranch>, origin/<defaultBranch>,
   * or a parent branch). Returns 0 when HEAD is already integrated/pushed or
   * when none of the candidate refs exist.
   */
  public async countUnintegratedCommits(
    worktreePath: string,
    candidateRefs: readonly string[],
  ): Promise<number> {
    if (!fs.existsSync(worktreePath)) return 0;
    const existingRefs: string[] = [];
    const seen = new Set<string>();
    for (const raw of candidateRefs) {
      const ref = raw.trim();
      if (!ref || seen.has(ref)) continue;
      seen.add(ref);
      if (await this.refExists(worktreePath, ref)) {
        existingRefs.push(ref);
      }
    }
    if (existingRefs.length === 0) return 0;
    try {
      const res = await this.runExec('git', [
        '-C',
        worktreePath,
        'rev-list',
        '--count',
        'HEAD',
        '--not',
        ...existingRefs,
      ]);
      const parsed = Number.parseInt(res.stdout.trim(), 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    } catch {
      return 0;
    }
  }

  private async resolveManagedWorktreeBaseRef(
    repoRoot: string,
    baseBranch: string | undefined,
    defaultBranch: string,
  ): Promise<string> {
    if (baseBranch) {
      return this.requireExplicitBaseRef(repoRoot, baseBranch);
    }
    const preferred = assertValidGitBranchName(defaultBranch, 'base branch');
    return assertValidGitBranchName(await this.resolveBaseRef(repoRoot, preferred), 'base branch');
  }

  private async requireExplicitBaseRef(repoRoot: string, explicitRef: string): Promise<string> {
    const trimmed = assertValidGitBranchName(explicitRef, 'base branch');
    if (!(await this.refExists(repoRoot, trimmed))) {
      throw new GitWorktreeError('WORKTREE_ERROR', `Base branch or ref not found: ${trimmed}`, 400);
    }
    return trimmed;
  }

  private async resolveBaseRef(repoRoot: string, preferredRef: string): Promise<string> {
    try {
      await this.runExec('git', [
        '-C',
        repoRoot,
        'rev-parse',
        '--verify',
        '--quiet',
        `${preferredRef}^{commit}`,
      ]);
      return preferredRef;
    } catch {
      return 'HEAD';
    }
  }
}
