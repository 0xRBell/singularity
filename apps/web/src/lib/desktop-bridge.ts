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

export interface DesktopTrayNavigateAction {
  type: 'navigate';
  view: 'approvals' | 'routines' | 'services' | 'settings';
}

export interface SingularityDesktopApi {
  readonly platform?: string;
  getDaemonStatus?(): Promise<DaemonLifecycleStatus>;
  restartDaemon?(): Promise<DaemonLifecycleStatus>;
  setLaunchAtLogin?(enabled: boolean): Promise<boolean>;
  quitApp?(options?: { keepDaemonOnQuit?: boolean }): Promise<void>;
  onTrayAction?(listener: (action: DesktopTrayNavigateAction) => void): () => void;
  selectDirectory?(): Promise<string | null>;
  openExternal?(url: string): Promise<boolean>;
  revealWorkspacePath?(relativePath: string): Promise<boolean>;
  openAttachment?(attachmentId: string, filename: string): Promise<boolean>;
  retryLoadWorkbench?(): Promise<DaemonLifecycleStatus>;
}

declare global {
  interface Window {
    singularity?: SingularityDesktopApi;
  }
}

export interface DesktopBridgeWindowLike {
  singularity?: SingularityDesktopApi;
  open?: typeof window.open;
}

export interface DesktopBridge {
  readonly isDesktop: boolean;
  readonly platform: string | null;
  readonly hasMacInsetTitlebar: boolean;
  readonly canSelectDirectory: boolean;
  readonly canRevealWorkspacePath: boolean;
  readonly canManageDesktopLifecycle: boolean;
  selectDirectory(): Promise<string | null>;
  revealWorkspacePath(relativePath: string): Promise<boolean>;
  openExternal(url: string): Promise<boolean>;
  openAttachment(
    attachmentId: string,
    filename: string,
    getFallbackBlobUrl: () => Promise<string>,
  ): Promise<boolean>;
  getDaemonStatus(): Promise<DaemonLifecycleStatus | null>;
  restartDaemon(): Promise<DaemonLifecycleStatus | null>;
  setLaunchAtLogin(enabled: boolean): Promise<boolean>;
  quitApp(options?: { keepDaemonOnQuit?: boolean }): Promise<void>;
  onTrayAction(listener: (action: DesktopTrayNavigateAction) => void): () => void;
}

export function createDesktopBridge(
  win?: DesktopBridgeWindowLike | null,
): DesktopBridge {
  const resolveWin = (): DesktopBridgeWindowLike | null => {
    if (win !== undefined) return win;
    return typeof window !== 'undefined' ? window : null;
  };

  const resolveApi = (): SingularityDesktopApi | undefined => resolveWin()?.singularity;

  return {
    get isDesktop(): boolean {
      return Boolean(resolveApi());
    },

    get platform(): string | null {
      const platform = resolveApi()?.platform;
      return typeof platform === 'string' && platform.length > 0 ? platform : null;
    },

    get hasMacInsetTitlebar(): boolean {
      return this.isDesktop && this.platform === 'darwin';
    },

    get canSelectDirectory(): boolean {
      return typeof resolveApi()?.selectDirectory === 'function';
    },

    get canRevealWorkspacePath(): boolean {
      return typeof resolveApi()?.revealWorkspacePath === 'function';
    },

    get canManageDesktopLifecycle(): boolean {
      const api = resolveApi();
      return (
        typeof api?.getDaemonStatus === 'function' &&
        typeof api?.restartDaemon === 'function' &&
        typeof api?.quitApp === 'function'
      );
    },

    async selectDirectory(): Promise<string | null> {
      const api = resolveApi();
      if (typeof api?.selectDirectory !== 'function') return null;
      return api.selectDirectory();
    },

    async revealWorkspacePath(relativePath: string): Promise<boolean> {
      const api = resolveApi();
      if (typeof api?.revealWorkspacePath !== 'function') return false;
      return api.revealWorkspacePath(relativePath);
    },

    async openExternal(url: string): Promise<boolean> {
      const api = resolveApi();
      if (typeof api?.openExternal === 'function') {
        return api.openExternal(url);
      }
      const targetWin = resolveWin();
      if (typeof targetWin?.open === 'function') {
        targetWin.open(url, '_blank', 'noopener,noreferrer');
        return true;
      }
      return false;
    },

    async openAttachment(
      attachmentId: string,
      filename: string,
      getFallbackBlobUrl: () => Promise<string>,
    ): Promise<boolean> {
      const api = resolveApi();
      if (typeof api?.openAttachment === 'function') {
        return api.openAttachment(attachmentId, filename);
      }
      const targetWin = resolveWin();
      if (typeof targetWin?.open === 'function') {
        const blobUrl = await getFallbackBlobUrl();
        targetWin.open(blobUrl, '_blank', 'noopener');
        return true;
      }
      return false;
    },

    async getDaemonStatus(): Promise<DaemonLifecycleStatus | null> {
      const api = resolveApi();
      if (typeof api?.getDaemonStatus !== 'function') return null;
      return api.getDaemonStatus();
    },

    async restartDaemon(): Promise<DaemonLifecycleStatus | null> {
      const api = resolveApi();
      if (typeof api?.restartDaemon !== 'function') return null;
      return api.restartDaemon();
    },

    async setLaunchAtLogin(enabled: boolean): Promise<boolean> {
      const api = resolveApi();
      if (typeof api?.setLaunchAtLogin !== 'function') return false;
      return api.setLaunchAtLogin(enabled);
    },

    async quitApp(options?: { keepDaemonOnQuit?: boolean }): Promise<void> {
      const api = resolveApi();
      if (typeof api?.quitApp !== 'function') return;
      await api.quitApp(options);
    },

    onTrayAction(listener: (action: DesktopTrayNavigateAction) => void): () => void {
      const api = resolveApi();
      if (typeof api?.onTrayAction !== 'function') {
        return () => {};
      }
      return api.onTrayAction((action) => {
        if (action && action.type === 'navigate') {
          listener(action);
        }
      });
    },
  };
}

export const desktopBridge: DesktopBridge = createDesktopBridge();
