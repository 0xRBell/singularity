<script lang="ts">
  import { uiStore } from '$lib/stores/ui.svelte';
  import RoutinesView from '$lib/components/automation/RoutinesView.svelte';
  import ProvidersView from './ProvidersView.svelte';
  import SettingsView from './SettingsView.svelte';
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
{/if}
