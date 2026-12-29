<script lang="ts">
  import { getQuotaHealthTone, type QuotaHealthTone } from '$lib/usage-chart';

  interface Props {
    percent: number;
    size?: number;
    strokeWidth?: number;
    tone?: QuotaHealthTone | 'primary';
    label?: string;
    showValue?: boolean;
  }

  let {
    percent,
    size = 44,
    strokeWidth = 3.5,
    tone,
    label,
    showValue = true,
  }: Props = $props();

  const clamped = $derived(Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0)));
  const rounded = $derived(Math.round(clamped));
  const resolvedTone = $derived(tone ?? getQuotaHealthTone(clamped));

  const center = $derived(size / 2);
  const radius = $derived((size - strokeWidth) / 2);
  const circumference = $derived(2 * Math.PI * radius);
  const dashOffset = $derived(circumference * (1 - clamped / 100));

  const strokeClass = $derived.by(() => {
    switch (resolvedTone) {
      case 'err':
        return 'text-error';
      case 'warn':
        return 'text-warning';
      case 'primary':
        return 'text-primary';
      case 'ok':
      default:
        return 'text-success';
    }
  });
</script>

<div
  class="relative inline-flex shrink-0 items-center justify-center"
  style="width: {size}px; height: {size}px;"
  role="img"
  aria-label={label ?? `${rounded}% remaining`}
>
  <svg
    width={size}
    height={size}
    viewBox="0 0 {size} {size}"
    class="-rotate-90 overflow-visible"
    aria-hidden="true"
  >
    <circle
      cx={center}
      cy={center}
      r={radius}
      fill="none"
      stroke="currentColor"
      stroke-width={strokeWidth}
      class="text-base-content/10"
    />
    <circle
      cx={center}
      cy={center}
      r={radius}
      fill="none"
      stroke="currentColor"
      stroke-width={strokeWidth}
      stroke-linecap="round"
      stroke-dasharray={circumference}
      stroke-dashoffset={dashOffset}
      class="{strokeClass} transition-[stroke-dashoffset] duration-300 ease-out motion-reduce:transition-none"
    />
  </svg>
  {#if showValue}
    <span
      class="pointer-events-none absolute font-mono text-[10px] font-semibold leading-none tabular-nums text-base-content/85"
    >
      {rounded}%
    </span>
  {/if}
</div>
