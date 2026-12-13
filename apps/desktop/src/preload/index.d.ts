export interface DaemonConfig {
  url: string;
  token: string | null;
  defaultWorkspacePath: string;
}

export interface SingularityBridge {
  readonly platform: string;
  getDaemonConfig(): Promise<DaemonConfig>;
  selectDirectory(): Promise<string | null>;
  openExternal(url: string): Promise<boolean>;
}

declare global {
  interface Window {
    singularity?: SingularityBridge;
  }
}
