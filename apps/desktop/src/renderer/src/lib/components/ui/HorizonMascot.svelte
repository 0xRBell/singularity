<script lang="ts">
  import type { HorizonAvatarVariant } from '@singularity/contracts';
  import { getHorizonVariant } from '$lib/avatars';

  interface Props {
    variantId?: HorizonAvatarVariant;
    working?: boolean;
    mood?: 'idle' | 'working' | 'waiting' | 'error';
    class?: string;
    label?: string;
  }

  let {
    variantId = 'classic',
    working = false,
    mood = 'idle',
    class: className = 'h-6 w-6',
    label = 'Singularity Bot',
  }: Props = $props();

  let variant = $derived(getHorizonVariant(variantId));
  let isWorking = $derived(working || mood === 'working');
  let activeMood = $derived(isWorking ? 'working' : mood);
  let isAdaptive = $derived(Boolean(variant.adaptiveNeutral));
</script>

<svg
  viewBox="0 0 64 64"
  fill="none"
  xmlns="http://www.w3.org/2000/svg"
  role="img"
  aria-label={label}
  class="flat-bot-icon shrink-0 select-none {isWorking ? 'is-working' : ''} {className}"
>
  <!-- Clean uniform flat rounded squircle (zero gradients, zero strokes, zero clutter) -->
  <rect
    x="4"
    y="4"
    width="56"
    height="56"
    rx="20"
    class={isAdaptive ? 'fill-base-content' : ''}
    fill={isAdaptive ? undefined : variant.fill}
  />

  <!-- Two tiny, crisp centered minimal dot eyes -->
  <g class="bot-eyes">
    {#if activeMood === 'waiting'}
      <circle
        cx="23.5"
        cy="32"
        r="4.2"
        class={isAdaptive ? 'stroke-base-100' : ''}
        stroke={isAdaptive ? undefined : variant.eye}
        stroke-width="3"
      />
      <circle
        cx="40.5"
        cy="32"
        r="4.2"
        class={isAdaptive ? 'stroke-base-100' : ''}
        stroke={isAdaptive ? undefined : variant.eye}
        stroke-width="3"
      />
    {:else if activeMood === 'error'}
      <rect
        x="19"
        y="29.8"
        width="9"
        height="4.4"
        rx="2.2"
        class={isAdaptive ? 'fill-base-100' : ''}
        fill={isAdaptive ? undefined : variant.eye}
      />
      <rect
        x="36"
        y="29.8"
        width="9"
        height="4.4"
        rx="2.2"
        class={isAdaptive ? 'fill-base-100' : ''}
        fill={isAdaptive ? undefined : variant.eye}
      />
    {:else}
      <circle
        cx="23.5"
        cy="32"
        r="4.5"
        class={isAdaptive ? 'fill-base-100' : ''}
        fill={isAdaptive ? undefined : variant.eye}
      />
      <circle
        cx="40.5"
        cy="32"
        r="4.5"
        class={isAdaptive ? 'fill-base-100' : ''}
        fill={isAdaptive ? undefined : variant.eye}
      />
    {/if}
  </g>
</svg>

<style>
  .bot-eyes {
    transform-origin: 32px 32px;
  }

  .flat-bot-icon.is-working .bot-eyes {
    animation: flat-bot-blink 2.4s ease-in-out infinite;
  }

  @keyframes flat-bot-blink {
    0%,
    100% {
      transform: scaleY(1);
    }
    44% {
      transform: scaleY(1);
    }
    49% {
      transform: scaleY(0.15);
    }
    54% {
      transform: scaleY(1);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .flat-bot-icon.is-working .bot-eyes {
      animation: none;
    }
  }
</style>
