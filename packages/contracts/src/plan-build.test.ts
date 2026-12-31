import { describe, expect, it } from 'vitest';
import {
  defaultPlanBuildMode,
  findPlanArtifactPath,
  isPlanBuildEligible,
  parsePlanBrief,
  stripPlanTitleSuffix,
  type PlanBuildEligibilityInput,
} from './plan-build.js';

const PLAN_BRIEF = JSON.stringify({
  goal: 'Write a plan',
  owns: ['/Users/ryan/Singularity/bots/neal/artifacts/right-rail-side-chats-plan.md'],
  constraints: ['plan artifact only'],
  acceptanceCheck: 'Plan exists',
  sharedDecisions: [],
  delivery: 'none',
});

function eligible(overrides: Partial<PlanBuildEligibilityInput> = {}): PlanBuildEligibilityInput {
  return {
    status: 'active',
    runtimeState: 'idle',
    pendingApprovalCount: 0,
    lastTurnStatus: 'completed',
    briefJson: PLAN_BRIEF,
    implementationStartedAt: null,
    parentCodeSessionId: null,
    pullRequestBindings: [],
    ...overrides,
  };
}

describe('plan-build eligibility', () => {
  it('accepts an idle completed delivery:none root Agent', () => {
    expect(isPlanBuildEligible(eligible())).toBe(true);
    expect(parsePlanBrief(PLAN_BRIEF)?.delivery).toBe('none');
  });

  it('hides Build for running, open_pr, already-built, child, archived, and pending Approval Agents', () => {
    expect(isPlanBuildEligible(eligible({ runtimeState: 'running' }))).toBe(false);
    expect(
      isPlanBuildEligible(
        eligible({
          briefJson: JSON.stringify({
            goal: 'Implement',
            owns: [],
            constraints: [],
            acceptanceCheck: 'Done',
            sharedDecisions: [],
            delivery: 'open_pr',
          }),
        }),
      ),
    ).toBe(false);
    expect(
      isPlanBuildEligible(eligible({ implementationStartedAt: '2026-12-30T00:00:00.000Z' })),
    ).toBe(false);
    expect(isPlanBuildEligible(eligible({ parentCodeSessionId: 'cs_parent' }))).toBe(false);
    expect(isPlanBuildEligible(eligible({ status: 'archived' }))).toBe(false);
    expect(isPlanBuildEligible(eligible({ pendingApprovalCount: 1 }))).toBe(false);
    expect(isPlanBuildEligible(eligible({ lastTurnStatus: 'failed' }))).toBe(false);
    expect(isPlanBuildEligible(eligible({ briefJson: null }))).toBe(false);
    expect(isPlanBuildEligible(eligible({ pullRequestBindings: [{ number: 1 }] }))).toBe(false);
  });

  it('defaults continue when a Worktree is mounted and spawn when repo-less', () => {
    expect(defaultPlanBuildMode(1)).toBe('continue');
    expect(defaultPlanBuildMode(0)).toBe('spawn');
  });

  it('strips a trailing plan suffix and finds artifact paths', () => {
    expect(stripPlanTitleSuffix('Right rail side chats and tabs (plan)')).toBe(
      'Right rail side chats and tabs',
    );
    expect(
      findPlanArtifactPath({
        owns: ['/Users/ryan/Singularity/bots/neal/artifacts/right-rail-side-chats-plan.md'],
      }),
    ).toBe('/Users/ryan/Singularity/bots/neal/artifacts/right-rail-side-chats-plan.md');
    expect(
      findPlanArtifactPath({
        owns: [],
        lastProviderMessage: 'Wrote bots/neal/artifacts/right-rail-side-chats-plan.md for review.',
      }),
    ).toBe('bots/neal/artifacts/right-rail-side-chats-plan.md');
  });
});
