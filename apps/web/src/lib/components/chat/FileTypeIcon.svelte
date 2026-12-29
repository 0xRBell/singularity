<script lang="ts">
  import type { FileIconKind } from '$lib/markdown';

  interface Props {
    kind: FileIconKind;
    class?: string;
  }

  let { kind, class: className = 'h-3.5 w-3.5 shrink-0' }: Props = $props();
</script>

{#if kind === 'svelte'}
  <svg
    viewBox="0 0 16 16"
    fill="none"
    class="{className} text-[#e86c3a]"
    aria-hidden="true"
  >
    <path
      d="M11.6 3.2c-1-1.3-2.9-1.7-4.3-.9L4.7 3.9a3 3 0 0 0-1.3 3.4 2.8 2.8 0 0 0 .3 2.5A3 3 0 0 0 4.4 13c1 1.3 2.9 1.7 4.3.9l2.6-1.6a3 3 0 0 0 1.3-3.4 2.8 2.8 0 0 0-.3-2.5A3 3 0 0 0 11.6 3.2Z"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linejoin="round"
    />
    <path
      d="M9.6 5.6 6.4 7.5a.9.9 0 0 0-.1 1.5l2.1 1.2a.9.9 0 0 1-.1 1.5l-1.9 1.1"
      stroke="currentColor"
      stroke-width="1.25"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
{:else if kind === 'ts'}
  <svg
    viewBox="0 0 16 16"
    fill="none"
    class="{className} text-[#4b92e5]"
    aria-hidden="true"
  >
    <text
      x="1.5"
      y="12"
      fill="currentColor"
      font-family="Inter Variable, Inter, -apple-system, sans-serif"
      font-size="10.2"
      font-weight="800"
      letter-spacing="-0.06em"
    >TS</text>
  </svg>
{:else if kind === 'js'}
  <svg
    viewBox="0 0 16 16"
    fill="none"
    class="{className} text-[#d4a72c]"
    aria-hidden="true"
  >
    <text
      x="2"
      y="12"
      fill="currentColor"
      font-family="Inter Variable, Inter, -apple-system, sans-serif"
      font-size="10.2"
      font-weight="800"
      letter-spacing="-0.06em"
    >JS</text>
  </svg>
{:else if kind === 'json'}
  <svg
    viewBox="0 0 16 16"
    fill="none"
    class="{className} text-[#45a87a]"
    aria-hidden="true"
  >
    <path
      d="M5.7 3.2c-1 .2-1.4.8-1.4 1.9v1.6c0 .7-.4 1.1-1.1 1.3.7.2 1.1.6 1.1 1.3v1.6c0 1.1.4 1.7 1.4 1.9M10.3 3.2c1 .2 1.4.8 1.4 1.9v1.6c0 .7.4 1.1 1.1 1.3-.7.2-1.1.6-1.1 1.3v1.6c0 1.1-.4 1.7-1.4 1.9"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
{:else if kind === 'css'}
  <svg
    viewBox="0 0 16 16"
    fill="none"
    class="{className} text-[#5c9ee6]"
    aria-hidden="true"
  >
    <path
      d="M5.6 3.2c-.9.2-1.3.8-1.3 1.9v1.6c0 .7-.4 1.1-1.1 1.3.7.2 1.1.6 1.1 1.3v1.6c0 1.1.4 1.7 1.3 1.9M10.4 3.2c.9.2 1.3.8 1.3 1.9v1.6c0 .7.4 1.1 1.1 1.3-.7.2-1.1.6-1.1 1.3v1.6c0 1.1-.4 1.7-1.3 1.9"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
{:else if kind === 'md'}
  <svg
    viewBox="0 0 16 16"
    fill="none"
    class="{className} text-[#6499d8]"
    aria-hidden="true"
  >
    <path
      d="M1.8 11.4V4.8l2.5 3.1 2.5-3.1v6.6M11.8 4.8v6.4m0 0-2-2m2 2 2-2"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
{:else if kind === 'shell'}
  <svg
    viewBox="0 0 16 16"
    fill="none"
    class="{className} text-[#45a87a]"
    aria-hidden="true"
  >
    <path
      d="m3.5 4.8 3.2 3.2-3.2 3.2M8.2 11.4h4.3"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
{:else if kind === 'markup'}
  <svg
    viewBox="0 0 16 16"
    fill="none"
    class="{className} text-[#d97b52]"
    aria-hidden="true"
  >
    <path
      d="M5.6 4.7 2.4 8l3.2 3.3M10.4 4.7 13.6 8l-3.2 3.3M8.9 3.6 7.1 12.4"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
{:else if kind === 'sql'}
  <svg
    viewBox="0 0 16 16"
    fill="none"
    class="{className} text-[#4aa8b8]"
    aria-hidden="true"
  >
    <ellipse cx="8" cy="4.2" rx="4.5" ry="1.8" stroke="currentColor" stroke-width="1.3" />
    <path
      d="M3.5 4.2v7.6c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8V4.2M3.5 8c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8"
      stroke="currentColor"
      stroke-width="1.3"
    />
  </svg>
{:else if kind === 'py'}
  <svg
    viewBox="0 0 16 16"
    fill="none"
    class="{className} text-[#5a9ad6]"
    aria-hidden="true"
  >
    <path
      d="M8 2.4c-2.2 0-2.1 1-2.1 1v1.4h4.3v.5H4.3S2.4 5.1 2.4 8s1.6 2.8 1.6 2.8h1v-1.5s-.1-1.6 1.6-1.6h2.9s1.5 0 1.5-1.5V3.9S11.2 2.4 8 2.4Z"
      stroke="currentColor"
      stroke-width="1.2"
      stroke-linejoin="round"
    />
    <path
      d="M8 13.6c2.2 0 2.1-1 2.1-1v-1.4H5.8v-.5h5.9s1.9.2 1.9-2.7-1.6-2.8-1.6-2.8h-1v1.5s.1 1.6-1.6 1.6H6.5S5 8.3 5 9.8v2.3s-.2 1.5 3 1.5Z"
      stroke="currentColor"
      stroke-width="1.2"
      stroke-linejoin="round"
      opacity="0.72"
    />
  </svg>
{:else if kind === 'config'}
  <svg
    viewBox="0 0 16 16"
    fill="none"
    class="{className} text-[#9b87d6]"
    aria-hidden="true"
  >
    <circle cx="8" cy="8" r="2.2" stroke="currentColor" stroke-width="1.3" />
    <path
      d="M8 2.5v1.6M8 11.9v1.6M2.5 8h1.6M11.9 8h1.6M4.1 4.1l1.1 1.1M10.8 10.8l1.1 1.1M11.9 4.1l-1.1 1.1M5.2 10.8l-1.1 1.1"
      stroke="currentColor"
      stroke-width="1.25"
      stroke-linecap="round"
    />
  </svg>
{:else}
  <svg
    viewBox="0 0 16 16"
    fill="none"
    class="{className} text-base-content/55"
    aria-hidden="true"
  >
    <path
      d="M4.2 2.4h5.1l2.5 2.5v8.7H4.2V2.4Z"
      stroke="currentColor"
      stroke-width="1.3"
      stroke-linejoin="round"
    />
    <path d="M9.1 2.4v2.7h2.7" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />
  </svg>
{/if}
