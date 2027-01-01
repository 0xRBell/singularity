import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, nativeImage, nativeTheme, shell } from 'electron';
import {
  DaemonLifecycleManager,
  defaultDaemonEntryCandidates,
  resolveDaemonPort,
} from './daemon-lifecycle';
import { DaemonSyncClient } from './daemon-sync';
import {
  buildAttachmentTempPath,
  isAllowedWindowNavigation,
  isSafeAttachmentOpenPath,
  resolveAttachmentOpenFilename,
  resolveAuthoritativeWorkspaceRoot,
  resolveTargetWorkbenchUrl,
  seedWindowSessionCookie,
  type SeedWindowSessionCookieResult,
} from './shell-helpers';
import { SingularityTray } from './tray';
import type { TrayAction } from './tray-model';

const APP_NAME = 'Singularity';
const OFFLINE_HTML_PATH = path.join(__dirname, 'offline.html');

if (process.platform === 'darwin') {
  app.setName(APP_NAME);
}

let mainWindow: BrowserWindow | null = null;
let windowShowingOffline = false;
let workbenchLoaded = false;
let pendingTrayNavigateAction: Extract<TrayAction, { type: 'navigate' }> | null = null;
let tray: SingularityTray | null = null;
let daemonManager: DaemonLifecycleManager | null = null;
let daemonSync: DaemonSyncClient | null = null;
let activeDaemonPort = resolveDaemonPort();
let isQuitting = false;
let healthPollTimer: ReturnType<typeof setInterval> | null = null;

function readLocalDaemonToken(): string | null {
  const internalRoot = process.env.SINGULARITY_HOME ?? path.join(os.homedir(), '.singularity');
  const tokenPath = path.join(internalRoot, 'daemon.token');

  try {
    if (fs.existsSync(tokenPath)) {
      return fs.readFileSync(tokenPath, 'utf8').trim() || null;
    }
  } catch {
    return null;
  }
  return null;
}

function getDaemonBaseUrl(port = activeDaemonPort): string {
  return `http://127.0.0.1:${port}`;
}

function getTargetWorkbenchUrl(port = activeDaemonPort): string {
  return resolveTargetWorkbenchUrl(port, process.env.ELECTRON_RENDERER_URL, {
    packaged: app.isPackaged,
  });
}

function getTargetOrigin(port = activeDaemonPort): string {
  return new URL(getTargetWorkbenchUrl(port)).origin;
}

function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

async function resolveSafeWorkspaceRevealTarget(relativePath: string): Promise<string | null> {
  if (!relativePath || relativePath.includes('\0')) return null;
  const workspaceRoot = await resolveAuthoritativeWorkspaceRoot({
    daemonUrl: getDaemonBaseUrl(),
    token: readLocalDaemonToken(),
  });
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

async function seedCookieForWindow(
  win: BrowserWindow,
  port = activeDaemonPort,
): Promise<SeedWindowSessionCookieResult> {
  const token = readLocalDaemonToken();
  if (!token) {
    return {
      ok: false,
      error: 'Local daemon token not found (~/.singularity/daemon.token).',
    };
  }

  return seedWindowSessionCookie({
    daemonUrl: getDaemonBaseUrl(port),
    targetOrigin: getTargetOrigin(port),
    token,
    setCookie: (details) => win.webContents.session.cookies.set(details),
  });
}

async function loadOfflinePage(win: BrowserWindow, errorMessage?: string | null): Promise<void> {
  if (win.isDestroyed()) return;
  windowShowingOffline = true;
  workbenchLoaded = false;
  try {
    await win.loadFile(
      OFFLINE_HTML_PATH,
      errorMessage ? { query: { error: errorMessage } } : undefined,
    );
  } catch {
    // Ignore secondary load failures if window closed mid-load
  }
}

async function loadWorkbenchInWindow(
  win: BrowserWindow,
  port = activeDaemonPort,
): Promise<{ ok: boolean; error?: string }> {
  if (win.isDestroyed()) return { ok: false, error: 'Main window was closed.' };

  workbenchLoaded = false;
  const seeded = await seedCookieForWindow(win, port);
  if (!seeded.ok) {
    const error = seeded.error ?? 'Failed to authenticate with local daemon.';
    await loadOfflinePage(win, error);
    return { ok: false, error };
  }

  windowShowingOffline = false;
  try {
    await win.loadURL(getTargetWorkbenchUrl(port));
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to load Singularity workbench.';
    await loadOfflinePage(win, message);
    return { ok: false, error: message };
  }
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
      if (workbenchLoaded && !windowShowingOffline && !win.webContents.isLoadingMainFrame()) {
        win.webContents.send('singularity:tray-action', action);
      } else {
        pendingTrayNavigateAction = action;
      }
      break;
    }
    case 'stop_all': {
      void daemonSync?.stopAll();
      break;
    }
    case 'restart_daemon': {
      if (daemonManager) {
        tray?.update({ daemonOnline: false, daemonMode: 'starting' });
        void daemonManager.restart().then(async (status) => {
          tray?.update({
            daemonOnline: status.online,
            daemonMode: status.mode,
          });
          if (status.online) {
            void daemonSync?.refreshNow();
            if (mainWindow && !mainWindow.isDestroyed()) {
              if (windowShowingOffline) {
                await loadWorkbenchInWindow(mainWindow);
              } else {
                await seedCookieForWindow(mainWindow);
              }
            }
          }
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

  const blockDisallowedNavigation = (event: Electron.Event, url: string): boolean => {
    if (isAllowedWindowNavigation(url, getTargetOrigin(), OFFLINE_HTML_PATH)) {
      return false;
    }
    event.preventDefault();
    return true;
  };

  win.webContents.on('will-navigate', (event, url) => {
    if (blockDisallowedNavigation(event, url) && isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
  });

  win.webContents.on('will-redirect', (event, url) => {
    blockDisallowedNavigation(event, url);
  });

  win.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      if (validatedURL.startsWith('file://')) return;
      const reason = errorDescription
        ? `Could not load Singularity workbench (${errorDescription}).`
        : 'Could not load Singularity workbench.';
      void loadOfflinePage(win, reason);
    },
  );

  win.webContents.on('did-finish-load', () => {
    if (win.isDestroyed()) return;
    const currentUrl = win.webContents.getURL();
    if (!windowShowingOffline && currentUrl && !currentUrl.startsWith('file://')) {
      workbenchLoaded = true;
      if (pendingTrayNavigateAction) {
        const queued = pendingTrayNavigateAction;
        pendingTrayNavigateAction = null;
        win.webContents.send('singularity:tray-action', queued);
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
      windowShowingOffline = false;
      workbenchLoaded = false;
    }
  });

  const status = daemonManager?.getStatus();
  if (status?.online) {
    void loadWorkbenchInWindow(win);
  } else {
    void loadOfflinePage(win, status?.lastError ?? 'Local daemon is offline.');
  }

  return win;
}

app.whenReady().then(async () => {
  const iconPath = resolveAppIconPath();
  if (process.platform === 'darwin' && iconPath && app.dock) {
    const dockIcon = nativeImage.createFromPath(iconPath);
    if (!dockIcon.isEmpty()) {
      app.dock.setIcon(dockIcon);
    }
  }

  activeDaemonPort = resolveDaemonPort();
  daemonManager = new DaemonLifecycleManager({
    port: activeDaemonPort,
    daemonEntryCandidates: defaultDaemonEntryCandidates(__dirname),
  });

  tray = new SingularityTray(activeDaemonPort, dispatchTrayAction);
  tray.init();

  daemonSync = new DaemonSyncClient({
    baseUrl: getDaemonBaseUrl(activeDaemonPort),
    readToken: readLocalDaemonToken,
    onStateChange: (patch) => {
      tray?.update(patch);
    },
    onKeepDaemonOnQuitChange: (keep) => {
      daemonManager?.setKeepDaemonOnQuit(keep);
    },
    onAuthRotated: () => {
      const win = mainWindow;
      if (!win || win.isDestroyed()) return;
      if (windowShowingOffline) {
        void loadWorkbenchInWindow(win);
      } else {
        void seedCookieForWindow(win).then((res) => {
          if (res.ok && !win.isDestroyed()) {
            win.webContents.reload();
          }
        });
      }
    },
  });

  ipcMain.handle('singularity:get-daemon-status', async () => {
    if (!daemonManager) {
      return {
        online: false,
        mode: 'offline',
        port: activeDaemonPort,
        url: getDaemonBaseUrl(activeDaemonPort),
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
    if (status.online) {
      void daemonSync?.refreshNow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (windowShowingOffline) {
          await loadWorkbenchInWindow(mainWindow);
        } else {
          await seedCookieForWindow(mainWindow);
        }
      }
    }
    return status;
  });

  ipcMain.handle('singularity:retry-load-workbench', async () => {
    if (!daemonManager) {
      throw new Error('Daemon manager not initialized');
    }
    tray?.update({ daemonOnline: false, daemonMode: 'starting' });
    const alreadyHealthy = await daemonManager.checkHealth();
    const status = alreadyHealthy ? daemonManager.getStatus() : await daemonManager.restart();
    tray?.update({ daemonOnline: status.online, daemonMode: status.mode });
    if (status.online) {
      void daemonSync?.refreshNow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        const loaded = await loadWorkbenchInWindow(mainWindow);
        if (!loaded.ok) {
          return {
            ...status,
            online: false,
            mode: 'error',
            lastError: loaded.error ?? status.lastError,
          };
        }
      }
    }
    return status;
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

  ipcMain.handle(
    'singularity:open-attachment',
    async (_event, attachmentId: unknown, filename: unknown) => {
      if (
        typeof attachmentId !== 'string' ||
        typeof filename !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(attachmentId)
      ) {
        return false;
      }
      const token = readLocalDaemonToken();
      if (!token) return false;
      const res = await fetch(
        `${getDaemonBaseUrl()}/api/v1/attachments/${encodeURIComponent(attachmentId)}`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      if (!res.ok) return false;
      const safeName = resolveAttachmentOpenFilename(
        filename,
        res.headers.get('content-disposition'),
      );
      const tempPath = buildAttachmentTempPath(attachmentId, safeName);
      fs.writeFileSync(tempPath, Buffer.from(await res.arrayBuffer()));
      if (!isSafeAttachmentOpenPath(tempPath)) {
        shell.showItemInFolder(tempPath);
        return true;
      }
      const opened = await shell.openPath(tempPath);
      return opened === '';
    },
  );

  // Start or attach to local daemon before creating the window
  const initialStatus = await daemonManager.ensureRunning();
  tray.update({
    daemonOnline: initialStatus.online,
    daemonMode: initialStatus.mode,
  });

  // Start direct main-process tray synchronization regardless of window state
  daemonSync.start();

  createWindow();

  // Periodic lightweight health sync for daemon mode (managed/external/offline)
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
  daemonSync?.stop();
  daemonManager?.handleAppQuit();
  tray?.destroy();
});

app.on('window-all-closed', () => {
  // Keep running in system tray unless explicit Quit was triggered
  if (isQuitting) {
    app.quit();
  }
});
