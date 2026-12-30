<script lang="ts">
  import { Cpu } from '@lucide/svelte';
  import { MODEL_BRAND_LABELS, resolveModelBrand, type ModelBrandId } from '$lib/model-icons';

  interface Props {
    brand?: ModelBrandId;
    modelId?: string | null;
    modelName?: string | null;
    driverId?: string | null;
    profileName?: string | null;
    class?: string;
  }

  let {
    brand,
    modelId = null,
    modelName = null,
    driverId = null,
    profileName = null,
    class: className = 'h-3.5 w-3.5',
  }: Props = $props();

  let resolvedBrand = $derived(
    brand ?? resolveModelBrand({ modelId, modelName, driverId, profileName }),
  );
  let ariaLabel = $derived(MODEL_BRAND_LABELS[resolvedBrand]);
</script>

{#if resolvedBrand === 'claude'}
  <!-- Anthropic / Claude starburst mark -->
  <svg
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-label={ariaLabel}
    data-model-brand="claude"
    class="shrink-0 text-[#D97757] {className}"
  >
    <g stroke="currentColor" stroke-width="2" stroke-linecap="round">
      <line x1="12" y1="2.8" x2="12" y2="21.2" />
      <line x1="2.8" y1="12" x2="21.2" y2="12" />
      <line x1="5.5" y1="5.5" x2="18.5" y2="18.5" />
      <line x1="18.5" y1="5.5" x2="5.5" y2="18.5" />
    </g>
    <circle cx="12" cy="12" r="2.6" fill="currentColor" />
  </svg>
{:else if resolvedBrand === 'gemini'}
  <!-- Google Gemini 4-point star -->
  <svg
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-label={ariaLabel}
    data-model-brand="gemini"
    class="shrink-0 text-[#4E86F5] {className}"
  >
    <path
      d="M12 2C12.6 7.5 16.5 11.4 22 12C16.5 12.6 12.6 16.5 12 22C11.4 16.5 7.5 12.6 2 12C7.5 11.4 11.4 7.5 12 2Z"
      fill="currentColor"
    />
  </svg>
{:else if resolvedBrand === 'openai'}
  <!-- OpenAI geometric blossom knot -->
  <svg
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-label={ariaLabel}
    data-model-brand="openai"
    class="shrink-0 text-base-content/85 {className}"
  >
    <path
      d="M12 3.2a4.1 4.1 0 0 1 3.55 2.05l.22.38a4.1 4.1 0 0 1 4.47 5.26l-.12.42a4.1 4.1 0 0 1-1.92 5.44l-.4.2a4.1 4.1 0 0 1-5.8 3.85 4.1 4.1 0 0 1-3.55-2.05l-.22-.38a4.1 4.1 0 0 1-4.47-5.26l.12-.42a4.1 4.1 0 0 1 1.92-5.44l.4-.2A4.1 4.1 0 0 1 12 3.2Z"
      stroke="currentColor"
      stroke-width="1.65"
      stroke-linejoin="round"
    />
    <polygon
      points="12,8.3 15.2,10.15 15.2,13.85 12,15.7 8.8,13.85 8.8,10.15"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linejoin="round"
    />
    <path
      d="M12 8.3V4.4M15.2 10.15l3.3-1.9M15.2 13.85l3.3 1.9M12 15.7v3.9M8.8 13.85l-3.3 1.9M8.8 10.15l-3.3-1.9"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
    />
  </svg>
{:else if resolvedBrand === 'grok'}
  <!-- xAI / Grok eclipse slash mark -->
  <svg
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-label={ariaLabel}
    data-model-brand="grok"
    class="shrink-0 text-base-content/90 {className}"
  >
    <path
      d="M16.9 6.7A7.2 7.2 0 1 0 18.8 13.5"
      stroke="currentColor"
      stroke-width="2.1"
      stroke-linecap="round"
    />
    <line
      x1="5.2"
      y1="19.2"
      x2="19.8"
      y2="4.4"
      stroke="currentColor"
      stroke-width="2.2"
      stroke-linecap="round"
    />
  </svg>
{:else if resolvedBrand === 'deepseek'}
  <!-- DeepSeek whale fin emblem -->
  <svg
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-label={ariaLabel}
    data-model-brand="deepseek"
    class="shrink-0 text-[#4D6BFE] {className}"
  >
    <path
      d="M3.5 14.5C3.5 9.8 7.6 6.5 12.6 6.5C16.2 6.5 19.2 8.4 20.5 11.4C18.6 10.7 16.8 11.2 15.8 12.4C14.8 10.6 12.8 9.8 10.7 10.4C8.4 11 7.2 13 7.5 15.2C8.4 16.8 10.6 17.8 13.5 17.6C16.1 17.4 18.5 16.2 20.2 14.5C19 18 15.5 20 11.4 20C6.8 20 3.5 17.7 3.5 14.5Z"
      fill="currentColor"
    />
    <circle cx="10.2" cy="13.2" r="1.15" fill="var(--color-base-100, #fff)" />
  </svg>
{:else if resolvedBrand === 'meta'}
  <!-- Meta Llama infinity loop -->
  <svg
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-label={ariaLabel}
    data-model-brand="meta"
    class="shrink-0 text-[#1877F2] {className}"
  >
    <path
      d="M6.8 17C4.5 17 3 15.1 3 12.4C3 9.2 5 6.8 7.5 6.8C9.6 6.8 10.9 8.7 12 10.9C13.1 8.7 14.4 6.8 16.5 6.8C19 6.8 21 9.2 21 12.4C21 15.1 19.5 17 17.2 17C15.2 17 13.9 15.4 12 12.4C10.1 15.4 8.8 17 6.8 17Z"
      stroke="currentColor"
      stroke-width="2.1"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
{:else if resolvedBrand === 'mistral'}
  <!-- Mistral geometric pixel M -->
  <svg
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-label={ariaLabel}
    data-model-brand="mistral"
    class="shrink-0 {className}"
  >
    <rect x="3" y="4.5" width="3.6" height="3.2" rx="0.4" fill="#F5B82E" />
    <rect x="17.4" y="4.5" width="3.6" height="3.2" rx="0.4" fill="#F5B82E" />
    <rect x="3" y="8.2" width="7.2" height="3.2" rx="0.4" fill="#F28C28" />
    <rect x="13.8" y="8.2" width="7.2" height="3.2" rx="0.4" fill="#F28C28" />
    <rect x="3" y="11.9" width="18" height="3.2" rx="0.4" fill="#EA6520" />
    <rect x="3" y="15.6" width="3.6" height="3.6" rx="0.4" fill="#DC4419" />
    <rect x="10.2" y="15.6" width="3.6" height="3.6" rx="0.4" fill="#DC4419" />
    <rect x="17.4" y="15.6" width="3.6" height="3.6" rx="0.4" fill="#DC4419" />
  </svg>
{:else if resolvedBrand === 'qwen'}
  <!-- Qwen faceted prism star -->
  <svg
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-label={ariaLabel}
    data-model-brand="qwen"
    class="shrink-0 text-[#6F5CE6] {className}"
  >
    <path
      d="M12 2.8L19.6 7.2V16.8L12 21.2L4.4 16.8V7.2L12 2.8Z"
      stroke="currentColor"
      stroke-width="1.9"
      stroke-linejoin="round"
    />
    <path d="M12 7L16.3 9.5V14.5L12 17L7.7 14.5V9.5L12 7Z" fill="currentColor" />
    <line
      x1="15.2"
      y1="15.2"
      x2="19.8"
      y2="19.8"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
    />
  </svg>
{:else if resolvedBrand === 'kimi'}
  <!-- Moonshot / Kimi crescent mark -->
  <svg
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-label={ariaLabel}
    data-model-brand="kimi"
    class="shrink-0 text-base-content/85 {className}"
  >
    <path
      d="M16.8 14.6A6.8 6.8 0 0 1 9.4 7.2A7 7 0 1 0 18.6 15.8A6.6 6.6 0 0 1 16.8 14.6Z"
      fill="currentColor"
    />
    <circle cx="17.4" cy="6.8" r="1.7" fill="currentColor" />
  </svg>
{:else if resolvedBrand === 'glm'}
  <!-- Zhipu / GLM geometric spark -->
  <svg
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-label={ariaLabel}
    data-model-brand="glm"
    class="shrink-0 text-[#3B82F6] {className}"
  >
    <rect x="4" y="4" width="16" height="16" rx="4.5" stroke="currentColor" stroke-width="1.9" />
    <path
      d="M8.5 9H15.5L8.5 15H15.5"
      stroke="currentColor"
      stroke-width="1.9"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
{:else if resolvedBrand === 'minimax'}
  <!-- MiniMax triple wave mark -->
  <svg
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-label={ariaLabel}
    data-model-brand="minimax"
    class="shrink-0 text-[#E8505B] {className}"
  >
    <path
      d="M4.5 16V8.5L9.5 13.5L14.5 8.5L19.5 13.5V16"
      stroke="currentColor"
      stroke-width="2.1"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <circle cx="19.5" cy="8.5" r="1.6" fill="currentColor" />
  </svg>
{:else if resolvedBrand === 'antigravity'}
  <!-- Antigravity ascending chevron A-orbit mark -->
  <svg
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-label={ariaLabel}
    data-model-brand="antigravity"
    class="shrink-0 text-primary {className}"
  >
    <path
      d="M5 18.5L11.1 5.2C11.45 4.45 12.55 4.45 12.9 5.2L19 18.5"
      stroke="currentColor"
      stroke-width="2.2"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <path
      d="M7.5 15.2C10.4 12.6 13.6 12.6 16.5 15.2"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
    />
  </svg>
{:else if resolvedBrand === 'opencode'}
  <!-- OpenCode framed terminal glyph -->
  <svg
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-label={ariaLabel}
    data-model-brand="opencode"
    class="shrink-0 text-base-content/80 {className}"
  >
    <rect
      x="3.5"
      y="4.5"
      width="17"
      height="15"
      rx="3.2"
      stroke="currentColor"
      stroke-width="1.9"
    />
    <path
      d="M8 9.5L11 12L8 14.5"
      stroke="currentColor"
      stroke-width="1.9"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <line
      x1="12.8"
      y1="14.5"
      x2="16.2"
      y2="14.5"
      stroke="currentColor"
      stroke-width="1.9"
      stroke-linecap="round"
    />
  </svg>
{:else}
  <Cpu class="shrink-0 text-primary/80 {className}" aria-label={ariaLabel} />
{/if}
