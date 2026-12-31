import type {
  Attachment,
  Approval,
  AuthSessionResult,
  AuthStatusResponse,
  Bot,
  BotCyclePausedState,
  BotMemoryFileResponse,
  BotMemoryOverview,
  ContinueBotCycleResponse,
  Conversation,
  CreateAuthSessionInput,
  CreateBotInput,
  CreateProviderProfileInput,
  DeleteBotMemoryFileResponse,
  DismissBotCycleResponse,
  ExchangeBootstrapCodeInput,
  GenerateBotAvatarInput,
  GenerateBotAvatarResponse,
  Message,
  ProviderProfile,
  ProviderUsageDashboard,
  PutBotMemoryFileInput,
  PutBotMemoryFileResponse,
  ResolveApprovalInput,
  RotateConversationSessionInput,
  RotateConversationSessionResponse,
  SendMessageInput,
  SystemHealth,
  TriggerMemoryGardenResponse,
  UpdateBotInput,
  Workspace,
  WorkspaceSettings,
  WsClientFrame,
  WsEventEnvelope,
} from '@singularity/contracts';
import type {
  AddCodeSessionMountInput,
  AddCodeSessionMountResponse,
  AddConversationMemberInput,
  AgentRun,
  ApproveUserLayerItemInput,
  ArchiveCodeSessionInput,
  ArchiveCodeSessionResponse,
  BuildCodeSessionInput,
  BuildCodeSessionResponse,
  CapabilityReview,
  CodeSession,
  CodeSessionMountDetail,
  CodeSessionPrStatusResponse,
  CodeSessionPullRequestsResponse,
  CodeSessionSummary,
  ContinueTraceInput,
  ContinueTraceResponse,
  ConversationKind,
  ConversationMember,
  CreateCodeSessionInput,
  CreateCodeSessionResponse,
  CreateConversationInput,
  CreateMcpServerInput,
  CreateRoutineInput,
  CreateServiceInput,
  DeleteCodeSessionInput,
  DeleteCodeSessionResponse,
  DeleteProjectResponse,
  DetectedDriver,
  DiscoveredSkill,
  FetchPluginCatalogInput,
  FileTreeResponse,
  GetCodeSessionResponse,
  GetCodeSessionTreeResponse,
  GetRulesResult,
  GlobalSearchResponse,
  ImportMcpJsonInput,
  InitializeWorkspaceInput,
  InstallPluginInput,
  InstallPluginResult,
  ListCodeMessagesResponse,
  ListMessagesResult,
  ListProjectBranchesResponse,
  McpConfigSnippetResponse,
  McpHealthResult,
  McpServerRecord,
  OpenPullRequestInput,
  OpenPullRequestResponse,
  PluginCatalog,
  PluginPreviewInput,
  PluginRecord,
  ProjectWithWorktrees,
  PullRequestIdentityInput,
  PushWorktreeBranchResponse,
  PutSecretInput,
  QueuedTurnSummary,
  ReadFileResponse,
  RegisterProjectInput,
  RegisterProjectResponse,
  RemoveCodeSessionMountResponse,
  ReopenCodeSessionResponse,
  ResumeTurnInput,
  ResumeTurnResult,
  Routine,
  RoutineRun,
  RulesDocument,
  RulesScope,
  SecretMetadata,
  SendCodeMessageInput,
  SendCodeMessageResponse,
  SpawnChildSpec,
  SendMessageResponse,
  ServiceDetailResponse,
  ServiceLogsResponse,
  ServiceRecord,
  StartProviderAuthResult,
  SteerTurnResponse,
  StopCodeSessionResponse,
  TestMcpServerResult,
  TestProviderProfileResult,
  TriggerRoutineInput,
  UpdateCodeSessionInput,
  UpdateCodeSessionResponse,
  UpdateConversationInput,
  UpdateMcpServerInput,
  UpdatePluginInput,
  UpdateRoutineInput,
  UpdateRulesDocumentInput,
  UpdateServiceInput,
  UpdateUserLayerItemInput,
  UpdateWorkspaceSettingsInput,
  UserLayerMutationResult,
  UserLayerSummary,
  WebhookIngressStatus,
  Worktree,
  WorktreeDiffResponse,
  WorktreeFilesResponse,
  WriteFileInput,
  WriteFileResponse,
} from './types';

export class DaemonApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: unknown;
  readonly data?: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    code?: string,
    details?: unknown,
    data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DaemonApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.data = data;
  }
}

export type WsConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface WsResyncNotice {
  reason: string;
  latestSeq?: number;
}

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface DaemonClientOptions {
  baseUrl?: string;
  defaultHeaders?: HeadersInit;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocketLike;
  heartbeatIntervalMs?: number;
}

const WS_CONNECTING = 0;
const WS_OPEN = 1;

function normalizeList<T>(raw: unknown, key?: string): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (
    raw &&
    typeof raw === 'object' &&
    key &&
    Array.isArray((raw as Record<string, unknown>)[key])
  ) {
    return (raw as Record<string, unknown>)[key] as T[];
  }
  return [];
}

export interface BrowserLocationLike {
  pathname: string;
  search: string;
  hash: string;
}

export interface BrowserHistoryLike {
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

export function extractBootstrapCodeFromHash(
  loc?: BrowserLocationLike | null,
  historyObj?: BrowserHistoryLike | null,
): string | null {
  if (!loc || !loc.hash) return null;
  const rawHash = loc.hash.startsWith('#') ? loc.hash.slice(1) : loc.hash;
  if (!rawHash) return null;

  const params = new URLSearchParams(rawHash);
  if (!params.has('code')) return null;

  const rawCode = params.get('code')?.trim() ?? '';
  params.delete('code');
  const remainingHash = params.toString();
  const nextUrl = `${loc.pathname}${loc.search}${remainingHash ? `#${remainingHash}` : ''}`;
  try {
    historyObj?.replaceState({}, '', nextUrl);
  } catch {
    // Ignore history restrictions
  }

  return rawCode.length > 0 ? rawCode : null;
}

export function extractAgentDeepLinkFromLocation(
  loc?: BrowserLocationLike | null,
  historyObj?: BrowserHistoryLike | null,
): string | null {
  if (!loc) return null;

  if (loc.search) {
    const rawSearch = loc.search.startsWith('?') ? loc.search.slice(1) : loc.search;
    const searchParams = new URLSearchParams(rawSearch);
    if (searchParams.has('agent')) {
      const rawAgentId = searchParams.get('agent')?.trim() ?? '';
      searchParams.delete('agent');
      const remainingSearch = searchParams.toString();
      const nextUrl = `${loc.pathname}${remainingSearch ? `?${remainingSearch}` : ''}${loc.hash}`;
      try {
        historyObj?.replaceState({}, '', nextUrl);
      } catch {
        // Ignore history restrictions
      }
      return rawAgentId.length > 0 ? rawAgentId : null;
    }
  }

  if (loc.hash) {
    const rawHash = loc.hash.startsWith('#') ? loc.hash.slice(1) : loc.hash;
    const hashParams = new URLSearchParams(rawHash);
    if (hashParams.has('agent')) {
      const rawAgentId = hashParams.get('agent')?.trim() ?? '';
      hashParams.delete('agent');
      const remainingHash = hashParams.toString();
      const nextUrl = `${loc.pathname}${loc.search}${remainingHash ? `#${remainingHash}` : ''}`;
      try {
        historyObj?.replaceState({}, '', nextUrl);
      } catch {
        // Ignore history restrictions
      }
      return rawAgentId.length > 0 ? rawAgentId : null;
    }
  }

  return null;
}

export class DaemonClient {
  private readonly baseUrl: string;
  private readonly defaultHeaders?: HeadersInit;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: string) => WebSocketLike;
  private readonly heartbeatIntervalMs: number;

  private ws: WebSocketLike | null = null;
  private wsState: WsConnectionState = 'disconnected';
  private lastSeq = 0;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private intentionalClose = false;

  private eventListeners = new Set<(event: WsEventEnvelope) => void>();
  private stateListeners = new Set<(state: WsConnectionState) => void>();
  private resyncListeners = new Set<(notice: WsResyncNotice) => void>();
  private unauthorizedListeners = new Set<(err: DaemonApiError) => void>();
  private reconnectAttemptListeners = new Set<(attempt: number) => void>();

  constructor(options: DaemonClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.defaultHeaders = options.defaultHeaders;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.webSocketFactory =
      options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25_000;
  }

  onUnauthorized(listener: (err: DaemonApiError) => void): () => void {
    this.unauthorizedListeners.add(listener);
    return () => this.unauthorizedListeners.delete(listener);
  }

  onReconnectAttempt(listener: (attempt: number) => void): () => void {
    this.reconnectAttemptListeners.add(listener);
    return () => this.reconnectAttemptListeners.delete(listener);
  }

  private emitUnauthorized(err: DaemonApiError): void {
    for (const listener of this.unauthorizedListeners) {
      listener(err);
    }
  }

  private emitReconnectAttempt(attempt: number): void {
    for (const listener of this.reconnectAttemptListeners) {
      listener(attempt);
    }
  }

  private buildHeaders(initHeaders?: HeadersInit): Headers {
    const headers = new Headers(this.defaultHeaders);
    if (initHeaders) {
      new Headers(initHeaders).forEach((value, key) => {
        headers.set(key, value);
      });
    }
    return headers;
  }

  private isAuthPath(path: string): boolean {
    return path === '/auth' || path.startsWith('/auth/');
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers = this.buildHeaders(init?.headers);
    if (init?.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const res = await this.fetchImpl(`${this.baseUrl}/api/v1${path}`, {
      ...init,
      credentials: 'same-origin',
      headers,
    });

    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      let code: string | undefined;
      let details: unknown;
      let data: Record<string, unknown> | undefined;
      try {
        const body = (await res.json()) as Record<string, unknown>;
        data = body;
        if (typeof body.error === 'string') message = body.error;
        else if (typeof body.message === 'string') message = body.message;
        if (typeof body.code === 'string') code = body.code;
        details = body.details;
      } catch {
        // Ignore non-JSON error body
      }
      const error = new DaemonApiError(message, res.status, code, details, data);
      if (res.status === 401 && !this.isAuthPath(path)) {
        this.emitUnauthorized(error);
      }
      throw error;
    }

    if (res.status === 204) {
      return undefined as T;
    }

    return (await res.json()) as T;
  }

  // ---- Auth ----
  createAuthSession(token: string): Promise<AuthSessionResult> {
    const payload: CreateAuthSessionInput = { token };
    return this.request<AuthSessionResult>('/auth/session', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  exchangeBootstrapCode(code: string): Promise<AuthSessionResult> {
    const payload: ExchangeBootstrapCodeInput = { code };
    return this.request<AuthSessionResult>('/auth/exchange', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  logoutAuthSession(): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('/auth/logout', {
      method: 'POST',
    });
  }

  getAuthStatus(): Promise<AuthStatusResponse> {
    return this.request<AuthStatusResponse>('/auth/status');
  }

  // ---- System & Onboarding ----
  getHealth(): Promise<SystemHealth> {
    return this.request<SystemHealth>('/system/health');
  }

  async initializeWorkspace(input: InitializeWorkspaceInput): Promise<Workspace> {
    const raw = await this.request<Workspace | { workspace: Workspace }>('/system/initialize', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return 'workspace' in raw ? raw.workspace : raw;
  }

  getWorkspace(): Promise<Workspace> {
    return this.request<Workspace>('/system/workspace');
  }

  async getSettings(): Promise<WorkspaceSettings> {
    const ws = await this.request<Workspace>('/system/settings');
    return ws.settings;
  }

  updateWorkspace(patch: UpdateWorkspaceSettingsInput): Promise<Workspace> {
    return this.request<Workspace>('/system/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  async updateSettings(patch: Partial<WorkspaceSettings>): Promise<WorkspaceSettings> {
    const ws = await this.updateWorkspace({ settings: patch });
    return ws.settings;
  }

  stopAll(): Promise<{
    ok: boolean;
    cancelledCount?: number;
    stoppedBotTurns?: number;
    stoppedCodeSessionTurns?: number;
  }> {
    return this.request<{
      ok: boolean;
      cancelledCount?: number;
      stoppedBotTurns?: number;
      stoppedCodeSessionTurns?: number;
    }>('/system/stop-all', {
      method: 'POST',
    });
  }

  getMcpConfig(): Promise<McpConfigSnippetResponse> {
    return this.request<McpConfigSnippetResponse>('/system/mcp-config');
  }

  // ---- Providers & Drivers ----
  async listDrivers(): Promise<DetectedDriver[]> {
    const raw = await this.request<unknown>('/providers/drivers');
    return normalizeList<DetectedDriver>(raw, 'drivers');
  }

  async listProviderProfiles(): Promise<ProviderProfile[]> {
    const raw = await this.request<unknown>('/providers/profiles');
    return normalizeList<ProviderProfile>(raw, 'profiles');
  }

  getProviderUsage(options?: { refresh?: boolean }): Promise<ProviderUsageDashboard> {
    const query = options?.refresh ? '?refresh=1' : '';
    return this.request<ProviderUsageDashboard>(`/providers/usage${query}`);
  }

  createProviderProfile(input: CreateProviderProfileInput): Promise<ProviderProfile> {
    return this.request<ProviderProfile>('/providers/profiles', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  updateProviderProfile(
    id: string,
    patch: Partial<CreateProviderProfileInput>,
  ): Promise<ProviderProfile> {
    return this.request<ProviderProfile>(`/providers/profiles/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  deleteProviderProfile(id: string): Promise<{ ok: boolean; id: string }> {
    return this.request<{ ok: boolean; id: string }>(
      `/providers/profiles/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
  }

  testProviderProfile(id: string): Promise<TestProviderProfileResult> {
    return this.request<TestProviderProfileResult>(
      `/providers/profiles/${encodeURIComponent(id)}/test`,
      { method: 'POST' },
    );
  }

  async refreshProviderModels(): Promise<ProviderProfile[]> {
    const raw = await this.request<unknown>('/providers/refresh-models', {
      method: 'POST',
    });
    return normalizeList<ProviderProfile>(raw, 'profiles');
  }

  startProviderAuth(id: string): Promise<StartProviderAuthResult> {
    return this.request<StartProviderAuthResult>(
      `/providers/profiles/${encodeURIComponent(id)}/auth/start`,
      { method: 'POST' },
    );
  }

  // ---- Bots ----
  async listBots(): Promise<Bot[]> {
    const raw = await this.request<unknown>('/bots');
    return normalizeList<Bot>(raw, 'bots');
  }

  createBot(input: CreateBotInput): Promise<Bot> {
    return this.request<Bot>('/bots', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  updateBot(id: string, patch: UpdateBotInput): Promise<Bot> {
    return this.request<Bot>(`/bots/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  deleteBot(id: string): Promise<{ ok: boolean; id: string }> {
    return this.request<{ ok: boolean; id: string }>(`/bots/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  generateBotAvatar(input: GenerateBotAvatarInput): Promise<GenerateBotAvatarResponse> {
    return this.request<GenerateBotAvatarResponse>('/bots/generate-avatar', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  getBotMemory(botId: string, opts?: { includeArchive?: boolean }): Promise<BotMemoryOverview> {
    const params = new URLSearchParams();
    if (opts?.includeArchive !== undefined) {
      params.set('includeArchive', String(opts.includeArchive));
    }
    const qs = params.toString();
    return this.request<BotMemoryOverview>(
      `/bots/${encodeURIComponent(botId)}/memory${qs ? `?${qs}` : ''}`,
    );
  }

  getBotMemoryFile(botId: string, relPath: string): Promise<BotMemoryFileResponse> {
    const params = new URLSearchParams();
    params.set('path', relPath);
    return this.request<BotMemoryFileResponse>(
      `/bots/${encodeURIComponent(botId)}/memory/file?${params.toString()}`,
    );
  }

  putBotMemoryFile(botId: string, input: PutBotMemoryFileInput): Promise<PutBotMemoryFileResponse> {
    return this.request<PutBotMemoryFileResponse>(
      `/bots/${encodeURIComponent(botId)}/memory/file`,
      {
        method: 'PUT',
        body: JSON.stringify(input),
      },
    );
  }

  deleteBotMemoryFile(
    botId: string,
    relPath: string,
    opts?: { archive?: boolean },
  ): Promise<DeleteBotMemoryFileResponse> {
    const params = new URLSearchParams();
    params.set('path', relPath);
    if (opts?.archive !== undefined) {
      params.set('archive', String(opts.archive));
    }
    return this.request<DeleteBotMemoryFileResponse>(
      `/bots/${encodeURIComponent(botId)}/memory/file?${params.toString()}`,
      { method: 'DELETE' },
    );
  }

  triggerBotMemoryGarden(botId: string): Promise<TriggerMemoryGardenResponse> {
    return this.request<TriggerMemoryGardenResponse>(
      `/bots/${encodeURIComponent(botId)}/memory/garden`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  }

  // ---- Conversations & Turns ----
  async listConversations(opts?: {
    kind?: ConversationKind;
    parentConversationId?: string;
    parentMessageId?: string;
  }): Promise<Conversation[]> {
    const params = new URLSearchParams();
    if (opts?.kind) params.set('kind', opts.kind);
    if (opts?.parentConversationId) {
      params.set('parentConversationId', opts.parentConversationId);
    }
    if (opts?.parentMessageId) params.set('parentMessageId', opts.parentMessageId);
    const qs = params.toString();
    const raw = await this.request<unknown>(`/conversations${qs ? `?${qs}` : ''}`);
    return normalizeList<Conversation>(raw, 'conversations');
  }

  createConversation(input: CreateConversationInput): Promise<Conversation> {
    return this.request<Conversation>('/conversations', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  deleteChannel(id: string): Promise<{ conversationIds: string[] }> {
    return this.request(`/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  updateConversation(id: string, patch: UpdateConversationInput): Promise<Conversation> {
    return this.request<Conversation>(`/conversations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  async listConversationMembers(conversationId: string): Promise<ConversationMember[]> {
    const raw = await this.request<unknown>(
      `/conversations/${encodeURIComponent(conversationId)}/members`,
    );
    return normalizeList<ConversationMember>(raw, 'members');
  }

  async addConversationMember(
    conversationId: string,
    input: AddConversationMemberInput,
  ): Promise<ConversationMember[]> {
    const raw = await this.request<unknown>(
      `/conversations/${encodeURIComponent(conversationId)}/members`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
    return normalizeList<ConversationMember>(raw, 'members');
  }

  async removeConversationMember(
    conversationId: string,
    botId: string,
  ): Promise<ConversationMember[]> {
    const raw = await this.request<unknown>(
      `/conversations/${encodeURIComponent(conversationId)}/members/${encodeURIComponent(botId)}`,
      { method: 'DELETE' },
    );
    return normalizeList<ConversationMember>(raw, 'members');
  }

  async listQueuedTurns(conversationId: string): Promise<QueuedTurnSummary[]> {
    const raw = await this.request<unknown>(
      `/conversations/${encodeURIComponent(conversationId)}/queue`,
    );
    return normalizeList<QueuedTurnSummary>(raw, 'queue');
  }

  async listMessages(
    conversationId: string,
    opts?: { cursor?: string; limit?: number },
  ): Promise<ListMessagesResult> {
    const params = new URLSearchParams();
    if (opts?.cursor) params.set('cursor', opts.cursor);
    if (opts?.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    const raw = await this.request<unknown>(
      `/conversations/${encodeURIComponent(conversationId)}/messages${qs ? `?${qs}` : ''}`,
    );
    if (Array.isArray(raw)) {
      return { messages: raw as Message[], nextCursor: null };
    }
    const obj = raw as { messages?: Message[]; nextCursor?: string | null };
    return {
      messages: obj.messages ?? [],
      nextCursor: obj.nextCursor ?? null,
    };
  }

  private async uploadMultipartAttachment(path: string, file: File): Promise<Attachment> {
    const headers = this.buildHeaders();
    const body = new FormData();
    body.set('file', file);
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1${path}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body,
    });
    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      try {
        const payload = (await res.json()) as { error?: string };
        if (payload.error) message = payload.error;
      } catch {
        // Ignore non-JSON error body
      }
      const error = new DaemonApiError(message, res.status);
      if (res.status === 401) {
        this.emitUnauthorized(error);
      }
      throw error;
    }
    const payload = (await res.json()) as { attachment: Attachment };
    return payload.attachment;
  }

  uploadAttachment(conversationId: string, file: File): Promise<Attachment> {
    return this.uploadMultipartAttachment(
      `/conversations/${encodeURIComponent(conversationId)}/attachments`,
      file,
    );
  }

  deleteStagedAttachment(conversationId: string, attachmentId: string): Promise<{ deleted: true }> {
    return this.request<{ deleted: true }>(
      `/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}`,
      { method: 'DELETE' },
    );
  }

  uploadCodeSessionAttachment(codeSessionId: string, file: File): Promise<Attachment> {
    return this.uploadMultipartAttachment(
      `/code-sessions/${encodeURIComponent(codeSessionId)}/attachments`,
      file,
    );
  }

  deleteStagedCodeSessionAttachment(
    codeSessionId: string,
    attachmentId: string,
  ): Promise<{ deleted: true }> {
    return this.request<{ deleted: true }>(
      `/code-sessions/${encodeURIComponent(codeSessionId)}/attachments/${encodeURIComponent(attachmentId)}`,
      { method: 'DELETE' },
    );
  }

  uploadCodeSessionDraftAttachment(draftId: string, file: File): Promise<Attachment> {
    return this.uploadMultipartAttachment(
      `/code-sessions/drafts/${encodeURIComponent(draftId)}/attachments`,
      file,
    );
  }

  deleteStagedCodeSessionDraftAttachment(
    draftId: string,
    attachmentId: string,
  ): Promise<{ deleted: true }> {
    return this.request<{ deleted: true }>(
      `/code-sessions/drafts/${encodeURIComponent(draftId)}/attachments/${encodeURIComponent(attachmentId)}`,
      { method: 'DELETE' },
    );
  }

  async getAttachmentBlobUrl(attachmentId: string): Promise<string> {
    const headers = this.buildHeaders();
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/attachments/${encodeURIComponent(attachmentId)}`,
      {
        credentials: 'same-origin',
        headers,
      },
    );
    if (!res.ok) {
      const error = new DaemonApiError(`HTTP ${res.status}`, res.status);
      if (res.status === 401) {
        this.emitUnauthorized(error);
      }
      throw error;
    }
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  }

  sendMessage(conversationId: string, input: SendMessageInput): Promise<SendMessageResponse> {
    return this.request<SendMessageResponse>(
      `/conversations/${encodeURIComponent(conversationId)}/messages`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  rotateConversationSession(
    conversationId: string,
    input?: RotateConversationSessionInput,
  ): Promise<RotateConversationSessionResponse> {
    return this.request<RotateConversationSessionResponse>(
      `/conversations/${encodeURIComponent(conversationId)}/rotate-session`,
      {
        method: 'POST',
        ...(input ? { body: JSON.stringify(input) } : {}),
      },
    );
  }

  cancelTurn(conversationId: string, turnId: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(
      `/conversations/${encodeURIComponent(conversationId)}/turns/${encodeURIComponent(turnId)}/cancel`,
      { method: 'POST' },
    );
  }

  steerTurn(conversationId: string, turnId: string): Promise<SteerTurnResponse> {
    return this.request<SteerTurnResponse>(
      `/conversations/${encodeURIComponent(conversationId)}/turns/${encodeURIComponent(turnId)}/steer`,
      { method: 'POST' },
    );
  }

  resumeTurn(
    conversationId: string,
    turnId: string,
    input?: ResumeTurnInput,
  ): Promise<ResumeTurnResult> {
    return this.request<ResumeTurnResult>(
      `/conversations/${encodeURIComponent(conversationId)}/turns/${encodeURIComponent(turnId)}/resume`,
      {
        method: 'POST',
        body: input ? JSON.stringify(input) : undefined,
      },
    );
  }

  continueTrace(
    conversationId: string,
    traceId: string,
    input?: ContinueTraceInput,
  ): Promise<ContinueTraceResponse> {
    return this.request<ContinueTraceResponse>(
      `/conversations/${encodeURIComponent(conversationId)}/traces/${encodeURIComponent(traceId)}/continue`,
      {
        method: 'POST',
        body: input ? JSON.stringify(input) : undefined,
      },
    );
  }

  stopTrace(conversationId: string, traceId: string): Promise<{ ok: boolean; traceId: string }> {
    return this.request<{ ok: boolean; traceId: string }>(
      `/conversations/${encodeURIComponent(conversationId)}/traces/${encodeURIComponent(traceId)}/stop`,
      { method: 'POST' },
    );
  }

  async listBotCycles(conversationId: string): Promise<BotCyclePausedState[]> {
    const raw = await this.request<unknown>(
      `/conversations/${encodeURIComponent(conversationId)}/bot-cycles`,
    );
    return normalizeList<BotCyclePausedState>(raw, 'pausedCycles');
  }

  continueBotCycle(conversationId: string, botId: string): Promise<ContinueBotCycleResponse> {
    return this.request<ContinueBotCycleResponse>(
      `/conversations/${encodeURIComponent(conversationId)}/bot-cycles/${encodeURIComponent(botId)}/continue`,
      { method: 'POST' },
    );
  }

  dismissBotCycle(conversationId: string, botId: string): Promise<DismissBotCycleResponse> {
    return this.request<DismissBotCycleResponse>(
      `/conversations/${encodeURIComponent(conversationId)}/bot-cycles/${encodeURIComponent(botId)}/dismiss`,
      { method: 'POST' },
    );
  }

  dismissConversationChecklist(
    conversationId: string,
  ): Promise<{ conversationId: string; checklist: null }> {
    return this.request<{ conversationId: string; checklist: null }>(
      `/conversations/${encodeURIComponent(conversationId)}/checklist`,
      { method: 'DELETE' },
    );
  }

  // ---- Workspace Files ----
  listFileTree(path = '', depth?: number): Promise<FileTreeResponse> {
    const params = new URLSearchParams();
    if (path) params.set('path', path);
    if (depth !== undefined) params.set('depth', String(depth));
    const qs = params.toString();
    return this.request<FileTreeResponse>(`/files/tree${qs ? `?${qs}` : ''}`);
  }

  readFile(path: string): Promise<ReadFileResponse> {
    return this.request<ReadFileResponse>(`/files/read?path=${encodeURIComponent(path)}`);
  }

  writeFile(input: WriteFileInput): Promise<WriteFileResponse> {
    return this.request<WriteFileResponse>('/files/write', {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  }

  // ---- Global FTS5 Search ----
  search(query: string, opts?: { limit?: number }): Promise<GlobalSearchResponse> {
    const params = new URLSearchParams();
    params.set('q', query);
    if (opts?.limit !== undefined) {
      params.set('limit', String(opts.limit));
    }
    return this.request<GlobalSearchResponse>(`/search?${params.toString()}`);
  }

  // ---- Approvals ----
  async listApprovals(status?: 'pending' | 'approved' | 'denied' | 'expired'): Promise<Approval[]> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    const raw = await this.request<unknown>(`/approvals${qs}`);
    return normalizeList<Approval>(raw, 'approvals');
  }

  async resolveApproval(id: string, input: ResolveApprovalInput): Promise<Approval> {
    const raw = await this.request<Approval | { approval: Approval }>(
      `/approvals/${encodeURIComponent(id)}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
    return 'approval' in raw ? raw.approval : raw;
  }

  // ---- Plugins ----
  async listPlugins(): Promise<PluginRecord[]> {
    const raw = await this.request<unknown>('/plugins');
    return normalizeList<PluginRecord>(raw, 'plugins');
  }

  async previewPlugin(input: PluginPreviewInput): Promise<CapabilityReview> {
    const raw = await this.request<CapabilityReview | { review: CapabilityReview }>(
      '/plugins/preview',
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
    return 'review' in raw ? raw.review : raw;
  }

  async installPlugin(input: InstallPluginInput): Promise<InstallPluginResult> {
    const raw = await this.request<
      PluginRecord | { plugin: PluginRecord; review?: CapabilityReview }
    >('/plugins/install', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    if ('plugin' in raw) {
      return { plugin: raw.plugin, review: raw.review };
    }
    return { plugin: raw };
  }

  async fetchPluginCatalog(input: FetchPluginCatalogInput): Promise<PluginCatalog> {
    const raw = await this.request<PluginCatalog | { catalog: PluginCatalog }>('/plugins/catalog', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return 'catalog' in raw ? raw.catalog : raw;
  }

  async updatePlugin(id: string, patch: UpdatePluginInput): Promise<PluginRecord> {
    const raw = await this.request<PluginRecord | { plugin: PluginRecord }>(
      `/plugins/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
    return 'plugin' in raw ? raw.plugin : raw;
  }

  async refreshPlugin(id: string): Promise<InstallPluginResult> {
    const raw = await this.request<
      PluginRecord | { plugin: PluginRecord; review?: CapabilityReview }
    >(`/plugins/${encodeURIComponent(id)}/update`, {
      method: 'POST',
    });
    if ('plugin' in raw) {
      return { plugin: raw.plugin, review: raw.review };
    }
    return { plugin: raw };
  }

  uninstallPlugin(id: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`/plugins/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  // ---- MCP Servers ----
  async listMcpServers(): Promise<McpServerRecord[]> {
    const raw = await this.request<unknown>('/mcp-servers');
    return normalizeList<McpServerRecord>(raw, 'mcpServers');
  }

  async createMcpServer(input: CreateMcpServerInput): Promise<McpServerRecord> {
    const raw = await this.request<McpServerRecord | { mcpServer: McpServerRecord }>(
      '/mcp-servers',
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
    return 'mcpServer' in raw ? raw.mcpServer : raw;
  }

  async importMcpServers(input: ImportMcpJsonInput): Promise<McpServerRecord[]> {
    const raw = await this.request<unknown>('/mcp-servers/import', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    if (raw && typeof raw === 'object' && 'imported' in raw) {
      return normalizeList<McpServerRecord>(raw, 'imported');
    }
    return normalizeList<McpServerRecord>(raw, 'mcpServers');
  }

  async updateMcpServer(id: string, patch: UpdateMcpServerInput): Promise<McpServerRecord> {
    const raw = await this.request<McpServerRecord | { mcpServer: McpServerRecord }>(
      `/mcp-servers/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
    return 'mcpServer' in raw ? raw.mcpServer : raw;
  }

  deleteMcpServer(id: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`/mcp-servers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async testMcpServer(id: string): Promise<TestMcpServerResult> {
    const raw = await this.request<{
      mcpServer?: McpServerRecord;
      server?: McpServerRecord;
      health?: McpHealthResult;
    }>(`/mcp-servers/${encodeURIComponent(id)}/test`, {
      method: 'POST',
    });
    const mcpServer = raw.mcpServer ?? raw.server;
    const health = raw.health ?? mcpServer?.lastHealth;
    if (!mcpServer || !health) {
      throw new DaemonApiError('Unexpected MCP health test response', 500);
    }
    return { mcpServer, health };
  }

  // ---- Skills & AGENTS.md Rules ----
  async listSkills(opts?: {
    botId?: string;
    includeShadowed?: boolean;
  }): Promise<DiscoveredSkill[]> {
    const params = new URLSearchParams();
    if (opts?.botId) params.set('botId', opts.botId);
    if (opts?.includeShadowed) params.set('includeShadowed', 'true');
    const qs = params.toString();
    const raw = await this.request<unknown>(`/skills${qs ? `?${qs}` : ''}`);
    return normalizeList<DiscoveredSkill>(raw, 'skills');
  }

  async getRules(opts?: string | { botId?: string; scope?: RulesScope }): Promise<GetRulesResult> {
    const scope = typeof opts === 'object' && opts ? opts.scope : undefined;
    const botId = typeof opts === 'string' ? opts : opts?.botId;
    const params = new URLSearchParams();
    if (scope === 'user') {
      params.set('scope', 'user');
    } else if (scope === 'workspace') {
      params.set('scope', 'workspace');
    } else if (scope === 'bot') {
      params.set('scope', 'bot');
      if (botId) params.set('botId', botId);
    } else if (botId) {
      params.set('botId', botId);
    }
    const qs = params.toString();
    const raw = await this.request<
      RulesDocument | { rules: RulesDocument } | { workspace: RulesDocument; bot?: RulesDocument }
    >(`/rules${qs ? `?${qs}` : ''}`);
    if ('rules' in raw) {
      return {
        rules: raw.rules,
        workspace: raw.rules.scope === 'workspace' ? raw.rules : undefined,
        bot: raw.rules.scope === 'bot' ? raw.rules : undefined,
      };
    }
    if ('workspace' in raw) {
      return {
        rules: botId && raw.bot ? raw.bot : raw.workspace,
        workspace: raw.workspace,
        bot: raw.bot,
      };
    }
    return {
      rules: raw,
      workspace: raw.scope === 'workspace' ? raw : undefined,
      bot: raw.scope === 'bot' ? raw : undefined,
    };
  }

  async updateRules(input: UpdateRulesDocumentInput): Promise<RulesDocument> {
    const raw = await this.request<RulesDocument | { rules: RulesDocument }>('/rules', {
      method: 'PUT',
      body: JSON.stringify(input),
    });
    return 'rules' in raw ? raw.rules : raw;
  }

  // ---- User Layer (~/.agents/) ----
  async getUserLayer(): Promise<UserLayerSummary> {
    const raw = await this.request<UserLayerSummary | { userLayer: UserLayerSummary }>(
      '/user-layer',
    );
    return 'userLayer' in raw ? raw.userLayer : raw;
  }

  async rescanUserLayer(): Promise<UserLayerSummary> {
    const raw = await this.request<UserLayerSummary | { userLayer: UserLayerSummary }>(
      '/user-layer/rescan',
      { method: 'POST' },
    );
    return 'userLayer' in raw ? raw.userLayer : raw;
  }

  approveUserLayerItem(
    itemKey: string,
    input: ApproveUserLayerItemInput,
  ): Promise<UserLayerMutationResult> {
    return this.request<UserLayerMutationResult>(
      `/user-layer/items/${encodeURIComponent(itemKey)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  updateUserLayerItem(
    itemKey: string,
    input: UpdateUserLayerItemInput,
  ): Promise<UserLayerMutationResult> {
    return this.request<UserLayerMutationResult>(
      `/user-layer/items/${encodeURIComponent(itemKey)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
  }

  // ---- Secrets (SecretStore metadata only, never raw values) ----
  async listSecrets(): Promise<SecretMetadata[]> {
    const raw = await this.request<unknown>('/secrets');
    return normalizeList<SecretMetadata>(raw, 'secrets');
  }

  async setSecret(ref: string, input: PutSecretInput): Promise<SecretMetadata> {
    const raw = await this.request<SecretMetadata | { secret: SecretMetadata }>(
      `/secrets/${encodeURIComponent(ref)}`,
      {
        method: 'PUT',
        body: JSON.stringify(input),
      },
    );
    return 'secret' in raw ? raw.secret : raw;
  }

  deleteSecret(ref: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`/secrets/${encodeURIComponent(ref)}`, {
      method: 'DELETE',
    });
  }

  // ---- Routines ----
  async listRoutines(): Promise<Routine[]> {
    const raw = await this.request<unknown>('/routines');
    return normalizeList<Routine>(raw, 'routines');
  }

  getRoutine(id: string): Promise<Routine> {
    return this.request<Routine>(`/routines/${encodeURIComponent(id)}`);
  }

  createRoutine(input: CreateRoutineInput): Promise<Routine> {
    return this.request<Routine>('/routines', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  updateRoutine(id: string, patch: UpdateRoutineInput): Promise<Routine> {
    return this.request<Routine>(`/routines/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  deleteRoutine(id: string): Promise<{ ok: boolean; id: string }> {
    return this.request<{ ok: boolean; id: string }>(`/routines/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async triggerRoutine(id: string, input?: TriggerRoutineInput): Promise<RoutineRun> {
    const raw = await this.request<RoutineRun | { run: RoutineRun }>(
      `/routines/${encodeURIComponent(id)}/trigger`,
      {
        method: 'POST',
        body: JSON.stringify(input ?? {}),
      },
    );
    return 'run' in raw ? raw.run : raw;
  }

  async listRoutineRuns(id: string, limit = 50): Promise<RoutineRun[]> {
    const qs = `?limit=${encodeURIComponent(String(limit))}`;
    const raw = await this.request<unknown>(`/routines/${encodeURIComponent(id)}/runs${qs}`);
    return normalizeList<RoutineRun>(raw, 'runs');
  }

  getWebhookIngressStatus(): Promise<WebhookIngressStatus> {
    return this.request<WebhookIngressStatus>('/routines/webhook-status');
  }

  // ---- Services ----
  async listServices(): Promise<ServiceRecord[]> {
    const raw = await this.request<unknown>('/services');
    return normalizeList<ServiceRecord>(raw, 'services');
  }

  getServiceDetail(id: string): Promise<ServiceDetailResponse> {
    return this.request<ServiceDetailResponse>(`/services/${encodeURIComponent(id)}`);
  }

  createService(input: CreateServiceInput): Promise<ServiceDetailResponse> {
    return this.request<ServiceDetailResponse>('/services', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  updateService(id: string, patch: UpdateServiceInput): Promise<ServiceDetailResponse> {
    return this.request<ServiceDetailResponse>(`/services/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  deleteService(id: string): Promise<{ ok: boolean; id: string }> {
    return this.request<{ ok: boolean; id: string }>(`/services/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  startService(id: string): Promise<ServiceRecord> {
    return this.request<ServiceRecord>(`/services/${encodeURIComponent(id)}/start`, {
      method: 'POST',
    });
  }

  stopService(id: string): Promise<ServiceRecord> {
    return this.request<ServiceRecord>(`/services/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
    });
  }

  restartService(id: string): Promise<ServiceRecord> {
    return this.request<ServiceRecord>(`/services/${encodeURIComponent(id)}/restart`, {
      method: 'POST',
    });
  }

  getServiceLogs(id: string, tail = 200): Promise<ServiceLogsResponse> {
    return this.request<ServiceLogsResponse>(
      `/services/${encodeURIComponent(id)}/logs?tail=${encodeURIComponent(String(tail))}`,
    );
  }

  subscribeServiceLogs(serviceId: string): boolean {
    return this.sendWsFrame({ type: 'subscribe_service_logs', serviceId });
  }

  unsubscribeServiceLogs(serviceId: string): boolean {
    return this.sendWsFrame({ type: 'unsubscribe_service_logs', serviceId });
  }

  // ---- Projects & Worktrees ----
  async listProjects(): Promise<ProjectWithWorktrees[]> {
    const raw = await this.request<unknown>('/projects');
    return normalizeList<ProjectWithWorktrees>(raw, 'projects');
  }

  registerProject(input: RegisterProjectInput): Promise<RegisterProjectResponse> {
    return this.request<RegisterProjectResponse>('/projects', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  deleteProject(id: string): Promise<DeleteProjectResponse> {
    return this.request<DeleteProjectResponse>(`/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async listProjectWorktrees(projectId: string): Promise<Worktree[]> {
    const raw = await this.request<unknown>(`/projects/${encodeURIComponent(projectId)}/worktrees`);
    return normalizeList<Worktree>(raw, 'worktrees');
  }

  listProjectBranches(projectId: string): Promise<ListProjectBranchesResponse> {
    return this.request<ListProjectBranchesResponse>(
      `/projects/${encodeURIComponent(projectId)}/branches`,
    );
  }

  // ---- Code Sessions ----
  async listCodeSessions(opts?: {
    status?: 'active' | 'archived' | 'all';
    projectId?: string;
    origin?: 'all' | 'human' | 'bot' | 'harness';
  }): Promise<CodeSessionSummary[]> {
    const params = new URLSearchParams();
    if (opts?.status) params.set('status', opts.status);
    if (opts?.projectId) params.set('projectId', opts.projectId);
    if (opts?.origin) params.set('origin', opts.origin);
    const qs = params.toString();
    const raw = await this.request<unknown>(`/code-sessions${qs ? `?${qs}` : ''}`);
    return normalizeList<CodeSessionSummary>(raw, 'codeSessions');
  }

  async listCodeSessionRuns(id: string, opts?: { limit?: number }): Promise<AgentRun[]> {
    const params = new URLSearchParams();
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    const qs = params.toString();
    const raw = await this.request<unknown>(
      `/code-sessions/${encodeURIComponent(id)}/runs${qs ? `?${qs}` : ''}`,
    );
    return normalizeList<AgentRun>(raw, 'runs');
  }

  createCodeSession(input: CreateCodeSessionInput): Promise<CreateCodeSessionResponse> {
    return this.request<CreateCodeSessionResponse>('/code-sessions', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  getCodeSession(id: string): Promise<GetCodeSessionResponse> {
    return this.request<GetCodeSessionResponse>(`/code-sessions/${encodeURIComponent(id)}`);
  }

  getCodeSessionTree(
    id: string,
    opts?: { includeArchived?: boolean },
  ): Promise<GetCodeSessionTreeResponse> {
    const qs = opts?.includeArchived ? '?includeArchived=true' : '';
    return this.request<GetCodeSessionTreeResponse>(
      `/code-sessions/${encodeURIComponent(id)}/tree${qs}`,
    );
  }

  spawnManualChild(
    parentId: string,
    input: SpawnChildSpec,
  ): Promise<{ child: CodeSession; mounts: CodeSessionMountDetail[]; turnId: string | null }> {
    return this.request<{
      child: CodeSession;
      mounts: CodeSessionMountDetail[];
      turnId: string | null;
    }>(`/code-sessions/${encodeURIComponent(parentId)}/children`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  stopCodeSessionChildren(id: string): Promise<{ stoppedSessionIds: string[] }> {
    return this.request<{ stoppedSessionIds: string[] }>(
      `/code-sessions/${encodeURIComponent(id)}/stop-children`,
      { method: 'POST' },
    );
  }

  updateCodeSession(id: string, patch: UpdateCodeSessionInput): Promise<UpdateCodeSessionResponse> {
    return this.request<UpdateCodeSessionResponse>(`/code-sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  listCodeMessages(
    id: string,
    opts?: { limit?: number; beforeCreatedAt?: string; beforeId?: string },
  ): Promise<ListCodeMessagesResponse> {
    const params = new URLSearchParams();
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    if (opts?.beforeCreatedAt) params.set('beforeCreatedAt', opts.beforeCreatedAt);
    if (opts?.beforeId) params.set('beforeId', opts.beforeId);
    const qs = params.toString();
    return this.request<ListCodeMessagesResponse>(
      `/code-sessions/${encodeURIComponent(id)}/messages${qs ? `?${qs}` : ''}`,
    );
  }

  buildCodeSession(id: string, input: BuildCodeSessionInput): Promise<BuildCodeSessionResponse> {
    return this.request<BuildCodeSessionResponse>(
      `/code-sessions/${encodeURIComponent(id)}/build`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  sendCodeMessage(id: string, input: SendCodeMessageInput): Promise<SendCodeMessageResponse> {
    return this.request<SendCodeMessageResponse>(
      `/code-sessions/${encodeURIComponent(id)}/messages`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  stopCodeSession(id: string): Promise<StopCodeSessionResponse> {
    return this.request<StopCodeSessionResponse>(`/code-sessions/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
    });
  }

  dismissCodeSessionChecklist(
    codeSessionId: string,
  ): Promise<{ codeSessionId: string; checklist: null }> {
    return this.request<{ codeSessionId: string; checklist: null }>(
      `/code-sessions/${encodeURIComponent(codeSessionId)}/checklist`,
      { method: 'DELETE' },
    );
  }

  addCodeSessionMount(
    id: string,
    input: AddCodeSessionMountInput,
  ): Promise<AddCodeSessionMountResponse> {
    return this.request<AddCodeSessionMountResponse>(
      `/code-sessions/${encodeURIComponent(id)}/mounts`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  removeCodeSessionMount(id: string, worktreeId: string): Promise<RemoveCodeSessionMountResponse> {
    return this.request<RemoveCodeSessionMountResponse>(
      `/code-sessions/${encodeURIComponent(id)}/mounts/${encodeURIComponent(worktreeId)}`,
      { method: 'DELETE' },
    );
  }

  archiveCodeSession(
    id: string,
    input?: ArchiveCodeSessionInput,
  ): Promise<ArchiveCodeSessionResponse> {
    return this.request<ArchiveCodeSessionResponse>(
      `/code-sessions/${encodeURIComponent(id)}/archive`,
      {
        method: 'POST',
        body: JSON.stringify(input ?? {}),
      },
    );
  }

  reopenCodeSession(id: string): Promise<ReopenCodeSessionResponse> {
    return this.request<ReopenCodeSessionResponse>(
      `/code-sessions/${encodeURIComponent(id)}/reopen`,
      { method: 'POST' },
    );
  }

  deleteCodeSession(
    id: string,
    input?: DeleteCodeSessionInput,
  ): Promise<DeleteCodeSessionResponse> {
    return this.request<DeleteCodeSessionResponse>(`/code-sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify(input ?? {}),
    });
  }

  listWorktreeFiles(
    codeSessionId: string,
    worktreeId: string,
    relPath = '',
  ): Promise<WorktreeFilesResponse> {
    const params = new URLSearchParams();
    if (relPath) params.set('path', relPath);
    const qs = params.toString();
    return this.request<WorktreeFilesResponse>(
      `/code-sessions/${encodeURIComponent(codeSessionId)}/worktrees/${encodeURIComponent(worktreeId)}/files${qs ? `?${qs}` : ''}`,
    );
  }

  getWorktreeDiff(codeSessionId: string, worktreeId: string): Promise<WorktreeDiffResponse> {
    return this.request<WorktreeDiffResponse>(
      `/code-sessions/${encodeURIComponent(codeSessionId)}/worktrees/${encodeURIComponent(worktreeId)}/diff`,
    );
  }

  getCodeSessionPrStatus(
    codeSessionId: string,
    opts?: { refresh?: boolean },
  ): Promise<CodeSessionPrStatusResponse> {
    const qs = opts?.refresh ? '?refresh=1' : '';
    return this.request<CodeSessionPrStatusResponse>(
      `/code-sessions/${encodeURIComponent(codeSessionId)}/pr-status${qs}`,
    );
  }

  refreshCodeSessionPullRequests(opts?: { refresh?: boolean }): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>('/code-sessions/pull-requests/refresh', {
      method: 'POST',
      body: JSON.stringify({ refresh: opts?.refresh ?? false }),
    });
  }

  bindCodeSessionPullRequest(
    codeSessionId: string,
    ref: string,
  ): Promise<CodeSessionPullRequestsResponse> {
    return this.request<CodeSessionPullRequestsResponse>(
      `/code-sessions/${encodeURIComponent(codeSessionId)}/pull-requests/bind`,
      {
        method: 'POST',
        body: JSON.stringify({ ref }),
      },
    );
  }

  unbindCodeSessionPullRequest(
    codeSessionId: string,
    identity: PullRequestIdentityInput,
  ): Promise<CodeSessionPullRequestsResponse> {
    return this.request<CodeSessionPullRequestsResponse>(
      `/code-sessions/${encodeURIComponent(codeSessionId)}/pull-requests/unbind`,
      {
        method: 'POST',
        body: JSON.stringify(identity),
      },
    );
  }

  pinCodeSessionPullRequest(
    codeSessionId: string,
    identity: PullRequestIdentityInput,
  ): Promise<CodeSessionPullRequestsResponse> {
    return this.request<CodeSessionPullRequestsResponse>(
      `/code-sessions/${encodeURIComponent(codeSessionId)}/pull-requests/pin`,
      {
        method: 'POST',
        body: JSON.stringify(identity),
      },
    );
  }

  unpinCodeSessionPullRequest(codeSessionId: string): Promise<CodeSessionPullRequestsResponse> {
    return this.request<CodeSessionPullRequestsResponse>(
      `/code-sessions/${encodeURIComponent(codeSessionId)}/pull-requests/unpin`,
      { method: 'POST' },
    );
  }

  pushWorktreeBranch(
    codeSessionId: string,
    worktreeId: string,
  ): Promise<PushWorktreeBranchResponse> {
    return this.request<PushWorktreeBranchResponse>(
      `/code-sessions/${encodeURIComponent(codeSessionId)}/worktrees/${encodeURIComponent(worktreeId)}/push`,
      { method: 'POST' },
    );
  }

  openOrEditPullRequest(
    codeSessionId: string,
    worktreeId: string,
    input: OpenPullRequestInput,
  ): Promise<OpenPullRequestResponse> {
    return this.request<OpenPullRequestResponse>(
      `/code-sessions/${encodeURIComponent(codeSessionId)}/worktrees/${encodeURIComponent(worktreeId)}/pr`,
      { method: 'POST', body: JSON.stringify(input) },
    );
  }

  // ---- WebSocket ----
  getLastSeq(): number {
    return this.lastSeq;
  }

  onEvent(listener: (event: WsEventEnvelope) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onStateChange(listener: (state: WsConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.wsState);
    return () => this.stateListeners.delete(listener);
  }

  onResyncRequired(listener: (notice: WsResyncNotice) => void): () => void {
    this.resyncListeners.add(listener);
    return () => this.resyncListeners.delete(listener);
  }

  private setWsState(next: WsConnectionState): void {
    if (this.wsState === next) return;
    this.wsState = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }

  private emitResync(notice: WsResyncNotice): void {
    for (const listener of this.resyncListeners) {
      listener(notice);
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      this.sendWsFrame({ type: 'ping' });
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private resolveWsBaseUrl(): string {
    if (this.baseUrl) {
      return this.baseUrl.replace(/^http/i, 'ws');
    }
    if (typeof window !== 'undefined' && window.location?.host) {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${protocol}//${window.location.host}`;
    }
    return 'ws://127.0.0.1:43010';
  }

  async connectWs(): Promise<void> {
    if (this.ws && (this.ws.readyState === WS_OPEN || this.ws.readyState === WS_CONNECTING)) {
      return;
    }

    this.intentionalClose = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const isReconnect = this.reconnectAttempts > 0;
    this.setWsState(isReconnect ? 'reconnecting' : 'connecting');

    const wsBase = this.resolveWsBaseUrl();
    const params = new URLSearchParams();
    if (this.lastSeq > 0) {
      params.set('afterSeq', String(this.lastSeq));
    }

    const wsUrl = `${wsBase}/api/v1/ws${params.toString() ? `?${params.toString()}` : ''}`;
    const socket = this.webSocketFactory(wsUrl);
    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.reconnectAttempts = 0;
      this.setWsState('connected');
      this.startHeartbeat();
    };

    socket.onmessage = (msg) => {
      if (typeof msg.data !== 'string') return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(msg.data) as Record<string, unknown>;
      } catch {
        return;
      }

      if (parsed.type === 'pong') {
        return;
      }

      if (parsed.type === 'resync_required') {
        const latestSeq = typeof parsed.latestSeq === 'number' ? parsed.latestSeq : undefined;
        if (latestSeq !== undefined) {
          this.lastSeq = latestSeq;
        }
        this.emitResync({
          reason: typeof parsed.reason === 'string' ? parsed.reason : 'resync_required',
          latestSeq,
        });
        return;
      }

      if (typeof parsed.seq !== 'number' || typeof parsed.type !== 'string') {
        return;
      }

      const envelope = parsed as unknown as WsEventEnvelope;

      // Detect daemon restart (sequence numbers reset below lastSeq)
      if (envelope.seq < this.lastSeq) {
        this.lastSeq = envelope.seq;
        this.emitResync({ reason: 'daemon_restarted', latestSeq: envelope.seq });
      } else if (envelope.seq === this.lastSeq) {
        // Already processed this sequence number
        return;
      } else {
        this.lastSeq = envelope.seq;
      }

      for (const listener of this.eventListeners) {
        listener(envelope);
      }
    };

    socket.onclose = () => {
      if (this.ws === socket) {
        this.ws = null;
      }
      this.stopHeartbeat();
      if (this.intentionalClose) {
        this.setWsState('disconnected');
        return;
      }
      this.scheduleReconnect();
    };

    socket.onerror = () => {
      // onclose handles reconnect
    };
  }

  private scheduleReconnect(): void {
    if (this.intentionalClose || this.reconnectTimer) return;
    this.setWsState('reconnecting');
    const delayMs = Math.min(500 * 2 ** this.reconnectAttempts, 5000);
    this.reconnectAttempts += 1;
    this.emitReconnectAttempt(this.reconnectAttempts);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectWs();
    }, delayMs);
  }

  sendWsFrame(frame: WsClientFrame): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  disconnectWs(): void {
    this.intentionalClose = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.setWsState('disconnected');
  }
}

export const daemonClient = new DaemonClient();
