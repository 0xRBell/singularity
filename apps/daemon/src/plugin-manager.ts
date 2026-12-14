import crypto from 'node:crypto';
import path from 'node:path';
import {
  type ActorRef,
  type Bot,
  type CapabilityReview,
  type CreateMcpServerInput,
  type DiscoveredSkill,
  type HookEvent,
  type ImportMcpJsonInput,
  type InstallPluginInput,
  type McpHealthResult,
  type McpServerConfig,
  type McpServerRecord,
  type PluginCatalog,
  type PluginPreviewInput,
  type PluginRecord,
  type ProviderProfile,
  type RulesDocument,
  type SecretMetadata,
  type SecretUsage,
  type UpdateMcpServerInput,
  type UpdateRulesDocumentInput,
} from '@singularity/contracts';
import {
  HookRunner,
  LocalPluginWatcher,
  SecretRedactor,
  assertValidSecretRef,
  buildCapabilityReview,
  cleanupInstalledPluginFiles,
  collectRegisteredHooks,
  createSecretStore,
  discoverSkills,
  extractSecretRefs,
  installPluginSource,
  loadPluginCatalog,
  loadPluginFromDirectory,
  parseMcpJsonSnippet,
  previewPluginSource,
  probeMcpServer,
  readRulesDocument,
  resolveBotMcpServers,
  resolveSecretPlaceholders,
  updateGitPlugin,
  writeRulesDocument,
  type GitCommandRunner,
  type HookRunOutcome,
  type SecretStore,
} from '@singularity/plugins';
import type { StorageProvider } from '@singularity/storage';

export class CapabilityReviewRequiredError extends Error {
  public readonly status = 428;
  public readonly code = 'CAPABILITY_REVIEW_REQUIRED';

  constructor(public readonly review: CapabilityReview) {
    super(
      `Plugin "${review.name}" defines executable capabilities and requires explicit approval before installation.`,
    );
    this.name = 'CapabilityReviewRequiredError';
  }
}

export interface PluginManagerOptions {
  storage: StorageProvider;
  appInternalRoot: string;
  secretStore?: SecretStore;
  secretStoreBackend?: 'auto' | 'keychain' | 'encrypted_file' | 'memory';
  onInvalidateSessions?: (botId?: string) => Promise<void>;
  gitRunner?: GitCommandRunner;
  fetchImpl?: typeof fetch;
}

export class PluginManager {
  private readonly pluginsDir: string;
  private readonly explicitSecretStore?: SecretStore;
  private readonly secretStoresByWorkspace = new Map<string, SecretStore>();
  private readonly redactor = new SecretRedactor();
  private readonly hookRunner = new HookRunner();
  private readonly hooksLoadedWorkspaces = new Set<string>();
  private readonly watcher: LocalPluginWatcher;
  private readonly localPluginMeta = new Map<string, { workspaceId: string; recordId: string }>();

  constructor(private readonly options: PluginManagerOptions) {
    this.pluginsDir = path.join(options.appInternalRoot, 'plugins');
    this.explicitSecretStore = options.secretStore;
    this.watcher = new LocalPluginWatcher((pluginKey) => this.handleLocalPluginChanged(pluginKey));
  }

  public getRedactor(): SecretRedactor {
    return this.redactor;
  }

  public redactText(text: string): string {
    return this.redactor.redact(text);
  }

  public redactUnknown<T>(value: T): T {
    return this.redactor.redactUnknown(value);
  }

  public getSecretStore(workspaceId: string): SecretStore {
    if (this.explicitSecretStore) {
      return this.explicitSecretStore;
    }
    let store = this.secretStoresByWorkspace.get(workspaceId);
    if (!store) {
      store = createSecretStore({
        workspaceId,
        appInternalRoot: this.options.appInternalRoot,
        backend: this.options.secretStoreBackend,
      });
      this.secretStoresByWorkspace.set(workspaceId, store);
    }
    return store;
  }

  public async initialize(workspaceId: string): Promise<void> {
    await this.refreshHooks(workspaceId);
    const plugins = await this.options.storage.repos.plugins.listPlugins(workspaceId);
    for (const plugin of plugins) {
      if (plugin.sourceKind === 'local' && plugin.enabled) {
        this.watchLocalPlugin(plugin);
      }
    }
  }

  public close(): void {
    this.watcher.close();
    this.localPluginMeta.clear();
  }

  private watchLocalPlugin(plugin: PluginRecord): void {
    const key = `${plugin.workspaceId}:${plugin.id}`;
    this.localPluginMeta.set(key, { workspaceId: plugin.workspaceId, recordId: plugin.id });
    this.watcher.watch(key, plugin.installPath);
  }

  private unwatchLocalPlugin(workspaceId: string, recordId: string): void {
    const key = `${workspaceId}:${recordId}`;
    this.localPluginMeta.delete(key);
    this.watcher.unwatch(key);
  }

  private async handleLocalPluginChanged(pluginKey: string): Promise<void> {
    const meta = this.localPluginMeta.get(pluginKey);
    if (!meta) return;
    const existing = await this.options.storage.repos.plugins.getPluginById(meta.recordId);
    if (!existing || !existing.enabled || existing.sourceKind !== 'local') {
      return;
    }
    try {
      const bundle = await loadPluginFromDirectory(existing.installPath);
      const updated: PluginRecord = {
        ...existing,
        version: bundle.manifest.version,
        manifest: bundle.manifest,
      };
      await this.options.storage.repos.plugins.upsertPlugin(updated);
      await this.syncPluginMcpServers(meta.workspaceId, updated);
      await this.refreshHooks(meta.workspaceId);
      await this.invalidateSessions();
    } catch {
      // Ignore transient parse errors during active local file saves
    }
  }

  private async invalidateSessions(botId?: string): Promise<void> {
    if (this.options.onInvalidateSessions) {
      await this.options.onInvalidateSessions(botId);
    }
  }

  private async appendAudit(
    workspaceId: string,
    actor: ActorRef,
    action: string,
    targetType: string,
    targetId: string,
    detail: Record<string, unknown> = {},
  ): Promise<void> {
    await this.options.storage.repos.auditLogs.append({
      id: `audit_${crypto.randomUUID()}`,
      workspaceId,
      actor,
      action,
      targetType,
      targetId,
      detail,
      createdAt: new Date().toISOString(),
    });
  }

  // ---------------------------------------------------------------------------
  // Plugins lifecycle
  // ---------------------------------------------------------------------------

  public async listPlugins(workspaceId: string): Promise<PluginRecord[]> {
    return this.options.storage.repos.plugins.listPlugins(workspaceId);
  }

  public async fetchCatalog(sourceUri: string): Promise<PluginCatalog> {
    return loadPluginCatalog(sourceUri, { fetchImpl: this.options.fetchImpl });
  }

  public async previewPlugin(
    workspaceId: string,
    input: PluginPreviewInput,
  ): Promise<CapabilityReview> {
    const secretStore = this.getSecretStore(workspaceId);
    const { review } = await previewPluginSource({
      sourceKind: input.sourceKind,
      sourceUri: input.sourceUri,
      pluginId: input.pluginId,
      ref: input.ref,
      secretStore,
      gitRunner: this.options.gitRunner,
      fetchImpl: this.options.fetchImpl,
    });
    return review;
  }

  public async installPlugin(
    workspaceId: string,
    input: InstallPluginInput,
    actor: ActorRef,
  ): Promise<{ plugin: PluginRecord; review: CapabilityReview }> {
    const secretStore = this.getSecretStore(workspaceId);

    // Pre-check capability review before persisting or cloning permanently
    const preview = await previewPluginSource({
      sourceKind: input.sourceKind,
      sourceUri: input.sourceUri,
      pluginId: input.pluginId,
      ref: input.ref,
      secretStore,
      gitRunner: this.options.gitRunner,
      fetchImpl: this.options.fetchImpl,
    });

    if (preview.review.requiresReview && input.approvedCapabilities !== true) {
      throw new CapabilityReviewRequiredError(preview.review);
    }

    const installed = await installPluginSource({
      sourceKind: input.sourceKind,
      sourceUri: input.sourceUri,
      pluginId: input.pluginId,
      ref: input.ref,
      pluginsDir: this.pluginsDir,
      secretStore,
      gitRunner: this.options.gitRunner,
      fetchImpl: this.options.fetchImpl,
    });

    const existing = await this.options.storage.repos.plugins.getPluginByPluginId(
      workspaceId,
      installed.bundle.manifest.id,
    );
    const now = new Date().toISOString();
    const record: PluginRecord = {
      id: existing?.id ?? `plg_${crypto.randomUUID()}`,
      workspaceId,
      pluginId: installed.bundle.manifest.id,
      sourceKind: input.sourceKind,
      sourceUri: input.sourceUri,
      version: installed.bundle.manifest.version,
      enabled: input.enabled ?? existing?.enabled ?? true,
      manifest: installed.bundle.manifest,
      installPath: installed.installPath,
      installedAt: existing?.installedAt ?? now,
    };

    const saved = await this.options.storage.repos.plugins.upsertPlugin(record);
    await this.syncPluginMcpServers(workspaceId, saved);
    await this.refreshHooks(workspaceId);

    if (saved.sourceKind === 'local' && saved.enabled) {
      this.watchLocalPlugin(saved);
    } else {
      this.unwatchLocalPlugin(workspaceId, saved.id);
    }

    await this.appendAudit(workspaceId, actor, 'plugin.installed', 'plugin', saved.id, {
      pluginId: saved.pluginId,
      version: saved.version,
      sourceKind: saved.sourceKind,
      format: installed.review.format,
      requiresReview: installed.review.requiresReview,
    });

    await this.invalidateSessions();
    return { plugin: saved, review: installed.review };
  }

  public async updatePluginEnabled(
    workspaceId: string,
    id: string,
    enabled: boolean,
    actor: ActorRef,
  ): Promise<PluginRecord | null> {
    const existing = await this.options.storage.repos.plugins.getPluginById(id);
    if (!existing || existing.workspaceId !== workspaceId) {
      return null;
    }

    const saved = await this.options.storage.repos.plugins.upsertPlugin({
      ...existing,
      enabled,
    });

    if (saved.sourceKind === 'local' && saved.enabled) {
      this.watchLocalPlugin(saved);
    } else {
      this.unwatchLocalPlugin(workspaceId, saved.id);
    }

    await this.refreshHooks(workspaceId);
    await this.appendAudit(workspaceId, actor, 'plugin.updated', 'plugin', saved.id, {
      pluginId: saved.pluginId,
      enabled: saved.enabled,
    });
    await this.invalidateSessions();
    return saved;
  }

  public async updateInstalledPlugin(
    workspaceId: string,
    id: string,
    actor: ActorRef,
  ): Promise<{ plugin: PluginRecord; review: CapabilityReview } | null> {
    const existing = await this.options.storage.repos.plugins.getPluginById(id);
    if (!existing || existing.workspaceId !== workspaceId) {
      return null;
    }

    const secretStore = this.getSecretStore(workspaceId);
    const isManagedGitDir =
      existing.sourceKind === 'git' ||
      (existing.sourceKind === 'catalog' &&
        path.resolve(existing.installPath).startsWith(path.resolve(this.pluginsDir)));

    const bundle = isManagedGitDir
      ? await updateGitPlugin({
          installPath: existing.installPath,
          gitRunner: this.options.gitRunner,
        })
      : await loadPluginFromDirectory(existing.installPath);

    const review = await buildCapabilityReview({
      bundle,
      sourceKind: existing.sourceKind,
      sourceUri: existing.sourceUri,
      secretStore,
    });

    const saved = await this.options.storage.repos.plugins.upsertPlugin({
      ...existing,
      version: bundle.manifest.version,
      manifest: bundle.manifest,
    });

    await this.syncPluginMcpServers(workspaceId, saved);
    await this.refreshHooks(workspaceId);
    await this.appendAudit(workspaceId, actor, 'plugin.reloaded', 'plugin', saved.id, {
      pluginId: saved.pluginId,
      version: saved.version,
    });
    await this.invalidateSessions();
    return { plugin: saved, review };
  }

  public async uninstallPlugin(
    workspaceId: string,
    id: string,
    actor: ActorRef,
  ): Promise<boolean> {
    const existing = await this.options.storage.repos.plugins.getPluginById(id);
    if (!existing || existing.workspaceId !== workspaceId) {
      return false;
    }

    this.unwatchLocalPlugin(workspaceId, existing.id);
    await this.options.storage.repos.plugins.deleteMcpServersByPluginId(
      workspaceId,
      existing.pluginId,
    );
    await this.options.storage.repos.plugins.deletePlugin(existing.id);

    await cleanupInstalledPluginFiles({
      pluginsDir: this.pluginsDir,
      pluginId: existing.pluginId,
      installPath: existing.installPath,
      sourceKind: existing.sourceKind,
    });

    await this.refreshHooks(workspaceId);
    await this.appendAudit(workspaceId, actor, 'plugin.uninstalled', 'plugin', existing.id, {
      pluginId: existing.pluginId,
    });
    await this.invalidateSessions();
    return true;
  }

  private async syncPluginMcpServers(
    workspaceId: string,
    plugin: PluginRecord,
  ): Promise<void> {
    const existingServers = (
      await this.options.storage.repos.plugins.listMcpServers(workspaceId)
    ).filter((s) => s.pluginId === plugin.pluginId);
    const existingByConfigId = new Map(existingServers.map((s) => [s.config.id, s]));
    const nextConfigIds = new Set<string>();
    const now = new Date().toISOString();

    for (const cfg of plugin.manifest.contributes.mcpServers) {
      nextConfigIds.add(cfg.id);
      const prev = existingByConfigId.get(cfg.id);
      await this.options.storage.repos.plugins.upsertMcpServer({
        id: prev?.id ?? `mcp_${crypto.randomUUID()}`,
        workspaceId,
        pluginId: plugin.pluginId,
        name: cfg.name ?? `${plugin.manifest.name}: ${cfg.id}`,
        config: cfg,
        enabled: prev?.enabled ?? true,
        lastHealth: prev?.lastHealth ?? null,
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
      });
    }

    for (const old of existingServers) {
      if (!nextConfigIds.has(old.config.id)) {
        await this.options.storage.repos.plugins.deleteMcpServer(old.id);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // MCP Servers
  // ---------------------------------------------------------------------------

  public async listMcpServers(workspaceId: string): Promise<McpServerRecord[]> {
    return this.options.storage.repos.plugins.listMcpServers(workspaceId);
  }

  public async createMcpServer(
    workspaceId: string,
    input: CreateMcpServerInput,
    actor: ActorRef,
  ): Promise<McpServerRecord> {
    const now = new Date().toISOString();
    const record: McpServerRecord = {
      id: `mcp_${crypto.randomUUID()}`,
      workspaceId,
      pluginId: null,
      name: input.name,
      config: input.config,
      enabled: input.enabled ?? true,
      lastHealth: null,
      createdAt: now,
      updatedAt: now,
    };
    const saved = await this.options.storage.repos.plugins.upsertMcpServer(record);
    await this.appendAudit(workspaceId, actor, 'mcp_server.created', 'mcp_server', saved.id, {
      name: saved.name,
      transport: saved.config.transport,
    });
    await this.invalidateSessions();
    return saved;
  }

  public async importMcpJson(
    workspaceId: string,
    input: ImportMcpJsonInput,
    actor: ActorRef,
  ): Promise<McpServerRecord[]> {
    const configs = parseMcpJsonSnippet(input);
    const existing = await this.options.storage.repos.plugins.listMcpServers(workspaceId);
    const standaloneByConfigId = new Map(
      existing.filter((s) => s.pluginId === null).map((s) => [s.config.id, s]),
    );
    const now = new Date().toISOString();
    const imported: McpServerRecord[] = [];

    for (const config of configs) {
      const prev = standaloneByConfigId.get(config.id);
      const saved = await this.options.storage.repos.plugins.upsertMcpServer({
        id: prev?.id ?? `mcp_${crypto.randomUUID()}`,
        workspaceId,
        pluginId: null,
        name: config.name ?? config.id,
        config,
        enabled: prev?.enabled ?? true,
        lastHealth: prev?.lastHealth ?? null,
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
      });
      imported.push(saved);
    }

    await this.appendAudit(workspaceId, actor, 'mcp_server.imported', 'mcp_server', workspaceId, {
      count: imported.length,
      ids: imported.map((s) => s.config.id),
    });
    await this.invalidateSessions();
    return imported;
  }

  public async updateMcpServer(
    workspaceId: string,
    id: string,
    input: UpdateMcpServerInput,
    actor: ActorRef,
  ): Promise<McpServerRecord | null> {
    const existing = await this.options.storage.repos.plugins.getMcpServerById(id);
    if (!existing || existing.workspaceId !== workspaceId) {
      return null;
    }

    const saved = await this.options.storage.repos.plugins.upsertMcpServer({
      ...existing,
      name: input.name ?? existing.name,
      config: input.config ?? existing.config,
      enabled: input.enabled ?? existing.enabled,
      updatedAt: new Date().toISOString(),
    });

    await this.appendAudit(workspaceId, actor, 'mcp_server.updated', 'mcp_server', saved.id, {
      name: saved.name,
      enabled: saved.enabled,
    });
    await this.invalidateSessions();
    return saved;
  }

  public async deleteMcpServer(
    workspaceId: string,
    id: string,
    actor: ActorRef,
  ): Promise<'deleted' | 'not_found' | 'owned_by_plugin'> {
    const existing = await this.options.storage.repos.plugins.getMcpServerById(id);
    if (!existing || existing.workspaceId !== workspaceId) {
      return 'not_found';
    }
    if (existing.pluginId) {
      return 'owned_by_plugin';
    }

    await this.options.storage.repos.plugins.deleteMcpServer(existing.id);
    await this.appendAudit(workspaceId, actor, 'mcp_server.deleted', 'mcp_server', existing.id, {
      name: existing.name,
    });
    await this.invalidateSessions();
    return 'deleted';
  }

  public async testMcpServer(
    workspaceId: string,
    id: string,
    actor: ActorRef,
  ): Promise<{ mcpServer: McpServerRecord; health: McpHealthResult } | null> {
    const existing = await this.options.storage.repos.plugins.getMcpServerById(id);
    if (!existing || existing.workspaceId !== workspaceId) {
      return null;
    }

    const secretStore = this.getSecretStore(workspaceId);
    const health = await probeMcpServer(existing.config, secretStore, {
      redactor: this.redactor,
      fetchImpl: this.options.fetchImpl,
    });

    const saved = await this.options.storage.repos.plugins.upsertMcpServer({
      ...existing,
      lastHealth: health,
      updatedAt: new Date().toISOString(),
    });

    await this.appendAudit(workspaceId, actor, 'mcp_server.tested', 'mcp_server', saved.id, {
      ok: health.ok,
      latencyMs: health.latencyMs,
      toolCount: health.toolCount,
    });

    return { mcpServer: saved, health };
  }

  public async resolveMcpServersForBot(
    workspaceId: string,
    bot: Bot,
    supportsMcpHttp: boolean,
  ): Promise<McpServerConfig[]> {
    const [servers, plugins] = await Promise.all([
      this.options.storage.repos.plugins.listMcpServers(workspaceId),
      this.options.storage.repos.plugins.listPlugins(workspaceId),
    ]);
    const secretStore = this.getSecretStore(workspaceId);
    const resolved = await resolveBotMcpServers({
      servers,
      plugins,
      bot,
      secretStore,
      redactor: this.redactor,
      supportsMcpHttp,
    });
    return resolved.mcpServers;
  }

  // ---------------------------------------------------------------------------
  // Skills & AGENTS.md Rules
  // ---------------------------------------------------------------------------

  public async listSkills(
    workspaceId: string,
    opts?: { botId?: string; includeShadowed?: boolean },
  ): Promise<DiscoveredSkill[]> {
    const ws =
      (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
      (await this.options.storage.repos.workspaces.getDefault());
    if (!ws?.rootPath) {
      return [];
    }

    let bot: Bot | null = null;
    if (opts?.botId) {
      bot = await this.options.storage.repos.bots.getById(opts.botId);
      if (bot && bot.workspaceId !== workspaceId) {
        bot = null;
      }
    }

    const plugins = await this.options.storage.repos.plugins.listPlugins(workspaceId);
    return discoverSkills({
      workspaceRoot: ws.rootPath,
      bot: bot
        ? { id: bot.id, slug: bot.slug, skillOverrides: bot.skillOverrides }
        : undefined,
      plugins,
      includeShadowed: opts?.includeShadowed,
    });
  }

  public async getRules(
    workspaceId: string,
    opts?: { botId?: string },
  ): Promise<RulesDocument | null> {
    const ws =
      (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
      (await this.options.storage.repos.workspaces.getDefault());
    if (!ws?.rootPath) {
      return null;
    }

    if (opts?.botId) {
      const bot = await this.options.storage.repos.bots.getById(opts.botId);
      if (!bot || bot.workspaceId !== workspaceId) {
        return null;
      }
      return readRulesDocument({
        workspaceRoot: ws.rootPath,
        scope: 'bot',
        botId: bot.id,
        botSlug: bot.slug,
      });
    }

    return readRulesDocument({
      workspaceRoot: ws.rootPath,
      scope: 'workspace',
    });
  }

  public async updateRules(
    workspaceId: string,
    input: UpdateRulesDocumentInput,
    actor: ActorRef,
  ): Promise<RulesDocument | null> {
    const ws =
      (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
      (await this.options.storage.repos.workspaces.getDefault());
    if (!ws?.rootPath) {
      return null;
    }

    let doc: RulesDocument;
    if (input.scope === 'bot') {
      if (!input.botId) {
        throw new Error('botId is required when updating bot rules');
      }
      const bot = await this.options.storage.repos.bots.getById(input.botId);
      if (!bot || bot.workspaceId !== workspaceId) {
        return null;
      }
      doc = await writeRulesDocument({
        workspaceRoot: ws.rootPath,
        scope: 'bot',
        botId: bot.id,
        botSlug: bot.slug,
        content: input.content,
      });
    } else {
      doc = await writeRulesDocument({
        workspaceRoot: ws.rootPath,
        scope: 'workspace',
        content: input.content,
      });
    }

    await this.appendAudit(
      workspaceId,
      actor,
      'rules.updated',
      input.scope === 'bot' ? 'bot' : 'workspace',
      input.botId ?? workspaceId,
      { scope: input.scope, path: doc.path },
    );
    await this.invalidateSessions(input.scope === 'bot' ? input.botId : undefined);
    return doc;
  }

  // ---------------------------------------------------------------------------
  // Secrets (metadata ONLY — NEVER returns raw values!)
  // ---------------------------------------------------------------------------

  public async listSecretsMetadata(workspaceId: string): Promise<SecretMetadata[]> {
    const secretStore = this.getSecretStore(workspaceId);
    const [storedRefs, plugins, mcpServers, profiles] = await Promise.all([
      secretStore.listRefs ? secretStore.listRefs() : Promise.resolve([]),
      this.options.storage.repos.plugins.listPlugins(workspaceId),
      this.options.storage.repos.plugins.listMcpServers(workspaceId),
      this.options.storage.repos.providerProfiles.list(workspaceId),
    ]);

    const usagesByRef = new Map<string, SecretUsage[]>();
    const addUsage = (ref: string, usage?: SecretUsage) => {
      const list = usagesByRef.get(ref) ?? [];
      if (
        usage &&
        !list.some((u) => u.kind === usage.kind && u.id === usage.id)
      ) {
        list.push(usage);
      }
      usagesByRef.set(ref, list);
    };

    for (const ref of storedRefs) {
      addUsage(ref);
    }

    for (const plugin of plugins) {
      for (const decl of plugin.manifest.secrets) {
        addUsage(decl.key, { kind: 'plugin', id: plugin.id, name: plugin.manifest.name });
      }
      for (const ref of extractSecretRefs(plugin.manifest.contributes.mcpServers)) {
        addUsage(ref, { kind: 'plugin', id: plugin.id, name: plugin.manifest.name });
      }
    }

    for (const server of mcpServers) {
      for (const ref of extractSecretRefs(server.config)) {
        addUsage(ref, { kind: 'mcp', id: server.id, name: server.name });
      }
    }

    for (const profile of profiles) {
      for (const rawRef of Object.values(profile.envSecretRefs)) {
        const extracted = extractSecretRefs(rawRef);
        const refs = extracted.length > 0 ? extracted : [rawRef];
        for (const ref of refs) {
          if (ref.trim()) {
            addUsage(ref.trim(), { kind: 'provider', id: profile.id, name: profile.name });
          }
        }
      }
    }

    const sortedRefs = Array.from(usagesByRef.keys()).sort();
    const metadata: SecretMetadata[] = await Promise.all(
      sortedRefs.map(async (ref) => {
        const hasValue = await secretStore.has(ref);
        const updatedAt =
          hasValue && secretStore.getUpdatedAt
            ? await secretStore.getUpdatedAt(ref)
            : null;
        return {
          ref,
          hasValue,
          updatedAt,
          usedBy: usagesByRef.get(ref) ?? [],
        };
      }),
    );

    return metadata;
  }

  public async putSecret(
    workspaceId: string,
    rawRef: string,
    value: string,
    actor: ActorRef,
  ): Promise<SecretMetadata> {
    const ref = assertValidSecretRef(rawRef);
    const secretStore = this.getSecretStore(workspaceId);
    await secretStore.set(ref, value);
    this.redactor.register(value);

    // Audit strictly the ref name — NEVER log the secret value
    await this.appendAudit(workspaceId, actor, 'secret.set', 'secret', ref, {
      ref,
    });
    await this.invalidateSessions();

    const all = await this.listSecretsMetadata(workspaceId);
    const found = all.find((item) => item.ref === ref);
    return (
      found ?? {
        ref,
        hasValue: true,
        updatedAt: new Date().toISOString(),
        usedBy: [],
      }
    );
  }

  public async deleteSecret(
    workspaceId: string,
    rawRef: string,
    actor: ActorRef,
  ): Promise<void> {
    const ref = assertValidSecretRef(rawRef);
    const secretStore = this.getSecretStore(workspaceId);
    await secretStore.delete(ref);
    await this.appendAudit(workspaceId, actor, 'secret.deleted', 'secret', ref, {
      ref,
    });
    await this.invalidateSessions();
  }

  /**
   * Resolves ProviderProfile `envSecretRefs` (`ENV_VAR -> secretRef` or `${secret:KEY}`)
   * strictly for the provider runtime env. Values are registered in `SecretRedactor`.
   */
  public async resolveProviderProfileEnv(
    workspaceId: string,
    profile: ProviderProfile,
  ): Promise<Record<string, string>> {
    const entries = Object.entries(profile.envSecretRefs);
    if (entries.length === 0) {
      return {};
    }
    const secretStore = this.getSecretStore(workspaceId);
    const resolvedEnv: Record<string, string> = {};

    for (const [envKey, rawRef] of entries) {
      if (rawRef.includes('${secret:')) {
        const res = await resolveSecretPlaceholders(rawRef, secretStore, {
          redactor: this.redactor,
        });
        if (res.missingRefs.length === 0) {
          resolvedEnv[envKey] = res.resolved;
        }
      } else {
        const val = await secretStore.get(rawRef);
        if (val !== null) {
          this.redactor.register(val);
          resolvedEnv[envKey] = val;
        }
      }
    }

    return resolvedEnv;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle Hooks
  // ---------------------------------------------------------------------------

  public async refreshHooks(workspaceId: string): Promise<void> {
    const plugins = await this.options.storage.repos.plugins.listPlugins(workspaceId);
    this.hookRunner.setHooks(collectRegisteredHooks(plugins));
    this.hooksLoadedWorkspaces.add(workspaceId);
  }

  public async runHooks(
    workspaceId: string,
    event: HookEvent,
    payload: Record<string, unknown>,
    opts?: { target?: string },
  ): Promise<HookRunOutcome> {
    if (!this.hooksLoadedWorkspaces.has(workspaceId)) {
      await this.refreshHooks(workspaceId);
    }
    return this.hookRunner.run(event, payload, opts);
  }
}
