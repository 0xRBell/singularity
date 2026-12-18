<script lang="ts">
  import { Hash, X } from '@lucide/svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  let title = $state('');
  let topic = $state('');
  let selectedBotIds = $state<string[]>([]);
  let defaultResponderBotId = $state<string>('');
  let submitting = $state(false);
  let errorMsg = $state<string | null>(null);
  let initializedSelection = false;

  $effect(() => {
    if (!initializedSelection && workspaceStore.bots.length > 0) {
      initializedSelection = true;
      selectedBotIds = workspaceStore.bots.map((b) => b.id);
    }
  });

  function toggleBot(botId: string): void {
    if (selectedBotIds.includes(botId)) {
      selectedBotIds = selectedBotIds.filter((id) => id !== botId);
      if (defaultResponderBotId === botId) {
        defaultResponderBotId = '';
      }
    } else {
      selectedBotIds = [...selectedBotIds, botId];
    }
  }

  function close(): void {
    uiStore.newChannelModalOpen = false;
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  }

  async function handleSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    errorMsg = null;
    const cleanTitle = title
      .trim()
      .replace(/^#+/, '')
      .replace(/\s+/g, '-')
      .toLowerCase();
    if (!cleanTitle) {
      errorMsg = 'Enter a Channel name.';
      return;
    }

    submitting = true;
    try {
      const channel = await conversationsStore.createChannel({
        title: cleanTitle,
        topic: topic.trim(),
        memberBotIds: selectedBotIds,
        defaultResponderBotId: defaultResponderBotId || null,
      });
      await conversationsStore.openConversation(channel.id);
      uiStore.selectChannel(channel.id);
      close();
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to create Channel';
    } finally {
      submitting = false;
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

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
    aria-labelledby="new-channel-title"
    class="floating-panel w-full max-w-md rounded-2xl border border-base-content/10 bg-base-200/95 p-6"
  >
    <div class="flex items-center justify-between">
      <div class="flex items-center gap-2">
        <Hash class="h-4 w-4 text-primary" />
        <h2
          id="new-channel-title"
          class="text-[16px] font-semibold tracking-tight text-base-content"
        >
          New Channel
        </h2>
      </div>
      <button
        type="button"
        onclick={close}
        aria-label="Close"
        class="btn btn-ghost btn-sm btn-circle text-base-content/55 hover:text-base-content"
      >
        <X class="h-4 w-4" />
      </button>
    </div>

    {#if errorMsg}
      <div class="alert alert-error alert-soft mt-4 rounded-2xl py-2 text-[12px]">
        <span>{errorMsg}</span>
      </div>
    {/if}

    <form class="mt-4 space-y-4" onsubmit={handleSubmit}>
      <div>
        <label class="block text-[12px] font-medium text-base-content/80" for="modal-chan-name">
          Channel Name
        </label>
        <input
          id="modal-chan-name"
          type="text"
          bind:value={title}
          placeholder="e.g. launch"
          class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-100 text-[13px]"
        />
      </div>

      <div>
        <label class="block text-[12px] font-medium text-base-content/80" for="modal-chan-topic">
          Topic (optional)
        </label>
        <input
          id="modal-chan-topic"
          type="text"
          bind:value={topic}
          placeholder="Coordinate research, drafts, and shipping tasks"
          class="input input-sm mt-1 h-9 w-full rounded-xl bg-base-100 text-[13px]"
        />
      </div>

      <div>
        <span class="block text-[12px] font-medium text-base-content/80">Member Bots</span>
        {#if workspaceStore.bots.length === 0}
          <p class="mt-1.5 text-[12px] text-base-content/50">Create a Bot first.</p>
        {:else}
          <div class="mt-1.5 flex flex-wrap gap-2">
            {#each workspaceStore.bots as bot (bot.id)}
              {@const checked = selectedBotIds.includes(bot.id)}
              <button
                type="button"
                onclick={() => toggleBot(bot.id)}
                class="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-medium transition-colors {checked
                  ? 'bg-primary/15 text-primary ring-1 ring-primary/40'
                  : 'bg-base-100 text-base-content/65 ring-1 ring-base-content/8 hover:text-base-content'}"
              >
                <BotAvatar
                  avatar={bot.avatar}
                  name={bot.name}
                  seed={bot.id}
                  size="xs"
                  showStatusBadge={false}
                />
                <span class="font-mono-tabular">@{bot.slug}</span>
              </button>
            {/each}
          </div>
        {/if}
      </div>

      <div>
        <label
          class="block text-[12px] font-medium text-base-content/80"
          for="modal-chan-responder"
        >
          Default Responder (optional)
        </label>
        <p class="mt-0.5 text-[11px] text-base-content/50">
          Leave empty so Bots only wake on explicit @botname or @all mentions.
        </p>
        <select
          id="modal-chan-responder"
          bind:value={defaultResponderBotId}
          class="select select-sm mt-1.5 h-9 w-full rounded-xl bg-base-100 text-[12px]"
        >
          <option value="">None (explicit @mentions only)</option>
          {#each workspaceStore.bots.filter((b) => selectedBotIds.includes(b.id)) as bot (bot.id)}
            <option value={bot.id}>@{bot.slug} ({bot.name})</option>
          {/each}
        </select>
      </div>

      <div class="flex justify-end gap-2 pt-2">
        <Button variant="ghost" size="sm" onclick={close}>Cancel</Button>
        <Button type="submit" variant="primary" size="sm" disabled={submitting}>
          {submitting ? 'Creating...' : 'Create Channel'}
        </Button>
      </div>
    </form>
  </div>
</div>
