import type {
  AuthStatus,
  DriverCapabilities,
  McpServerConfig,
  ProviderProfile,
} from '@singularity/contracts';
import type { ExecutionIsolator } from './isolator.js';

export interface DetectionResult {
  driverId: string;
  installed: boolean;
  binaryPath?: string;
  version?: string;
  adapterAvailable?: boolean;
}

export interface AuthFlowSpec {
  kind: 'acp-authenticate' | 'pty-command';
  command?: string;
  args?: string[];
}

export interface SpawnSessionParams {
  profile: ProviderProfile;
  botId: string;
  cwd: string;
  mcpServers: McpServerConfig[];
  systemPrompt?: {
    mode: 'append' | 'override';
    text: string;
  };
  isolator: ExecutionIsolator;
  env: Record<string, string>;
}

export interface ResumeSessionParams extends SpawnSessionParams {
  acpSessionId: string;
}

export interface AcpSessionHandle {
  readonly acpSessionId: string;
  readonly capabilities: DriverCapabilities;
  prompt(text: string): Promise<void>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

export interface ProviderDriver {
  readonly id: string;
  readonly displayName: string;
  readonly transport: 'acp-stdio' | 'custom';

  detectInstallation(): Promise<DetectionResult>;
  checkAuth(profile: ProviderProfile): Promise<AuthStatus>;
  buildAuthFlow(profile: ProviderProfile): AuthFlowSpec;
  spawnSession(params: SpawnSessionParams): Promise<AcpSessionHandle>;
  resumeSession(params: ResumeSessionParams): Promise<AcpSessionHandle>;
}
