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
  readonly platform: string;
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

declare global {
  interface Window {
    singularity?: SingularityBridge;
  }
}
