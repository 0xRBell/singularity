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
    label = 'Horizon',
  }: Props = $props();

  let variant = $derived(getHorizonVariant(variantId));
  let isWorking = $derived(working || mood === 'working');
  let activeMood = $derived(isWorking ? 'working' : mood);
</script>

<svg
  viewBox="0 0 64 64"
  fill="none"
  xmlns="http://www.w3.org/2000/svg"
  role="img"
  aria-label={label}
  class="horizon-mascot shrink-0 overflow-visible select-none {isWorking ? 'is-working' : ''} {className}"
>
  <g class="horizon-whole">
    <!-- Optional Top / Head Accessory -->
    <g class="horizon-accessory">
      {#if variant.accessory === 'antenna'}
        <line
          x1="32"
          y1="13"
          x2="32"
          y2="6.8"
          stroke={variant.stroke}
          stroke-width="2.4"
          stroke-linecap="round"
        />
        <circle
          cx="32"
          cy="5.4"
          r="2.8"
          fill={variant.accessoryColor}
          stroke={variant.stroke}
          stroke-width="1.8"
        />
      {:else if variant.accessory === 'sensors'}
        <circle
          cx="22.5"
          cy="13.2"
          r="2.4"
          fill={variant.accessoryColor}
          stroke={variant.stroke}
          stroke-width="1.8"
        />
        <circle
          cx="41.5"
          cy="13.2"
          r="2.4"
          fill={variant.accessoryColor}
          stroke={variant.stroke}
          stroke-width="1.8"
        />
      {:else if variant.accessory === 'headset'}
        <path
          d="M12.5 29 C12.5 13 51.5 13 51.5 29"
          stroke={variant.accessoryColor}
          stroke-width="3.2"
          stroke-linecap="round"
        />
        <rect
          x="9.5"
          y="25.5"
          width="5"
          height="10.5"
          rx="2.5"
          fill={variant.accessoryColor}
          stroke={variant.stroke}
          stroke-width="1.7"
        />
        <rect
          x="49.5"
          y="25.5"
          width="5"
          height="10.5"
          rx="2.5"
          fill={variant.accessoryColor}
          stroke={variant.stroke}
          stroke-width="1.7"
        />
      {:else if variant.accessory === 'twin_antennae'}
        <line
          x1="25.5"
          y1="14"
          x2="21.5"
          y2="7.5"
          stroke={variant.stroke}
          stroke-width="2.2"
          stroke-linecap="round"
        />
        <circle
          cx="20.8"
          cy="6.5"
          r="2.1"
          fill={variant.accessoryColor}
          stroke={variant.stroke}
          stroke-width="1.6"
        />
        <line
          x1="38.5"
          y1="14"
          x2="42.5"
          y2="7.5"
          stroke={variant.stroke}
          stroke-width="2.2"
          stroke-linecap="round"
        />
        <circle
          cx="43.2"
          cy="6.5"
          r="2.1"
          fill={variant.accessoryColor}
          stroke={variant.stroke}
          stroke-width="1.6"
        />
      {:else if variant.accessory === 'crest'}
        <path
          d="M25 13.5 L27.5 7.5 L32 10.5 L36.5 7.5 L39 13.5 Z"
          fill={variant.accessoryColor}
          stroke={variant.stroke}
          stroke-width="1.8"
          stroke-linejoin="round"
        />
      {:else if variant.accessory === 'tuft'}
        <path
          d="M32 12.2 C33.5 7.2 38.5 5.2 41.2 6.8 C39.5 10.4 36.2 12.4 32 12.2 Z"
          fill={variant.accessoryColor}
          stroke={variant.stroke}
          stroke-width="1.7"
          stroke-linejoin="round"
        />
      {/if}
    </g>

    <!-- Stubby Left & Right Arms (behind body silhouette) -->
    <g class="horizon-arm-l">
      <path
        d="M15 34.5 C9.8 37.5 8 44 10.4 47.4 C12.4 49.4 15.2 46.8 15.8 41.8 Z"
        fill={variant.body}
        stroke={variant.stroke}
        stroke-width="2.3"
        stroke-linejoin="round"
      />
    </g>
    <g class="horizon-arm-r">
      <path
        d="M49 34.5 C54.2 37.5 56 44 53.6 47.4 C51.6 49.4 48.8 46.8 48.2 41.8 Z"
        fill={variant.body}
        stroke={variant.stroke}
        stroke-width="2.3"
        stroke-linejoin="round"
      />
    </g>

    <!-- Stubby Feet -->
    <g class="horizon-foot-l">
      <path
        d="M19.5 50.5 L19.5 56.2 C19.5 58 21.2 59 24.2 59 C27 59 28.6 58 28.6 56.2 L28.6 52 Z"
        fill={variant.bodyShade}
        stroke={variant.stroke}
        stroke-width="2.3"
        stroke-linejoin="round"
      />
    </g>
    <g class="horizon-foot-r">
      <path
        d="M35.4 52 L35.4 56.2 C35.4 58 37 59 39.8 59 C42.8 59 44.5 58 44.5 56.2 L44.5 50.5 Z"
        fill={variant.bodyShade}
        stroke={variant.stroke}
        stroke-width="2.3"
        stroke-linejoin="round"
      />
    </g>

    <!-- Main Rounded Capsule Body -->
    <path
      d="M14.5 32.5 C14.5 18 21.5 11.5 32 11.5 C42.5 11.5 49.5 18 49.5 32.5 C49.5 46.8 44.8 54 32 54 C19.2 54 14.5 46.8 14.5 32.5 Z"
      fill={variant.body}
      stroke={variant.stroke}
      stroke-width="2.4"
    />

    <!-- Subtle Soft Bottom Inner Shading -->
    <path
      d="M23.5 52.2 C26.2 53 29 53.2 32 53.2 C35 53.2 37.8 53 40.5 52.2 C37.8 50.2 35 49.5 32 49.5 C29 49.5 26.2 50.2 23.5 52.2 Z"
      fill={variant.bodyShade}
      opacity="0.7"
    />

    <!-- Signature Horizon Dome Seam Lines -->
    <path
      d="M23 13.8 C24.2 16.5 24.4 19.8 24 22.8"
      stroke={variant.seam}
      stroke-width="1.35"
      stroke-linecap="round"
      opacity="0.75"
    />
    <path
      d="M41 13.8 C39.8 16.5 39.6 19.8 40 22.8"
      stroke={variant.seam}
      stroke-width="1.35"
      stroke-linecap="round"
      opacity="0.75"
    />

    {#if variant.accessory === 'visor_band'}
      <path
        d="M23.5 16.2 Q32 13.6 40.5 16.2"
        stroke={variant.accessoryColor}
        stroke-width="2"
        stroke-linecap="round"
        opacity="0.85"
      />
    {/if}

    <!-- Riveted Lower Hip Plates (faithful to Horizon mascot) -->
    <path
      d="M15.4 42.5 C16.6 48.2 20 51.8 24.8 53 L22.2 46.4 Z"
      fill={variant.plate}
      stroke={variant.stroke}
      stroke-width="1.7"
      stroke-linejoin="round"
    />
    <circle cx="20.4" cy="48.5" r="0.95" fill={variant.stroke} opacity="0.65" />

    <path
      d="M48.6 42.5 C47.4 48.2 44 51.8 39.2 53 L41.8 46.4 Z"
      fill={variant.plate}
      stroke={variant.stroke}
      stroke-width="1.7"
      stroke-linejoin="round"
    />
    <circle cx="43.6" cy="48.5" r="0.95" fill={variant.stroke} opacity="0.65" />

    <!-- Panoramic Dark Visor -->
    <path
      d="M15.2 26.2 C20.4 21.6 43.6 21.6 48.8 26.2 C49.9 30.6 49.7 35 48.6 38.4 C43.5 42.2 20.5 42.2 15.4 38.4 C14.3 35 14.1 30.6 15.2 26.2 Z"
      fill={variant.temple}
      stroke={variant.stroke}
      stroke-width="2.1"
      stroke-linejoin="round"
    />
    <path
      d="M17.8 25.8 C22.4 22.4 41.6 22.4 46.2 25.8 C47.4 30.2 47.2 34.8 46 38.2 C41.4 41.4 22.6 41.4 18 38.2 C16.8 34.8 16.6 30.2 17.8 25.8 Z"
      fill={variant.visor}
    />

    <!-- Expressive Visor Face (Eyes + Smile + Sparkles) -->
    <g class="horizon-face">
      <g class="horizon-eyes">
        <rect x="23" y="29.4" width="4.2" height="6.8" rx="2.1" fill={variant.eye} />
        <rect x="24" y="30.4" width="1.4" height="2" rx="0.7" fill={variant.eyeHighlight} opacity="0.7" />
        <rect x="36.8" y="29.4" width="4.2" height="6.8" rx="2.1" fill={variant.eye} />
        <rect x="37.8" y="30.4" width="1.4" height="2" rx="0.7" fill={variant.eyeHighlight} opacity="0.7" />
      </g>

      {#if activeMood === 'waiting'}
        <circle
          cx="32"
          cy="36.6"
          r="1.7"
          stroke={variant.eye}
          stroke-width="1.6"
          fill="none"
        />
      {:else if activeMood === 'error'}
        <path
          d="M29 37.6 Q32 35.4 35 37.6"
          stroke={variant.eye}
          stroke-width="1.9"
          stroke-linecap="round"
        />
      {:else}
        <path
          d="M28.6 35.8 Q32 38.9 35.4 35.8"
          stroke={variant.eye}
          stroke-width="2"
          stroke-linecap="round"
        />
      {/if}

      <!-- Signature Visor Sparkles -->
      <path
        class="horizon-sparkle-1"
        d="M42.3 24.4 L43 26.1 L44.7 26.8 L43 27.5 L42.3 29.2 L41.6 27.5 L39.9 26.8 L41.6 26.1 Z"
        fill={variant.eye}
      />
      <circle
        class="horizon-sparkle-2"
        cx="44.3"
        cy="30"
        r="0.95"
        fill={variant.eye}
        opacity="0.9"
      />
    </g>
  </g>
</svg>

<style>
  .horizon-whole {
    transform-origin: 32px 38px;
  }
  .horizon-arm-l {
    transform-origin: 15px 36px;
  }
  .horizon-arm-r {
    transform-origin: 49px 36px;
  }
  .horizon-foot-l {
    transform-origin: 24px 53px;
  }
  .horizon-foot-r {
    transform-origin: 40px 53px;
  }
  .horizon-eyes {
    transform-origin: 32px 32.8px;
  }
  .horizon-sparkle-1 {
    transform-origin: 42.3px 26.8px;
  }
  .horizon-sparkle-2 {
    transform-origin: 44.3px 30px;
  }
  .horizon-accessory {
    transform-origin: 32px 13px;
  }

  .horizon-mascot.is-working .horizon-whole {
    animation: horizon-bob 1.2s ease-in-out infinite;
  }
  .horizon-mascot.is-working .horizon-arm-l {
    animation: horizon-arm-left 0.6s ease-in-out infinite;
  }
  .horizon-mascot.is-working .horizon-arm-r {
    animation: horizon-arm-right 0.6s ease-in-out infinite;
  }
  .horizon-mascot.is-working .horizon-foot-l {
    animation: horizon-foot-left 0.6s ease-in-out infinite;
  }
  .horizon-mascot.is-working .horizon-foot-r {
    animation: horizon-foot-right 0.6s ease-in-out infinite;
  }
  .horizon-mascot.is-working .horizon-eyes {
    animation: horizon-eyes-work 2.4s ease-in-out infinite;
  }
  .horizon-mascot.is-working .horizon-sparkle-1 {
    animation: horizon-sparkle-pulse 1.1s ease-in-out infinite;
  }
  .horizon-mascot.is-working .horizon-sparkle-2 {
    animation: horizon-sparkle-pulse 1.1s ease-in-out 0.35s infinite;
  }
  .horizon-mascot.is-working .horizon-accessory {
    animation: horizon-accessory-sway 1.2s ease-in-out infinite;
  }

  @keyframes horizon-bob {
    0%,
    100% {
      transform: translateY(0px) rotate(0deg);
    }
    25% {
      transform: translateY(-2.4px) rotate(-2.5deg);
    }
    50% {
      transform: translateY(0.2px) rotate(0deg);
    }
    75% {
      transform: translateY(-2.4px) rotate(2.5deg);
    }
  }

  @keyframes horizon-arm-left {
    0%,
    100% {
      transform: rotate(0deg);
    }
    50% {
      transform: rotate(22deg) translateY(-1px);
    }
  }

  @keyframes horizon-arm-right {
    0%,
    100% {
      transform: rotate(-22deg) translateY(-1px);
    }
    50% {
      transform: rotate(0deg);
    }
  }

  @keyframes horizon-foot-left {
    0%,
    100% {
      transform: translateY(0px);
    }
    50% {
      transform: translateY(-1.6px);
    }
  }

  @keyframes horizon-foot-right {
    0%,
    100% {
      transform: translateY(-1.6px);
    }
    50% {
      transform: translateY(0px);
    }
  }

  @keyframes horizon-eyes-work {
    0%,
    100% {
      transform: translateX(0px) scaleY(1);
    }
    20% {
      transform: translateX(-1.3px) scaleY(1);
    }
    46% {
      transform: translateX(1.3px) scaleY(1);
    }
    50% {
      transform: translateX(1.3px) scaleY(0.18);
    }
    54% {
      transform: translateX(1.3px) scaleY(1);
    }
    78% {
      transform: translateX(0px) scaleY(1);
    }
  }

  @keyframes horizon-sparkle-pulse {
    0%,
    100% {
      transform: scale(1) rotate(0deg);
      opacity: 0.85;
    }
    50% {
      transform: scale(1.28) rotate(20deg);
      opacity: 1;
    }
  }

  @keyframes horizon-accessory-sway {
    0%,
    100% {
      transform: rotate(0deg);
    }
    25% {
      transform: rotate(-6deg);
    }
    75% {
      transform: rotate(6deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .horizon-mascot.is-working .horizon-whole,
    .horizon-mascot.is-working .horizon-arm-l,
    .horizon-mascot.is-working .horizon-arm-r,
    .horizon-mascot.is-working .horizon-foot-l,
    .horizon-mascot.is-working .horizon-foot-r,
    .horizon-mascot.is-working .horizon-eyes,
    .horizon-mascot.is-working .horizon-sparkle-1,
    .horizon-mascot.is-working .horizon-sparkle-2,
    .horizon-mascot.is-working .horizon-accessory {
      animation: none;
    }
  }
</style>
