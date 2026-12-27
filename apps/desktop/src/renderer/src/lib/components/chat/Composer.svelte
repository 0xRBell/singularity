<script lang="ts">
  import { tick, type Snippet } from 'svelte';
  import { AtSign, ChevronRight, Code2, Paperclip, Plus, Slash } from '@lucide/svelte';
  import {
    appendComposerTrigger,
    buildMentionCandidates,
    filterSkillCandidates,
    type ComposerMentionCandidate,
    type ComposerSkillCandidate,
  } from '$lib/composer';
  import {
    detectListLine,
    handleListShiftEnter,
    handleListTab,
  } from '$lib/composer-lists';
  import type { ComposerBotRef } from '$lib/mentions';
  import { applyMentionSelection, findMentionTrigger } from '$lib/mentions';
  import {
    createPromptHistoryState,
    stepPromptHistory,
  } from '$lib/prompt-history';
  import { applySkillSelection, findSkillTrigger } from '$lib/skills';
  import CodeSessionRefPicker from './CodeSessionRefPicker.svelte';
  import MentionAutocomplete from './MentionAutocomplete.svelte';
  import SkillAutocomplete from './SkillAutocomplete.svelte';
  import SkillComposerMirror from './SkillComposerMirror.svelte';

  export type ComposerVariant = 'floating' | 'nested' | 'compact';
  export type ComposerPopupPlacement = 'above' | 'below-overlay';

  interface Props {
    value?: string;
    placeholder?: string;
    ariaLabel?: string;
    disabled?: boolean;
    rows?: number;
    skills?: readonly ComposerSkillCandidate[];
    mentionBots?: readonly ComposerBotRef[];
    highlightBots?: readonly ComposerBotRef[];
    allowAllMention?: boolean;
    allMentionLabel?: string;
    allMentionDescription?: string;
    mentionLimit?: number;
    promptHistory?: readonly string[];
    resetKey?: string;
    variant?: ComposerVariant;
    popupPlacement?: ComposerPopupPlacement;
    showSkillTrigger?: boolean;
    showMentionTrigger?: boolean;
    mentionTriggerTitle?: string;
    showCodeSessionRefTrigger?: boolean;
    referencedCodeSessionIds?: string[];
    onToggleCodeSessionRef?: (codeSessionId: string) => void;
    autofocus?: boolean;
    onSend?: () => void;
    attachmentsEnabled?: boolean;
    attachmentStrip?: Snippet;
    onAttachFiles?: (files: File[]) => void;
    header?: Snippet;
    toolbarLeft?: Snippet;
    toolbarRight?: Snippet;
  }

  let {
    value = $bindable(''),
    placeholder = '',
    ariaLabel = 'Message',
    disabled = false,
    rows = 2,
    skills = [],
    mentionBots = [],
    highlightBots,
    allowAllMention = false,
    allMentionLabel = 'All Bots',
    allMentionDescription = 'Wake all Bots',
    mentionLimit = 8,
    promptHistory = [],
    resetKey = '',
    variant = 'floating',
    popupPlacement = 'above',
    showSkillTrigger = true,
    showMentionTrigger = false,
    mentionTriggerTitle = 'Mention a Bot (@)',
    showCodeSessionRefTrigger = false,
    referencedCodeSessionIds = [],
    onToggleCodeSessionRef,
    autofocus = false,
    onSend,
    attachmentsEnabled = false,
    attachmentStrip,
    onAttachFiles,
    header,
    toolbarLeft,
    toolbarRight,
  }: Props = $props();

  let textareaEl = $state<HTMLTextAreaElement | null>(null);
  let cursorPos = $state(0);
  let scrollTop = $state(0);
  let composerHeight = $state<number | null>(null);
  let mentionIndex = $state(0);
  let skillIndex = $state(0);
  let plusMenuMode = $state<'closed' | 'menu' | 'code-sessions'>('closed');
  let fileInputEl = $state<HTMLInputElement | null>(null);
  let dragActive = $state(false);
  let plusMenuEl = $state<HTMLDivElement | null>(null);
  let plusButtonEl = $state<HTMLButtonElement | null>(null);
  let plusMenuPanelEl = $state<HTMLDivElement | null>(null);
  let promptHistoryState = $state(createPromptHistoryState());
  let lastResetKey = '';
  let suppressNextLineBreak = false;

  let mentionTrigger = $derived(
    promptHistoryState.index !== null ? null : findMentionTrigger(value, cursorPos),
  );
  let mentionCandidates = $derived.by((): ComposerMentionCandidate[] => {
    if (!mentionTrigger) return [];
    return buildMentionCandidates({
      query: mentionTrigger.query,
      bots: mentionBots,
      allowAll: allowAllMention,
      allLabel: allMentionLabel,
      allDescription: allMentionDescription,
      limit: mentionLimit,
    });
  });

  let skillTrigger = $derived(
    promptHistoryState.index !== null || mentionCandidates.length > 0
      ? null
      : findSkillTrigger(value, cursorPos),
  );
  let skillCandidates = $derived.by((): ComposerSkillCandidate[] => {
    if (!skillTrigger) return [];
    return filterSkillCandidates(skills, skillTrigger.query);
  });

  let shellClass = $derived.by(() => {
    if (variant === 'compact') {
      return 'rounded-2xl border border-base-content/10 bg-base-100/95 px-3 pt-2.5 pb-2 transition-all focus-within:border-primary/50';
    }
    if (variant === 'nested') {
      return 'floating-composer rounded-[14px] bg-base-200 px-4 pt-3.5 pb-2.5 transition-all focus-within:ring-1 focus-within:ring-primary/55';
    }
    return 'floating-composer rounded-2xl bg-base-200/95 px-4 pt-3.5 pb-2.5 transition-all focus-within:ring-1 focus-within:ring-primary/55';
  });

  let mirrorBots = $derived(highlightBots ?? mentionBots);

  let triggerButtonClass = $derived(
    variant === 'compact'
      ? 'flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-base-content/60 transition-colors hover:bg-base-300/70 hover:text-base-content disabled:opacity-40'
      : 'flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-base-content/60 transition-colors hover:bg-base-300/70 hover:text-base-content disabled:opacity-40',
  );

  let toolbarClass = $derived(
    `flex min-w-0 items-center justify-between gap-2 ${
      variant === 'compact' ? 'mt-1.5' : 'mt-2'
    }`,
  );

  let toolbarLeftClass = $derived(
    variant === 'floating'
      ? 'flex min-w-0 flex-1 items-center gap-1'
      : 'flex min-w-0 flex-1 flex-wrap items-center gap-1',
  );

  let hasAutocomplete = $derived(mentionCandidates.length > 0 || skillCandidates.length > 0);
  let activeListLine = $derived(detectListLine(value, cursorPos));
  let hasPlusMenu = $derived(
    attachmentsEnabled || showSkillTrigger || showMentionTrigger || showCodeSessionRefTrigger,
  );
  let plusMenuOpen = $derived(plusMenuMode !== 'closed');
  let mentionMenuLabel = $derived(mentionTriggerTitle.replace(/\s*\(@\)\s*$/, ''));

  function syncComposerSize(): void {
    if (!textareaEl) return;
    const style = getComputedStyle(textareaEl);
    const fontSize = Number.parseFloat(style.fontSize) || 14;
    const lineHeight =
      style.lineHeight === 'normal'
        ? fontSize * 1.625
        : Number.parseFloat(style.lineHeight) || fontSize * 1.625;
    const paddingY =
      (Number.parseFloat(style.paddingTop) || 0) +
      (Number.parseFloat(style.paddingBottom) || 0);
    const borderY =
      (Number.parseFloat(style.borderTopWidth) || 0) +
      (Number.parseFloat(style.borderBottomWidth) || 0);
    const minRows = Math.max(1, rows);
    const maxRows = Math.max(minRows, 8);
    const minHeight = Math.ceil(minRows * lineHeight + paddingY + borderY);
    const maxHeight = Math.ceil(maxRows * lineHeight + paddingY + borderY);

    const prevScrollTop = textareaEl.scrollTop;
    textareaEl.style.height = `${minHeight}px`;
    const nextHeight = Math.min(maxHeight, Math.max(minHeight, textareaEl.scrollHeight));
    textareaEl.style.height = `${nextHeight}px`;
    textareaEl.scrollTop = prevScrollTop;
    composerHeight = nextHeight;
    scrollTop = textareaEl.scrollTop;
  }

  $effect(() => {
    void value;
    void rows;
    if (!textareaEl) return;
    syncComposerSize();
  });

  $effect(() => {
    const el = textareaEl;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === lastWidth) return;
      lastWidth = el.clientWidth;
      syncComposerSize();
    });
    observer.observe(el);
    return () => observer.disconnect();
  });

  $effect(() => {
    void mentionCandidates.length;
    mentionIndex = 0;
  });

  $effect(() => {
    void skillCandidates.length;
    skillIndex = 0;
  });

  $effect(() => {
    const key = resetKey;
    if (key === lastResetKey) return;
    lastResetKey = key;
    promptHistoryState = createPromptHistoryState();
    cursorPos = value.length;
    scrollTop = 0;
    mentionIndex = 0;
    skillIndex = 0;
    plusMenuMode = 'closed';
  });

  $effect(() => {
    if (!autofocus) return;
    queueMicrotask(() => textareaEl?.focus());
  });

  function restoreCaret(nextCursor: number): void {
    cursorPos = nextCursor;
    queueMicrotask(() => {
      if (!textareaEl) return;
      textareaEl.focus();
      textareaEl.setSelectionRange(nextCursor, nextCursor);
    });
  }

  function updateCursor(e: Event): void {
    const el = e.currentTarget as HTMLTextAreaElement;
    cursorPos = el.selectionStart ?? value.length;
  }

  function handleInput(e: Event): void {
    promptHistoryState = createPromptHistoryState();
    updateCursor(e);
  }

  function handleScroll(e: Event): void {
    scrollTop = (e.currentTarget as HTMLTextAreaElement).scrollTop;
  }

  function selectMention(candidate: ComposerMentionCandidate): void {
    if (!mentionTrigger) return;
    const next = applyMentionSelection(value, mentionTrigger, candidate.handle);
    value = next.text;
    restoreCaret(next.cursorPos);
  }

  function selectSkill(candidate: ComposerSkillCandidate): void {
    if (!skillTrigger) return;
    const next = applySkillSelection(value, skillTrigger, candidate.name);
    value = next.text;
    restoreCaret(next.cursorPos);
  }

  export function focus(): void {
    textareaEl?.focus();
  }

  export function focusAtEnd(): void {
    promptHistoryState = createPromptHistoryState();
    restoreCaret(value.length);
  }

  export function insertTrigger(token: '@' | '/'): void {
    if (disabled) return;
    plusMenuMode = 'closed';
    const next = appendComposerTrigger(value, token);
    value = next.text;
    promptHistoryState = createPromptHistoryState();
    restoreCaret(next.cursorPos);
  }

  function closePlusMenu(restoreFocus = false): void {
    plusMenuMode = 'closed';
    if (restoreFocus) {
      queueMicrotask(() => plusButtonEl?.focus());
    }
  }

  function focusPlusMenuItem(which: 'first' | 'last'): void {
    queueMicrotask(() => {
      const items = plusMenuPanelEl?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
      if (!items || items.length === 0) return;
      const target = which === 'first' ? items[0] : items[items.length - 1];
      target?.focus();
    });
  }

  function handlePlusTriggerClick(e: MouseEvent): void {
    e.stopPropagation();
    if (disabled) return;
    if (plusMenuMode === 'closed') {
      plusMenuMode = 'menu';
    } else {
      plusMenuMode = 'closed';
    }
  }

  function handlePlusTriggerKeydown(e: KeyboardEvent): void {
    if (disabled) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      plusMenuMode = 'menu';
      focusPlusMenuItem('first');
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      plusMenuMode = 'menu';
      focusPlusMenuItem('last');
    } else if (e.key === 'Escape' && plusMenuOpen) {
      e.preventDefault();
      closePlusMenu(true);
    }
  }

  function handlePlusMenuKeydown(e: KeyboardEvent): void {
    if (plusMenuMode !== 'menu') return;
    const items = Array.from(
      plusMenuPanelEl?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
    );
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePlusMenu(true);
      return;
    }
    if (e.key === 'Tab') {
      closePlusMenu(false);
      return;
    }
    if (items.length === 0) return;
    const currentIndex = items.findIndex((el) => el === document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
      items[next]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev =
        currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length;
      items[prev]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1]?.focus();
    }
  }

  function handleAttachMenuClick(e: MouseEvent): void {
    e.stopPropagation();
    plusMenuMode = 'closed';
    fileInputEl?.click();
  }

  function handleOpenCodeSessionPicker(e: MouseEvent): void {
    e.stopPropagation();
    plusMenuMode = 'code-sessions';
  }

  function handleWindowClick(e: MouseEvent): void {
    if (!plusMenuOpen) return;
    const target = e.target as Node | null;
    if (plusMenuEl && target && !plusMenuEl.contains(target)) {
      closePlusMenu(false);
    }
  }

  function handleWindowKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape' && plusMenuOpen) {
      e.preventDefault();
      closePlusMenu(true);
    }
  }

  export function resetAfterSend(): void {
    value = '';
    cursorPos = 0;
    scrollTop = 0;
    promptHistoryState = createPromptHistoryState();
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (mentionCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        mentionIndex = (mentionIndex + 1) % mentionCandidates.length;
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        mentionIndex = (mentionIndex - 1 + mentionCandidates.length) % mentionCandidates.length;
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.isComposing) {
        const picked = mentionCandidates[mentionIndex];
        if (picked) {
          e.preventDefault();
          selectMention(picked);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        cursorPos = 0;
        return;
      }
    } else if (skillCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        skillIndex = (skillIndex + 1) % skillCandidates.length;
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        skillIndex = (skillIndex - 1 + skillCandidates.length) % skillCandidates.length;
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.isComposing) {
        const picked = skillCandidates[skillIndex];
        if (picked) {
          e.preventDefault();
          selectSkill(picked);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        cursorPos = 0;
        return;
      }
    }

    if (
      promptHistory.length > 0 &&
      (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
      !e.shiftKey &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.isComposing
    ) {
      const el = e.currentTarget as HTMLTextAreaElement;
      const result = stepPromptHistory({
        direction: e.key === 'ArrowUp' ? 'up' : 'down',
        entries: promptHistory,
        state: promptHistoryState,
        currentText: value,
        selectionStart: el.selectionStart ?? value.length,
        selectionEnd: el.selectionEnd ?? value.length,
      });
      if (result.handled) {
        e.preventDefault();
        promptHistoryState = result.nextState;
        value = result.nextText;
        cursorPos = result.nextCursorPos;
        void tick().then(() => {
          textareaEl?.setSelectionRange(result.nextCursorPos, result.nextCursorPos);
        });
        return;
      }
    }

    if (
      e.key === 'Tab' &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.isComposing &&
      !hasAutocomplete
    ) {
      const el = e.currentTarget as HTMLTextAreaElement;
      const result = handleListTab(
        value,
        el.selectionStart ?? cursorPos,
        el.selectionEnd ?? cursorPos,
        e.shiftKey,
      );
      if (result) {
        e.preventDefault();
        promptHistoryState = createPromptHistoryState();
        value = result.value;
        cursorPos = result.cursorPos;
        el.value = result.value;
        el.setSelectionRange(result.cursorPos, result.cursorPos);
        void tick().then(() => {
          if (!textareaEl) return;
          textareaEl.setSelectionRange(result.cursorPos, result.cursorPos);
          scrollTop = textareaEl.scrollTop;
        });
        return;
      }
    }

    if (
      e.key === 'Enter' &&
      e.shiftKey &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.isComposing
    ) {
      const el = e.currentTarget as HTMLTextAreaElement;
      const result = handleListShiftEnter(
        value,
        el.selectionStart ?? cursorPos,
        el.selectionEnd ?? cursorPos,
      );
      if (result) {
        e.preventDefault();
        suppressNextLineBreak = true;
        setTimeout(() => {
          suppressNextLineBreak = false;
        }, 50);
        promptHistoryState = createPromptHistoryState();
        value = result.value;
        cursorPos = result.cursorPos;
        el.value = result.value;
        el.setSelectionRange(result.cursorPos, result.cursorPos);
        void tick().then(() => {
          if (!textareaEl) return;
          textareaEl.setSelectionRange(result.cursorPos, result.cursorPos);
          scrollTop = textareaEl.scrollTop;
        });
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      onSend?.();
    }
  }

  function emitFiles(fileList: FileList | File[] | null | undefined): void {
    if (!attachmentsEnabled || !onAttachFiles || !fileList) return;
    const files = Array.from(fileList);
    if (files.length > 0) onAttachFiles(files);
  }

  function handlePaste(event: ClipboardEvent): void {
    if (!attachmentsEnabled) return;
    const files = event.clipboardData?.files;
    if (files && files.length > 0) {
      event.preventDefault();
      emitFiles(files);
    }
  }

  function handleBeforeInput(e: InputEvent): void {
    if (
      suppressNextLineBreak &&
      (e.inputType === 'insertLineBreak' || e.data === '\n' || e.data === '\r')
    ) {
      e.preventDefault();
      suppressNextLineBreak = false;
    }
  }
</script>

<svelte:window onclick={handleWindowClick} onkeydown={handleWindowKeydown} />

{#snippet autocompletePopups()}
  <MentionAutocomplete
    candidates={mentionCandidates}
    selectedIndex={mentionIndex}
    onSelect={selectMention}
    onHover={(idx) => (mentionIndex = idx)}
  />

  <SkillAutocomplete
    candidates={skillCandidates}
    selectedIndex={skillIndex}
    onSelect={selectSkill}
    onHover={(idx) => (skillIndex = idx)}
  />
{/snippet}

<div class="relative w-full">
  {#if popupPlacement === 'above'}
    {@render autocompletePopups()}
  {/if}

  <div
    class={shellClass}
    role="group"
    ondragover={(event) => {
      if (!attachmentsEnabled) return;
      event.preventDefault();
      dragActive = true;
    }}
    ondragleave={() => {
      dragActive = false;
    }}
    ondrop={(event) => {
      if (!attachmentsEnabled) return;
      event.preventDefault();
      dragActive = false;
      emitFiles(event.dataTransfer?.files);
    }}
  >
    {#if dragActive}
      <div class="mb-2 rounded-xl border border-dashed border-base-content/20 bg-base-100/70 px-3 py-2 text-[12px] text-base-content/60">
        Drop files to attach
      </div>
    {/if}
    {#if header}
      {@render header()}
    {/if}
    {#if attachmentStrip}
      {@render attachmentStrip()}
    {/if}

    <SkillComposerMirror
      text={value}
      {skills}
      bots={mirrorBots}
      {allowAllMention}
      excludeStart={skillTrigger?.startIndex}
      excludeEnd={skillTrigger?.endIndex}
      mentionExcludeStart={mentionTrigger?.startIndex}
      mentionExcludeEnd={mentionTrigger?.endIndex}
      {scrollTop}
      height={composerHeight}
    >
      <textarea
        bind:this={textareaEl}
        {rows}
        bind:value
        oninput={handleInput}
        onbeforeinput={handleBeforeInput}
        onclick={updateCursor}
        onfocus={updateCursor}
        onselect={updateCursor}
        onkeyup={updateCursor}
        onkeydown={handleKeydown}
        onpaste={handlePaste}
        onscroll={handleScroll}
        {placeholder}
        {disabled}
        aria-label={ariaLabel}
        class="composer-input relative z-[1]"
      ></textarea>
    </SkillComposerMirror>

    <div class={toolbarClass}>
      <div class={toolbarLeftClass}>
        {#if attachmentsEnabled}
          <input
            bind:this={fileInputEl}
            type="file"
            class="hidden"
            multiple
            onchange={(event) => {
              emitFiles((event.currentTarget as HTMLInputElement).files);
              (event.currentTarget as HTMLInputElement).value = '';
            }}
          />
        {/if}
        {#if hasPlusMenu}
          <div bind:this={plusMenuEl} class="relative shrink-0">
            <button
              bind:this={plusButtonEl}
              type="button"
              {disabled}
              onclick={handlePlusTriggerClick}
              onkeydown={handlePlusTriggerKeydown}
              aria-haspopup={plusMenuMode === 'code-sessions' ? 'listbox' : 'menu'}
              aria-expanded={plusMenuOpen}
              aria-label="Insert"
              title="Insert"
              class="{triggerButtonClass} {plusMenuOpen
                ? 'bg-base-300/80 text-base-content'
                : ''}"
            >
              <Plus
                class="h-3.5 w-3.5 transition-transform duration-150 {plusMenuOpen
                  ? 'rotate-45'
                  : ''}"
              />
            </button>

            {#if plusMenuMode === 'menu'}
              <div
                bind:this={plusMenuPanelEl}
                role="menu"
                aria-label="Insert into message"
                tabindex="-1"
                onkeydown={handlePlusMenuKeydown}
                class="floating-panel absolute left-0 z-40 w-52 overflow-hidden rounded-2xl border border-base-content/10 bg-base-200 p-1.5 {popupPlacement ===
                'below-overlay'
                  ? 'top-full mt-2'
                  : 'bottom-full mb-2'}"
              >
                {#if attachmentsEnabled}
                  <button
                    type="button"
                    role="menuitem"
                    onclick={handleAttachMenuClick}
                    class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] text-base-content/85 transition-colors hover:bg-base-300/65 hover:text-base-content focus:bg-base-300/65 focus:text-base-content focus:outline-none"
                  >
                    <span class="flex items-center gap-2">
                      <Paperclip class="h-3.5 w-3.5 text-base-content/60" />
                      <span>Attach files</span>
                    </span>
                  </button>
                {/if}
                {#if showSkillTrigger}
                  <button
                    type="button"
                    role="menuitem"
                    onclick={() => insertTrigger('/')}
                    class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] text-base-content/85 transition-colors hover:bg-base-300/65 hover:text-base-content focus:bg-base-300/65 focus:text-base-content focus:outline-none"
                  >
                    <span class="flex items-center gap-2">
                      <Slash class="h-3.5 w-3.5 text-base-content/60" />
                      <span>Skill</span>
                    </span>
                    <kbd class="font-mono-tabular text-[10px] text-base-content/40">/</kbd>
                  </button>
                {/if}
                {#if showMentionTrigger}
                  <button
                    type="button"
                    role="menuitem"
                    onclick={() => insertTrigger('@')}
                    class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] text-base-content/85 transition-colors hover:bg-base-300/65 hover:text-base-content focus:bg-base-300/65 focus:text-base-content focus:outline-none"
                  >
                    <span class="flex items-center gap-2">
                      <AtSign class="h-3.5 w-3.5 text-base-content/60" />
                      <span>{mentionMenuLabel}</span>
                    </span>
                    <kbd class="font-mono-tabular text-[10px] text-base-content/40">@</kbd>
                  </button>
                {/if}
                {#if showCodeSessionRefTrigger && onToggleCodeSessionRef}
                  <button
                    type="button"
                    role="menuitem"
                    aria-haspopup="listbox"
                    onclick={handleOpenCodeSessionPicker}
                    onkeydown={(e) => {
                      if (e.key === 'ArrowRight') {
                        e.preventDefault();
                        e.stopPropagation();
                        plusMenuMode = 'code-sessions';
                      }
                    }}
                    class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] text-base-content/85 transition-colors hover:bg-base-300/65 hover:text-base-content focus:bg-base-300/65 focus:text-base-content focus:outline-none"
                  >
                    <span class="flex items-center gap-2">
                      <Code2
                        class="h-3.5 w-3.5 {referencedCodeSessionIds.length > 0
                          ? 'text-primary'
                          : 'text-base-content/60'}"
                      />
                      <span>Reference Agent</span>
                    </span>
                    <span class="flex items-center gap-1">
                      {#if referencedCodeSessionIds.length > 0}
                        <span
                          class="font-mono-tabular flex h-4 min-w-4 items-center justify-center rounded-full bg-primary/15 px-1 text-[10px] font-semibold text-primary"
                        >
                          {referencedCodeSessionIds.length}
                        </span>
                      {/if}
                      <ChevronRight class="h-3 w-3 text-base-content/40" />
                    </span>
                  </button>
                {/if}
              </div>
            {:else if plusMenuMode === 'code-sessions' && showCodeSessionRefTrigger && onToggleCodeSessionRef}
              <CodeSessionRefPicker
                selectedIds={referencedCodeSessionIds}
                onToggle={onToggleCodeSessionRef}
                onBack={(e?: MouseEvent) => {
                  e?.stopPropagation();
                  plusMenuMode = 'menu';
                  focusPlusMenuItem('last');
                }}
                onClose={(restoreFocus) => closePlusMenu(restoreFocus)}
                placement={popupPlacement}
                align="left"
              />
            {/if}
          </div>
        {/if}
        {#if toolbarLeft}
          {@render toolbarLeft()}
        {/if}
        {#if activeListLine !== null}
          <span class="ml-1.5 select-none truncate text-[11px] text-base-content/45">
            Shift+Enter · next item
          </span>
        {/if}
      </div>

      <div class="flex min-w-0 shrink items-center justify-end gap-1.5">
        {#if toolbarRight}
          {@render toolbarRight()}
        {/if}
      </div>
    </div>
  </div>

  {#if popupPlacement === 'below-overlay' && hasAutocomplete}
    <div class="absolute top-full right-0 left-0 z-30 mt-2">
      {@render autocompletePopups()}
    </div>
  {/if}
</div>
