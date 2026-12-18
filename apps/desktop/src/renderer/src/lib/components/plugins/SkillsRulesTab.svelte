<script lang="ts">
  import { untrack } from 'svelte';
  import type { Bot } from '@singularity/contracts';
  import { BookOpen, Check, FileText, Layers, RefreshCw } from '@lucide/svelte';
  import type { DiscoveredSkill, RulesDocument } from '$lib/api/types';
  import { isSkillEnabledForBot, nextBotSkillOverrides } from '$lib/plugins-helpers';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  // Skills section state
  let skillFilterBotId = $state<string>('');
  let loadingSkills = $state(false);
  let busySkillCells = $state<Record<string, boolean>>({});
  let skillError = $state<string | null>(null);

  // Rules editor state
  let rulesScopeKey = $state<string>('workspace');
  let rulesDoc = $state<RulesDocument | null>(null);
  let rulesContent = $state('');
  let loadingRules = $state(false);
  let savingRules = $state(false);
  let rulesSavedFlash = $state(false);
  let rulesError = $state<string | null>(null);
  let savedFlashTimer: ReturnType<typeof setTimeout> | null = null;

  let displayedSkills = $derived<DiscoveredSkill[]>(
    skillFilterBotId
      ? (pluginsStore.skillsByBot[skillFilterBotId] ?? pluginsStore.skills)
      : pluginsStore.skills,
  );

  let selectedSkillBot = $derived(
    skillFilterBotId
      ? (workspaceStore.bots.find((b) => b.id === skillFilterBotId) ?? null)
      : null,
  );

  $effect(() => {
    const botId = skillFilterBotId;
    untrack(() => {
      loadingSkills = true;
      skillError = null;
      void pluginsStore
        .refreshSkills(botId || undefined)
        .catch((err) => {
          skillError = err instanceof Error ? err.message : 'Failed to load Skills';
        })
        .finally(() => {
          loadingSkills = false;
        });
    });
  });

  $effect(() => {
    const key = rulesScopeKey;
    const isBotScope = key.startsWith('bot:');
    const botId = isBotScope ? key.slice(4) : undefined;
    untrack(() => {
      loadingRules = true;
      rulesError = null;
      void pluginsStore
        .loadRules(isBotScope ? 'bot' : 'workspace', botId)
        .then((doc) => {
          if (rulesScopeKey !== key) return;
          rulesDoc = doc;
          rulesContent = doc.content;
        })
        .catch((err) => {
          if (rulesScopeKey !== key) return;
          rulesError = err instanceof Error ? err.message : 'Failed to load AGENTS.md rules';
        })
        .finally(() => {
          if (rulesScopeKey === key) {
            loadingRules = false;
          }
        });
    });
  });

  $effect(() => {
    return () => {
      if (savedFlashTimer) {
        clearTimeout(savedFlashTimer);
        savedFlashTimer = null;
      }
    };
  });

  function layerLabel(layer: DiscoveredSkill['sourceLayer']): string {
    if (layer === 'bot') return 'Bot';
    if (layer === 'workspace') return 'Workspace';
    return 'Plugin';
  }

  function layerTone(layer: DiscoveredSkill['sourceLayer']): 'accent' | 'ok' | 'neutral' {
    if (layer === 'bot') return 'accent';
    if (layer === 'workspace') return 'ok';
    return 'neutral';
  }

  async function handleRefreshSkills(): Promise<void> {
    loadingSkills = true;
    skillError = null;
    try {
      await pluginsStore.refreshSkills(skillFilterBotId || undefined);
    } catch (err) {
      skillError = err instanceof Error ? err.message : 'Failed to refresh Skills';
    } finally {
      loadingSkills = false;
    }
  }

  async function handleToggleBotSkill(bot: Bot, skillName: string): Promise<void> {
    const key = `${bot.id}:${skillName}`;
    busySkillCells = { ...busySkillCells, [key]: true };
    skillError = null;
    try {
      const enabled = isSkillEnabledForBot(skillName, bot);
      const nextOverrides = nextBotSkillOverrides(bot, skillName, !enabled);
      await workspaceStore.updateBot(bot.id, { skillOverrides: nextOverrides });
      if (skillFilterBotId === bot.id) {
        await pluginsStore.refreshSkills(bot.id).catch(() => {});
      }
    } catch (err) {
      skillError =
        err instanceof Error ? err.message : `Failed to update Skill override for @${bot.slug}`;
    } finally {
      const next = { ...busySkillCells };
      delete next[key];
      busySkillCells = next;
    }
  }

  async function handleSaveRules(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    savingRules = true;
    rulesError = null;
    rulesSavedFlash = false;
    const isBotScope = rulesScopeKey.startsWith('bot:');
    const botId = isBotScope ? rulesScopeKey.slice(4) : undefined;
    try {
      const saved = await pluginsStore.saveRules({
        scope: isBotScope ? 'bot' : 'workspace',
        botId,
        content: rulesContent,
      });
      rulesDoc = saved;
      rulesContent = saved.content;
      rulesSavedFlash = true;
      if (savedFlashTimer) clearTimeout(savedFlashTimer);
      savedFlashTimer = setTimeout(() => {
        rulesSavedFlash = false;
        savedFlashTimer = null;
      }, 2200);
    } catch (err) {
      rulesError = err instanceof Error ? err.message : 'Failed to save AGENTS.md rules';
    } finally {
      savingRules = false;
    }
  }
</script>

<div class="space-y-8">
  <!-- Discovered Skills Section -->
  <section class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h3 class="text-[13px] font-semibold text-base-content">Discovered Skills (SKILL.md)</h3>
        <p class="mt-0.5 text-[12px] text-base-content/55">
          Precedence order: <span class="font-medium text-base-content/80">Bot</span> &gt;
          <span class="font-medium text-base-content/80">Workspace</span> &gt;
          <span class="font-medium text-base-content/80">Plugin</span>. Invoke any enabled Skill in
          chat with <span class="font-mono-tabular text-base-content/80">/skill-name</span>.
        </p>
      </div>

      <div class="flex shrink-0 flex-wrap items-center gap-2">
        <select
          bind:value={skillFilterBotId}
          aria-label="Inspect Skills for Bot"
          class="select select-xs h-8 rounded-full bg-base-200 px-3 text-[12px] text-base-content/80"
        >
          <option value="">All Workspace &amp; Plugin Skills</option>
          {#each workspaceStore.bots as bot (bot.id)}
            <option value={bot.id}>Bot: @{bot.slug} ({bot.name})</option>
          {/each}
        </select>

        <Button
          variant="secondary"
          size="xs"
          disabled={loadingSkills}
          onclick={handleRefreshSkills}
        >
          <RefreshCw class="h-3 w-3 {loadingSkills ? 'animate-spin' : ''}" />
          Rescan
        </Button>
      </div>
    </div>

    {#if skillError}
      <div class="alert alert-error alert-soft rounded-2xl py-2.5 text-[12px]">
        <span>{skillError}</span>
      </div>
    {/if}

    {#if displayedSkills.length === 0}
      <div
        class="rounded-2xl bg-base-200/60 p-6 text-center text-[12px] text-base-content/55 ring-1 ring-base-content/6"
      >
        <BookOpen class="mx-auto mb-2 h-5 w-5 opacity-45" />
        <p>No Skills discovered yet.</p>
        <p class="mt-1 text-[11px] text-base-content/45">
          Add <span class="font-mono-tabular">SKILL.md</span> folders under
          <span class="font-mono-tabular">shared/skills/</span>,
          <span class="font-mono-tabular">bots/&lt;slug&gt;/skills/</span>, or install a Plugin.
        </p>
      </div>
    {:else}
      <div class="space-y-2.5">
        {#each displayedSkills as skill (`${skill.sourceLayer}:${skill.pluginId ?? ''}:${skill.path}`)}
          <div
            class="rounded-2xl bg-base-200/75 p-4 ring-1 ring-base-content/6 {skill.shadowedBy
              ? 'opacity-70'
              : ''}"
          >
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-mono-tabular text-[13px] font-semibold text-base-content">
                    /{skill.name}
                  </span>
                  <Badge tone={layerTone(skill.sourceLayer)}>
                    <Layers class="h-3 w-3" />
                    {layerLabel(skill.sourceLayer)}
                  </Badge>
                  {#if skill.pluginId}
                    <span class="font-mono-tabular text-[11px] text-base-content/45">
                      {skill.pluginId}
                    </span>
                  {/if}
                  {#if skill.shadowedBy}
                    <Badge tone="warn">
                      Shadowed by {skill.shadowedBy === 'bot' ? 'Bot' : 'Workspace'}
                    </Badge>
                  {/if}
                </div>
                {#if skill.description}
                  <p class="mt-1 text-[12px] leading-relaxed text-base-content/65">
                    {skill.description}
                  </p>
                {/if}
                <div class="font-mono-tabular mt-1.5 break-all text-[11px] text-base-content/45">
                  {skill.path}
                </div>
              </div>

              {#if !skill.shadowedBy && selectedSkillBot}
                {@const cellKey = `${selectedSkillBot.id}:${skill.name}`}
                {@const botEnabled = isSkillEnabledForBot(skill.name, selectedSkillBot)}
                <label class="flex shrink-0 cursor-pointer items-center gap-2 text-[11px]">
                  <span class="text-base-content/60">@{selectedSkillBot.slug}</span>
                  <input
                    type="checkbox"
                    class="toggle toggle-primary toggle-xs"
                    checked={botEnabled}
                    disabled={Boolean(busySkillCells[cellKey])}
                    aria-label="Enable {skill.name} for {selectedSkillBot.name}"
                    onchange={() => handleToggleBotSkill(selectedSkillBot, skill.name)}
                  />
                </label>
              {/if}
            </div>

            {#if !skill.shadowedBy && !selectedSkillBot && workspaceStore.bots.length > 0}
              <div class="mt-3 flex flex-wrap items-center gap-1.5 border-t border-base-content/6 pt-2.5">
                <span class="mr-1 text-[11px] text-base-content/45">Bot overrides:</span>
                {#each workspaceStore.bots as bot (bot.id)}
                  {@const enabled = isSkillEnabledForBot(skill.name, bot)}
                  {@const cellKey = `${bot.id}:${skill.name}`}
                  <button
                    type="button"
                    disabled={Boolean(busySkillCells[cellKey])}
                    onclick={() => handleToggleBotSkill(bot, skill.name)}
                    class="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors {enabled
                      ? 'bg-primary/14 text-primary ring-1 ring-primary/30'
                      : 'bg-base-100 text-base-content/45 line-through ring-1 ring-base-content/8 hover:text-base-content/75'}"
                    title={enabled
                      ? `Enabled for @${bot.slug} (click to disable)`
                      : `Disabled for @${bot.slug} (click to enable)`}
                  >
                    <span class="font-mono-tabular">@{bot.slug}</span>
                  </button>
                {/each}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </section>

  <!-- AGENTS.md Rules Editor -->
  <section class="space-y-4 border-t border-base-content/6 pt-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <div class="flex items-center gap-2">
          <FileText class="h-4 w-4 text-base-content/65" />
          <h3 class="text-[13px] font-semibold text-base-content">AGENTS.md Rules Editor</h3>
          {#if rulesSavedFlash}
            <Badge tone="ok">
              <Check class="h-3 w-3" />
              Saved
            </Badge>
          {/if}
        </div>
        <p class="mt-0.5 text-[12px] text-base-content/55">
          Shared Workspace rules or per-Bot <span class="font-mono-tabular">AGENTS.md</span> files
          respected natively by ACP agents.
        </p>
      </div>

      <select
        bind:value={rulesScopeKey}
        aria-label="AGENTS.md scope"
        class="select select-xs h-8 rounded-full bg-base-200 px-3 text-[12px] text-base-content/85"
      >
        <option value="workspace">Workspace AGENTS.md</option>
        {#each workspaceStore.bots as bot (bot.id)}
          <option value={`bot:${bot.id}`}>Bot @{bot.slug} — AGENTS.md</option>
        {/each}
      </select>
    </div>

    {#if rulesError}
      <div class="alert alert-error alert-soft rounded-2xl py-2.5 text-[12px]">
        <span>{rulesError}</span>
      </div>
    {/if}

    <form
      onsubmit={handleSaveRules}
      class="space-y-3 rounded-3xl bg-base-200/70 p-5 ring-1 ring-base-content/6"
    >
      <div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <span class="font-mono-tabular truncate text-base-content/55">
          {rulesDoc?.path ?? 'Loading path...'}
        </span>
        {#if rulesDoc}
          <Badge tone={rulesDoc.exists ? 'ok' : 'neutral'}>
            {rulesDoc.exists ? 'Exists' : 'Not created yet'}
          </Badge>
        {/if}
      </div>

      <textarea
        rows="9"
        bind:value={rulesContent}
        disabled={loadingRules}
        placeholder="# Workspace Rules&#10;&#10;Add conventions, coding standards, or guardrails for Bots..."
        aria-label="AGENTS.md content"
        class="textarea font-mono-tabular w-full resize-y rounded-2xl bg-base-100 text-[12px] leading-relaxed"
      ></textarea>

      <div class="flex items-center justify-between gap-2">
        <span class="font-mono-tabular text-[11px] text-base-content/45">
          {#if rulesDoc?.updatedAt}
            Last updated {new Date(rulesDoc.updatedAt).toLocaleString()}
          {:else}
            Saving creates the AGENTS.md file on disk.
          {/if}
        </span>
        <Button type="submit" variant="primary" size="sm" disabled={savingRules || loadingRules}>
          {savingRules ? 'Saving...' : 'Save Rules'}
        </Button>
      </div>
    </form>
  </section>
</div>
