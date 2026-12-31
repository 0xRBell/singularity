import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CodeBrief } from '@singularity/contracts';
import {
  deriveImplementationBrief,
  extractRepoPathsFromPlan,
  formatPlanBuildContinueMessage,
  planHasOrderedMilestones,
  readAllowedPlanArtifact,
  resolveAllowedPlanArtifactPath,
} from './plan-build.js';

const PLAN_BRIEF: CodeBrief = {
  goal: 'Write an implementation plan for right-rail side chats',
  owns: ['/tmp/workspace/bots/neal/artifacts/right-rail-side-chats-plan.md'],
  constraints: [
    'No singularity product code in this session',
    'plan artifact only',
    'delivery none — no PR',
    'Svelte 5 runes only.',
  ],
  acceptanceCheck: 'Plan artifact exists',
  sharedDecisions: ['Human approves before implementation'],
  delivery: 'none',
  projectId: 'proj_1',
};

const PLAN_TEXT = `# Right rail plan

The finished plan recommends Option A.

## Ordered milestones
1. **Milestone 1 — Threads**

Touch:
- apps/web/src/lib/workbench-state.ts
- apps/web/src/lib/components/workbench/RightInspector.svelte
`;

describe('plan-build Brief derivation', () => {
  const tmpDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tmpDirs.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })),
    );
  });

  it('rewrites a right-rail plan Brief to implementation delivery and expands owns', () => {
    expect(planHasOrderedMilestones(PLAN_TEXT)).toBe(true);
    expect(extractRepoPathsFromPlan(PLAN_TEXT)).toEqual([
      'apps/web/src/lib/workbench-state.ts',
      'apps/web/src/lib/components/workbench/RightInspector.svelte',
    ]);

    const brief = deriveImplementationBrief({
      planBrief: PLAN_BRIEF,
      title: 'Right rail side chats and tabs (plan)',
      delivery: 'open_pr',
      artifactPath: '/tmp/workspace/bots/neal/artifacts/right-rail-side-chats-plan.md',
      artifactText: PLAN_TEXT,
      skillEnabled: true,
      projectId: 'proj_1',
    });

    expect(brief.delivery).toBe('open_pr');
    expect(brief.goal).toContain('Right rail side chats and tabs');
    expect(brief.goal).toContain('Option A');
    expect(brief.owns).toContain('apps/web/src/lib/workbench-state.ts');
    expect(brief.constraints).toEqual(['Svelte 5 runes only.']);
    expect(brief.skills).toContain('implement-spec');
    expect(brief.sharedDecisions).toContain('Human approved the plan and clicked Build');
  });

  it('omits implement-spec when the Skill is disabled', () => {
    const brief = deriveImplementationBrief({
      planBrief: PLAN_BRIEF,
      title: 'Right rail side chats and tabs (plan)',
      delivery: 'open_pr',
      artifactPath: '/tmp/workspace/bots/neal/artifacts/right-rail-side-chats-plan.md',
      artifactText: PLAN_TEXT,
      skillEnabled: false,
    });
    expect(brief.skills ?? []).not.toContain('implement-spec');
  });

  it('formats a continue message that supersedes delivery none', () => {
    const brief = deriveImplementationBrief({
      planBrief: PLAN_BRIEF,
      title: 'Right rail side chats and tabs (plan)',
      delivery: 'open_pr',
      artifactPath: '/tmp/workspace/bots/neal/artifacts/right-rail-side-chats-plan.md',
      artifactText: PLAN_TEXT,
      skillEnabled: true,
    });
    const message = formatPlanBuildContinueMessage({
      brief,
      artifactPath: '/tmp/workspace/bots/neal/artifacts/right-rail-side-chats-plan.md',
      recommendedOption: 'Option A',
      note: 'Ship Option A',
    });
    expect(message).toContain('Delivery: open_pr');
    expect(message).not.toContain('Delivery: none');
    expect(message).toContain('right-rail-side-chats-plan.md');
    expect(message).toContain('Human note: Ship Option A');
  });

  it('reads only markdown artifacts under bots/*/artifacts', async () => {
    const workspaceRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'plan-build-'));
    tmpDirs.push(workspaceRoot);
    const artifactDir = path.join(workspaceRoot, 'bots', 'neal', 'artifacts');
    await fs.promises.mkdir(artifactDir, { recursive: true });
    const artifactPath = path.join(artifactDir, 'right-rail-side-chats-plan.md');
    await fs.promises.writeFile(artifactPath, PLAN_TEXT, 'utf8');

    expect(
      resolveAllowedPlanArtifactPath({
        artifactPath,
        workspaceRoot,
      }),
    ).toBe(artifactPath);
    expect(
      resolveAllowedPlanArtifactPath({
        artifactPath: path.join(workspaceRoot, 'secret.md'),
        workspaceRoot,
      }),
    ).toBeNull();

    const read = await readAllowedPlanArtifact({ artifactPath, workspaceRoot });
    expect(read?.content).toContain('Option A');
  });
});
