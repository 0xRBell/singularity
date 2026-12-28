export const ACP_PROTOCOL_VERSION = 1;

export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  SERVER_ERROR: -32000,
  AUTH_REQUIRED: -32001,
} as const;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: JsonRpcError;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export interface AcpClientCapabilities {
  fs?: {
    readTextFile?: boolean;
    writeTextFile?: boolean;
  };
  terminal?: boolean;
  session?: {
    compaction?: Record<string, never> | Record<string, unknown>;
  };
}

export interface AcpInitializeParams {
  protocolVersion: number;
  clientInfo: {
    name: string;
    version: string;
  };
  clientCapabilities: AcpClientCapabilities;
}

export interface AcpAuthMethod {
  id: string;
  name?: string;
  description?: string;
}

export interface AcpModelInfo {
  modelId?: string;
  id?: string;
  name?: string;
  description?: string;
  _meta?: Record<string, unknown>;
}

export interface AcpSelectOption {
  value: string;
  name?: string;
  description?: string;
}

export interface AcpSelectOptionGroup {
  group: string;
  name?: string;
  options: AcpSelectOption[];
}

export interface AcpSessionConfigOption {
  id?: string;
  configId?: string;
  name?: string;
  description?: string;
  category?: string;
  type?: 'select' | 'boolean' | string;
  currentValue?: string | boolean;
  options?: Array<AcpSelectOption | AcpSelectOptionGroup>;
}

export interface AcpSetConfigOptionParams {
  sessionId: string;
  configId: string;
  value: string | boolean;
}

export interface AcpSetConfigOptionResult {
  configOptions?: AcpSessionConfigOption[];
}

export interface AcpSetModelParams {
  sessionId: string;
  modelId: string;
}

export interface AcpSessionModeInfo {
  id: string;
  name?: string;
  description?: string;
}

export interface AcpSessionModesState {
  currentModeId?: string;
  availableModes?: AcpSessionModeInfo[];
}

export interface AcpSetModeParams {
  sessionId: string;
  modeId: string;
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: {
    image?: boolean;
    audio?: boolean;
    embeddedContext?: boolean;
  };
  mcpCapabilities?: {
    http?: boolean;
    sse?: boolean;
  };
  sessionCapabilities?: {
    systemPrompt?:
      | boolean
      | 'none'
      | 'append'
      | 'override'
      | { append?: boolean; override?: boolean };
    models?: boolean;
  };
}

export interface AcpInitializeResult {
  protocolVersion?: number;
  agentInfo?: {
    name?: string;
    version?: string;
  };
  agentCapabilities?: AcpAgentCapabilities;
  authMethods?: AcpAuthMethod[];
}

export interface AcpAuthenticateParams {
  methodId: string;
}

export interface AcpAuthenticateResult {
  authenticated?: boolean;
  authUrl?: string;
}

export interface AcpMcpServerParam {
  name: string;
  command?: string;
  args?: string[];
  env?: Array<{ name: string; value: string }>;
  type?: 'stdio' | 'http' | 'sse';
  url?: string;
  headers?: Array<{ name: string; value: string }>;
}

export interface AcpNewSessionParams {
  cwd: string;
  mcpServers: AcpMcpServerParam[];
  systemPrompt?: {
    mode: 'append' | 'override';
    content: Array<{ type: 'text'; text: string }>;
  };
  model?: string;
}

export interface AcpNewSessionResult {
  sessionId: string;
  models?: {
    currentModelId?: string;
    availableModels?: AcpModelInfo[];
  };
  modes?: AcpSessionModesState;
  configOptions?: AcpSessionConfigOption[];
}

export interface AcpLoadSessionParams {
  sessionId: string;
  cwd: string;
  mcpServers: AcpMcpServerParam[];
}

export interface AcpLoadSessionResult {
  sessionId?: string;
  models?: {
    currentModelId?: string;
    availableModels?: AcpModelInfo[];
  };
  modes?: AcpSessionModesState;
  configOptions?: AcpSessionConfigOption[];
}

export interface AcpPromptParams {
  sessionId: string;
  prompt: Array<{ type: 'text'; text: string }>;
}

export interface AcpPromptResult {
  stopReason?: 'end_turn' | 'max_tokens' | 'cancelled' | 'refusal' | string;
  usage?: unknown;
  _meta?: Record<string, unknown>;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface AcpRequestPermissionParams {
  sessionId: string;
  toolCall?: {
    toolCallId: string;
    title?: string;
    kind?: string;
    rawInput?: unknown;
    locations?: Array<{ path: string; line?: number }>;
  };
  options: AcpPermissionOption[];
}

export interface AcpRequestPermissionResult {
  outcome: {
    outcome: 'selected' | 'cancelled';
    optionId?: string;
  };
}

export interface AcpSessionUpdateParams {
  sessionId: string;
  update: Record<string, unknown>;
}

export interface AcpFsReadTextFileParams {
  sessionId: string;
  path: string;
  line?: number;
  limit?: number;
}

export interface AcpFsWriteTextFileParams {
  sessionId: string;
  path: string;
  content: string;
}
