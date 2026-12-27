import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, nativeImage, nativeTheme, shell } from 'electron';
import {
  DaemonLifecycleManager,
  defaultDaemonEntryCandidates,
  resolveDaemonPort,
} from './daemon-lifecycle';
import { SingularityTray } from './tray';
import type { TrayAction, TrayStateSnapshot } from './tray-model';

const APP_NAME = 'Singularity';

if (process.platform === 'darwin') {
  app.setName(APP_NAME);
}

let mainWindow: BrowserWindow | null = null;
let tray: SingularityTray | null = null;
let daemonManager: DaemonLifecycleManager | null = null;
let isQuitting = false;
let healthPollTimer: ReturnType<typeof setInterval> | null = null;

function readLocalDaemonConfig(): {
  url: string;
  token: string | null;
  defaultWorkspacePath: string;
} {
  const port = resolveDaemonPort();
  const internalRoot =
    process.env.SINGULARITY_HOME ?? path.join(os.homedir(), '.singularity');
  const tokenPath = path.join(internalRoot, 'daemon.token');

  let token: string | null = null;
  try {
    if (fs.existsSync(tokenPath)) {
      token = fs.readFileSync(tokenPath, 'utf8').trim() || null;
    }
  } catch {
    token = null;
  }

  return {
    url: `http://127.0.0.1:${port}`,
    token,
    defaultWorkspacePath: path.join(os.homedir(), 'Singularity'),
  };
}

function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

async function resolveAuthoritativeWorkspaceRoot(): Promise<string | null> {
  const cfg = readLocalDaemonConfig();
  if (!cfg.token) return null;
  try {
    const res = await fetch(`${cfg.url}/api/v1/workspace`, {
      headers: { Authorization: `Bearer ${cfg.token}` },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { workspace?: { rootPath?: unknown } };
    return typeof data.workspace?.rootPath === 'string' ? data.workspace.rootPath : null;
  } catch {
    return null;
  }
}

async function resolveSafeWorkspaceRevealTarget(relativePath: string): Promise<string | null> {
  if (!relativePath || relativePath.includes('\0')) return null;
  const workspaceRoot = await resolveAuthoritativeWorkspaceRoot();
  if (!workspaceRoot) return null;
  try {
    const canonicalRoot = fs.realpathSync(workspaceRoot);
    const candidate = path.resolve(canonicalRoot, relativePath);
    const canonicalTarget = fs.realpathSync(candidate);
    if (
      canonicalTarget !== canonicalRoot &&
      !canonicalTarget.startsWith(canonicalRoot + path.sep)
    ) {
      return null;
    }
    return canonicalTarget;
  } catch {
    return null;
  }
}

function isAllowedRendererNavigation(targetUrl: string): boolean {
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    try {
      return new URL(targetUrl).origin === new URL(devUrl).origin;
    } catch {
      return false;
    }
  }
  return targetUrl.startsWith('file://');
}

function showMainWindow(): BrowserWindow {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return createWindow();
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
  tray?.update({ windowVisible: true });
  return mainWindow;
}

function hideMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide();
    tray?.update({ windowVisible: false });
  }
}

function dispatchTrayAction(action: TrayAction): void {
  switch (action.type) {
    case 'show_window':
      showMainWindow();
      break;
    case 'hide_window':
      hideMainWindow();
      break;
    case 'navigate': {
      const win = showMainWindow();
      win.webContents.send('singularity:tray-action', action);
      break;
    }
    case 'stop_all': {
      const win = showMainWindow();
      win.webContents.send('singularity:tray-action', action);
      break;
    }
    case 'restart_daemon': {
      if (daemonManager) {
        tray?.update({ daemonOnline: false, daemonMode: 'starting' });
        void daemonManager.restart().then((status) => {
          tray?.update({
            daemonOnline: status.online,
            daemonMode: status.mode,
          });
        });
      }
      break;
    }
    case 'quit':
      isQuitting = true;
      app.quit();
      break;
  }
}

function resolveBundledIcon(filename: string): string | undefined {
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
  const candidates = [
    ...(resourcesPath ? [path.join(resourcesPath, filename)] : []),
    path.resolve(__dirname, '../../build', filename),
    path.resolve(process.cwd(), 'build', filename),
    path.resolve(process.cwd(), 'apps/desktop/build', filename),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

function resolveAppIconPath(): string | undefined {
  return resolveBundledIcon('icon.png');
}

function resolveTitleBarIconPath(): string | undefined {
  return resolveBundledIcon('titlebar.png') ?? resolveAppIconPath();
}

function createWindow(): BrowserWindow {
  const isMac = process.platform === 'darwin';
  const iconPath = resolveTitleBarIconPath();
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 620,
    show: false,
    title: 'Singularity',
    ...(iconPath ? { icon: iconPath } : {}),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0c0d11' : '#f9fafc',
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 22, y: 22 },
        }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow = win;

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedRendererNavigation(url)) {
      event.preventDefault();
      if (isSafeExternalUrl(url)) {
        void shell.openExternal(url);
      }
    }
  });

  win.on('ready-to-show', () => {
    win.show();
    tray?.update({ windowVisible: true });
  });

  win.on('show', () => {
    tray?.update({ windowVisible: true });
  });

  win.on('hide', () => {
    tray?.update({ windowVisible: false });
  });

  // Close-to-tray: keep Routines & Services running in the headless daemon
  win.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
      tray?.update({ windowVisible: false });
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  return win;
}

function sanitizeTrayPatch(raw: unknown): Partial<TrayStateSnapshot> {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  const patch: Partial<TrayStateSnapshot> = {};

  if (typeof obj.daemonOnline === 'boolean') patch.daemonOnline = obj.daemonOnline;
  if (typeof obj.pendingApprovals === 'number') {
    patch.pendingApprovals = Math.max(0, Math.floor(obj.pendingApprovals));
  }
  if (typeof obj.enabledRoutines === 'number') {
    patch.enabledRoutines = Math.max(0, Math.floor(obj.enabledRoutines));
  }
  if (typeof obj.totalRoutines === 'number') {
    patch.totalRoutines = Math.max(0, Math.floor(obj.totalRoutines));
  }
  if (typeof obj.runningServices === 'number') {
    patch.runningServices = Math.max(0, Math.floor(obj.runningServices));
  }
  if (typeof obj.crashedServices === 'number') {
    patch.crashedServices = Math.max(0, Math.floor(obj.crashedServices));
  }
  if (typeof obj.totalServices === 'number') {
    patch.totalServices = Math.max(0, Math.floor(obj.totalServices));
  }
  if (typeof obj.keepDaemonOnQuit === 'boolean') {
    patch.keepDaemonOnQuit = obj.keepDaemonOnQuit;
    daemonManager?.setKeepDaemonOnQuit(obj.keepDaemonOnQuit);
  }
  if (Array.isArray(obj.services)) {
    patch.services = obj.services
      .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
      .slice(0, 12)
      .map((s) => ({
        id: String(s.id ?? ''),
        name: String(s.name ?? 'Service'),
        runtimeStatus:
          s.runtimeStatus === 'running' ||
          s.runtimeStatus === 'starting' ||
          s.runtimeStatus === 'crashed'
            ? s.runtimeStatus
            : 'stopped',
        assignedPort: typeof s.assignedPort === 'number' ? s.assignedPort : null,
      }));
  }

  return patch;
}

app.whenReady().then(async () => {
  const iconPath = resolveAppIconPath();
  if (process.platform === 'darwin' && iconPath && app.dock) {
    const dockIcon = nativeImage.createFromPath(iconPath);
    if (!dockIcon.isEmpty()) {
      app.dock.setIcon(dockIcon);
    }
  }

  const port = resolveDaemonPort();
  daemonManager = new DaemonLifecycleManager({
    port,
    daemonEntryCandidates: defaultDaemonEntryCandidates(__dirname),
  });

  tray = new SingularityTray(port, dispatchTrayAction);
  tray.init();

  ipcMain.handle('singularity:get-daemon-config', () => readLocalDaemonConfig());
  ipcMain.handle('singularity:get-daemon-status', async () => {
    if (!daemonManager) {
      return {
        online: false,
        mode: 'offline',
        port,
        url: `http://127.0.0.1:${port}`,
        pid: null,
        keepDaemonOnQuit: true,
        lastError: null,
      };
    }
    await daemonManager.checkHealth();
    const status = daemonManager.getStatus();
    tray?.update({ daemonOnline: status.online, daemonMode: status.mode });
    return status;
  });
  ipcMain.handle('singularity:restart-daemon', async () => {
    if (!daemonManager) {
      throw new Error('Daemon manager not initialized');
    }
    tray?.update({ daemonOnline: false, daemonMode: 'starting' });
    const status = await daemonManager.restart();
    tray?.update({ daemonOnline: status.online, daemonMode: status.mode });
    return status;
  });
  ipcMain.handle('singularity:update-tray-state', (_event, rawPatch: unknown) => {
    const patch = sanitizeTrayPatch(rawPatch);
    tray?.update(patch);
  });
  ipcMain.handle('singularity:set-launch-at-login', (_event, enabled: unknown) => {
    const next = Boolean(enabled);
    try {
      app.setLoginItemSettings({ openAtLogin: next });
      return next;
    } catch {
      return false;
    }
  });
  ipcMain.handle('singularity:quit-app', (_event, opts?: { keepDaemonOnQuit?: boolean }) => {
    if (typeof opts?.keepDaemonOnQuit === 'boolean') {
      daemonManager?.setKeepDaemonOnQuit(opts.keepDaemonOnQuit);
      tray?.update({ keepDaemonOnQuit: opts.keepDaemonOnQuit });
    }
    isQuitting = true;
    app.quit();
  });
  ipcMain.handle('singularity:select-directory', async () => {
    const focused = BrowserWindow.getFocusedWindow();
    const options: Electron.OpenDialogOptions = {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Choose Singularity Workspace Folder',
    };
    const result = focused
      ? await dialog.showOpenDialog(focused, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0] ?? null;
  });
  ipcMain.handle('singularity:open-external', async (_event, url: unknown) => {
    if (typeof url !== 'string' || !isSafeExternalUrl(url)) {
      return false;
    }
    await shell.openExternal(url);
    return true;
  });
  ipcMain.handle('singularity:reveal-workspace-path', async (_event, relativePath: unknown) => {
    if (typeof relativePath !== 'string') {
      return false;
    }
    const safeTarget = await resolveSafeWorkspaceRevealTarget(relativePath);
    if (!safeTarget) return false;
    shell.showItemInFolder(safeTarget);
    return true;
  });
  ipcMain.handle('singularity:open-attachment', async (_event, attachmentId: unknown, filename: unknown) => {
    if (typeof attachmentId !== 'string' || typeof filename !== 'string') {
      return false;
    }
    const config = readLocalDaemonConfig();
    if (!config.token) return false;
    const safeName = path.basename(filename).replace(/[^\w.\- ()[\]]+/g, '_') || 'attachment';
    const res = await fetch(`${config.url}/api/v1/attachments/${encodeURIComponent(attachmentId)}`, {
      headers: { Authorization: `Bearer ${config.token}` },
    });
    if (!res.ok) return false;
    const tempPath = path.join(os.tmpdir(), `singularity-attachment-${attachmentId}-${safeName}`);
    fs.writeFileSync(tempPath, Buffer.from(await res.arrayBuffer()));
    const opened = await shell.openPath(tempPath);
    return opened === '';
  });

  // Start or attach to local daemon before showing window
  const initialStatus = await daemonManager.ensureRunning();
  tray.update({
    daemonOnline: initialStatus.online,
    daemonMode: initialStatus.mode,
  });

  createWindow();

  // Periodic lightweight health sync for tray even while window is hidden
  healthPollTimer = setInterval(() => {
    if (!daemonManager) return;
    void daemonManager.checkHealth().then(() => {
      const st = daemonManager?.getStatus();
      if (st) {
        tray?.update({ daemonOnline: st.online, daemonMode: st.mode });
      }
    });
  }, 15_000);

  app.on('activate', () => {
    showMainWindow();
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  if (healthPollTimer) {
    clearInterval(healthPollTimer);
    healthPollTimer = null;
  }
  daemonManager?.handleAppQuit();
  tray?.destroy();
});

app.on('window-all-closed', () => {
  // Keep running in system tray unless explicit Quit was triggered
  if (isQuitting) {
    app.quit();
  }
});
