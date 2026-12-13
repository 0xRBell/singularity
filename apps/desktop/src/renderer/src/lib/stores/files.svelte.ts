import type { FileTreeEntry, ReadFileResponse } from '@singularity/contracts';
import { daemonClient } from '../api/client';

class FilesStore {
  rootPath = $state<string>('');
  entries = $state<FileTreeEntry[]>([]);
  loadingTree = $state(false);
  treeError = $state<string | null>(null);

  selectedPath = $state<string | null>(null);
  activeFile = $state<ReadFileResponse | null>(null);
  loadingFile = $state(false);
  savingFile = $state(false);
  fileError = $state<string | null>(null);

  async loadTree(path = ''): Promise<void> {
    this.loadingTree = true;
    this.treeError = null;
    try {
      const res = await daemonClient.listFileTree(path, 5);
      this.rootPath = res.rootPath;
      this.entries = res.entries;
    } catch (err) {
      this.treeError = err instanceof Error ? err.message : 'Failed to load Workspace files';
    } finally {
      this.loadingTree = false;
    }
  }

  async openFile(path: string): Promise<void> {
    this.selectedPath = path;
    this.loadingFile = true;
    this.fileError = null;
    try {
      this.activeFile = await daemonClient.readFile(path);
    } catch (err) {
      this.activeFile = null;
      this.fileError = err instanceof Error ? err.message : 'Failed to read file';
    } finally {
      this.loadingFile = false;
    }
  }

  async saveFile(path: string, content: string): Promise<void> {
    this.savingFile = true;
    this.fileError = null;
    try {
      const res = await daemonClient.writeFile({ path, content });
      if (this.activeFile && this.activeFile.path === path) {
        this.activeFile = {
          ...this.activeFile,
          content,
          size: res.size,
          modifiedAt: res.modifiedAt,
          truncated: false,
        };
      }
      await this.loadTree();
    } catch (err) {
      this.fileError = err instanceof Error ? err.message : 'Failed to save file';
      throw err;
    } finally {
      this.savingFile = false;
    }
  }

  clearSelection(): void {
    this.selectedPath = null;
    this.activeFile = null;
    this.fileError = null;
  }
}

export const filesStore = new FilesStore();
