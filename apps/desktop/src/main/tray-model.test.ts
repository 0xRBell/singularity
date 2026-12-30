import { describe, expect, it } from 'vitest';
import {
  buildTrayMenuDescriptors,
  buildTrayTooltip,
  createDefaultTrayState,
  renderTrayIconRgba,
  resolveTrayBadgeTone,
} from './tray-model';

describe('tray-model', () => {
  it('resolves badge tone with priority error > attention > normal', () => {
    const base = createDefaultTrayState(43010);
    expect(resolveTrayBadgeTone(base)).toBe('error'); // daemon offline

    const online = { ...base, daemonOnline: true, daemonMode: 'external' as const };
    expect(resolveTrayBadgeTone(online)).toBe('normal');

    const withApprovals = { ...online, pendingApprovals: 2 };
    expect(resolveTrayBadgeTone(withApprovals)).toBe('attention');

    const withCrash = { ...withApprovals, crashedServices: 1 };
    expect(resolveTrayBadgeTone(withCrash)).toBe('error');
  });

  it('builds informative tooltip reflecting daemon, services, routines, approvals, and crashes', () => {
    const offline = createDefaultTrayState();
    expect(buildTrayTooltip(offline)).toBe('Singularity · Daemon Offline');

    const active = {
      ...offline,
      daemonOnline: true,
      runningServices: 2,
      enabledRoutines: 3,
      pendingApprovals: 1,
      crashedServices: 1,
    };
    expect(buildTrayTooltip(active)).toBe(
      'Singularity · 2 Services · 3 Routines · 1 Pending Approval · 1 Crashed',
    );
  });

  it('builds dynamic context menu items for window toggle, services submenu, and quit behavior', () => {
    const state = {
      ...createDefaultTrayState(43010),
      daemonOnline: true,
      daemonMode: 'managed' as const,
      windowVisible: false,
      pendingApprovals: 3,
      enabledRoutines: 2,
      totalRoutines: 4,
      runningServices: 1,
      crashedServices: 1,
      totalServices: 2,
      keepDaemonOnQuit: false,
      services: [
        {
          id: 'svc_1',
          name: 'RSS Watcher',
          runtimeStatus: 'running' as const,
          assignedPort: 43100,
        },
        { id: 'svc_2', name: 'Sync Worker', runtimeStatus: 'crashed' as const, assignedPort: null },
      ],
    };

    const items = buildTrayMenuDescriptors(state);
    const byId = new Map(items.filter((i) => i.kind === 'item').map((i) => [i.id, i]));

    expect(byId.get('window:toggle')?.label).toBe('Open Singularity');
    expect(byId.get('window:toggle')?.action).toEqual({ type: 'show_window' });
    expect(byId.get('daemon:status')?.label).toBe('Daemon: Running (managed · :43010)');
    expect(byId.get('nav:approvals')?.label).toBe('Pending Approvals (3)');
    expect(byId.get('nav:routines')?.label).toBe('Routines (2/4 active)');
    expect(byId.get('nav:services')?.label).toBe('Services (1 running, 1 crashed)');
    expect(byId.get('nav:services')?.submenu).toHaveLength(4); // 2 services + sep + open workbench
    expect(byId.get('action:stop-all')?.enabled).toBe(true);
    expect(byId.get('app:quit')?.label).toBe('Quit Singularity & Stop Daemon');
  });

  it('renders valid 36x36 RGBA icon bitmaps for normal, attention, and error tones', () => {
    const normal = renderTrayIconRgba('normal');
    expect(normal.width).toBe(36);
    expect(normal.height).toBe(36);
    expect(normal.rgba.length).toBe(36 * 36 * 4);
    expect(normal.isTemplate).toBe(true);

    const errorIcon = renderTrayIconRgba('error');
    expect(errorIcon.isTemplate).toBe(false);
    // Verify top-right badge pixel area contains non-zero red channel
    const dotX = Math.round(36 * 0.78);
    const dotY = Math.round(36 * 0.22);
    const idx = (dotY * 36 + dotX) * 4;
    expect(errorIcon.rgba[idx]).toBe(239);
    expect(errorIcon.rgba[idx + 3]).toBeGreaterThan(200);
  });
});
