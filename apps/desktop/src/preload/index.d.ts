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
  readonly platform: string;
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

declare global {
  interface Window {
    singularity?: SingularityBridge;
  }
}
