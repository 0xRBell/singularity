import type {
  AuthStatusResponse,
  Bot,
  BotDeletedPayload,
  BotMemoryGardenedPayload,
  BotUpsertedPayload,
  CreateBotInput,
  CreateProviderProfileInput,
  ProviderProfile,
  ProviderUpdatedPayload,
  SystemHealth,
  UpdateBotInput,
  UpdateProviderProfileInput,
  Workspace,
  WorkspaceSettings,
  WorkspaceSettingsUpdatedPayload,
  WsEventEnvelope,
} from '@singularity/contracts';
import { DaemonApiError, daemonClient } from '../api/client';
import type {
  DetectedDriver,
  InitializeWorkspaceInput,
  StartProviderAuthResult,
  TestProviderProfileResult,
  UpdateWorkspaceSettingsInput,
  UserLayerUpdatedPayload,
} from '../api/types';
import { pluginsStore } from './plugins.svelte';

class WorkspaceStore {
  health = $state<SystemHealth | null>(null);
  workspace = $state<Workspace | null>(null);
  settings = $state<WorkspaceSettings | null>(null);
  drivers = $state<DetectedDriver[]>([]);
  profiles = $state<ProviderProfile[]>([]);
  bots = $state<Bot[]>([]);
  loading = $state(false);
  refreshingModels = $state(false);
  modelRefreshError = $state<string | null>(null);
  hydratedOnce = $state(false);
  error = $state<string | null>(null);
  authRequired = $state(false);
  authError = $state<string | null>(null);
  authStatus = $state<AuthStatusResponse | null>(null);
  memoryGardenVersionByBot = $state<Record<string, number>>({});
  private autoProbedProfileIds = new Set<string>();

  initialized = $derived(Boolean(this.health?.initialized ?? this.workspace?.initialized));

  clearForLock(authError: string | null = null): void {
    this.health = null;
    this.authStatus = null;
    this.authRequired = true;
    this.authError = authError;
    this.error = null;
  }

  async probeHealth(opts?: { preserveOnNetworkError?: boolean }): Promise<SystemHealth | null> {
    try {
      const health = await daemonClient.getHealth();
      this.health = health;
      this.authRequired = false;
      this.authError = null;
      this.error = null;
      return health;
    } catch (err) {
      if (err instanceof DaemonApiError && err.status === 401) {
        this.authRequired = true;
        this.health = null;
        this.authStatus = null;
        this.error = null;
        return null;
      }
      this.authRequired = false;
      if (!opts?.preserveOnNetworkError) {
        this.health = null;
      }
      this.error = err instanceof Error ? err.message : 'Unable to reach local daemon';
      return null;
    }
  }

  async hydrate(): Promise<void> {
    this.loading = true;
    try {
      const health = await this.probeHealth();
      if (!health) return;

      const driversPromise = daemonClient.listDrivers().catch(() => [] as DetectedDriver[]);
      const authStatusPromise = daemonClient.getAuthStatus().catch(() => null);

      if (health.initialized) {
        const [drivers, authStatus, profiles, bots, workspace] = await Promise.all([
          driversPromise,
          authStatusPromise,
          daemonClient.listProviderProfiles().catch(() => [] as ProviderProfile[]),
          daemonClient.listBots().catch(() => [] as Bot[]),
          daemonClient.getWorkspace().catch(() => null),
        ]);
        this.drivers = drivers;
        this.authStatus = authStatus;
        this.profiles = profiles;
        this.bots = bots;
        this.workspace = workspace;
        this.settings = workspace?.settings ?? null;
      } else {
        const [drivers, authStatus, profiles] = await Promise.all([
          driversPromise,
          authStatusPromise,
          daemonClient.listProviderProfiles().catch(() => [] as ProviderProfile[]),
        ]);
        this.drivers = drivers;
        this.authStatus = authStatus;
        this.profiles = profiles;
      }
      this.hydratedOnce = true;
    } finally {
      this.loading = false;
    }
  }

  async initializeWorkspace(input: InitializeWorkspaceInput): Promise<Workspace> {
    const workspace = await daemonClient.initializeWorkspace(input);
    this.workspace = workspace;
    this.settings = workspace.settings;
    await this.probeHealth();
    return workspace;
  }

  async updateWorkspace(patch: UpdateWorkspaceSettingsInput): Promise<Workspace> {
    const updated = await daemonClient.updateWorkspace(patch);
    this.workspace = updated;
    this.settings = updated.settings;
    return updated;
  }

  async refreshDrivers(): Promise<DetectedDriver[]> {
    const drivers = await daemonClient.listDrivers();
    this.drivers = drivers;
    return drivers;
  }

  async createProfile(input: CreateProviderProfileInput): Promise<ProviderProfile> {
    const profile = await daemonClient.createProviderProfile(input);
    this.profiles = [...this.profiles, profile];
    return profile;
  }

  async updateProfile(
    id: string,
    patch: UpdateProviderProfileInput,
  ): Promise<ProviderProfile> {
    const profile = await daemonClient.updateProviderProfile(id, patch);
    this.profiles = this.profiles.map((p) => (p.id === id ? profile : p));
    return profile;
  }

  async deleteProfile(id: string): Promise<void> {
    await daemonClient.deleteProviderProfile(id);
    this.profiles = this.profiles.filter((p) => p.id !== id);
  }

  async testProfile(id: string): Promise<TestProviderProfileResult> {
    const result = await daemonClient.testProviderProfile(id);
    if (result.profile) {
      this.profiles = this.profiles.map((p) => (p.id === id ? result.profile : p));
    }
    return result;
  }

  async refreshProviderModels(): Promise<ProviderProfile[]> {
    if (this.refreshingModels) return this.profiles;
    this.refreshingModels = true;
    this.modelRefreshError = null;
    try {
      const updated = await daemonClient.refreshProviderModels();
      if (updated.length > 0) {
        this.profiles = updated;
      }
      return this.profiles;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to refresh models';
      // Fall back to per-profile test probes (e.g. if connected to a daemon predating /refresh-models)
      if (this.profiles.length > 0) {
        let receivedCatalog = false;
        const results = await Promise.allSettled(
          this.profiles.map((p) => this.testProfile(p.id)),
        );
        for (const r of results) {
          if (r.status === 'fulfilled' && r.value.profile?.modelCatalog !== undefined) {
            receivedCatalog = true;
          }
        }
        if (!receivedCatalog) {
          this.modelRefreshError =
            'Running daemon is on an older build that does not expose ACP model catalogs yet. Restart Singularity (or restart the daemon) to load models.';
        } else {
          this.modelRefreshError = msg;
        }
      } else {
        this.modelRefreshError = msg;
      }
      return this.profiles;
    } finally {
      this.refreshingModels = false;
    }
  }

  /**
   * Lazily probes connected Provider Profiles whose model/reasoning catalog has never been
   * discovered yet (e.g. profiles created before catalog caching was added).
   */
  async ensureModelsProbed(): Promise<void> {
    if (this.refreshingModels) return;
    const unprobed = this.profiles.filter(
      (p) =>
        (p.modelCatalog?.models.length ?? 0) === 0 &&
        !p.modelCatalog?.probedAt &&
        !this.autoProbedProfileIds.has(p.id),
    );
    if (unprobed.length === 0) return;

    this.refreshingModels = true;
    this.modelRefreshError = null;
    try {
      const results = await Promise.allSettled(
        unprobed.map((p) => this.testProfile(p.id)),
      );
      let anyMissingCatalog = false;
      for (let i = 0; i < unprobed.length; i += 1) {
        const prof = unprobed[i];
        const res = results[i];
        if (!prof) continue;
        if (res?.status === 'fulfilled') {
          if (res.value.profile?.modelCatalog !== undefined) {
            this.autoProbedProfileIds.add(prof.id);
          } else {
            anyMissingCatalog = true;
          }
        }
      }
      if (anyMissingCatalog) {
        this.modelRefreshError =
          'Running daemon is on an older build without ACP model catalogs. Restart Singularity (or restart the daemon) to load models.';
      }
    } finally {
      this.refreshingModels = false;
    }
  }

  startProviderAuth(id: string): Promise<StartProviderAuthResult> {
    return daemonClient.startProviderAuth(id);
  }

  async createBot(input: CreateBotInput): Promise<Bot> {
    const bot = await daemonClient.createBot(input);
    this.upsertBot(bot);
    return bot;
  }

  async updateBot(id: string, patch: UpdateBotInput): Promise<Bot> {
    const updated = await daemonClient.updateBot(id, patch);
    this.upsertBot(updated);
    return updated;
  }

  async deleteBot(id: string): Promise<void> {
    await daemonClient.deleteBot(id);
    this.bots = this.bots.filter((b) => b.id !== id);
  }

  applyWsEvent(event: WsEventEnvelope): void {
    if (event.type === 'provider.updated') {
      const payload = event.payload as ProviderUpdatedPayload;
      if (payload?.profile) {
        const exists = this.profiles.some((p) => p.id === payload.profile.id);
        this.profiles = exists
          ? this.profiles.map((p) => (p.id === payload.profile.id ? payload.profile : p))
          : [...this.profiles, payload.profile];
      }
      return;
    }
    if (event.type === 'bot.upserted') {
      const payload = event.payload as BotUpsertedPayload;
      if (payload?.bot) this.upsertBot(payload.bot);
      return;
    }
    if (event.type === 'bot.deleted') {
      const payload = event.payload as BotDeletedPayload;
      if (payload?.botId) {
        this.bots = this.bots.filter((b) => b.id !== payload.botId);
      }
      return;
    }
    if (event.type === 'bot.memory_gardened') {
      const payload = event.payload as BotMemoryGardenedPayload;
      if (payload?.botId) {
        this.bots = this.bots.map((bot) => {
          if (bot.id !== payload.botId) return bot;
          return {
            ...bot,
            lastGardenedAt:
              payload.lastGardenedAt !== undefined
                ? payload.lastGardenedAt
                : (payload.run?.finishedAt ?? bot.lastGardenedAt ?? null),
            lastGardenSummary:
              payload.summary !== undefined
                ? payload.summary
                : (payload.run?.summary ?? bot.lastGardenSummary ?? null),
          };
        });
        this.memoryGardenVersionByBot = {
          ...this.memoryGardenVersionByBot,
          [payload.botId]: (this.memoryGardenVersionByBot[payload.botId] ?? 0) + 1,
        };
      }
      return;
    }
    if (event.type === 'workspace.settings_updated') {
      const payload = event.payload as WorkspaceSettingsUpdatedPayload | undefined;
      if (payload?.workspace) {
        this.workspace = payload.workspace;
        this.settings = payload.workspace.settings;
      }
      return;
    }
    if (event.type === 'user_layer.updated') {
      const payload = event.payload as UserLayerUpdatedPayload | undefined;
      if (payload && typeof payload.enabled === 'boolean') {
        if (this.settings && this.settings.userAgentsEnabled !== payload.enabled) {
          this.settings = { ...this.settings, userAgentsEnabled: payload.enabled };
        }
        if (
          this.workspace &&
          this.workspace.settings.userAgentsEnabled !== payload.enabled
        ) {
          this.workspace = {
            ...this.workspace,
            settings: { ...this.workspace.settings, userAgentsEnabled: payload.enabled },
          };
        }
      }
      pluginsStore.applyWsEvent(event);
    }
  }

  private upsertBot(bot: Bot): void {
    if (bot.archivedAt) {
      this.bots = this.bots.filter((b) => b.id !== bot.id);
      return;
    }
    const exists = this.bots.some((b) => b.id === bot.id);
    this.bots = exists ? this.bots.map((b) => (b.id === bot.id ? bot : b)) : [...this.bots, bot];
  }

  async stopAll(): Promise<void> {
    await daemonClient.stopAll();
  }
}

export const workspaceStore = new WorkspaceStore();
