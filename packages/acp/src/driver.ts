import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  UNAVAILABLE_PROVIDER_QUOTA,
  type AuthStatus,
  type DriverCapabilities,
  type McpServerConfig,
  type ProviderModelCatalog,
  type ProviderProfile,
  type ProviderQuota,
} from '@singularity/contracts';
import { ACP_CLIENT_CAPABILITIES } from './compaction.js';
import {
  extractModelCatalog,
  extractSessionModeCatalog,
  resolveAcpModeForPermissionMode,
  type AcpPermissionMode,
  type AcpSessionModeCatalog,
} from './config-options.js';
import {
  extractVersion,
  findBinary,
  getCandidateSearchPaths,
  runProbeCommand,
  sanitizeSpawnEnv,
} from './discovery.js';
import type { AcpTurnEvent, PermissionRequestHandler } from './events.js';
import {
  detectSeatbeltDenial,
  expandLeadingTilde,
  type ExecutionIsolator,
  type IsolationPolicy,
} from './isolator.js';
import { JsonRpcRemoteError, JsonRpcStdioTransport } from './jsonrpc.js';
import {
  ACP_PROTOCOL_VERSION,
  JSON_RPC_ERROR_CODES,
  type AcpAuthenticateResult,
  type AcpAuthMethod,
  type AcpInitializeResult,
  type AcpLoadSessionResult,
  type AcpMcpServerParam,
  type AcpNewSessionParams,
  type AcpNewSessionResult,
  type AcpSessionConfigOption,
  type AcpSessionUpdateParams,
  type AcpSetConfigOptionResult,
} from './protocol.js';
import { AcpSessionRuntime } from './session.js';
import { parseAgyStructuredQuota, parseGrokBillingQuota, quotaFromProbeResult } from './usage.js';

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
  methodId?: string;
}

export interface SpawnSessionParams {
  profile: ProviderProfile;
  botId?: string | null;
  cwd: string;
  mcpServers: McpServerConfig[];
  model?: string;
  reasoningLevel?: string;
  codeMode?: 'off' | 'on';
  permissionMode?: AcpPermissionMode;
  systemPrompt?: {
    mode: 'append' | 'override';
    text: string;
    /**
     * Optional stable prompt layers (Layers 1–3) materialized into `.singularity-instructions.md`
     * when falling back from native ACP `systemPrompt`, keeping per-conversation Dynamic Context
     * out of the shared file in the Bot's home directory. Defaults to `text` when omitted.
     */
    stableText?: string;
    /**
     * When true and native `supportsSystemPrompt === 'none'`, skip writing
     * `.singularity-instructions.md` into `cwd` (so git worktrees are never dirtied)
     * while still passing `fallbackSystemPrompt` to the session runtime.
     */
    skipFallbackFile?: boolean;
  };
  isolator: ExecutionIsolator;
  isolationPolicy?: IsolationPolicy;
  env: Record<string, string>;
  onEvent?: (event: AcpTurnEvent) => void;
  onPermissionRequest?: PermissionRequestHandler;
  initializeTimeoutMs?: number;
}

export interface ResumeSessionParams extends SpawnSessionParams {
  acpSessionId: string;
}

export interface AcpSessionHandle {
  readonly acpSessionId: string;
  readonly capabilities: DriverCapabilities;
  readonly modelCatalog?: ProviderModelCatalog;
  readonly activeModel?: string | null;
  readonly activeReasoningLevel?: string | null;
  readonly activeModeId?: string | null;
  readonly optionWarnings?: string[];
  readonly stderrLog?: string[];
  readonly lastContextUsage?: import('@singularity/contracts').ContextUsage | null;
  isAlive?(): boolean;
  onEvent?(listener: (event: AcpTurnEvent) => void): () => void;
  setModel?(modelId: string): Promise<boolean>;
  setReasoningLevel?(level: string): Promise<boolean>;
  setPermissionMode?(mode: AcpPermissionMode): Promise<boolean>;
  prompt(
    content: string | import('./session.js').PromptContentBlock[],
    turnId?: string,
  ): Promise<void>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

export interface ConnectionTestResult {
  ok: boolean;
  capabilities: DriverCapabilities;
  authStatus: AuthStatus;
  authMethods: AcpAuthMethod[];
  models: string[];
  modelCatalog?: ProviderModelCatalog;
  latencyMs: number;
  agentInfo?: { name?: string; version?: string };
  error?: string;
}

export interface AuthenticateResult {
  authenticated: boolean;
  authUrl?: string;
  error?: string;
}

export interface ProviderDriver {
  readonly id: string;
  readonly displayName: string;
  readonly transport: 'acp-stdio' | 'custom';
  readonly defaultCommand?: string;
  readonly defaultArgs?: string[];

  getDefaultProviderDirs?(env?: Record<string, string>): string[];
  detectInstallation(): Promise<DetectionResult>;
  checkAuth(profile: ProviderProfile): Promise<AuthStatus>;
  buildAuthFlow(profile: ProviderProfile): AuthFlowSpec;
  testConnection?(
    profile: ProviderProfile,
    options?: {
      env?: Record<string, string>;
      cwd?: string;
      timeoutMs?: number;
      dryProbeSession?: boolean;
    },
  ): Promise<ConnectionTestResult>;
  authenticate?(
    profile: ProviderProfile,
    methodId: string,
    options?: { env?: Record<string, string>; cwd?: string; timeoutMs?: number },
  ): Promise<AuthenticateResult>;
  spawnSession(params: SpawnSessionParams): Promise<AcpSessionHandle>;
  resumeSession(params: ResumeSessionParams): Promise<AcpSessionHandle>;
  fetchQuota?(
    profile: ProviderProfile,
    options?: { env?: Record<string, string>; timeoutMs?: number },
  ): Promise<ProviderQuota>;
}

const QUOTA_PROBE_TIMEOUT_MS = 8000;

async function fetchCliQuota(
  command: string,
  parse: (value: unknown) => ProviderQuota | null,
  options?: { env?: Record<string, string>; timeoutMs?: number },
): Promise<ProviderQuota> {
  try {
    const resolved = findBinary(command);
    if (!resolved) return UNAVAILABLE_PROVIDER_QUOTA;
    const probe = await runProbeCommand(resolved, ['usage', '--json'], {
      timeoutMs: options?.timeoutMs ?? QUOTA_PROBE_TIMEOUT_MS,
      env: options?.env,
    });
    return quotaFromProbeResult(probe, parse);
  } catch {
    return UNAVAILABLE_PROVIDER_QUOTA;
  }
}

export class SessionLoadUnsupportedError extends Error {
  constructor(driverId: string, reason?: string) {
    super(
      reason
        ? `Driver ${driverId} cannot load session: ${reason}`
        : `Driver ${driverId} does not support session/load`,
    );
    this.name = 'SessionLoadUnsupportedError';
  }
}

export class AuthRequiredError extends Error {
  public readonly authMethods: AcpAuthMethod[];

  constructor(driverId: string, authMethods: AcpAuthMethod[], detail?: string) {
    super(
      detail
        ? `Authentication required for driver ${driverId}: ${detail}`
        : `Authentication required for driver ${driverId}`,
    );
    this.name = 'AuthRequiredError';
    this.authMethods = authMethods;
  }
}

function isAuthRequiredError(err: unknown): boolean {
  if (!(err instanceof JsonRpcRemoteError)) return false;
  if (err.code === JSON_RPC_ERROR_CODES.AUTH_REQUIRED) return true;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('auth_required') ||
    msg.includes('authentication required') ||
    msg.includes('unauthenticated') ||
    msg.includes('not logged in')
  );
}

function extractModels(
  sessionResult: AcpNewSessionResult | undefined,
  catalog?: ProviderModelCatalog,
): string[] {
  if (catalog && catalog.models.length > 0) {
    return catalog.models.map((m) => m.id);
  }
  const list = sessionResult?.models?.availableModels;
  if (!Array.isArray(list)) return [];
  const ids: string[] = [];
  for (const item of list) {
    const id = item?.modelId ?? item?.id ?? item?.name;
    if (typeof id === 'string' && id.length > 0) {
      ids.push(id);
    }
  }
  return ids;
}

async function applyInitialSessionOptions(params: {
  transport: JsonRpcStdioTransport;
  sessionId: string;
  catalog: ProviderModelCatalog;
  capabilities: DriverCapabilities;
  requestedModel?: string | null;
  requestedReasoningLevel?: string | null;
  timeoutMs: number;
}): Promise<{
  catalog: ProviderModelCatalog;
  activeModel: string | null;
  activeReasoningLevel: string | null;
  warnings: string[];
}> {
  let catalog = params.catalog;
  let activeModel = catalog.currentModelId ?? null;
  let activeReasoningLevel = catalog.currentReasoningLevel ?? null;
  const warnings: string[] = [];

  let requestedModel = params.requestedModel?.trim() || null;
  if (requestedModel && catalog.models.length > 0) {
    const lower = requestedModel.toLowerCase();
    const matched =
      catalog.models.find((m) => m.id === requestedModel) ??
      catalog.models.find((m) => m.id.toLowerCase() === lower) ??
      catalog.models.find((m) => m.name.toLowerCase() === lower);
    if (matched) {
      requestedModel = matched.id;
    } else {
      warnings.push(
        `Requested model "${requestedModel}" is not in driver model catalog (${catalog.models.map((m) => m.id).join(', ')}); keeping active model "${activeModel ?? 'default'}".`,
      );
      requestedModel = null;
    }
  }

  if (requestedModel && requestedModel !== activeModel) {
    let applied = false;
    if (catalog.modelConfigId) {
      try {
        const res = await params.transport.request<AcpSetConfigOptionResult>(
          'session/set_config_option',
          {
            sessionId: params.sessionId,
            configId: catalog.modelConfigId,
            value: requestedModel,
          },
          { timeoutMs: params.timeoutMs },
        );
        applied = true;
        if (Array.isArray(res?.configOptions)) {
          catalog = extractModelCatalog({
            configOptions: res.configOptions,
            previous: catalog,
          });
          activeModel = catalog.currentModelId ?? requestedModel;
          activeReasoningLevel = catalog.currentReasoningLevel ?? activeReasoningLevel;
        } else {
          activeModel = requestedModel;
          catalog = { ...catalog, currentModelId: requestedModel };
        }
      } catch {
        applied = false;
      }
    }

    if (!applied) {
      try {
        await params.transport.request(
          'session/set_model',
          {
            sessionId: params.sessionId,
            modelId: requestedModel,
          },
          { timeoutMs: params.timeoutMs },
        );
        applied = true;
        activeModel = requestedModel;
        catalog = { ...catalog, currentModelId: requestedModel };
      } catch {
        // Agent does not support live model switching; keep negotiated model
      }
    }

    if (!applied || (activeModel && activeModel !== requestedModel)) {
      warnings.push(
        `Requested model "${requestedModel}" could not be applied; active model is "${activeModel ?? 'default'}".`,
      );
    }
  }

  let requestedReasoning = params.requestedReasoningLevel?.trim() || null;
  if (
    requestedReasoning &&
    catalog.reasoningConfigId &&
    requestedReasoning !== activeReasoningLevel
  ) {
    if (catalog.reasoningLevels.length > 0) {
      const lower = requestedReasoning.toLowerCase();
      const matchedLevel =
        catalog.reasoningLevels.find((r) => r.id === requestedReasoning) ??
        catalog.reasoningLevels.find((r) => r.id.toLowerCase() === lower) ??
        catalog.reasoningLevels.find((r) => r.name.toLowerCase() === lower);
      if (matchedLevel) {
        requestedReasoning = matchedLevel.id;
      } else {
        warnings.push(
          `Requested effort "${requestedReasoning}" is not in driver reasoning catalog (${catalog.reasoningLevels.map((r) => r.id).join(', ')}); keeping active effort "${activeReasoningLevel ?? 'default'}".`,
        );
        requestedReasoning = null;
      }
    }

    if (requestedReasoning && requestedReasoning !== activeReasoningLevel) {
      try {
        const res = await params.transport.request<AcpSetConfigOptionResult>(
          'session/set_config_option',
          {
            sessionId: params.sessionId,
            configId: catalog.reasoningConfigId,
            value: requestedReasoning,
          },
          { timeoutMs: params.timeoutMs },
        );
        if (Array.isArray(res?.configOptions)) {
          catalog = extractModelCatalog({
            configOptions: res.configOptions,
            previous: catalog,
          });
          activeReasoningLevel = catalog.currentReasoningLevel ?? requestedReasoning;
        } else {
          activeReasoningLevel = requestedReasoning;
          catalog = { ...catalog, currentReasoningLevel: requestedReasoning };
        }
        if (activeReasoningLevel && activeReasoningLevel !== requestedReasoning) {
          warnings.push(
            `Requested effort "${requestedReasoning}" was overridden by driver to "${activeReasoningLevel}".`,
          );
        }
      } catch {
        warnings.push(
          `Requested effort "${requestedReasoning}" could not be applied; active effort is "${activeReasoningLevel ?? 'default'}".`,
        );
      }
    }
  }

  if (catalog.models.length > 0) {
    params.capabilities.supportsModelSelection = true;
  }
  if (catalog.reasoningLevels.length > 0) {
    params.capabilities.supportsReasoningSelection = true;
  }

  return { catalog, activeModel, activeReasoningLevel, warnings };
}

function findCodeModeConfigOption(
  configOptions: AcpSessionConfigOption[] | undefined,
): AcpSessionConfigOption | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  return configOptions.find((opt) => {
    const id = (opt?.id ?? opt?.configId ?? '').trim().toLowerCase();
    const category = (opt?.category ?? '').trim().toLowerCase();
    return (
      id === 'codemode' ||
      id === 'code_mode' ||
      id === 'code-mode' ||
      category === 'code_mode' ||
      category === 'codemode'
    );
  });
}

async function applyCodeModeOptionIfSupported(params: {
  transport: JsonRpcStdioTransport;
  sessionId: string;
  configOptions: AcpSessionConfigOption[] | undefined;
  codeMode?: 'off' | 'on';
  supportsCodeMode?: boolean;
  timeoutMs: number;
}): Promise<void> {
  if (params.codeMode !== 'on' || !params.supportsCodeMode) return;
  const opt = findCodeModeConfigOption(params.configOptions);
  if (!opt) return;
  const configId = (opt.id ?? opt.configId)?.trim();
  if (!configId) return;
  const value: string | boolean = opt.type === 'select' ? 'on' : true;
  try {
    await params.transport.request<AcpSetConfigOptionResult>(
      'session/set_config_option',
      {
        sessionId: params.sessionId,
        configId,
        value,
      },
      { timeoutMs: params.timeoutMs },
    );
  } catch {
    // Tolerate agents that advertise codeMode without exposing a mutable config option
  }
}

async function applyPermissionModeIfSupported(params: {
  transport: JsonRpcStdioTransport;
  sessionId: string;
  modeCatalog: AcpSessionModeCatalog;
  permissionMode?: AcpPermissionMode;
  timeoutMs: number;
}): Promise<{ modeCatalog: AcpSessionModeCatalog; activeModeId: string | null }> {
  let modeCatalog = params.modeCatalog;
  let activeModeId = modeCatalog.currentModeId ?? null;
  if (!params.permissionMode) {
    return { modeCatalog, activeModeId };
  }

  const targetModeId = resolveAcpModeForPermissionMode(modeCatalog, params.permissionMode);
  if (!targetModeId || targetModeId === activeModeId) {
    return { modeCatalog, activeModeId };
  }

  if (modeCatalog.modeConfigId) {
    try {
      const res = await params.transport.request<AcpSetConfigOptionResult>(
        'session/set_config_option',
        {
          sessionId: params.sessionId,
          configId: modeCatalog.modeConfigId,
          value: targetModeId,
        },
        { timeoutMs: params.timeoutMs },
      );
      if (Array.isArray(res?.configOptions)) {
        modeCatalog = extractSessionModeCatalog({
          configOptions: res.configOptions,
          previous: modeCatalog,
        });
        activeModeId = modeCatalog.currentModeId ?? targetModeId;
      } else {
        activeModeId = targetModeId;
        modeCatalog = { ...modeCatalog, currentModeId: targetModeId };
      }
      return { modeCatalog, activeModeId };
    } catch {
      // Fall through to legacy session/set_mode if agent prefers it
    }
  }

  try {
    await params.transport.request(
      'session/set_mode',
      {
        sessionId: params.sessionId,
        modeId: targetModeId,
      },
      { timeoutMs: params.timeoutMs },
    );
    activeModeId = targetModeId;
    modeCatalog = { ...modeCatalog, currentModeId: targetModeId };
  } catch {
    // Tolerate agents that reject live mode switching
  }

  return { modeCatalog, activeModeId };
}

export function normalizeAgentCapabilities(
  result: AcpInitializeResult | undefined,
  staticSupportsCodeMode?: boolean,
): DriverCapabilities {
  const ac = result?.agentCapabilities;
  const sp = ac?.sessionCapabilities?.systemPrompt;
  let supportsSystemPrompt: 'none' | 'append' | 'override' = 'none';
  if (sp === 'override' || (typeof sp === 'object' && sp?.override)) {
    supportsSystemPrompt = 'override';
  } else if (sp === 'append' || sp === true || (typeof sp === 'object' && sp?.append)) {
    supportsSystemPrompt = 'append';
  }

  const supportsCodeMode =
    Boolean((ac?.sessionCapabilities as Record<string, unknown> | undefined)?.codeMode) ||
    Boolean(staticSupportsCodeMode);

  return {
    supportsLoadSession: Boolean(ac?.loadSession),
    supportsSystemPrompt,
    supportsMcpStdio: true,
    supportsMcpHttp: Boolean(ac?.mcpCapabilities?.http),
    supportsMultimodal: Boolean(ac?.promptCapabilities?.image),
    supportsModelSelection: Boolean(ac?.sessionCapabilities?.models),
    supportsCodeMode,
    supportsPermissionRequests: true,
  };
}

export function toAcpMcpServers(configs: McpServerConfig[]): AcpMcpServerParam[] {
  return configs.map((cfg) => {
    const name = cfg.name ?? cfg.id;
    if (cfg.transport === 'stdio') {
      return {
        name,
        type: 'stdio',
        command: cfg.command,
        args: cfg.args,
        env: Object.entries(cfg.env).map(([k, v]) => ({ name: k, value: v })),
      };
    }
    return {
      name,
      type: 'http',
      url: cfg.url,
      headers: Object.entries(cfg.headers).map(([k, v]) => ({ name: k, value: v })),
    };
  });
}

export interface BaseAcpDriverConfig {
  id: string;
  displayName: string;
  transport?: 'acp-stdio' | 'custom';
  defaultCommand: string;
  defaultArgs: string[];
  binaryCandidates?: string[];
  versionArgs?: string[];
  authFlow: AuthFlowSpec;
  supportsCodeMode?: boolean;
}

export function resolveEffectiveProviderDirs(
  driver: Pick<ProviderDriver, 'getDefaultProviderDirs'> | undefined,
  profile: Pick<ProviderProfile, 'providerDirs'>,
  env?: Record<string, string>,
): string[] {
  const raw =
    profile.providerDirs !== undefined && profile.providerDirs !== null
      ? profile.providerDirs
      : (driver?.getDefaultProviderDirs?.(env) ?? []);
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const entry of raw) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const expanded = expandLeadingTilde(trimmed);
    if (!seen.has(expanded)) {
      seen.add(expanded);
      resolved.push(expanded);
    }
  }
  return resolved;
}

export class BaseAcpDriver implements ProviderDriver {
  public readonly id: string;
  public readonly displayName: string;
  public readonly transport: 'acp-stdio' | 'custom';
  public readonly defaultCommand: string;
  public readonly defaultArgs: string[];

  protected readonly binaryCandidates: string[];
  protected readonly versionArgs: string[];
  protected readonly authFlow: AuthFlowSpec;
  protected readonly supportsCodeMode?: boolean;

  constructor(config: BaseAcpDriverConfig) {
    this.id = config.id;
    this.displayName = config.displayName;
    this.transport = config.transport ?? 'acp-stdio';
    this.defaultCommand = config.defaultCommand;
    this.defaultArgs = config.defaultArgs;
    this.binaryCandidates = config.binaryCandidates ?? [config.defaultCommand];
    this.versionArgs = config.versionArgs ?? ['--version'];
    this.authFlow = config.authFlow;
    this.supportsCodeMode = config.supportsCodeMode;
  }

  async detectInstallation(): Promise<DetectionResult> {
    for (const bin of this.binaryCandidates) {
      const resolved = findBinary(bin);
      if (resolved) {
        const probe = await runProbeCommand(resolved, this.versionArgs, { timeoutMs: 3000 });
        const version = extractVersion(`${probe.stdout}\n${probe.stderr}`);
        return {
          driverId: this.id,
          installed: true,
          binaryPath: resolved,
          version,
        };
      }
    }

    return {
      driverId: this.id,
      installed: false,
    };
  }

  async checkAuth(profile: ProviderProfile): Promise<AuthStatus> {
    const resolved = this.resolveCommand(profile);
    if (!findBinary(resolved.command)) {
      return 'error';
    }
    return profile.authStatus ?? 'unknown';
  }

  buildAuthFlow(_profile: ProviderProfile): AuthFlowSpec {
    return this.authFlow;
  }

  async testConnection(
    profile: ProviderProfile,
    options?: {
      env?: Record<string, string>;
      cwd?: string;
      timeoutMs?: number;
      dryProbeSession?: boolean;
    },
  ): Promise<ConnectionTestResult> {
    const startedAt = Date.now();
    const { command, args } = this.resolveCommand(profile);
    const cwd = options?.cwd ?? process.cwd();
    const timeoutMs = options?.timeoutMs ?? 15_000;
    const dryProbeSession = options?.dryProbeSession ?? true;

    let spawned: SpawnedProcess | null = null;
    try {
      spawned = this.spawnProcess(command, args, cwd, options?.env ?? {});
      let asyncConfigOptions: AcpSessionConfigOption[] | undefined;
      spawned.transport.onNotification((method, params) => {
        if (method !== 'session/update' || !params || typeof params !== 'object') return;
        const update = (params as AcpSessionUpdateParams).update;
        if (
          update &&
          typeof update === 'object' &&
          (update.sessionUpdate === 'config_option_update' ||
            update.type === 'config_option_update') &&
          Array.isArray(update.configOptions)
        ) {
          asyncConfigOptions = update.configOptions as AcpSessionConfigOption[];
        }
      });

      const initResult = await spawned.transport.request<AcpInitializeResult>(
        'initialize',
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientInfo: { name: 'singularity', version: '0.1.0' },
          clientCapabilities: ACP_CLIENT_CAPABILITIES,
        },
        { timeoutMs },
      );

      const capabilities = normalizeAgentCapabilities(initResult, this.supportsCodeMode);
      const authMethods = initResult?.authMethods ?? [];
      let models: string[] = [];
      let modelCatalog: ProviderModelCatalog | undefined;

      if (dryProbeSession) {
        try {
          const probeSession = await spawned.transport.request<AcpNewSessionResult>(
            'session/new',
            {
              cwd,
              mcpServers: [],
            },
            { timeoutMs },
          );
          modelCatalog = extractModelCatalog({
            configOptions: probeSession?.configOptions ?? asyncConfigOptions,
            legacyModels: probeSession?.models,
          });
          models = extractModels(probeSession, modelCatalog);
          if (models.length > 0) {
            capabilities.supportsModelSelection = true;
          }
          if (modelCatalog.reasoningLevels.length > 0) {
            capabilities.supportsReasoningSelection = true;
          }
        } catch (probeErr) {
          if (isAuthRequiredError(probeErr)) {
            return {
              ok: false,
              capabilities,
              authStatus: 'needs_login',
              authMethods,
              models: [],
              latencyMs: Date.now() - startedAt,
              agentInfo: initResult?.agentInfo,
              error: probeErr instanceof Error ? probeErr.message : String(probeErr),
            };
          }
          // Tolerate minimal stubs that do not implement session/new during health probe
          if (!(
            probeErr instanceof JsonRpcRemoteError &&
            probeErr.code === JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND
          )) {
            throw probeErr;
          }
        }
      }

      return {
        ok: true,
        capabilities,
        authStatus: 'authenticated',
        authMethods,
        models,
        ...(modelCatalog ? { modelCatalog } : {}),
        latencyMs: Date.now() - startedAt,
        agentInfo: initResult?.agentInfo,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const needsLogin = isAuthRequiredError(err);

      return {
        ok: false,
        capabilities: normalizeAgentCapabilities(undefined, this.supportsCodeMode),
        authStatus: needsLogin ? 'needs_login' : 'error',
        authMethods: [],
        models: [],
        latencyMs: Date.now() - startedAt,
        error: message,
      };
    } finally {
      if (spawned) {
        await spawned.close();
      }
    }
  }

  async authenticate(
    profile: ProviderProfile,
    methodId: string,
    options?: { env?: Record<string, string>; cwd?: string; timeoutMs?: number },
  ): Promise<AuthenticateResult> {
    const { command, args } = this.resolveCommand(profile);
    const cwd = options?.cwd ?? process.cwd();
    const timeoutMs = options?.timeoutMs ?? 15_000;

    let spawned: SpawnedProcess | null = null;
    try {
      spawned = this.spawnProcess(command, args, cwd, options?.env ?? {});
      await spawned.transport.request<AcpInitializeResult>(
        'initialize',
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientInfo: { name: 'singularity', version: '0.1.0' },
          clientCapabilities: ACP_CLIENT_CAPABILITIES,
        },
        { timeoutMs },
      );

      const authRes = await spawned.transport.request<AcpAuthenticateResult>(
        'authenticate',
        { methodId },
        { timeoutMs },
      );

      return {
        authenticated: authRes?.authenticated ?? !authRes?.authUrl,
        ...(authRes?.authUrl ? { authUrl: authRes.authUrl } : {}),
      };
    } catch (err) {
      return {
        authenticated: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (spawned) {
        await spawned.close();
      }
    }
  }

  async spawnSession(params: SpawnSessionParams): Promise<AcpSessionHandle> {
    const { command, args } = this.resolveCommand(params.profile);
    const effectiveIsolationPolicy = this.buildEffectiveIsolationPolicy(
      params.profile,
      params.env,
      params.isolationPolicy,
    );
    const spawned = this.spawnProcess(
      command,
      args,
      params.cwd,
      params.env,
      params.isolator,
      effectiveIsolationPolicy,
    );

    let authMethods: AcpAuthMethod[] = [];
    try {
      const initResult = await spawned.transport.request<AcpInitializeResult>(
        'initialize',
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientInfo: { name: 'singularity', version: '0.1.0' },
          clientCapabilities: ACP_CLIENT_CAPABILITIES,
        },
        { timeoutMs: params.initializeTimeoutMs ?? 15_000 },
      );

      authMethods = initResult?.authMethods ?? [];
      const capabilities = normalizeAgentCapabilities(initResult, this.supportsCodeMode);
      const supportedMcpServers = params.mcpServers.filter(
        (cfg) => cfg.transport !== 'http' || capabilities.supportsMcpHttp,
      );
      const requestedModel =
        params.model?.trim() || params.profile.defaultModel?.trim() || undefined;
      const requestedReasoningLevel =
        params.reasoningLevel?.trim() || params.profile.defaultReasoningLevel?.trim() || undefined;

      const newSessionParams: AcpNewSessionParams = {
        cwd: params.cwd,
        mcpServers: toAcpMcpServers(supportedMcpServers),
        ...(requestedModel ? { model: requestedModel } : {}),
      };

      let fallbackSystemPrompt: string | undefined;
      if (params.systemPrompt) {
        if (capabilities.supportsSystemPrompt !== 'none') {
          newSessionParams.systemPrompt = {
            mode:
              capabilities.supportsSystemPrompt === 'override'
                ? params.systemPrompt.mode
                : 'append',
            content: [{ type: 'text', text: params.systemPrompt.text }],
          };
        } else {
          if (!params.systemPrompt.skipFallbackFile) {
            await this.materializeFallbackInstructions(
              params.cwd,
              params.systemPrompt.stableText ?? params.systemPrompt.text,
            );
          }
          fallbackSystemPrompt = params.systemPrompt.text;
        }
      }

      let asyncConfigOptions: AcpSessionConfigOption[] | undefined;
      spawned.transport.onNotification((method, notifParams) => {
        if (method !== 'session/update' || !notifParams || typeof notifParams !== 'object') return;
        const update = (notifParams as AcpSessionUpdateParams).update;
        if (
          update &&
          typeof update === 'object' &&
          (update.sessionUpdate === 'config_option_update' ||
            update.type === 'config_option_update') &&
          Array.isArray(update.configOptions)
        ) {
          asyncConfigOptions = update.configOptions as AcpSessionConfigOption[];
        }
      });

      const sessionResult = await spawned.transport.request<AcpNewSessionResult>(
        'session/new',
        newSessionParams,
        { timeoutMs: params.initializeTimeoutMs ?? 15_000 },
      );

      if (!sessionResult?.sessionId) {
        throw new Error(`ACP agent ${this.id} did not return a sessionId from session/new`);
      }

      const initialCatalog = extractModelCatalog({
        configOptions: sessionResult.configOptions ?? asyncConfigOptions,
        legacyModels: sessionResult.models,
        previous: params.profile.modelCatalog,
      });

      const appliedOptions = await applyInitialSessionOptions({
        transport: spawned.transport,
        sessionId: sessionResult.sessionId,
        catalog: initialCatalog,
        capabilities,
        requestedModel,
        requestedReasoningLevel,
        timeoutMs: params.initializeTimeoutMs ?? 15_000,
      });

      const initialModeCatalog = extractSessionModeCatalog({
        configOptions: sessionResult.configOptions ?? asyncConfigOptions,
        legacyModes: sessionResult.modes,
      });
      const appliedMode = await applyPermissionModeIfSupported({
        transport: spawned.transport,
        sessionId: sessionResult.sessionId,
        modeCatalog: initialModeCatalog,
        permissionMode: params.permissionMode,
        timeoutMs: params.initializeTimeoutMs ?? 15_000,
      });

      await applyCodeModeOptionIfSupported({
        transport: spawned.transport,
        sessionId: sessionResult.sessionId,
        configOptions: sessionResult.configOptions ?? asyncConfigOptions,
        codeMode: params.codeMode,
        supportsCodeMode: capabilities.supportsCodeMode,
        timeoutMs: params.initializeTimeoutMs ?? 15_000,
      });

      spawned.detachStartupListeners();
      return new AcpSessionRuntime({
        acpSessionId: sessionResult.sessionId,
        capabilities,
        modelCatalog: appliedOptions.catalog,
        activeModel: appliedOptions.activeModel,
        activeReasoningLevel: appliedOptions.activeReasoningLevel,
        optionWarnings: appliedOptions.warnings,
        modeCatalog: appliedMode.modeCatalog,
        activeModeId: appliedMode.activeModeId,
        transport: spawned.transport,
        child: spawned.child,
        cwd: params.cwd,
        stderrLog: spawned.stderrLog,
        isolationPolicy: effectiveIsolationPolicy,
        fallbackSystemPrompt,
        onPermissionRequest: params.onPermissionRequest,
        onEvent: params.onEvent,
        cleanup: spawned.cleanup,
      });
    } catch (err) {
      await spawned.close();
      if (isAuthRequiredError(err)) {
        params.onEvent?.({ type: 'auth.required', methods: authMethods });
        throw new AuthRequiredError(
          this.id,
          authMethods,
          err instanceof Error ? err.message : String(err),
        );
      }
      throw err;
    }
  }

  async resumeSession(params: ResumeSessionParams): Promise<AcpSessionHandle> {
    const { command, args } = this.resolveCommand(params.profile);
    const effectiveIsolationPolicy = this.buildEffectiveIsolationPolicy(
      params.profile,
      params.env,
      params.isolationPolicy,
    );
    const spawned = this.spawnProcess(
      command,
      args,
      params.cwd,
      params.env,
      params.isolator,
      effectiveIsolationPolicy,
    );

    let authMethods: AcpAuthMethod[] = [];
    try {
      const initResult = await spawned.transport.request<AcpInitializeResult>(
        'initialize',
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientInfo: { name: 'singularity', version: '0.1.0' },
          clientCapabilities: ACP_CLIENT_CAPABILITIES,
        },
        { timeoutMs: params.initializeTimeoutMs ?? 15_000 },
      );

      authMethods = initResult?.authMethods ?? [];
      const capabilities = normalizeAgentCapabilities(initResult, this.supportsCodeMode);
      if (!capabilities.supportsLoadSession) {
        throw new SessionLoadUnsupportedError(this.id);
      }

      const supportedMcpServers = params.mcpServers.filter(
        (cfg) => cfg.transport !== 'http' || capabilities.supportsMcpHttp,
      );
      let fallbackSystemPrompt: string | undefined;
      if (params.systemPrompt && capabilities.supportsSystemPrompt === 'none') {
        if (!params.systemPrompt.skipFallbackFile) {
          await this.materializeFallbackInstructions(
            params.cwd,
            params.systemPrompt.stableText ?? params.systemPrompt.text,
          );
        }
        fallbackSystemPrompt = params.systemPrompt.text;
      }
      const loadResult = await spawned.transport.request<AcpLoadSessionResult>(
        'session/load',
        {
          sessionId: params.acpSessionId,
          cwd: params.cwd,
          mcpServers: toAcpMcpServers(supportedMcpServers),
        },
        { timeoutMs: params.initializeTimeoutMs ?? 15_000 },
      );

      const initialCatalog = extractModelCatalog({
        configOptions: loadResult?.configOptions,
        legacyModels: loadResult?.models,
        previous: params.profile.modelCatalog,
      });
      const appliedOptions = await applyInitialSessionOptions({
        transport: spawned.transport,
        sessionId: params.acpSessionId,
        catalog: initialCatalog,
        capabilities,
        requestedModel: params.model ?? params.profile.defaultModel,
        requestedReasoningLevel: params.reasoningLevel ?? params.profile.defaultReasoningLevel,
        timeoutMs: params.initializeTimeoutMs ?? 15_000,
      });

      const initialModeCatalog = extractSessionModeCatalog({
        configOptions: loadResult?.configOptions,
        legacyModes: loadResult?.modes,
      });
      const appliedMode = await applyPermissionModeIfSupported({
        transport: spawned.transport,
        sessionId: params.acpSessionId,
        modeCatalog: initialModeCatalog,
        permissionMode: params.permissionMode,
        timeoutMs: params.initializeTimeoutMs ?? 15_000,
      });

      await applyCodeModeOptionIfSupported({
        transport: spawned.transport,
        sessionId: params.acpSessionId,
        configOptions: loadResult?.configOptions,
        codeMode: params.codeMode,
        supportsCodeMode: capabilities.supportsCodeMode,
        timeoutMs: params.initializeTimeoutMs ?? 15_000,
      });

      spawned.detachStartupListeners();
      return new AcpSessionRuntime({
        acpSessionId: params.acpSessionId,
        capabilities,
        modelCatalog: appliedOptions.catalog,
        activeModel: appliedOptions.activeModel,
        activeReasoningLevel: appliedOptions.activeReasoningLevel,
        optionWarnings: appliedOptions.warnings,
        modeCatalog: appliedMode.modeCatalog,
        activeModeId: appliedMode.activeModeId,
        transport: spawned.transport,
        child: spawned.child,
        cwd: params.cwd,
        stderrLog: spawned.stderrLog,
        isolationPolicy: effectiveIsolationPolicy,
        fallbackSystemPrompt,
        onPermissionRequest: params.onPermissionRequest,
        onEvent: params.onEvent,
        cleanup: spawned.cleanup,
      });
    } catch (err) {
      await spawned.close();
      if (isAuthRequiredError(err)) {
        params.onEvent?.({ type: 'auth.required', methods: authMethods });
        throw new AuthRequiredError(
          this.id,
          authMethods,
          err instanceof Error ? err.message : String(err),
        );
      }
      if (err instanceof SessionLoadUnsupportedError) {
        throw err;
      }
      throw new SessionLoadUnsupportedError(
        this.id,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  protected resolveCommand(profile: ProviderProfile): {
    command: string;
    args: string[];
  } {
    const command = profile.commandOverride?.trim() || this.defaultCommand;
    const args = profile.args.length > 0 ? profile.args : this.defaultArgs;
    return { command, args };
  }

  protected async materializeFallbackInstructions(cwd: string, text: string): Promise<void> {
    const target = path.join(cwd, '.singularity-instructions.md');
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(target, `${text}\n`, 'utf8');
  }

  getDefaultProviderDirs(_env?: Record<string, string>): string[] {
    return [];
  }

  protected getSandboxRuntimeWritePaths(_env: Record<string, string>): string[] {
    return [];
  }

  protected buildEffectiveIsolationPolicy(
    profile: ProviderProfile,
    env: Record<string, string>,
    isolationPolicy?: IsolationPolicy,
  ): IsolationPolicy | undefined {
    if (!isolationPolicy) return undefined;
    const providerDirs = resolveEffectiveProviderDirs(this, profile, env);
    const runtimeWritePaths = this.getSandboxRuntimeWritePaths(env);
    const mergedProviderDirs = Array.from(
      new Set([...(isolationPolicy.providerReadWritePaths ?? []), ...providerDirs]),
    );
    const mergedRuntimePaths = Array.from(
      new Set([...(isolationPolicy.sandboxRuntimeWritePaths ?? []), ...runtimeWritePaths]),
    );
    return {
      ...isolationPolicy,
      ...(mergedProviderDirs.length > 0 ? { providerReadWritePaths: mergedProviderDirs } : {}),
      ...(mergedRuntimePaths.length > 0 ? { sandboxRuntimeWritePaths: mergedRuntimePaths } : {}),
    };
  }

  private spawnProcess(
    command: string,
    args: string[],
    cwd: string,
    env: Record<string, string>,
    isolator?: ExecutionIsolator,
    isolationPolicy?: IsolationPolicy,
  ): SpawnedProcess {
    const extraSearchPaths = env.PATH ? env.PATH.split(path.delimiter).filter(Boolean) : [];
    const resolvedCommand = findBinary(command, extraSearchPaths) ?? command;
    const commandDir = path.isAbsolute(resolvedCommand) ? [path.dirname(resolvedCommand)] : [];
    const mergedPath = getCandidateSearchPaths([...extraSearchPaths, ...commandDir]).join(
      path.delimiter,
    );

    const runtimeWritePaths = this.getSandboxRuntimeWritePaths(env);
    const mergedRuntimePaths = isolationPolicy
      ? Array.from(
          new Set([...(isolationPolicy.sandboxRuntimeWritePaths ?? []), ...runtimeWritePaths]),
        )
      : [];
    const effectiveIsolationPolicy =
      isolationPolicy && mergedRuntimePaths.length > 0
        ? {
            ...isolationPolicy,
            sandboxRuntimeWritePaths: mergedRuntimePaths,
          }
        : isolationPolicy;

    const wrapped =
      isolator && effectiveIsolationPolicy
        ? isolator.wrapSpawn(resolvedCommand, args, effectiveIsolationPolicy)
        : { command: resolvedCommand, args };

    let cleanedUp = false;
    const runCleanupOnce = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      try {
        wrapped.cleanup?.();
      } catch {
        // Ignore cleanup errors
      }
    };

    const resolvedBin = findBinary(wrapped.command, extraSearchPaths) ?? wrapped.command;
    let child: ChildProcess;
    try {
      child = spawn(resolvedBin, wrapped.args, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: sanitizeSpawnEnv(
          process.env,
          {
            ...env,
            PATH: mergedPath,
          },
          { stripHostCredentials: Boolean(effectiveIsolationPolicy) },
        ),
      });
    } catch (err) {
      runCleanupOnce();
      throw err;
    }

    const stderrLog: string[] = [];
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const lines = chunk.toString().split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        stderrLog.push(line);
        if (stderrLog.length > 200) {
          stderrLog.shift();
        }
      }
    });

    if (!child.stdin || !child.stdout) {
      child.kill('SIGKILL');
      runCleanupOnce();
      throw new Error(`Failed to open stdio pipes for ${resolvedBin}`);
    }

    let childClosed = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let spawnErrorMessage: string | undefined;

    const formatExitReason = (): string | undefined => {
      if (spawnErrorMessage) {
        return `spawn failed for ${resolvedBin}: ${spawnErrorMessage}`;
      }
      if (!childClosed && child.exitCode === null && child.signalCode === null) {
        return undefined;
      }
      const code = exitCode ?? child.exitCode;
      const signal = exitSignal ?? child.signalCode;
      const seatbeltHint = detectSeatbeltDenial(stderrLog);
      const tail = stderrLog.slice(-5).join(' | ');
      const base = `ACP process exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      if (seatbeltHint) {
        return `${base}: ${seatbeltHint}`;
      }
      return tail ? `${base}: ${tail}` : base;
    };

    const transport = new JsonRpcStdioTransport({
      stdin: child.stdin,
      stdout: child.stdout,
      onDiagnostic: (line) => {
        stderrLog.push(`[stdout] ${line}`);
        if (stderrLog.length > 200) stderrLog.shift();
      },
      resolveCloseReason: async () => {
        if (!childClosed && !spawnErrorMessage) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 250);
            timer.unref?.();
            child.once('close', () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        return formatExitReason();
      },
    });

    const onSpawnError = (err: Error) => {
      spawnErrorMessage = err.message;
      stderrLog.push(`[spawn-error] ${err.message}`);
      transport.close(formatExitReason());
      runCleanupOnce();
    };

    child.once('close', (code, signal) => {
      childClosed = true;
      exitCode = code;
      exitSignal = signal;
    });

    const onStartupClose = () => {
      transport.close(formatExitReason());
      runCleanupOnce();
    };

    child.on('error', onSpawnError);
    child.once('close', onStartupClose);

    return {
      child,
      transport,
      stderrLog,
      cleanup: runCleanupOnce,
      detachStartupListeners: () => {
        child.off('close', onStartupClose);
      },
      close: async () => {
        child.off('close', onStartupClose);
        transport.close('driver closing process');
        try {
          if (child.exitCode === null && child.signalCode === null && !child.killed) {
            child.kill('SIGTERM');
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                  child.kill('SIGKILL');
                }
                resolve();
              }, 1000);
              timer.unref?.();
              child.once('close', () => {
                clearTimeout(timer);
                resolve();
              });
            });
          }
        } finally {
          runCleanupOnce();
        }
      },
    };
  }
}

interface SpawnedProcess {
  child: ChildProcess;
  transport: JsonRpcStdioTransport;
  stderrLog: string[];
  cleanup: () => void;
  detachStartupListeners(): void;
  close(): Promise<void>;
}

export class AgyDriver extends BaseAcpDriver {
  constructor() {
    super({
      id: 'agy',
      displayName: 'Antigravity (agy)',
      defaultCommand: 'agy',
      defaultArgs: ['acp', '--stdio'],
      binaryCandidates: ['agy'],
      authFlow: {
        kind: 'pty-command',
        command: 'agy',
        args: ['auth', 'login'],
      },
    });
  }

  override getDefaultProviderDirs(env?: Record<string, string>): string[] {
    const geminiHome = env?.GEMINI_CLI_HOME?.trim() || process.env.GEMINI_CLI_HOME?.trim();
    return [geminiHome || '~/.gemini'];
  }

  protected override getSandboxRuntimeWritePaths(env: Record<string, string>): string[] {
    return this.getDefaultProviderDirs(env).map(expandLeadingTilde);
  }

  override async checkAuth(profile: ProviderProfile): Promise<AuthStatus> {
    const resolved = findBinary(this.resolveCommand(profile).command);
    if (!resolved) return 'error';
    const probe = await runProbeCommand(resolved, ['auth', 'status'], { timeoutMs: 4000 });
    if (probe.timedOut || probe.error) return 'unknown';
    if (probe.exitCode === 0) return 'authenticated';
    const combined = `${probe.stdout}\n${probe.stderr}`.toLowerCase();
    if (
      combined.includes('not logged in') ||
      combined.includes('login') ||
      combined.includes('unauthenticated')
    ) {
      return 'needs_login';
    }
    return profile.authStatus ?? 'unknown';
  }

  async fetchQuota(
    profile: ProviderProfile,
    options?: { env?: Record<string, string>; timeoutMs?: number },
  ): Promise<ProviderQuota> {
    return fetchCliQuota(this.resolveCommand(profile).command, parseAgyStructuredQuota, options);
  }
}

export class ClaudeAcpDriver extends BaseAcpDriver {
  constructor() {
    super({
      id: 'claude-acp',
      displayName: 'Claude Code',
      defaultCommand: 'npx',
      defaultArgs: ['-y', '@agentclientprotocol/claude-agent-acp'],
      binaryCandidates: ['claude-agent-acp', 'claude'],
      authFlow: {
        kind: 'pty-command',
        command: 'claude',
        args: ['login'],
      },
    });
  }

  override getDefaultProviderDirs(env?: Record<string, string>): string[] {
    const claudeDir = env?.CLAUDE_CONFIG_DIR?.trim() || process.env.CLAUDE_CONFIG_DIR?.trim();
    return [claudeDir || '~/.claude'];
  }

  protected override getSandboxRuntimeWritePaths(env: Record<string, string>): string[] {
    return [
      ...this.getDefaultProviderDirs(env).map(expandLeadingTilde),
      path.join(os.homedir(), '.npm'),
    ];
  }

  override async detectInstallation(): Promise<DetectionResult> {
    const adapterBin = findBinary('claude-agent-acp');
    if (adapterBin) {
      const probe = await runProbeCommand(adapterBin, ['--version'], { timeoutMs: 3000 });
      return {
        driverId: this.id,
        installed: true,
        binaryPath: adapterBin,
        version: extractVersion(`${probe.stdout}\n${probe.stderr}`),
        adapterAvailable: true,
      };
    }

    const claudeBin = findBinary('claude');
    const npxBin = findBinary('npx');
    if (claudeBin) {
      const probe = await runProbeCommand(claudeBin, ['--version'], { timeoutMs: 3000 });
      return {
        driverId: this.id,
        installed: true,
        binaryPath: claudeBin,
        version: extractVersion(`${probe.stdout}\n${probe.stderr}`),
        adapterAvailable: Boolean(npxBin),
      };
    }

    return {
      driverId: this.id,
      installed: false,
      adapterAvailable: Boolean(npxBin),
    };
  }

  protected override resolveCommand(profile: ProviderProfile): {
    command: string;
    args: string[];
  } {
    if (profile.commandOverride?.trim()) {
      return super.resolveCommand(profile);
    }
    const adapterBin = findBinary('claude-agent-acp');
    if (adapterBin) {
      return {
        command: adapterBin,
        args: profile.args.length > 0 ? profile.args : [],
      };
    }
    return super.resolveCommand(profile);
  }

  override async checkAuth(_profile: ProviderProfile): Promise<AuthStatus> {
    if (process.env.ANTHROPIC_API_KEY) {
      return 'authenticated';
    }
    const claudeBin = findBinary('claude');
    if (!claudeBin) return 'unknown';
    const probe = await runProbeCommand(claudeBin, ['auth', 'status'], { timeoutMs: 4000 });
    if (probe.timedOut || probe.error) return 'unknown';
    if (probe.exitCode === 0) return 'authenticated';
    return 'needs_login';
  }
}

export class CodexAcpDriver extends BaseAcpDriver {
  constructor() {
    super({
      id: 'codex-acp',
      displayName: 'OpenAI Codex',
      defaultCommand: 'npx',
      defaultArgs: ['-y', '@agentclientprotocol/codex-acp'],
      binaryCandidates: ['codex-acp', 'codex'],
      authFlow: {
        kind: 'pty-command',
        command: 'codex',
        args: ['login'],
      },
    });
  }

  override getDefaultProviderDirs(env?: Record<string, string>): string[] {
    const codexHome = env?.CODEX_HOME?.trim() || process.env.CODEX_HOME?.trim();
    return [codexHome || '~/.codex'];
  }

  protected override getSandboxRuntimeWritePaths(env: Record<string, string>): string[] {
    return [
      ...this.getDefaultProviderDirs(env).map(expandLeadingTilde),
      path.join(os.homedir(), '.npm'),
    ];
  }

  override async detectInstallation(): Promise<DetectionResult> {
    const adapterBin = findBinary('codex-acp');
    if (adapterBin) {
      const probe = await runProbeCommand(adapterBin, ['--version'], { timeoutMs: 3000 });
      return {
        driverId: this.id,
        installed: true,
        binaryPath: adapterBin,
        version: extractVersion(`${probe.stdout}\n${probe.stderr}`),
        adapterAvailable: true,
      };
    }

    const codexBin = findBinary('codex');
    const npxBin = findBinary('npx');
    if (codexBin) {
      const probe = await runProbeCommand(codexBin, ['--version'], { timeoutMs: 3000 });
      return {
        driverId: this.id,
        installed: true,
        binaryPath: codexBin,
        version: extractVersion(`${probe.stdout}\n${probe.stderr}`),
        adapterAvailable: Boolean(npxBin),
      };
    }

    return {
      driverId: this.id,
      installed: false,
      adapterAvailable: Boolean(npxBin),
    };
  }

  protected override resolveCommand(profile: ProviderProfile): {
    command: string;
    args: string[];
  } {
    if (profile.commandOverride?.trim()) {
      return super.resolveCommand(profile);
    }
    const adapterBin = findBinary('codex-acp');
    if (adapterBin) {
      return {
        command: adapterBin,
        args: profile.args.length > 0 ? profile.args : [],
      };
    }
    return super.resolveCommand(profile);
  }

  override async checkAuth(_profile: ProviderProfile): Promise<AuthStatus> {
    if (process.env.OPENAI_API_KEY) {
      return 'authenticated';
    }
    const codexBin = findBinary('codex');
    if (!codexBin) return 'unknown';
    const probe = await runProbeCommand(codexBin, ['login', 'status'], { timeoutMs: 4000 });
    if (probe.timedOut || probe.error) return 'unknown';
    if (probe.exitCode === 0) return 'authenticated';
    return 'needs_login';
  }
}

export class OpencodeDriver extends BaseAcpDriver {
  constructor() {
    super({
      id: 'opencode',
      displayName: 'OpenCode',
      defaultCommand: 'opencode',
      defaultArgs: ['acp'],
      binaryCandidates: ['opencode'],
      authFlow: {
        kind: 'pty-command',
        command: 'opencode',
        args: ['auth', 'login'],
      },
    });
  }

  override getDefaultProviderDirs(env?: Record<string, string>): string[] {
    const dataHome = env?.XDG_DATA_HOME?.trim() || process.env.XDG_DATA_HOME?.trim();
    const configHome = env?.XDG_CONFIG_HOME?.trim() || process.env.XDG_CONFIG_HOME?.trim();
    const cacheHome = env?.XDG_CACHE_HOME?.trim() || process.env.XDG_CACHE_HOME?.trim();
    return [
      dataHome ? path.join(dataHome, 'opencode') : '~/.local/share/opencode',
      configHome ? path.join(configHome, 'opencode') : '~/.config/opencode',
      cacheHome ? path.join(cacheHome, 'opencode') : '~/.cache/opencode',
    ];
  }

  protected override getSandboxRuntimeWritePaths(env: Record<string, string>): string[] {
    return this.getDefaultProviderDirs(env).map(expandLeadingTilde);
  }
}

export class GrokDriver extends BaseAcpDriver {
  constructor() {
    super({
      id: 'grok',
      displayName: 'Grok',
      defaultCommand: 'grok',
      defaultArgs: ['agent', 'stdio'],
      binaryCandidates: ['grok'],
      authFlow: {
        kind: 'pty-command',
        command: 'grok',
        args: ['login'],
      },
    });
  }

  override getDefaultProviderDirs(env?: Record<string, string>): string[] {
    const grokHome = env?.GROK_HOME?.trim() || process.env.GROK_HOME?.trim();
    return [grokHome || '~/.grok'];
  }

  protected override getSandboxRuntimeWritePaths(env: Record<string, string>): string[] {
    return this.getDefaultProviderDirs(env).map(expandLeadingTilde);
  }

  override async checkAuth(profile: ProviderProfile): Promise<AuthStatus> {
    if (process.env.XAI_API_KEY) {
      return 'authenticated';
    }
    const resolved = findBinary(this.resolveCommand(profile).command);
    if (!resolved) return 'error';
    const probe = await runProbeCommand(resolved, ['whoami'], { timeoutMs: 4000 });
    if (probe.timedOut || probe.error) return 'unknown';
    const combined = `${probe.stdout}\n${probe.stderr}`.toLowerCase();
    if (
      combined.includes('not logged in') ||
      combined.includes('unauthenticated') ||
      combined.includes('login')
    ) {
      return 'needs_login';
    }
    if (probe.exitCode === 0 && probe.stdout.trim().length > 0) {
      return 'authenticated';
    }
    return profile.authStatus ?? 'unknown';
  }

  async fetchQuota(
    profile: ProviderProfile,
    options?: { env?: Record<string, string>; timeoutMs?: number },
  ): Promise<ProviderQuota> {
    return fetchCliQuota(this.resolveCommand(profile).command, parseGrokBillingQuota, options);
  }
}

export class CustomAcpDriver extends BaseAcpDriver {
  constructor() {
    super({
      id: 'custom-acp',
      displayName: 'Custom ACP Provider',
      transport: 'custom',
      defaultCommand: '',
      defaultArgs: [],
      binaryCandidates: [],
      authFlow: {
        kind: 'acp-authenticate',
      },
    });
  }

  override async detectInstallation(): Promise<DetectionResult> {
    return {
      driverId: this.id,
      installed: true,
      adapterAvailable: true,
    };
  }

  protected override resolveCommand(profile: ProviderProfile): {
    command: string;
    args: string[];
  } {
    const command = profile.commandOverride?.trim();
    if (!command) {
      throw new Error(`Custom ACP profile "${profile.name}" requires commandOverride`);
    }
    return { command, args: profile.args };
  }
}

export class DriverRegistry {
  private readonly drivers = new Map<string, ProviderDriver>();

  public register(driver: ProviderDriver): void {
    this.drivers.set(driver.id, driver);
  }

  public get(driverId: string): ProviderDriver | undefined {
    return this.drivers.get(driverId);
  }

  public list(): ProviderDriver[] {
    return Array.from(this.drivers.values());
  }

  public async detectAll(): Promise<
    Array<{
      id: string;
      displayName: string;
      transport: 'acp-stdio' | 'custom';
      detection: DetectionResult;
      defaultCommand?: string;
      defaultArgs: string[];
      defaultProviderDirs: string[];
    }>
  > {
    const all = this.list();
    return Promise.all(
      all.map(async (driver) => ({
        id: driver.id,
        displayName: driver.displayName,
        transport: driver.transport,
        detection: await driver.detectInstallation(),
        ...(driver.defaultCommand ? { defaultCommand: driver.defaultCommand } : {}),
        defaultArgs: driver.defaultArgs ?? [],
        defaultProviderDirs: driver.getDefaultProviderDirs?.() ?? [],
      })),
    );
  }
}

export function createDefaultDriverRegistry(): DriverRegistry {
  const registry = new DriverRegistry();
  registry.register(new AgyDriver());
  registry.register(new ClaudeAcpDriver());
  registry.register(new CodexAcpDriver());
  registry.register(new GrokDriver());
  registry.register(new OpencodeDriver());
  registry.register(new CustomAcpDriver());
  return registry;
}
