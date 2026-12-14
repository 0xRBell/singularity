import type { WsConnectionState } from '../api/client';

export type MainView =
  | 'chat'
  | 'approvals'
  | 'routines'
  | 'services'
  | 'plugins'
  | 'providers'
  | 'settings';
export type InspectorTab = 'details' | 'thread' | 'files';
export type DaemonConnectionState = 'connecting' | 'online' | 'offline';

class UiStore {
  activeView = $state<MainView>('chat');
  leftRailOpen = $state(true);
  inspectorOpen = $state(true);
  inspectorTab = $state<InspectorTab>('details');
  selectedBotId = $state<string | null>(null);
  selectedConversationId = $state<string | null>(null);
  selectedRoutineId = $state<string | null>(null);
  selectedServiceId = $state<string | null>(null);
  activeThreadId = $state<string | null>(null);
  connectionState = $state<DaemonConnectionState>('connecting');
  wsState = $state<WsConnectionState>('disconnected');
  newBotModalOpen = $state(false);
  newChannelModalOpen = $state(false);
  globalError = $state<string | null>(null);

  selectBotChat(botId: string, conversationId: string | null): void {
    this.selectedBotId = botId;
    this.selectedConversationId = conversationId;
    this.activeView = 'chat';
  }

  selectChannel(conversationId: string): void {
    this.selectedBotId = null;
    this.selectedConversationId = conversationId;
    this.activeView = 'chat';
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
