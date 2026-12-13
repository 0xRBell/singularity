import { contextBridge, ipcRenderer } from 'electron';

export interface DaemonConfig {
  url: string;
  token: string | null;
  defaultWorkspacePath: string;
}

export interface SingularityBridge {
  readonly platform: NodeJS.Platform;
  getDaemonConfig(): Promise<DaemonConfig>;
  selectDirectory(): Promise<string | null>;
  openExternal(url: string): Promise<boolean>;
}

const bridge: SingularityBridge = {
  platform: process.platform,
  getDaemonConfig: () => ipcRenderer.invoke('singularity:get-daemon-config'),
  selectDirectory: () => ipcRenderer.invoke('singularity:select-directory'),
  openExternal: (url: string) => ipcRenderer.invoke('singularity:open-external', url),
};

contextBridge.exposeInMainWorld('singularity', bridge);
