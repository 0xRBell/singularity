import type { WsConnectionState } from '../api/client';
import {
  loadTeamCollapsed,
  saveTeamCollapsed,
  type InspectorTab,
  type MainView,
  type ReturnContext,
} from '../workbench-state';

export type { InspectorTab, MainView, ReturnContext };
export type DaemonConnectionState = 'connecting' | 'online' | 'offline';
export type AppTheme = 'singularity-dark' | 'singularity-light';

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

class UiStore {
  theme = $state<AppTheme>(loadInitialTheme());
  activeView = $state<MainView>('chat');
  leftRailOpen = $state(true);
  leftRailTeamCollapsed = $state<boolean>(loadInitialTeamCollapsed());
  inspectorOpen = $state(false);
  inspectorTab = $state<InspectorTab>('details');
  inspectorDismissedForVisit = $state(false);
  sessionsScopeConversationId = $state<string | null>(null);
  returnContext = $state<ReturnContext | null>(null);
  selectedBotId = $state<string | null>(null);
  selectedConversationId = $state<string | null>(null);
  selectedProjectId = $state<string | null>(null);
  selectedCodeSessionId = $state<string | null>(null);
  selectedRoutineId = $state<string | null>(null);
  selectedServiceId = $state<string | null>(null);
  activeThreadId = $state<string | null>(null);
  highlightedMessageId = $state<string | null>(null);
  commandPaletteOpen = $state(false);
  providerOverrideByConversation = $state<Record<string, string>>({});
  modelSelectionByConversation = $state<Record<string, ConversationModelSelection>>({});
  referencedCodeSessionIdsByConversation = $state<Record<string, string[]>>({});
  connectionState = $state<DaemonConnectionState>('connecting');
  wsState = $state<WsConnectionState>('disconnected');
  newBotModalOpen = $state(false);
  editingBotId = $state<string | null>(null);
  newChannelModalOpen = $state(false);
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
    this.applyTheme(
      this.theme === 'singularity-dark' ? 'singularity-light' : 'singularity-dark',
    );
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
        reasoningLevel:
          prev?.providerProfileId === providerProfileId ? prev.reasoningLevel : null,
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
    this.editingBotId = null;
    this.newBotModalOpen = true;
  }

  openEditBotModal(botId: string): void {
    this.editingBotId = botId;
    this.newBotModalOpen = true;
  }

  closeBotModal(): void {
    this.newBotModalOpen = false;
    this.editingBotId = null;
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
    const switching =
      this.selectedBotId !== botId ||
      (this.selectedConversationId !== null &&
        conversationId !== null &&
        this.selectedConversationId !== conversationId) ||
      this.activeView !== 'chat';
    if (switching) {
      this.inspectorDismissedForVisit = false;
      this.sessionsScopeConversationId = null;
    }
    this.selectedBotId = botId;
    this.selectedConversationId = conversationId;
    this.activeView = 'chat';
    this.returnContext = null;
    this.returnInspectorState = null;
  }

  selectChannel(conversationId: string): void {
    const switching =
      this.selectedConversationId !== conversationId ||
      this.selectedBotId !== null ||
      this.activeView !== 'chat';
    if (switching) {
      this.inspectorDismissedForVisit = false;
      this.sessionsScopeConversationId = null;
    }
    this.selectedBotId = null;
    this.selectedConversationId = conversationId;
    this.activeView = 'chat';
    this.returnContext = null;
    this.returnInspectorState = null;
  }

  selectCodeSession(
    codeSessionId: string | null,
    projectId?: string | null,
    options?: SelectCodeSessionOptions,
  ): void {
    this.selectedCodeSessionId = codeSessionId;
    if (projectId !== undefined) {
      this.selectedProjectId = projectId;
    }
    if (codeSessionId) {
      this.activeView = 'code_session';
      if (options?.returnContext !== undefined) {
        this.returnContext = options.returnContext;
        this.returnInspectorState = options.returnContext
          ? { open: this.inspectorOpen, tab: this.inspectorTab }
          : null;
      } else if (!options?.preserveReturnContext) {
        this.returnContext = null;
        this.returnInspectorState = null;
      }
    } else {
      this.activeView = 'new_code_session';
      this.returnContext = null;
      this.returnInspectorState = null;
    }
  }

  openNewCodeSession(projectId?: string | null): void {
    this.activeView = 'new_code_session';
    this.selectedCodeSessionId = null;
    this.returnContext = null;
    this.returnInspectorState = null;
    if (projectId !== undefined) {
      this.selectedProjectId = projectId;
    }
  }

  navigateBackFromCodeSession(): ReturnContext | null {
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
        this.activeThreadId = ctx.threadId;
      }
    }

    if (ctx.kind === 'thread' && ctx.threadId) {
      this.inspectorOpen = true;
      this.inspectorTab = 'thread';
    } else if (savedInspector) {
      this.inspectorOpen = savedInspector.open;
      this.inspectorTab = savedInspector.tab;
    }

    return ctx;
  }

  clearDeletedConversations(ids: ReadonlySet<string>): void {
    if (this.activeThreadId && ids.has(this.activeThreadId)) this.closeThread();
    if (this.selectedConversationId && ids.has(this.selectedConversationId)) {
      this.selectedConversationId = null;
      this.highlightedMessageId = null;
    }
    if (this.sessionsScopeConversationId && ids.has(this.sessionsScopeConversationId)) {
      this.sessionsScopeConversationId = null;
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

  openThread(threadId: string): void {
    this.activeThreadId = threadId;
    this.inspectorOpen = true;
    this.inspectorTab = 'thread';
    this.inspectorDismissedForVisit = false;
  }

  closeThread(): void {
    this.activeThreadId = null;
    if (this.sessionsScopeConversationId) {
      this.sessionsScopeConversationId = null;
    }
    if (this.inspectorTab === 'thread') {
      this.inspectorTab = 'details';
    }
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
    this.inspectorDismissedForVisit = false;
  }

  setInspectorTab(tab: InspectorTab): void {
    if (tab !== 'sessions') {
      this.sessionsScopeConversationId = null;
    }
    this.inspectorTab = tab;
    this.inspectorOpen = true;
    this.inspectorDismissedForVisit = false;
  }

  closeInspector(): void {
    if (this.inspectorOpen) {
      this.inspectorOpen = false;
      this.inspectorDismissedForVisit = true;
    }
  }

  setView(view: MainView): void {
    this.activeView = view;
    if (view !== 'code_session') {
      this.returnContext = null;
      this.returnInspectorState = null;
    }
  }

  openRoutine(routineId?: string): void {
    if (routineId) this.selectedRoutineId = routineId;
    this.setView('routines');
  }

  openService(serviceId?: string): void {
    if (serviceId) this.selectedServiceId = serviceId;
    this.setView('services');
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
