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
  uiStore.selectedServiceId = null;
  uiStore.selectedCodeSessionId = null;
  uiStore.returnContext = null;
  uiStore.settingsFocusSection = null;
  uiStore.inspectorOpen = false;
  uiStore.inspectorTab = 'details';
}

afterEach(() => {
  resetUiStore();
});

describe('workbench modal navigation', () => {
  it('opens Settings, Routines, Providers, Plugins, Usage, and Services without changing the active canvas view', () => {
    uiStore.activeView = 'code_session';
    uiStore.selectedCodeSessionId = 'cs_keep';
    uiStore.returnContext = { kind: 'bot', botId: 'bot_1', conversationId: 'conv_1', label: 'Bot' };
    uiStore.inspectorOpen = true;
    uiStore.inspectorTab = 'details';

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
    expect(uiStore.inspectorOpen).toBe(true);
    expect(uiStore.inspectorTab).toBe('details');

    uiStore.openRoutines();
    expect(uiStore.workbenchModal).toBe('routines');
    expect(uiStore.activeView).toBe('code_session');

    uiStore.openProviders();
    expect(uiStore.workbenchModal).toBe('providers');
    expect(uiStore.activeView).toBe('code_session');
    expect(uiStore.selectedCodeSessionId).toBe('cs_keep');

    uiStore.openPlugins();
    expect(uiStore.workbenchModal).toBe('plugins');
    expect(uiStore.activeView).toBe('code_session');
    expect(uiStore.inspectorOpen).toBe(true);

    uiStore.openUsage();
    expect(uiStore.workbenchModal).toBe('usage');
    expect(uiStore.activeView).toBe('code_session');
    expect(uiStore.returnContext?.kind).toBe('bot');

    uiStore.openServices();
    expect(uiStore.workbenchModal).toBe('services');
    expect(uiStore.activeView).toBe('code_session');
    expect(uiStore.selectedCodeSessionId).toBe('cs_keep');
    expect(uiStore.inspectorOpen).toBe(true);
    expect(uiStore.inspectorTab).toBe('details');
  });

  it('keeps MCP settings focus and selected Routine or Service ids as modal entry points', () => {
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

    uiStore.openService('svc_7');
    expect(uiStore.workbenchModal).toBe('services');
    expect(uiStore.selectedServiceId).toBe('svc_7');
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
    uiStore.setView('approvals');
    expect(uiStore.workbenchModal).toBeNull();
    expect(uiStore.activeView).toBe('approvals');

    uiStore.openPlugins();
    uiStore.openUsage();
    expect(uiStore.workbenchModal).toBe('usage');

    uiStore.openServices();
    uiStore.selectBotChat('bot_1', 'conv_1');
    expect(uiStore.workbenchModal).toBeNull();
    expect(uiStore.activeView).toBe('chat');
  });
});

describe('workbench modal wiring', () => {
  it('mounts Settings, Routines, Providers, Plugins, Usage, and Services as root overlays instead of canvas views', () => {
    const appSource = fs.readFileSync(path.join(LIB_DIR, '../../App.svelte'), 'utf8');
    expect(appSource).toContain('<WorkbenchModals />');
    expect(appSource).not.toContain("uiStore.activeView === 'settings'");
    expect(appSource).not.toContain("uiStore.activeView === 'routines'");
    expect(appSource).not.toContain("uiStore.activeView === 'providers'");
    expect(appSource).not.toContain("uiStore.activeView === 'plugins'");
    expect(appSource).not.toContain("uiStore.activeView === 'usage'");
    expect(appSource).not.toContain("uiStore.activeView === 'services'");
    expect(appSource).toContain("action.view === 'settings'");
    expect(appSource).toContain('uiStore.openSettings()');
    expect(appSource).toContain("action.view === 'routines'");
    expect(appSource).toContain('uiStore.openRoutines()');
    expect(appSource).toContain("action.view === 'services'");
    expect(appSource).toContain('uiStore.openServices()');
    expect(appSource).toContain('!uiStore.workbenchModal');
  });

  it('routes Left Rail, Command Palette, Inspector, and Harnesses MCP into modal openers', () => {
    const leftRail = readSource('../components/workbench/LeftRail.svelte');
    const palette = readSource('../components/workbench/CommandPalette.svelte');
    const inspector = readSource('../components/workbench/RightInspector.svelte');
    const harnesses = readSource('../components/harnesses/HarnessesView.svelte');
    const shell = readSource('../components/workbench/WorkbenchModalShell.svelte');
    const modals = readSource('../components/workbench/WorkbenchModals.svelte');
    const pluginsView = readSource('../components/plugins/PluginsView.svelte');
    const usageView = readSource('../components/workbench/UsageView.svelte');
    const servicesView = readSource('../components/automation/ServicesView.svelte');

    expect(leftRail).toContain('uiStore.openSettings()');
    expect(leftRail).toContain('uiStore.openRoutines()');
    expect(leftRail).toContain('uiStore.openProviders()');
    expect(leftRail).toContain('uiStore.openPlugins()');
    expect(leftRail).toContain('uiStore.openUsage()');
    expect(leftRail).toContain('uiStore.openServices()');
    expect(leftRail).toContain("uiStore.workbenchModal === 'settings'");
    expect(leftRail).toContain('uiStore.workbenchModal ===');
    expect(leftRail).toContain("'routines'");
    expect(leftRail).toContain("'providers'");
    expect(leftRail).toContain("'plugins'");
    expect(leftRail).toContain("'usage'");
    expect(leftRail).toContain("'services'");
    expect(leftRail).not.toContain("uiStore.setView('settings')");
    expect(leftRail).not.toContain("uiStore.setView('routines')");
    expect(leftRail).not.toContain("uiStore.setView('providers')");
    expect(leftRail).not.toContain("uiStore.setView('plugins')");
    expect(leftRail).not.toContain("uiStore.setView('usage')");
    expect(leftRail).not.toContain("uiStore.setView('services')");

    expect(palette).toContain('uiStore.openSettings()');
    expect(palette).toContain('uiStore.openRoutines()');
    expect(palette).toContain('uiStore.openProviders()');
    expect(palette).toContain('uiStore.openPlugins()');
    expect(palette).toContain('uiStore.openUsage()');
    expect(palette).toContain('uiStore.openServices()');
    expect(palette).toContain('uiStore.openRoutine(item.hit.id)');
    expect(palette).toContain('uiStore.openService(item.hit.id)');
    expect(palette).not.toContain("uiStore.setView('plugins')");
    expect(palette).not.toContain("uiStore.setView('usage')");
    expect(palette).not.toContain("uiStore.setView('services')");

    expect(inspector).toContain('uiStore.openPlugins()');
    expect(inspector).not.toContain("uiStore.setView('plugins')");

    expect(harnesses).toContain("uiStore.openSettingsSection('mcp')");

    expect(modals).toContain("uiStore.workbenchModal === 'plugins'");
    expect(modals).toContain("uiStore.workbenchModal === 'usage'");
    expect(modals).toContain("uiStore.workbenchModal === 'services'");
    expect(modals).toContain('maxWidthClass="max-w-5xl"');

    expect(pluginsView).toContain('id="plugins-modal-title"');
    expect(usageView).toContain('id="usage-modal-title"');
    expect(servicesView).toContain('id="services-modal-title"');
    expect(pluginsView).toContain('uiStore.closeWorkbenchModal()');
    expect(usageView).toContain('uiStore.closeWorkbenchModal()');
    expect(servicesView).toContain('uiStore.closeWorkbenchModal()');

    expect(shell).toContain('fixed inset-0 z-50');
    expect(shell).toContain('max-h-[88vh]');
    expect(shell).toContain("e.key !== 'Escape'");
    expect(shell).toContain('e.target === e.currentTarget');
  });
});
