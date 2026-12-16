<script lang="ts">
  import type {
    AvatarGenerationStyle,
    BotAvatar,
    HorizonAvatarVariant,
  } from '@singularity/contracts';
  import { ImagePlus, Play, RefreshCw, Sparkles, Square, Upload } from 'lucide-svelte';
  import { DaemonApiError, daemonClient } from '$lib/api/client';
  import {
    HORIZON_VARIANT_LIST,
    buildLocalFallbackAvatarDataUrl,
    getHorizonVariant,
    isSafeImageAvatarUrl,
    normalizeImageToAvatarDataUrl,
    resolveHorizonVariantId,
  } from '$lib/avatars';
  import BotAvatarView from '$lib/components/ui/BotAvatar.svelte';
  import HorizonMascot from '$lib/components/ui/HorizonMascot.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  type PickerTab = 'horizon' | 'upload' | 'generate';

  interface Props {
    value: BotAvatar;
    botName?: string;
    botDescription?: string;
    providerProfileId?: string;
    onChange: (next: BotAvatar) => void;
  }

  let {
    value,
    botName = '',
    botDescription = '',
    providerProfileId = '',
    onChange,
  }: Props = $props();

  let activeTab = $state<PickerTab>('horizon');
  let syncedInitialKind = false;
  let hoveredVariant = $state<HorizonAvatarVariant | null>(null);
  let previewWorking = $state(false);

  // Upload state
  let fileInputEl = $state<HTMLInputElement | null>(null);
  let dragActive = $state(false);
  let processingUpload = $state(false);
  let uploadError = $state<string | null>(null);

  // Generate state
  let promptText = $state('');
  let genStyle = $state<AvatarGenerationStyle>('illustrated');
  let generating = $state(false);
  let genError = $state<string | null>(null);
  let genEngine = $state<string | null>(null);
  let genNote = $state<string | null>(null);

  const styleOptions: Array<{ id: AvatarGenerationStyle; label: string }> = [
    { id: 'illustrated', label: 'Illustrated' },
    { id: 'mascot', label: 'Mascot' },
    { id: 'minimalist', label: 'Minimalist' },
    { id: 'photorealistic', label: 'Studio 3D' },
  ];

  let isCustomImage = $derived(value.kind === 'image' && isSafeImageAvatarUrl(value.value));
  let currentHorizonId = $derived(resolveHorizonVariantId(value, botName || 'horizon'));
  let currentHorizonDef = $derived(getHorizonVariant(currentHorizonId));

  $effect(() => {
    if (!syncedInitialKind) {
      syncedInitialKind = true;
      activeTab = value.kind === 'image' ? 'upload' : 'horizon';
    }
  });

  function selectHorizon(variantId: HorizonAvatarVariant): void {
    uploadError = null;
    genError = null;
    onChange({ kind: 'horizon', value: variantId });
  }

  async function processUploadedFile(file: File | undefined | null): Promise<void> {
    if (!file) return;
    uploadError = null;

    if (!file.type.startsWith('image/')) {
      uploadError = 'Choose an image file (PNG, JPG, WebP, GIF, or SVG).';
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      uploadError = 'Image file must be under 10 MB.';
      return;
    }

    processingUpload = true;
    try {
      const dataUrl = await normalizeImageToAvatarDataUrl(file, 256);
      genEngine = null;
      genNote = null;
      onChange({ kind: 'image', value: dataUrl });
    } catch (err) {
      uploadError = err instanceof Error ? err.message : 'Unable to process image file.';
    } finally {
      processingUpload = false;
      if (fileInputEl) {
        fileInputEl.value = '';
      }
    }
  }

  function handleFileChange(e: Event): void {
    const input = e.currentTarget as HTMLInputElement;
    void processUploadedFile(input.files?.[0]);
  }

  function handleDrop(e: DragEvent): void {
    e.preventDefault();
    dragActive = false;
    void processUploadedFile(e.dataTransfer?.files?.[0]);
  }

  function buildFallbackPrompt(): string {
    const parts = [botName.trim(), botDescription.trim()].filter(Boolean);
    if (parts.length > 0) {
      return parts.join(' — ');
    }
    return 'friendly intelligent engineering teammate';
  }

  async function handleGenerate(): Promise<void> {
    if (generating) return;
    generating = true;
    genError = null;
    genNote = null;

    const effectivePrompt = promptText.trim() || buildFallbackPrompt();
    try {
      const res = await daemonClient.generateBotAvatar({
        prompt: effectivePrompt,
        style: genStyle,
        ...(providerProfileId ? { providerProfileId } : {}),
        ...(botName.trim() ? { botName: botName.trim() } : {}),
      });
      const normalized = await normalizeImageToAvatarDataUrl(res.avatar.value, 256);
      genEngine = res.engine;
      genNote = res.note ?? null;
      onChange({ kind: 'image', value: normalized });
    } catch (err) {
      if (err instanceof DaemonApiError && err.status === 404) {
        const fallback = buildLocalFallbackAvatarDataUrl(effectivePrompt, genStyle, botName);
        genEngine = 'Local Generator';
        genNote =
          'Restart the local daemon to enable AI image generation via connected providers or Secrets.';
        onChange({ kind: 'image', value: fallback });
      } else {
        genError = err instanceof Error ? err.message : 'Failed to generate avatar';
      }
    } finally {
      generating = false;
    }
  }
</script>

<div class="space-y-3">
  <div class="flex items-center justify-between gap-2">
    <span class="block text-[12px] font-medium text-base-content/80">Avatar</span>
    <div
      role="tablist"
      aria-label="Avatar source"
      class="inline-flex items-center gap-0.5 rounded-xl bg-base-300/60 p-0.5 text-[11px]"
    >
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'horizon'}
        onclick={() => (activeTab = 'horizon')}
        class="rounded-lg px-2.5 py-1 font-medium transition-colors {activeTab === 'horizon'
          ? 'bg-base-100 text-base-content shadow-xs'
          : 'text-base-content/60 hover:text-base-content'}"
      >
        Glyphs
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'upload'}
        onclick={() => (activeTab = 'upload')}
        class="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition-colors {activeTab ===
        'upload'
          ? 'bg-base-100 text-base-content shadow-xs'
          : 'text-base-content/60 hover:text-base-content'}"
      >
        <Upload class="h-3 w-3" />
        Upload
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'generate'}
        onclick={() => (activeTab = 'generate')}
        class="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition-colors {activeTab ===
        'generate'
          ? 'bg-base-100 text-base-content shadow-xs'
          : 'text-base-content/60 hover:text-base-content'}"
      >
        <Sparkles class="h-3 w-3" />
        Generate
      </button>
    </div>
  </div>

  <!-- Live Avatar Preview + Side Pane Preview -->
  <div
    class="flex items-center justify-between gap-3 rounded-2xl bg-base-100/80 px-3.5 py-2.5 ring-1 ring-base-content/6"
  >
    <div class="flex min-w-0 items-center gap-3">
      <BotAvatarView
        avatar={value}
        name={botName || 'Bot'}
        working={previewWorking}
        size="lg"
        framed={!isCustomImage}
        showStatusBadge={false}
      />
      <div class="min-w-0">
        <div class="truncate text-[12px] font-semibold text-base-content">
          {#if isCustomImage}
            {genEngine ? `Generated · ${genEngine}` : 'Custom Photo'}
          {:else}
            {currentHorizonDef.name} · {currentHorizonDef.tagline}
          {/if}
        </div>
        <div class="mt-0.5 flex items-center gap-2 text-[11px] text-base-content/50">
          <span>Side pane:</span>
          <span
            class="inline-flex items-center gap-1.5 rounded-lg bg-base-200/90 px-2 py-0.5 text-[11px] text-base-content/80"
          >
            <BotAvatarView
              avatar={value}
              name={botName || 'Bot'}
              working={previewWorking}
              size="xs"
              showStatusBadge={false}
            />
            <span class="max-w-[110px] truncate">{botName.trim() || 'New Bot'}</span>
          </span>
        </div>
      </div>
    </div>

    <button
      type="button"
      onclick={() => (previewWorking = !previewWorking)}
      class="btn btn-ghost btn-xs shrink-0 gap-1 rounded-full text-[11px] {previewWorking
        ? 'bg-primary/15 text-primary'
        : 'text-base-content/55 hover:text-base-content'}"
      title="Preview animated working state"
    >
      {#if previewWorking}
        <Square class="h-2.5 w-2.5 fill-current" />
        <span>Working</span>
      {:else}
        <Play class="h-2.5 w-2.5 fill-current" />
        <span>Preview</span>
      {/if}
    </button>
  </div>

  {#if activeTab === 'horizon'}
    <div class="grid grid-cols-4 gap-2">
      {#each HORIZON_VARIANT_LIST as item (item.id)}
        {@const selected = !isCustomImage && currentHorizonId === item.id}
        <button
          type="button"
          onclick={() => selectHorizon(item.id)}
          onmouseenter={() => (hoveredVariant = item.id)}
          onmouseleave={() => {
            if (hoveredVariant === item.id) hoveredVariant = null;
          }}
          class="flex flex-col items-center gap-1 rounded-2xl px-2 py-2.5 text-center transition-all {selected
            ? 'bg-primary/12 ring-2 ring-primary'
            : 'bg-base-100/85 ring-1 ring-base-content/6 hover:bg-base-300/50'}"
          title="{item.name} — {item.tagline}"
        >
          <HorizonMascot
            variantId={item.id}
            working={hoveredVariant === item.id || (selected && previewWorking)}
            label={item.name}
            class="h-9 w-9"
          />
          <span
            class="text-[11px] leading-tight {selected
              ? 'font-semibold text-base-content'
              : 'font-medium text-base-content/70'}"
          >
            {item.name}
          </span>
        </button>
      {/each}
    </div>
    <p class="text-[11px] text-base-content/45">
      Singularity glyphs gently pulse their orbital dot whenever the Bot is actively working.
    </p>
  {:else if activeTab === 'upload'}
    <input
      bind:this={fileInputEl}
      type="file"
      accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
      onchange={handleFileChange}
      class="hidden"
    />
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      ondragover={(e) => {
        e.preventDefault();
        dragActive = true;
      }}
      ondragleave={() => (dragActive = false)}
      ondrop={handleDrop}
      class="flex flex-col items-center justify-center rounded-2xl border border-dashed px-4 py-5 text-center transition-colors {dragActive
        ? 'border-primary bg-primary/10'
        : 'border-base-content/18 bg-base-100/70 hover:border-base-content/30'}"
    >
      <ImagePlus class="h-6 w-6 text-base-content/45" />
      <p class="mt-2 text-[12px] font-medium text-base-content/80">
        {processingUpload
          ? 'Processing photo...'
          : 'Drop a photo here or choose a file'}
      </p>
      <p class="mt-0.5 text-[11px] text-base-content/45">
        PNG, JPG, WebP, GIF, or SVG · center-cropped to 256×256
      </p>
      <div class="mt-3 flex items-center gap-2">
        <Button
          variant="secondary"
          size="xs"
          disabled={processingUpload}
          onclick={() => fileInputEl?.click()}
        >
          <Upload class="h-3 w-3" />
          {isCustomImage ? 'Replace Photo' : 'Choose Photo'}
        </Button>
        {#if isCustomImage}
          <Button
            variant="ghost"
            size="xs"
            onclick={() => {
              selectHorizon(currentHorizonId);
              activeTab = 'horizon';
            }}
          >
            Use Glyph Instead
          </Button>
        {/if}
      </div>
      {#if uploadError}
        <p class="mt-2 text-[11px] text-error">{uploadError}</p>
      {/if}
    </div>
  {:else}
    <div class="space-y-2.5 rounded-2xl bg-base-100/75 p-3.5 ring-1 ring-base-content/6">
      <div>
        <label class="block text-[11px] font-medium text-base-content/65" for="avatar-gen-prompt">
          Describe an avatar
        </label>
        <input
          id="avatar-gen-prompt"
          type="text"
          bind:value={promptText}
          onkeydown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void handleGenerate();
            }
          }}
          placeholder="e.g. minimalist brass owl wearing glasses, or leave blank to use Bot role..."
          class="input input-sm mt-1 h-9 w-full rounded-xl bg-base-200/75 text-[12px]"
        />
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-1">
          {#each styleOptions as opt (opt.id)}
            <button
              type="button"
              onclick={() => (genStyle = opt.id)}
              class="rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors {genStyle ===
              opt.id
                ? 'bg-primary/15 text-primary ring-1 ring-primary/35'
                : 'bg-base-200/80 text-base-content/60 hover:text-base-content'}"
            >
              {opt.label}
            </button>
          {/each}
        </div>

        <Button
          variant="primary"
          size="xs"
          disabled={generating}
          onclick={handleGenerate}
        >
          {#if generating}
            <RefreshCw class="h-3 w-3 animate-spin" />
            <span>Generating...</span>
          {:else}
            <Sparkles class="h-3 w-3" />
            <span>{isCustomImage && genEngine ? 'Regenerate' : 'Generate'}</span>
          {/if}
        </Button>
      </div>

      {#if genError}
        <p class="text-[11px] text-error">{genError}</p>
      {:else if genNote}
        <p class="text-[11px] leading-snug text-base-content/50">{genNote}</p>
      {:else}
        <p class="text-[11px] leading-snug text-base-content/45">
          Generates with your connected Provider Profile or an image API key in Secrets (OpenAI, Gemini, or xAI).
        </p>
      {/if}
    </div>
  {/if}
</div>
