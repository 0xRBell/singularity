export type DaemonLifecycleMode = 'external' | 'managed' | 'starting' | 'offline' | 'error';

export interface TrayServiceSummary {
  id: string;
  name: string;
  runtimeStatus: 'stopped' | 'starting' | 'running' | 'crashed';
  assignedPort: number | null;
}

export interface TrayStateSnapshot {
  daemonOnline: boolean;
  daemonMode: DaemonLifecycleMode;
  daemonPort: number;
  windowVisible: boolean;
  pendingApprovals: number;
  enabledRoutines: number;
  totalRoutines: number;
  runningServices: number;
  crashedServices: number;
  totalServices: number;
  keepDaemonOnQuit: boolean;
  services: TrayServiceSummary[];
}

export type TrayAction =
  | { type: 'show_window' }
  | { type: 'hide_window' }
  | { type: 'navigate'; view: 'approvals' | 'routines' | 'services' | 'settings' }
  | { type: 'stop_all' }
  | { type: 'restart_daemon' }
  | { type: 'quit' };

export type TrayMenuItemDescriptor =
  | { kind: 'separator' }
  | {
      kind: 'item';
      id: string;
      label: string;
      enabled?: boolean;
      sublabel?: string;
      action?: TrayAction;
      submenu?: TrayMenuItemDescriptor[];
    };

export type TrayBadgeTone = 'normal' | 'attention' | 'error';

export function createDefaultTrayState(daemonPort = 43010): TrayStateSnapshot {
  return {
    daemonOnline: false,
    daemonMode: 'offline',
    daemonPort,
    windowVisible: true,
    pendingApprovals: 0,
    enabledRoutines: 0,
    totalRoutines: 0,
    runningServices: 0,
    crashedServices: 0,
    totalServices: 0,
    keepDaemonOnQuit: true,
    services: [],
  };
}

export function resolveTrayBadgeTone(state: TrayStateSnapshot): TrayBadgeTone {
  if (state.crashedServices > 0 || !state.daemonOnline) {
    return 'error';
  }
  if (state.pendingApprovals > 0) {
    return 'attention';
  }
  return 'normal';
}

export function buildTrayTooltip(state: TrayStateSnapshot): string {
  const parts: string[] = ['Singularity'];
  if (!state.daemonOnline) {
    parts.push('Daemon Offline');
  } else {
    parts.push(`${state.runningServices} Service${state.runningServices === 1 ? '' : 's'}`);
    if (state.enabledRoutines > 0) {
      parts.push(`${state.enabledRoutines} Routine${state.enabledRoutines === 1 ? '' : 's'}`);
    }
  }
  if (state.pendingApprovals > 0) {
    parts.push(
      `${state.pendingApprovals} Pending Approval${state.pendingApprovals === 1 ? '' : 's'}`,
    );
  }
  if (state.crashedServices > 0) {
    parts.push(`${state.crashedServices} Crashed`);
  }
  return parts.join(' · ');
}

export function buildTrayMenuDescriptors(state: TrayStateSnapshot): TrayMenuItemDescriptor[] {
  const daemonStatusLabel = !state.daemonOnline
    ? state.daemonMode === 'starting'
      ? `Daemon: Starting (:${state.daemonPort})`
      : `Daemon: Offline (:${state.daemonPort})`
    : state.daemonMode === 'managed'
      ? `Daemon: Running (managed · :${state.daemonPort})`
      : `Daemon: Connected (:${state.daemonPort})`;

  const approvalsLabel =
    state.pendingApprovals > 0
      ? `Pending Approvals (${state.pendingApprovals})`
      : 'Approvals Inbox (0)';

  const routinesLabel =
    state.totalRoutines > 0
      ? `Routines (${state.enabledRoutines}/${state.totalRoutines} active)`
      : 'Routines (0)';

  const servicesSummary =
    state.crashedServices > 0
      ? `Services (${state.runningServices} running, ${state.crashedServices} crashed)`
      : `Services (${state.runningServices}/${state.totalServices} running)`;

  const serviceSubmenu: TrayMenuItemDescriptor[] =
    state.services.length > 0
      ? [
          ...state.services.slice(0, 8).map((svc): TrayMenuItemDescriptor => {
            const statusSymbol =
              svc.runtimeStatus === 'running'
                ? '●'
                : svc.runtimeStatus === 'crashed'
                  ? '!'
                  : svc.runtimeStatus === 'starting'
                    ? '◐'
                    : '○';
            const portText = svc.assignedPort ? ` · :${svc.assignedPort}` : '';
            return {
              kind: 'item',
              id: `service:${svc.id}`,
              label: `${statusSymbol} ${svc.name}${portText}`,
              action: { type: 'navigate', view: 'services' },
            };
          }),
          { kind: 'separator' },
          {
            kind: 'item',
            id: 'services:open',
            label: 'Open Services Workbench',
            action: { type: 'navigate', view: 'services' },
          },
        ]
      : [
          {
            kind: 'item',
            id: 'services:empty',
            label: 'No Services registered',
            enabled: false,
          },
          { kind: 'separator' },
          {
            kind: 'item',
            id: 'services:open',
            label: 'Open Services Workbench',
            action: { type: 'navigate', view: 'services' },
          },
        ];

  const quitLabel = state.keepDaemonOnQuit
    ? 'Quit Singularity (Keep Daemon Running)'
    : 'Quit Singularity & Stop Daemon';

  return [
    {
      kind: 'item',
      id: 'window:toggle',
      label: state.windowVisible ? 'Hide Workbench' : 'Open Singularity',
      action: state.windowVisible ? { type: 'hide_window' } : { type: 'show_window' },
    },
    { kind: 'separator' },
    {
      kind: 'item',
      id: 'daemon:status',
      label: daemonStatusLabel,
      enabled: false,
    },
    {
      kind: 'item',
      id: 'nav:approvals',
      label: approvalsLabel,
      action: { type: 'navigate', view: 'approvals' },
    },
    {
      kind: 'item',
      id: 'nav:routines',
      label: routinesLabel,
      action: { type: 'navigate', view: 'routines' },
    },
    {
      kind: 'item',
      id: 'nav:services',
      label: servicesSummary,
      submenu: serviceSubmenu,
    },
    { kind: 'separator' },
    {
      kind: 'item',
      id: 'action:stop-all',
      label: 'Stop All Bots',
      enabled: state.daemonOnline,
      action: { type: 'stop_all' },
    },
    {
      kind: 'item',
      id: 'action:restart-daemon',
      label: 'Restart Local Daemon',
      action: { type: 'restart_daemon' },
    },
    { kind: 'separator' },
    {
      kind: 'item',
      id: 'app:quit',
      label: quitLabel,
      action: { type: 'quit' },
    },
  ];
}

export interface TrayIconBitmap {
  width: number;
  height: number;
  scaleFactor: number;
  rgba: Uint8Array;
  isTemplate: boolean;
}

function setPixel(
  buf: Uint8Array,
  width: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  if (x < 0 || y < 0 || x >= width || y >= width) return;
  const idx = (y * width + x) * 4;
  const alpha = Math.max(0, Math.min(255, Math.round(a)));
  if (alpha <= (buf[idx + 3] ?? 0) && alpha < 255) return;
  buf[idx] = r;
  buf[idx + 1] = g;
  buf[idx + 2] = b;
  buf[idx + 3] = alpha;
}

/**
 * Generates a crisp 36x36 (@2x = 18pt) monochrome Singularity ring-and-core icon
 * with an optional semantic status dot (amber for pending Approvals, rose-red for crashed Services).
 */
export function renderTrayIconRgba(
  tone: TrayBadgeTone,
  options?: { darkIcon?: boolean; size?: number },
): TrayIconBitmap {
  const size = options?.size ?? 36;
  const rgba = new Uint8Array(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const fg = options?.darkIcon === false ? 245 : 22;

  const outerR = size * 0.36;
  const ringHalfWidth = Math.max(1.35, size * 0.048);
  const coreR = size * 0.13;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dist = Math.hypot(x - cx, y - cy);
      const ringDist = Math.abs(dist - outerR);
      if (ringDist <= ringHalfWidth + 0.8) {
        const cov = Math.max(0, Math.min(1, ringHalfWidth + 0.8 - ringDist));
        setPixel(rgba, size, x, y, fg, fg, fg, cov * 255);
      }
      if (dist <= coreR + 0.8) {
        const cov = Math.max(0, Math.min(1, coreR + 0.8 - dist));
        setPixel(rgba, size, x, y, fg, fg, fg, cov * 255);
      }
    }
  }

  if (tone !== 'normal') {
    const dotCx = size * 0.78;
    const dotCy = size * 0.22;
    const dotR = size * 0.14;
    const [dr, dg, db] = tone === 'error' ? [239, 68, 68] : [245, 158, 11];
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const dist = Math.hypot(x - dotCx, y - dotCy);
        if (dist <= dotR + 0.6) {
          const cov = Math.max(0, Math.min(1, dotR + 0.6 - dist));
          const idx = (y * size + x) * 4;
          rgba[idx] = dr;
          rgba[idx + 1] = dg;
          rgba[idx + 2] = db;
          rgba[idx + 3] = Math.round(cov * 255);
        }
      }
    }
  }

  return {
    width: size,
    height: size,
    scaleFactor: 2,
    rgba,
    isTemplate: tone === 'normal',
  };
}
