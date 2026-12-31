<script lang="ts">
  import { uiStore } from '$lib/stores/ui.svelte';
  import RoutinesView from '$lib/components/automation/RoutinesView.svelte';
  import ServicesView from '$lib/components/automation/ServicesView.svelte';
  import PluginsView from '$lib/components/plugins/PluginsView.svelte';
  import ProvidersView from './ProvidersView.svelte';
  import SettingsView from './SettingsView.svelte';
  import UsageView from './UsageView.svelte';
  import WorkbenchModalShell from './WorkbenchModalShell.svelte';
</script>

{#if uiStore.workbenchModal === 'settings'}
  <WorkbenchModalShell labelledBy="settings-modal-title" maxWidthClass="max-w-3xl">
    <SettingsView />
  </WorkbenchModalShell>
{:else if uiStore.workbenchModal === 'routines'}
  <WorkbenchModalShell labelledBy="routines-modal-title" maxWidthClass="max-w-5xl">
    <RoutinesView />
  </WorkbenchModalShell>
{:else if uiStore.workbenchModal === 'providers'}
  <WorkbenchModalShell labelledBy="providers-modal-title" maxWidthClass="max-w-4xl">
    <ProvidersView />
  </WorkbenchModalShell>
{:else if uiStore.workbenchModal === 'plugins'}
  <WorkbenchModalShell labelledBy="plugins-modal-title" maxWidthClass="max-w-5xl">
    <PluginsView />
  </WorkbenchModalShell>
{:else if uiStore.workbenchModal === 'usage'}
  <WorkbenchModalShell labelledBy="usage-modal-title" maxWidthClass="max-w-5xl">
    <UsageView />
  </WorkbenchModalShell>
{:else if uiStore.workbenchModal === 'services'}
  <WorkbenchModalShell labelledBy="services-modal-title" maxWidthClass="max-w-5xl">
    <ServicesView />
  </WorkbenchModalShell>
{/if}
