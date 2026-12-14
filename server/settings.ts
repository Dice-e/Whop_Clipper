import fs from 'fs';
import type {
  LocalSettingsPublic,
  LocalSettingsUpdate,
  WhisperDevice,
  WhisperModelSize,
} from '../src/types/clipper.ts';
import { getDataDir, getDbPath, getDefaultOutputDir, getSettingsPath, getWhisperCacheDir } from './paths.ts';
import { validateToolExecutablePath } from './security.ts';

interface StoredLocalSettings {
  ffmpegPath: string;
  ytdlpPath: string;
  whisperCommand: string;
  whisperModel: WhisperModelSize;
  whisperDevice: WhisperDevice;
  outputDir: string;
  whopApiKey?: string;
  ollamaUrl: string;
  ollamaModel: string;
}

const VALID_MODELS: WhisperModelSize[] = ['tiny', 'base', 'small', 'medium', 'large-v3'];
const VALID_DEVICES: WhisperDevice[] = ['auto', 'cuda', 'cpu'];
const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function validateLoopbackOllamaUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return DEFAULT_OLLAMA_URL;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Ollama URL must be a valid local URL such as http://127.0.0.1:11434.');
  }

  if (parsed.protocol !== 'http:') {
    throw new Error('Ollama URL must use http:// on a local loopback address.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Ollama URL cannot include embedded credentials.');
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('For local safety, Ollama URL must point to localhost or 127.0.0.1.');
  }

  return `${parsed.protocol}//${parsed.host}`;
}

function getDefaultStoredSettings(): StoredLocalSettings {
  return {
    ffmpegPath: process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg',
    ytdlpPath: process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp',
    whisperCommand: process.platform === 'win32' ? 'python -m faster_whisper' : 'python3 -m faster_whisper',
    whisperModel: 'small',
    whisperDevice: 'auto',
    outputDir: getDefaultOutputDir(),
    whopApiKey: '',
    ollamaUrl: DEFAULT_OLLAMA_URL,
    ollamaModel: '',
  };
}

export function readRawLocalSettings(): StoredLocalSettings {
  const settingsPath = getSettingsPath();
  const defaults = getDefaultStoredSettings();

  if (!fs.existsSync(settingsPath)) {
    fs.writeFileSync(settingsPath, JSON.stringify(defaults, null, 2), { encoding: 'utf8', mode: 0o600 });
    return defaults;
  }

  try {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StoredLocalSettings>;
    let safeOllamaUrl = defaults.ollamaUrl;
    if (typeof parsed.ollamaUrl === 'string' && parsed.ollamaUrl.trim()) {
      try {
        safeOllamaUrl = validateLoopbackOllamaUrl(parsed.ollamaUrl);
      } catch {
        safeOllamaUrl = defaults.ollamaUrl;
      }
    }

    const safeToolPath = (
      val: unknown,
      kind: 'ffmpeg' | 'ytdlp' | 'whisper',
      fallback: string
    ): string => {
      if (typeof val !== 'string' || !val.trim()) return fallback;
      try {
        return validateToolExecutablePath(val, kind);
      } catch {
        return fallback;
      }
    };

    return {
      ffmpegPath: safeToolPath(parsed.ffmpegPath, 'ffmpeg', defaults.ffmpegPath),
      ytdlpPath: safeToolPath(parsed.ytdlpPath, 'ytdlp', defaults.ytdlpPath),
      whisperCommand: safeToolPath(parsed.whisperCommand, 'whisper', defaults.whisperCommand),
      whisperModel: parsed.whisperModel && VALID_MODELS.includes(parsed.whisperModel) ? parsed.whisperModel : defaults.whisperModel,
      whisperDevice:
        parsed.whisperDevice && VALID_DEVICES.includes(parsed.whisperDevice) ? parsed.whisperDevice : defaults.whisperDevice,
      outputDir: typeof parsed.outputDir === 'string' && parsed.outputDir.trim() ? parsed.outputDir.trim() : defaults.outputDir,
      whopApiKey: typeof parsed.whopApiKey === 'string' ? parsed.whopApiKey : '',
      ollamaUrl: safeOllamaUrl,
      ollamaModel: typeof parsed.ollamaModel === 'string' ? parsed.ollamaModel.trim() : '',
    };
  } catch {
    return defaults;
  }
}

export function getWhopApiKey(): string {
  const stored = readRawLocalSettings();
  return (stored.whopApiKey || '').trim();
}

function maskKey(secret?: string): string {
  if (!secret || secret.trim().length === 0) return '';
  const trimmed = secret.trim();
  const tail = trimmed.slice(-4);
  return `••••${tail}`;
}

export function getPublicLocalSettings(): LocalSettingsPublic {
  const stored = readRawLocalSettings();
  const mediaMode = process.env.WHOP_CLIPPER_MEDIA_MODE === 'local' ? 'local' : 'mock';
  const hasKey = Boolean(stored.whopApiKey && stored.whopApiKey.trim().length > 0);

  return {
    dataDir: getDataDir(),
    dbPath: getDbPath(),
    settingsPath: getSettingsPath(),
    mediaMode,
    ffmpegPath: stored.ffmpegPath,
    ytdlpPath: stored.ytdlpPath,
    whisperCommand: stored.whisperCommand,
    whisperModel: stored.whisperModel,
    whisperDevice: stored.whisperDevice,
    whisperCacheDir: getWhisperCacheDir(),
    outputDir: stored.outputDir,
    hasWhopApiKey: hasKey,
    whopApiKeyPreview: maskKey(stored.whopApiKey),
    ollamaUrl: stored.ollamaUrl,
    ollamaModel: stored.ollamaModel,
  };
}

export function updateLocalSettings(patch: LocalSettingsUpdate): LocalSettingsPublic {
  const current = readRawLocalSettings();
  const nextOllamaUrl =
    typeof patch.ollamaUrl === 'string' ? validateLoopbackOllamaUrl(patch.ollamaUrl) : current.ollamaUrl;

  const nextFfmpegPath =
    typeof patch.ffmpegPath === 'string' && patch.ffmpegPath.trim().length > 0
      ? validateToolExecutablePath(patch.ffmpegPath, 'ffmpeg')
      : current.ffmpegPath;
  const nextYtdlpPath =
    typeof patch.ytdlpPath === 'string' && patch.ytdlpPath.trim().length > 0
      ? validateToolExecutablePath(patch.ytdlpPath, 'ytdlp')
      : current.ytdlpPath;
  const nextWhisperCommand =
    typeof patch.whisperCommand === 'string' && patch.whisperCommand.trim().length > 0
      ? validateToolExecutablePath(patch.whisperCommand, 'whisper')
      : current.whisperCommand;

  const next: StoredLocalSettings = {
    ffmpegPath: nextFfmpegPath,
    ytdlpPath: nextYtdlpPath,
    whisperCommand: nextWhisperCommand,
    whisperModel:
      patch.whisperModel && VALID_MODELS.includes(patch.whisperModel)
        ? patch.whisperModel
        : current.whisperModel,
    whisperDevice:
      patch.whisperDevice && VALID_DEVICES.includes(patch.whisperDevice)
        ? patch.whisperDevice
        : current.whisperDevice,
    outputDir:
      typeof patch.outputDir === 'string' && patch.outputDir.trim().length > 0
        ? patch.outputDir.trim()
        : current.outputDir,
    whopApiKey:
      patch.whopApiKey === null
        ? ''
        : typeof patch.whopApiKey === 'string' && patch.whopApiKey.trim().length > 0
          ? patch.whopApiKey.trim()
          : current.whopApiKey,
    ollamaUrl: nextOllamaUrl,
    ollamaModel:
      typeof patch.ollamaModel === 'string' ? patch.ollamaModel.trim() : current.ollamaModel,
  };

  fs.writeFileSync(getSettingsPath(), JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
  return getPublicLocalSettings();
}
