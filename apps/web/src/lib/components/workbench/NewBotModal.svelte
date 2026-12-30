<script lang="ts">
  import type { AutonomyMode, BotAvatar, PolicyRule } from '@singularity/contracts';
  import { Check, ChevronDown, ChevronRight, ClipboardList, Copy, Trash2, X } from '@lucide/svelte';
  import { pickDefaultHorizonVariant, resolveHorizonVariantId } from '$lib/avatars';
  import {
    applyStarterInstructions,
    ENGINEERING_MANAGER_STARTER_INSTRUCTIONS,
  } from '$lib/workbench-state';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import ModelIcon from '$lib/components/ui/ModelIcon.svelte';
  import AvatarPicker from './AvatarPicker.svelte';
  import BotMemoryPanel from './BotMemoryPanel.svelte';

  let editingBot = $derived(
    uiStore.editingBotId
      ? (workspaceStore.bots.find((b) => b.id === uiStore.editingBotId) ?? null)
      : null,
  );
  let isEditMode = $derived(Boolean(editingBot));
  let activeTab = $state<'general' | 'memory'>('general');

  let name = $state('');
  let slug = $state('');
  let slugEdited = $state(false);
  let description = $state('');
  let avatar = $state<BotAvatar>({ kind: 'horizon', value: 'classic' });
  let instructions = $state('');
  let overrideBasePrompt = $state(false);
  let showBasePromptPreview = $state(false);
  let isolationEnabled = $state(true);
  let profileId = $state('');
  let defaultModel = $state('');
  let defaultReasoningLevel = $state('');
  let defaultCodeProviderProfileId = $state('');
  let defaultCodeModel = $state('');
  let defaultCodeReasoningLevel = $state('');
  let implementorDefaultsOpen = $state(false);
  let modelDropdownOpen = $state(false);
  let modelDropdownEl = $state<HTMLDivElement | null>(null);
  let autonomyMode = $state<AutonomyMode>('workspace_auto');
  let policyRules = $state<PolicyRule[]>([]);
  let submitting = $state(false);
  let deleting = $state(false);
  let confirmDelete = $state(false);
  let errorMsg = $state<string | null>(null);
  let syncedBotId = '';

  const autonomyDescriptions: Record<AutonomyMode, string> = {
    workspace_auto:
      'Auto-approves Workspace reads, edits in this Bot’s home & shared/, read-only harness tools, and safe read-only commands; asks before mutations or external commands.',
    ask: 'Auto-approves safe Workspace reads only; asks for your Approval before every file write, shell command, or external tool call.',
    full_auto:
      'Auto-approves all actions except explicit deny rules and protected ~/.singularity or peer private/ boundaries.',
  };

  let selectedProfile = $derived(workspaceStore.profiles.find((p) => p.id === profileId) ?? null);
  let availableModels = $derived(selectedProfile?.modelCatalog?.models ?? []);
  let selectedModelOption = $derived(
    defaultModel
      ? (availableModels.find((m) => m.id === defaultModel) ?? null)
      : selectedProfile?.modelCatalog?.currentModelId
        ? (availableModels.find((m) => m.id === selectedProfile?.modelCatalog?.currentModelId) ??
          null)
        : null,
  );
  let availableReasoningLevels = $derived.by(() => {
    if (selectedModelOption) {
      if (selectedModelOption.supportsReasoning === false) {
        return [];
      }
      if (selectedModelOption.reasoningLevels && selectedModelOption.reasoningLevels.length > 0) {
        return selectedModelOption.reasoningLevels;
      }
    }
    return selectedProfile?.modelCatalog?.reasoningLevels ?? [];
  });
  let reasoningLabel = $derived(
    selectedProfile?.modelCatalog?.reasoningLabel || 'Default Reasoning',
  );
  let appBasePrompt = $derived(workspaceStore.workspace?.baseSystemPrompt?.trim() ?? '');

  let effectiveCodeProfile = $derived(
    (defaultCodeProviderProfileId
      ? workspaceStore.profiles.find((p) => p.id === defaultCodeProviderProfileId)
      : null) ?? selectedProfile,
  );
  let availableCodeModels = $derived(effectiveCodeProfile?.modelCatalog?.models ?? []);
  let selectedCodeModelOption = $derived(
    defaultCodeModel
      ? (availableCodeModels.find((m) => m.id === defaultCodeModel) ?? null)
      : effectiveCodeProfile?.modelCatalog?.currentModelId
        ? (availableCodeModels.find(
            (m) => m.id === effectiveCodeProfile?.modelCatalog?.currentModelId,
          ) ?? null)
        : null,
  );
  let availableCodeReasoningLevels = $derived.by(() => {
    if (selectedCodeModelOption) {
      if (selectedCodeModelOption.supportsReasoning === false) {
        return [];
      }
      if (
        selectedCodeModelOption.reasoningLevels &&
        selectedCodeModelOption.reasoningLevels.length > 0
      ) {
        return selectedCodeModelOption.reasoningLevels;
      }
    }
    return effectiveCodeProfile?.modelCatalog?.reasoningLevels ?? [];
  });
  let implementorDefaultsSummary = $derived.by(() => {
    const parts: string[] = [];
    if (defaultCodeProviderProfileId) {
      const prof = workspaceStore.profiles.find((p) => p.id === defaultCodeProviderProfileId);
      parts.push(prof?.name ?? defaultCodeProviderProfileId);
    }
    if (defaultCodeModel) {
      parts.push(selectedCodeModelOption?.name ?? defaultCodeModel);
    }
    if (defaultCodeReasoningLevel) {
      parts.push(defaultCodeReasoningLevel);
    }
    return parts.join(' · ');
  });

  // Hydrate form fields when opening for a specific Bot (or fresh Create)
  $effect(() => {
    const key = editingBot?.id ?? '__new__';
    if (key === syncedBotId) return;
    syncedBotId = key;
    errorMsg = null;
    confirmDelete = false;
    showBasePromptPreview = false;

    if (editingBot) {
      activeTab = uiStore.editingBotInitialTab;
      name = editingBot.name;
      slug = editingBot.slug;
      slugEdited = true;
      description = editingBot.description ?? '';
      avatar =
        editingBot.avatar.kind === 'image' || editingBot.avatar.kind === 'horizon'
          ? { ...editingBot.avatar }
          : { kind: 'horizon', value: resolveHorizonVariantId(editingBot.avatar, editingBot.id) };
      instructions = editingBot.instructions ?? '';
      overrideBasePrompt = editingBot.overrideBasePrompt;
      isolationEnabled = editingBot.isolationEnabled;
      profileId = editingBot.defaultProviderProfileId;
      defaultModel = editingBot.defaultModel ?? '';
      defaultReasoningLevel = editingBot.defaultReasoningLevel ?? '';
      defaultCodeProviderProfileId = editingBot.defaultCodeProviderProfileId ?? '';
      defaultCodeModel = editingBot.defaultCodeModel ?? '';
      defaultCodeReasoningLevel = editingBot.defaultCodeReasoningLevel ?? '';
      implementorDefaultsOpen = Boolean(
        editingBot.defaultCodeProviderProfileId ||
        editingBot.defaultCodeModel ||
        editingBot.defaultCodeReasoningLevel,
      );
      modelDropdownOpen = false;
      autonomyMode = editingBot.autonomyPolicy.mode;
      policyRules = [...editingBot.autonomyPolicy.rules];
    } else {
      activeTab = 'general';
      name = '';
      slug = '';
      slugEdited = false;
      description = '';
      avatar = { kind: 'horizon', value: pickDefaultHorizonVariant(workspaceStore.bots) };
      instructions = '';
      overrideBasePrompt = false;
      isolationEnabled = true;
      const verified = workspaceStore.profiles.find((p) => p.authStatus === 'authenticated');
      const fallback = verified ?? workspaceStore.profiles[0];
      profileId = fallback?.id ?? '';
      defaultModel = '';
      defaultReasoningLevel = '';
      defaultCodeProviderProfileId = '';
      defaultCodeModel = '';
      defaultCodeReasoningLevel = '';
      implementorDefaultsOpen = false;
      modelDropdownOpen = false;
      autonomyMode = 'workspace_auto';
      policyRules = [];
    }
  });

  // Ensure a default profile is picked if profiles hydrate while modal is open in create mode
  $effect(() => {
    if (!isEditMode && !profileId && workspaceStore.profiles.length > 0) {
      const verified = workspaceStore.profiles.find((p) => p.authStatus === 'authenticated');
      const fallback = verified ?? workspaceStore.profiles[0];
      if (fallback) profileId = fallback.id;
    }
  });

  function slugify(val: string): string {
    return val
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
  }

  function close(): void {
    uiStore.closeBotModal();
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (modelDropdownOpen) {
        modelDropdownOpen = false;
        return;
      }
      close();
    }
  }

  function handleWindowClick(e: MouseEvent): void {
    if (!modelDropdownOpen) return;
    const target = e.target as Node | null;
    if (modelDropdownEl && target && !modelDropdownEl.contains(target)) {
      modelDropdownOpen = false;
    }
  }

  function handleProfileChange(nextProfileId: string): void {
    profileId = nextProfileId;
    const nextProf = workspaceStore.profiles.find((p) => p.id === nextProfileId);
    const nextModels = nextProf?.modelCatalog?.models ?? [];
    if (defaultModel && nextModels.length > 0 && !nextModels.some((m) => m.id === defaultModel)) {
      defaultModel = '';
    }
    const nextReasoning = nextProf?.modelCatalog?.reasoningLevels ?? [];
    if (defaultReasoningLevel && !nextReasoning.some((r) => r.id === defaultReasoningLevel)) {
      defaultReasoningLevel = '';
    }
  }

  function handleModelChange(nextModelId: string): void {
    defaultModel = nextModelId;
    const chosenModel = nextModelId ? availableModels.find((m) => m.id === nextModelId) : undefined;
    const nextReasoning =
      chosenModel?.supportsReasoning === false
        ? []
        : chosenModel?.reasoningLevels && chosenModel.reasoningLevels.length > 0
          ? chosenModel.reasoningLevels
          : (selectedProfile?.modelCatalog?.reasoningLevels ?? []);
    if (defaultReasoningLevel && !nextReasoning.some((r) => r.id === defaultReasoningLevel)) {
      defaultReasoningLevel = '';
    }
  }

  function handleCodeProfileChange(nextProfileId: string): void {
    defaultCodeProviderProfileId = nextProfileId;
    const nextProf =
      (nextProfileId ? workspaceStore.profiles.find((p) => p.id === nextProfileId) : null) ??
      selectedProfile;
    const nextModels = nextProf?.modelCatalog?.models ?? [];
    if (
      defaultCodeModel &&
      nextModels.length > 0 &&
      !nextModels.some((m) => m.id === defaultCodeModel)
    ) {
      defaultCodeModel = '';
    }
    const nextReasoning = nextProf?.modelCatalog?.reasoningLevels ?? [];
    if (
      defaultCodeReasoningLevel &&
      nextReasoning.length > 0 &&
      !nextReasoning.some((r) => r.id === defaultCodeReasoningLevel)
    ) {
      defaultCodeReasoningLevel = '';
    }
  }

  function applyEngineeringManagerStarter(): void {
    instructions = applyStarterInstructions(instructions, ENGINEERING_MANAGER_STARTER_INSTRUCTIONS);
  }

  function copyBasePromptIntoInstructions(): void {
    if (!appBasePrompt) return;
    instructions = instructions.trim()
      ? `${appBasePrompt}\n\n${instructions.trim()}`
      : appBasePrompt;
  }

  function removePolicyRule(ruleId: string): void {
    policyRules = policyRules.filter((r) => r.id !== ruleId);
  }

  async function handleSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    errorMsg = null;
    const cleanName = name.trim();
    const cleanSlug = slugify(slug || cleanName);
    if (!cleanName) {
      errorMsg = 'Enter a Bot name.';
      return;
    }
    if (!cleanSlug) {
      errorMsg = 'Bot handle must use lowercase letters or numbers.';
      return;
    }
    if (!profileId) {
      errorMsg = 'Configure a Provider Profile first.';
      return;
    }

    submitting = true;
    try {
      if (editingBot) {
        await workspaceStore.updateBot(editingBot.id, {
          name: cleanName,
          slug: cleanSlug,
          description: description.trim(),
          avatar,
          defaultProviderProfileId: profileId,
          defaultModel: defaultModel.trim() || null,
          defaultReasoningLevel: defaultReasoningLevel.trim() || null,
          defaultCodeProviderProfileId: defaultCodeProviderProfileId.trim() || null,
          defaultCodeModel: defaultCodeModel.trim() || null,
          defaultCodeReasoningLevel: defaultCodeReasoningLevel.trim() || null,
          instructions: instructions.trim(),
          overrideBasePrompt,
          isolationEnabled,
          autonomyPolicy: {
            mode: autonomyMode,
            rules: policyRules,
          },
        });
        // Keep Direct Chat title in sync locally if Bot was renamed
        const directChat = conversationsStore.findDirectChatForBot(editingBot.id);
        if (directChat && directChat.title !== cleanName) {
          conversationsStore.conversations = conversationsStore.conversations.map((c) =>
            c.id === directChat.id ? { ...c, title: cleanName } : c,
          );
        }
        close();
      } else {
        const bot = await workspaceStore.createBot({
          name: cleanName,
          slug: cleanSlug,
          description: description.trim(),
          avatar,
          defaultProviderProfileId: profileId,
          defaultModel: defaultModel.trim() || null,
          defaultReasoningLevel: defaultReasoningLevel.trim() || null,
          defaultCodeProviderProfileId: defaultCodeProviderProfileId.trim() || null,
          defaultCodeModel: defaultCodeModel.trim() || null,
          defaultCodeReasoningLevel: defaultCodeReasoningLevel.trim() || null,
          instructions: instructions.trim(),
          overrideBasePrompt,
          isolationEnabled,
          autonomyPolicy: { mode: autonomyMode, rules: [] },
        });
        const conv = await conversationsStore.openDirectChatForBot(bot);
        uiStore.selectBotChat(bot.id, conv.id);
        close();
      }
    } catch (err) {
      errorMsg =
        err instanceof Error
          ? err.message
          : isEditMode
            ? 'Failed to update Bot'
            : 'Failed to create Bot';
    } finally {
      submitting = false;
    }
  }

  async function handleDeleteBot(): Promise<void> {
    if (!editingBot || deleting) return;
    deleting = true;
    errorMsg = null;
    try {
      const deletedId = editingBot.id;
      await workspaceStore.deleteBot(deletedId);
      if (uiStore.selectedBotId === deletedId) {
        const nextBot = workspaceStore.bots[0];
        if (nextBot) {
          const conv = await conversationsStore.openDirectChatForBot(nextBot);
          uiStore.selectBotChat(nextBot.id, conv.id);
        } else {
          uiStore.selectedBotId = null;
          uiStore.selectedConversationId = null;
        }
      }
      close();
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to delete Bot';
    } finally {
      deleting = false;
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} onclick={handleWindowClick} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
  onclick={(e) => {
    if (e.target === e.currentTarget) close();
  }}
>
  <div
    role="dialog"
    aria-modal="true"
    aria-labelledby="bot-modal-title"
    class="floating-panel flex max-h-[88vh] w-full flex-col overflow-hidden rounded-2xl border border-base-content/10 bg-base-200/95 transition-[max-width] duration-150 {activeTab ===
    'memory'
      ? 'max-w-3xl'
      : 'max-w-lg'}"
  >
    <div class="flex shrink-0 items-center justify-between px-6 pt-5 pb-3">
      <div class="flex items-center gap-2">
        <h2 id="bot-modal-title" class="text-[16px] font-semibold tracking-tight text-base-content">
          {isEditMode ? `Edit ${editingBot?.name ?? 'Bot'}` : 'New Bot'}
        </h2>
        {#if editingBot}
          <span class="font-mono-tabular text-[12px] text-base-content/45">
            @{editingBot.slug}
          </span>
        {/if}
      </div>
      <div class="flex items-center gap-2">
        {#if isEditMode}
          <div
            class="inline-flex gap-0.5 rounded-xl border border-base-content/8 bg-base-100/75 p-0.5"
          >
            <button
              type="button"
              onclick={() => (activeTab = 'general')}
              data-testid="bot-modal-tab-general"
              class="rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition-colors {activeTab ===
              'general'
                ? 'bg-base-300/90 text-base-content'
                : 'text-base-content/55 hover:text-base-content'}"
            >
              General
            </button>
            <button
              type="button"
              onclick={() => (activeTab = 'memory')}
              data-testid="bot-modal-tab-memory"
              class="rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition-colors {activeTab ===
              'memory'
                ? 'bg-base-300/90 text-base-content'
                : 'text-base-content/55 hover:text-base-content'}"
            >
              Memory
            </button>
          </div>
        {/if}
        <button
          type="button"
          onclick={close}
          aria-label="Close"
          class="btn btn-ghost btn-sm btn-circle text-base-content/55 hover:text-base-content"
        >
          <X class="h-4 w-4" />
        </button>
      </div>
    </div>

    {#if isEditMode && editingBot && activeTab === 'memory'}
      <div class="min-h-0 flex-1 overflow-y-auto px-6 py-2 pb-5">
        <BotMemoryPanel bot={editingBot} />
      </div>
      <div
        class="flex shrink-0 items-center justify-end gap-2 border-t border-base-content/8 px-6 py-3.5"
      >
        <Button variant="secondary" size="sm" onclick={close}>Done</Button>
      </div>
    {:else}
      <form class="flex min-h-0 flex-1 flex-col" onsubmit={handleSubmit}>
        <div class="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-2">
          {#if errorMsg}
            <div class="alert alert-error alert-soft rounded-2xl py-2 text-[12px]">
              <span>{errorMsg}</span>
            </div>
          {/if}

          <div class="grid grid-cols-[1fr_148px] gap-3">
            <div>
              <label
                class="block text-[12px] font-medium text-base-content/80"
                for="modal-bot-name"
              >
                Name
              </label>
              <input
                id="modal-bot-name"
                type="text"
                value={name}
                oninput={(e) => {
                  name = (e.currentTarget as HTMLInputElement).value;
                  if (!slugEdited) slug = slugify(name);
                }}
                placeholder="e.g. Researcher"
                class="input input-sm mt-1 h-9 w-full rounded-xl bg-base-100 text-[13px]"
              />
            </div>
            <div>
              <label
                class="block text-[12px] font-medium text-base-content/80"
                for="modal-bot-slug"
              >
                @handle
              </label>
              <input
                id="modal-bot-slug"
                type="text"
                value={slug}
                oninput={(e) => {
                  slugEdited = true;
                  slug = (e.currentTarget as HTMLInputElement).value;
                }}
                placeholder="researcher"
                class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
              />
            </div>
          </div>

          <div>
            <label
              class="block text-[12px] font-medium text-base-content/80"
              for="modal-bot-description"
            >
              Role Summary
            </label>
            <input
              id="modal-bot-description"
              type="text"
              bind:value={description}
              placeholder="Short role description shown to you and peer Bots..."
              class="input input-sm mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
            />
          </div>

          <AvatarPicker
            value={avatar}
            botName={name}
            botDescription={description}
            providerProfileId={profileId}
            onChange={(next) => (avatar = next)}
          />

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                class="block text-[12px] font-medium text-base-content/80"
                for="modal-bot-profile"
              >
                Default Provider Profile
              </label>
              <select
                id="modal-bot-profile"
                value={profileId}
                onchange={(e) => handleProfileChange((e.currentTarget as HTMLSelectElement).value)}
                class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
              >
                {#each workspaceStore.profiles as profile (profile.id)}
                  <option value={profile.id}>{profile.name}</option>
                {/each}
              </select>
            </div>

            <div bind:this={modelDropdownEl} class="relative">
              <label
                class="block text-[12px] font-medium text-base-content/80"
                for="modal-bot-model"
              >
                Default Model
              </label>
              {#if availableModels.length > 0}
                <button
                  id="modal-bot-model"
                  type="button"
                  aria-haspopup="listbox"
                  aria-expanded={modelDropdownOpen}
                  onclick={() => (modelDropdownOpen = !modelDropdownOpen)}
                  class="mt-1 flex h-9 w-full items-center justify-between gap-2 rounded-xl bg-base-100 px-3 text-left text-[12px] text-base-content ring-1 ring-base-content/10 transition-colors hover:ring-base-content/20 focus:ring-2 focus:ring-primary/50 focus:outline-none"
                >
                  <span class="flex min-w-0 items-center gap-2">
                    <ModelIcon
                      modelId={defaultModel ||
                        selectedProfile?.modelCatalog?.currentModelId ||
                        null}
                      modelName={selectedModelOption?.name ?? null}
                      driverId={selectedProfile?.driverId ?? null}
                      profileName={selectedProfile?.name ?? null}
                      class="h-3.5 w-3.5"
                    />
                    <span class="truncate">
                      {defaultModel
                        ? (selectedModelOption?.name ?? defaultModel)
                        : 'Provider Default'}
                    </span>
                  </span>
                  <ChevronDown
                    class="h-3.5 w-3.5 shrink-0 text-base-content/45 transition-transform {modelDropdownOpen
                      ? 'rotate-180'
                      : ''}"
                  />
                </button>

                {#if modelDropdownOpen}
                  <div
                    role="listbox"
                    aria-label="Default Model"
                    class="absolute left-0 right-0 bottom-full z-40 mb-1.5 max-h-56 overflow-y-auto rounded-2xl bg-base-200 p-1.5 shadow-2xl ring-1 ring-base-content/12"
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={!defaultModel}
                      onclick={() => {
                        handleModelChange('');
                        modelDropdownOpen = false;
                      }}
                      class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors {!defaultModel
                        ? 'bg-primary/15 font-medium text-base-content'
                        : 'text-base-content/80 hover:bg-base-300/65'}"
                    >
                      <span class="flex min-w-0 items-center gap-2">
                        <ModelIcon
                          driverId={selectedProfile?.driverId ?? null}
                          profileName={selectedProfile?.name ?? null}
                          class="h-3.5 w-3.5"
                        />
                        <span class="truncate">Provider Default</span>
                      </span>
                      {#if !defaultModel}
                        <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
                      {/if}
                    </button>
                    {#each availableModels as m (m.id)}
                      {@const isPicked = defaultModel === m.id}
                      <button
                        type="button"
                        role="option"
                        aria-selected={isPicked}
                        onclick={() => {
                          handleModelChange(m.id);
                          modelDropdownOpen = false;
                        }}
                        class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors {isPicked
                          ? 'bg-primary/15 font-medium text-base-content'
                          : 'text-base-content/80 hover:bg-base-300/65'}"
                      >
                        <span class="flex min-w-0 items-center gap-2">
                          <ModelIcon
                            modelId={m.id}
                            modelName={m.name}
                            driverId={selectedProfile?.driverId ?? null}
                            profileName={selectedProfile?.name ?? null}
                            class="h-3.5 w-3.5"
                          />
                          <span class="truncate">{m.name}</span>
                        </span>
                        {#if isPicked}
                          <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
                        {/if}
                      </button>
                    {/each}
                  </div>
                {/if}
              {:else}
                <input
                  id="modal-bot-model"
                  type="text"
                  bind:value={defaultModel}
                  placeholder="Provider default (optional)"
                  class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
                />
              {/if}
            </div>
          </div>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                class="block text-[12px] font-medium text-base-content/80"
                for="modal-bot-autonomy"
              >
                Autonomy Policy
              </label>
              <select
                id="modal-bot-autonomy"
                bind:value={autonomyMode}
                class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
              >
                <option value="workspace_auto">Workspace Auto</option>
                <option value="ask">Ask Every Action</option>
                <option value="full_auto">Full Auto</option>
              </select>
            </div>

            {#if availableReasoningLevels.length > 0}
              <div>
                <label
                  class="block text-[12px] font-medium text-base-content/80"
                  for="modal-bot-reasoning"
                >
                  {reasoningLabel}
                </label>
                <select
                  id="modal-bot-reasoning"
                  bind:value={defaultReasoningLevel}
                  class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
                >
                  <option value="">Provider Default</option>
                  {#each availableReasoningLevels as level (level.id)}
                    <option value={level.id}>{level.name}</option>
                  {/each}
                </select>
              </div>
            {/if}
          </div>
          <p class="-mt-2 text-[11px] leading-relaxed text-base-content/55">
            {autonomyDescriptions[autonomyMode]}
          </p>

          <!-- Collapsible Implementor Defaults for dispatched Code Sessions -->
          <div class="rounded-2xl border border-base-content/7 bg-base-100/70">
            <button
              type="button"
              onclick={() => (implementorDefaultsOpen = !implementorDefaultsOpen)}
              aria-expanded={implementorDefaultsOpen}
              class="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-[12px] font-medium text-base-content/80 transition-colors hover:text-base-content"
            >
              <span class="flex items-center gap-1.5">
                {#if implementorDefaultsOpen}
                  <ChevronDown class="h-3.5 w-3.5 text-base-content/50" />
                {:else}
                  <ChevronRight class="h-3.5 w-3.5 text-base-content/50" />
                {/if}
                <span>Implementor Defaults</span>
              </span>
              <span class="font-mono-tabular truncate text-[11px] font-normal text-base-content/45">
                {implementorDefaultsSummary || 'Optional'}
              </span>
            </button>

            {#if implementorDefaultsOpen}
              <div class="space-y-3 border-t border-base-content/6 px-3.5 pt-3 pb-3.5">
                <p class="text-[11px] leading-snug text-base-content/50">
                  Optional defaults used when this Bot dispatches Agents. Leave blank to inherit the
                  Bot’s or Provider Profile’s defaults.
                </p>

                <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      class="block text-[11.5px] font-medium text-base-content/75"
                      for="modal-bot-code-profile"
                    >
                      Code Provider Profile
                    </label>
                    <select
                      id="modal-bot-code-profile"
                      value={defaultCodeProviderProfileId}
                      onchange={(e) =>
                        handleCodeProfileChange((e.currentTarget as HTMLSelectElement).value)}
                      class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/75 text-[12px]"
                    >
                      <option value="">Use Bot’s Provider Profile</option>
                      {#each workspaceStore.profiles as profile (profile.id)}
                        <option value={profile.id}>{profile.name}</option>
                      {/each}
                    </select>
                  </div>

                  <div>
                    <label
                      class="block text-[11.5px] font-medium text-base-content/75"
                      for="modal-bot-code-model"
                    >
                      Code Model
                    </label>
                    {#if availableCodeModels.length > 0}
                      <select
                        id="modal-bot-code-model"
                        bind:value={defaultCodeModel}
                        class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/75 text-[12px]"
                      >
                        <option value="">Profile default</option>
                        {#if defaultCodeModel && !availableCodeModels.some((m) => m.id === defaultCodeModel)}
                          <option value={defaultCodeModel}>{defaultCodeModel}</option>
                        {/if}
                        {#each availableCodeModels as m (m.id)}
                          <option value={m.id}>{m.name}</option>
                        {/each}
                      </select>
                    {:else}
                      <input
                        id="modal-bot-code-model"
                        type="text"
                        bind:value={defaultCodeModel}
                        placeholder="Profile default (optional)"
                        class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/75 text-[12px]"
                      />
                    {/if}
                  </div>
                </div>

                <div>
                  <label
                    class="block text-[11.5px] font-medium text-base-content/75"
                    for="modal-bot-code-reasoning"
                  >
                    Code Reasoning
                  </label>
                  {#if availableCodeReasoningLevels.length > 0}
                    <select
                      id="modal-bot-code-reasoning"
                      bind:value={defaultCodeReasoningLevel}
                      class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/75 text-[12px]"
                    >
                      <option value="">Profile default</option>
                      {#if defaultCodeReasoningLevel && !availableCodeReasoningLevels.some((r) => r.id === defaultCodeReasoningLevel)}
                        <option value={defaultCodeReasoningLevel}>
                          {defaultCodeReasoningLevel}
                        </option>
                      {/if}
                      {#each availableCodeReasoningLevels as level (level.id)}
                        <option value={level.id}>{level.name}</option>
                      {/each}
                    </select>
                  {:else}
                    <input
                      id="modal-bot-code-reasoning"
                      type="text"
                      bind:value={defaultCodeReasoningLevel}
                      placeholder="Profile default (optional)"
                      class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/75 text-[12px]"
                    />
                  {/if}
                </div>
              </div>
            {/if}
          </div>

          {#if isEditMode && policyRules.length > 0}
            <div class="space-y-2 rounded-2xl bg-base-100/70 p-3 text-[11px]">
              <div class="font-medium text-base-content/75">
                Saved Policy Rules ({policyRules.length})
              </div>
              <div class="max-h-28 space-y-1.5 overflow-y-auto">
                {#each policyRules as rule (rule.id)}
                  <div
                    class="flex items-center justify-between gap-2 rounded-xl bg-base-200/75 px-2.5 py-1.5"
                  >
                    <div class="flex min-w-0 items-center gap-1.5">
                      <Badge
                        tone={rule.effect === 'allow'
                          ? 'ok'
                          : rule.effect === 'deny'
                            ? 'err'
                            : 'warn'}
                      >
                        {rule.effect}
                      </Badge>
                      <span class="font-mono-tabular text-base-content/50">{rule.category}</span>
                      <span class="font-mono-tabular truncate text-base-content/85">
                        {rule.pattern}
                      </span>
                    </div>
                    <button
                      type="button"
                      onclick={() => removePolicyRule(rule.id)}
                      title="Remove rule"
                      aria-label="Remove policy rule"
                      class="btn btn-ghost btn-xs btn-circle text-base-content/45 hover:text-error"
                    >
                      <X class="h-3 w-3" />
                    </button>
                  </div>
                {/each}
              </div>
            </div>
          {/if}

          <div>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <label
                class="block text-[12px] font-medium text-base-content/80"
                for="modal-bot-instructions"
              >
                {overrideBasePrompt
                  ? 'Bot Instructions (Replaces App Base Prompt)'
                  : 'Bot Instructions'}
              </label>
              <div class="flex items-center gap-2.5">
                <button
                  type="button"
                  onclick={applyEngineeringManagerStarter}
                  data-testid="insert-em-starter-btn"
                  class="inline-flex items-center gap-1 text-[11px] font-medium text-base-content/60 transition-colors hover:text-primary"
                  title="Insert editable Engineering Manager markdown instructions"
                >
                  <ClipboardList class="h-3 w-3" />
                  Engineering Manager starter
                </button>
                {#if overrideBasePrompt && appBasePrompt}
                  <button
                    type="button"
                    onclick={copyBasePromptIntoInstructions}
                    class="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                  >
                    <Copy class="h-3 w-3" />
                    Copy App Base Prompt
                  </button>
                {/if}
              </div>
            </div>
            <textarea
              id="modal-bot-instructions"
              rows="4"
              bind:value={instructions}
              placeholder={overrideBasePrompt
                ? 'Write the full custom baseline & role instructions for this Bot (Workspace App Base Prompt will be omitted)...'
                : 'Optional role instructions appended below the Workspace App Base Prompt...'}
              class="textarea mt-1 w-full resize-y rounded-2xl bg-base-100 text-[12px] leading-relaxed"
            ></textarea>
          </div>

          <div class="space-y-2.5 rounded-2xl bg-base-100/70 p-3.5 text-[12px]">
            <label class="flex cursor-pointer items-center justify-between gap-3">
              <span>
                <span class="block text-base-content/85">Override App Base Prompt</span>
                <span class="block text-[11px] text-base-content/50">
                  {#if overrideBasePrompt}
                    Workspace App Base Prompt is excluded for this Bot; sends override mode when
                    supported by the ACP Driver.
                  {:else}
                    Inherits Workspace App Base Prompt before this Bot’s instructions.
                  {/if}
                </span>
              </span>
              <input
                type="checkbox"
                class="toggle toggle-primary toggle-xs shrink-0"
                bind:checked={overrideBasePrompt}
              />
            </label>

            {#if appBasePrompt}
              <div class="pt-0.5">
                <button
                  type="button"
                  onclick={() => (showBasePromptPreview = !showBasePromptPreview)}
                  class="text-[11px] font-medium text-base-content/55 hover:text-base-content"
                >
                  {showBasePromptPreview ? 'Hide' : 'View'} current Workspace App Base Prompt
                  {#if overrideBasePrompt}
                    <span class="text-warning">(currently bypassed)</span>
                  {/if}
                </button>
                {#if showBasePromptPreview}
                  <pre
                    class="font-mono-tabular mt-1.5 max-h-28 overflow-auto rounded-xl bg-base-200/80 p-2.5 text-[11px] leading-relaxed whitespace-pre-wrap {overrideBasePrompt
                      ? 'text-base-content/40 line-through'
                      : 'text-base-content/75'}">{appBasePrompt}</pre>
                {/if}
              </div>
            {/if}

            <div class="h-px bg-base-content/6"></div>

            <label class="flex cursor-pointer items-center justify-between gap-3">
              <span>
                <span class="block text-base-content/85">OS execution isolation (Seatbelt)</span>
                <span class="block text-[11px] text-base-content/50">
                  Restricts subprocess file writes to this Bot’s home and shared/.
                </span>
              </span>
              <input
                type="checkbox"
                class="toggle toggle-primary toggle-xs shrink-0"
                bind:checked={isolationEnabled}
              />
            </label>
          </div>
        </div>

        <div
          class="flex shrink-0 items-center justify-between gap-2 border-t border-base-content/8 px-6 py-4"
        >
          <div>
            {#if isEditMode}
              {#if confirmDelete}
                <div class="flex items-center gap-1.5">
                  <Button variant="danger" size="xs" disabled={deleting} onclick={handleDeleteBot}>
                    {deleting ? 'Deleting...' : 'Confirm Delete'}
                  </Button>
                  <Button variant="ghost" size="xs" onclick={() => (confirmDelete = false)}>
                    Keep
                  </Button>
                </div>
              {:else}
                <Button variant="ghost" size="xs" onclick={() => (confirmDelete = true)}>
                  <Trash2 class="h-3.5 w-3.5 text-error/80" />
                  <span class="text-error/85">Delete Bot</span>
                </Button>
              {/if}
            {/if}
          </div>

          <div class="flex items-center gap-2">
            <Button variant="ghost" size="sm" onclick={close}>Cancel</Button>
            <Button type="submit" variant="primary" size="sm" disabled={submitting}>
              {#if isEditMode}
                {submitting ? 'Saving...' : 'Save Changes'}
              {:else}
                {submitting ? 'Creating...' : 'Create Bot'}
              {/if}
            </Button>
          </div>
        </div>
      </form>
    {/if}
  </div>
</div>
