import type { WsEventEnvelope } from '@singularity/contracts';
import { daemonClient } from '../api/client';
import type {
  CreateServiceInput,
  ServiceDetailResponse,
  ServiceLogEntry,
  ServiceManifest,
  ServiceRecord,
  UpdateServiceInput,
} from '../api/types';
import {
  applyServiceWsEvent,
  mergeServiceLogTail,
  upsertServiceInList,
} from './automation-events';

class ServicesStore {
  services = $state<ServiceRecord[]>([]);
  manifestsByService = $state<Record<string, ServiceManifest | null>>({});
  logsByService = $state<Record<string, ServiceLogEntry[]>>({});
  busyIds = $state<Record<string, boolean>>({});
  loading = $state(false);
  hydratedOnce = $state(false);
  error = $state<string | null>(null);

  private activeSubscriptions = new Set<string>();

  runningCount = $derived(this.services.filter((s) => s.runtimeStatus === 'running').length);
  crashedCount = $derived(this.services.filter((s) => s.runtimeStatus === 'crashed').length);
  startingCount = $derived(this.services.filter((s) => s.runtimeStatus === 'starting').length);

  async hydrate(): Promise<void> {
    this.loading = true;
    this.error = null;
    try {
      this.services = await daemonClient.listServices().catch(() => [] as ServiceRecord[]);
      this.hydratedOnce = true;
    } catch (err) {
      this.error = err instanceof Error ? err.message : 'Failed to load Services';
    } finally {
      this.loading = false;
    }
  }

  async loadDetail(id: string): Promise<ServiceDetailResponse> {
    const detail = await daemonClient.getServiceDetail(id);
    this.services = upsertServiceInList(this.services, detail.service);
    this.manifestsByService = { ...this.manifestsByService, [id]: detail.manifest };
    return detail;
  }

  async loadLogs(id: string, tail = 200): Promise<ServiceLogEntry[]> {
    const res = await daemonClient.getServiceLogs(id, tail);
    const merged = mergeServiceLogTail(this.logsByService[id] ?? [], res.entries);
    this.logsByService = { ...this.logsByService, [id]: merged };
    return merged;
  }

  subscribeLogs(serviceId: string): void {
    this.activeSubscriptions.add(serviceId);
    daemonClient.subscribeServiceLogs(serviceId);
  }

  unsubscribeLogs(serviceId: string): void {
    this.activeSubscriptions.delete(serviceId);
    daemonClient.unsubscribeServiceLogs(serviceId);
  }

  resubscribeActiveLogs(): void {
    for (const id of this.activeSubscriptions) {
      daemonClient.subscribeServiceLogs(id);
    }
  }

  clearLogs(serviceId: string): void {
    this.logsByService = { ...this.logsByService, [serviceId]: [] };
  }

  getLogs(serviceId: string): ServiceLogEntry[] {
    return this.logsByService[serviceId] ?? [];
  }

  getManifest(serviceId: string): ServiceManifest | null {
    return this.manifestsByService[serviceId] ?? null;
  }

  async createService(input: CreateServiceInput): Promise<ServiceDetailResponse> {
    const created = await daemonClient.createService(input);
    this.services = upsertServiceInList(this.services, created.service);
    this.manifestsByService = {
      ...this.manifestsByService,
      [created.service.id]: created.manifest,
    };
    return created;
  }

  async updateService(id: string, patch: UpdateServiceInput): Promise<ServiceDetailResponse> {
    const updated = await daemonClient.updateService(id, patch);
    this.services = upsertServiceInList(this.services, updated.service);
    this.manifestsByService = { ...this.manifestsByService, [id]: updated.manifest };
    return updated;
  }

  async deleteService(id: string): Promise<void> {
    this.unsubscribeLogs(id);
    await daemonClient.deleteService(id);
    this.services = this.services.filter((s) => s.id !== id);
    const nextManifests = { ...this.manifestsByService };
    delete nextManifests[id];
    this.manifestsByService = nextManifests;
    const nextLogs = { ...this.logsByService };
    delete nextLogs[id];
    this.logsByService = nextLogs;
  }

  private async runLifecycleOp(
    id: string,
    op: () => Promise<ServiceRecord>,
  ): Promise<ServiceRecord> {
    this.busyIds = { ...this.busyIds, [id]: true };
    try {
      const updated = await op();
      this.services = upsertServiceInList(this.services, updated);
      return updated;
    } finally {
      const next = { ...this.busyIds };
      delete next[id];
      this.busyIds = next;
    }
  }

  startService(id: string): Promise<ServiceRecord> {
    return this.runLifecycleOp(id, () => daemonClient.startService(id));
  }

  stopService(id: string): Promise<ServiceRecord> {
    return this.runLifecycleOp(id, () => daemonClient.stopService(id));
  }

  restartService(id: string): Promise<ServiceRecord> {
    return this.runLifecycleOp(id, () => daemonClient.restartService(id));
  }

  applyWsEvent(event: WsEventEnvelope): void {
    const next = applyServiceWsEvent(
      { services: this.services, logsByService: this.logsByService },
      event,
    );
    if (next.services !== this.services) {
      this.services = next.services;
    }
    if (next.logsByService !== this.logsByService) {
      this.logsByService = next.logsByService;
    }
  }
}

export const servicesStore = new ServicesStore();
