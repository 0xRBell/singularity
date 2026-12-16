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
  class="singularity-glyph shrink-0 overflow-visible select-none {isWorking ? 'is-working' : ''} {className}"
>
  <g class="glyph-body">
    <!-- Bold modernist geometric silhouette (zero thin outlines, razor-sharp at 20px) -->
    {#if variant.shape === 'orb'}
      <circle
        cx="30"
        cy="34"
        r="24"
        class={isAdaptive ? 'fill-base-content' : ''}
        fill={isAdaptive ? undefined : variant.fill}
      />
    {:else if variant.shape === 'squircle'}
      <rect x="6" y="10" width="48" height="48" rx="17" fill={variant.fill} />
    {:else if variant.shape === 'dome'}
      <path
        d="M8 34 C8 19.5 17.8 10 30 10 C42.2 10 52 19.5 52 34 L52 46 C52 53.2 46.2 58 39 58 L21 58 C13.8 58 8 53.2 8 46 Z"
        fill={variant.fill}
      />
    {:else if variant.shape === 'hex'}
      <path
        d="M25.2 10.6 C28.2 8.9 31.8 8.9 34.8 10.6 L48.4 18.4 C51.4 20.1 53.2 23.3 53.2 26.8 L53.2 41.2 C53.2 44.7 51.4 47.9 48.4 49.6 L34.8 57.4 C31.8 59.1 28.2 59.1 25.2 57.4 L11.6 49.6 C8.6 47.9 6.8 44.7 6.8 41.2 L6.8 26.8 C6.8 23.3 8.6 20.1 11.6 18.4 Z"
        fill={variant.fill}
      />
    {:else if variant.shape === 'diamond'}
      <rect
        x="11.5"
        y="15.5"
        width="37"
        height="37"
        rx="12"
        transform="rotate(45 30 34)"
        fill={variant.fill}
      />
    {:else if variant.shape === 'octagon'}
      <path
        d="M22.5 10 L37.5 10 C40.5 10 43.3 11.2 45.4 13.3 L50.7 18.6 C52.8 20.7 54 23.5 54 26.5 L54 41.5 C54 44.5 52.8 47.3 50.7 49.4 L45.4 54.7 C43.3 56.8 40.5 58 37.5 58 L22.5 58 C19.5 58 16.7 56.8 14.6 54.7 L9.3 49.4 C7.2 47.3 6 44.5 6 41.5 L6 26.5 C6 23.5 7.2 20.7 9.3 18.6 L14.6 13.3 C16.7 11.2 19.5 10 22.5 10 Z"
        fill={variant.fill}
      />
    {:else if variant.shape === 'star'}
      <path
        d="M30 8.5 C34.8 8.5 38.4 13.8 43.2 15.8 C48 17.8 54.5 17.5 55.5 22.5 C56.5 27.5 52.2 31.5 52.2 34 C52.2 36.5 56.5 40.5 55.5 45.5 C54.5 50.5 48 50.2 43.2 52.2 C38.4 54.2 34.8 59.5 30 59.5 C25.2 59.5 21.6 54.2 16.8 52.2 C12 50.2 5.5 50.5 4.5 45.5 C3.5 40.5 7.8 36.5 7.8 34 C7.8 31.5 3.5 27.5 4.5 22.5 C5.5 17.5 12 17.8 16.8 15.8 C21.6 13.8 25.2 8.5 30 8.5 Z"
        fill={variant.fill}
      />
    {:else}
      <!-- Vertical architectural capsule -->
      <rect x="10" y="9" width="40" height="50" rx="20" fill={variant.fill} />
    {/if}

    <!-- Crisp centered forward-looking soft-squircle negative-space eyes -->
    <g class="glyph-eyes">
      {#if activeMood === 'waiting'}
        <circle
          cx="22.5"
          cy="33.5"
          r="4.2"
          class={isAdaptive ? 'fill-base-100' : ''}
          fill={isAdaptive ? undefined : variant.eye}
        />
        <circle
          cx="37.5"
          cy="33.5"
          r="4.2"
          class={isAdaptive ? 'fill-base-100' : ''}
          fill={isAdaptive ? undefined : variant.eye}
        />
      {:else if activeMood === 'error'}
        <rect
          x="18.2"
          y="31.5"
          width="9"
          height="4.4"
          rx="2.2"
          class={isAdaptive ? 'fill-base-100' : ''}
          fill={isAdaptive ? undefined : variant.eye}
        />
        <rect
          x="32.8"
          y="31.5"
          width="9"
          height="4.4"
          rx="2.2"
          class={isAdaptive ? 'fill-base-100' : ''}
          fill={isAdaptive ? undefined : variant.eye}
        />
      {:else}
        <rect
          x="18.6"
          y="28.6"
          width="7.8"
          height="10.2"
          rx="3.4"
          class={isAdaptive ? 'fill-base-100' : ''}
          fill={isAdaptive ? undefined : variant.eye}
        />
        <rect
          x="33.6"
          y="28.6"
          width="7.8"
          height="10.2"
          rx="3.4"
          class={isAdaptive ? 'fill-base-100' : ''}
          fill={isAdaptive ? undefined : variant.eye}
        />
      {/if}
    </g>
  </g>

  <!-- Signature Singularity orbital satellite dot -->
  <circle
    class="glyph-orbit"
    cx="54"
    cy="10"
    r="5.2"
    fill={isAdaptive ? 'var(--color-primary)' : variant.orbit}
  />
</svg>

<style>
  .glyph-body {
    transform-origin: 30px 34px;
  }

  .glyph-eyes {
    transform-origin: 30px 33.7px;
  }

  .glyph-orbit {
    transform-origin: 54px 10px;
  }

  .singularity-glyph.is-working .glyph-body {
    animation: singularity-float 1.8s ease-in-out infinite;
  }

  .singularity-glyph.is-working .glyph-eyes {
    animation: singularity-blink 2.6s ease-in-out infinite;
  }

  .singularity-glyph.is-working .glyph-orbit {
    animation: singularity-orbit-pulse 1.4s ease-in-out infinite;
  }

  @keyframes singularity-float {
    0%,
    100% {
      transform: translateY(0px);
    }
    50% {
      transform: translateY(-1.8px);
    }
  }

  @keyframes singularity-blink {
    0%,
    100% {
      transform: scaleY(1);
    }
    44% {
      transform: scaleY(1);
    }
    49% {
      transform: scaleY(0.18);
    }
    54% {
      transform: scaleY(1);
    }
  }

  @keyframes singularity-orbit-pulse {
    0%,
    100% {
      transform: scale(1);
      opacity: 0.9;
    }
    50% {
      transform: scale(1.25);
      opacity: 1;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .singularity-glyph.is-working .glyph-body,
    .singularity-glyph.is-working .glyph-eyes,
    .singularity-glyph.is-working .glyph-orbit {
      animation: none;
    }
  }
</style>
