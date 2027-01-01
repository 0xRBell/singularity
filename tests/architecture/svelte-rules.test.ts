import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SYNTHETIC_SVELTE_PATH = path.join(
  REPO_ROOT,
  'apps/web/src/lib/components/__synthetic_rules_check__.svelte',
);

const eslint = new ESLint({
  cwd: REPO_ROOT,
  overrideConfigFile: path.join(REPO_ROOT, 'eslint.config.mjs'),
  cache: false,
});

async function lintSyntheticSvelte(source: string) {
  const [result] = await eslint.lintText(source, { filePath: SYNTHETIC_SVELTE_PATH });
  if (!result) {
    throw new Error('ESLint returned no lint result for synthetic Svelte component');
  }
  return result;
}

describe('Svelte 5 pure-runes ESLint enforcement', () => {
  it('rejects Svelte 4 export let props', async () => {
    const result = await lintSyntheticSvelte(`
<script lang="ts">
  export let foo = 1;
</script>
<p>{foo}</p>
`);
    const errors = result.messages.filter((m) => m.severity === 2);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((m) => /export let|props_invalid_placement|runes/i.test(m.message))).toBe(
      true,
    );
  });

  it('rejects Svelte 4 $: reactive statements', async () => {
    const result = await lintSyntheticSvelte(`
<script lang="ts">
  let foo = 1;
  let bar = 0;
  $: bar = foo * 2;
</script>
<p>{bar}</p>
`);
    const errors = result.messages.filter((m) => m.severity === 2);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((m) => /\$:|legacy_reactive|runes/i.test(m.message))).toBe(true);
  });

  it('rejects Svelte 4 <slot /> elements', async () => {
    const result = await lintSyntheticSvelte(`
<div class="container">
  <slot />
</div>
`);
    const errors = result.messages.filter((m) => m.severity === 2);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((m) => /slot|render/i.test(m.message))).toBe(true);
  });

  it('rejects Svelte 4 createEventDispatcher imports', async () => {
    const result = await lintSyntheticSvelte(`
<script lang="ts">
  import { createEventDispatcher } from 'svelte';

  const dispatch = createEventDispatcher();
  function notify(): void {
    dispatch('done');
  }
</script>
<button type="button" onclick={notify}>Notify</button>
`);
    const errors = result.messages.filter((m) => m.severity === 2);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((m) => /createEventDispatcher/i.test(m.message))).toBe(true);
  });

  it('rejects {@html} in apps/web Svelte components', async () => {
    const result = await lintSyntheticSvelte(`
<script lang="ts">
  let { html = '' }: { html?: string } = $props();
</script>
<div>{@html html}</div>
`);
    const errors = result.messages.filter((m) => m.severity === 2);
    expect(errors.length).toBeGreaterThan(0);
    expect(
      errors.some((m) => /html|at-html/i.test(m.message) || m.ruleId === 'svelte/no-at-html-tags'),
    ).toBe(true);
  });

  it('accepts a valid Svelte 5 runes component with zero errors and warnings', async () => {
    const result = await lintSyntheticSvelte(`
<script lang="ts">
  import type { Snippet } from 'svelte';

  let { count = 1, children }: { count?: number; children?: Snippet } = $props();
  let doubled = $derived(count * 2);
</script>

<div>
  <span>{doubled}</span>
  {#if children}
    {@render children()}
  {/if}
</div>
`);
    expect(result.errorCount).toBe(0);
    expect(result.warningCount).toBe(0);
    expect(result.messages).toEqual([]);
  });
});
