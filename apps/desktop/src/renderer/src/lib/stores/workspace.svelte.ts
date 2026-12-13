import type {
  Bot,
  CreateBotInput,
  CreateProviderProfileInput,
  ProviderProfile,
  SystemHealth,
  UpdateBotInput,
  Workspace,
  WorkspaceSettings,
} from '@singularity/contracts';
import { daemonClient } from '../api/client';
import type {
  DetectedDriver,
  InitializeWorkspaceInput,
  StartProviderAuthResult,
  TestProviderProfileResult,
  UpdateWorkspaceSettingsInput,
} from '../api/types';

class WorkspaceStore {
  health = $state<SystemHealth | null>(null);
  workspace = $state<Workspace | null>(null);
  settings = $state<WorkspaceSettings | null>(null);
  drivers = $state<DetectedDriver[]>([]);
  profiles = $state<ProviderProfile[]>([]);
  bots = $state<Bot[]>([]);
  loading = $state(false);
  hydratedOnce = $state(false);
  error = $state<string | null>(null);

  initialized = $derived(Boolean(this.health?.initialized));

  async probeHealth(): Promise<SystemHealth | null> {
    try {
      const health = await daemonClient.getHealth();
      this.health = health;
      this.error = null;
      return health;
    } catch (err) {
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

      if (health.initialized) {
        const [drivers, profiles, bots, workspace] = await Promise.all([
          driversPromise,
          daemonClient.listProviderProfiles().catch(() => [] as ProviderProfile[]),
          daemonClient.listBots().catch(() => [] as Bot[]),
          daemonClient.getWorkspace().catch(() => null),
        ]);
        this.drivers = drivers;
        this.profiles = profiles;
        this.bots = bots;
        this.workspace = workspace;
        this.settings = workspace?.settings ?? null;
      } else {
        this.drivers = await driversPromise;
        this.profiles = await daemonClient
          .listProviderProfiles()
          .catch(() => [] as ProviderProfile[]);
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

  startProviderAuth(id: string): Promise<StartProviderAuthResult> {
    return daemonClient.startProviderAuth(id);
  }

  async createBot(input: CreateBotInput): Promise<Bot> {
    const bot = await daemonClient.createBot(input);
    this.bots = [...this.bots, bot];
    return bot;
  }

  async updateBot(id: string, patch: UpdateBotInput): Promise<Bot> {
    const updated = await daemonClient.updateBot(id, patch);
    this.bots = this.bots.map((b) => (b.id === id ? updated : b));
    return updated;
  }

  async stopAll(): Promise<void> {
    await daemonClient.stopAll();
  }
}

export const workspaceStore = new WorkspaceStore();
