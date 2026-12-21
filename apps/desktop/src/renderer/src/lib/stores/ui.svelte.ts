import type { WsConnectionState } from '../api/client';

export type MainView =
  | 'chat'
  | 'approvals'
  | 'routines'
  | 'services'
  | 'plugins'
  | 'providers'
  | 'settings';
export type WorkbenchSurface = 'bots' | 'code';
export type InspectorTab = 'details' | 'thread' | 'files';
export type DaemonConnectionState = 'connecting' | 'online' | 'offline';
export type AppTheme = 'singularity-dark' | 'singularity-light';

export interface ConversationModelSelection {
  providerProfileId: string;
  modelId: string | null;
  reasoningLevel: string | null;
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

class UiStore {
  theme = $state<AppTheme>(loadInitialTheme());
  activeSurface = $state<WorkbenchSurface>('bots');
  activeView = $state<MainView>('chat');
  leftRailOpen = $state(true);
  leftRailMoreOpen = $state(false);
  inspectorOpen = $state(false);
  inspectorTab = $state<InspectorTab>('details');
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
  connectionState = $state<DaemonConnectionState>('connecting');
  wsState = $state<WsConnectionState>('disconnected');
  newBotModalOpen = $state(false);
  editingBotId = $state<string | null>(null);
  newChannelModalOpen = $state(false);
  newCodeSessionModalOpen = $state(false);
  newCodeSessionProjectId = $state<string | null>(null);
  globalError = $state<string | null>(null);

  private highlightTimer: ReturnType<typeof setTimeout> | null = null;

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
    this.activeSurface = 'bots';
    this.selectedBotId = botId;
    this.selectedConversationId = conversationId;
    this.activeView = 'chat';
  }

  selectChannel(conversationId: string): void {
    this.activeSurface = 'bots';
    this.selectedBotId = null;
    this.selectedConversationId = conversationId;
    this.activeView = 'chat';
  }

  setSurface(surface: WorkbenchSurface): void {
    this.activeSurface = surface;
    if (surface === 'code' || surface === 'bots') {
      if (this.activeView !== 'chat') {
        this.activeView = 'chat';
      }
    }
  }

  selectCodeSession(codeSessionId: string | null, projectId?: string | null): void {
    this.activeSurface = 'code';
    this.selectedCodeSessionId = codeSessionId;
    if (projectId !== undefined) {
      this.selectedProjectId = projectId;
    }
    this.activeView = 'chat';
  }

  openNewCodeSessionModal(projectId?: string | null): void {
    this.newCodeSessionProjectId = projectId ?? this.selectedProjectId ?? null;
    this.newCodeSessionModalOpen = true;
  }

  closeNewCodeSessionModal(): void {
    this.newCodeSessionModalOpen = false;
    this.newCodeSessionProjectId = null;
  }

  clearDeletedConversations(ids: ReadonlySet<string>): void {
    if (this.activeThreadId && ids.has(this.activeThreadId)) this.closeThread();
    if (this.selectedConversationId && ids.has(this.selectedConversationId)) {
      this.selectedConversationId = null;
      this.highlightedMessageId = null;
    }
    for (const id of ids) {
      delete this.providerOverrideByConversation[id];
      delete this.modelSelectionByConversation[id];
    }
  }

  openThread(threadId: string): void {
    this.activeThreadId = threadId;
    this.inspectorOpen = true;
    this.inspectorTab = 'thread';
  }

  closeThread(): void {
    this.activeThreadId = null;
    if (this.inspectorTab === 'thread') {
      this.inspectorTab = 'details';
    }
  }

  openFilesInspector(): void {
    this.inspectorOpen = true;
    this.inspectorTab = 'files';
  }

  setInspectorTab(tab: InspectorTab): void {
    this.inspectorTab = tab;
    this.inspectorOpen = true;
  }

  setView(view: MainView): void {
    this.activeView = view;
    if (view === 'plugins' || view === 'providers') {
      this.leftRailMoreOpen = true;
    }
  }

  toggleLeftRailMore(): void {
    this.leftRailMoreOpen = !this.leftRailMoreOpen;
  }

  openRoutine(routineId?: string): void {
    if (routineId) this.selectedRoutineId = routineId;
    this.activeView = 'routines';
  }

  openService(serviceId?: string): void {
    if (serviceId) this.selectedServiceId = serviceId;
    this.activeView = 'services';
  }

  toggleLeftRail(): void {
    this.leftRailOpen = !this.leftRailOpen;
  }

  toggleInspector(): void {
    this.inspectorOpen = !this.inspectorOpen;
  }

  clearError(): void {
    this.globalError = null;
  }
}

export const uiStore = new UiStore();
