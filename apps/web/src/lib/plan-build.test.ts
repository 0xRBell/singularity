import { describe, expect, it } from 'vitest';
import type { CodeSessionSummary } from '@singularity/contracts';
import { defaultPlanBuildMode, isPlanBuildEligible } from './plan-build';

const PLAN_BRIEF = JSON.stringify({
  goal: 'Write a plan',
  owns: ['bots/neal/artifacts/right-rail-side-chats-plan.md'],
  constraints: [],
  acceptanceCheck: 'Plan exists',
  sharedDecisions: [],
  delivery: 'none',
});

function summary(overrides: Partial<CodeSessionSummary> = {}): CodeSessionSummary {
  return {
    id: 'cs_1',
    workspaceId: 'ws_1',
    parentCodeSessionId: null,
    title: 'Right rail side chats and tabs (plan)',
    slug: 'right-rail-side-chats-and-tabs-plan',
    lifecycle: 'collaborative',
    providerProfileId: 'prof_1',
    model: 'grok-4.7',
    effort: 'xhigh',
    autonomyPolicy: 'code_loose',
    approvalRules: [],
    codeMode: 'off',
    status: 'active',
    briefJson: PLAN_BRIEF,
    linkedConversationId: 'conv_1',
    linkedBotId: 'bot_1',
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    mounts: [],
    runtimeState: 'idle',
    lastTurnStatus: 'completed',
    pendingApprovalCount: 0,
    pullRequestBindings: [],
    pinnedPullRequest: null,
    primaryPullRequest: null,
    ...overrides,
  };
}

describe('plan-build UI eligibility', () => {
  it('shows Build for an idle completed plan Agent and hides it while running', () => {
    expect(isPlanBuildEligible(summary())).toBe(true);
    expect(isPlanBuildEligible(summary({ runtimeState: 'running' }))).toBe(false);
    expect(
      isPlanBuildEligible(summary({ implementationStartedAt: '2026-12-30T01:00:00.000Z' })),
    ).toBe(false);
    expect(defaultPlanBuildMode(0)).toBe('spawn');
  });
});
