<script lang="ts">
  import type { HorizonAvatarVariant } from '@singularity/contracts';

  type HorizonMascotShape =
    'classic' | 'cube' | 'antenna' | 'catear' | 'headphones' | 'pill' | 'hex' | 'halo';

  type HorizonMascotExpression =
    'happy' | 'focused' | 'upbeat' | 'curious' | 'wink' | 'chill' | 'starry' | 'thinking';

  interface Props {
    variantId?: HorizonAvatarVariant;
    color?: string;
    shape?: HorizonMascotShape;
    working?: boolean;
    mood?: 'idle' | 'working' | 'waiting' | 'error';
    expression?: HorizonMascotExpression;
    class?: string;
    label?: string;
  }

  const spriteModules = import.meta.glob('./sprites/*/*.webp', {
    eager: true,
    import: 'default',
  }) as Record<string, string>;

  const VALID_SHAPES = new Set<HorizonMascotShape>([
    'classic',
    'cube',
    'antenna',
    'catear',
    'headphones',
    'pill',
    'hex',
    'halo',
  ]);

  const EXPRESSION_SHAPE: Record<HorizonMascotExpression, HorizonMascotShape> = {
    happy: 'classic',
    focused: 'cube',
    upbeat: 'antenna',
    curious: 'catear',
    wink: 'headphones',
    chill: 'pill',
    starry: 'halo',
    thinking: 'hex',
  };

  const COLOR_MAP: Record<string, string> = {
    classic: 'pearl',
    pearl: 'pearl',
    neutral: 'pearl',
    cobalt: 'cobalt',
    blue: 'cobalt',
    sage: 'mint',
    mint: 'mint',
    teal: 'mint',
    ember: 'coral',
    coral: 'coral',
    orange: 'coral',
    nebula: 'violet',
    violet: 'violet',
    purple: 'violet',
    midnight: 'emerald',
    emerald: 'emerald',
    green: 'emerald',
    solar: 'amber',
    amber: 'amber',
    yellow: 'amber',
    rose: 'rose',
    pink: 'rose',
  };

  let {
    variantId = 'classic',
    color,
    shape,
    working = false,
    mood = 'idle',
    expression = 'happy',
    class: className = 'h-6 w-6',
    label = 'Singularity Bot',
  }: Props = $props();

  let isWorking = $derived(working || mood === 'working');
  let activeMood = $derived(isWorking ? 'working' : mood);
  let resolvedColor = $derived(COLOR_MAP[color ?? ''] ?? COLOR_MAP[variantId] ?? 'pearl');
  let resolvedShape = $derived(
    shape && VALID_SHAPES.has(shape) ? shape : (EXPRESSION_SHAPE[expression] ?? 'classic'),
  );
  let spriteSrc = $derived(
    spriteModules[`./sprites/${resolvedShape}/${resolvedColor}.webp`] ??
      spriteModules[`./sprites/classic/${resolvedColor}.webp`] ??
      spriteModules['./sprites/classic/pearl.webp'],
  );
</script>

<span
  class="relative inline-flex items-center justify-center shrink-0 select-none {className}"
  class:is-working={isWorking}
  class:is-waiting={activeMood === 'waiting'}
  class:is-error={activeMood === 'error'}
  role="img"
  aria-label={label}
>
  <span class="mascot-body relative inline-flex h-full w-full items-center justify-center">
    <img
      src={spriteSrc}
      alt=""
      aria-hidden="true"
      draggable="false"
      class="h-full w-full object-contain pointer-events-none"
    />

    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      class="pointer-events-none absolute inset-0 h-full w-full"
      aria-hidden="true"
    >
      <g class="bot-eyes">
        {#if activeMood === 'waiting'}
          <circle cx="25.5" cy="27.5" r="2.5" fill="none" stroke="#FFA726" stroke-width="1.8" />
          <circle cx="38.5" cy="27.5" r="2.5" fill="none" stroke="#FFA726" stroke-width="1.8" />
          <circle cx="32" cy="32.2" r="1.1" fill="#FFB74D" />
        {:else if activeMood === 'error'}
          <line
            x1="22.8"
            y1="27.5"
            x2="28.2"
            y2="27.5"
            stroke="#FF7043"
            stroke-width="2.2"
            stroke-linecap="round"
          />
          <line
            x1="35.8"
            y1="27.5"
            x2="41.2"
            y2="27.5"
            stroke="#FF7043"
            stroke-width="2.2"
            stroke-linecap="round"
          />
          <path
            d="M 29 33 Q 32 30.8 35 33"
            fill="none"
            stroke="#FF7043"
            stroke-width="1.7"
            stroke-linecap="round"
          />
        {:else if expression === 'focused'}
          <path d="M 22.4 25.2 L 28.6 26.8 L 28.6 30 Q 25.5 31 22.4 29.6 Z" fill="#FFA726" />
          <path d="M 41.6 25.2 L 35.4 26.8 L 35.4 30 Q 38.5 31 41.6 29.6 Z" fill="#FFA726" />
          <path
            d="M 28.5 32.2 Q 32.4 33.1 36 31"
            fill="none"
            stroke="#FFB74D"
            stroke-width="1.7"
            stroke-linecap="round"
          />
        {:else if expression === 'upbeat'}
          <path
            d="M 22.4 29 Q 25.5 24 28.6 29"
            fill="none"
            stroke="#FFA726"
            stroke-width="2.1"
            stroke-linecap="round"
          />
          <path
            d="M 35.4 29 Q 38.5 24 41.6 29"
            fill="none"
            stroke="#FFA726"
            stroke-width="2.1"
            stroke-linecap="round"
          />
          <path d="M 27.8 30.8 Q 32 35.6 36.2 30.8 Z" fill="#FFB74D" />
        {:else if expression === 'curious'}
          <circle cx="25.5" cy="28" r="2.4" fill="#FFA726" />
          <circle cx="24.7" cy="27" r="0.7" fill="#FFE082" />
          <circle cx="38.5" cy="26.5" r="3.2" fill="#FFA726" />
          <circle cx="37.5" cy="25.2" r="0.95" fill="#FFE082" />
          <circle cx="32" cy="32.6" r="1.5" fill="none" stroke="#FFB74D" stroke-width="1.5" />
        {:else if expression === 'wink'}
          <rect x="23.3" y="23.8" width="4.4" height="6.8" rx="2.2" fill="#FFA726" />
          <circle cx="24.7" cy="25.7" r="0.8" fill="#FFE082" />
          <path
            d="M 35.4 28.4 Q 38.5 24.8 41.6 28.4"
            fill="none"
            stroke="#FFA726"
            stroke-width="2.1"
            stroke-linecap="round"
          />
          <path
            d="M 28.2 31.4 Q 32 34.8 35.8 31.2"
            fill="none"
            stroke="#FFB74D"
            stroke-width="1.7"
            stroke-linecap="round"
          />
        {:else if expression === 'chill'}
          <path
            d="M 22.4 27.5 L 28.6 27.5"
            stroke="#FFA726"
            stroke-width="1.9"
            stroke-linecap="round"
          />
          <path d="M 23 28.1 Q 25.5 31 28 28.1 Z" fill="#FFA726" opacity="0.88" />
          <path
            d="M 35.4 27.5 L 41.6 27.5"
            stroke="#FFA726"
            stroke-width="1.9"
            stroke-linecap="round"
          />
          <path d="M 36 28.1 Q 38.5 31 41 28.1 Z" fill="#FFA726" opacity="0.88" />
          <path
            d="M 29.2 32.4 L 34.8 32.4"
            fill="none"
            stroke="#FFB74D"
            stroke-width="1.6"
            stroke-linecap="round"
          />
        {:else if expression === 'starry'}
          <path
            class="bot-sparkle"
            d="M 25.5 23.4 L 26.4 26.3 L 29.3 27.2 L 26.4 28.1 L 25.5 31 L 24.6 28.1 L 21.7 27.2 L 24.6 26.3 Z"
            fill="#FFA726"
          />
          <path
            class="bot-sparkle"
            d="M 38.5 23.4 L 39.4 26.3 L 42.3 27.2 L 39.4 28.1 L 38.5 31 L 37.6 28.1 L 34.7 27.2 L 37.6 26.3 Z"
            fill="#FFA726"
          />
          <path
            d="M 28.2 31.4 Q 32 35 35.8 31.4"
            fill="none"
            stroke="#FFB74D"
            stroke-width="1.7"
            stroke-linecap="round"
          />
        {:else if expression === 'thinking'}
          <circle cx="27" cy="25.8" r="2.1" fill="#FFA726" />
          <circle cx="40" cy="25.8" r="2.1" fill="#FFA726" />
          <circle cx="28.8" cy="32.2" r="0.85" fill="#FFB74D" />
          <circle cx="32" cy="32.2" r="0.85" fill="#FFB74D" />
          <circle cx="35.2" cy="32.2" r="0.85" fill="#FFB74D" />
        {:else}
          <!-- happy (default) -->
          <rect x="23.3" y="23.8" width="4.4" height="6.8" rx="2.2" fill="#FFA726" />
          <circle cx="24.7" cy="25.7" r="0.8" fill="#FFE082" />
          <rect x="36.3" y="23.8" width="4.4" height="6.8" rx="2.2" fill="#FFA726" />
          <circle cx="37.7" cy="25.7" r="0.8" fill="#FFE082" />
          <path
            d="M 28.5 31.4 Q 32 34.8 35.5 31.4"
            fill="none"
            stroke="#FFB74D"
            stroke-width="1.7"
            stroke-linecap="round"
          />
          <path
            class="bot-sparkle"
            d="M 43.2 21.6 L 43.8 23.2 L 45.4 23.8 L 43.8 24.4 L 43.2 26 L 42.6 24.4 L 41 23.8 L 42.6 23.2 Z"
            fill="#FFB74D"
          />
        {/if}
      </g>
    </svg>
  </span>
</span>

<style>
  .mascot-body {
    transform-origin: center;
    will-change: transform;
  }

  .bot-eyes {
    transform-box: fill-box;
    transform-origin: center;
  }

  .bot-sparkle {
    transform-box: fill-box;
    transform-origin: center;
  }

  /* 1. Capsule Body Motion when working */
  .is-working .mascot-body {
    animation: mascot-hover 3s ease-in-out infinite;
  }

  /* 2. Visor Eye Life when working (blink + horizontal glance) */
  .is-working .bot-eyes {
    animation: bot-eyes-active 2.8s ease-in-out infinite;
  }

  .is-working .bot-sparkle {
    animation: bot-twinkle 1.8s ease-in-out infinite;
  }

  /* 3. Mood Micro-Motions */
  .is-waiting .bot-eyes {
    animation: bot-wait-pulse 2.2s ease-in-out infinite;
  }

  .is-error .mascot-body {
    animation: mascot-error-shake 0.45s cubic-bezier(0.36, 0.07, 0.19, 0.97) 1;
  }

  @keyframes mascot-hover {
    0%,
    100% {
      transform: translateY(0) rotate(-1.6deg);
    }
    50% {
      transform: translateY(-2.5px) rotate(1.6deg);
    }
  }

  @keyframes bot-eyes-active {
    0%,
    100% {
      transform: translateX(0) scaleY(1);
      opacity: 1;
    }
    18%,
    40% {
      transform: translateX(-1.2px) scaleY(1);
      opacity: 1;
    }
    45% {
      transform: translateX(0) scaleY(0.15);
      opacity: 0.78;
    }
    50%,
    78% {
      transform: translateX(1.2px) scaleY(1);
      opacity: 1;
    }
  }

  @keyframes bot-twinkle {
    0%,
    100% {
      transform: scale(1);
      opacity: 1;
    }
    50% {
      transform: scale(1.22);
      opacity: 0.6;
    }
  }

  @keyframes bot-wait-pulse {
    0%,
    100% {
      transform: scale(1);
      opacity: 1;
    }
    50% {
      transform: scale(0.92);
      opacity: 0.52;
    }
  }

  @keyframes mascot-error-shake {
    0%,
    100% {
      transform: translateX(0);
    }
    20% {
      transform: translateX(-2.5px) rotate(-2deg);
    }
    40% {
      transform: translateX(2.5px) rotate(2deg);
    }
    60% {
      transform: translateX(-1.8px) rotate(-1deg);
    }
    80% {
      transform: translateX(1.8px) rotate(1deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .is-working .mascot-body,
    .is-working .bot-eyes,
    .is-working .bot-sparkle,
    .is-waiting .bot-eyes,
    .is-error .mascot-body {
      animation: none;
    }
  }
</style>
