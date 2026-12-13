<script lang="ts">
  import type { AutonomyMode } from '@singularity/contracts';
  import { X } from 'lucide-svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  let name = $state('');
  let slug = $state('');
  let slugEdited = $state(false);
  let emoji = $state('🤖');
  let instructions = $state('');
  let overrideBasePrompt = $state(false);
  let isolationEnabled = $state(true);
  let profileId = $state('');
  let autonomyMode = $state<AutonomyMode>('workspace_auto');
  let submitting = $state(false);
  let errorMsg = $state<string | null>(null);

  const emojiChoices = ['🤖', '🛠️', '🧭', '✍️', '🔬', '⚡'];

  $effect(() => {
    if (!profileId && workspaceStore.profiles.length > 0) {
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
    uiStore.newBotModalOpen = false;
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
      const bot = await workspaceStore.createBot({
        name: cleanName,
        slug: cleanSlug,
        avatar: { kind: 'emoji', value: emoji },
        defaultProviderProfileId: profileId,
        instructions: instructions.trim(),
        overrideBasePrompt,
        isolationEnabled,
        autonomyPolicy: { mode: autonomyMode, rules: [] },
      });
      const conv = await conversationsStore.openDirectChatForBot(bot);
      uiStore.selectBotChat(bot.id, conv.id);
      close();
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to create Bot';
    } finally {
      submitting = false;
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
  onclick={(e) => {
    if (e.target === e.currentTarget) close();
  }}
>
  <div
    role="dialog"
    aria-modal="true"
    aria-labelledby="new-bot-title"
    class="w-full max-w-md rounded-3xl bg-base-200 p-6 shadow-2xl ring-1 ring-base-content/10"
  >
    <div class="flex items-center justify-between">
      <h2 id="new-bot-title" class="text-[16px] font-semibold tracking-tight text-base-content">
        New Bot
      </h2>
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
      <div class="grid grid-cols-[1fr_140px] gap-3">
        <div>
          <label class="block text-[12px] font-medium text-base-content/80" for="modal-bot-name">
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
          <label class="block text-[12px] font-medium text-base-content/80" for="modal-bot-slug">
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
        <span class="block text-[12px] font-medium text-base-content/80">Avatar</span>
        <div class="mt-1.5 flex gap-2">
          {#each emojiChoices as item}
            <button
              type="button"
              onclick={() => (emoji = item)}
              class="flex h-9 w-9 items-center justify-center rounded-2xl text-[17px] transition-all {emoji ===
              item
                ? 'bg-primary/15 ring-2 ring-primary'
                : 'bg-base-100 hover:bg-base-300/60'}"
            >
              {item}
            </button>
          {/each}
        </div>
      </div>

      <div class="grid grid-cols-2 gap-3">
        <div>
          <label
            class="block text-[12px] font-medium text-base-content/80"
            for="modal-bot-profile"
          >
            Provider Profile
          </label>
          <select
            id="modal-bot-profile"
            bind:value={profileId}
            class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
          >
            {#each workspaceStore.profiles as profile (profile.id)}
              <option value={profile.id}>{profile.name}</option>
            {/each}
          </select>
        </div>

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
      </div>

      <div>
        <label
          class="block text-[12px] font-medium text-base-content/80"
          for="modal-bot-instructions"
        >
          Instructions
        </label>
        <textarea
          id="modal-bot-instructions"
          rows="3"
          bind:value={instructions}
          placeholder="Optional role instructions for this Bot..."
          class="textarea mt-1 w-full resize-none rounded-2xl bg-base-100 text-[12px] leading-relaxed"
        ></textarea>
      </div>

      <div class="space-y-2 rounded-2xl bg-base-100/70 p-3 text-[12px]">
        <label class="flex cursor-pointer items-center justify-between gap-3">
          <span class="text-base-content/80">OS execution isolation (Seatbelt)</span>
          <input
            type="checkbox"
            class="toggle toggle-primary toggle-xs"
            bind:checked={isolationEnabled}
          />
        </label>
        <label class="flex cursor-pointer items-center justify-between gap-3">
          <span class="text-base-content/80">Override App Base Prompt</span>
          <input
            type="checkbox"
            class="toggle toggle-primary toggle-xs"
            bind:checked={overrideBasePrompt}
          />
        </label>
      </div>

      <div class="flex justify-end gap-2 pt-2">
        <Button variant="ghost" size="sm" onclick={close}>Cancel</Button>
        <Button type="submit" variant="primary" size="sm" disabled={submitting}>
          {submitting ? 'Creating...' : 'Create Bot'}
        </Button>
      </div>
    </form>
  </div>
</div>
