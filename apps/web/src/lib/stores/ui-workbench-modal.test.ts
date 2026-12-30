import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { uiStore } from './ui.svelte';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(LIB_DIR, relPath), 'utf8');
}

function resetUiStore(): void {
  uiStore.closeWorkbenchModal();
  uiStore.closeBotModal();
  uiStore.newChannelModalOpen = false;
  uiStore.commandPaletteOpen = false;
  uiStore.activeView = 'chat';
  uiStore.selectedRoutineId = null;
  uiStore.selectedCodeSessionId = null;
  uiStore.returnContext = null;
  uiStore.settingsFocusSection = null;
}

afterEach(() => {
  resetUiStore();
});

describe('workbench modal navigation', () => {
  it('opens Settings, Routines, and Providers without changing the active canvas view', () => {
    uiStore.activeView = 'code_session';
    uiStore.selectedCodeSessionId = 'cs_keep';
    uiStore.returnContext = { kind: 'bot', botId: 'bot_1', conversationId: 'conv_1', label: 'Bot' };

    uiStore.openSettings();
    expect(uiStore.workbenchModal).toBe('settings');
    expect(uiStore.activeView).toBe('code_session');
    expect(uiStore.selectedCodeSessionId).toBe('cs_keep');
    expect(uiStore.returnContext).toEqual({
      kind: 'bot',
      botId: 'bot_1',
      conversationId: 'conv_1',
      label: 'Bot',
    });

    uiStore.openRoutines();
    expect(uiStore.workbenchModal).toBe('routines');
    expect(uiStore.activeView).toBe('code_session');

    uiStore.openProviders();
    expect(uiStore.workbenchModal).toBe('providers');
    expect(uiStore.activeView).toBe('code_session');
    expect(uiStore.selectedCodeSessionId).toBe('cs_keep');
  });

  it('keeps MCP settings focus and selected Routine ids as modal entry points', () => {
    uiStore.activeView = 'harnesses';
    uiStore.openSettingsSection('mcp');
    expect(uiStore.workbenchModal).toBe('settings');
    expect(uiStore.settingsFocusSection).toBe('mcp');
    expect(uiStore.activeView).toBe('harnesses');

    uiStore.openRoutine('rtn_42');
    expect(uiStore.workbenchModal).toBe('routines');
    expect(uiStore.selectedRoutineId).toBe('rtn_42');
    expect(uiStore.settingsFocusSection).toBeNull();
    expect(uiStore.activeView).toBe('harnesses');
  });

  it('closes the previous overlay when opening another modal or navigating the canvas', () => {
    uiStore.openNewBotModal();
    expect(uiStore.newBotModalOpen).toBe(true);

    uiStore.openSettings();
    expect(uiStore.workbenchModal).toBe('settings');
    expect(uiStore.newBotModalOpen).toBe(false);

    uiStore.openNewChannelModal();
    expect(uiStore.newChannelModalOpen).toBe(true);
    expect(uiStore.workbenchModal).toBeNull();

    uiStore.openProviders();
    uiStore.setView('plugins');
    expect(uiStore.workbenchModal).toBeNull();
    expect(uiStore.activeView).toBe('plugins');

    uiStore.openRoutines();
    uiStore.selectBotChat('bot_1', 'conv_1');
    expect(uiStore.workbenchModal).toBeNull();
    expect(uiStore.activeView).toBe('chat');
  });
});

describe('workbench modal wiring', () => {
  it('mounts Settings, Routines, and Providers as root overlays instead of canvas views', () => {
    const appSource = fs.readFileSync(path.join(LIB_DIR, '../../App.svelte'), 'utf8');
    expect(appSource).toContain('<WorkbenchModals />');
    expect(appSource).not.toContain("uiStore.activeView === 'settings'");
    expect(appSource).not.toContain("uiStore.activeView === 'routines'");
    expect(appSource).not.toContain("uiStore.activeView === 'providers'");
    expect(appSource).toContain("action.view === 'settings'");
    expect(appSource).toContain('uiStore.openSettings()');
    expect(appSource).toContain("action.view === 'routines'");
    expect(appSource).toContain('uiStore.openRoutines()');
    expect(appSource).toContain('!uiStore.workbenchModal');
  });

  it('routes Left Rail, Command Palette, and Harnesses MCP into modal openers', () => {
    const leftRail = readSource('../components/workbench/LeftRail.svelte');
    const palette = readSource('../components/workbench/CommandPalette.svelte');
    const harnesses = readSource('../components/harnesses/HarnessesView.svelte');
    const shell = readSource('../components/workbench/WorkbenchModalShell.svelte');

    expect(leftRail).toContain('uiStore.openSettings()');
    expect(leftRail).toContain('uiStore.openRoutines()');
    expect(leftRail).toContain('uiStore.openProviders()');
    expect(leftRail).toContain("uiStore.workbenchModal === 'settings'");
    expect(leftRail).toContain('uiStore.workbenchModal ===');
    expect(leftRail).toContain("'routines'");
    expect(leftRail).toContain("'providers'");
    expect(leftRail).not.toContain("uiStore.setView('settings')");
    expect(leftRail).not.toContain("uiStore.setView('routines')");
    expect(leftRail).not.toContain("uiStore.setView('providers')");

    expect(palette).toContain('uiStore.openSettings()');
    expect(palette).toContain('uiStore.openRoutines()');
    expect(palette).toContain('uiStore.openProviders()');
    expect(palette).toContain('uiStore.openRoutine(item.hit.id)');

    expect(harnesses).toContain("uiStore.openSettingsSection('mcp')");

    expect(shell).toContain('fixed inset-0 z-50');
    expect(shell).toContain('max-h-[88vh]');
    expect(shell).toContain("e.key !== 'Escape'");
    expect(shell).toContain('e.target === e.currentTarget');
  });
});
