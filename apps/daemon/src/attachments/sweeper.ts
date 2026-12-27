import fs from 'node:fs/promises';
import path from 'node:path';
import type { StorageProvider } from '@singularity/storage';

export class AttachmentSweeper {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly storage: StorageProvider,
    private readonly intervalMs = 60 * 60 * 1000,
  ) {}

  async sweep(nowIso = new Date().toISOString()): Promise<number> {
    const expired = await this.storage.repos.attachments.listExpiredStaged(nowIso);
    let removed = 0;
    for (const attachment of expired) {
      const workspace = await this.storage.repos.workspaces.getById(attachment.workspaceId);
      await this.storage.repos.attachments.deleteById(attachment.id);
      if (workspace?.rootPath) {
        const root = path.resolve(workspace.rootPath);
        const absFile = path.resolve(root, attachment.relativePath);
        const dir = path.dirname(absFile);
        if (dir.startsWith(`${root}${path.sep}`)) {
          await fs.rm(dir, { recursive: true, force: true });
        }
      }
      removed += 1;
    }
    return removed;
  }

  start(): void {
    void this.sweep().catch(() => undefined);
    this.timer = setInterval(() => {
      void this.sweep().catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
