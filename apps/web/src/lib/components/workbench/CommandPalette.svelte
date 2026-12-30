<script lang="ts">
  import { untrack } from 'svelte';
  import {
    Clock,
    Code2,
    Cpu,
    FileCode2,
    FolderGit2,
    FolderOpen,
    Hash,
    Lock,
    MessageSquare,
    MessageSquareText,
    Moon,
    OctagonX,
    PanelLeft,
    PanelRight,
    Plug,
    Plus,
    Search,
    Server,
    Settings,
    ShieldCheck,
    Sun,
    X,
  } from '@lucide/svelte';
  import type {
    GlobalSearchResponse,
    SearchBotHit,
    SearchCodeSessionHit,
    SearchConversationHit,
    SearchFileHit,
    SearchMessageHit,
    SearchProjectHit,
    SearchRoutineHit,
    SearchServiceHit,
  } from '@singularity/contracts';
  import { daemonClient } from '$lib/api/client';
  import { isHarnessManagedSession } from '$lib/code-session-tree';
  import {
    buildCodeSessionSearchHits,
    buildProjectSearchHits,
    parseSearchSnippet,
    resolveProjectJumpTarget,
  } from '$lib/search-helpers';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { filesStore } from '$lib/stores/files.svelte';
  import { routinesStore } from '$lib/stores/routines.svelte';
  import { servicesStore } from '$lib/stores/services.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';

  interface Props {
    onStopAll: () => void | Promise<void>;
  }

  let { onStopAll }: Props = $props();

  type PaletteSectionId =
    | 'messages'
    | 'code_sessions'
    | 'projects'
    | 'conversations'
    | 'bots'
    | 'files'
    | 'routines'
    | 'services'
    | 'actions';

  type PaletteItem =
    | { id: string; section: 'messages'; hit: SearchMessageHit }
    | { id: string; section: 'code_sessions'; hit: SearchCodeSessionHit }
    | { id: string; section: 'projects'; hit: SearchProjectHit }
    | { id: string; section: 'conversations'; hit: SearchConversationHit }
    | { id: string; section: 'bots'; hit: SearchBotHit }
    | { id: string; section: 'files'; hit: SearchFileHit }
    | { id: string; section: 'routines'; hit: SearchRoutineHit }
    | { id: string; section: 'services'; hit: SearchServiceHit }
    | {
        id: string;
        section: 'actions';
        label: string;
        subtitle: string;
        shortcut?: string;
        iconKind:
          | 'new_bot'
          | 'new_channel'
          | 'provider'
          | 'approvals'
          | 'routines'
          | 'services'
          | 'files'
          | 'plugins'
          | 'settings'
          | 'theme'
          | 'left_rail'
          | 'inspector'
          | 'stop_all';
        run: () => void | Promise<void>;
      };

  interface PaletteGroup {
    id: PaletteSectionId;
    title: string;
    items: PaletteItem[];
  }

  let query = $state('');
  let searching = $state(false);
  let searchError = $state<string | null>(null);
  let remoteResults = $state<GlobalSearchResponse | null>(null);
  let selectedIndex = $state(0);
  let inputEl = $state<HTMLInputElement | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);

  let requestSeq = 0;

  // Auto-focus search input on mount
  $effect(() => {
    inputEl?.focus();
  });

  // Debounced server FTS5 + workspace file search
  $effect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      requestSeq += 1;
      searching = false;
      searchError = null;
      remoteResults = null;
      return;
    }

    const seq = ++requestSeq;
    searching = true;
    searchError = null;

    const timer = setTimeout(() => {
      void untrack(async () => {
        try {
          const res = await daemonClient.search(trimmed, { limit: 12 });
          if (seq !== requestSeq) return;
          remoteResults = res;
        } catch (err) {
          if (seq !== requestSeq) return;
          searchError = err instanceof Error ? err.message : 'Search failed';
          remoteResults = null;
        } finally {
          if (seq === requestSeq) {
            searching = false;
          }
        }
      });
    }, 140);

    return () => {
      clearTimeout(timer);
    };
  });

  let trimmedQuery = $derived(query.trim());
  let lowerQuery = $derived(trimmedQuery.toLowerCase());

  let activeConversationId = $derived(
    uiStore.activeView === 'chat' ? uiStore.selectedConversationId : null,
  );

  let quickActions = $derived.by((): Extract<PaletteItem, { section: 'actions' }>[] => {
    const actions: Extract<PaletteItem, { section: 'actions' }>[] = [
      {
        id: 'action:new-bot',
        section: 'actions',
        label: 'New Bot',
        subtitle: 'Create a specialized AI colleague in this Workspace',
        iconKind: 'new_bot',
        run: () => {
          uiStore.openNewBotModal();
        },
      },
      {
        id: 'action:new-channel',
        section: 'actions',
        label: 'New Channel',
        subtitle: 'Start a shared multi-Bot discussion space',
        iconKind: 'new_channel',
        run: () => {
          uiStore.newChannelModalOpen = true;
        },
      },
    ];

    if (codeSessionsStore.projects.length > 0) {
      actions.unshift({
        id: 'action:new-code-session',
        section: 'actions',
        label: 'New Agent',
        subtitle: 'Start a fresh-context Agent (with or without a Project)',
        shortcut: '⌘N',
        iconKind: 'new_bot',
        run: () => {
          uiStore.openNewCodeSession();
        },
      });
    }

    if (uiStore.selectedBotId) {
      const currentBot = workspaceStore.bots.find((b) => b.id === uiStore.selectedBotId);
      if (currentBot) {
        actions.push({
          id: `action:edit-bot:${currentBot.id}`,
          section: 'actions',
          label: `Edit Bot → @${currentBot.slug}`,
          subtitle: 'Update instructions, model, Autonomy Policy, or Base Prompt override',
          iconKind: 'settings',
          run: () => {
            uiStore.openEditBotModal(currentBot.id);
          },
        });
      }
    }

    if (activeConversationId && workspaceStore.profiles.length > 0) {
      const convId = activeConversationId;
      for (const profile of workspaceStore.profiles) {
        const models = profile.modelCatalog?.models ?? [];
        if (models.length > 0) {
          for (const model of models) {
            actions.push({
              id: `action:switch-model:${profile.id}:${model.id}`,
              section: 'actions',
              label: `Switch Model → ${model.name}`,
              subtitle: `Route via ${profile.name} (${profile.driverId}) for this conversation`,
              iconKind: 'provider',
              run: () => {
                void conversationsStore.setModelSelection(convId, {
                  providerProfileId: profile.id,
                  modelId: model.id,
                  reasoningLevel: null,
                });
              },
            });
          }
        } else {
          actions.push({
            id: `action:switch-provider:${profile.id}`,
            section: 'actions',
            label: `Switch Provider → ${profile.name}`,
            subtitle: `Use ${profile.driverId} for the next turn in this conversation`,
            iconKind: 'provider',
            run: () => {
              void conversationsStore.setModelSelection(convId, {
                providerProfileId: profile.id,
                modelId: null,
                reasoningLevel: null,
              });
            },
          });
        }
      }
    }

    actions.push(
      {
        id: 'action:view-approvals',
        section: 'actions',
        label: 'Open Approvals Inbox',
        subtitle:
          approvalsStore.pendingCount > 0
            ? `${approvalsStore.pendingCount} pending Approval${approvalsStore.pendingCount === 1 ? '' : 's'}`
            : 'Review pending and historical Approvals',
        shortcut: '⌘1',
        iconKind: 'approvals',
        run: () => uiStore.setView('approvals'),
      },
      {
        id: 'action:view-routines',
        section: 'actions',
        label: 'Open Routines',
        subtitle: `${routinesStore.enabledCount} enabled background trigger${routinesStore.enabledCount === 1 ? '' : 's'}`,
        iconKind: 'routines',
        run: () => uiStore.setView('routines'),
      },
      {
        id: 'action:view-services',
        section: 'actions',
        label: 'Open Services',
        subtitle: `${servicesStore.runningCount} running · ${servicesStore.services.length} total`,
        iconKind: 'services',
        run: () => uiStore.setView('services'),
      },
      {
        id: 'action:view-files',
        section: 'actions',
        label: 'Open Workspace Files',
        subtitle: 'Inspect shared/, bots/, and services/ in the Right Inspector',
        iconKind: 'files',
        run: () => {
          uiStore.openFilesInspector();
          if (filesStore.entries.length === 0) {
            void filesStore.loadTree();
          }
        },
      },
      {
        id: 'action:view-plugins',
        section: 'actions',
        label: 'Open Plugins & MCP',
        subtitle: 'Manage installed Plugins, MCP Servers, Skills, and Secrets',
        iconKind: 'plugins',
        run: () => uiStore.setView('plugins'),
      },
      {
        id: 'action:view-providers',
        section: 'actions',
        label: 'Open Providers',
        subtitle: 'Configure Drivers, Provider Profiles, and CLI authentication',
        iconKind: 'provider',
        run: () => uiStore.setView('providers'),
      },
      {
        id: 'action:view-usage',
        section: 'actions',
        label: 'Open Usage',
        subtitle: 'Reported Provider Profile tokens, session context, and quota',
        iconKind: 'provider',
        run: () => uiStore.setView('usage'),
      },
      {
        id: 'action:view-settings',
        section: 'actions',
        label: 'Open Settings',
        subtitle: 'Workspace defaults, daemon lifecycle, and Execution Isolator',
        iconKind: 'settings',
        run: () => uiStore.setView('settings'),
      },
      {
        id: 'action:toggle-theme',
        section: 'actions',
        label:
          uiStore.theme === 'singularity-dark' ? 'Switch to Light Theme' : 'Switch to Dark Theme',
        subtitle:
          uiStore.theme === 'singularity-dark'
            ? 'Use crisp alabaster surfaces (singularity-light)'
            : 'Use deep obsidian surfaces (singularity-dark)',
        iconKind: 'theme',
        run: () => uiStore.toggleTheme(),
      },
      {
        id: 'action:toggle-left-rail',
        section: 'actions',
        label: uiStore.leftRailOpen ? 'Hide Left Rail' : 'Show Left Rail',
        subtitle: 'Toggle navigation sidebar',
        shortcut: '⌘B',
        iconKind: 'left_rail',
        run: () => uiStore.toggleLeftRail(),
      },
      {
        id: 'action:toggle-inspector',
        section: 'actions',
        label: uiStore.inspectorOpen ? 'Hide Right Inspector' : 'Show Right Inspector',
        subtitle: 'Toggle Sessions, Details, Thread, and Workspace Files drawer',
        shortcut: '⌘\\',
        iconKind: 'inspector',
        run: () => uiStore.toggleInspector(),
      },
      {
        id: 'action:stop-all',
        section: 'actions',
        label: 'Stop All',
        subtitle: 'Cancel all active Bot and Agent turns',
        shortcut: '⌘⇧.',
        iconKind: 'stop_all',
        run: () => onStopAll(),
      },
    );

    return actions;
  });

  let groups = $derived.by((): PaletteGroup[] => {
    const out: PaletteGroup[] = [];
    const q = lowerQuery;

    if (!q) {
      const codeSessionItems: PaletteItem[] = buildCodeSessionSearchHits(
        codeSessionsStore.sessions,
        '',
        5,
      ).map((hit) => ({
        id: `code_session:${hit.id}`,
        section: 'code_sessions',
        hit,
      }));
      if (codeSessionItems.length > 0) {
        out.push({ id: 'code_sessions', title: 'Agents', items: codeSessionItems });
      }

      const projectItems: PaletteItem[] = buildProjectSearchHits(
        codeSessionsStore.projects,
        '',
        5,
      ).map((hit) => ({
        id: `project:${hit.id}`,
        section: 'projects',
        hit,
      }));
      if (projectItems.length > 0) {
        out.push({ id: 'projects', title: 'Projects', items: projectItems });
      }

      const channelItems: PaletteItem[] = conversationsStore.channels.slice(0, 6).map((c) => ({
        id: `conv:${c.id}`,
        section: 'conversations',
        hit: {
          id: c.id,
          kind: c.kind,
          title: c.title,
          topic: c.topic,
          parentConversationId: c.parentConversationId,
          defaultResponderBotId: c.defaultResponderBotId,
        },
      }));
      if (channelItems.length > 0) {
        out.push({ id: 'conversations', title: 'Channels', items: channelItems });
      }

      const botItems: PaletteItem[] = workspaceStore.bots.slice(0, 6).map((b) => ({
        id: `bot:${b.id}`,
        section: 'bots',
        hit: {
          id: b.id,
          slug: b.slug,
          name: b.name,
          description: b.description,
          avatar: b.avatar,
        },
      }));
      if (botItems.length > 0) {
        out.push({ id: 'bots', title: 'Bots', items: botItems });
      }

      const routineItems: PaletteItem[] = routinesStore.routines.slice(0, 4).map((r) => ({
        id: `routine:${r.id}`,
        section: 'routines',
        hit: {
          id: r.id,
          name: r.name,
          enabled: r.enabled,
          triggerKind: r.trigger.kind,
        },
      }));
      if (routineItems.length > 0) {
        out.push({ id: 'routines', title: 'Routines', items: routineItems });
      }

      const serviceItems: PaletteItem[] = servicesStore.services.slice(0, 4).map((s) => ({
        id: `service:${s.id}`,
        section: 'services',
        hit: {
          id: s.id,
          slug: s.slug,
          name: s.name,
          description: s.description,
          runtime: s.runtime,
          runtimeStatus: s.runtimeStatus,
          assignedPort: s.assignedPort,
        },
      }));
      if (serviceItems.length > 0) {
        out.push({ id: 'services', title: 'Services', items: serviceItems });
      }

      out.push({ id: 'actions', title: 'Quick Actions', items: quickActions });
      return out;
    }

    // Active query: FTS5 messages first, then entities + files + matching quick actions
    const server = remoteResults && remoteResults.query === trimmedQuery ? remoteResults : null;

    if (server && server.messages.length > 0) {
      out.push({
        id: 'messages',
        title: `Messages (${server.messages.length})`,
        items: server.messages.map((hit) => ({
          id: `msg:${hit.messageId}`,
          section: 'messages',
          hit,
        })),
      });
    }

    const codeSessionHits: SearchCodeSessionHit[] =
      server && server.codeSessions
        ? server.codeSessions
        : buildCodeSessionSearchHits(codeSessionsStore.sessions, trimmedQuery, 6);
    if (codeSessionHits.length > 0) {
      out.push({
        id: 'code_sessions',
        title: 'Agents',
        items: codeSessionHits.map((hit) => ({
          id: `code_session:${hit.id}`,
          section: 'code_sessions',
          hit,
        })),
      });
    }

    const projectHits: SearchProjectHit[] =
      server && server.projects
        ? server.projects
        : buildProjectSearchHits(codeSessionsStore.projects, trimmedQuery, 6);
    if (projectHits.length > 0) {
      out.push({
        id: 'projects',
        title: 'Projects',
        items: projectHits.map((hit) => ({
          id: `project:${hit.id}`,
          section: 'projects',
          hit,
        })),
      });
    }

    const convHits: SearchConversationHit[] = server
      ? server.conversations
      : conversationsStore.conversations
          .filter(
            (c) =>
              !c.archivedAt &&
              (c.title.toLowerCase().includes(q) || c.topic.toLowerCase().includes(q)),
          )
          .slice(0, 8)
          .map((c) => ({
            id: c.id,
            kind: c.kind,
            title: c.title,
            topic: c.topic,
            parentConversationId: c.parentConversationId,
            defaultResponderBotId: c.defaultResponderBotId,
          }));
    if (convHits.length > 0) {
      out.push({
        id: 'conversations',
        title: 'Channels & Conversations',
        items: convHits.map((hit) => ({
          id: `conv:${hit.id}`,
          section: 'conversations',
          hit,
        })),
      });
    }

    const botHits: SearchBotHit[] = server
      ? server.bots
      : workspaceStore.bots
          .filter(
            (b) =>
              b.name.toLowerCase().includes(q) ||
              b.slug.toLowerCase().includes(q) ||
              b.description.toLowerCase().includes(q),
          )
          .slice(0, 8)
          .map((b) => ({
            id: b.id,
            slug: b.slug,
            name: b.name,
            description: b.description,
            avatar: b.avatar,
          }));
    if (botHits.length > 0) {
      out.push({
        id: 'bots',
        title: 'Bots',
        items: botHits.map((hit) => ({
          id: `bot:${hit.id}`,
          section: 'bots',
          hit,
        })),
      });
    }

    if (server && server.files.length > 0) {
      out.push({
        id: 'files',
        title: 'Workspace Files',
        items: server.files.map((hit) => ({
          id: `file:${hit.path}`,
          section: 'files',
          hit,
        })),
      });
    }

    const routineHits: SearchRoutineHit[] = server
      ? server.routines
      : routinesStore.routines
          .filter(
            (r) => r.name.toLowerCase().includes(q) || r.trigger.kind.toLowerCase().includes(q),
          )
          .slice(0, 6)
          .map((r) => ({
            id: r.id,
            name: r.name,
            enabled: r.enabled,
            triggerKind: r.trigger.kind,
          }));
    if (routineHits.length > 0) {
      out.push({
        id: 'routines',
        title: 'Routines',
        items: routineHits.map((hit) => ({
          id: `routine:${hit.id}`,
          section: 'routines',
          hit,
        })),
      });
    }

    const serviceHits: SearchServiceHit[] = server
      ? server.services
      : servicesStore.services
          .filter(
            (s) =>
              s.name.toLowerCase().includes(q) ||
              s.slug.toLowerCase().includes(q) ||
              s.description.toLowerCase().includes(q),
          )
          .slice(0, 6)
          .map((s) => ({
            id: s.id,
            slug: s.slug,
            name: s.name,
            description: s.description,
            runtime: s.runtime,
            runtimeStatus: s.runtimeStatus,
            assignedPort: s.assignedPort,
          }));
    if (serviceHits.length > 0) {
      out.push({
        id: 'services',
        title: 'Services',
        items: serviceHits.map((hit) => ({
          id: `service:${hit.id}`,
          section: 'services',
          hit,
        })),
      });
    }

    const matchingActions = quickActions.filter(
      (a) => a.label.toLowerCase().includes(q) || a.subtitle.toLowerCase().includes(q),
    );
    if (matchingActions.length > 0) {
      out.push({
        id: 'actions',
        title: 'Quick Actions',
        items: matchingActions,
      });
    }

    return out;
  });

  let flatItems = $derived(groups.flatMap((g) => g.items));

  let itemIndexById = $derived(new Map(flatItems.map((item, idx) => [item.id, idx])));

  $effect(() => {
    if (flatItems.length === 0) {
      selectedIndex = 0;
    } else if (selectedIndex >= flatItems.length) {
      selectedIndex = 0;
    }
  });

  // Reset highlight index when query text changes
  $effect(() => {
    void query;
    selectedIndex = 0;
  });

  function scrollSelectedIntoView(idx: number): void {
    const target = listEl?.querySelector<HTMLElement>(`[data-palette-index="${idx}"]`);
    target?.scrollIntoView({ block: 'nearest' });
  }

  function formatShortTime(iso: string): string {
    try {
      const date = new Date(iso);
      const now = new Date();
      const sameDay =
        date.getFullYear() === now.getFullYear() &&
        date.getMonth() === now.getMonth() &&
        date.getDate() === now.getDate();
      if (sameDay) {
        return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      }
      return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
    } catch {
      return '';
    }
  }

  function formatActorLabel(hit: SearchMessageHit): string {
    if (hit.actor.kind === 'bot') {
      const bot = workspaceStore.bots.find((b) => b.id === hit.actor.id);
      return bot ? `@${bot.slug}` : (hit.actor.displayName ?? `@${hit.actor.id}`);
    }
    return hit.actor.displayName || (hit.actor.kind === 'human' ? 'You' : hit.actor.kind);
  }

  async function openConversationById(
    conversationId: string,
    kind: SearchConversationHit['kind'],
    parentConversationId: string | null,
    defaultResponderBotId: string | null,
  ): Promise<void> {
    if (kind === 'thread') {
      if (parentConversationId) {
        const parent = conversationsStore.findById(parentConversationId);
        if (parent?.kind === 'direct_chat' && parent.defaultResponderBotId) {
          uiStore.selectBotChat(parent.defaultResponderBotId, parent.id);
        } else {
          uiStore.selectChannel(parentConversationId);
        }
        await conversationsStore.openConversation(parentConversationId).catch(() => {});
      }
      uiStore.openThread(conversationId);
      await conversationsStore.openConversation(conversationId);
      return;
    }

    if (kind === 'direct_chat' && defaultResponderBotId) {
      uiStore.selectBotChat(defaultResponderBotId, conversationId);
      await conversationsStore.openConversation(conversationId);
      return;
    }

    uiStore.selectChannel(conversationId);
    await conversationsStore.openConversation(conversationId);
  }

  async function executeItem(item: PaletteItem): Promise<void> {
    uiStore.closeCommandPalette();

    if (item.section === 'actions') {
      await item.run();
      return;
    }

    if (item.section === 'messages') {
      const hit = item.hit;
      let conv = conversationsStore.findById(hit.conversationId);
      if (!conv) {
        await conversationsStore.hydrate().catch(() => {});
        conv = conversationsStore.findById(hit.conversationId);
      }
      await openConversationById(
        hit.conversationId,
        hit.conversationKind,
        conv?.parentConversationId ?? null,
        conv?.defaultResponderBotId ?? null,
      );
      await conversationsStore.ensureMessageLoaded(hit.conversationId, hit.messageId);
      uiStore.highlightMessage(hit.messageId);
      return;
    }

    if (item.section === 'code_sessions') {
      const byId = new Map(codeSessionsStore.sessions.map((s) => [s.id, s]));
      const session = byId.get(item.hit.id);
      if (session && isHarnessManagedSession(session, byId)) {
        uiStore.selectHarnessAgent(item.hit.id);
      } else {
        const projectId = item.hit.projectIds[0] ?? null;
        uiStore.selectCodeSession(item.hit.id, projectId);
      }
      await codeSessionsStore.openSession(item.hit.id).catch(() => {});
      return;
    }

    if (item.section === 'projects') {
      const target = resolveProjectJumpTarget(item.hit.id, codeSessionsStore.sessions);
      if (target.kind === 'session') {
        const byId = new Map(codeSessionsStore.sessions.map((s) => [s.id, s]));
        const session = byId.get(target.codeSessionId);
        if (session && isHarnessManagedSession(session, byId)) {
          uiStore.selectHarnessAgent(target.codeSessionId);
        } else {
          uiStore.selectCodeSession(target.codeSessionId, target.projectId);
        }
        await codeSessionsStore.openSession(target.codeSessionId).catch(() => {});
      } else {
        uiStore.openNewCodeSession(target.projectId);
      }
      return;
    }

    if (item.section === 'conversations') {
      const hit = item.hit;
      await openConversationById(
        hit.id,
        hit.kind,
        hit.parentConversationId,
        hit.defaultResponderBotId,
      );
      return;
    }

    if (item.section === 'bots') {
      const bot = workspaceStore.bots.find((b) => b.id === item.hit.id);
      if (bot) {
        const conv = await conversationsStore.openDirectChatForBot(bot);
        uiStore.selectBotChat(bot.id, conv.id);
      }
      return;
    }

    if (item.section === 'files') {
      uiStore.openFilesInspector();
      if (filesStore.entries.length === 0) {
        void filesStore.loadTree();
      }
      await filesStore.openFile(item.hit.path);
      return;
    }

    if (item.section === 'routines') {
      uiStore.openRoutine(item.hit.id);
      return;
    }

    if (item.section === 'services') {
      uiStore.openService(item.hit.id);
    }
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      uiStore.closeCommandPalette();
      return;
    }

    if (flatItems.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = (selectedIndex + 1) % flatItems.length;
      selectedIndex = next;
      scrollSelectedIntoView(next);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const next = (selectedIndex - 1 + flatItems.length) % flatItems.length;
      selectedIndex = next;
      scrollSelectedIntoView(next);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const chosen = flatItems[selectedIndex];
      if (chosen) {
        void executeItem(chosen);
      }
    }
  }

  function handleBackdropClick(e: MouseEvent): void {
    if (e.target === e.currentTarget) {
      uiStore.closeCommandPalette();
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="fixed inset-0 z-50 flex items-start justify-center bg-black/60 px-4 pt-[11vh] backdrop-blur-xs"
  onclick={handleBackdropClick}
>
  <div
    role="dialog"
    aria-modal="true"
    aria-label="Command Palette"
    class="floating-panel flex w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-base-content/10 bg-base-200/95"
  >
    <!-- Search Input Header -->
    <div class="flex items-center gap-2.5 border-b border-base-content/8 bg-base-100/75 px-4 py-3">
      <Search class="h-4 w-4 shrink-0 text-base-content/45" />
      <input
        bind:this={inputEl}
        bind:value={query}
        type="text"
        placeholder="Search messages, Channels, Bots, Files, Routines, Services, or actions..."
        class="min-w-0 flex-1 bg-transparent text-[14px] text-base-content outline-none placeholder:text-base-content/40"
        autocomplete="off"
        spellcheck="false"
      />
      {#if searching}
        <span class="loading loading-spinner loading-xs text-primary"></span>
      {/if}
      {#if query}
        <button
          type="button"
          onclick={() => {
            query = '';
            inputEl?.focus();
          }}
          class="btn btn-ghost btn-xs btn-circle text-base-content/45 hover:text-base-content"
          aria-label="Clear search"
        >
          <X class="h-3.5 w-3.5" />
        </button>
      {/if}
      <kbd
        class="font-mono-tabular rounded-md bg-base-300/80 px-1.5 py-0.5 text-[10px] text-base-content/55"
      >
        ESC
      </kbd>
    </div>

    <!-- Results List -->
    <div bind:this={listEl} class="max-h-[58vh] overflow-y-auto px-2 py-2">
      {#if searchError}
        <div class="mx-2 my-1 rounded-xl bg-error/10 px-3 py-2 text-[12px] text-error">
          {searchError}
        </div>
      {/if}

      {#if flatItems.length === 0}
        <div class="flex flex-col items-center justify-center py-12 text-center">
          <p class="text-[13px] font-medium text-base-content/70">
            {searching ? 'Searching Workspace...' : `No matches for "${trimmedQuery}"`}
          </p>
          <p class="mt-1 text-[11px] text-base-content/45">
            Try another keyword, Bot handle, file name, or action.
          </p>
        </div>
      {:else}
        {#each groups as group (group.id)}
          <div class="mb-2 last:mb-0">
            <div
              class="px-2.5 pb-1 pt-1.5 text-[10px] font-semibold tracking-wider text-base-content/45 uppercase"
            >
              {group.title}
            </div>
            <div class="space-y-0.5">
              {#each group.items as item (item.id)}
                {@const idx = itemIndexById.get(item.id) ?? 0}
                {@const active = idx === selectedIndex}
                <button
                  type="button"
                  data-palette-index={idx}
                  onmouseenter={() => (selectedIndex = idx)}
                  onclick={() => void executeItem(item)}
                  class="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors {active
                    ? 'bg-base-300 text-base-content'
                    : 'text-base-content/80 hover:bg-base-300/60'}"
                >
                  {#if item.section === 'messages'}
                    {@const segments = parseSearchSnippet(item.hit.snippet)}
                    <MessageSquareText
                      class="mt-0.5 h-4 w-4 shrink-0 {active
                        ? 'text-primary'
                        : 'text-base-content/45'}"
                    />
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center justify-between gap-2 text-[11px]">
                        <div class="flex min-w-0 items-center gap-1.5">
                          <span class="truncate font-semibold text-base-content">
                            {formatActorLabel(item.hit)}
                          </span>
                          <span class="text-base-content/35">in</span>
                          <span
                            class="truncate rounded-full bg-base-100/80 px-1.5 py-0.5 text-[10px] text-base-content/70"
                          >
                            {#if item.hit.conversationKind === 'channel'}#{/if}{item.hit
                              .conversationTitle}
                          </span>
                        </div>
                        <span class="font-mono-tabular shrink-0 text-[10px] text-base-content/45">
                          {formatShortTime(item.hit.createdAt)}
                        </span>
                      </div>
                      <p class="mt-0.5 line-clamp-2 text-[12px] leading-snug text-base-content/70">
                        {#each segments as seg, segIdx (segIdx)}
                          {#if seg.highlight}
                            <mark
                              class="rounded bg-primary/20 px-0.5 font-medium text-base-content"
                            >
                              {seg.text}
                            </mark>
                          {:else}
                            {seg.text}
                          {/if}
                        {/each}
                      </p>
                    </div>
                  {:else if item.section === 'code_sessions'}
                    <Code2
                      class="mt-0.5 h-4 w-4 shrink-0 {active
                        ? 'text-primary'
                        : 'text-base-content/50'}"
                    />
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center justify-between gap-2">
                        <span class="truncate text-[13px] font-medium text-base-content">
                          {item.hit.title}
                        </span>
                        <span
                          class="rounded-full bg-base-100/75 px-1.5 py-0.5 text-[10px] text-base-content/55"
                        >
                          {item.hit.status === 'archived' ? 'Archived' : 'Agent'}
                        </span>
                      </div>
                    </div>
                  {:else if item.section === 'projects'}
                    <FolderGit2
                      class="mt-0.5 h-4 w-4 shrink-0 {active
                        ? 'text-primary'
                        : 'text-base-content/50'}"
                    />
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center justify-between gap-2">
                        <span class="truncate text-[13px] font-medium text-base-content">
                          {item.hit.name}
                        </span>
                        <span
                          class="font-mono-tabular rounded-full bg-base-100/75 px-1.5 py-0.5 text-[10px] text-base-content/55"
                        >
                          {item.hit.defaultBranch}
                        </span>
                      </div>
                      <p class="font-mono-tabular truncate text-[11px] text-base-content/50">
                        {item.hit.rootPath}
                      </p>
                    </div>
                  {:else if item.section === 'conversations'}
                    {#if item.hit.kind === 'channel'}
                      <Hash
                        class="mt-0.5 h-4 w-4 shrink-0 {active
                          ? 'text-primary'
                          : 'text-base-content/50'}"
                      />
                    {:else}
                      <MessageSquare
                        class="mt-0.5 h-4 w-4 shrink-0 {active
                          ? 'text-primary'
                          : 'text-base-content/50'}"
                      />
                    {/if}
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center gap-2">
                        <span class="truncate text-[13px] font-medium text-base-content">
                          {item.hit.kind === 'channel' ? `#${item.hit.title}` : item.hit.title}
                        </span>
                        <span
                          class="rounded-full bg-base-100/70 px-1.5 py-0.5 text-[10px] text-base-content/55"
                        >
                          {item.hit.kind === 'channel'
                            ? 'Channel'
                            : item.hit.kind === 'direct_chat'
                              ? 'Direct Chat'
                              : 'Thread'}
                        </span>
                      </div>
                      {#if item.hit.topic}
                        <p class="truncate text-[11px] text-base-content/50">{item.hit.topic}</p>
                      {/if}
                    </div>
                  {:else if item.section === 'bots'}
                    <BotAvatar
                      avatar={item.hit.avatar}
                      name={item.hit.name}
                      seed={item.hit.id}
                      size="sm"
                      showStatusBadge={false}
                      class="mt-0.5"
                    />
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center gap-2">
                        <span class="truncate text-[13px] font-medium text-base-content">
                          {item.hit.name}
                        </span>
                        <span class="font-mono-tabular text-[11px] text-base-content/50">
                          @{item.hit.slug}
                        </span>
                      </div>
                      {#if item.hit.description}
                        <p class="truncate text-[11px] text-base-content/50">
                          {item.hit.description}
                        </p>
                      {/if}
                    </div>
                  {:else if item.section === 'files'}
                    <FileCode2
                      class="mt-0.5 h-4 w-4 shrink-0 {active
                        ? 'text-primary'
                        : 'text-base-content/50'}"
                    />
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center gap-1.5">
                        <span class="truncate text-[13px] font-medium text-base-content">
                          {item.hit.name}
                        </span>
                        {#if item.hit.isPrivate}
                          <Lock class="h-3 w-3 shrink-0 text-warning" />
                        {/if}
                        {#if item.hit.badge}
                          <span
                            class="rounded-full bg-base-100/75 px-1.5 py-0.5 text-[10px] text-base-content/55"
                          >
                            {item.hit.badge}
                          </span>
                        {/if}
                      </div>
                      <p class="font-mono-tabular truncate text-[11px] text-base-content/50">
                        {item.hit.path}
                      </p>
                    </div>
                  {:else if item.section === 'routines'}
                    <Clock
                      class="mt-0.5 h-4 w-4 shrink-0 {active
                        ? 'text-primary'
                        : 'text-base-content/50'}"
                    />
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center justify-between gap-2">
                        <span class="truncate text-[13px] font-medium text-base-content">
                          {item.hit.name}
                        </span>
                        <div class="flex shrink-0 items-center gap-1.5 text-[10px]">
                          <span
                            class="rounded-full bg-base-100/75 px-1.5 py-0.5 text-base-content/60"
                          >
                            {item.hit.triggerKind}
                          </span>
                          <span
                            class="font-medium {item.hit.enabled
                              ? 'text-success'
                              : 'text-base-content/40'}"
                          >
                            {item.hit.enabled ? 'Enabled' : 'Paused'}
                          </span>
                        </div>
                      </div>
                    </div>
                  {:else if item.section === 'services'}
                    <Server
                      class="mt-0.5 h-4 w-4 shrink-0 {active
                        ? 'text-primary'
                        : 'text-base-content/50'}"
                    />
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center justify-between gap-2">
                        <div class="flex min-w-0 items-center gap-1.5">
                          <span
                            class="inline-block h-1.5 w-1.5 shrink-0 rounded-full {item.hit
                              .runtimeStatus === 'running'
                              ? 'bg-success'
                              : item.hit.runtimeStatus === 'crashed'
                                ? 'bg-error'
                                : 'bg-base-content/35'}"
                          ></span>
                          <span class="truncate text-[13px] font-medium text-base-content">
                            {item.hit.name}
                          </span>
                        </div>
                        <div class="flex shrink-0 items-center gap-1.5 text-[10px]">
                          {#if item.hit.assignedPort}
                            <span class="font-mono-tabular text-base-content/55">
                              :{item.hit.assignedPort}
                            </span>
                          {/if}
                          <span
                            class="rounded-full bg-base-100/75 px-1.5 py-0.5 text-base-content/60"
                          >
                            {item.hit.runtime}
                          </span>
                        </div>
                      </div>
                      {#if item.hit.description}
                        <p class="truncate text-[11px] text-base-content/50">
                          {item.hit.description}
                        </p>
                      {/if}
                    </div>
                  {:else if item.section === 'actions'}
                    <span
                      class="mt-0.5 shrink-0 {active ? 'text-primary' : 'text-base-content/50'}"
                    >
                      {#if item.iconKind === 'new_bot' || item.iconKind === 'new_channel'}
                        <Plus class="h-4 w-4" />
                      {:else if item.iconKind === 'provider'}
                        <Cpu class="h-4 w-4" />
                      {:else if item.iconKind === 'approvals'}
                        <ShieldCheck class="h-4 w-4" />
                      {:else if item.iconKind === 'routines'}
                        <Clock class="h-4 w-4" />
                      {:else if item.iconKind === 'services'}
                        <Server class="h-4 w-4" />
                      {:else if item.iconKind === 'files'}
                        <FolderOpen class="h-4 w-4" />
                      {:else if item.iconKind === 'plugins'}
                        <Plug class="h-4 w-4" />
                      {:else if item.iconKind === 'settings'}
                        <Settings class="h-4 w-4" />
                      {:else if item.iconKind === 'theme'}
                        {#if uiStore.theme === 'singularity-dark'}
                          <Sun class="h-4 w-4" />
                        {:else}
                          <Moon class="h-4 w-4" />
                        {/if}
                      {:else if item.iconKind === 'left_rail'}
                        <PanelLeft class="h-4 w-4" />
                      {:else if item.iconKind === 'inspector'}
                        <PanelRight class="h-4 w-4" />
                      {:else}
                        <OctagonX class="h-4 w-4 text-error" />
                      {/if}
                    </span>
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center justify-between gap-2">
                        <span class="truncate text-[13px] font-medium text-base-content">
                          {item.label}
                        </span>
                        {#if item.shortcut}
                          <kbd
                            class="font-mono-tabular shrink-0 rounded-md bg-base-100/80 px-1.5 py-0.5 text-[10px] text-base-content/55"
                          >
                            {item.shortcut}
                          </kbd>
                        {/if}
                      </div>
                      <p class="truncate text-[11px] text-base-content/50">{item.subtitle}</p>
                    </div>
                  {/if}
                </button>
              {/each}
            </div>
          </div>
        {/each}
      {/if}
    </div>

    <!-- Footer Key Hints -->
    <div
      class="flex items-center justify-between border-t border-base-content/8 bg-base-200 px-4 py-2 text-[11px] text-base-content/50"
    >
      <div class="flex items-center gap-3">
        <span><kbd class="font-mono-tabular">↑↓</kbd> navigate</span>
        <span><kbd class="font-mono-tabular">⏎</kbd> open</span>
        <span><kbd class="font-mono-tabular">ESC</kbd> close</span>
      </div>
      <span class="font-mono-tabular text-[10px] text-base-content/45">
        {trimmedQuery
          ? `${flatItems.length} result${flatItems.length === 1 ? '' : 's'} · FTS5`
          : '⌘K Command Palette'}
      </span>
    </div>
  </div>
</div>
