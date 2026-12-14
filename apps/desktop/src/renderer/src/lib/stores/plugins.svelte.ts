import { daemonClient } from '../api/client';
import type {
  CapabilityReview,
  CreateMcpServerInput,
  DiscoveredSkill,
  FetchPluginCatalogInput,
  ImportMcpJsonInput,
  InstallPluginInput,
  InstallPluginResult,
  McpServerRecord,
  PluginCatalog,
  PluginPreviewInput,
  PluginRecord,
  RulesDocument,
  SecretMetadata,
  TestMcpServerResult,
  UpdateMcpServerInput,
  UpdatePluginInput,
  UpdateRulesDocumentInput,
} from '../api/types';

function rulesCacheKey(scope: 'workspace' | 'bot', botId?: string): string {
  return scope === 'bot' && botId ? `bot:${botId}` : 'workspace';
}

class PluginsStore {
  plugins = $state<PluginRecord[]>([]);
  mcpServers = $state<McpServerRecord[]>([]);
  skills = $state<DiscoveredSkill[]>([]);
  skillsByBot = $state<Record<string, DiscoveredSkill[]>>({});
  secrets = $state<SecretMetadata[]>([]);
  rulesByKey = $state<Record<string, RulesDocument>>({});
  loading = $state(false);
  hydratedOnce = $state(false);
  error = $state<string | null>(null);

  enabledPluginsCount = $derived(this.plugins.filter((p) => p.enabled).length);
  enabledMcpCount = $derived(this.mcpServers.filter((s) => s.enabled).length);
  activeSkills = $derived(this.skills.filter((s) => !s.shadowedBy && s.enabled));
  missingRequiredSecretsCount = $derived(this.secrets.filter((s) => !s.hasValue).length);

  async hydrate(): Promise<void> {
    this.loading = true;
    this.error = null;
    try {
      const [plugins, mcpServers, skills, secrets] = await Promise.all([
        daemonClient.listPlugins().catch(() => [] as PluginRecord[]),
        daemonClient.listMcpServers().catch(() => [] as McpServerRecord[]),
        daemonClient.listSkills({ includeShadowed: true }).catch(() => [] as DiscoveredSkill[]),
        daemonClient.listSecrets().catch(() => [] as SecretMetadata[]),
      ]);
      this.plugins = plugins;
      this.mcpServers = mcpServers;
      this.skills = skills;
      this.secrets = secrets;
      this.hydratedOnce = true;
    } catch (err) {
      this.error = err instanceof Error ? err.message : 'Failed to load Plugins & MCP state';
    } finally {
      this.loading = false;
    }
  }

  async refreshSkills(botId?: string): Promise<DiscoveredSkill[]> {
    const list = await daemonClient.listSkills({ botId, includeShadowed: true });
    if (botId) {
      this.skillsByBot = { ...this.skillsByBot, [botId]: list };
    } else {
      this.skills = list;
    }
    return list;
  }

  getSkillsForBot(botId?: string | null): DiscoveredSkill[] {
    if (botId && this.skillsByBot[botId]) {
      return this.skillsByBot[botId];
    }
    return this.skills;
  }

  async refreshSecrets(): Promise<SecretMetadata[]> {
    const secrets = await daemonClient.listSecrets();
    this.secrets = secrets;
    return secrets;
  }

  // ---- Plugins ----
  previewPlugin(input: PluginPreviewInput): Promise<CapabilityReview> {
    return daemonClient.previewPlugin(input);
  }

  fetchCatalog(input: FetchPluginCatalogInput): Promise<PluginCatalog> {
    return daemonClient.fetchPluginCatalog(input);
  }

  async installPlugin(input: InstallPluginInput): Promise<InstallPluginResult> {
    const res = await daemonClient.installPlugin(input);
    const exists = this.plugins.some((p) => p.id === res.plugin.id);
    this.plugins = exists
      ? this.plugins.map((p) => (p.id === res.plugin.id ? res.plugin : p))
      : [...this.plugins, res.plugin];
    // Refresh contributed MCP servers, skills, and secret references
    await this.refreshDerivedResources();
    return res;
  }

  async togglePlugin(id: string, patch: UpdatePluginInput): Promise<PluginRecord> {
    const updated = await daemonClient.updatePlugin(id, patch);
    this.plugins = this.plugins.map((p) => (p.id === id ? updated : p));
    await this.refreshDerivedResources();
    return updated;
  }

  async refreshPlugin(id: string): Promise<InstallPluginResult> {
    const res = await daemonClient.refreshPlugin(id);
    this.plugins = this.plugins.map((p) => (p.id === id ? res.plugin : p));
    await this.refreshDerivedResources();
    return res;
  }

  async uninstallPlugin(id: string): Promise<void> {
    await daemonClient.uninstallPlugin(id);
    this.plugins = this.plugins.filter((p) => p.id !== id);
    await this.refreshDerivedResources();
  }

  private async refreshDerivedResources(): Promise<void> {
    const [mcpServers, skills, secrets] = await Promise.all([
      daemonClient.listMcpServers().catch(() => this.mcpServers),
      daemonClient.listSkills({ includeShadowed: true }).catch(() => this.skills),
      daemonClient.listSecrets().catch(() => this.secrets),
    ]);
    this.mcpServers = mcpServers;
    this.skills = skills;
    this.skillsByBot = {};
    this.secrets = secrets;
  }

  // ---- MCP Servers ----
  async createMcpServer(input: CreateMcpServerInput): Promise<McpServerRecord> {
    const created = await daemonClient.createMcpServer(input);
    this.mcpServers = [...this.mcpServers, created];
    void this.refreshSecrets().catch(() => {});
    return created;
  }

  async importMcpServers(input: ImportMcpJsonInput): Promise<McpServerRecord[]> {
    const imported = await daemonClient.importMcpServers(input);
    const byId = new Map(this.mcpServers.map((s) => [s.id, s]));
    for (const srv of imported) {
      byId.set(srv.id, srv);
    }
    this.mcpServers = Array.from(byId.values());
    void this.refreshSecrets().catch(() => {});
    return imported;
  }

  async updateMcpServer(id: string, patch: UpdateMcpServerInput): Promise<McpServerRecord> {
    const updated = await daemonClient.updateMcpServer(id, patch);
    this.mcpServers = this.mcpServers.map((s) => (s.id === id ? updated : s));
    return updated;
  }

  async deleteMcpServer(id: string): Promise<void> {
    await daemonClient.deleteMcpServer(id);
    this.mcpServers = this.mcpServers.filter((s) => s.id !== id);
    void this.refreshSecrets().catch(() => {});
  }

  async testMcpServer(id: string): Promise<TestMcpServerResult> {
    const res = await daemonClient.testMcpServer(id);
    this.mcpServers = this.mcpServers.map((s) => (s.id === id ? res.mcpServer : s));
    return res;
  }

  // ---- AGENTS.md Rules ----
  async loadRules(scope: 'workspace' | 'bot', botId?: string): Promise<RulesDocument> {
    const res = await daemonClient.getRules(scope === 'bot' ? botId : undefined);
    const doc = res.rules;
    const key = rulesCacheKey(scope, botId);
    this.rulesByKey = { ...this.rulesByKey, [key]: doc };
    return doc;
  }

  async saveRules(input: UpdateRulesDocumentInput): Promise<RulesDocument> {
    const saved = await daemonClient.updateRules(input);
    const key = rulesCacheKey(input.scope, input.botId);
    this.rulesByKey = { ...this.rulesByKey, [key]: saved };
    return saved;
  }

  // ---- Secrets (SecretStore) ----
  async setSecret(ref: string, value: string): Promise<SecretMetadata> {
    const updated = await daemonClient.setSecret(ref, { value });
    const exists = this.secrets.some((s) => s.ref === updated.ref);
    this.secrets = exists
      ? this.secrets.map((s) => (s.ref === updated.ref ? updated : s))
      : [...this.secrets, updated].sort((a, b) => a.ref.localeCompare(b.ref));
    return updated;
  }

  async deleteSecret(ref: string): Promise<void> {
    await daemonClient.deleteSecret(ref);
    await this.refreshSecrets().catch(() => {
      this.secrets = this.secrets.filter((s) => s.ref !== ref);
    });
  }
}

export const pluginsStore = new PluginsStore();
