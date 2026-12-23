/** @file Vòng đời cửa sổ Electron và tiến trình con, gồm khởi động, thông báo đổi state và dọn kênh. */

import { app, BrowserWindow, ipcMain, session } from 'electron';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { parseClientConfig } from '../../../business/src/config/config.js';
import { ClientBridge } from './client-bridge.js';
import { bindDesktopIpc } from './desktop-ipc.js';
import { CHANNELS } from '../shared/desktop-api.js';

let bridge: ClientBridge;
let current: { contents: Electron.WebContents; url: string } | null = null;
let quitting = false;
let shutdownDone = false;
const DIAGNOSTIC_OUTPUT_BYTES = 64 * 1024;
const notifications = new Set<string>();
let notifyScheduled: NodeJS.Immediate | undefined;

/** @brief Tạo lại cửa sổ không tạo lại client C; main giữ registry/child qua renderer reload. */
function createWindow(): void {
  const devURL = process.env.ELECTRON_RENDERER_URL;
  if (devURL && new URL(devURL).origin !== 'http://127.0.0.1:5173') {
    throw new Error('Unexpected development renderer origin.');
  }

  const window = new BrowserWindow({
    title: 'Online Exam — Nhóm 4',
    width: 1120,
    height: 760,
    minWidth: 760,
    minHeight: 520,
    backgroundColor: '#f5f7fb',
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false
    }
  });

  let rendererUrl = pathToFileURL(join(__dirname, '../renderer/index.html')).href;
  if (devURL) {
    rendererUrl = new URL(devURL).href;
  }
  const contents = window.webContents;
  current = { contents, url: rendererUrl };
  window.once('closed', () => {
    if (current?.contents === contents) {
      current = null;
    }
  });

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());

  let load: Promise<void>;
  if (devURL) {
    load = window.loadURL(devURL);
  } else {
    load = window.loadFile(join(__dirname, '../renderer/index.html'));
  }
  void load.catch(() => {
    console.error('Failed to load the desktop shell.');
    app.quit();
  });
}

/** @brief Coalesce tín hiệu để nhiều frame cùng lượt không tạo hàng notification UI vô hạn. */
function notify(kind: 'status' | 'pending'): void {
  let channel: string = CHANNELS.statusChanged;
  if (kind === 'pending') {
    channel = CHANNELS.pendingChanged;
  }
  notifications.add(channel);
  if (notifyScheduled === undefined) {
    notifyScheduled = setImmediate(() => {
      notifyScheduled = undefined;
      for (const name of notifications) {
        if (current && !current.contents.isDestroyed()) {
          current.contents.send(name);
        }
      }
      notifications.clear();
    });
  }
}

/** @brief Chọn binary/config từ main; --client-config là tùy chọn launcher, không là input renderer. */
function startClient(): void {
  const root = resolve(app.getAppPath(), '../..');
  let binary = join(root, 'build/dev/bin/exam-client');
  let configPath = join(root, 'config/client.example.json');
  if (app.isPackaged) {
    binary = join(process.resourcesPath, 'bin/exam-client');
    configPath = join(process.resourcesPath, 'config/client.json');
  }
  const flag = process.argv.indexOf('--client-config');
  if (flag >= 0) {
    const value = process.argv[flag + 1];
    if (!value || value.startsWith('--')) {
      throw new Error('Missing client config');
    }
    configPath = resolve(value);
  }
  const config = parseClientConfig(readFileSync(configPath));
  bridge = new ClientBridge({ executable: binary, args: ['--config', configPath], config,
    onChanged: notify,
    // Chỉ metadata ClientC đã được drainDiagnostics kiểm; không relay raw stderr.
    onDiagnostic: (line) => {
      if (process.stdout.writableLength < DIAGNOSTIC_OUTPUT_BYTES) {
        console.info(line);
      }
    },
    onDomainEvent: (type, body) => {
      if (current && !current.contents.isDestroyed()) {
        current.contents.send(CHANNELS.domainChanged, { type, body });
      }
    },
  });
  bindDesktopIpc(ipcMain, bridge, () => current);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window) {
      if (window.isMinimized()) {
        window.restore();
      }
      window.focus();
    }
  });

  void app.whenReady().then(() => {
    const dev = Boolean(process.env.ELECTRON_RENDERER_URL);
    let inlineSources = '';
    let connectPolicy = "connect-src 'none'";
    if (dev) {
      inlineSources = " 'unsafe-inline'";
      connectPolicy = "connect-src 'self' ws://127.0.0.1:5173";
    }
    const policy = [
      "default-src 'self'",
      `script-src 'self'${inlineSources}`,
      `style-src 'self'${inlineSources}`,
      "img-src 'self' data:",
      "font-src 'self'",
      connectPolicy,
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'"
    ].join('; ');
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [policy] } });
    });
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    startClient();
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  }).catch(() => {
    console.error('Desktop startup failed. Check client binary and configuration.');
    app.quit();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', (event) => {
    if (!bridge || shutdownDone) {
      return;
    }
    event.preventDefault();
    if (quitting) {
      return;
    }
    quitting = true;
    void bridge.shutdown().then((clean) => {
      shutdownDone = true;
      if (clean) {
        app.quit();
      } else {
        app.exit(1);
      }
    });
  });
}
