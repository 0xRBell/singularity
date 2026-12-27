import type { CodeBrief, SpawnChildSpec } from '@singularity/contracts';

export const ORCHESTRATION_PROTOCOL = [
  '## Orchestration Protocol',
  'You can work solo or spawn child Code Sessions. Use this protocol whenever `spawn_code_session` is available.',
  '- Work solo on small or single-concern tasks.',
  '- For larger work, propose wave-by-wave splits of 1–12 children with disjoint `owns` write-scopes and concrete acceptance checks.',
  '- Ground Wave N+1 Briefs in live code produced by Wave N. Inspect what landed before proposing the next wave.',
  '- Inspect a sibling or child branch with `git diff`, `git log`, and `git show` from your own Worktree. Do not check out a branch another Worktree holds.',
  '- Never silently guess unresolved product decisions. Ask the human or record the open question in the parent transcript.',
  '- Messaging is parent to direct child only. Later Brief edits reach a child only as messages.',
  '- Once a child Agent\'s work is complete and integrated, call `archive_code_session` to vacuum its clean managed Worktrees.',
].join('\n');

export function formatProposedSplitNote(children: readonly SpawnChildSpec[]): string {
  const lines = ['## Proposed split'];
  for (const child of children) {
    lines.push(`- ${child.title}: ${child.brief.goal}`);
    if (child.brief.owns.length > 0) {
      lines.push(`  Owns: ${child.brief.owns.join(', ')}`);
    }
  }
  lines.push('Approve or deny this split. A denial leaves this proposal in the transcript.');
  return lines.join('\n');
}

export function formatBriefOpeningContext(
  brief: CodeBrief,
  resolvedSkills?: ReadonlyArray<{ name: string; path: string }>,
): string {
  const lines = [
    '## Brief',
    `Goal: ${brief.goal}`,
    `Owns: ${brief.owns.length > 0 ? brief.owns.join(', ') : '(none)'}`,
    `Constraints: ${brief.constraints.length > 0 ? brief.constraints.join('; ') : '(none)'}`,
    `Acceptance check: ${brief.acceptanceCheck}`,
    `Shared decisions: ${brief.sharedDecisions.length > 0 ? brief.sharedDecisions.join('; ') : '(none)'}`,
  ];
  if (brief.projectId) lines.push(`Project: ${brief.projectId}`);
  if (brief.baseBranch) lines.push(`Base branch: ${brief.baseBranch}`);
  if (resolvedSkills && resolvedSkills.length > 0) {
    lines.push('Skills (read each SKILL.md completely before acting and follow it):');
    for (const skill of resolvedSkills) {
      lines.push(`- ${skill.name}: ${skill.path}`);
    }
  }
  lines.push('This Brief is a snapshot. Later parent or manager edits arrive only as messages.');
  return lines.join('\n');
}

export function formatBotDispatchNote(
  sessions: readonly SpawnChildSpec[],
  edited: boolean,
): string {
  const names = sessions.map((s) => s.title).join(', ');
  return edited
    ? `Human edited the dispatch before launch: ${names}`
    : `Launched Code Sessions: ${names}`;
}

function normalizeOwnsPath(value: string): string {
  return value
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/(?:\/\*\*|\/\*)+$/, '')
    .replace(/\/+$/, '');
}

function ownsPathsOverlap(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function detectOwnsOverlapWarnings(children: readonly SpawnChildSpec[]): string[] {
  const warnings: string[] = [];
  for (let i = 0; i < children.length; i += 1) {
    const left = children[i]!;
    const leftOwns = left.brief.owns.map(normalizeOwnsPath).filter(Boolean);
    for (let j = i + 1; j < children.length; j += 1) {
      const right = children[j]!;
      const rightOwns = right.brief.owns.map(normalizeOwnsPath).filter(Boolean);
      for (const leftPath of leftOwns) {
        for (const rightPath of rightOwns) {
          if (ownsPathsOverlap(leftPath, rightPath)) {
            warnings.push(
              `${left.title} and ${right.title} overlap on ${leftPath === rightPath ? leftPath : `${leftPath} ∩ ${rightPath}`}`,
            );
          }
        }
      }
    }
  }
  return warnings;
}

export function parseStoredBrief(briefJson: string | null | undefined): CodeBrief | null {
  if (!briefJson) return null;
  try {
    const parsed = JSON.parse(briefJson) as CodeBrief;
    if (!parsed || typeof parsed.goal !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}
