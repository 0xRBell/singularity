<script lang="ts">
  import type { ProviderProfile } from '@singularity/contracts';
  import { Brain, Check, ChevronDown, Cpu, RefreshCw, Search } from '@lucide/svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ModelIcon from '$lib/components/ui/ModelIcon.svelte';

  export interface ModelSelectionValue {
    providerProfileId: string;
    modelId: string | null;
    reasoningLevel: string | null;
  }

  interface Props {
    selectedProfileId: string;
    selectedModelId: string | null;
    selectedReasoningLevel: string | null;
    allowBotDefault?: boolean;
    fallbackProfileId?: string;
    fallbackModelId?: string | null;
    fallbackReasoningLevel?: string | null;
    compact?: boolean;
    minimal?: boolean;
    align?: 'left' | 'right';
    disabled?: boolean;
    onChange: (next: ModelSelectionValue) => void;
  }

  let {
    selectedProfileId,
    selectedModelId,
    selectedReasoningLevel,
    allowBotDefault = false,
    fallbackProfileId = '',
    fallbackModelId = null,
    fallbackReasoningLevel = null,
    compact = false,
    minimal = false,
    align = 'left',
    disabled = false,
    onChange,
  }: Props = $props();

  let modelMenuOpen = $state(false);
  let reasoningMenuOpen = $state(false);
  let searchQuery = $state('');
  let rootEl = $state<HTMLDivElement | null>(null);
  let searchInputEl = $state<HTMLInputElement | null>(null);

  let effectiveProfileId = $derived(selectedProfileId || fallbackProfileId || '');
  let activeProfile = $derived(
    workspaceStore.profiles.find((p) => p.id === effectiveProfileId) ?? null,
  );

  let effectiveModelId = $derived.by(() => {
    if (selectedModelId) return selectedModelId;
    if (!selectedProfileId || (fallbackProfileId && selectedProfileId === fallbackProfileId)) {
      return fallbackModelId ?? activeProfile?.defaultModel ?? null;
    }
    return activeProfile?.defaultModel ?? activeProfile?.modelCatalog?.currentModelId ?? null;
  });

  let activeModelOption = $derived(
    effectiveModelId
      ? (activeProfile?.modelCatalog?.models.find((m) => m.id === effectiveModelId) ?? null)
      : null,
  );

  let reasoningLevels = $derived.by(() => {
    if (activeModelOption) {
      if (activeModelOption.supportsReasoning === false) {
        return [];
      }
      if (activeModelOption.reasoningLevels && activeModelOption.reasoningLevels.length > 0) {
        return activeModelOption.reasoningLevels;
      }
    }
    return activeProfile?.modelCatalog?.reasoningLevels ?? [];
  });
  let reasoningLabel = $derived(activeProfile?.modelCatalog?.reasoningLabel || 'Reasoning');

  let effectiveReasoningLevel = $derived.by(() => {
    if (selectedReasoningLevel) return selectedReasoningLevel;
    const modelDefault = activeModelOption?.defaultReasoningLevel ?? null;
    if (!selectedProfileId || (fallbackProfileId && selectedProfileId === fallbackProfileId)) {
      return (
        fallbackReasoningLevel ??
        modelDefault ??
        activeProfile?.defaultReasoningLevel ??
        activeProfile?.modelCatalog?.currentReasoningLevel ??
        null
      );
    }
    return (
      modelDefault ??
      activeProfile?.defaultReasoningLevel ??
      activeProfile?.modelCatalog?.currentReasoningLevel ??
      null
    );
  });

  let activeReasoningOption = $derived(
    effectiveReasoningLevel
      ? (reasoningLevels.find((r) => r.id === effectiveReasoningLevel) ?? null)
      : null,
  );

  let totalModelsCount = $derived(
    workspaceStore.profiles.reduce((sum, p) => sum + (p.modelCatalog?.models.length ?? 0), 0),
  );

  let normalizedQuery = $derived(searchQuery.trim().toLowerCase());

  let filteredGroups = $derived.by(() => {
    const q = normalizedQuery;
    return workspaceStore.profiles
      .map((profile) => {
        const models = profile.modelCatalog?.models ?? [];
        const profileMatches =
          !q ||
          profile.name.toLowerCase().includes(q) ||
          profile.driverId.toLowerCase().includes(q);
        const matchingModels = q
          ? models.filter(
              (m) =>
                profileMatches ||
                m.name.toLowerCase().includes(q) ||
                m.id.toLowerCase().includes(q) ||
                (m.description?.toLowerCase().includes(q) ?? false),
            )
          : models;
        return {
          profile,
          models: matchingModels,
          showDefaultRow: models.length === 0 && profileMatches,
        };
      })
      .filter((group) => group.models.length > 0 || group.showDefaultRow);
  });

  let buttonLabel = $derived.by(() => {
    if (allowBotDefault && !selectedProfileId) {
      return 'Bot Default';
    }
    if (!activeProfile) {
      return workspaceStore.profiles.length === 0 ? 'No Provider' : 'Select Model';
    }
    if (selectedModelId) {
      return activeModelOption?.name ?? selectedModelId;
    }
    if (effectiveModelId) {
      return activeModelOption?.name ?? effectiveModelId;
    }
    return activeProfile.name;
  });

  let buttonSubLabel = $derived.by(() => {
    if (allowBotDefault && !selectedProfileId) return null;
    if (!activeProfile) return null;
    if (selectedModelId || effectiveModelId) {
      return activeProfile.name;
    }
    return null;
  });

  function authDotClass(profile: ProviderProfile): string {
    if (profile.authStatus === 'authenticated') return 'bg-success';
    if (profile.authStatus === 'needs_login') return 'bg-warning';
    if (profile.authStatus === 'error') return 'bg-error';
    return 'bg-base-content/35';
  }

  function toggleModelMenu(): void {
    if (disabled) return;
    reasoningMenuOpen = false;
    modelMenuOpen = !modelMenuOpen;
    if (modelMenuOpen) {
      searchQuery = '';
      if (
        totalModelsCount === 0 &&
        workspaceStore.profiles.length > 0 &&
        !workspaceStore.refreshingModels
      ) {
        void workspaceStore.refreshProviderModels();
      }
      queueMicrotask(() => searchInputEl?.focus());
    }
  }

  function toggleReasoningMenu(): void {
    if (disabled) return;
    modelMenuOpen = false;
    reasoningMenuOpen = !reasoningMenuOpen;
  }

  function closeMenus(): void {
    modelMenuOpen = false;
    reasoningMenuOpen = false;
  }

  function selectBotDefault(): void {
    onChange({
      providerProfileId: '',
      modelId: null,
      reasoningLevel: null,
    });
    closeMenus();
  }

  function selectProfileAndModel(profile: ProviderProfile, modelId: string | null): void {
    const chosenModel = modelId
      ? profile.modelCatalog?.models.find((m) => m.id === modelId)
      : undefined;
    const nextReasoningLevels =
      chosenModel?.supportsReasoning === false
        ? []
        : chosenModel?.reasoningLevels && chosenModel.reasoningLevels.length > 0
          ? chosenModel.reasoningLevels
          : (profile.modelCatalog?.reasoningLevels ?? []);
    const preserveReasoning =
      selectedReasoningLevel && nextReasoningLevels.some((r) => r.id === selectedReasoningLevel)
        ? selectedReasoningLevel
        : null;

    onChange({
      providerProfileId: profile.id,
      modelId,
      reasoningLevel: preserveReasoning,
    });
    closeMenus();
  }

  function selectReasoning(levelId: string | null): void {
    onChange({
      providerProfileId: selectedProfileId || effectiveProfileId,
      modelId: selectedModelId,
      reasoningLevel: levelId,
    });
    closeMenus();
  }

  function handleWindowClick(e: MouseEvent): void {
    if (!modelMenuOpen && !reasoningMenuOpen) return;
    const target = e.target as Node | null;
    if (rootEl && target && !rootEl.contains(target)) {
      closeMenus();
    }
  }

  function handleWindowKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape' && (modelMenuOpen || reasoningMenuOpen)) {
      e.preventDefault();
      closeMenus();
    }
  }

  async function handleRefreshModels(e: MouseEvent): Promise<void> {
    e.stopPropagation();
    await workspaceStore.refreshProviderModels().catch(() => {});
  }
</script>

<svelte:window onclick={handleWindowClick} onkeydown={handleWindowKeydown} />

<div
  bind:this={rootEl}
  class="relative flex min-w-0 items-center gap-1 {minimal ? 'flex-nowrap' : 'flex-wrap gap-1.5'}"
>
  <!-- Unified Cross-Provider Model Picker -->
  <div class="relative min-w-0 {minimal ? 'shrink' : 'max-w-full'}">
    <button
      type="button"
      {disabled}
      onclick={toggleModelMenu}
      aria-haspopup="listbox"
      aria-expanded={modelMenuOpen}
      aria-label="Model and Provider"
      title={buttonSubLabel ? `${buttonLabel} via ${buttonSubLabel}` : buttonLabel}
      class="inline-flex max-w-full min-w-0 items-center gap-1.5 whitespace-nowrap rounded-full transition-colors focus:outline-none disabled:opacity-50 {minimal
        ? 'h-7 max-w-[140px] sm:max-w-[180px] px-2.5 text-[12px] font-medium text-base-content/85 hover:bg-base-300/65 hover:text-base-content'
        : compact
          ? 'sm:max-w-[165px] bg-base-300/70 px-2.5 py-1 text-[10px] font-medium text-base-content/85 hover:bg-base-300'
          : 'sm:max-w-[260px] bg-base-300/70 px-3 py-1 text-[11px] font-medium text-base-content/85 hover:bg-base-300'}"
    >
      {#if allowBotDefault && !selectedProfileId}
        <Cpu class="h-3 w-3 shrink-0 text-primary/80" />
      {:else}
        <ModelIcon
          modelId={effectiveModelId}
          modelName={activeModelOption?.name}
          driverId={activeProfile?.driverId}
          profileName={activeProfile?.name}
          class={compact || minimal ? 'h-3 w-3' : 'h-3.5 w-3.5'}
        />
      {/if}
      <span class="truncate">{buttonLabel}</span>
      {#if buttonSubLabel && !compact && !minimal}
        <span class="hidden shrink-0 text-[10px] font-normal text-base-content/45 sm:inline">
          · {buttonSubLabel}
        </span>
      {/if}
      {#if !minimal}
        <ChevronDown
          class="h-3 w-3 shrink-0 text-base-content/45 transition-transform {modelMenuOpen
            ? 'rotate-180'
            : ''}"
        />
      {/if}
    </button>

    {#if modelMenuOpen}
      <div
        role="listbox"
        aria-label="Available models across connected providers"
        class="floating-panel absolute bottom-full z-40 mb-2 flex flex-col overflow-hidden rounded-2xl border border-base-content/10 bg-base-200 {align ===
        'right'
          ? 'right-0'
          : 'left-0'} {compact ? 'w-72' : 'w-80'}"
      >
        <div
          class="flex items-center justify-between gap-2 border-b border-base-content/8 px-3 py-2"
        >
          {#if totalModelsCount > 5}
            <div class="flex min-w-0 flex-1 items-center gap-1.5">
              <Search class="h-3.5 w-3.5 shrink-0 text-base-content/40" />
              <input
                bind:this={searchInputEl}
                bind:value={searchQuery}
                type="text"
                placeholder="Filter models or providers..."
                class="min-w-0 flex-1 bg-transparent text-[12px] text-base-content placeholder:text-base-content/40 focus:outline-none"
              />
            </div>
          {:else}
            <span class="text-[11px] font-semibold tracking-wider text-base-content/50 uppercase">
              Models &amp; Providers
            </span>
          {/if}
          <button
            type="button"
            disabled={workspaceStore.refreshingModels}
            onclick={handleRefreshModels}
            title="Probe connected ACP providers for available models and reasoning options"
            aria-label="Refresh available models"
            class="btn btn-ghost btn-xs btn-circle text-base-content/55 hover:text-base-content"
          >
            <RefreshCw class="h-3 w-3 {workspaceStore.refreshingModels ? 'animate-spin' : ''}" />
          </button>
        </div>

        <div class="max-h-72 overflow-y-auto p-1.5">
          {#if workspaceStore.modelRefreshError}
            <div
              class="mb-1.5 rounded-xl bg-warning/15 px-2.5 py-2 text-[11px] leading-snug text-warning"
            >
              {workspaceStore.modelRefreshError}
            </div>
          {/if}

          {#if allowBotDefault && !normalizedQuery}
            {@const isBotDefaultSelected = !selectedProfileId}
            <button
              type="button"
              role="option"
              aria-selected={isBotDefaultSelected}
              onclick={selectBotDefault}
              class="mb-1 flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-[12px] transition-colors {isBotDefaultSelected
                ? 'bg-primary/15 text-base-content font-medium'
                : 'text-base-content/80 hover:bg-base-300/65'}"
            >
              <span class="min-w-0">
                <span class="block truncate">Bot Default</span>
                <span class="block truncate text-[10px] text-base-content/45">
                  Use each Bot's configured provider &amp; model
                </span>
              </span>
              {#if isBotDefaultSelected}
                <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
              {/if}
            </button>
          {/if}

          {#if workspaceStore.profiles.length === 0}
            <div class="px-3 py-4 text-center text-[12px] text-base-content/50">
              No connected Provider Profiles yet. Add one in Providers.
            </div>
          {:else if filteredGroups.length === 0}
            <div class="px-3 py-4 text-center text-[12px] text-base-content/50">
              No models match "{searchQuery.trim()}".
            </div>
          {:else}
            {#each filteredGroups as group (group.profile.id)}
              <div class="mb-1.5 last:mb-0">
                <div
                  class="flex items-center justify-between gap-2 px-2.5 pt-1.5 pb-1 text-[10px] font-semibold tracking-wider text-base-content/45 uppercase"
                >
                  <span class="flex min-w-0 items-center gap-1.5">
                    <span
                      class="inline-block h-1.5 w-1.5 shrink-0 rounded-full {authDotClass(
                        group.profile,
                      )}"
                    ></span>
                    <ModelIcon
                      driverId={group.profile.driverId}
                      profileName={group.profile.name}
                      class="h-3 w-3 opacity-80"
                    />
                    <span class="truncate">{group.profile.name}</span>
                  </span>
                  <span class="font-mono-tabular shrink-0 font-normal lowercase opacity-75">
                    {group.profile.driverId}
                  </span>
                </div>

                {#if group.models.length > 0}
                  {#each group.models as model (model.id)}
                    {@const isSelected =
                      (!allowBotDefault || Boolean(selectedProfileId)) &&
                      effectiveProfileId === group.profile.id &&
                      effectiveModelId === model.id}
                    {@const isProviderDefault =
                      model.id === group.profile.defaultModel ||
                      model.id === group.profile.modelCatalog?.currentModelId}
                    <button
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      onclick={() => selectProfileAndModel(group.profile, model.id)}
                      class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors {isSelected
                        ? 'bg-primary/15 text-base-content font-medium'
                        : 'text-base-content/80 hover:bg-base-300/65'}"
                    >
                      <span class="flex min-w-0 items-center gap-2">
                        <ModelIcon
                          modelId={model.id}
                          modelName={model.name}
                          driverId={group.profile.driverId}
                          profileName={group.profile.name}
                          class="h-4 w-4"
                        />
                        <span class="min-w-0">
                          <span class="flex items-center gap-1.5">
                            <span class="truncate">{model.name}</span>
                            {#if isProviderDefault}
                              <span
                                class="rounded bg-base-300/80 px-1 py-0.2 text-[9px] font-normal text-base-content/50"
                              >
                                default
                              </span>
                            {/if}
                          </span>
                          {#if model.description}
                            <span class="block truncate text-[10px] text-base-content/45">
                              {model.description}
                            </span>
                          {/if}
                        </span>
                      </span>
                      {#if isSelected}
                        <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
                      {/if}
                    </button>
                  {/each}
                {:else}
                  {@const isSelected =
                    (!allowBotDefault || Boolean(selectedProfileId)) &&
                    effectiveProfileId === group.profile.id &&
                    !selectedModelId}
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onclick={() => selectProfileAndModel(group.profile, null)}
                    class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors {isSelected
                      ? 'bg-primary/15 text-base-content font-medium'
                      : 'text-base-content/80 hover:bg-base-300/65'}"
                  >
                    <span class="flex min-w-0 items-center gap-2">
                      <ModelIcon
                        driverId={group.profile.driverId}
                        profileName={group.profile.name}
                        class="h-4 w-4"
                      />
                      <span class="min-w-0">
                        <span class="block truncate">{group.profile.name} (Default)</span>
                        <span
                          class="flex items-center gap-1.5 truncate text-[10px] text-base-content/45"
                        >
                          {#if workspaceStore.refreshingModels}
                            <span class="loading loading-spinner loading-xs"></span>
                            <span>Discovering models...</span>
                          {:else if group.profile.modelCatalog?.probedAt}
                            <span>Uses provider default model</span>
                          {:else}
                            <span>Click refresh above to fetch models</span>
                          {/if}
                        </span>
                      </span>
                    </span>
                    {#if isSelected}
                      <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
                    {/if}
                  </button>
                {/if}
              </div>
            {/each}
          {/if}
        </div>
      </div>
    {/if}
  </div>

  <!-- Reasoning / Thought Level Selector (shown when the active ACP provider exposes reasoning options) -->
  {#if reasoningLevels.length > 0 && (!allowBotDefault || Boolean(selectedProfileId))}
    <div class="relative shrink-0">
      <button
        type="button"
        {disabled}
        onclick={toggleReasoningMenu}
        aria-haspopup="listbox"
        aria-expanded={reasoningMenuOpen}
        aria-label={reasoningLabel}
        title="{reasoningLabel}: {activeReasoningOption?.name ??
          effectiveReasoningLevel ??
          'Default'}"
        class="inline-flex items-center gap-1 whitespace-nowrap rounded-full transition-colors focus:outline-none disabled:opacity-50 {minimal
          ? 'h-7 px-2 text-[11px] font-medium text-base-content/55 hover:bg-base-300/65 hover:text-base-content'
          : compact
            ? 'bg-base-300/55 px-2 py-1 text-[10px] font-medium text-base-content/75 hover:bg-base-300'
            : 'bg-base-300/55 px-2.5 py-1 text-[11px] font-medium text-base-content/75 hover:bg-base-300'}"
      >
        <Brain class="h-3 w-3 shrink-0 text-base-content/50" />
        <span class="max-w-[90px] truncate">
          {activeReasoningOption?.name ?? effectiveReasoningLevel ?? 'Default'}
        </span>
        {#if !minimal}
          <ChevronDown
            class="h-2.5 w-2.5 shrink-0 text-base-content/45 transition-transform {reasoningMenuOpen
              ? 'rotate-180'
              : ''}"
          />
        {/if}
      </button>

      {#if reasoningMenuOpen}
        <div
          role="listbox"
          aria-label={reasoningLabel}
          class="floating-panel absolute bottom-full z-40 mb-2 w-52 overflow-hidden rounded-2xl border border-base-content/10 bg-base-200 p-1.5 {align ===
          'right'
            ? 'right-0'
            : 'left-0'}"
        >
          <div
            class="px-2.5 pt-1 pb-1.5 text-[10px] font-semibold tracking-wider text-base-content/45 uppercase"
          >
            {reasoningLabel}
          </div>

          <button
            type="button"
            role="option"
            aria-selected={!selectedReasoningLevel}
            onclick={() => selectReasoning(null)}
            class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors {!selectedReasoningLevel
              ? 'bg-primary/15 text-base-content font-medium'
              : 'text-base-content/80 hover:bg-base-300/65'}"
          >
            <span class="truncate">Default</span>
            {#if !selectedReasoningLevel}
              <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
            {/if}
          </button>

          {#each reasoningLevels as level (level.id)}
            {@const isSelected = selectedReasoningLevel === level.id}
            <button
              type="button"
              role="option"
              aria-selected={isSelected}
              onclick={() => selectReasoning(level.id)}
              class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors {isSelected
                ? 'bg-primary/15 text-base-content font-medium'
                : 'text-base-content/80 hover:bg-base-300/65'}"
            >
              <span class="min-w-0">
                <span class="block truncate">{level.name}</span>
                {#if level.description}
                  <span class="block truncate text-[10px] text-base-content/45">
                    {level.description}
                  </span>
                {/if}
              </span>
              {#if isSelected}
                <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
              {/if}
            </button>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</div>
