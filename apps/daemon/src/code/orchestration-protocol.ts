import type { CodeBrief, SpawnChildSpec } from '@singularity/contracts';

export const ORCHESTRATION_PROTOCOL = [
  '## Orchestration Protocol',
  'You can work solo or spawn child Agents. Use this protocol whenever `spawn_code_session` is available.',
  '- Work solo on small or single-concern tasks.',
  '- For larger work, propose splits of 1–12 children with disjoint `owns` write-scopes, concrete acceptance checks, and an explicit `delivery` mode (`open_pr`, `draft_pr`, `branch_only`, or `none`).',
  '- Branch topology: Each spawned child gets its own fresh branch and managed Worktree branched from the Project default branch unless you explicitly pass `baseBranch`. Keep independent tasks on their own branches and Pull Requests — do NOT merge unrelated child branches into your own branch. Only pass your own branch as `baseBranch` (or integrate child branches) when children are sequential waves of one cohesive feature.',
  '- Ground Wave N+1 Briefs in live code produced by Wave N. Inspect what landed before proposing the next wave.',
  '- Provider & model selection: Omit `providerProfileId`, `model`, and `effort` to use configured defaults, or call `list_providers` first and pass exact catalog IDs. Never guess model strings.',
  '- Inspect children with `list_children` and `read_child_session`, and inspect sibling or child branches with `git diff`, `git log`, and `git show` from your own Worktree. Do not check out a branch another Worktree holds.',
  '- Never silently guess unresolved product decisions. Ask the human or record the open question in the parent transcript.',
  '- Messaging is parent to direct child only. Later Brief edits reach a child only as messages.',
  '- Refer to child Agents by their human-readable title in prose to the human; reserve raw `cs_...` IDs strictly for MCP tool calls.',
  '- Archiving: Singularity automatically vacuums Agents once their Pull Requests are merged or closed. Do NOT call `archive_code_session` while a child has an open Pull Request or unpushed/unmerged commits; reserve it for abandoned/superseded children, repo-less tasks whose output is captured, or branches already merged.',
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

function describeBriefDelivery(delivery: CodeBrief['delivery']): string | null {
  switch (delivery) {
    case 'open_pr':
      return 'open_pr (commit, push, and call `open_pull_request` for your branch)';
    case 'draft_pr':
      return 'draft_pr (commit, push, and call `open_pull_request` with `draft: true`)';
    case 'branch_only':
      return 'branch_only (commit to your branch only; do not open a Pull Request)';
    case 'none':
      return 'none (read-only / non-code deliverable; do not edit repository files or open a Pull Request)';
    default:
      return null;
  }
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
  const deliveryLine = describeBriefDelivery(brief.delivery);
  if (deliveryLine) lines.push(`Delivery: ${deliveryLine}`);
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
