<script lang="ts">
  import {
    Brain,
    Check,
    Copy,
    FolderOpen,
    Plus,
    RefreshCw,
    RotateCcw,
    Trash2,
    X,
  } from '@lucide/svelte';
  import type { ProviderProfile, UpdateProviderProfileInput } from '@singularity/contracts';
  import type { AuthFlowInfo, DetectedDriver } from '$lib/api/types';
  import {
    buildChildDefaultModelUpdatePatch,
    buildDefaultModelUpdatePatch,
    buildModelCatalogOptions,
    buildReasoningCatalogOptions,
    findSelectedCatalogOption,
    resolveChildReasoningState,
    resolveDefaultReasoningState,
    type CatalogComboboxOption,
  } from '$lib/provider-catalog-options';
  import {
    addProviderDir,
    getEffectiveProviderDirs,
    parseProviderDirsInput,
    removeProviderDir,
  } from '$lib/provider-dirs';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import CatalogCombobox from '$lib/components/ui/CatalogCombobox.svelte';
  import ModelIcon from '$lib/components/ui/ModelIcon.svelte';

  let scanning = $state(false);
  let connectingDriverId = $state<string | null>(null);
  let testingIds = $state<Record<string, boolean>>({});
  let testErrors = $state<Record<string, string>>({});
  let authHints = $state<Record<string, AuthFlowInfo>>({});
  let copiedId = $state<string | null>(null);
  let actionError = $state<string | null>(null);

  let configuredDriverIds = $derived(new Set(workspaceStore.profiles.map((p) => p.driverId)));
  let availableDrivers = $derived(
    workspaceStore.drivers.filter((d) => d.id !== 'custom-acp' && !configuredDriverIds.has(d.id)),
  );

  let showCustomForm = $state(false);
  let customName = $state('Custom ACP');
  let customCommand = $state('');
  let customArgs = $state('');
  let customProviderDirs = $state('');
  let addingCustom = $state(false);
  let dirDrafts = $state<Record<string, string>>({});
  let dirErrors = $state<Record<string, string>>({});
  let savingDirIds = $state<Record<string, boolean>>({});

  let driversById = $derived(new Map(workspaceStore.drivers.map((d) => [d.id, d])));

  $effect(() => {
    if (workspaceStore.profiles.length > 0) {
      void workspaceStore.ensureModelsProbed();
    }
  });

  function handleCatalogDropdownOpen(profile: ProviderProfile): void {
    if ((profile.modelCatalog?.models.length ?? 0) === 0 && !profile.modelCatalog?.probedAt) {
      void workspaceStore.ensureModelsProbed();
    }
  }

  async function updateProfileField(
    profileId: string,
    patch: UpdateProviderProfileInput,
  ): Promise<void> {
    actionError = null;
    try {
      await workspaceStore.updateProfile(profileId, patch);
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to update Provider Profile';
    }
  }

  async function rescan(): Promise<void> {
    scanning = true;
    actionError = null;
    try {
      await workspaceStore.refreshDrivers();
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to scan Drivers';
    } finally {
      scanning = false;
    }
  }

  async function connectDriver(driver: DetectedDriver): Promise<void> {
    if (connectingDriverId || configuredDriverIds.has(driver.id)) return;
    connectingDriverId = driver.id;
    actionError = null;
    try {
      const profile = await workspaceStore.createProfile({
        driverId: driver.id,
        name: driver.displayName,
      });
      await testProfile(profile.id);
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to add Provider Profile';
    } finally {
      connectingDriverId = null;
    }
  }

  async function refreshAllModels(): Promise<void> {
    actionError = null;
    try {
      await workspaceStore.refreshProviderModels();
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to refresh models';
    }
  }

  async function addCustomProfile(): Promise<void> {
    const cmd = customCommand.trim();
    if (!cmd) {
      actionError = 'Enter a command for the custom ACP Driver.';
      return;
    }
    actionError = null;
    addingCustom = true;
    try {
      const args = customArgs
        .trim()
        .split(/\s+/)
        .filter((s) => s.length > 0);
      const parsedDirs = parseProviderDirsInput(customProviderDirs);
      const profile = await workspaceStore.createProfile({
        driverId: 'custom-acp',
        name: customName.trim() || 'Custom ACP',
        commandOverride: cmd,
        args,
        ...(parsedDirs.length > 0 ? { providerDirs: parsedDirs } : {}),
      });
      showCustomForm = false;
      customCommand = '';
      customArgs = '';
      customProviderDirs = '';
      await testProfile(profile.id);
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to add custom profile';
    } finally {
      addingCustom = false;
    }
  }

  async function testProfile(id: string): Promise<void> {
    testingIds = { ...testingIds, [id]: true };
    const nextErr = { ...testErrors };
    delete nextErr[id];
    testErrors = nextErr;
    try {
      const res = await workspaceStore.testProfile(id);
      if (!res.ok && res.error) {
        testErrors = { ...testErrors, [id]: res.error };
      }
      if (res.profile?.authStatus === 'needs_login') {
        const auth = await workspaceStore.startProviderAuth(id).catch(() => null);
        if (auth) {
          authHints = { ...authHints, [id]: auth.authFlow };
        }
      } else {
        const nextHints = { ...authHints };
        delete nextHints[id];
        authHints = nextHints;
      }
    } catch (err) {
      testErrors = {
        ...testErrors,
        [id]: err instanceof Error ? err.message : 'Test failed',
      };
    } finally {
      const next = { ...testingIds };
      delete next[id];
      testingIds = next;
    }
  }

  async function saveProviderDirs(
    profileId: string,
    nextDirs: string[] | null,
    clearDraft = false,
  ): Promise<void> {
    savingDirIds = { ...savingDirIds, [profileId]: true };
    const clearedErrors = { ...dirErrors };
    delete clearedErrors[profileId];
    dirErrors = clearedErrors;
    try {
      await workspaceStore.updateProfile(profileId, { providerDirs: nextDirs });
      if (clearDraft) {
        dirDrafts = { ...dirDrafts, [profileId]: '' };
      }
    } catch (err) {
      dirErrors = {
        ...dirErrors,
        [profileId]: err instanceof Error ? err.message : 'Failed to update provider directories',
      };
    } finally {
      const nextSaving = { ...savingDirIds };
      delete nextSaving[profileId];
      savingDirIds = nextSaving;
    }
  }

  async function handleAddProviderDir(
    profile: ProviderProfile,
    currentDirs: string[],
  ): Promise<void> {
    const raw = (dirDrafts[profile.id] ?? '').trim();
    if (!raw) return;
    const { next, added } = addProviderDir(currentDirs, raw);
    if (!added) {
      dirDrafts = { ...dirDrafts, [profile.id]: '' };
      return;
    }
    await saveProviderDirs(profile.id, next, true);
  }

  async function removeProfile(id: string): Promise<void> {
    actionError = null;
    try {
      await workspaceStore.deleteProfile(id);
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Unable to delete Provider Profile';
    }
  }

  function formatAuthCommand(flow: AuthFlowInfo): string {
    if (flow.command) {
      return [flow.command, ...(flow.args ?? [])].join(' ');
    }
    return flow.methodId ? `ACP authenticate (${flow.methodId})` : 'Authenticate via CLI';
  }

  async function copyCommand(id: string, text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      copiedId = id;
      setTimeout(() => {
        if (copiedId === id) copiedId = null;
      }, 1500);
    } catch {
      // Clipboard unavailable
    }
  }
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col">
  <header
    class="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2.5 px-6 pt-5 pb-3"
  >
    <h2
      id="providers-modal-title"
      class="min-w-0 truncate text-[18px] font-semibold tracking-tight"
    >
      Providers &amp; Drivers
    </h2>
    <div class="flex shrink-0 flex-wrap items-center gap-2">
      {#if workspaceStore.profiles.length > 0}
        <Button
          variant="outline"
          size="sm"
          disabled={workspaceStore.refreshingModels}
          onclick={refreshAllModels}
        >
          <RefreshCw class="h-3.5 w-3.5 {workspaceStore.refreshingModels ? 'animate-spin' : ''}" />
          {workspaceStore.refreshingModels ? 'Refreshing Models...' : 'Refresh Models'}
        </Button>
      {/if}
      <Button variant="outline" size="sm" onclick={() => (showCustomForm = !showCustomForm)}>
        <Plus class="h-3.5 w-3.5" />
        Custom ACP
      </Button>
      <Button variant="secondary" size="sm" disabled={scanning} onclick={rescan}>
        <RefreshCw class="h-3.5 w-3.5 {scanning ? 'animate-spin' : ''}" />
        Rescan CLIs
      </Button>
      <button
        type="button"
        onclick={() => uiStore.closeWorkbenchModal()}
        aria-label="Close"
        class="btn btn-ghost btn-sm btn-circle text-base-content/55 hover:text-base-content"
      >
        <X class="h-4 w-4" />
      </button>
    </div>
  </header>

  <div class="min-h-0 flex-1 overflow-y-auto px-6 py-4">
    <div class="mx-auto max-w-3xl space-y-6">
      {#if actionError || workspaceStore.modelRefreshError}
        <div class="alert alert-error alert-soft rounded-2xl py-2.5 text-[12px]">
          <span>{actionError ?? workspaceStore.modelRefreshError}</span>
        </div>
      {/if}

      {#if showCustomForm}
        <div
          class="floating-panel space-y-3.5 rounded-2xl border border-primary/25 bg-base-200/90 p-5"
        >
          <div class="text-[13px] font-semibold">Add Custom ACP Provider Profile</div>
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label class="block text-[11px] text-base-content/55" for="prov-custom-name">
                Profile Name
              </label>
              <input
                id="prov-custom-name"
                type="text"
                bind:value={customName}
                class="input input-sm mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
              />
            </div>
            <div>
              <label class="block text-[11px] text-base-content/55" for="prov-custom-cmd">
                Command
              </label>
              <input
                id="prov-custom-cmd"
                type="text"
                placeholder="e.g. agy or /path/to/acp-driver"
                bind:value={customCommand}
                class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
              />
            </div>
          </div>
          <div>
            <label class="block text-[11px] text-base-content/55" for="prov-custom-args">
              Arguments (space-separated)
            </label>
            <input
              id="prov-custom-args"
              type="text"
              placeholder="acp --stdio"
              bind:value={customArgs}
              class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
            />
          </div>
          <div>
            <label class="block text-[11px] text-base-content/55" for="prov-custom-dirs">
              Provider directories (optional, comma-separated read/write paths)
            </label>
            <input
              id="prov-custom-dirs"
              type="text"
              placeholder="~/.my-provider, /opt/my-provider"
              bind:value={customProviderDirs}
              class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
            />
          </div>
          <div class="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onclick={() => (showCustomForm = false)}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" disabled={addingCustom} onclick={addCustomProfile}>
              {addingCustom ? 'Adding...' : 'Add & Test'}
            </Button>
          </div>
        </div>
      {/if}

      <section class="space-y-3">
        <div class="px-1 text-[11px] font-semibold tracking-wider text-base-content/45 uppercase">
          Configured Provider Profiles
        </div>

        {#if workspaceStore.profiles.length === 0}
          <div class="rounded-2xl bg-base-200/60 p-5 text-[12px] text-base-content/55">
            No Provider Profiles configured yet.
          </div>
        {:else}
          {#each workspaceStore.profiles as profile (profile.id)}
            {@const driverInfo = driversById.get(profile.driverId) ?? null}
            {@const dirState = getEffectiveProviderDirs(profile, driverInfo)}
            {@const savingDirs = Boolean(savingDirIds[profile.id])}
            {@const inUse = workspaceStore.bots.some(
              (b) => b.defaultProviderProfileId === profile.id,
            )}
            {@const authFlow = authHints[profile.id]}
            {@const modelOptions = buildModelCatalogOptions(profile)}
            {@const defaultReasoningState = resolveDefaultReasoningState(profile)}
            {@const defaultReasoningOptions = buildReasoningCatalogOptions(defaultReasoningState)}
            {@const childReasoningState = resolveChildReasoningState(profile)}
            {@const childReasoningOptions = buildReasoningCatalogOptions(childReasoningState)}
            {@const currentCatalogModelOption = findSelectedCatalogOption(
              modelOptions,
              profile.modelCatalog?.currentModelId,
            )}
            {@const selectedDefaultModelOption = findSelectedCatalogOption(
              modelOptions,
              profile.defaultModel,
            )}
            {@const selectedChildModelOption = findSelectedCatalogOption(
              modelOptions,
              profile.childDefaultModel,
            )}
            {@const effectiveDefaultModelLabel =
              selectedDefaultModelOption?.label ??
              profile.defaultModel ??
              currentCatalogModelOption?.label ??
              null}
            {@const defaultReasoningDefaultOption = findSelectedCatalogOption(
              defaultReasoningOptions,
              defaultReasoningState.defaultLevelId,
            )}
            {@const childReasoningDefaultOption = findSelectedCatalogOption(
              childReasoningOptions,
              childReasoningState.defaultLevelId,
            )}
            {@const isCatalogLoading = Boolean(
              testingIds[profile.id] || workspaceStore.refreshingModels,
            )}
            {@const catalogProbed = Boolean(profile.modelCatalog?.probedAt)}
            {@const emptyModelsText = catalogProbed
              ? 'No models reported by this provider. Type a custom ID to set one.'
              : 'Catalog not probed yet. Type a custom ID or test to load models.'}
            {@const emptyReasoningText = catalogProbed
              ? 'No reasoning levels reported. Type a custom ID to set one.'
              : 'Catalog not probed yet. Type a custom ID or test to load options.'}
            <div class="rounded-2xl bg-base-200/75 p-4 ring-1 ring-base-content/6">
              <div class="flex flex-wrap items-center justify-between gap-3">
                <div class="min-w-0">
                  <div class="flex flex-wrap items-center gap-2">
                    <ModelIcon
                      driverId={profile.driverId}
                      profileName={profile.name}
                      class="h-4 w-4"
                    />
                    <span class="text-[14px] font-semibold text-base-content">{profile.name}</span>
                    <span class="font-mono-tabular text-[11px] text-base-content/45">
                      {profile.driverId}
                    </span>
                    {#if profile.authStatus === 'authenticated'}
                      <Badge tone="ok"><Check class="h-3 w-3" /> Verified</Badge>
                    {:else if profile.authStatus === 'needs_login'}
                      <Badge tone="warn">Needs login</Badge>
                    {:else if profile.authStatus === 'error'}
                      <Badge tone="err">Error</Badge>
                    {:else}
                      <Badge tone="neutral">Unknown</Badge>
                    {/if}
                  </div>
                  {#if profile.commandOverride}
                    <div class="font-mono-tabular mt-1 truncate text-[11px] text-base-content/45">
                      {profile.commandOverride}
                      {profile.args.join(' ')}
                    </div>
                  {/if}
                </div>

                <div class="flex shrink-0 items-center gap-1.5">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={Boolean(testingIds[profile.id])}
                    onclick={() => testProfile(profile.id)}
                  >
                    {testingIds[profile.id] ? 'Testing...' : 'Test Connection'}
                  </Button>
                  {#if !inUse}
                    <Button
                      variant="ghost"
                      size="sm"
                      circle={true}
                      onclick={() => removeProfile(profile.id)}
                      title="Delete Provider Profile"
                      aria-label="Delete Provider Profile"
                    >
                      <Trash2 class="h-3.5 w-3.5" />
                    </Button>
                  {/if}
                </div>
              </div>

              <div class="mt-2.5 flex flex-wrap gap-1.5">
                {#if profile.capabilities.supportsLoadSession}
                  <Badge tone="neutral">loadSession</Badge>
                {/if}
                {#if profile.capabilities.supportsSystemPrompt !== 'none'}
                  <Badge tone="neutral">
                    systemPrompt:{profile.capabilities.supportsSystemPrompt}
                  </Badge>
                {/if}
                {#if profile.capabilities.supportsMcpStdio}
                  <Badge tone="neutral">MCP stdio</Badge>
                {/if}
                {#if (profile.modelCatalog?.models.length ?? 0) > 0}
                  <Badge tone="accent">
                    {profile.modelCatalog!.models.length}
                    {profile.modelCatalog!.models.length === 1 ? 'model' : 'models'}
                  </Badge>
                {/if}
                {#if (profile.modelCatalog?.reasoningLevels.length ?? 0) > 0}
                  <Badge tone="accent">
                    {profile.modelCatalog?.reasoningLabel || 'Reasoning'}:
                    {profile.modelCatalog!.reasoningLevels.map((r) => r.name).join(' / ')}
                  </Badge>
                {/if}
              </div>

              {#if (profile.modelCatalog?.models.length ?? 0) > 0}
                <div class="mt-2.5 flex flex-wrap gap-1">
                  {#each profile.modelCatalog!.models.slice(0, 8) as m (m.id)}
                    <span
                      class="font-mono-tabular inline-flex items-center gap-1.5 rounded-lg bg-base-100/80 px-2 py-0.5 text-[10px] text-base-content/65 ring-1 ring-base-content/6"
                      title={m.description ?? m.id}
                    >
                      <ModelIcon
                        modelId={m.id}
                        modelName={m.name}
                        driverId={profile.driverId}
                        profileName={profile.name}
                        class="h-3 w-3"
                      />
                      <span>{m.name}</span>
                    </span>
                  {/each}
                  {#if profile.modelCatalog!.models.length > 8}
                    <span class="px-1.5 py-0.5 text-[10px] text-base-content/45">
                      +{profile.modelCatalog!.models.length - 8} more
                    </span>
                  {/if}
                </div>
              {/if}

              {#if authFlow}
                {@const cmdText = formatAuthCommand(authFlow)}
                <div
                  class="mt-3 flex items-center justify-between gap-2 rounded-xl bg-warning/10 px-3 py-2 text-[11px] ring-1 ring-warning/25"
                >
                  <span class="font-mono-tabular truncate">
                    Authenticate in terminal: <strong>{cmdText}</strong>
                  </span>
                  <button
                    type="button"
                    onclick={() => copyCommand(profile.id, cmdText)}
                    class="btn btn-ghost btn-xs rounded-full gap-1 px-2"
                  >
                    {#if copiedId === profile.id}
                      <Check class="h-3 w-3 text-success" />
                      Copied
                    {:else}
                      <Copy class="h-3 w-3" />
                      Copy
                    {/if}
                  </button>
                </div>
              {/if}

              <div class="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div class="min-w-0">
                  <label
                    for="prov-{profile.id}-default-model"
                    class="block text-[11px] text-base-content/60"
                  >
                    Default model
                  </label>
                  <CatalogCombobox
                    id="prov-{profile.id}-default-model"
                    value={profile.defaultModel}
                    options={modelOptions}
                    placeholder={currentCatalogModelOption
                      ? `Provider default (${currentCatalogModelOption.label})`
                      : 'Provider default'}
                    ariaLabel="{profile.name} default model"
                    defaultOptionLabel="Provider default"
                    defaultOptionDescription={currentCatalogModelOption
                      ? `Use ${currentCatalogModelOption.label}`
                      : "Use provider's default model"}
                    loading={isCatalogLoading}
                    emptyText={emptyModelsText}
                    refreshLabel={catalogProbed ? 'Refresh' : 'Test & load'}
                    onOpen={() => handleCatalogDropdownOpen(profile)}
                    onRefresh={() => void testProfile(profile.id)}
                    onSelect={(nextModel) =>
                      void updateProfileField(
                        profile.id,
                        buildDefaultModelUpdatePatch(profile, nextModel),
                      )}
                  >
                    {#snippet leadingIcon()}
                      <ModelIcon
                        modelId={profile.defaultModel ||
                          profile.modelCatalog?.currentModelId ||
                          null}
                        modelName={selectedDefaultModelOption?.label ??
                          currentCatalogModelOption?.label ??
                          null}
                        driverId={profile.driverId}
                        profileName={profile.name}
                        class="h-3.5 w-3.5"
                      />
                    {/snippet}
                    {#snippet defaultIcon()}
                      <ModelIcon
                        driverId={profile.driverId}
                        profileName={profile.name}
                        class="h-3.5 w-3.5 opacity-75"
                      />
                    {/snippet}
                    {#snippet optionIcon(opt: CatalogComboboxOption)}
                      <ModelIcon
                        modelId={opt.modelId ?? opt.id}
                        modelName={opt.modelName ?? opt.label}
                        driverId={profile.driverId}
                        profileName={profile.name}
                        class="h-3.5 w-3.5"
                      />
                    {/snippet}
                  </CatalogCombobox>
                </div>

                <div class="min-w-0">
                  <label
                    for="prov-{profile.id}-default-reasoning"
                    class="block text-[11px] text-base-content/60"
                  >
                    Default reasoning
                  </label>
                  <CatalogCombobox
                    id="prov-{profile.id}-default-reasoning"
                    value={profile.defaultReasoningLevel}
                    options={defaultReasoningOptions}
                    placeholder={defaultReasoningDefaultOption
                      ? `Provider default (${defaultReasoningDefaultOption.label})`
                      : 'Provider default'}
                    ariaLabel="{profile.name} default reasoning"
                    defaultOptionLabel="Provider default"
                    defaultOptionDescription={defaultReasoningDefaultOption
                      ? `Use ${defaultReasoningDefaultOption.label}`
                      : "Use model's default reasoning"}
                    unsupported={defaultReasoningState.unsupported}
                    unsupportedText={defaultReasoningState.effectiveModel
                      ? `Not supported by ${defaultReasoningState.effectiveModel.name}`
                      : 'Not supported by selected model'}
                    loading={isCatalogLoading}
                    emptyText={emptyReasoningText}
                    refreshLabel={catalogProbed ? 'Refresh' : 'Test & load'}
                    onOpen={() => handleCatalogDropdownOpen(profile)}
                    onRefresh={() => void testProfile(profile.id)}
                    onSelect={(nextLevel) =>
                      void updateProfileField(profile.id, {
                        defaultReasoningLevel: nextLevel,
                      })}
                  >
                    {#snippet leadingIcon()}
                      <Brain
                        class="h-3.5 w-3.5 shrink-0 {defaultReasoningState.unsupported
                          ? 'text-base-content/30'
                          : 'text-base-content/50'}"
                      />
                    {/snippet}
                  </CatalogCombobox>
                </div>

                <div class="min-w-0">
                  <label
                    for="prov-{profile.id}-child-default-model"
                    class="block text-[11px] text-base-content/60"
                  >
                    Child default model
                  </label>
                  <CatalogCombobox
                    id="prov-{profile.id}-child-default-model"
                    value={profile.childDefaultModel}
                    options={modelOptions}
                    placeholder={effectiveDefaultModelLabel
                      ? `Inherit default (${effectiveDefaultModelLabel})`
                      : 'Inherit default'}
                    ariaLabel="{profile.name} child default model"
                    defaultOptionLabel="Inherit default"
                    defaultOptionDescription={effectiveDefaultModelLabel
                      ? `Use ${effectiveDefaultModelLabel}`
                      : 'Use Default model'}
                    loading={isCatalogLoading}
                    emptyText={emptyModelsText}
                    refreshLabel={catalogProbed ? 'Refresh' : 'Test & load'}
                    onOpen={() => handleCatalogDropdownOpen(profile)}
                    onRefresh={() => void testProfile(profile.id)}
                    onSelect={(nextModel) =>
                      void updateProfileField(
                        profile.id,
                        buildChildDefaultModelUpdatePatch(profile, nextModel),
                      )}
                  >
                    {#snippet leadingIcon()}
                      <ModelIcon
                        modelId={profile.childDefaultModel ||
                          profile.defaultModel ||
                          profile.modelCatalog?.currentModelId ||
                          null}
                        modelName={selectedChildModelOption?.label ?? effectiveDefaultModelLabel}
                        driverId={profile.driverId}
                        profileName={profile.name}
                        class="h-3.5 w-3.5"
                      />
                    {/snippet}
                    {#snippet defaultIcon()}
                      <ModelIcon
                        modelId={profile.defaultModel ||
                          profile.modelCatalog?.currentModelId ||
                          null}
                        modelName={effectiveDefaultModelLabel}
                        driverId={profile.driverId}
                        profileName={profile.name}
                        class="h-3.5 w-3.5 opacity-75"
                      />
                    {/snippet}
                    {#snippet optionIcon(opt: CatalogComboboxOption)}
                      <ModelIcon
                        modelId={opt.modelId ?? opt.id}
                        modelName={opt.modelName ?? opt.label}
                        driverId={profile.driverId}
                        profileName={profile.name}
                        class="h-3.5 w-3.5"
                      />
                    {/snippet}
                  </CatalogCombobox>
                </div>

                <div class="min-w-0">
                  <label
                    for="prov-{profile.id}-child-default-reasoning"
                    class="block text-[11px] text-base-content/60"
                  >
                    Child default reasoning
                  </label>
                  <CatalogCombobox
                    id="prov-{profile.id}-child-default-reasoning"
                    value={profile.childDefaultReasoningLevel}
                    options={childReasoningOptions}
                    placeholder={childReasoningDefaultOption
                      ? `Inherit default (${childReasoningDefaultOption.label})`
                      : 'Inherit default'}
                    ariaLabel="{profile.name} child default reasoning"
                    defaultOptionLabel="Inherit default"
                    defaultOptionDescription={childReasoningDefaultOption
                      ? `Use ${childReasoningDefaultOption.label}`
                      : 'Use Default reasoning or model default'}
                    unsupported={childReasoningState.unsupported}
                    unsupportedText={childReasoningState.effectiveModel
                      ? `Not supported by ${childReasoningState.effectiveModel.name}`
                      : 'Not supported by selected model'}
                    loading={isCatalogLoading}
                    emptyText={emptyReasoningText}
                    refreshLabel={catalogProbed ? 'Refresh' : 'Test & load'}
                    onOpen={() => handleCatalogDropdownOpen(profile)}
                    onRefresh={() => void testProfile(profile.id)}
                    onSelect={(nextLevel) =>
                      void updateProfileField(profile.id, {
                        childDefaultReasoningLevel: nextLevel,
                      })}
                  >
                    {#snippet leadingIcon()}
                      <Brain
                        class="h-3.5 w-3.5 shrink-0 {childReasoningState.unsupported
                          ? 'text-base-content/30'
                          : 'text-base-content/50'}"
                      />
                    {/snippet}
                  </CatalogCombobox>
                </div>
              </div>

              <div class="mt-3.5 border-t border-base-content/8 pt-3">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div class="flex items-center gap-1.5">
                    <FolderOpen class="h-3.5 w-3.5 text-base-content/45" />
                    <label
                      for="prov-{profile.id}-add-dir"
                      class="text-[11px] font-medium text-base-content/65"
                    >
                      Provider directories
                    </label>
                    <span class="text-[10px] text-base-content/40">Read / Write</span>
                    <Badge tone={dirState.isCustom ? 'accent' : 'neutral'}>
                      {dirState.isCustom ? 'Custom' : 'Default'}
                    </Badge>
                  </div>
                  {#if dirState.isCustom}
                    <button
                      type="button"
                      disabled={savingDirs}
                      onclick={() => void saveProviderDirs(profile.id, null)}
                      class="btn btn-ghost btn-xs h-6 gap-1 rounded-full px-2 text-[10px] text-base-content/60 hover:text-base-content"
                    >
                      <RotateCcw class="h-3 w-3" />
                      Reset to default
                    </button>
                  {/if}
                </div>

                {#if dirState.dirs.length > 0}
                  <div class="mt-2 flex flex-wrap gap-1.5">
                    {#each dirState.dirs as dir (dir)}
                      <span
                        class="font-mono-tabular inline-flex max-w-full items-center gap-1 rounded-lg bg-base-100/85 py-0.5 pr-1 pl-2 text-[11px] text-base-content/75 ring-1 ring-base-content/8"
                      >
                        <span class="truncate" title={dir}>{dir}</span>
                        <button
                          type="button"
                          disabled={savingDirs}
                          onclick={() =>
                            void saveProviderDirs(
                              profile.id,
                              removeProviderDir(dirState.dirs, dir),
                            )}
                          class="btn btn-ghost btn-xs h-4 min-h-0 w-4 rounded-full p-0 text-base-content/45 hover:text-base-content"
                          title="Remove directory {dir}"
                          aria-label="Remove directory {dir}"
                        >
                          <X class="h-3 w-3" />
                        </button>
                      </span>
                    {/each}
                  </div>
                {:else}
                  <div class="mt-1.5 text-[11px] text-base-content/45">
                    No provider directories configured. Add a path if this CLI reads or writes
                    outside the workspace.
                  </div>
                {/if}

                <form
                  class="mt-2 flex items-center gap-2"
                  onsubmit={(event) => {
                    event.preventDefault();
                    void handleAddProviderDir(profile, dirState.dirs);
                  }}
                >
                  <input
                    id="prov-{profile.id}-add-dir"
                    type="text"
                    value={dirDrafts[profile.id] ?? ''}
                    oninput={(event) => {
                      const val = (event.currentTarget as HTMLInputElement).value;
                      dirDrafts = { ...dirDrafts, [profile.id]: val };
                      if (dirErrors[profile.id]) {
                        const nextErr = { ...dirErrors };
                        delete nextErr[profile.id];
                        dirErrors = nextErr;
                      }
                    }}
                    placeholder={dirState.defaults[0]
                      ? `${dirState.defaults[0]} or /custom/provider/dir`
                      : '~/.provider-dir or /path/to/provider-dir'}
                    disabled={savingDirs}
                    class="input input-sm font-mono-tabular h-8 min-w-0 flex-1 rounded-xl bg-base-100 text-[11px]"
                  />
                  <Button
                    type="submit"
                    variant="outline"
                    size="sm"
                    disabled={savingDirs || !(dirDrafts[profile.id] ?? '').trim()}
                  >
                    <Plus class="h-3 w-3" />
                    Add
                  </Button>
                </form>

                {#if dirErrors[profile.id]}
                  <div class="mt-1.5 text-[11px] text-error">{dirErrors[profile.id]}</div>
                {/if}
              </div>

              {#if testErrors[profile.id]}
                <div class="mt-2.5 text-[11px] text-error">{testErrors[profile.id]}</div>
              {/if}
            </div>
          {/each}
        {/if}
      </section>

      <section class="space-y-3">
        <div class="px-1 text-[11px] font-semibold tracking-wider text-base-content/45 uppercase">
          Available Drivers
        </div>

        {#if availableDrivers.length === 0}
          <div class="rounded-2xl bg-base-200/50 p-4 text-[12px] text-base-content/55">
            All detected built-in ACP Drivers are already configured above. Use
            <span class="font-medium text-base-content/75">Custom ACP</span> to add another custom CLI.
          </div>
        {:else}
          {#each availableDrivers as driver (driver.id)}
            {@const connectable = Boolean(
              driver.detection.installed || driver.detection.adapterAvailable,
            )}
            {@const isAdding = connectingDriverId === driver.id}
            <div
              class="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-base-200/60 p-4 ring-1 ring-base-content/6"
            >
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <ModelIcon
                    driverId={driver.id}
                    profileName={driver.displayName}
                    class="h-4 w-4"
                  />
                  <span class="text-[13px] font-semibold text-base-content">
                    {driver.displayName}
                  </span>
                  <span class="font-mono-tabular text-[11px] text-base-content/45">
                    {driver.id}
                  </span>
                  {#if driver.detection.installed}
                    <Badge tone="ok">Installed</Badge>
                  {:else if driver.detection.adapterAvailable}
                    <Badge tone="accent">Adapter Available</Badge>
                  {:else}
                    <Badge tone="neutral">Not found</Badge>
                  {/if}
                </div>
                {#if driver.detection.version || driver.detection.binaryPath}
                  <div class="font-mono-tabular mt-1 truncate text-[11px] text-base-content/45">
                    {[driver.detection.version, driver.detection.binaryPath]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                {/if}
              </div>

              <Button
                variant="secondary"
                size="sm"
                disabled={!connectable || isAdding}
                onclick={() => connectDriver(driver)}
              >
                {isAdding ? 'Adding...' : 'Add Profile'}
              </Button>
            </div>
          {/each}
        {/if}
      </section>
    </div>
  </div>
</div>
