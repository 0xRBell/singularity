<script lang="ts">
  import type { BotAvatar, BotRuntimeStatus } from '@singularity/contracts';
  import { isSafeImageAvatarUrl, resolveHorizonLook } from '$lib/avatars';
  import HorizonMascot from './HorizonMascot.svelte';

  type AvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

  interface Props {
    avatar?: BotAvatar | null;
    name?: string;
    seed?: string;
    status?: BotRuntimeStatus;
    working?: boolean;
    size?: AvatarSize;
    framed?: boolean;
    showStatusBadge?: boolean;
    class?: string;
  }

  let {
    avatar = null,
    name = 'Bot',
    seed = '',
    status = 'idle',
    working = false,
    size = 'md',
    framed = false,
    showStatusBadge = true,
    class: className = '',
  }: Props = $props();

  let imageFailed = $state(false);
  let lastImageSrc = '';

  let imageSrc = $derived(
    avatar?.kind === 'image' && isSafeImageAvatarUrl(avatar.value) ? avatar.value : null,
  );

  $effect(() => {
    const next = imageSrc ?? '';
    if (next !== lastImageSrc) {
      lastImageSrc = next;
      imageFailed = false;
    }
  });

  let useImage = $derived(Boolean(imageSrc && !imageFailed));
  let horizonLook = $derived(resolveHorizonLook(avatar, seed || name));
  let isWorking = $derived(working || status === 'thinking');
  let mascotMood = $derived<'idle' | 'working' | 'waiting' | 'error'>(
    isWorking
      ? 'working'
      : status === 'waiting_approval'
        ? 'waiting'
        : status === 'error'
          ? 'error'
          : 'idle',
  );

  const sizeStyles: Record<
    AvatarSize,
    { box: string; radius: string; badge: string }
  > = {
    xs: {
      box: 'h-5 w-5',
      radius: 'rounded-[6px]',
      badge: 'h-1.5 w-1.5 -right-0.5 -bottom-0.5',
    },
    sm: {
      box: 'h-6 w-6',
      radius: 'rounded-lg',
      badge: 'h-2 w-2 -right-0.5 -bottom-0.5',
    },
    md: {
      box: 'h-7 w-7',
      radius: 'rounded-lg',
      badge: 'h-2 w-2 -right-0.5 -bottom-0.5',
    },
    lg: {
      box: 'h-10 w-10',
      radius: 'rounded-xl',
      badge: 'h-2.5 w-2.5 right-0 bottom-0',
    },
    xl: {
      box: 'h-12 w-12',
      radius: 'rounded-2xl',
      badge: 'h-3 w-3 right-0.5 bottom-0.5',
    },
  };

  let dims = $derived(sizeStyles[size]);
</script>

<span
  class="relative inline-flex shrink-0 items-center justify-center {dims.box} {className}"
  data-avatar-kind={useImage ? 'image' : 'horizon'}
  data-working={isWorking ? 'true' : 'false'}
>
  {#if useImage && imageSrc}
    <span
      class="block h-full w-full overflow-hidden bg-base-200 {dims.radius} {isWorking
        ? 'bot-avatar-image-working ring-2 ring-primary/70'
        : 'ring-1 ring-base-content/10'}"
    >
      <img
        src={imageSrc}
        alt={name}
        class="h-full w-full object-cover"
        draggable="false"
        onerror={() => {
          imageFailed = true;
        }}
      />
    </span>
  {:else}
    <HorizonMascot
      color={horizonLook.color}
      shape={horizonLook.shape}
      expression={horizonLook.expression}
      working={isWorking}
      mood={mascotMood}
      label={name}
      class="h-full w-full"
    />
  {/if}

  {#if showStatusBadge && (status === 'waiting_approval' || status === 'error')}
    <span
      class="pointer-events-none absolute rounded-full ring-2 ring-base-200 {dims.badge} {status ===
      'waiting_approval'
        ? 'bg-warning'
        : 'bg-error'}"
      title={status === 'waiting_approval' ? 'Waiting for Approval' : 'Bot Error'}
    ></span>
  {/if}
</span>

<style>
  .bot-avatar-image-working {
    animation: avatar-img-pulse 1.5s ease-in-out infinite;
  }

  @keyframes avatar-img-pulse {
    0%,
    100% {
      transform: translateY(0px);
    }
    50% {
      transform: translateY(-1.5px);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .bot-avatar-image-working {
      animation: none;
    }
  }
</style>
