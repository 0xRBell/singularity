<script lang="ts">
  import type { CodeAutonomyPolicy } from '@singularity/contracts';
  import { Check, LogOut, Power, RotateCw, X } from '@lucide/svelte';
  import { daemonClient } from '$lib/api/client';
  import {
    clampAgentIdleVacuumHours,
    clampBotAutonomousCycleLimit,
    clampCodeSpawnPause,
  } from '$lib/code-session-tree';
  import { desktopBridge, type DaemonLifecycleStatus } from '$lib/desktop-bridge';
  import {
    clampMcpApprovalTimeoutSec,
    clampMcpDefaultSyncTimeoutSec,
    formatAllowedRootsText,
    parseAllowedRootsText,
  } from '$lib/harnesses-view';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import McpSettingsSection from '$lib/components/settings/McpSettingsSection.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  let daemonStatus = $state<DaemonLifecycleStatus | null>(null);
  let restartingDaemon = $state(false);
  let signingOut = $state(false);

  const daemonOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  function formatUptime(uptimeSec: number): string {
    const total = Math.max(0, Math.floor(uptimeSec));
    if (total < 60) return `${total}s`;
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    if (mins < 60) return `${mins}m ${secs}s`;
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    if (hours < 24) return `${hours}h ${remMins}m`;
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return `${days}d ${remHours}h`;
  }

  let name = $state('');
  let baseSystemPrompt = $state('');
  let maxAutonomousHops = $state(6);
  let codeSpawnPause = $state(8);
  let botAutonomousCycleLimit = $state(6);
  let autoVacuumMergedPullRequests = $state(true);
  let agentIdleVacuumHours = $state(24);
  let isolationGlobalEnabled = $state(true);
  let keepDaemonOnQuit = $state(true);
  let launchAtLogin = $state(false);
  let mcpAllowedRootsText = $state('');
  let mcpDefaultAutonomyPolicy = $state<CodeAutonomyPolicy>('code_default');
  let mcpAllowAutoPolicy = $state(false);
  let mcpApprovalTimeoutSec = $state(300);
  let mcpDefaultSyncTimeoutSec = $state(120);
  let syncedWorkspaceId: string | null = null;
  let savedFlashTimer: ReturnType<typeof setTimeout> | null = null;

  let saving = $state(false);
  let savedFlash = $state(false);
  let errorMsg = $state<string | null>(null);

  $effect(() => {
    const ws = workspaceStore.workspace;
    if (ws && ws.id !== syncedWorkspaceId) {
      syncedWorkspaceId = ws.id;
      name = ws.name;
      baseSystemPrompt = ws.baseSystemPrompt;
      maxAutonomousHops = ws.maxAutonomousHops;
      codeSpawnPause = ws.settings.codeSpawnPause ?? 8;
      botAutonomousCycleLimit = ws.settings.botAutonomousCycleLimit ?? 6;
      autoVacuumMergedPullRequests = ws.settings.autoVacuumMergedPullRequests ?? true;
      agentIdleVacuumHours = ws.settings.agentIdleVacuumHours ?? 24;
      isolationGlobalEnabled = ws.isolationGlobalEnabled;
      keepDaemonOnQuit = ws.settings.keepDaemonOnQuit;
      launchAtLogin = ws.settings.launchAtLogin;
      mcpAllowedRootsText = formatAllowedRootsText(ws.settings.mcpAllowedRoots);
      mcpAllowAutoPolicy = ws.settings.mcpAllowAutoPolicy ?? false;
      mcpDefaultAutonomyPolicy = mcpAllowAutoPolicy
        ? (ws.settings.mcpDefaultAutonomyPolicy ?? 'code_default')
        : 'code_default';
      mcpApprovalTimeoutSec = ws.settings.mcpApprovalTimeoutSec ?? 300;
      mcpDefaultSyncTimeoutSec = ws.settings.mcpDefaultSyncTimeoutSec ?? 120;
    }
  });

  $effect(() => {
    if (uiStore.settingsFocusSection !== 'mcp' || typeof document === 'undefined') return;
    const section = document.getElementById('settings-mcp');
    if (section) {
      const reducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      section.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
    }
    uiStore.settingsFocusSection = null;
  });

  $effect(() => {
    if (desktopBridge.canManageDesktopLifecycle) {
      void desktopBridge
        .getDaemonStatus()
        .then((st) => {
          daemonStatus = st;
        })
        .catch(() => {});
    }
    return () => {
      if (savedFlashTimer) {
        clearTimeout(savedFlashTimer);
        savedFlashTimer = null;
      }
    };
  });

  async function handleSave(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    saving = true;
    errorMsg = null;
    savedFlash = false;
    try {
      await workspaceStore.updateWorkspace({
        name: name.trim() || undefined,
        baseSystemPrompt,
        maxAutonomousHops: Math.min(Math.max(Math.round(maxAutonomousHops) || 6, 1), 50),
        isolationGlobalEnabled,
        settings: {
          ...(desktopBridge.canManageDesktopLifecycle
            ? {
                keepDaemonOnQuit,
                launchAtLogin,
              }
            : {}),
          codeSpawnPause: clampCodeSpawnPause(codeSpawnPause),
          botAutonomousCycleLimit: clampBotAutonomousCycleLimit(botAutonomousCycleLimit),
          autoVacuumMergedPullRequests,
          agentIdleVacuumHours: clampAgentIdleVacuumHours(agentIdleVacuumHours),
          mcpAllowedRoots: parseAllowedRootsText(mcpAllowedRootsText),
          mcpDefaultAutonomyPolicy: mcpAllowAutoPolicy ? mcpDefaultAutonomyPolicy : 'code_default',
          mcpAllowAutoPolicy,
          mcpApprovalTimeoutSec: clampMcpApprovalTimeoutSec(mcpApprovalTimeoutSec),
          mcpDefaultSyncTimeoutSec: clampMcpDefaultSyncTimeoutSec(mcpDefaultSyncTimeoutSec),
        },
      });
      if (desktopBridge.canManageDesktopLifecycle) {
        await desktopBridge.setLaunchAtLogin(launchAtLogin).catch(() => {});
      }
      savedFlash = true;
      if (savedFlashTimer) clearTimeout(savedFlashTimer);
      savedFlashTimer = setTimeout(() => {
        savedFlash = false;
        savedFlashTimer = null;
      }, 2000);
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to save Workspace settings';
    } finally {
      saving = false;
    }
  }

  async function handleRestartDaemon(): Promise<void> {
    if (!desktopBridge.canManageDesktopLifecycle) return;
    restartingDaemon = true;
    errorMsg = null;
    try {
      daemonStatus = await desktopBridge.restartDaemon();
      if (daemonStatus?.online) {
        await workspaceStore.hydrate();
        void workspaceStore.ensureModelsProbed();
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to restart daemon';
    } finally {
      restartingDaemon = false;
    }
  }

  async function handleSignOut(): Promise<void> {
    if (signingOut) return;
    signingOut = true;
    errorMsg = null;
    try {
      await daemonClient.logoutAuthSession();
    } catch {
      // Proceed to local lock state even if the cookie session is already invalid
    } finally {
      daemonClient.disconnectWs();
      workspaceStore.clearForLock();
      uiStore.connectionState = 'locked';
      signingOut = false;
    }
  }
</script>

<div class="flex min-h-0 flex-1 flex-col">
  <header class="flex shrink-0 items-center justify-between px-6 pt-5 pb-3">
    <h2 id="settings-modal-title" class="text-[18px] font-semibold tracking-tight">
      Workspace Settings
    </h2>
    <div class="flex items-center gap-2">
      {#if savedFlash}
        <Badge tone="ok">
          <Check class="h-3 w-3" />
          Saved
        </Badge>
      {/if}
      <button
        type="button"
        onclick={() => uiStore.closeWorkbenchModal()}
        aria-label="Close"
        class="btn btn-ghost btn-sm btn-circle text-base-content/55 hover:text-base-content"
      >
        <X class="h-4 w-4" />
      </button>
    </div>
  </header>

  <div class="min-h-0 flex-1 overflow-y-auto px-6 py-4">
    <form class="mx-auto max-w-2xl space-y-5" onsubmit={handleSave}>
      {#if errorMsg}
        <div class="alert alert-error alert-soft rounded-2xl py-2.5 text-[12px]">
          <span>{errorMsg}</span>
        </div>
      {/if}

      <div
        class="floating-panel space-y-4 rounded-2xl border border-base-content/8 bg-base-200/85 p-5"
      >
        <div>
          <label class="block text-[12px] font-medium text-base-content/80" for="settings-ws-name">
            Workspace Name
          </label>
          <input
            id="settings-ws-name"
            type="text"
            bind:value={name}
            class="input input-sm mt-1.5 h-10 w-full rounded-xl bg-base-100 text-[13px]"
          />
        </div>

        {#if workspaceStore.workspace}
          <div>
            <span class="block text-[12px] font-medium text-base-content/80">Workspace Root</span>
            <div
              class="font-mono-tabular mt-1.5 rounded-xl bg-base-100/60 px-3.5 py-2.5 text-[12px] text-base-content/55"
            >
              {workspaceStore.workspace.rootPath}
            </div>
          </div>
        {/if}

        <div>
          <label
            class="block text-[12px] font-medium text-base-content/80"
            for="settings-base-prompt"
          >
            App Base Prompt
          </label>
          <p class="mt-0.5 text-[11px] text-base-content/50">
            Shared baseline instructions layered beneath every Bot's individual instructions.
          </p>
          <textarea
            id="settings-base-prompt"
            rows="5"
            bind:value={baseSystemPrompt}
            class="textarea mt-2 w-full resize-y rounded-2xl bg-base-100 text-[12px] leading-relaxed"
          ></textarea>
        </div>

        <div>
          <label class="block text-[12px] font-medium text-base-content/80" for="settings-max-hops">
            Autonomous Hop Limit (Loop Guard)
          </label>
          <p class="mt-0.5 text-[11px] text-base-content/50">
            Maximum bot-to-bot mentions or delegations per trace before pausing for human Continue.
          </p>
          <input
            id="settings-max-hops"
            type="number"
            min="1"
            max="50"
            bind:value={maxAutonomousHops}
            class="input input-sm font-mono-tabular mt-1.5 h-9 w-28 rounded-xl bg-base-100 text-[13px]"
          />
        </div>

        <div>
          <label
            class="block text-[12px] font-medium text-base-content/80"
            for="settings-code-spawn-pause"
          >
            Agent spawn pause
          </label>
          <p class="mt-0.5 text-[11px] text-base-content/50">
            Pause autonomous child spawning or full-auto Bot dispatches after this many unattended
            sessions.
          </p>
          <input
            id="settings-code-spawn-pause"
            type="number"
            min="1"
            max="100"
            bind:value={codeSpawnPause}
            class="input input-sm font-mono-tabular mt-1.5 h-9 w-28 rounded-xl bg-base-100 text-[13px]"
          />
        </div>

        <div>
          <label
            class="block text-[12px] font-medium text-base-content/80"
            for="settings-bot-cycle-limit"
          >
            Bot Autonomous Cycle Limit
          </label>
          <p class="mt-0.5 text-[11px] text-base-content/50">
            Maximum unattended auto-wake cycles per Bot conversation before pausing for human
            Continue or Dismiss.
          </p>
          <input
            id="settings-bot-cycle-limit"
            type="number"
            min="1"
            max="50"
            bind:value={botAutonomousCycleLimit}
            class="input input-sm font-mono-tabular mt-1.5 h-9 w-28 rounded-xl bg-base-100 text-[13px]"
          />
        </div>

        <div>
          <label
            class="block text-[12px] font-medium text-base-content/80"
            for="settings-agent-idle-vacuum-hours"
          >
            Agent idle vacuum (hours)
          </label>
          <p class="mt-0.5 text-[11px] text-base-content/50">
            Automatically archive idle, clean Agents and reclaim managed Worktrees after this many
            hours of inactivity (0 disables).
          </p>
          <input
            id="settings-agent-idle-vacuum-hours"
            type="number"
            min="0"
            max="720"
            bind:value={agentIdleVacuumHours}
            class="input input-sm font-mono-tabular mt-1.5 h-9 w-28 rounded-xl bg-base-100 text-[13px]"
          />
        </div>

        <label class="flex cursor-pointer items-center justify-between gap-4 pt-1 text-[13px]">
          <span>
            <span class="block text-[12px] font-medium text-base-content/80">
              Auto-vacuum merged &amp; closed Pull Requests
            </span>
            <span class="block text-[11px] text-base-content/50">
              Automatically archive idle, clean Agents once all of their bound Pull Requests are
              merged or closed.
            </span>
          </span>
          <input
            type="checkbox"
            class="toggle toggle-primary toggle-sm"
            bind:checked={autoVacuumMergedPullRequests}
          />
        </label>
      </div>

      <div
        class="floating-panel space-y-3 rounded-2xl border border-base-content/8 bg-base-200/85 p-5"
      >
        <label class="flex cursor-pointer items-center justify-between gap-4 text-[13px]">
          <span>
            <span class="block font-medium text-base-content">OS Execution Isolation</span>
            <span class="block text-[11px] text-base-content/55">
              Wrap Bot subprocesses with macOS Seatbelt sandbox by default.
            </span>
          </span>
          <input
            type="checkbox"
            class="toggle toggle-primary toggle-sm"
            bind:checked={isolationGlobalEnabled}
          />
        </label>

        {#if desktopBridge.canManageDesktopLifecycle}
          <div class="h-px bg-base-content/6"></div>

          <label class="flex cursor-pointer items-center justify-between gap-4 text-[13px]">
            <span>
              <span class="block font-medium text-base-content">Keep daemon running on quit</span>
              <span class="block text-[11px] text-base-content/55">
                Leave background Sessions and Approvals active when closing the window.
              </span>
            </span>
            <input
              type="checkbox"
              class="toggle toggle-primary toggle-sm"
              bind:checked={keepDaemonOnQuit}
            />
          </label>

          <div class="h-px bg-base-content/6"></div>

          <label class="flex cursor-pointer items-center justify-between gap-4 text-[13px]">
            <span>
              <span class="block font-medium text-base-content">Start Singularity at login</span>
              <span class="block text-[11px] text-base-content/55">
                Launch the Singularity desktop app automatically on macOS login.
              </span>
            </span>
            <input
              type="checkbox"
              class="toggle toggle-primary toggle-sm"
              bind:checked={launchAtLogin}
            />
          </label>
        {/if}
      </div>

      <McpSettingsSection
        bind:allowedRootsText={mcpAllowedRootsText}
        bind:mcpDefaultAutonomyPolicy
        bind:mcpAllowAutoPolicy
        bind:mcpApprovalTimeoutSec
        bind:mcpDefaultSyncTimeoutSec
      />

      <div class="flex justify-end">
        <Button type="submit" variant="primary" size="md" disabled={saving}>
          {saving ? 'Saving...' : 'Save Settings'}
        </Button>
      </div>

      {#if desktopBridge.canManageDesktopLifecycle && daemonStatus}
        <div
          class="floating-panel space-y-3 rounded-2xl border border-base-content/8 bg-base-200/85 p-5"
        >
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div class="flex items-center gap-2 text-[13px] font-semibold text-base-content">
                <span>Local Daemon Lifecycle</span>
                <Badge tone={daemonStatus.online ? 'ok' : 'err'}>
                  {daemonStatus.online ? daemonStatus.mode : 'offline'}
                </Badge>
              </div>
              <p class="font-mono-tabular mt-0.5 text-[11px] text-base-content/55">
                127.0.0.1:{daemonStatus.port}{daemonStatus.pid ? ` · PID ${daemonStatus.pid}` : ''}
              </p>
            </div>
            <div class="flex items-center gap-2">
              <Button
                variant="secondary"
                size="xs"
                disabled={restartingDaemon}
                onclick={handleRestartDaemon}
              >
                <RotateCw class="h-3 w-3 {restartingDaemon ? 'animate-spin' : ''}" />
                Restart Daemon
              </Button>
              <Button
                variant="danger"
                size="xs"
                onclick={() => void desktopBridge.quitApp({ keepDaemonOnQuit })}
              >
                <Power class="h-3 w-3" />
                Quit Singularity
              </Button>
            </div>
          </div>
          {#if daemonStatus.lastError}
            <p class="font-mono-tabular text-[11px] text-error">{daemonStatus.lastError}</p>
          {/if}
        </div>
      {:else if !desktopBridge.canManageDesktopLifecycle}
        <div
          class="floating-panel space-y-3 rounded-2xl border border-base-content/8 bg-base-200/85 p-5"
          data-testid="daemon-connection-card"
        >
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="min-w-0">
              <div class="flex items-center gap-2 text-[13px] font-semibold text-base-content">
                <span>Daemon Connection</span>
                <Badge tone="ok">Online</Badge>
              </div>
              <p
                class="font-mono-tabular mt-1 truncate text-[11px] text-base-content/55 select-text"
              >
                {daemonOrigin}{#if workspaceStore.health?.version}
                  · v{workspaceStore.health.version}{/if}{#if workspaceStore.health !== null}
                  · Uptime {formatUptime(workspaceStore.health.uptimeSec)}{/if}
              </p>
            </div>
            {#if workspaceStore.authStatus?.mode === 'cookie'}
              <Button
                variant="secondary"
                size="xs"
                disabled={signingOut}
                onclick={handleSignOut}
                data-testid="settings-sign-out"
              >
                <LogOut class="h-3 w-3" />
                {signingOut ? 'Signing Out...' : 'Sign Out'}
              </Button>
            {/if}
          </div>
        </div>
      {/if}
    </form>
  </div>
</div>
