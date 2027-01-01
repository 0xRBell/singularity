import type { WsConnectionState } from '../api/client';
import {
  loadCollapsedProjects,
  pruneCollapsedProjects as pruneCollapsedProjectsMap,
  saveCollapsedProjects,
  setProjectCollapsedInMap,
} from '../code-rail-state';
import {
  buildReturnContextForHarnesses,
  closeTabInList,
  isStandaloneTreeContextKey,
  loadTeamCollapsed,
  openTabInList,
  pruneCodeSessionTabsMap,
  saveTeamCollapsed,
  standaloneTreeContextKey,
  type CodeInspectorTab,
  type InspectorTab,
  type MainView,
  type ReturnContext,
} from '../workbench-state';
import {
  activateThreadInSet,
  closeThreadInSet,
  emptyThreadWorkingSet,
  findParentIdForThread,
  openThreadInSet,
  pruneThreadWorkingSets,
  writeThreadWorkingSet,
  type ThreadWorkingSet,
} from '../thread-working-set';
import { conversationsStore } from './conversations.svelte';

export type { ReturnContext };
export type DaemonConnectionState = 'connecting' | 'locked' | 'online' | 'offline';
export type AppTheme = 'singularity-dark' | 'singularity-light';
export type WorkbenchModal =
  'settings' | 'routines' | 'providers' | 'plugins' | 'usage' | 'services';

export interface ConversationModelSelection {
  providerProfileId: string;
  modelId: string | null;
  reasoningLevel: string | null;
}

export interface SelectCodeSessionOptions {
  returnContext?: ReturnContext | null;
  preserveReturnContext?: boolean;
}

const THEME_STORAGE_KEY = 'singularity.theme';

function loadInitialTheme(): AppTheme {
  if (typeof window === 'undefined') return 'singularity-dark';
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'singularity-light' || saved === 'singularity-dark') {
      return saved;
    }
  } catch {
    // Ignore storage restrictions
  }
  const attr = document.documentElement.dataset.theme;
  return attr === 'singularity-light' ? 'singularity-light' : 'singularity-dark';
}

function loadInitialTeamCollapsed(): boolean {
  if (typeof window === 'undefined') return false;
  return loadTeamCollapsed(window.localStorage);
}

function loadInitialCollapsedProjects(): Record<string, boolean> {
  if (typeof window === 'undefined') return {};
  return loadCollapsedProjects(window.localStorage);
}

class UiStore {
  theme = $state<AppTheme>(loadInitialTheme());
  activeView = $state<MainView>('chat');
  leftRailOpen = $state(true);
  leftRailTeamCollapsed = $state<boolean>(loadInitialTeamCollapsed());
  collapsedProjects = $state<Record<string, boolean>>(loadInitialCollapsedProjects());
  inspectorOpen = $state(false);
  inspectorTab = $state<InspectorTab>('details');
  codeInspectorTab = $state<CodeInspectorTab>('worktree');
  inspectorDismissedForVisit = $state(false);
  sessionsScopeConversationId = $state<string | null>(null);
  openCodeSessionTabsByContext = $state<Record<string, string[]>>({});
  activeTabContextKey = $state<string | null>(null);
  returnContext = $state<ReturnContext | null>(null);
  selectedBotId = $state<string | null>(null);
  selectedConversationId = $state<string | null>(null);
  selectedProjectId = $state<string | null>(null);
  selectedCodeSessionId = $state<string | null>(null);
  selectedRoutineId = $state<string | null>(null);
  selectedServiceId = $state<string | null>(null);
  activeThreadId = $state<string | null>(null);
  threadWorkingSetByParentId = $state<Record<string, ThreadWorkingSet>>({});
  threadActivityById = $state<Record<string, { unseen: boolean }>>({});
  threadTabCapNotice = $state(false);
  threadPickerNonce = $state(0);
  private threadPickerNonceSeen = 0;
  highlightedMessageId = $state<string | null>(null);
  commandPaletteOpen = $state(false);
  providerOverrideByConversation = $state<Record<string, string>>({});
  modelSelectionByConversation = $state<Record<string, ConversationModelSelection>>({});
  referencedCodeSessionIdsByConversation = $state<Record<string, string[]>>({});
  connectionState = $state<DaemonConnectionState>('connecting');
  wsState = $state<WsConnectionState>('disconnected');
  newBotModalOpen = $state(false);
  editingBotId = $state<string | null>(null);
  editingBotInitialTab = $state<'general' | 'memory'>('general');
  newChannelModalOpen = $state(false);
  workbenchModal = $state<WorkbenchModal | null>(null);
  settingsFocusSection = $state<'mcp' | null>(null);
  globalError = $state<string | null>(null);

  private highlightTimer: ReturnType<typeof setTimeout> | null = null;
  private returnInspectorState: { open: boolean; tab: InspectorTab } | null = null;

  applyTheme(next: AppTheme): void {
    this.theme = next;
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = next;
    }
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // Ignore storage restrictions
      }
    }
  }

  toggleTheme(): void {
    this.applyTheme(this.theme === 'singularity-dark' ? 'singularity-light' : 'singularity-dark');
  }

  setLeftRailTeamCollapsed(collapsed: boolean): void {
    this.leftRailTeamCollapsed = collapsed;
    if (typeof window !== 'undefined') {
      saveTeamCollapsed(window.localStorage, collapsed);
    }
  }

  toggleLeftRailTeamCollapsed(): void {
    this.setLeftRailTeamCollapsed(!this.leftRailTeamCollapsed);
  }

  isProjectCollapsed(projectId: string): boolean {
    return Boolean(this.collapsedProjects[projectId]);
  }

  setProjectCollapsed(projectId: string, collapsed: boolean): void {
    if (!projectId) return;
    if (Boolean(this.collapsedProjects[projectId]) === collapsed) return;
    this.collapsedProjects = setProjectCollapsedInMap(this.collapsedProjects, projectId, collapsed);
    if (typeof window !== 'undefined') {
      saveCollapsedProjects(window.localStorage, this.collapsedProjects);
    }
  }

  toggleProjectCollapsed(projectId: string): void {
    this.setProjectCollapsed(projectId, !this.isProjectCollapsed(projectId));
  }

  expandProject(projectId: string | null | undefined): void {
    if (!projectId) return;
    this.setProjectCollapsed(projectId, false);
  }

  pruneCollapsedProjects(validProjectIds: ReadonlySet<string>): void {
    const next = pruneCollapsedProjectsMap(this.collapsedProjects, validProjectIds);
    if (Object.keys(next).length === Object.keys(this.collapsedProjects).length) return;
    this.collapsedProjects = next;
    if (typeof window !== 'undefined') {
      saveCollapsedProjects(window.localStorage, next);
    }
  }

  openCommandPalette(): void {
    this.commandPaletteOpen = true;
  }

  closeCommandPalette(): void {
    this.commandPaletteOpen = false;
  }

  toggleCommandPalette(): void {
    this.commandPaletteOpen = !this.commandPaletteOpen;
  }

  setConversationProviderOverride(conversationId: string, providerProfileId: string): void {
    this.providerOverrideByConversation = {
      ...this.providerOverrideByConversation,
      [conversationId]: providerProfileId,
    };
    const prev = this.modelSelectionByConversation[conversationId];
    this.modelSelectionByConversation = {
      ...this.modelSelectionByConversation,
      [conversationId]: {
        providerProfileId,
        modelId: prev?.providerProfileId === providerProfileId ? prev.modelId : null,
        reasoningLevel: prev?.providerProfileId === providerProfileId ? prev.reasoningLevel : null,
      },
    };
  }

  setConversationModelSelection(
    conversationId: string,
    selection: ConversationModelSelection,
  ): void {
    this.providerOverrideByConversation = {
      ...this.providerOverrideByConversation,
      [conversationId]: selection.providerProfileId,
    };
    this.modelSelectionByConversation = {
      ...this.modelSelectionByConversation,
      [conversationId]: selection,
    };
  }

  getReferencedCodeSessionIds(conversationId: string | null | undefined): string[] {
    if (!conversationId) return [];
    return this.referencedCodeSessionIdsByConversation[conversationId] ?? [];
  }

  toggleReferencedCodeSession(conversationId: string, codeSessionId: string): void {
    const existing = this.referencedCodeSessionIdsByConversation[conversationId] ?? [];
    const next = existing.includes(codeSessionId)
      ? existing.filter((id) => id !== codeSessionId)
      : existing.length < 10
        ? [...existing, codeSessionId]
        : existing;
    this.referencedCodeSessionIdsByConversation = {
      ...this.referencedCodeSessionIdsByConversation,
      [conversationId]: next,
    };
  }

  addReferencedCodeSession(conversationId: string, codeSessionId: string): void {
    const existing = this.referencedCodeSessionIdsByConversation[conversationId] ?? [];
    if (existing.includes(codeSessionId) || existing.length >= 10) return;
    this.referencedCodeSessionIdsByConversation = {
      ...this.referencedCodeSessionIdsByConversation,
      [conversationId]: [...existing, codeSessionId],
    };
  }

  clearReferencedCodeSessions(conversationId: string): void {
    if (!(conversationId in this.referencedCodeSessionIdsByConversation)) return;
    const next = { ...this.referencedCodeSessionIdsByConversation };
    delete next[conversationId];
    this.referencedCodeSessionIdsByConversation = next;
  }

  openNewBotModal(): void {
    this.closeWorkbenchModal();
    this.newChannelModalOpen = false;
    this.commandPaletteOpen = false;
    this.editingBotId = null;
    this.editingBotInitialTab = 'general';
    this.newBotModalOpen = true;
  }

  openEditBotModal(botId: string, tab: 'general' | 'memory' = 'general'): void {
    this.closeWorkbenchModal();
    this.newChannelModalOpen = false;
    this.commandPaletteOpen = false;
    this.editingBotId = botId;
    this.editingBotInitialTab = tab;
    this.newBotModalOpen = true;
  }

  openNewChannelModal(): void {
    this.closeWorkbenchModal();
    this.closeBotModal();
    this.commandPaletteOpen = false;
    this.newChannelModalOpen = true;
  }

  openWorkbenchModal(modal: WorkbenchModal): void {
    this.closeBotModal();
    this.newChannelModalOpen = false;
    this.commandPaletteOpen = false;
    this.workbenchModal = modal;
    if (modal !== 'settings') {
      this.settingsFocusSection = null;
    }
  }

  closeWorkbenchModal(): void {
    this.workbenchModal = null;
    this.settingsFocusSection = null;
  }

  openSettings(): void {
    this.settingsFocusSection = null;
    this.openWorkbenchModal('settings');
  }

  openRoutines(): void {
    this.openWorkbenchModal('routines');
  }

  openProviders(): void {
    this.openWorkbenchModal('providers');
  }

  openPlugins(): void {
    this.openWorkbenchModal('plugins');
  }

  openUsage(): void {
    this.openWorkbenchModal('usage');
  }

  openServices(): void {
    this.openWorkbenchModal('services');
  }

  closeBotModal(): void {
    this.newBotModalOpen = false;
    this.editingBotId = null;
    this.editingBotInitialTab = 'general';
  }

  highlightMessage(messageId: string): void {
    this.highlightedMessageId = messageId;
    if (this.highlightTimer) {
      clearTimeout(this.highlightTimer);
    }
    this.highlightTimer = setTimeout(() => {
      if (this.highlightedMessageId === messageId) {
        this.highlightedMessageId = null;
      }
      this.highlightTimer = null;
    }, 2600);
  }

  selectBotChat(botId: string, conversationId: string | null): void {
    this.closeWorkbenchModal();
    const switching =
      this.selectedBotId !== botId ||
      (this.selectedConversationId !== null &&
        conversationId !== null &&
        this.selectedConversationId !== conversationId) ||
      this.activeView !== 'chat';
    if (switching) {
      this.inspectorDismissedForVisit = false;
      this.sessionsScopeConversationId = null;
      this.closeThreadInspectorOnConversationSwitch();
    }
    this.selectedBotId = botId;
    this.selectedConversationId = conversationId;
    this.selectedCodeSessionId = null;
    this.activeTabContextKey = conversationId;
    this.activeView = 'chat';
    this.returnContext = null;
    this.returnInspectorState = null;
    this.clearThreadTabChrome();
    this.syncActiveThreadId();
  }

  selectChannel(conversationId: string): void {
    this.closeWorkbenchModal();
    const switching =
      this.selectedConversationId !== conversationId ||
      this.selectedBotId !== null ||
      this.activeView !== 'chat';
    if (switching) {
      this.inspectorDismissedForVisit = false;
      this.sessionsScopeConversationId = null;
      this.closeThreadInspectorOnConversationSwitch();
    }
    this.selectedBotId = null;
    this.selectedConversationId = conversationId;
    this.selectedCodeSessionId = null;
    this.activeTabContextKey = conversationId;
    this.activeView = 'chat';
    this.returnContext = null;
    this.returnInspectorState = null;
    this.clearThreadTabChrome();
    this.syncActiveThreadId();
  }

  getOpenCodeSessionTabs(contextKey: string | null | undefined): string[] {
    if (!contextKey) return [];
    return this.openCodeSessionTabsByContext[contextKey] ?? [];
  }

  openCodeSessionTab(
    codeSessionId: string,
    opts: {
      conversationId: string;
      botId?: string | null;
      projectId?: string | null;
      keepInspectorOnSessions?: boolean;
    },
  ): void {
    const existing = this.openCodeSessionTabsByContext[opts.conversationId] ?? [];
    const nextTabs = openTabInList(existing, codeSessionId);
    if (nextTabs.length !== existing.length) {
      this.openCodeSessionTabsByContext = {
        ...this.openCodeSessionTabsByContext,
        [opts.conversationId]: nextTabs,
      };
    }
    this.selectedConversationId = opts.conversationId;
    this.selectedBotId = opts.botId ?? null;
    this.activeTabContextKey = opts.conversationId;
    this.selectedCodeSessionId = codeSessionId;
    if (opts.projectId !== undefined) {
      this.selectedProjectId = opts.projectId;
      if (opts.projectId) {
        this.expandProject(opts.projectId);
      }
    }
    this.closeWorkbenchModal();
    this.activeView = 'code_session';
    this.returnContext = null;
    this.returnInspectorState = null;
    this.sessionsScopeConversationId = null;

    if (
      opts.keepInspectorOnSessions &&
      this.inspectorOpen &&
      (this.inspectorTab === 'sessions' || this.codeInspectorTab === 'sessions')
    ) {
      this.codeInspectorTab = 'sessions';
    } else {
      this.codeInspectorTab = 'worktree';
    }
  }

  openStandaloneTreeTab(
    rootCodeSessionId: string,
    targetCodeSessionId: string,
    projectId?: string | null,
    opts?: { keepInspectorOnSessions?: boolean },
  ): void {
    const key = standaloneTreeContextKey(rootCodeSessionId);
    if (targetCodeSessionId !== rootCodeSessionId) {
      const existing = this.openCodeSessionTabsByContext[key] ?? [];
      const nextTabs = openTabInList(existing, targetCodeSessionId);
      if (nextTabs.length !== existing.length) {
        this.openCodeSessionTabsByContext = {
          ...this.openCodeSessionTabsByContext,
          [key]: nextTabs,
        };
      }
    }
    this.closeWorkbenchModal();
    this.activeTabContextKey = key;
    this.selectedCodeSessionId = targetCodeSessionId;
    if (projectId !== undefined) {
      this.selectedProjectId = projectId;
      if (projectId) {
        this.expandProject(projectId);
      }
    }
    this.activeView = 'code_session';
    if (
      opts?.keepInspectorOnSessions &&
      this.inspectorOpen &&
      (this.inspectorTab === 'sessions' || this.codeInspectorTab === 'sessions')
    ) {
      this.codeInspectorTab = 'sessions';
    } else {
      this.codeInspectorTab = 'worktree';
    }
    this.returnContext = null;
    this.returnInspectorState = null;
  }

  activateConversationTab(): void {
    this.closeWorkbenchModal();
    this.activeView = 'chat';
    this.selectedCodeSessionId = null;
    this.returnContext = null;
    this.returnInspectorState = null;
    if (this.codeInspectorTab === 'sessions' && this.inspectorOpen) {
      this.inspectorTab = 'sessions';
    }
  }

  closeCodeSessionTab(
    contextKey: string,
    codeSessionId: string,
  ): { nextCodeSessionId: string | null } {
    const existing = this.openCodeSessionTabsByContext[contextKey] ?? [];
    const activeId = this.activeView === 'code_session' ? this.selectedCodeSessionId : null;
    const { nextTabs, nextActiveSessionId } = closeTabInList(existing, codeSessionId, activeId);

    const nextMap = { ...this.openCodeSessionTabsByContext };
    if (nextTabs.length > 0) {
      nextMap[contextKey] = nextTabs;
    } else {
      delete nextMap[contextKey];
    }
    this.openCodeSessionTabsByContext = nextMap;

    if (
      this.activeTabContextKey === contextKey &&
      this.activeView === 'code_session' &&
      this.selectedCodeSessionId === codeSessionId
    ) {
      if (nextActiveSessionId) {
        this.selectedCodeSessionId = nextActiveSessionId;
      } else if (isStandaloneTreeContextKey(contextKey)) {
        this.selectedCodeSessionId = contextKey.slice('tree:'.length);
      } else {
        this.activateConversationTab();
      }
    }

    return { nextCodeSessionId: nextActiveSessionId };
  }

  openNewCodeSessionFromTabStrip(contextKey: string, projectId?: string | null): void {
    this.closeWorkbenchModal();
    this.activeTabContextKey = contextKey;
    this.activeView = 'new_code_session';
    this.selectedCodeSessionId = null;
    this.returnContext = null;
    this.returnInspectorState = null;
    if (projectId !== undefined) {
      this.selectedProjectId = projectId;
    }
  }

  pruneCodeSessionTabs(validSessionIds: ReadonlySet<string>): void {
    const nextMap = pruneCodeSessionTabsMap(this.openCodeSessionTabsByContext, validSessionIds);
    this.openCodeSessionTabsByContext = nextMap;

    if (
      this.activeTabContextKey &&
      isStandaloneTreeContextKey(this.activeTabContextKey) &&
      !validSessionIds.has(this.activeTabContextKey.slice('tree:'.length))
    ) {
      this.activeTabContextKey = null;
    }
  }

  selectCodeSession(
    codeSessionId: string | null,
    projectId?: string | null,
    options?: SelectCodeSessionOptions,
  ): void {
    this.closeWorkbenchModal();
    this.selectedCodeSessionId = codeSessionId;
    if (projectId !== undefined) {
      this.selectedProjectId = projectId;
    }
    if (codeSessionId) {
      if (projectId) {
        this.expandProject(projectId);
      }
      this.activeView = 'code_session';
      this.codeInspectorTab = 'worktree';
      if (options?.returnContext !== undefined) {
        this.activeTabContextKey = null;
        this.returnContext = options.returnContext;
        this.returnInspectorState = options.returnContext
          ? { open: this.inspectorOpen, tab: this.inspectorTab }
          : null;
      } else if (!options?.preserveReturnContext) {
        this.activeTabContextKey = null;
        this.returnContext = null;
        this.returnInspectorState = null;
      }
    } else {
      this.activeTabContextKey = null;
      this.activeView = 'new_code_session';
      this.returnContext = null;
      this.returnInspectorState = null;
    }
  }

  selectHarnessAgent(sessionId: string): void {
    this.selectCodeSession(sessionId, undefined, {
      returnContext: buildReturnContextForHarnesses(),
    });
  }

  openNewCodeSession(projectId?: string | null): void {
    this.closeWorkbenchModal();
    this.activeTabContextKey = null;
    this.activeView = 'new_code_session';
    this.selectedCodeSessionId = null;
    this.returnContext = null;
    this.returnInspectorState = null;
    if (projectId !== undefined) {
      this.selectedProjectId = projectId;
    }
  }

  navigateBackFromCodeSession(): ReturnContext | null {
    this.closeWorkbenchModal();
    const ctx = this.returnContext;
    const savedInspector = this.returnInspectorState;
    this.returnContext = null;
    this.returnInspectorState = null;
    if (!ctx) return null;

    if (ctx.kind === 'bot') {
      this.selectedBotId = ctx.botId ?? null;
      this.selectedConversationId = ctx.conversationId ?? null;
      this.activeView = 'chat';
    } else if (ctx.kind === 'channel') {
      this.selectedBotId = null;
      this.selectedConversationId = ctx.conversationId ?? null;
      this.activeView = 'chat';
    } else if (ctx.kind === 'thread') {
      this.selectedBotId = ctx.botId ?? null;
      this.selectedConversationId = ctx.conversationId ?? null;
      this.activeView = 'chat';
      if (ctx.threadId) {
        this.openThread(ctx.threadId, ctx.conversationId ?? null);
      } else {
        this.syncActiveThreadId();
      }
    } else if (ctx.kind === 'harnesses') {
      this.selectedCodeSessionId = null;
      this.activeView = 'harnesses';
    }

    if (ctx.kind === 'thread' && ctx.threadId) {
      this.inspectorOpen = true;
      this.inspectorTab = 'thread';
    } else if (savedInspector) {
      this.inspectorOpen = savedInspector.open;
      this.inspectorTab = savedInspector.tab;
    }

    this.syncActiveThreadId();
    return ctx;
  }

  clearDeletedConversations(ids: ReadonlySet<string>): void {
    const validParents = new Set(
      conversationsStore.conversations
        .filter((c) => c.kind !== 'thread' && !c.archivedAt && !ids.has(c.id))
        .map((c) => c.id),
    );
    const validThreads = new Set(
      conversationsStore.conversations
        .filter((c) => c.kind === 'thread' && !c.archivedAt && !ids.has(c.id))
        .map((c) => c.id),
    );
    this.threadWorkingSetByParentId = pruneThreadWorkingSets(
      this.threadWorkingSetByParentId,
      validThreads,
      validParents,
    );
    const nextActivity = { ...this.threadActivityById };
    let activityChanged = false;
    for (const id of ids) {
      if (id in nextActivity) {
        delete nextActivity[id];
        activityChanged = true;
      }
    }
    if (activityChanged) this.threadActivityById = nextActivity;
    this.syncActiveThreadId();
    if (this.selectedConversationId && ids.has(this.selectedConversationId)) {
      this.selectedConversationId = null;
      this.highlightedMessageId = null;
    }
    if (this.sessionsScopeConversationId && ids.has(this.sessionsScopeConversationId)) {
      this.sessionsScopeConversationId = null;
    }
    if (this.activeTabContextKey && ids.has(this.activeTabContextKey)) {
      this.activeTabContextKey = null;
    }
    const nextTabs = { ...this.openCodeSessionTabsByContext };
    let tabsChanged = false;
    for (const id of ids) {
      if (id in nextTabs) {
        delete nextTabs[id];
        tabsChanged = true;
      }
    }
    if (tabsChanged) {
      this.openCodeSessionTabsByContext = nextTabs;
    }
    if (
      this.returnContext &&
      ((this.returnContext.conversationId && ids.has(this.returnContext.conversationId)) ||
        (this.returnContext.threadId && ids.has(this.returnContext.threadId)))
    ) {
      this.returnContext = null;
      this.returnInspectorState = null;
    }
    const nextRefs = { ...this.referencedCodeSessionIdsByConversation };
    let refsChanged = false;
    for (const id of ids) {
      delete this.providerOverrideByConversation[id];
      delete this.modelSelectionByConversation[id];
      if (id in nextRefs) {
        delete nextRefs[id];
        refsChanged = true;
      }
    }
    if (refsChanged) {
      this.referencedCodeSessionIdsByConversation = nextRefs;
    }
  }

  getOpenThreadIds(
    parentConversationId: string | null | undefined = this.selectedConversationId,
  ): string[] {
    if (!parentConversationId) return [];
    return this.threadWorkingSetByParentId[parentConversationId]?.openThreadIds ?? [];
  }

  getThreadWorkingSet(
    parentConversationId: string | null | undefined = this.selectedConversationId,
  ): ThreadWorkingSet {
    if (!parentConversationId) return emptyThreadWorkingSet();
    return this.threadWorkingSetByParentId[parentConversationId] ?? emptyThreadWorkingSet();
  }

  isThreadUnseen(threadId: string): boolean {
    return Boolean(this.threadActivityById[threadId]?.unseen);
  }

  markThreadUnseen(threadId: string): void {
    if (!threadId) return;
    if (this.threadActivityById[threadId]?.unseen) return;
    this.threadActivityById = {
      ...this.threadActivityById,
      [threadId]: { unseen: true },
    };
  }

  clearThreadUnseen(threadId: string): void {
    if (!threadId || !(threadId in this.threadActivityById)) return;
    const next = { ...this.threadActivityById };
    delete next[threadId];
    this.threadActivityById = next;
  }

  noteThreadMessage(threadId: string): void {
    if (!threadId) return;
    const parentId = findParentIdForThread(this.threadWorkingSetByParentId, threadId);
    if (!parentId) return;
    const viewingActive =
      this.inspectorOpen &&
      this.inspectorTab === 'thread' &&
      this.selectedConversationId === parentId &&
      this.activeThreadId === threadId &&
      this.activeView === 'chat';
    if (!viewingActive) this.markThreadUnseen(threadId);
  }

  openThread(
    threadId: string,
    parentConversationId?: string | null,
  ): { opened: boolean; reason?: 'cap' | 'parent_mismatch' | 'missing_parent' } {
    if (!threadId) {
      return { opened: false, reason: 'missing_parent' };
    }
    const thread = conversationsStore.findById(threadId);
    if (!thread || thread.kind !== 'thread' || !thread.parentConversationId) {
      return { opened: false, reason: thread ? 'parent_mismatch' : 'missing_parent' };
    }
    const parentId = parentConversationId ?? thread.parentConversationId;
    if (!parentId) {
      return { opened: false, reason: 'missing_parent' };
    }
    if (
      thread.parentConversationId !== parentId ||
      !this.selectedConversationId ||
      this.selectedConversationId !== parentId
    ) {
      return { opened: false, reason: 'parent_mismatch' };
    }

    const current = this.getThreadWorkingSet(parentId);
    const result = openThreadInSet(current, threadId);
    this.inspectorOpen = true;
    this.inspectorTab = 'thread';
    this.inspectorDismissedForVisit = false;
    if (!result.opened && result.reason === 'cap') {
      this.threadTabCapNotice = true;
      this.threadPickerNonce += 1;
      this.syncActiveThreadId();
      return { opened: false, reason: 'cap' };
    }

    this.threadWorkingSetByParentId = writeThreadWorkingSet(
      this.threadWorkingSetByParentId,
      parentId,
      result.next,
    );
    this.threadTabCapNotice = false;
    this.clearThreadUnseen(threadId);
    this.syncSessionsScopeToThread(threadId);
    this.syncActiveThreadId();
    return { opened: true };
  }

  activateThreadTab(threadId: string): void {
    const parentId =
      findParentIdForThread(this.threadWorkingSetByParentId, threadId) ??
      this.selectedConversationId;
    if (!parentId) return;
    const current = this.getThreadWorkingSet(parentId);
    const next = activateThreadInSet(current, threadId);
    this.threadWorkingSetByParentId = writeThreadWorkingSet(
      this.threadWorkingSetByParentId,
      parentId,
      next,
    );
    this.inspectorOpen = true;
    this.inspectorTab = 'thread';
    this.inspectorDismissedForVisit = false;
    this.clearThreadUnseen(threadId);
    this.syncSessionsScopeToThread(threadId);
    this.syncActiveThreadId();
  }

  focusThreadsInspector(): void {
    this.inspectorOpen = true;
    this.inspectorTab = 'thread';
    this.inspectorDismissedForVisit = false;
    this.sessionsScopeConversationId = null;
    if (this.activeThreadId) this.clearThreadUnseen(this.activeThreadId);
  }

  consumeThreadPickerRequest(): boolean {
    if (this.threadPickerNonce === this.threadPickerNonceSeen) return false;
    this.threadPickerNonceSeen = this.threadPickerNonce;
    return this.threadPickerNonce > 0;
  }

  private clearThreadTabChrome(): void {
    this.threadTabCapNotice = false;
    this.threadPickerNonceSeen = this.threadPickerNonce;
  }

  private closeThreadInspectorOnConversationSwitch(): void {
    if (this.inspectorTab === 'thread') {
      this.inspectorTab = 'details';
    }
  }

  closeThread(threadId?: string): void {
    const targetId = threadId ?? this.activeThreadId;
    if (!targetId) {
      this.syncActiveThreadId();
      return;
    }
    const parentId =
      findParentIdForThread(this.threadWorkingSetByParentId, targetId) ??
      this.selectedConversationId;
    if (!parentId) {
      this.syncActiveThreadId();
      return;
    }
    const next = closeThreadInSet(this.getThreadWorkingSet(parentId), targetId);
    this.threadWorkingSetByParentId = writeThreadWorkingSet(
      this.threadWorkingSetByParentId,
      parentId,
      next,
    );
    this.clearThreadUnseen(targetId);
    this.threadTabCapNotice = false;
    if (this.sessionsScopeConversationId === targetId) {
      this.sessionsScopeConversationId = next.activeThreadId;
    }
    this.syncActiveThreadId();
  }

  openFilesInspector(): void {
    this.inspectorOpen = true;
    this.inspectorTab = 'files';
    this.inspectorDismissedForVisit = false;
  }

  openSessionsInspector(scopeConversationId: string | null = null): void {
    this.sessionsScopeConversationId = scopeConversationId;
    this.inspectorOpen = true;
    this.inspectorTab = 'sessions';
    if (this.activeView === 'code_session') {
      this.codeInspectorTab = 'sessions';
    }
    this.inspectorDismissedForVisit = false;
  }

  setCodeInspectorTab(tab: CodeInspectorTab): void {
    this.codeInspectorTab = tab;
    this.inspectorOpen = true;
    this.inspectorDismissedForVisit = false;
  }

  setInspectorTab(tab: InspectorTab): void {
    if (tab !== 'sessions') {
      this.sessionsScopeConversationId = null;
    }
    this.inspectorTab = tab;
    this.inspectorOpen = true;
    this.inspectorDismissedForVisit = false;
    if (tab === 'thread' && this.activeThreadId) {
      this.clearThreadUnseen(this.activeThreadId);
    }
  }

  private syncActiveThreadId(): void {
    const parentId = this.selectedConversationId;
    this.activeThreadId = parentId
      ? (this.threadWorkingSetByParentId[parentId]?.activeThreadId ?? null)
      : null;
  }

  private syncSessionsScopeToThread(threadId: string): void {
    if (!this.sessionsScopeConversationId) return;
    const scoped = conversationsStore.findById(this.sessionsScopeConversationId);
    if (scoped?.kind === 'thread') {
      this.sessionsScopeConversationId = threadId;
    }
  }

  closeInspector(): void {
    if (this.inspectorOpen) {
      this.inspectorOpen = false;
      this.inspectorDismissedForVisit = true;
    }
  }

  setView(view: MainView): void {
    this.closeWorkbenchModal();
    this.activeView = view;
    if (view !== 'code_session' && view !== 'new_code_session' && view !== 'chat') {
      this.activeTabContextKey = null;
    }
    if (view !== 'code_session') {
      this.returnContext = null;
      this.returnInspectorState = null;
    }
  }

  openSettingsSection(section: 'mcp'): void {
    this.settingsFocusSection = section;
    this.openWorkbenchModal('settings');
  }

  openRoutine(routineId?: string): void {
    if (routineId) this.selectedRoutineId = routineId;
    this.openWorkbenchModal('routines');
  }

  openService(serviceId?: string): void {
    if (serviceId) this.selectedServiceId = serviceId;
    this.openServices();
  }

  toggleLeftRail(): void {
    this.leftRailOpen = !this.leftRailOpen;
  }

  toggleInspector(): void {
    if (this.inspectorOpen) {
      this.closeInspector();
    } else {
      this.inspectorOpen = true;
      this.inspectorDismissedForVisit = false;
    }
  }

  clearError(): void {
    this.globalError = null;
  }
}

export const uiStore = new UiStore();
