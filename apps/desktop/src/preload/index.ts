import { contextBridge, ipcRenderer } from 'electron';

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

export interface RendererTrayAction {
  type: 'navigate';
  view: 'approvals' | 'routines' | 'services' | 'settings';
}

export interface SingularityBridge {
  readonly platform: NodeJS.Platform;
  getDaemonStatus(): Promise<DaemonLifecycleStatus>;
  restartDaemon(): Promise<DaemonLifecycleStatus>;
  retryLoadWorkbench(): Promise<DaemonLifecycleStatus>;
  setLaunchAtLogin(enabled: boolean): Promise<boolean>;
  quitApp(options?: { keepDaemonOnQuit?: boolean }): Promise<void>;
  onTrayAction(listener: (action: RendererTrayAction) => void): () => void;
  selectDirectory(): Promise<string | null>;
  openExternal(url: string): Promise<boolean>;
  revealWorkspacePath(relativePath: string): Promise<boolean>;
  openAttachment(attachmentId: string, filename: string): Promise<boolean>;
}

const trayListeners = new Set<(action: RendererTrayAction) => void>();
let bufferedTrayAction: RendererTrayAction | null = null;

ipcRenderer.on(
  'singularity:tray-action',
  (_event: Electron.IpcRendererEvent, action: RendererTrayAction) => {
    if (trayListeners.size === 0) {
      bufferedTrayAction = action;
      return;
    }
    for (const listener of trayListeners) {
      listener(action);
    }
  },
);

const bridge: SingularityBridge = {
  platform: process.platform,
  getDaemonStatus: () => ipcRenderer.invoke('singularity:get-daemon-status'),
  restartDaemon: () => ipcRenderer.invoke('singularity:restart-daemon'),
  retryLoadWorkbench: () => ipcRenderer.invoke('singularity:retry-load-workbench'),
  setLaunchAtLogin: (enabled) => ipcRenderer.invoke('singularity:set-launch-at-login', enabled),
  quitApp: (options) => ipcRenderer.invoke('singularity:quit-app', options),
  onTrayAction: (listener) => {
    trayListeners.add(listener);
    if (bufferedTrayAction) {
      const queued = bufferedTrayAction;
      bufferedTrayAction = null;
      listener(queued);
    }
    return () => {
      trayListeners.delete(listener);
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
