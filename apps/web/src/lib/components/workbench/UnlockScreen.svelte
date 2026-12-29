<script lang="ts">
  import { onMount } from 'svelte';
  import { Check, Copy, Lock } from '@lucide/svelte';
  import { DaemonApiError, daemonClient } from '$lib/api/client';
  import Button from '$lib/components/ui/Button.svelte';

  interface Props {
    initialError?: string | null;
    onUnlocked: () => Promise<void> | void;
  }

  let { initialError = null, onUnlocked }: Props = $props();

  const TOKEN_COMMAND = 'cat ~/.singularity/daemon.token';

  let token = $state('');
  let submitting = $state(false);
  let errorMessage = $state<string | null>(null);
  let copied = $state(false);
  let inputEl = $state<HTMLInputElement | null>(null);
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    errorMessage = initialError ?? null;
  });

  onMount(() => {
    inputEl?.focus();
    return () => {
      if (copiedTimer) {
        clearTimeout(copiedTimer);
        copiedTimer = null;
      }
    };
  });

  async function copyCommand(): Promise<void> {
    try {
      await navigator.clipboard.writeText(TOKEN_COMMAND);
      copied = true;
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        copied = false;
        copiedTimer = null;
      }, 1500);
    } catch {
      // Clipboard API unavailable
    }
  }

  async function handleSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed || submitting) return;

    submitting = true;
    errorMessage = null;
    try {
      await daemonClient.createAuthSession(trimmed);
      token = '';
      await onUnlocked();
    } catch (err) {
      if (err instanceof DaemonApiError) {
        if (err.status === 429) {
          errorMessage =
            err.message || 'Too many authentication attempts. Wait a moment and try again.';
        } else if (err.status === 401) {
          errorMessage = err.message || 'Invalid daemon token.';
        } else {
          errorMessage = err.message;
        }
      } else {
        errorMessage = err instanceof Error ? err.message : 'Unable to unlock Singularity.';
      }
    } finally {
      submitting = false;
    }
  }
</script>

<main class="ambient-glow-hero flex min-w-0 flex-1 items-center justify-center p-8">
  <div
    class="floating-panel w-full max-w-md rounded-2xl border border-base-content/8 bg-base-200/95 p-7"
    data-testid="unlock-screen"
  >
    <div class="flex items-center gap-2.5">
      <div
        class="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-base-content/8 bg-base-100 text-base-content/75"
      >
        <Lock class="h-4 w-4" />
      </div>
      <h1 class="text-[16px] font-semibold tracking-tight text-base-content">
        Unlock Singularity
      </h1>
    </div>

    <p class="mt-2.5 text-[13px] leading-relaxed text-base-content/60">
      Enter your local daemon token to start an authenticated browser session.
    </p>

    <form class="mt-5 space-y-4" onsubmit={handleSubmit}>
      <div>
        <label class="block text-[12px] font-medium text-base-content/80" for="daemon-token-input">
          Local Daemon Token
        </label>
        <input
          bind:this={inputEl}
          id="daemon-token-input"
          type="password"
          bind:value={token}
          autocomplete="off"
          spellcheck="false"
          disabled={submitting}
          placeholder="Paste token from ~/.singularity/daemon.token"
          class="input input-sm font-mono-tabular mt-1.5 h-10 w-full rounded-xl bg-base-100 text-[13px] select-text"
        />
        {#if errorMessage}
          <p role="alert" class="mt-2 text-[12px] text-error" data-testid="unlock-error">
            {errorMessage}
          </p>
        {/if}
      </div>

      <Button
        type="submit"
        variant="primary"
        size="md"
        class="w-full"
        disabled={!token.trim() || submitting}
        data-testid="unlock-submit"
      >
        {#if submitting}
          <span class="loading loading-spinner loading-xs"></span>
          Unlocking...
        {:else}
          Unlock
        {/if}
      </Button>
    </form>

    <div class="mt-5 border-t border-base-content/6 pt-4">
      <p class="text-[11px] font-medium text-base-content/50">
        Find your token in a terminal:
      </p>
      <div
        class="mt-1.5 flex items-center justify-between gap-2 rounded-xl border border-base-content/8 bg-base-100/75 px-3 py-2"
      >
        <code class="font-mono-tabular truncate text-[12px] text-base-content/80 select-text">
          {TOKEN_COMMAND}
        </code>
        <button
          type="button"
          onclick={copyCommand}
          class="btn btn-ghost btn-xs shrink-0 gap-1 rounded-full px-2 text-[11px] text-base-content/65 hover:text-base-content"
          aria-label="Copy daemon token command"
          data-testid="unlock-copy-command"
        >
          {#if copied}
            <Check class="h-3 w-3 text-success" />
            <span>Copied</span>
          {:else}
            <Copy class="h-3 w-3" />
            <span>Copy</span>
          {/if}
        </button>
      </div>
    </div>
  </div>
</main>
