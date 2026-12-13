import { contextBridge, ipcRenderer } from 'electron';

export interface SingularityBridge {
  readonly platform: NodeJS.Platform;
  getDaemonConfig(): Promise<{ url: string; token: string | null }>;
}

const bridge: SingularityBridge = {
  platform: process.platform,
  getDaemonConfig: () => ipcRenderer.invoke('singularity:get-daemon-config'),
};

contextBridge.exposeInMainWorld('singularity', bridge);
