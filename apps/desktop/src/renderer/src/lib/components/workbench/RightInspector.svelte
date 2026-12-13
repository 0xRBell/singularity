<script lang="ts">
  import { Shield, Sparkles } from 'lucide-svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';

  let selectedBot = $derived(
    workspaceStore.bots.find((b) => b.id === uiStore.selectedBotId) ?? null,
  );
  let selectedBotProfile = $derived(
    selectedBot
      ? workspaceStore.profiles.find((p) => p.id === selectedBot.defaultProviderProfileId)
      : null,
  );
</script>

<aside class="flex w-76 shrink-0 flex-col bg-base-200/60 p-4 text-[13px]">
  <div class="px-1 text-[11px] font-semibold tracking-wider text-base-content/45 uppercase">
    Inspector
  </div>

  {#if selectedBot && uiStore.activeView === 'chat'}
    <div class="mt-4 space-y-4 overflow-y-auto">
      <div class="rounded-2xl bg-base-100/80 p-4 ring-1 ring-base-content/6">
        <div class="flex items-center gap-3">
          <div
            class="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-base-200 text-[18px]"
          >
            {selectedBot.avatar.kind === 'emoji' ? selectedBot.avatar.value : '🤖'}
          </div>
          <div class="min-w-0">
            <div class="truncate text-[14px] font-semibold text-base-content">
              {selectedBot.name}
            </div>
            <div class="font-mono-tabular truncate text-[11px] text-base-content/50">
              @{selectedBot.slug}
            </div>
          </div>
        </div>

        <div class="mt-4 space-y-2.5 border-t border-base-content/6 pt-3.5 text-[12px]">
          <div class="flex items-center justify-between gap-2">
            <span class="text-base-content/55">Autonomy</span>
            <Badge tone="accent">{selectedBot.autonomyPolicy.mode}</Badge>
          </div>
          <div class="flex items-center justify-between gap-2">
            <span class="text-base-content/55">Provider</span>
            <Badge tone="neutral">
              {selectedBotProfile?.name ?? selectedBot.defaultProviderProfileId}
            </Badge>
          </div>
          <div class="flex items-center justify-between gap-2">
            <span class="text-base-content/55">Isolation</span>
            <Badge tone={selectedBot.isolationEnabled ? 'ok' : 'neutral'}>
              <Shield class="h-3 w-3" />
              {selectedBot.isolationEnabled ? 'Enabled' : 'Disabled'}
            </Badge>
          </div>
        </div>
      </div>

      {#if selectedBot.instructions}
        <div class="rounded-2xl bg-base-100/70 p-4 ring-1 ring-base-content/6">
          <div
            class="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-base-content/45 uppercase"
          >
            <Sparkles class="h-3 w-3" />
            Instructions
          </div>
          <p class="mt-2.5 text-[12px] leading-relaxed text-base-content/75">
            {selectedBot.instructions}
          </p>
        </div>
      {/if}
    </div>
  {:else if workspaceStore.workspace}
    <div class="mt-4 rounded-2xl bg-base-100/80 p-4 ring-1 ring-base-content/6">
      <div class="text-[13px] font-semibold">{workspaceStore.workspace.name}</div>
      <div class="font-mono-tabular mt-1.5 break-all text-[11px] text-base-content/55">
        {workspaceStore.workspace.rootPath}
      </div>
    </div>
  {:else}
    <p class="mt-4 px-1 text-[12px] leading-relaxed text-base-content/50">
      Select a Bot to inspect its Provider Profile, Autonomy Policy, and instructions.
    </p>
  {/if}
</aside>
