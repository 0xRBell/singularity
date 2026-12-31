import fs from 'node:fs';
import path from 'node:path';
import {
  findPlanArtifactPath,
  parsePlanBrief,
  stripPlanTitleSuffix,
  type CodeBrief,
  type PlanBuildDelivery,
} from '@singularity/contracts';
import { formatBriefOpeningContext } from './orchestration-protocol.js';

const PLAN_ONLY_CONSTRAINT_RE =
  /\b(delivery:\s*none|plan artifact only|do not edit repository files|no singularity product code|read-only\s*\/\s*non-code|do not open a pull request|delivery none)\b/i;

const REPO_PATH_RE =
  /(?:^|[\s`'"(])((?:apps|packages|designs|docs|tests|scripts)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)/g;

const MAX_ARTIFACT_BYTES = 512 * 1024;

export interface PlanArtifactRead {
  path: string;
  content: string;
}

export function isPlanOnlyConstraint(constraint: string): boolean {
  return PLAN_ONLY_CONSTRAINT_RE.test(constraint);
}

export function planHasOrderedMilestones(planText: string): boolean {
  return /\bmilestones?\b/i.test(planText) || /^\s*\d+\.\s+\*\*?Milestone/im.test(planText);
}

export function extractRepoPathsFromPlan(planText: string): string[] {
  const found = new Set<string>();
  REPO_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REPO_PATH_RE.exec(planText)) !== null) {
    const value = match[1]?.replace(/[.,;:]+$/, '');
    if (value) found.add(value);
  }
  return [...found];
}

export function extractRecommendedOption(planText: string): string | null {
  const match = planText.match(/\brecommend(?:s|ed)?\s+(Option\s+[A-Z0-9]+)/i);
  return match?.[1] ?? null;
}

export function resolveAllowedPlanArtifactPath(params: {
  artifactPath: string;
  workspaceRoot: string;
}): string | null {
  const workspaceRoot = path.resolve(params.workspaceRoot);
  const resolved = path.isAbsolute(params.artifactPath)
    ? path.resolve(params.artifactPath)
    : path.resolve(workspaceRoot, params.artifactPath);
  if (!resolved.toLowerCase().endsWith('.md')) return null;
  const relative = path.relative(workspaceRoot, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
  const parts = relative.split(path.sep);
  if (parts[0] !== 'bots' || parts[2] !== 'artifacts') return null;
  return resolved;
}

export async function readAllowedPlanArtifact(params: {
  artifactPath: string | null;
  workspaceRoot: string | null;
}): Promise<PlanArtifactRead | null> {
  if (!params.artifactPath || !params.workspaceRoot) return null;
  const resolved = resolveAllowedPlanArtifactPath({
    artifactPath: params.artifactPath,
    workspaceRoot: params.workspaceRoot,
  });
  if (!resolved) return null;
  try {
    const stat = await fs.promises.stat(resolved);
    if (!stat.isFile() || stat.size > MAX_ARTIFACT_BYTES) return null;
    const content = await fs.promises.readFile(resolved, 'utf8');
    return { path: resolved, content };
  } catch {
    return null;
  }
}

export function deriveImplementationBrief(params: {
  planBrief: CodeBrief;
  title: string;
  delivery: PlanBuildDelivery;
  artifactPath: string | null;
  artifactText: string | null;
  note?: string;
  skillEnabled: boolean;
  projectId?: string;
  baseBranch?: string;
  planAgentTitle?: string;
}): CodeBrief {
  const strippedTitle = stripPlanTitleSuffix(params.title);
  const recommended =
    (params.note && extractRecommendedOption(params.note)) ||
    (params.artifactText && extractRecommendedOption(params.artifactText));
  const owns = new Set(params.planBrief.owns);
  if (params.artifactPath) owns.add(params.artifactPath);
  if (params.artifactText) {
    for (const repoPath of extractRepoPathsFromPlan(params.artifactText)) {
      owns.add(repoPath);
    }
  }

  const constraints = params.planBrief.constraints.filter(
    (constraint) => !isPlanOnlyConstraint(constraint),
  );
  const skills = [...(params.planBrief.skills ?? [])];
  if (
    params.skillEnabled &&
    params.artifactText &&
    planHasOrderedMilestones(params.artifactText) &&
    !skills.includes('implement-spec')
  ) {
    skills.push('implement-spec');
  }

  const sharedDecisions = [
    ...params.planBrief.sharedDecisions,
    'Human approved the plan and clicked Build',
    `Plan-only delivery none is complete; this assignment is implementation with delivery ${params.delivery}.`,
  ];
  if (recommended) sharedDecisions.push(recommended);
  if (params.note?.trim()) sharedDecisions.push(`Human note: ${params.note.trim()}`);
  if (params.planAgentTitle) {
    sharedDecisions.push(`Plan Agent: ${params.planAgentTitle}`);
  }

  const goalParts = [`Implement the approved plan for ${strippedTitle}.`];
  if (params.artifactPath) {
    goalParts.push(`Read the approved plan at ${params.artifactPath}.`);
  }
  if (recommended) goalParts.push(`Approved option: ${recommended}.`);

  return {
    goal: goalParts.join(' '),
    owns: [...owns],
    constraints,
    acceptanceCheck: params.artifactText
      ? `Implement the approved plan${params.artifactPath ? ` at ${params.artifactPath}` : ''} and satisfy its acceptance check.`
      : params.planBrief.acceptanceCheck.replace(/plan artifact only/gi, 'implementation'),
    sharedDecisions,
    skills,
    delivery: params.delivery,
    ...(params.projectId ? { projectId: params.projectId } : {}),
    ...(params.baseBranch ? { baseBranch: params.baseBranch } : {}),
  };
}

export function formatPlanBuildContinueMessage(params: {
  brief: CodeBrief;
  resolvedSkills?: ReadonlyArray<{ name: string; path: string }>;
  artifactPath: string | null;
  recommendedOption: string | null;
  note?: string;
}): string {
  const lines = [
    formatBriefOpeningContext(params.brief, params.resolvedSkills),
    '',
    'The previous Brief was a plan-only assignment (delivery: none).',
    'That assignment is complete. This message replaces it.',
  ];
  if (params.artifactPath) {
    lines.push(`Read the approved plan at ${params.artifactPath} and implement it.`);
  } else {
    lines.push('Read the approved plan and implement it.');
  }
  if (params.recommendedOption) {
    lines.push(`Approved option: ${params.recommendedOption}.`);
  }
  lines.push('Do not rewrite the plan unless a product decision is still open.');
  if (params.note?.trim()) {
    lines.push(`Human note: ${params.note.trim()}`);
  }
  return lines.join('\n');
}

export function resolvePlanArtifactPathFromSession(params: {
  briefJson: string | null;
  lastProviderMessage: string | null;
}): string | null {
  const brief = parsePlanBrief(params.briefJson);
  return findPlanArtifactPath({
    owns: brief?.owns,
    lastProviderMessage: params.lastProviderMessage,
  });
}
