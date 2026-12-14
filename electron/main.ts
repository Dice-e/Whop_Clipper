import { app, BrowserWindow, shell } from 'electron';
import fs from 'fs';
import path from 'path';
import { closeDb } from '../server/db.ts';
import { startServer, type StartedServer } from '../server.ts';

let mainWindow: BrowserWindow | null = null;
let embeddedServer: StartedServer | null = null;

function isSafeExternalUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function configurePersistentDataDir(): string {
  app.setName('Whop Clipper');
  // Always store SQLite DB and settings.local.json in %APPDATA%\Whop Clipper
  // outside the portable .exe folder so rebuilding or replacing the app keeps all data.
  const externalDataDir =
    process.env.WHOP_CLIPPER_DATA_DIR?.trim() ||
    path.join(app.getPath('appData'), 'Whop Clipper');

  if (!fs.existsSync(externalDataDir)) {
    fs.mkdirSync(externalDataDir, { recursive: true });
  }

  app.setPath('userData', externalDataDir);
  process.env.WHOP_CLIPPER_DATA_DIR = externalDataDir;
  process.env.WHOP_CLIPPER_EMBEDDED = '1';

  if (!process.env.WHOP_CLIPPER_MEDIA_MODE) {
    process.env.WHOP_CLIPPER_MEDIA_MODE = 'local';
  }

  const fontDirCandidates = [
    process.env.WHOP_CLIPPER_FONTS_DIR?.trim() || '',
    process.resourcesPath ? path.join(process.resourcesPath, 'fonts') : '',
    path.join(app.getAppPath(), 'assets', 'fonts'),
    path.resolve(process.cwd(), 'assets', 'fonts'),
  ].filter(Boolean);
  const matchedFontDir = fontDirCandidates.find((dir) =>
    fs.existsSync(path.join(dir, 'Poppins-ExtraBold.ttf'))
  );
  if (matchedFontDir) {
    process.env.WHOP_CLIPPER_FONTS_DIR = matchedFontDir;
  }

  // Extract standalone MCP server bundle to %APPDATA%\Whop Clipper\mcp-server.cjs
  // so Claude Desktop / Cursor / Codex / Hermes always have a stable path outside %TEMP%.
  const bundledMcpPath = path.join(__dirname, 'mcp-server.cjs');
  const extractedMcpPath = path.join(externalDataDir, 'mcp-server.cjs');
  if (fs.existsSync(bundledMcpPath)) {
    try {
      fs.copyFileSync(bundledMcpPath, extractedMcpPath);
      process.env.WHOP_CLIPPER_MCP_PATH = extractedMcpPath;
    } catch {
      process.env.WHOP_CLIPPER_MCP_PATH = bundledMcpPath;
    }
  }

  return externalDataDir;
}

async function resolveStartUrl(): Promise<string> {
  const devUrl = process.env.ELECTRON_DEV_URL?.trim();
  if (devUrl) {
    return devUrl;
  }

  const distDir = path.join(app.getAppPath(), 'dist');
  process.env.WHOP_CLIPPER_DIST_DIR = distDir;

  embeddedServer = await startServer({
    port: 0,
    host: '127.0.0.1',
    distDir,
    mode: 'production',
  });

  return `http://127.0.0.1:${embeddedServer.port}`;
}

async function createMainWindow(): Promise<void> {
  const startUrl = await resolveStartUrl();
  const appOrigin = new URL(startUrl).origin;
  const iconCandidate = path.join(app.getAppPath(), 'electron', 'icon.png');

  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 1024,
    minHeight: 680,
    title: 'Whop Clipper',
    backgroundColor: '#0B0F17',
    autoHideMenuBar: true,
    ...(fs.existsSync(iconCandidate) ? { icon: iconCandidate } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const safeUrl = isSafeExternalUrl(url);
    if (safeUrl) {
      void shell.openExternal(safeUrl);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      const targetOrigin = new URL(url).origin;
      if (targetOrigin !== appOrigin) {
        event.preventDefault();
        const safeUrl = isSafeExternalUrl(url);
        if (safeUrl) {
          void shell.openExternal(safeUrl);
        }
      }
    } catch {
      event.preventDefault();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  await mainWindow.loadURL(startUrl);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    configurePersistentDataDir();
    await createMainWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        void createMainWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('will-quit', () => {
    closeDb();
    if (embeddedServer) {
      void embeddedServer.close();
      embeddedServer = null;
    }
  });
}
