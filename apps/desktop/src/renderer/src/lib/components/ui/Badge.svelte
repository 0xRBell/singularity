<script lang="ts">
  import type { Snippet } from 'svelte';
  import { cn } from '$lib/utils';

  type Tone = 'neutral' | 'ok' | 'warn' | 'err' | 'accent';

  interface Props {
    tone?: Tone;
    class?: string;
    children?: Snippet;
  }

  let { tone = 'neutral', class: className = '', children }: Props = $props();

  const toneClasses: Record<Tone, string> = {
    neutral: 'bg-base-300/75 text-base-content/70 border-0',
    ok: 'badge-soft badge-success',
    warn: 'badge-soft badge-warning',
    err: 'badge-soft badge-error',
    accent: 'badge-soft badge-primary',
  };
</script>

<span
  class={cn(
    'badge badge-sm h-auto shrink-0 whitespace-nowrap rounded-full gap-1 px-2.5 py-1 text-[11px] font-medium leading-none',
    toneClasses[tone],
    className,
  )}
>
  {@render children?.()}
</span>
