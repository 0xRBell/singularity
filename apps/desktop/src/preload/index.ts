import { contextBridge, ipcRenderer } from 'electron';

export interface DaemonConfig {
  url: string;
  token: string | null;
  defaultWorkspacePath: string;
}

export type DaemonLifecycleMode = 'external' | 'managed' | 'starting' | 'offline' | 'error';

export interface DaemonLifecycleStatus {
  online: boolean;
  mode: DaemonLifecycleMode;
  port: number;
  url: string;
  pid: number | null;
  keepDaemonOnQuit: boolean;
  lastError: string | null;
}

export interface TrayServiceSummary {
  id: string;
  name: string;
  runtimeStatus: 'stopped' | 'starting' | 'running' | 'crashed';
  assignedPort: number | null;
}

export interface TrayStateUpdate {
  daemonOnline?: boolean;
  pendingApprovals?: number;
  enabledRoutines?: number;
  totalRoutines?: number;
  runningServices?: number;
  crashedServices?: number;
  totalServices?: number;
  keepDaemonOnQuit?: boolean;
  services?: TrayServiceSummary[];
}

export type RendererTrayAction =
  | { type: 'navigate'; view: 'approvals' | 'routines' | 'services' | 'settings' }
  | { type: 'stop_all' };

export interface SingularityBridge {
  readonly platform: NodeJS.Platform;
  getDaemonConfig(): Promise<DaemonConfig>;
  getDaemonStatus(): Promise<DaemonLifecycleStatus>;
  restartDaemon(): Promise<DaemonLifecycleStatus>;
  updateTrayState(patch: TrayStateUpdate): Promise<void>;
  setLaunchAtLogin(enabled: boolean): Promise<boolean>;
  quitApp(options?: { keepDaemonOnQuit?: boolean }): Promise<void>;
  onTrayAction(listener: (action: RendererTrayAction) => void): () => void;
  selectDirectory(): Promise<string | null>;
  openExternal(url: string): Promise<boolean>;
  revealWorkspacePath(relativePath: string): Promise<boolean>;
  openAttachment(attachmentId: string, filename: string): Promise<boolean>;
}

const bridge: SingularityBridge = {
  platform: process.platform,
  getDaemonConfig: () => ipcRenderer.invoke('singularity:get-daemon-config'),
  getDaemonStatus: () => ipcRenderer.invoke('singularity:get-daemon-status'),
  restartDaemon: () => ipcRenderer.invoke('singularity:restart-daemon'),
  updateTrayState: (patch) => ipcRenderer.invoke('singularity:update-tray-state', patch),
  setLaunchAtLogin: (enabled) => ipcRenderer.invoke('singularity:set-launch-at-login', enabled),
  quitApp: (options) => ipcRenderer.invoke('singularity:quit-app', options),
  onTrayAction: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, action: RendererTrayAction) => {
      listener(action);
    };
    ipcRenderer.on('singularity:tray-action', handler);
    return () => {
      ipcRenderer.removeListener('singularity:tray-action', handler);
    };
  },
  selectDirectory: () => ipcRenderer.invoke('singularity:select-directory'),
  openExternal: (url: string) => ipcRenderer.invoke('singularity:open-external', url),
  revealWorkspacePath: (relativePath: string) =>
    ipcRenderer.invoke('singularity:reveal-workspace-path', relativePath),
  openAttachment: (attachmentId: string, filename: string) =>
    ipcRenderer.invoke('singularity:open-attachment', attachmentId, filename),
};

contextBridge.exposeInMainWorld('singularity', bridge);
