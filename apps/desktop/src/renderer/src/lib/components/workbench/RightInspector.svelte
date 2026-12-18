<script lang="ts">
  import {
    Blocks,
    FileText,
    FolderOpen,
    Hash,
    Info,
    MessageSquare,
    Pencil,
    Shield,
    Users,
    X,
  } from '@lucide/svelte';
  import { countEnabledMcpForBot, isSkillEnabledForBot } from '$lib/plugins-helpers';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';
  import ModelIcon from '$lib/components/ui/ModelIcon.svelte';
  import FileBrowser from './FileBrowser.svelte';
  import ThreadView from './ThreadView.svelte';

  let selectedBot = $derived(
    workspaceStore.bots.find((b) => b.id === uiStore.selectedBotId) ?? null,
  );
  let selectedConversation = $derived(
    conversationsStore.findById(uiStore.selectedConversationId) ?? null,
  );
  let activeThread = $derived(
    conversationsStore.findById(uiStore.activeThreadId) ?? null,
  );
  let selectedBotProfile = $derived(
    selectedBot
      ? workspaceStore.profiles.find((p) => p.id === selectedBot.defaultProviderProfileId)
      : null,
  );
  let channelMembers = $derived.by(() => {
    if (!selectedConversation || selectedConversation.kind !== 'channel') return [];
    const members = conversationsStore.membersByConversation[selectedConversation.id] ?? [];
    const botIds = new Set(
      members.filter((m) => m.actorKind === 'bot').map((m) => m.actorId),
    );
    return workspaceStore.bots.filter((b) => botIds.has(b.id));
  });
  let conversationThreads = $derived(
    selectedConversation
      ? conversationsStore.threadsForConversation(selectedConversation.id)
      : [],
  );
  let selectedBotActiveMcpCount = $derived(
    selectedBot ? countEnabledMcpForBot(pluginsStore.mcpServers, selectedBot) : 0,
  );
  let selectedBotActiveSkillsCount = $derived.by(() => {
    if (!selectedBot) return 0;
    const list = pluginsStore.getSkillsForBot(selectedBot.id);
    return list.filter((s) => !s.shadowedBy && s.enabled && isSkillEnabledForBot(s.name, selectedBot))
      .length;
  });
</script>

<aside
  class="floating-panel flex h-full w-[296px] xl:w-[336px] shrink-0 flex-col rounded-2xl border border-base-content/8 bg-base-200/95 p-3.5 text-[13px]"
>
  <div class="mb-3 flex items-center gap-1.5">
    <div
      class="flex flex-1 items-center gap-0.5 rounded-xl border border-base-content/6 bg-base-100/70 p-0.5"
    >
      <button
        type="button"
        onclick={() => uiStore.setInspectorTab('details')}
        class="flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-[11px] font-medium transition-colors {uiStore.inspectorTab ===
        'details'
          ? 'bg-base-300/90 text-base-content'
          : 'text-base-content/55 hover:text-base-content'}"
      >
        <Info class="h-3 w-3" />
        <span>Details</span>
      </button>
      <button
        type="button"
        onclick={() => uiStore.setInspectorTab('thread')}
        class="flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-[11px] font-medium transition-colors {uiStore.inspectorTab ===
        'thread'
          ? 'bg-base-300/90 text-base-content'
          : 'text-base-content/55 hover:text-base-content'}"
      >
        <MessageSquare class="h-3 w-3" />
        <span>Thread</span>
        {#if activeThread}
          <span class="inline-block h-1.5 w-1.5 rounded-full bg-primary"></span>
        {/if}
      </button>
      <button
        type="button"
        onclick={() => uiStore.setInspectorTab('files')}
        class="flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-[11px] font-medium transition-colors {uiStore.inspectorTab ===
        'files'
          ? 'bg-base-300/90 text-base-content'
          : 'text-base-content/55 hover:text-base-content'}"
      >
        <FolderOpen class="h-3 w-3" />
        <span>Files</span>
      </button>
    </div>

    <button
      type="button"
      onclick={() => uiStore.toggleInspector()}
      class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-base-content/45 transition-colors hover:bg-base-300/70 hover:text-base-content"
      title="Close Inspector (Cmd+\)"
      aria-label="Close Inspector"
    >
      <X class="h-3.5 w-3.5" />
    </button>
  </div>

  {#if uiStore.inspectorTab === 'files'}
    <FileBrowser />
  {:else if uiStore.inspectorTab === 'thread'}
    {#if activeThread}
      <ThreadView thread={activeThread} />
    {:else}
      <div class="flex flex-1 flex-col justify-between">
        <div class="space-y-2.5 overflow-y-auto">
          {#if conversationThreads.length > 0}
            <div class="px-1 text-[11px] font-medium tracking-wide text-base-content/45">
              Active Threads
            </div>
            {#each conversationThreads as t (t.id)}
              <button
                type="button"
                onclick={async () => {
                  await conversationsStore.openConversation(t.id);
                  uiStore.openThread(t.id);
                }}
                class="flex w-full items-center gap-2 rounded-xl border border-base-content/7 bg-base-100/80 px-3 py-2.5 text-left text-[12px] transition-colors hover:bg-base-100"
              >
                <MessageSquare class="h-3.5 w-3.5 shrink-0 text-primary" />
                <span class="truncate text-base-content">{t.title}</span>
              </button>
            {/each}
          {:else}
            <p class="px-1 pt-2 text-[12px] leading-relaxed text-base-content/50">
              Hover any message in a Channel or Direct Chat and click
              <span class="font-medium text-base-content/80">Reply in Thread</span> to branch a
              focused sub-conversation here.
            </p>
          {/if}
        </div>
      </div>
    {/if}
  {:else if selectedConversation?.kind === 'channel' && uiStore.activeView === 'chat'}
    <div class="space-y-3.5 overflow-y-auto">
      <div class="rounded-xl border border-base-content/7 bg-base-100/75 p-4">
        <div class="flex items-center gap-3">
          <div
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-base-200 text-base-content/75 ring-1 ring-base-content/6"
          >
            <Hash class="h-4.5 w-4.5" />
          </div>
          <div class="min-w-0">
            <div class="truncate text-[14px] font-semibold text-base-content">
              #{selectedConversation.title}
            </div>
            <div class="truncate text-[11px] text-base-content/50">
              {selectedConversation.topic || 'Shared multi-bot Channel'}
            </div>
          </div>
        </div>

        <div class="mt-3.5 space-y-2 border-t border-base-content/6 pt-3 text-[12px]">
          <div class="flex items-center justify-between">
            <span class="text-base-content/50">Addressing</span>
            <Badge tone="neutral">
              {selectedConversation.defaultResponderBotId
                ? `Default @${workspaceStore.bots.find((b) => b.id === selectedConversation.defaultResponderBotId)?.slug ?? 'bot'}`
                : '@mention / @all'}
            </Badge>
          </div>
          <div class="flex items-center justify-between">
            <span class="text-base-content/50">Threads</span>
            <span class="font-mono-tabular text-base-content/75">{conversationThreads.length}</span>
          </div>
        </div>
      </div>

      <div class="rounded-xl border border-base-content/7 bg-base-100/75 p-4">
        <div
          class="flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-base-content/45"
        >
          <Users class="h-3 w-3" />
          Member Bots ({channelMembers.length})
        </div>
        {#if channelMembers.length === 0}
          <p class="mt-2 text-[12px] text-base-content/50">No Bots added yet.</p>
        {:else}
          <div class="mt-2.5 space-y-2">
            {#each channelMembers as member (member.id)}
              {@const memberProfile = workspaceStore.profiles.find(
                (p) => p.id === member.defaultProviderProfileId,
              )}
              <div class="flex items-center justify-between gap-2 text-[12px]">
                <span class="flex min-w-0 items-center gap-2">
                  <BotAvatar
                    avatar={member.avatar}
                    name={member.name}
                    seed={member.id}
                    status={conversationsStore.botStatuses[member.id] ?? 'idle'}
                    size="xs"
                  />
                  <span class="font-mono-tabular truncate text-base-content">@{member.slug}</span>
                </span>
                {#if memberProfile}
                  <span class="truncate text-[10px] text-base-content/45">{memberProfile.name}</span>
                {/if}
              </div>
            {/each}
          </div>
        {/if}
      </div>
    </div>
  {:else if selectedBot && uiStore.activeView === 'chat'}
    <div class="space-y-3.5 overflow-y-auto">
      <div class="rounded-xl border border-base-content/7 bg-base-100/75 p-4">
        <div class="flex min-w-0 items-center gap-3">
          <BotAvatar
            avatar={selectedBot.avatar}
            name={selectedBot.name}
            seed={selectedBot.id}
            status={conversationsStore.botStatuses[selectedBot.id] ?? 'idle'}
            size="lg"
            framed={true}
          />
          <div class="min-w-0">
            <div class="truncate text-[14px] font-semibold text-base-content">
              {selectedBot.name}
            </div>
            <div class="font-mono-tabular truncate text-[11px] text-base-content/50">
              @{selectedBot.slug}
            </div>
          </div>
        </div>

        {#if selectedBot.description}
          <p class="mt-2.5 text-[12px] leading-relaxed text-base-content/65">
            {selectedBot.description}
          </p>
        {/if}

        <div class="mt-3.5 space-y-2 border-t border-base-content/6 pt-3 text-[12px]">
          <div class="flex items-center justify-between gap-2">
            <span class="text-base-content/50">Autonomy</span>
            <Badge tone="accent">{selectedBot.autonomyPolicy.mode}</Badge>
          </div>
          <div class="flex items-center justify-between gap-2">
            <span class="text-base-content/50">Provider</span>
            <Badge tone="neutral">
              {selectedBotProfile?.name ?? selectedBot.defaultProviderProfileId}
            </Badge>
          </div>
          {#if selectedBot.defaultModel}
            {@const botModelObj = selectedBotProfile?.modelCatalog?.models.find(
              (m) => m.id === selectedBot.defaultModel,
            )}
            <div class="flex items-center justify-between gap-2">
              <span class="text-base-content/50">Default Model</span>
              <span class="inline-flex min-w-0 items-center gap-1.5 text-[11px] text-base-content/80">
                <ModelIcon
                  modelId={selectedBot.defaultModel}
                  modelName={botModelObj?.name}
                  driverId={selectedBotProfile?.driverId}
                  profileName={selectedBotProfile?.name}
                  class="h-3.5 w-3.5"
                />
                <span class="font-mono-tabular truncate">
                  {botModelObj?.name ?? selectedBot.defaultModel}
                </span>
              </span>
            </div>
          {/if}
          {#if selectedBot.defaultReasoningLevel}
            <div class="flex items-center justify-between gap-2">
              <span class="text-base-content/50">Reasoning</span>
              <Badge tone="neutral">{selectedBot.defaultReasoningLevel}</Badge>
            </div>
          {/if}
          <div class="flex items-center justify-between gap-2">
            <span class="text-base-content/50">Base Prompt</span>
            <Badge tone={selectedBot.overrideBasePrompt ? 'warn' : 'neutral'}>
              {selectedBot.overrideBasePrompt ? 'Overridden' : 'Inherited'}
            </Badge>
          </div>
          <div class="flex items-center justify-between gap-2">
            <span class="text-base-content/50">Isolation</span>
            <Badge tone={selectedBot.isolationEnabled ? 'ok' : 'neutral'}>
              <Shield class="h-3 w-3" />
              {selectedBot.isolationEnabled ? 'Enabled' : 'Disabled'}
            </Badge>
          </div>
          <div class="flex items-center justify-between gap-2">
            <span class="text-base-content/50">MCP Servers</span>
            <span class="font-mono-tabular text-base-content/75">
              {selectedBotActiveMcpCount} active
            </span>
          </div>
          <div class="flex items-center justify-between gap-2">
            <span class="text-base-content/50">Skills</span>
            <span class="font-mono-tabular text-base-content/75">
              {selectedBotActiveSkillsCount} enabled
            </span>
          </div>
        </div>

        <div class="mt-3 space-y-1.5 border-t border-base-content/6 pt-2.5">
          <button
            type="button"
            onclick={() => uiStore.openEditBotModal(selectedBot.id)}
            class="flex w-full items-center justify-center gap-1.5 rounded-xl border border-base-content/8 bg-base-200/80 px-3 py-1.5 text-[11px] font-medium text-base-content/80 transition-colors hover:bg-base-300/75 hover:text-base-content"
          >
            <Pencil class="h-3.5 w-3.5" />
            <span>Edit Bot Settings</span>
          </button>
          <button
            type="button"
            onclick={() => uiStore.setView('plugins')}
            class="flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-medium text-base-content/60 transition-colors hover:bg-base-300/60 hover:text-base-content"
          >
            <Blocks class="h-3.5 w-3.5" />
            <span>Manage Plugins &amp; MCP</span>
          </button>
        </div>
      </div>

      {#if selectedBot.instructions}
        <div class="rounded-xl border border-base-content/7 bg-base-100/75 p-4">
          <div
            class="flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-base-content/45"
          >
            <FileText class="h-3 w-3" />
            Instructions
          </div>
          <p class="mt-2 text-[12px] leading-relaxed text-base-content/75">
            {selectedBot.instructions}
          </p>
        </div>
      {/if}
    </div>
  {:else if workspaceStore.workspace}
    <div class="rounded-xl border border-base-content/7 bg-base-100/75 p-4">
      <div class="text-[13px] font-semibold">{workspaceStore.workspace.name}</div>
      <div class="font-mono-tabular mt-1.5 break-all text-[11px] text-base-content/50">
        {workspaceStore.workspace.rootPath}
      </div>
    </div>
  {:else}
    <p class="px-1 text-[12px] leading-relaxed text-base-content/50">
      Select a Channel or Bot to inspect its members, Threads, and Workspace files.
    </p>
  {/if}
</aside>
