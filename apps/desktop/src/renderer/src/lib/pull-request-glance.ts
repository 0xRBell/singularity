import type {
  PullRequestBinding,
  PullRequestGlance,
  PullRequestIdentity,
} from '@singularity/contracts';

export type PullRequestGlanceIconKey = 'draft' | 'open' | 'merged' | 'closed';

export const PR_GLANCE_LABELS: Record<PullRequestGlance, string> = {
  draft: 'Draft',
  open: 'Open',
  checks_pending: 'Checks pending',
  checks_failing: 'Checks failing',
  changes_requested: 'Changes requested',
  conflicts: 'Conflicts',
  ready: 'Ready',
  merged: 'Merged',
  closed: 'Closed',
};

export const PR_GLANCE_COLOR_CLASSES: Record<PullRequestGlance, string> = {
  ready: 'text-success',
  checks_pending: 'text-warning',
  changes_requested: 'text-warning',
  conflicts: 'text-error',
  checks_failing: 'text-error',
  merged: 'text-primary',
  draft: 'text-base-content/45',
  open: 'text-base-content/45',
  closed: 'text-base-content/45',
};

export const PR_GLANCE_ICON_KEYS: Record<PullRequestGlance, PullRequestGlanceIconKey> = {
  draft: 'draft',
  merged: 'merged',
  closed: 'closed',
  open: 'open',
  ready: 'open',
  checks_pending: 'open',
  checks_failing: 'open',
  changes_requested: 'open',
  conflicts: 'open',
};

export function getPullRequestGlanceLabel(glance: PullRequestGlance): string {
  return PR_GLANCE_LABELS[glance];
}

export function getPullRequestGlanceColorClass(glance: PullRequestGlance): string {
  return PR_GLANCE_COLOR_CLASSES[glance];
}

export function getPullRequestGlanceIconKey(glance: PullRequestGlance): PullRequestGlanceIconKey {
  return PR_GLANCE_ICON_KEYS[glance];
}

export function truncatePrTitle(title: string, max = 48): string {
  if (max <= 0) return '';
  if (title.length <= max) return title;
  if (max === 1) return '…';
  return `${title.slice(0, max - 1).trimEnd()}…`;
}

export function isSamePullRequestIdentity(
  a: PullRequestIdentity | null | undefined,
  b: PullRequestIdentity | null | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.host.toLowerCase() === b.host.toLowerCase() &&
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    a.repo.toLowerCase() === b.repo.toLowerCase() &&
    a.number === b.number
  );
}

function compareByGithubUpdatedDesc(a: PullRequestBinding, b: PullRequestBinding): number {
  const aTime = a.githubUpdatedAt ? Date.parse(a.githubUpdatedAt) : Number.NEGATIVE_INFINITY;
  const bTime = b.githubUpdatedAt ? Date.parse(b.githubUpdatedAt) : Number.NEGATIVE_INFINITY;
  const safeA = Number.isNaN(aTime) ? Number.NEGATIVE_INFINITY : aTime;
  const safeB = Number.isNaN(bTime) ? Number.NEGATIVE_INFINITY : bTime;
  if (safeA !== safeB) return safeB - safeA;
  return b.number - a.number;
}

export function orderPullRequestBindingsForDisclosure(
  bindings: readonly PullRequestBinding[],
  primary: PullRequestBinding | null | undefined,
): PullRequestBinding[] {
  if (bindings.length === 0) return [];
  if (!primary) return [...bindings].sort(compareByGithubUpdatedDesc);

  const primaryItems: PullRequestBinding[] = [];
  const restItems: PullRequestBinding[] = [];

  for (const item of bindings) {
    if (isSamePullRequestIdentity(item, primary)) {
      primaryItems.push(item);
    } else {
      restItems.push(item);
    }
  }

  restItems.sort(compareByGithubUpdatedDesc);
  return [...primaryItems, ...restItems];
}

export function formatPrExtraCount(bindingsLength: number): string | null {
  return bindingsLength > 1 ? `+${bindingsLength - 1}` : null;
}
