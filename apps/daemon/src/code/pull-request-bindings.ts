import {
  computePullRequestGlance,
  type CodeSessionMountDetail,
  type PullRequestBinding,
  type PullRequestIdentity,
  type PullRequestStatus,
  type Worktree,
} from '@singularity/contracts';
import type {
  PullRequestBindingRecord,
  PullRequestBindingSnapshotPatch,
} from '@singularity/storage';

const SHORT_PR_REF_RE = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)#([1-9]\d*)$/;
const PR_URL_PATH_RE = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)(?:\/.*)?$/;

export function normalizePullRequestIdentity(identity: PullRequestIdentity): PullRequestIdentity {
  return {
    host: identity.host.trim().toLowerCase(),
    owner: identity.owner.trim().toLowerCase(),
    repo: identity.repo.trim().toLowerCase(),
    number: identity.number,
  };
}

export function pullRequestIdentityKey(identity: PullRequestIdentity): string {
  const n = normalizePullRequestIdentity(identity);
  return `${n.host}/${n.owner}/${n.repo}#${n.number}`;
}

export function pullRequestIdentitiesEqual(
  a: PullRequestIdentity,
  b: PullRequestIdentity,
): boolean {
  return (
    a.host.toLowerCase() === b.host.toLowerCase() &&
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    a.repo.toLowerCase() === b.repo.toLowerCase() &&
    a.number === b.number
  );
}

/**
 * Extracts base repo host/owner/repo and PR number from a GitHub PR URL.
 * Rejects issue URLs, non-PR paths, and invalid PR numbers.
 */
export function parsePullRequestIdentityFromUrl(rawUrl: string): PullRequestIdentity | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  const host = parsed.hostname.trim().toLowerCase();
  if (!host) return null;

  const match = PR_URL_PATH_RE.exec(parsed.pathname);
  if (!match) return null;

  const rawOwner = match[1];
  const rawRepo = match[2];
  const rawNumber = match[3];
  if (!rawOwner || !rawRepo || !rawNumber) return null;

  let owner: string;
  let repo: string;
  try {
    owner = decodeURIComponent(rawOwner).trim().toLowerCase();
    repo = decodeURIComponent(rawRepo).trim().toLowerCase();
  } catch {
    return null;
  }

  if (!owner || !repo) return null;
  const number = Number.parseInt(rawNumber, 10);
  if (!Number.isSafeInteger(number) || number <= 0) return null;

  return { host, owner, repo, number };
}

/**
 * Parses a human-supplied Pull Request reference:
 * - Short form: `owner/repo#number` (uses `defaultHost`, default `github.com`)
 * - Full URL: `https://<host>/<owner>/<repo>/pull/<number>` (optional subpaths/query/fragment)
 */
export function parsePullRequestRef(
  ref: string,
  defaultHost = 'github.com',
): PullRequestIdentity | null {
  const trimmed = ref.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  const shortMatch = SHORT_PR_REF_RE.exec(trimmed);
  if (shortMatch) {
    const owner = shortMatch[1]?.toLowerCase();
    const repo = shortMatch[2]?.toLowerCase();
    const rawNumber = shortMatch[3];
    if (!owner || !repo || !rawNumber) return null;
    const number = Number.parseInt(rawNumber, 10);
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    const host = defaultHost.trim().toLowerCase() || 'github.com';
    return { host, owner, repo, number };
  }

  return parsePullRequestIdentityFromUrl(trimmed);
}

export function toPullRequestBinding(record: PullRequestBindingRecord): PullRequestBinding {
  return {
    host: record.host,
    owner: record.owner,
    repo: record.repo,
    number: record.number,
    url: record.url,
    title: record.title,
    state: record.state,
    isDraft: record.isDraft,
    reviewDecision: record.reviewDecision,
    checksStatus: record.checksStatus,
    mergeable: record.mergeable,
    mergeStateStatus: record.mergeStateStatus,
    headRefName: record.headRefName,
    baseRefName: record.baseRefName,
    githubUpdatedAt: record.githubUpdatedAt,
    origin: record.origin,
    fetchedAt: record.fetchedAt,
    glance: computePullRequestGlance({
      state: record.state,
      isDraft: record.isDraft,
      reviewDecision: record.reviewDecision,
      checksStatus: record.checksStatus,
      mergeable: record.mergeable,
      mergeStateStatus: record.mergeStateStatus,
    }),
  };
}

export function toPullRequestSnapshotPatch(
  prStatus: PullRequestStatus,
  fetchedAt: string,
): PullRequestBindingSnapshotPatch {
  return {
    url: prStatus.url,
    title: prStatus.title,
    state: prStatus.state,
    isDraft: Boolean(prStatus.isDraft),
    reviewDecision: prStatus.reviewDecision ?? null,
    checksStatus: prStatus.checksStatus ?? null,
    mergeable: prStatus.mergeable ?? null,
    mergeStateStatus: prStatus.mergeStateStatus ?? null,
    headRefName: prStatus.headRefName ?? null,
    baseRefName: prStatus.baseRefName ?? null,
    githubUpdatedAt: prStatus.updatedAt ?? null,
    fetchedAt,
  };
}

/**
 * Selects the Default Worktree for a Code Session (§3.2):
 * mounts ordered by `mountedAt` ascending, first with `worktree.origin === 'managed'`,
 * else earliest mount.
 */
export function selectDefaultWorktree(
  mounts: readonly CodeSessionMountDetail[],
): Worktree | null {
  if (mounts.length === 0) return null;
  const sorted = [...mounts].sort((a, b) => a.mountedAt.localeCompare(b.mountedAt));
  const managed = sorted.find((m) => m.worktree.origin === 'managed');
  return managed?.worktree ?? sorted[0]?.worktree ?? null;
}

/**
 * Simple FIFO async concurrency limiter.
 */
export function createConcurrencyLimiter(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
  const max = Math.max(1, Math.floor(limit));
  let active = 0;
  const queue: Array<() => void> = [];

  const next = () => {
    while (active < max && queue.length > 0) {
      const start = queue.shift();
      if (start) start();
    }
  };

  return <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = () => {
        active += 1;
        fn().then(
          (value) => {
            active -= 1;
            next();
            resolve(value);
          },
          (err) => {
            active -= 1;
            next();
            reject(err);
          },
        );
      };
      queue.push(run);
      next();
    });
}
