<script lang="ts">
  interface Props {
    class?: string;
    label?: string;
  }

  let { class: className = 'h-5 w-5', label = 'Singularity' }: Props = $props();
</script>

<svg
  viewBox="0 0 24 24"
  fill="none"
  xmlns="http://www.w3.org/2000/svg"
  role="img"
  aria-label={label}
  class="shrink-0 select-none {className}"
>
  <!-- Crisp event-horizon ring -->
  <circle
    cx="11.5"
    cy="12.5"
    r="7.5"
    stroke="currentColor"
    stroke-opacity="0.88"
    stroke-width="2"
  />
  <!-- Luminous cobalt singularity core -->
  <circle cx="11.5" cy="12.5" r="3" fill="var(--color-primary)" />
  <!-- Signature orbital satellite dot -->
  <circle cx="19.2" cy="5.2" r="2.1" fill="var(--color-primary)" />
</svg>
