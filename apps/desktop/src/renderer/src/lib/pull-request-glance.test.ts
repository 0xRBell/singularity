import { describe, expect, it } from 'vitest';
import type { PullRequestBinding, PullRequestGlance } from '@singularity/contracts';
import {
  formatPrExtraCount,
  getPullRequestGlanceColorClass,
  getPullRequestGlanceIconKey,
  getPullRequestGlanceLabel,
  isSamePullRequestIdentity,
  orderPullRequestBindingsForDisclosure,
  truncatePrTitle,
} from './pull-request-glance';

function makeBinding(overrides: Partial<PullRequestBinding> = {}): PullRequestBinding {
  return {
    host: 'github.com',
    owner: '0xrbell',
    repo: 'singularity',
    number: 1,
    url: 'https://github.com/0xRBell/singularity/pull/1',
    title: 'Fix auth redirect',
    state: 'OPEN',
    isDraft: false,
    reviewDecision: 'APPROVED',
    checksStatus: 'passing',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    headRefName: 'fix-auth',
    baseRefName: 'main',
    githubUpdatedAt: '2026-12-21T10:00:00.000Z',
    origin: 'lookup',
    fetchedAt: '2026-12-21T10:05:00.000Z',
    glance: 'ready',
    ...overrides,
  };
}

describe('pull-request-glance helpers', () => {
  it('maps all 9 glance states to exact short labels, colors, and icon keys', () => {
    const expected: Array<{
      glance: PullRequestGlance;
      label: string;
      color: string;
      icon: 'draft' | 'open' | 'merged' | 'closed';
    }> = [
      { glance: 'draft', label: 'Draft', color: 'text-base-content/45', icon: 'draft' },
      { glance: 'open', label: 'Open', color: 'text-base-content/45', icon: 'open' },
      { glance: 'checks_pending', label: 'Checks pending', color: 'text-warning', icon: 'open' },
      { glance: 'checks_failing', label: 'Checks failing', color: 'text-error', icon: 'open' },
      {
        glance: 'changes_requested',
        label: 'Changes requested',
        color: 'text-warning',
        icon: 'open',
      },
      { glance: 'conflicts', label: 'Conflicts', color: 'text-error', icon: 'open' },
      { glance: 'ready', label: 'Ready', color: 'text-success', icon: 'open' },
      { glance: 'merged', label: 'Merged', color: 'text-primary', icon: 'merged' },
      { glance: 'closed', label: 'Closed', color: 'text-base-content/45', icon: 'closed' },
    ];

    for (const row of expected) {
      expect(getPullRequestGlanceLabel(row.glance)).toBe(row.label);
      expect(getPullRequestGlanceColorClass(row.glance)).toBe(row.color);
      expect(getPullRequestGlanceIconKey(row.glance)).toBe(row.icon);
    }
  });

  it('truncates titles longer than 48 characters with an ellipsis', () => {
    const exact48 = 'a'.repeat(48);
    expect(truncatePrTitle(exact48)).toBe(exact48);
    expect(truncatePrTitle('Short PR')).toBe('Short PR');

    const long = 'Implement durable pull request bindings and rail glance indicators cleanly';
    const truncated = truncatePrTitle(long);
    expect(truncated.length).toBeLessThanOrEqual(48);
    expect(truncated.endsWith('…')).toBe(true);
  });

  it('compares pull request identity case-insensitively on host/owner/repo and exact number', () => {
    const a = { host: 'GitHub.com', owner: '0xRBell', repo: 'Singularity', number: 42 };
    const b = { host: 'github.com', owner: '0xrbell', repo: 'singularity', number: 42 };
    const c = { host: 'github.com', owner: '0xrbell', repo: 'singularity', number: 43 };
    const d = { host: 'ghe.example.com', owner: '0xrbell', repo: 'singularity', number: 42 };

    expect(isSamePullRequestIdentity(a, b)).toBe(true);
    expect(isSamePullRequestIdentity(a, c)).toBe(false);
    expect(isSamePullRequestIdentity(a, d)).toBe(false);
    expect(isSamePullRequestIdentity(a, null)).toBe(false);
  });

  it('orders primary first, then remaining by githubUpdatedAt descending with higher number tie-breaker', () => {
    const oldest = makeBinding({
      number: 10,
      githubUpdatedAt: '2026-12-20T08:00:00.000Z',
    });
    const newest = makeBinding({
      number: 12,
      githubUpdatedAt: '2026-12-21T12:00:00.000Z',
    });
    const tiedLow = makeBinding({
      number: 14,
      githubUpdatedAt: '2026-12-21T11:00:00.000Z',
    });
    const tiedHigh = makeBinding({
      number: 15,
      githubUpdatedAt: '2026-12-21T11:00:00.000Z',
    });
    const missingDate = makeBinding({
      number: 2,
      githubUpdatedAt: null,
    });

    const ordered = orderPullRequestBindingsForDisclosure(
      [missingDate, oldest, tiedLow, newest, tiedHigh],
      oldest,
    );
    expect(ordered.map((b) => b.number)).toEqual([10, 12, 15, 14, 2]);
  });

  it('formats extra binding count as +N only when length > 1', () => {
    expect(formatPrExtraCount(0)).toBeNull();
    expect(formatPrExtraCount(1)).toBeNull();
    expect(formatPrExtraCount(2)).toBe('+1');
    expect(formatPrExtraCount(5)).toBe('+4');
  });
});
