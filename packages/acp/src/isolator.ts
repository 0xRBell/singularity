export interface IsolationPolicy {
  workspaceRoot: string;
  appInternalRoot: string;
  botHomeDir: string;
  botPrivateDir: string;
  otherBotHomes: string[];
  otherBotPrivateDirs: string[];
  sharedDir: string;
  extraReadWritePaths: string[];
}

export interface WrappedSpawnCommand {
  command: string;
  args: string[];
  cleanup?: () => void;
}

export interface ExecutionIsolator {
  readonly kind: 'macos-seatbelt' | 'linux-bwrap' | 'noop';
  wrapSpawn(command: string, args: string[], policy: IsolationPolicy): WrappedSpawnCommand;
}

export class NoopIsolator implements ExecutionIsolator {
  public readonly kind = 'noop' as const;

  wrapSpawn(command: string, args: string[]): WrappedSpawnCommand {
    return { command, args };
  }
}
