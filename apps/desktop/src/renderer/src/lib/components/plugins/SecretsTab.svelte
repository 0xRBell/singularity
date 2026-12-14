<script lang="ts">
  import { Check, KeyRound, Lock, ShieldCheck, Trash2 } from 'lucide-svelte';
  import type { SecretMetadata, SecretUsage } from '$lib/api/types';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  let secretRef = $state('');
  let secretValue = $state('');
  let saving = $state(false);
  let busyRefs = $state<Record<string, boolean>>({});
  let actionError = $state<string | null>(null);
  let actionNotice = $state<string | null>(null);
  let valueInputEl = $state<HTMLInputElement | null>(null);

  function usageLabel(usage: SecretUsage): string {
    const prefix =
      usage.kind === 'plugin' ? 'Plugin' : usage.kind === 'mcp' ? 'MCP' : 'Provider';
    return `${prefix}: ${usage.name}`;
  }

  function startUpdateSecret(ref: string): void {
    secretRef = ref;
    secretValue = '';
    actionError = null;
    queueMicrotask(() => valueInputEl?.focus());
  }

  async function handleSaveSecret(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    const cleanRef = secretRef.trim();
    const cleanVal = secretValue;
    if (!cleanRef) {
      actionError = 'Enter a secret reference key (e.g. GITHUB_TOKEN).';
      return;
    }
    if (!cleanVal) {
      actionError = 'Enter a secret value to store in the OS Keychain.';
      return;
    }

    saving = true;
    actionError = null;
    actionNotice = null;
    try {
      const saved = await pluginsStore.setSecret(cleanRef, cleanVal);
      // Clear secret from memory immediately
      secretValue = '';
      secretRef = '';
      actionNotice = `Stored ${saved.ref} in OS Keychain.`;
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to store secret';
    } finally {
      saving = false;
    }
  }

  async function handleDeleteSecret(secret: SecretMetadata): Promise<void> {
    busyRefs = { ...busyRefs, [secret.ref]: true };
    actionError = null;
    actionNotice = null;
    try {
      await pluginsStore.deleteSecret(secret.ref);
      actionNotice = `Removed ${secret.ref} from OS Keychain.`;
    } catch (err) {
      actionError = err instanceof Error ? err.message : `Failed to delete ${secret.ref}`;
    } finally {
      const next = { ...busyRefs };
      delete next[secret.ref];
      busyRefs = next;
    }
  }
</script>

<div class="space-y-6">
  <div>
    <h3 class="text-[13px] font-semibold text-base-content">Secrets Vault (SecretStore)</h3>
    <p class="mt-0.5 text-[12px] text-base-content/55">
      Credentials are stored in your OS Keychain and injected exclusively into the scoped MCP
      Server, Connector, or Provider Profile that requests them — never stored in SQLite or
      returned to the UI.
    </p>
  </div>

  <div
    class="flex items-center gap-2.5 rounded-2xl bg-base-200/75 px-4 py-3 text-[12px] text-base-content/70 ring-1 ring-base-content/6"
  >
    <ShieldCheck class="h-4 w-4 shrink-0 text-success" />
    <span>
      Reference any stored credential inside MCP configs with
      <span class="font-mono-tabular font-medium text-base-content">${'{secret:KEY_NAME}'}</span>.
    </span>
  </div>

  {#if actionError}
    <div class="alert alert-error alert-soft rounded-2xl py-2.5 text-[12px]">
      <span>{actionError}</span>
    </div>
  {/if}

  {#if actionNotice}
    <div class="alert alert-success alert-soft rounded-2xl py-2.5 text-[12px]">
      <span>{actionNotice}</span>
    </div>
  {/if}

  <form
    onsubmit={handleSaveSecret}
    class="space-y-3.5 rounded-3xl bg-base-200/80 p-5 ring-1 ring-base-content/8"
  >
    <div class="text-[13px] font-semibold text-base-content">Add or Update Secret</div>
    <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div>
        <label class="block text-[11px] font-medium text-base-content/60" for="secret-ref-input">
          Secret Reference Key
        </label>
        <input
          id="secret-ref-input"
          type="text"
          placeholder="GITHUB_TOKEN"
          bind:value={secretRef}
          autocomplete="off"
          class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
        />
      </div>
      <div>
        <label class="block text-[11px] font-medium text-base-content/60" for="secret-val-input">
          Secret Value (Write-Only)
        </label>
        <input
          id="secret-val-input"
          bind:this={valueInputEl}
          type="password"
          placeholder="Enter token or API key..."
          bind:value={secretValue}
          autocomplete="new-password"
          class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
        />
      </div>
    </div>
    <div class="flex justify-end">
      <Button type="submit" variant="primary" size="sm" disabled={saving}>
        <Lock class="h-3.5 w-3.5" />
        {saving ? 'Storing...' : 'Save to Keychain'}
      </Button>
    </div>
  </form>

  {#if pluginsStore.secrets.length === 0}
    <div
      class="rounded-2xl bg-base-200/60 p-6 text-center text-[12px] text-base-content/55 ring-1 ring-base-content/6"
    >
      <KeyRound class="mx-auto mb-2 h-5 w-5 opacity-45" />
      <p>No secret references tracked yet.</p>
      <p class="mt-1 text-[11px] text-base-content/45">
        Secrets referenced by Plugins, MCP Servers, or stored above will appear here with Keychain
        status only.
      </p>
    </div>
  {:else}
    <div class="space-y-2.5">
      {#each pluginsStore.secrets as secret (secret.ref)}
        {@const busy = Boolean(busyRefs[secret.ref])}
        <div class="rounded-2xl bg-base-200/75 p-4 ring-1 ring-base-content/6">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-mono-tabular text-[13px] font-semibold text-base-content">
                  {secret.ref}
                </span>
                {#if secret.hasValue}
                  <Badge tone="ok">
                    <Check class="h-3 w-3" />
                    Stored in Keychain
                  </Badge>
                {:else}
                  <Badge tone="warn">Missing</Badge>
                {/if}
              </div>

              {#if secret.usedBy.length > 0}
                <div class="mt-2 flex flex-wrap items-center gap-1.5">
                  <span class="text-[11px] text-base-content/45">Used by:</span>
                  {#each secret.usedBy as usage (`${usage.kind}:${usage.id}`)}
                    <Badge tone="neutral">{usageLabel(usage)}</Badge>
                  {/each}
                </div>
              {/if}

              {#if secret.updatedAt}
                <div class="font-mono-tabular mt-1.5 text-[10px] text-base-content/40">
                  Updated {new Date(secret.updatedAt).toLocaleString()}
                </div>
              {/if}
            </div>

            <div class="flex shrink-0 items-center gap-1.5">
              <Button
                variant="secondary"
                size="xs"
                disabled={busy}
                onclick={() => startUpdateSecret(secret.ref)}
              >
                {secret.hasValue ? 'Replace' : 'Set Value'}
              </Button>
              {#if secret.hasValue}
                <Button
                  variant="ghost"
                  size="xs"
                  circle={true}
                  disabled={busy}
                  onclick={() => handleDeleteSecret(secret)}
                  title="Delete secret from Keychain"
                  aria-label="Delete {secret.ref}"
                >
                  <Trash2 class="h-3.5 w-3.5 text-base-content/60 hover:text-error" />
                </Button>
              {/if}
            </div>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</div>
