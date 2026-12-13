export interface SingularityBridge {
  readonly platform: string;
  getDaemonConfig(): Promise<{ url: string; token: string | null }>;
}

declare global {
  interface Window {
    singularity?: SingularityBridge;
  }
}
