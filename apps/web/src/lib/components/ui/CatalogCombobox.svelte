<script lang="ts">
  import type { Snippet } from 'svelte';
  import { Check, ChevronDown, CornerDownLeft, RefreshCw, X } from '@lucide/svelte';
  import {
    filterCatalogOptions,
    findSelectedCatalogOption,
    formatSelectedCatalogValue,
    normalizeCatalogValue,
    resolveCustomOptionValue,
    type CatalogComboboxOption,
  } from '$lib/provider-catalog-options';

  interface Props {
    id: string;
    value: string | null | undefined;
    options: readonly CatalogComboboxOption[];
    placeholder?: string;
    ariaLabel?: string;
    defaultOptionLabel?: string;
    defaultOptionDescription?: string;
    allowCustom?: boolean;
    disabled?: boolean;
    loading?: boolean;
    loadingText?: string;
    unsupported?: boolean;
    unsupportedText?: string;
    emptyText?: string;
    refreshLabel?: string;
    onSelect: (value: string | null) => void;
    onOpen?: () => void;
    onRefresh?: () => void;
    leadingIcon?: Snippet;
    defaultIcon?: Snippet;
    optionIcon?: Snippet<[CatalogComboboxOption]>;
  }

  let {
    id,
    value,
    options,
    placeholder = 'Provider default',
    ariaLabel,
    defaultOptionLabel = 'Provider default',
    defaultOptionDescription,
    allowCustom = true,
    disabled = false,
    loading = false,
    loadingText = 'Probing provider catalog...',
    unsupported = false,
    unsupportedText = 'Not supported by the selected model.',
    emptyText = 'No catalog options available yet. Type a custom ID to set one.',
    refreshLabel = 'Test & load catalog',
    onSelect,
    onOpen,
    onRefresh,
    leadingIcon,
    defaultIcon,
    optionIcon,
  }: Props = $props();

  type NavItem =
    | {
        key: string;
        kind: 'default';
        value: null;
        label: string;
        description?: string;
      }
    | {
        key: string;
        kind: 'saved-custom';
        value: string;
        label: string;
      }
    | {
        key: string;
        kind: 'option';
        value: string;
        option: CatalogComboboxOption;
      }
    | {
        key: string;
        kind: 'custom';
        value: string;
        label: string;
      };

  let open = $state(false);
  let openUpward = $state(false);
  let isTyping = $state(false);
  let query = $state('');
  let activeIndex = $state(0);

  let rootEl = $state<HTMLDivElement | null>(null);
  let inputEl = $state<HTMLInputElement | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);

  let listboxId = $derived(`${id}-listbox`);
  let normalizedValue = $derived(normalizeCatalogValue(value));
  let selectedOption = $derived(findSelectedCatalogOption(options, normalizedValue));
  let isSavedCustomValue = $derived(Boolean(normalizedValue && !selectedOption));
  let committedDisplay = $derived(formatSelectedCatalogValue(options, normalizedValue));
  let inputDisplayValue = $derived(isTyping ? query : committedDisplay);
  let activeQuery = $derived(isTyping ? query : '');
  let normalizedQuery = $derived(activeQuery.trim().toLowerCase());

  let filteredOptions = $derived(
    unsupported ? [] : filterCatalogOptions(options, activeQuery),
  );

  let customCandidate = $derived(
    !unsupported && isTyping
      ? resolveCustomOptionValue(options, activeQuery, allowCustom)
      : null,
  );

  let navItems = $derived.by((): NavItem[] => {
    const items: NavItem[] = [];
    const showDefault =
      (!unsupported || normalizedValue !== null) &&
      (!normalizedQuery ||
        defaultOptionLabel.toLowerCase().includes(normalizedQuery) ||
        (defaultOptionDescription?.toLowerCase().includes(normalizedQuery) ?? false));

    if (showDefault) {
      items.push({
        key: '__default__',
        kind: 'default',
        value: null,
        label: defaultOptionLabel,
        description: defaultOptionDescription,
      });
    }

    if (isSavedCustomValue && normalizedValue && !normalizedQuery) {
      items.push({
        key: `__saved_custom__:${normalizedValue}`,
        kind: 'saved-custom',
        value: normalizedValue,
        label: normalizedValue,
      });
    }

    for (const opt of filteredOptions) {
      items.push({
        key: `opt:${opt.id}`,
        kind: 'option',
        value: opt.id,
        option: opt,
      });
    }

    if (customCandidate) {
      items.push({
        key: `custom:${customCandidate}`,
        kind: 'custom',
        value: customCandidate,
        label: customCandidate,
      });
    }

    return items;
  });

  let activeItem = $derived(navItems[activeIndex] ?? null);
  let activeOptionId = $derived(
    open && activeItem ? `${id}-opt-${activeIndex}` : undefined,
  );

  $effect(() => {
    const len = navItems.length;
    if (len === 0) {
      activeIndex = 0;
    } else if (activeIndex >= len) {
      activeIndex = len - 1;
    }
  });

  $effect(() => {
    if (!open || !listEl || !activeItem) return;
    const el = listEl.querySelector(`[data-nav-index="${activeIndex}"]`);
    if (el instanceof HTMLElement) {
      el.scrollIntoView({ block: 'nearest' });
    }
  });

  function updatePlacement(): void {
    if (!rootEl) return;
    const rect = rootEl.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    openUpward = spaceBelow < 240 && spaceAbove > spaceBelow;
  }

  function highlightCurrentSelection(): void {
    const idx = navItems.findIndex((item) => item.value === normalizedValue);
    activeIndex = idx >= 0 ? idx : 0;
  }

  function openMenu(selectInputText = false): void {
    if (disabled) return;
    const wasOpen = open;
    updatePlacement();
    open = true;
    if (!wasOpen) {
      isTyping = false;
      query = '';
      highlightCurrentSelection();
      onOpen?.();
    }
    if (selectInputText && inputEl) {
      queueMicrotask(() => inputEl?.select());
    }
  }

  function closeMenu(commitEmptyCatalogDraft = false): void {
    if (
      commitEmptyCatalogDraft &&
      isTyping &&
      allowCustom &&
      !unsupported &&
      options.length === 0
    ) {
      const next = normalizeCatalogValue(query);
      if (next !== normalizedValue) {
        onSelect(next);
      }
    }
    open = false;
    isTyping = false;
    query = '';
  }

  function commitSelection(nextValue: string | null): void {
    const normalizedNext = normalizeCatalogValue(nextValue);
    open = false;
    isTyping = false;
    query = '';
    if (normalizedNext !== normalizedValue) {
      onSelect(normalizedNext);
    }
  }

  function handleInput(e: Event): void {
    if (disabled) return;
    const val = (e.currentTarget as HTMLInputElement).value;
    if (!open) {
      updatePlacement();
      open = true;
      onOpen?.();
    }
    isTyping = true;
    query = val;
    activeIndex = 0;
  }

  function handleFocus(): void {
    if (disabled) return;
    openMenu(true);
  }

  function handleInputClick(): void {
    if (disabled) return;
    if (!open) {
      openMenu(true);
    }
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (disabled) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        openMenu(false);
        return;
      }
      if (navItems.length > 0) {
        activeIndex = (activeIndex + 1) % navItems.length;
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        openMenu(false);
        if (navItems.length > 0) {
          activeIndex = navItems.length - 1;
        }
        return;
      }
      if (navItems.length > 0) {
        activeIndex = (activeIndex - 1 + navItems.length) % navItems.length;
      }
      return;
    }

    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      if (!open) {
        openMenu(false);
        return;
      }
      if (activeItem) {
        commitSelection(activeItem.value);
      } else if (allowCustom && !unsupported && isTyping) {
        commitSelection(query);
      }
      return;
    }

    if (e.key === 'Escape') {
      if (open) {
        e.preventDefault();
        e.stopPropagation();
        closeMenu(false);
      }
      return;
    }

    if (e.key === 'Tab' && open) {
      closeMenu(true);
    }
  }

  function handleClear(e: MouseEvent): void {
    e.preventDefault();
    e.stopPropagation();
    if (disabled) return;
    commitSelection(null);
    inputEl?.focus();
  }

  function handleToggleButton(e: MouseEvent): void {
    e.preventDefault();
    e.stopPropagation();
    if (disabled) return;
    if (open) {
      closeMenu(false);
    } else {
      inputEl?.focus();
      openMenu(true);
    }
  }

  function handleRefreshClick(e: MouseEvent): void {
    e.preventDefault();
    e.stopPropagation();
    onRefresh?.();
  }

  function handleWindowMousedown(e: MouseEvent): void {
    if (!open) return;
    const target = e.target as Node | null;
    if (rootEl && target && !rootEl.contains(target)) {
      closeMenu(true);
    }
  }
</script>

<svelte:window onmousedown={handleWindowMousedown} />

<div bind:this={rootEl} class="relative mt-1 w-full">
  <div
    class="flex h-8 w-full items-center gap-1.5 rounded-lg bg-base-100 px-2 ring-1 transition-[box-shadow,border-color,background-color] duration-150 {open
      ? 'ring-2 ring-primary/50'
      : 'ring-base-content/10 hover:ring-base-content/20 focus-within:ring-2 focus-within:ring-primary/50'} {disabled
      ? 'opacity-50'
      : ''}"
  >
    {#if leadingIcon}
      <span class="flex shrink-0 items-center text-base-content/55">
        {@render leadingIcon()}
      </span>
    {/if}

    <input
      bind:this={inputEl}
      {id}
      type="text"
      role="combobox"
      autocomplete="off"
      spellcheck="false"
      {disabled}
      readonly={unsupported}
      value={inputDisplayValue}
      placeholder={unsupported ? unsupportedText : placeholder}
      aria-label={ariaLabel}
      aria-autocomplete="list"
      aria-expanded={open}
      aria-controls={listboxId}
      aria-activedescendant={activeOptionId}
      onfocus={handleFocus}
      onclick={handleInputClick}
      oninput={handleInput}
      onkeydown={handleKeydown}
      class="min-w-0 flex-1 bg-transparent text-[11.5px] text-base-content placeholder:text-base-content/40 focus:outline-none {isSavedCustomValue &&
      !isTyping
        ? 'font-mono-tabular'
        : ''}"
    />

    {#if isSavedCustomValue && !isTyping}
      <span
        class="shrink-0 rounded bg-base-300/80 px-1 py-0.2 text-[9px] font-medium text-base-content/55"
        title="Custom ID not in current provider catalog"
      >
        custom
      </span>
    {/if}

    {#if normalizedValue && !disabled}
      <button
        type="button"
        tabindex="-1"
        onmousedown={(e) => e.preventDefault()}
        onclick={handleClear}
        title="Reset to default"
        aria-label="Clear selection"
        class="flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-md text-base-content/40 transition-colors hover:bg-base-300/70 hover:text-base-content"
      >
        <X class="h-3 w-3" />
      </button>
    {/if}

    <button
      type="button"
      tabindex="-1"
      {disabled}
      onmousedown={(e) => e.preventDefault()}
      onclick={handleToggleButton}
      aria-label={open ? 'Close options' : 'Open options'}
      class="flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-md text-base-content/45 transition-colors hover:bg-base-300/70 hover:text-base-content"
    >
      <ChevronDown
        class="h-3 w-3 transition-transform duration-150 {open ? 'rotate-180' : ''}"
      />
    </button>
  </div>

  {#if open}
    <div
      id={listboxId}
      role="listbox"
      tabindex="-1"
      aria-label={ariaLabel ?? placeholder}
      onmousedown={(e) => e.preventDefault()}
      class="floating-panel absolute right-0 left-0 z-40 flex flex-col overflow-hidden rounded-2xl border border-base-content/10 bg-base-200 {openUpward
        ? 'bottom-full mb-1.5'
        : 'top-full mt-1.5'}"
    >
      <div bind:this={listEl} class="max-h-60 overflow-y-auto p-1.5">
        {#if unsupported}
          <div class="px-2.5 py-2 text-[11px] leading-snug text-base-content/55">
            {unsupportedText}
          </div>
        {/if}

        {#each navItems as item, idx (item.key)}
          {@const isActive = idx === activeIndex}
          {@const isSelected =
            item.kind === 'default'
              ? normalizedValue === null
              : item.kind === 'custom'
                ? false
                : normalizedValue === item.value}
          <button
            id={`${id}-opt-${idx}`}
            data-nav-index={idx}
            type="button"
            role="option"
            aria-selected={isSelected}
            onmouseenter={() => (activeIndex = idx)}
            onclick={() => commitSelection(item.value)}
            class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors {isSelected
              ? isActive
                ? 'bg-primary/20 font-medium text-base-content'
                : 'bg-primary/15 font-medium text-base-content'
              : isActive
                ? 'bg-base-300/65 text-base-content'
                : 'text-base-content/80 hover:bg-base-300/65'}"
          >
            {#if item.kind === 'default'}
              <span class="flex min-w-0 items-center gap-2">
                {#if defaultIcon}
                  {@render defaultIcon()}
                {/if}
                <span class="min-w-0">
                  <span class="block truncate">{item.label}</span>
                  {#if item.description}
                    <span class="block truncate text-[10px] font-normal text-base-content/45">
                      {item.description}
                    </span>
                  {/if}
                </span>
              </span>
              {#if isSelected}
                <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
              {/if}
            {:else if item.kind === 'saved-custom'}
              <span class="min-w-0">
                <span class="flex items-center gap-1.5">
                  <span class="font-mono-tabular truncate">{item.label}</span>
                  <span
                    class="shrink-0 rounded bg-base-300/80 px-1 py-0.2 text-[9px] font-normal text-base-content/50"
                  >
                    custom
                  </span>
                </span>
                <span class="block truncate text-[10px] font-normal text-base-content/45">
                  Saved custom value
                </span>
              </span>
              {#if isSelected}
                <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
              {/if}
            {:else if item.kind === 'option'}
              <span class="flex min-w-0 items-center gap-2">
                {#if optionIcon}
                  {@render optionIcon(item.option)}
                {/if}
                <span class="min-w-0">
                  <span class="flex items-center gap-1.5">
                    <span class="truncate">{item.option.label}</span>
                    {#if item.option.badge}
                      <span
                        class="shrink-0 rounded bg-base-300/80 px-1 py-0.2 text-[9px] font-normal text-base-content/50"
                      >
                        {item.option.badge}
                      </span>
                    {/if}
                  </span>
                  {#if item.option.secondaryLabel || item.option.description}
                    <span class="block truncate text-[10px] font-normal text-base-content/45">
                      {#if item.option.secondaryLabel}
                        <span class="font-mono-tabular">{item.option.secondaryLabel}</span>
                      {/if}
                      {#if item.option.secondaryLabel && item.option.description}
                        <span> · </span>
                      {/if}
                      {#if item.option.description}
                        <span>{item.option.description}</span>
                      {/if}
                    </span>
                  {/if}
                </span>
              </span>
              {#if isSelected}
                <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
              {/if}
            {:else}
              <span class="flex min-w-0 items-center gap-2">
                <CornerDownLeft class="h-3.5 w-3.5 shrink-0 text-primary/80" />
                <span class="min-w-0">
                  <span class="block truncate">
                    Use <span class="font-mono-tabular font-medium">"{item.label}"</span>
                  </span>
                  <span class="block truncate text-[10px] font-normal text-base-content/45">
                    Custom value
                  </span>
                </span>
              </span>
            {/if}
          </button>
        {/each}

        {#if !unsupported && filteredOptions.length === 0 && normalizedQuery && !customCandidate}
          <div class="px-2.5 py-2.5 text-center text-[11px] text-base-content/50">
            No matching options for "{activeQuery.trim()}".
          </div>
        {/if}

        {#if !unsupported && options.length === 0}
          <div
            class="mt-1 border-t border-base-content/8 px-2.5 pt-2 pb-1.5 text-[11px] text-base-content/55"
          >
            {#if loading}
              <div class="flex items-center gap-2">
                <span class="loading loading-spinner loading-xs"></span>
                <span>{loadingText}</span>
              </div>
            {:else}
              <div class="flex items-center justify-between gap-2">
                <span class="leading-snug">{emptyText}</span>
                {#if onRefresh}
                  <button
                    type="button"
                    onclick={handleRefreshClick}
                    class="btn btn-ghost btn-xs shrink-0 gap-1 rounded-full px-2 text-[11px] text-primary hover:bg-primary/10"
                  >
                    <RefreshCw class="h-3 w-3" />
                    {refreshLabel}
                  </button>
                {/if}
              </div>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  {/if}
</div>
