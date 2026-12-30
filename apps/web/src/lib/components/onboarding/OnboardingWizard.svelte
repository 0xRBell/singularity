<script lang="ts">
  import type { AutonomyMode, BotAvatar, HorizonAvatarVariant } from '@singularity/contracts';
  import { Check, Copy, FolderOpen, Plus, RefreshCw, ShieldCheck } from '@lucide/svelte';
  import type { AuthFlowInfo, DetectedDriver } from '$lib/api/types';
  import { desktopBridge } from '$lib/desktop-bridge';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import HorizonMascot from '$lib/components/ui/HorizonMascot.svelte';
  import ModelIcon from '$lib/components/ui/ModelIcon.svelte';
  import AvatarPicker from '$lib/components/workbench/AvatarPicker.svelte';

  let step = $state<1 | 2 | 3>(1);

  // Step 1: Workspace
  let workspaceName = $state('Singularity');
  let workspacePath = $state('~/Singularity');
  let launchAtLogin = $state(false);
  let initializing = $state(false);

  // Step 2: Providers
  let scanningDrivers = $state(false);
  let testingProfileIds = $state<Record<string, boolean>>({});
  let connectingDriverId = $state<string | null>(null);
  let testErrors = $state<Record<string, string>>({});
  let authHints = $state<Record<string, AuthFlowInfo>>({});
  let copiedCommandId = $state<string | null>(null);

  // Custom ACP provider form
  let showCustomForm = $state(false);
  let customName = $state('Custom ACP');
  let customCommand = $state('');
  let customArgs = $state('');
  let addingCustom = $state(false);

  // Step 3: First Bot
  let botName = $state('Architect');
  let botSlug = $state('architect');
  let slugEditedManually = $state(false);
  let botAvatar = $state<BotAvatar>({ kind: 'horizon', value: 'cobalt' });
  let botInstructions = $state(
    'You are my engineering teammate. Be concise, explain trade-offs clearly, and verify changes before finishing.',
  );
  let selectedProfileId = $state('');
  let autonomyMode = $state<AutonomyMode>('workspace_auto');
  let creatingBot = $state(false);

  let stepError = $state<string | null>(null);

  let availableOnboardingDrivers = $derived(
    workspaceStore.drivers.filter(
      (d) => d.id !== 'custom-acp' && !workspaceStore.profiles.some((p) => p.driverId === d.id),
    ),
  );

  const botPresets: Array<{
    label: string;
    name: string;
    slug: string;
    horizonVariant: HorizonAvatarVariant;
    instructions: string;
    autonomy: AutonomyMode;
  }> = [
    {
      label: 'Architect',
      name: 'Architect',
      slug: 'architect',
      horizonVariant: 'cobalt',
      instructions:
        'You are my engineering teammate. Be concise, explain trade-offs clearly, and verify changes before finishing.',
      autonomy: 'workspace_auto',
    },
    {
      label: 'Generalist',
      name: 'Generalist',
      slug: 'generalist',
      horizonVariant: 'classic',
      instructions:
        'You are a thoughtful generalist teammate. Help research, draft docs, organize Workspace files, and break down ambiguous tasks.',
      autonomy: 'ask',
    },
  ];

  $effect(() => {
    if (workspaceStore.initialized && step === 1) {
      step = workspaceStore.profiles.length > 0 ? 3 : 2;
    }
  });

  $effect(() => {
    if (!selectedProfileId && workspaceStore.profiles.length > 0) {
      const verified = workspaceStore.profiles.find((p) => p.authStatus === 'authenticated');
      const fallback = verified ?? workspaceStore.profiles[0];
      if (fallback) {
        selectedProfileId = fallback.id;
      }
    }
  });

  function slugify(name: string): string {
    return name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
  }

  function applyPreset(preset: (typeof botPresets)[number]): void {
    botName = preset.name;
    botSlug = preset.slug;
    slugEditedManually = false;
    botAvatar = { kind: 'horizon', value: preset.horizonVariant };
    botInstructions = preset.instructions;
    autonomyMode = preset.autonomy;
  }

  function handleBotNameInput(e: Event): void {
    const val = (e.currentTarget as HTMLInputElement).value;
    botName = val;
    if (!slugEditedManually) {
      botSlug = slugify(val) || 'bot';
    }
  }

  async function pickDirectory(): Promise<void> {
    if (!desktopBridge.canSelectDirectory) return;
    const chosen = await desktopBridge.selectDirectory();
    if (chosen) {
      workspacePath = chosen;
    }
  }

  async function handleInitWorkspace(): Promise<void> {
    stepError = null;
    initializing = true;
    try {
      await workspaceStore.initializeWorkspace({
        name: workspaceName.trim() || 'Singularity',
        rootPath: workspacePath.trim(),
        launchAtLogin,
      });
      await workspaceStore.refreshDrivers().catch(() => {});
      step = 2;
    } catch (err) {
      stepError = err instanceof Error ? err.message : 'Failed to initialize Workspace';
    } finally {
      initializing = false;
    }
  }

  async function handleRescanDrivers(): Promise<void> {
    scanningDrivers = true;
    stepError = null;
    try {
      await workspaceStore.refreshDrivers();
    } catch (err) {
      stepError = err instanceof Error ? err.message : 'Failed to scan Drivers';
    } finally {
      scanningDrivers = false;
    }
  }

  function canConnectDriver(driver: DetectedDriver): boolean {
    return Boolean(driver.detection.installed || driver.detection.adapterAvailable);
  }

  function formatAuthCommand(flow: AuthFlowInfo): string {
    if (flow.command) {
      return [flow.command, ...(flow.args ?? [])].join(' ');
    }
    return flow.methodId ? `ACP authenticate (${flow.methodId})` : 'Authenticate via CLI';
  }

  async function copyText(id: string, text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      copiedCommandId = id;
      setTimeout(() => {
        if (copiedCommandId === id) copiedCommandId = null;
      }, 1500);
    } catch {
      // Clipboard unavailable
    }
  }

  async function handleConnectDriver(driver: DetectedDriver): Promise<void> {
    connectingDriverId = driver.id;
    stepError = null;
    try {
      let profile = workspaceStore.profiles.find((p) => p.driverId === driver.id);
      if (!profile) {
        profile = await workspaceStore.createProfile({
          driverId: driver.id,
          name: driver.displayName,
        });
      }
      await handleTestProfile(profile.id);
      selectedProfileId = profile.id;
    } catch (err) {
      stepError = err instanceof Error ? err.message : 'Failed to configure Provider Profile';
    } finally {
      connectingDriverId = null;
    }
  }

  async function handleAddCustomProvider(): Promise<void> {
    const cmd = customCommand.trim();
    if (!cmd) {
      stepError = 'Enter a command path or binary name for the custom ACP Driver.';
      return;
    }
    stepError = null;
    addingCustom = true;
    try {
      const args = customArgs
        .trim()
        .split(/\s+/)
        .filter((s) => s.length > 0);
      const profile = await workspaceStore.createProfile({
        driverId: 'custom-acp',
        name: customName.trim() || 'Custom ACP',
        commandOverride: cmd,
        args,
      });
      showCustomForm = false;
      customCommand = '';
      customArgs = '';
      selectedProfileId = profile.id;
      await handleTestProfile(profile.id);
    } catch (err) {
      stepError = err instanceof Error ? err.message : 'Failed to add custom Provider Profile';
    } finally {
      addingCustom = false;
    }
  }

  async function handleTestProfile(profileId: string): Promise<void> {
    testingProfileIds = { ...testingProfileIds, [profileId]: true };
    const nextErr = { ...testErrors };
    delete nextErr[profileId];
    testErrors = nextErr;
    try {
      const res = await workspaceStore.testProfile(profileId);
      if (!res.ok && res.error) {
        testErrors = { ...testErrors, [profileId]: res.error };
      }
      if (res.profile?.authStatus === 'needs_login') {
        const auth = await workspaceStore.startProviderAuth(profileId).catch(() => null);
        if (auth) {
          authHints = { ...authHints, [profileId]: auth.authFlow };
        }
      } else {
        const nextHints = { ...authHints };
        delete nextHints[profileId];
        authHints = nextHints;
      }
    } catch (err) {
      testErrors = {
        ...testErrors,
        [profileId]: err instanceof Error ? err.message : 'Connection test failed',
      };
    } finally {
      const next = { ...testingProfileIds };
      delete next[profileId];
      testingProfileIds = next;
    }
  }

  async function handleCreateFirstBot(): Promise<void> {
    stepError = null;
    if (!selectedProfileId) {
      stepError = 'Select a Provider Profile for your first Bot.';
      return;
    }
    const cleanSlug = slugify(botSlug);
    if (!cleanSlug) {
      stepError = 'Bot handle must contain lowercase letters or numbers.';
      return;
    }

    creatingBot = true;
    try {
      const bot = await workspaceStore.createBot({
        name: botName.trim() || 'Architect',
        slug: cleanSlug,
        avatar: botAvatar,
        defaultProviderProfileId: selectedProfileId,
        instructions: botInstructions.trim(),
        autonomyPolicy: { mode: autonomyMode, rules: [] },
      });
      const conv = await conversationsStore.openDirectChatForBot(bot);
      uiStore.selectBotChat(bot.id, conv.id);
    } catch (err) {
      stepError = err instanceof Error ? err.message : 'Failed to create Bot';
    } finally {
      creatingBot = false;
    }
  }
</script>

<div class="flex min-h-full w-full items-center justify-center p-6 pt-12">
  <div
    class="floating-panel w-full max-w-[600px] rounded-2xl border border-base-content/8 bg-base-200/92 p-7"
  >
    <div class="flex items-start justify-between gap-4">
      <div>
        <h1 class="text-[18px] font-semibold tracking-tight text-base-content">
          Set up Singularity
        </h1>
        <p class="mt-0.5 text-[13px] text-base-content/55">
          {#if step === 1}
            Confirm your local Workspace directory
          {:else if step === 2}
            Connect a BYO-subscription ACP Provider Profile
          {:else}
            Create your first persistent AI Bot
          {/if}
        </p>
      </div>
      <Badge tone="neutral">{step} / 3</Badge>
    </div>

    <ul class="steps steps-horizontal mt-5 w-full text-[11px]">
      <li class="step {step >= 1 ? 'step-primary' : ''}">Workspace</li>
      <li class="step {step >= 2 ? 'step-primary' : ''}">Providers</li>
      <li class="step {step >= 3 ? 'step-primary' : ''}">First Bot</li>
    </ul>

    {#if stepError}
      <div class="alert alert-error alert-soft mt-5 rounded-2xl py-2.5 text-[12px]">
        <span>{stepError}</span>
      </div>
    {/if}

    {#if step === 1}
      <div class="mt-6 space-y-4">
        <div>
          <label class="block text-[12px] font-medium text-base-content/80" for="ws-name">
            Workspace Name
          </label>
          <input
            id="ws-name"
            type="text"
            bind:value={workspaceName}
            class="input input-sm mt-1.5 h-10 w-full rounded-xl bg-base-100 text-[13px]"
          />
        </div>

        <div>
          <label class="block text-[12px] font-medium text-base-content/80" for="ws-path">
            Workspace Folder
          </label>
          <div class="mt-1.5 flex gap-2">
            <input
              id="ws-path"
              type="text"
              bind:value={workspacePath}
              class="input input-sm font-mono-tabular h-10 min-w-0 flex-1 rounded-xl bg-base-100 text-[12px]"
            />
            {#if desktopBridge.canSelectDirectory}
              <Button variant="secondary" size="md" onclick={pickDirectory}>
                <FolderOpen class="h-3.5 w-3.5" />
                Browse
              </Button>
            {/if}
          </div>
          <p class="mt-1.5 text-[11px] text-base-content/50">
            Stores <span class="font-mono-tabular">shared/</span>,
            <span class="font-mono-tabular">bots/</span>, and
            <span class="font-mono-tabular">services/</span> locally.
          </p>
        </div>

        {#if desktopBridge.canManageDesktopLifecycle}
          <label
            class="flex cursor-pointer items-center justify-between rounded-2xl bg-base-100/70 px-4 py-3 text-[13px]"
          >
            <span class="text-base-content/85">Start Singularity daemon at login</span>
            <input
              type="checkbox"
              class="toggle toggle-primary toggle-sm"
              bind:checked={launchAtLogin}
            />
          </label>
        {/if}

        <div class="flex justify-end pt-2">
          <Button variant="primary" size="md" disabled={initializing} onclick={handleInitWorkspace}>
            {initializing ? 'Initializing...' : 'Continue'}
          </Button>
        </div>
      </div>
    {:else if step === 2}
      <div class="mt-6 space-y-5">
        {#if workspaceStore.profiles.length > 0}
          <section class="space-y-2.5">
            <div class="text-[11px] font-semibold tracking-wider text-base-content/50 uppercase">
              Configured Provider Profiles ({workspaceStore.profiles.length})
            </div>

            {#each workspaceStore.profiles as profile (profile.id)}
              {@const isTesting = Boolean(testingProfileIds[profile.id])}
              {@const authFlow = authHints[profile.id]}
              <div class="rounded-2xl bg-base-100/90 p-3.5 ring-1 ring-base-content/8">
                <div class="flex items-center justify-between gap-3">
                  <div class="min-w-0">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="text-[13px] font-semibold text-base-content">
                        {profile.name}
                      </span>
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
                        <Badge tone="neutral">Pending test</Badge>
                      {/if}
                    </div>
                    {#if profile.commandOverride}
                      <div class="font-mono-tabular mt-1 truncate text-[11px] text-base-content/50">
                        {profile.commandOverride}
                        {profile.args.join(' ')}
                      </div>
                    {/if}
                  </div>

                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={isTesting}
                    onclick={() => handleTestProfile(profile.id)}
                  >
                    {isTesting ? 'Testing...' : 'Test'}
                  </Button>
                </div>

                {#if profile.authStatus === 'authenticated'}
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
                      <Badge tone="neutral">MCP</Badge>
                    {/if}
                  </div>
                {/if}

                {#if authFlow}
                  {@const cmdText = formatAuthCommand(authFlow)}
                  <div
                    class="mt-2.5 flex items-center justify-between gap-2 rounded-xl bg-warning/10 px-3 py-2 text-[11px] text-base-content/85 ring-1 ring-warning/25"
                  >
                    <span class="font-mono-tabular truncate">
                      Run in terminal: <strong>{cmdText}</strong>
                    </span>
                    <button
                      type="button"
                      onclick={() => copyText(profile.id, cmdText)}
                      class="btn btn-ghost btn-xs rounded-full gap-1 px-2"
                    >
                      {#if copiedCommandId === profile.id}
                        <Check class="h-3 w-3 text-success" />
                        Copied
                      {:else}
                        <Copy class="h-3 w-3" />
                        Copy
                      {/if}
                    </button>
                  </div>
                {/if}

                {#if testErrors[profile.id]}
                  <div class="mt-2 text-[11px] text-error">{testErrors[profile.id]}</div>
                {/if}
              </div>
            {/each}
          </section>
        {/if}

        <section class="space-y-2.5">
          <div class="flex items-center justify-between">
            <span class="text-[11px] font-semibold tracking-wider text-base-content/50 uppercase">
              Detected ACP Drivers
            </span>
            <div class="flex items-center gap-1.5">
              <Button variant="ghost" size="xs" onclick={() => (showCustomForm = !showCustomForm)}>
                <Plus class="h-3 w-3" />
                Custom ACP
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={scanningDrivers}
                onclick={handleRescanDrivers}
              >
                <RefreshCw class="h-3 w-3 {scanningDrivers ? 'animate-spin' : ''}" />
                Rescan
              </Button>
            </div>
          </div>

          {#if showCustomForm}
            <div class="space-y-3 rounded-2xl bg-base-100/90 p-4 ring-1 ring-primary/25">
              <div class="text-[12px] font-semibold text-base-content">
                Add Custom ACP Provider Profile
              </div>
              <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div>
                  <label class="block text-[11px] text-base-content/55" for="custom-name">
                    Profile Name
                  </label>
                  <input
                    id="custom-name"
                    type="text"
                    bind:value={customName}
                    class="input input-sm mt-1 w-full rounded-xl bg-base-200/70 text-[12px]"
                  />
                </div>
                <div>
                  <label class="block text-[11px] text-base-content/55" for="custom-cmd">
                    Command
                  </label>
                  <input
                    id="custom-cmd"
                    type="text"
                    placeholder="e.g. agy or /usr/local/bin/my-acp"
                    bind:value={customCommand}
                    class="input input-sm font-mono-tabular mt-1 w-full rounded-xl bg-base-200/70 text-[12px]"
                  />
                </div>
              </div>
              <div>
                <label class="block text-[11px] text-base-content/55" for="custom-args">
                  Arguments (space-separated, optional)
                </label>
                <input
                  id="custom-args"
                  type="text"
                  placeholder="e.g. acp --stdio"
                  bind:value={customArgs}
                  class="input input-sm font-mono-tabular mt-1 w-full rounded-xl bg-base-200/70 text-[12px]"
                />
              </div>
              <div class="flex justify-end gap-2">
                <Button variant="ghost" size="xs" onclick={() => (showCustomForm = false)}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  size="xs"
                  disabled={addingCustom}
                  onclick={handleAddCustomProvider}
                >
                  {addingCustom ? 'Adding...' : 'Add & Test'}
                </Button>
              </div>
            </div>
          {/if}

          <div class="space-y-2">
            {#if workspaceStore.drivers.length === 0}
              <div class="rounded-2xl bg-base-100/60 p-4 text-[12px] text-base-content/55">
                No ACP Drivers detected yet. Ensure <span class="font-mono-tabular">agy</span>,
                <span class="font-mono-tabular">claude</span>,
                <span class="font-mono-tabular">codex</span>,
                <span class="font-mono-tabular">grok</span>, or
                <span class="font-mono-tabular">opencode</span> is installed and click Rescan.
              </div>
            {:else if availableOnboardingDrivers.length === 0}
              <div class="rounded-2xl bg-base-100/60 p-4 text-[12px] text-base-content/55">
                All detected built-in Drivers are already configured above.
              </div>
            {:else}
              {#each availableOnboardingDrivers as driver (driver.id)}
                {@const isConnecting = connectingDriverId === driver.id}
                <div class="rounded-2xl bg-base-100/75 p-3.5 ring-1 ring-base-content/6">
                  <div class="flex items-center justify-between gap-3">
                    <div class="min-w-0">
                      <div class="flex flex-wrap items-center gap-2">
                        <ModelIcon
                          driverId={driver.id}
                          profileName={driver.displayName}
                          class="h-4 w-4"
                        />
                        <span class="text-[13px] font-medium text-base-content">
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
                        <div
                          class="font-mono-tabular mt-1 truncate text-[11px] text-base-content/45"
                        >
                          {[driver.detection.version, driver.detection.binaryPath]
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                      {/if}
                    </div>

                    <Button
                      variant="primary"
                      size="sm"
                      disabled={!canConnectDriver(driver) || isConnecting}
                      onclick={() => handleConnectDriver(driver)}
                    >
                      {isConnecting ? 'Connecting...' : 'Connect'}
                    </Button>
                  </div>
                </div>
              {/each}
            {/if}
          </div>
        </section>

        <div class="flex items-center justify-between pt-2">
          <Button variant="ghost" size="md" onclick={() => (step = 1)}>Back</Button>
          <Button
            variant="primary"
            size="md"
            disabled={workspaceStore.profiles.length === 0}
            onclick={() => (step = 3)}
          >
            Continue
          </Button>
        </div>
      </div>
    {:else}
      <div class="mt-6 space-y-4">
        <div class="flex items-center justify-between">
          <span class="text-[12px] font-medium text-base-content/75">Starter Templates</span>
          <div class="flex gap-1.5">
            {#each botPresets as preset (preset.slug)}
              <Button variant="outline" size="xs" onclick={() => applyPreset(preset)}>
                <HorizonMascot variantId={preset.horizonVariant} class="h-3.5 w-3.5" />
                <span>{preset.label}</span>
              </Button>
            {/each}
          </div>
        </div>

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_160px]">
          <div>
            <label class="block text-[12px] font-medium text-base-content/80" for="bot-name">
              Bot Name
            </label>
            <input
              id="bot-name"
              type="text"
              value={botName}
              oninput={handleBotNameInput}
              class="input input-sm mt-1.5 h-10 w-full rounded-xl bg-base-100 text-[13px]"
            />
          </div>

          <div>
            <label class="block text-[12px] font-medium text-base-content/80" for="bot-slug">
              @handle
            </label>
            <input
              id="bot-slug"
              type="text"
              value={botSlug}
              oninput={(e) => {
                slugEditedManually = true;
                botSlug = (e.currentTarget as HTMLInputElement).value;
              }}
              class="input input-sm font-mono-tabular mt-1.5 h-10 w-full rounded-xl bg-base-100 text-[12px]"
            />
          </div>
        </div>

        <AvatarPicker
          value={botAvatar}
          {botName}
          providerProfileId={selectedProfileId}
          onChange={(next) => (botAvatar = next)}
        />

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label class="block text-[12px] font-medium text-base-content/80" for="bot-profile">
              Default Provider Profile
            </label>
            <select
              id="bot-profile"
              bind:value={selectedProfileId}
              class="select select-sm mt-1.5 h-10 w-full rounded-xl bg-base-100 text-[12px]"
            >
              {#each workspaceStore.profiles as profile (profile.id)}
                <option value={profile.id}>
                  {profile.name} ({profile.authStatus})
                </option>
              {/each}
            </select>
          </div>

          <div>
            <label class="block text-[12px] font-medium text-base-content/80" for="bot-autonomy">
              Autonomy Policy
            </label>
            <select
              id="bot-autonomy"
              bind:value={autonomyMode}
              class="select select-sm mt-1.5 h-10 w-full rounded-xl bg-base-100 text-[12px]"
            >
              <option value="workspace_auto">Workspace Auto (Recommended)</option>
              <option value="ask">Ask Every Action</option>
              <option value="full_auto">Full Auto</option>
            </select>
          </div>
        </div>

        <div>
          <label class="block text-[12px] font-medium text-base-content/80" for="bot-instructions">
            Instructions
          </label>
          <textarea
            id="bot-instructions"
            rows="3"
            bind:value={botInstructions}
            class="textarea mt-1.5 w-full resize-none rounded-2xl bg-base-100 text-[12px] leading-relaxed"
          ></textarea>
        </div>

        <div class="flex items-center justify-between pt-2">
          <Button variant="ghost" size="md" onclick={() => (step = 2)}>Back</Button>
          <Button variant="primary" size="md" disabled={creatingBot} onclick={handleCreateFirstBot}>
            <ShieldCheck class="h-3.5 w-3.5" />
            {creatingBot ? 'Launching...' : 'Launch Workbench'}
          </Button>
        </div>
      </div>
    {/if}
  </div>
</div>
