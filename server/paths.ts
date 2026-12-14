import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Resolves the persistent user data directory outside the build/app bundle.
 * In Electron (Stage 5), the main process sets WHOP_CLIPPER_DATA_DIR to
 * app.getPath('userData') so rebuilding never erases SQLite data or settings.
 */
export function getDataDir(): string {
  const envDir = process.env.WHOP_CLIPPER_DATA_DIR?.trim();
  const baseDir = envDir
    ? path.resolve(envDir)
    : path.resolve(process.cwd(), '.data');

  if (!fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
  }
  return baseDir;
}

export function getDbPath(): string {
  return path.join(getDataDir(), 'whop-clipper.db');
}

export function getSettingsPath(): string {
  return path.join(getDataDir(), 'settings.local.json');
}

export function getDefaultOutputDir(): string {
  return path.join(os.homedir(), 'Videos', 'WhopClipper');
}

export function getWhisperCacheDir(): string {
  const dir = path.join(getDataDir(), 'models', 'whisper');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}
