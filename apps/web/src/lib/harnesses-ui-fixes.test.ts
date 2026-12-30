import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { CodeSessionSummary } from '@singularity/contracts';
import { isHarnessManagedSession } from './code-session-tree';
import { uiStore } from './stores/ui.svelte';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));

function readComponent(relPath: string): string {
  return fs.readFileSync(path.join(LIB_DIR, relPath), 'utf8');
}

function makeSummary(overrides: Partial<CodeSessionSummary> = {}): CodeSessionSummary {
  return {
    id: 'cs_1',
    workspaceId: 'ws_1',
    parentCodeSessionId: null,
    title: 'Agent',
    slug: 'agent',
    lifecycle: 'collaborative',
    providerProfileId: 'prof_1',
    model: 'gpt-5-codex',
    effort: 'medium',
    autonomyPolicy: 'code_default',
    approvalRules: [],
    codeMode: 'unsupported',
    status: 'active',
    briefJson: null,
    linkedConversationId: null,
    linkedBotId: null,
    createdByActorKind: 'human',
    createdByActorId: null,
    externalCwd: null,
    createdAt: '2026-12-30T10:00:00.000Z',
    updatedAt: '2026-12-30T10:00:00.000Z',
    mounts: [],
    runtimeState: 'idle',
    lastTurnStatus: null,
    pendingApprovalCount: 0,
    pullRequestBindings: [],
    pinnedPullRequest: null,
    primaryPullRequest: null,
    childCount: 0,
    ...overrides,
  };
}

describe('Phase 2 UI review fixes', () => {
  it('BLOCKER-4: McpSettingsSection resets Auto default when mcpAllowAutoPolicy is false and SettingsView keeps partial patch', () => {
    const mcpSource = readComponent('components/settings/McpSettingsSection.svelte');
    const settingsSource = readComponent('components/workbench/SettingsView.svelte');

    // Auto-reset effect & disabled Auto option + clear helper copy
    expect(mcpSource).toContain(
      "if (!mcpAllowAutoPolicy && mcpDefaultAutonomyPolicy !== 'code_default')",
    );
    expect(mcpSource).toContain('disabled={!mcpAllowAutoPolicy}');
    expect(mcpSource).toContain(
      "Enable 'Allow Harnesses to request Auto policy' below to default Harnesses to Auto.",
    );

    // SettingsView guards persisted default policy and omits unmanaged tunnel/webhook/rotation fields
    expect(settingsSource).toContain(
      "mcpDefaultAutonomyPolicy: mcpAllowAutoPolicy ? mcpDefaultAutonomyPolicy : 'code_default'",
    );
    expect(settingsSource).not.toContain('webhookPort');
    expect(settingsSource).not.toContain('tunnelProvider');
    expect(settingsSource).not.toContain('tunnelConfig');
    expect(settingsSource).not.toContain('sessionRotation');
  });

  it('MAJOR-7: CodeSessionCanvas allows archiving while running with explicit label', () => {
    const canvasSource = readComponent('components/code/CodeSessionCanvas.svelte');
    expect(canvasSource).toContain('disabled={archiving}');
    expect(canvasSource).not.toContain('disabled={archiving || isRunning}');
    expect(canvasSource).toContain("isRunning ? 'Archive (stops active run)' : 'Archive'");
  });

  it('MINOR-2: selectHarnessAgent preserves collapsed projects and sets Harnesses returnContext', () => {
    uiStore.setProjectCollapsed('proj_1', true);
    expect(uiStore.isProjectCollapsed('proj_1')).toBe(true);

    const harnessRoot = makeSummary({
      id: 'cs_harness',
      createdByActorKind: 'harness',
      createdByActorId: 'claude-code',
    });
    const harnessChild = makeSummary({
      id: 'cs_harness_child',
      parentCodeSessionId: 'cs_harness',
      createdByActorKind: 'human',
    });
    const regularAgent = makeSummary({
      id: 'cs_regular',
      createdByActorKind: 'human',
    });
    const byId = new Map([
      [harnessRoot.id, harnessRoot],
      [harnessChild.id, harnessChild],
      [regularAgent.id, regularAgent],
    ]);

    expect(isHarnessManagedSession(harnessRoot, byId)).toBe(true);
    expect(isHarnessManagedSession(harnessChild, byId)).toBe(true);
    expect(isHarnessManagedSession(regularAgent, byId)).toBe(false);

    // Selecting a Harness Agent routes to Harnesses returnContext without expanding proj_1
    uiStore.selectHarnessAgent(harnessChild.id);
    expect(uiStore.activeView).toBe('code_session');
    expect(uiStore.selectedCodeSessionId).toBe(harnessChild.id);
    expect(uiStore.returnContext).toEqual({ kind: 'harnesses', label: 'Harnesses' });
    expect(uiStore.isProjectCollapsed('proj_1')).toBe(true);

    // Selecting a regular Project Agent expands proj_1 and clears returnContext
    uiStore.selectCodeSession(regularAgent.id, 'proj_1');
    expect(uiStore.activeView).toBe('code_session');
    expect(uiStore.selectedCodeSessionId).toBe(regularAgent.id);
    expect(uiStore.returnContext).toBeNull();
    expect(uiStore.isProjectCollapsed('proj_1')).toBe(false);

    const approvalSource = readComponent('components/approvals/ApprovalCard.svelte');
    const paletteSource = readComponent('components/workbench/CommandPalette.svelte');
    expect(approvalSource).toContain('isHarnessManagedSession');
    expect(approvalSource).toContain('uiStore.selectHarnessAgent(');
    expect(paletteSource).toContain('isHarnessManagedSession');
    expect(paletteSource).toContain('uiStore.selectHarnessAgent(');
  });

  it('MINOR-3: HarnessesView and McpSettingsSection pair every animate-pulse/animate-spin with motion-reduce:animate-none', () => {
    for (const relPath of [
      'components/harnesses/HarnessesView.svelte',
      'components/settings/McpSettingsSection.svelte',
    ]) {
      const source = readComponent(relPath);
      const lines = source.split('\n');
      const animationLines = lines.filter((line) => /\banimate-(?:pulse|spin)\b/.test(line));
      expect(animationLines.length).toBeGreaterThan(0);
      for (const line of animationLines) {
        expect(line, `${relPath}: ${line.trim()}`).toContain('motion-reduce:animate-none');
      }
    }
  });

  it('MINOR-4: HarnessesView hydrates runs once on cold load for active non-idle Harness Agents', () => {
    const harnessesSource = readComponent('components/harnesses/HarnessesView.svelte');
    expect(harnessesSource).toContain('const hydratedRunSessionIds = new Set<string>()');
    expect(harnessesSource).toContain('hydratedRunSessionIds.has(session.id)');
    expect(harnessesSource).toContain('hydratedRunSessionIds.add(session.id)');
    expect(harnessesSource).toContain('codeSessionsStore.loadRuns(session.id)');
  });
});
