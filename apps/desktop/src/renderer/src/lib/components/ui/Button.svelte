<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import { cn } from '$lib/utils';

  type Variant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger';
  type Size = 'xs' | 'sm' | 'md';

  interface Props extends HTMLButtonAttributes {
    variant?: Variant;
    size?: Size;
    circle?: boolean;
    children?: Snippet;
  }

  let {
    variant = 'secondary',
    size = 'sm',
    circle = false,
    class: className = '',
    type = 'button',
    children,
    ...rest
  }: Props = $props();

  const sizeClasses: Record<Size, string> = {
    xs: 'btn-xs text-[11px]',
    sm: 'btn-sm text-[12px]',
    md: 'btn-sm h-9 px-4 text-[13px]',
  };

  const variantClasses: Record<Variant, string> = {
    primary: 'btn-primary shadow-sm',
    secondary: 'bg-base-300/75 text-base-content border border-base-content/8 hover:bg-base-300',
    outline: 'btn-outline border-base-content/14 hover:bg-base-300/60 hover:border-base-content/25',
    ghost: 'btn-ghost text-base-content/65 hover:bg-base-300/55 hover:text-base-content',
    danger: 'btn-soft btn-error border border-error/20',
  };
</script>

<button
  {type}
  class={cn(
    'btn shrink-0 font-medium gap-1.5 select-none',
    circle ? 'btn-circle' : 'rounded-full',
    sizeClasses[size],
    variantClasses[variant],
    className,
  )}
  {...rest}
>
  {@render children?.()}
</button>
