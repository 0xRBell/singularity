import type { WsConnectionState } from '../api/client';

export type MainView = 'chat' | 'approvals' | 'providers' | 'settings';
export type DaemonConnectionState = 'connecting' | 'online' | 'offline';

class UiStore {
  activeView = $state<MainView>('chat');
  leftRailOpen = $state(true);
  inspectorOpen = $state(true);
  selectedBotId = $state<string | null>(null);
  selectedConversationId = $state<string | null>(null);
  connectionState = $state<DaemonConnectionState>('connecting');
  wsState = $state<WsConnectionState>('disconnected');
  newBotModalOpen = $state(false);
  globalError = $state<string | null>(null);

  selectBotChat(botId: string, conversationId: string | null): void {
    this.selectedBotId = botId;
    this.selectedConversationId = conversationId;
    this.activeView = 'chat';
  }

  setView(view: MainView): void {
    this.activeView = view;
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
