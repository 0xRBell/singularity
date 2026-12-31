import { CodeBriefSchema, type CodeBrief } from './code-brief.js';
import type {
  CodeSessionLastTurnStatus,
  CodeSessionRuntimeState,
  CodeSessionStatus,
} from './code-sessions.js';

export interface PlanBuildEligibilityInput {
  status: CodeSessionStatus;
  runtimeState: CodeSessionRuntimeState;
  pendingApprovalCount: number;
  lastTurnStatus: CodeSessionLastTurnStatus | null;
  briefJson: string | null;
  implementationStartedAt?: string | null;
  parentCodeSessionId: string | null;
  pullRequestBindings?: readonly unknown[];
}

export function parsePlanBrief(briefJson: string | null | undefined): CodeBrief | null {
  if (!briefJson) return null;
  try {
    const parsed = CodeBriefSchema.safeParse(JSON.parse(briefJson) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function isPlanBuildEligible(session: PlanBuildEligibilityInput): boolean {
  if (session.status !== 'active') return false;
  if (session.runtimeState !== 'idle') return false;
  if (session.pendingApprovalCount !== 0) return false;
  if (session.lastTurnStatus !== 'completed') return false;
  if (session.parentCodeSessionId !== null) return false;
  if (session.implementationStartedAt) return false;
  if ((session.pullRequestBindings?.length ?? 0) > 0) return false;
  const brief = parsePlanBrief(session.briefJson);
  return brief?.delivery === 'none';
}

export function defaultPlanBuildMode(mountCount: number): 'continue' | 'spawn' {
  return mountCount > 0 ? 'continue' : 'spawn';
}

export function stripPlanTitleSuffix(title: string): string {
  return title.endsWith(' (plan)') ? title.slice(0, -' (plan)'.length) : title;
}

const MARKDOWN_PATH_RE = /(?:^|[\s`'"(])((?:\/|[A-Za-z]:\\)?(?:[\w.-]+\/)*[\w.-]+\.md)\b/g;

export function findPlanArtifactPath(params: {
  owns?: readonly string[];
  lastProviderMessage?: string | null;
}): string | null {
  for (const owned of params.owns ?? []) {
    const trimmed = owned.trim();
    if (trimmed.toLowerCase().endsWith('.md')) return trimmed;
  }
  const message = params.lastProviderMessage ?? '';
  MARKDOWN_PATH_RE.lastIndex = 0;
  const match = MARKDOWN_PATH_RE.exec(message);
  return match?.[1] ?? null;
}
