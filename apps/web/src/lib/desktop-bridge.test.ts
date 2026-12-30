import { describe, expect, it, vi } from 'vitest';
import {
  createDesktopBridge,
  type DaemonLifecycleStatus,
  type DesktopTrayNavigateAction,
  type SingularityDesktopApi,
} from './desktop-bridge';

const sampleStatus: DaemonLifecycleStatus = {
  online: true,
  mode: 'managed',
  port: 43010,
  url: 'http://127.0.0.1:43010',
  pid: 4242,
  keepDaemonOnQuit: true,
  lastError: null,
};

function makeDesktopApi(platform: string): SingularityDesktopApi {
  return {
    platform,
    getDaemonStatus: vi.fn(async () => sampleStatus),
    restartDaemon: vi.fn(async () => ({ ...sampleStatus, pid: 5151 })),
    setLaunchAtLogin: vi.fn(async (enabled: boolean) => enabled),
    quitApp: vi.fn(async () => undefined),
    onTrayAction: vi.fn((listener: (action: DesktopTrayNavigateAction) => void) => {
      listener({ type: 'navigate', view: 'approvals' });
      return () => undefined;
    }),
    selectDirectory: vi.fn(async () => '/Users/dev/project'),
    openExternal: vi.fn(async () => true),
    revealWorkspacePath: vi.fn(async () => true),
    openAttachment: vi.fn(async () => true),
  };
}

describe('desktopBridge', () => {
  it('reports all desktop capabilities as false and uses browser fallbacks when desktop API is absent', async () => {
    const openMock = vi.fn(() => null);
    const bridge = createDesktopBridge({ open: openMock as unknown as typeof window.open });

    expect(bridge.isDesktop).toBe(false);
    expect(bridge.platform).toBeNull();
    expect(bridge.hasMacInsetTitlebar).toBe(false);
    expect(bridge.canSelectDirectory).toBe(false);
    expect(bridge.canRevealWorkspacePath).toBe(false);
    expect(bridge.canManageDesktopLifecycle).toBe(false);

    expect(await bridge.selectDirectory()).toBeNull();
    expect(await bridge.revealWorkspacePath('shared/notes.md')).toBe(false);
    expect(await bridge.getDaemonStatus()).toBeNull();
    expect(await bridge.restartDaemon()).toBeNull();
    expect(await bridge.setLaunchAtLogin(true)).toBe(false);
    await expect(bridge.quitApp({ keepDaemonOnQuit: true })).resolves.toBeUndefined();

    const trayListener = vi.fn();
    const off = bridge.onTrayAction(trayListener);
    expect(trayListener).not.toHaveBeenCalled();
    expect(() => off()).not.toThrow();

    expect(await bridge.openExternal('https://example.com')).toBe(true);
    expect(openMock).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer');

    const getFallbackBlobUrl = vi.fn(async () => 'blob:http://127.0.0.1:43010/att-1');
    expect(await bridge.openAttachment('att_1', 'report.pdf', getFallbackBlobUrl)).toBe(true);
    expect(getFallbackBlobUrl).toHaveBeenCalledTimes(1);
    expect(openMock).toHaveBeenCalledWith(
      'blob:http://127.0.0.1:43010/att-1',
      '_blank',
      'noopener',
    );
  });

  it('handles null window safely for SSR/non-browser environments', async () => {
    const bridge = createDesktopBridge(null);

    expect(bridge.isDesktop).toBe(false);
    expect(bridge.hasMacInsetTitlebar).toBe(false);
    expect(await bridge.openExternal('https://example.com')).toBe(false);
    expect(await bridge.openAttachment('att_1', 'report.pdf', async () => 'blob:unused')).toBe(
      false,
    );
  });

  it('enables macOS inset titlebar and delegates to desktop API on darwin', async () => {
    const api = makeDesktopApi('darwin');
    const openMock = vi.fn(() => null);
    const bridge = createDesktopBridge({
      singularity: api,
      open: openMock as unknown as typeof window.open,
    });

    expect(bridge.isDesktop).toBe(true);
    expect(bridge.platform).toBe('darwin');
    expect(bridge.hasMacInsetTitlebar).toBe(true);
    expect(bridge.canSelectDirectory).toBe(true);
    expect(bridge.canRevealWorkspacePath).toBe(true);
    expect(bridge.canManageDesktopLifecycle).toBe(true);

    expect(await bridge.selectDirectory()).toBe('/Users/dev/project');
    expect(await bridge.revealWorkspacePath('shared/spec.md')).toBe(true);
    expect(await bridge.openExternal('https://github.com')).toBe(true);
    expect(openMock).not.toHaveBeenCalled();

    const fallback = vi.fn(async () => 'blob:should-not-run');
    expect(await bridge.openAttachment('att_1', 'doc.txt', fallback)).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
    expect(api.openAttachment).toHaveBeenCalledWith('att_1', 'doc.txt');

    expect(await bridge.getDaemonStatus()).toEqual(sampleStatus);
    expect((await bridge.restartDaemon())?.pid).toBe(5151);
    expect(await bridge.setLaunchAtLogin(true)).toBe(true);
    await bridge.quitApp({ keepDaemonOnQuit: false });
    expect(api.quitApp).toHaveBeenCalledWith({ keepDaemonOnQuit: false });

    const actions: DesktopTrayNavigateAction[] = [];
    const off = bridge.onTrayAction((action) => actions.push(action));
    expect(actions).toEqual([{ type: 'navigate', view: 'approvals' }]);
    off();
  });

  it('sets hasMacInsetTitlebar to false on non-macOS desktop platforms', () => {
    const linuxBridge = createDesktopBridge({ singularity: makeDesktopApi('linux') });
    expect(linuxBridge.isDesktop).toBe(true);
    expect(linuxBridge.platform).toBe('linux');
    expect(linuxBridge.hasMacInsetTitlebar).toBe(false);
    expect(linuxBridge.canSelectDirectory).toBe(true);
    expect(linuxBridge.canRevealWorkspacePath).toBe(true);
    expect(linuxBridge.canManageDesktopLifecycle).toBe(true);

    const winBridge = createDesktopBridge({ singularity: makeDesktopApi('win32') });
    expect(winBridge.isDesktop).toBe(true);
    expect(winBridge.platform).toBe('win32');
    expect(winBridge.hasMacInsetTitlebar).toBe(false);
  });
});
