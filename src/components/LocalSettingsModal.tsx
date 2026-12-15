import {
  Bot,
  CheckCircle2,
  Copy,
  Cpu,
  Download,
  PlugZap,
  RefreshCw,
  Terminal,
  Upload,
  X,
} from 'lucide-react';
import { type ChangeEvent, type FormEvent, useEffect, useRef, useState } from 'react';
import {
  fetchLocalSettings,
  fetchMcpInfoApi,
  fetchOllamaStatusApi,
  getWorkspaceBackupDownloadUrl,
  installMcpClientApi,
  restoreWorkspaceBackupApi,
  testMediaAdaptersApi,
  updateLocalSettingsApi,
} from '../api/client';
import type {
  LocalSettingsPublic,
  McpInfoResult,
  McpInstallTarget,
  MediaProbeResult,
  OllamaStatusResult,
  TranscriptionPreviewResult,
  WhisperDevice,
  WhisperModelSize,
  WorkspaceBackupData,
} from '../types/clipper';

interface LocalSettingsModalProps {
  open: boolean;
  onClose: () => void;
  onWorkspaceChanged?: () => Promise<void>;
}

type McpSnippetTab = 'claude-cursor' | 'hermes' | 'codex' | 'ollmcp';

export function LocalSettingsModal({ open, onClose, onWorkspaceChanged }: LocalSettingsModalProps) {
  const [settings, setSettings] = useState<LocalSettingsPublic | null>(null);
  const [ffmpegPath, setFfmpegPath] = useState('');
  const [ytdlpPath, setYtdlpPath] = useState('');
  const [whisperCommand, setWhisperCommand] = useState('');
  const [whisperModel, setWhisperModel] = useState<WhisperModelSize>('small');
  const [whisperDevice, setWhisperDevice] = useState<WhisperDevice>('auto');
  const [outputDir, setOutputDir] = useState('');
  const [newWhopApiKey, setNewWhopApiKey] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);

  // Ollama local AI state
  const [ollamaUrl, setOllamaUrl] = useState('http://127.0.0.1:11434');
  const [ollamaModel, setOllamaModel] = useState('');
  const [ollamaStatus, setOllamaStatus] = useState<OllamaStatusResult | null>(null);
  const [detectingOllama, setDetectingOllama] = useState(false);

  // MCP one-click connect state
  const [mcpInfo, setMcpInfo] = useState<McpInfoResult | null>(null);
  const [mcpTab, setMcpTab] = useState<McpSnippetTab>('claude-cursor');
  const [installingTarget, setInstallingTarget] = useState<McpInstallTarget | null>(null);
  const [mcpNotice, setMcpNotice] = useState<string | null>(null);
  const [copiedMcp, setCopiedMcp] = useState(false);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [testingAdapters, setTestingAdapters] = useState(false);
  const [adapterResult, setAdapterResult] = useState<{
    probe: MediaProbeResult;
    transcription: TranscriptionPreviewResult;
  } | null>(null);

  const [restoringBackup, setRestoringBackup] = useState(false);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const backupInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSavedNotice(false);
    setAdapterResult(null);
    setBackupNotice(null);
    setCopiedMcp(false);
    setMcpNotice(null);
    setNewWhopApiKey('');
    setClearApiKey(false);

    setLoading(true);
    Promise.all([
      fetchLocalSettings(),
      fetchOllamaStatusApi().catch(() => null),
      fetchMcpInfoApi().catch(() => null),
    ])
      .then(([data, aiStatus, mcpData]) => {
        setSettings(data);
        setFfmpegPath(data.ffmpegPath);
        setYtdlpPath(data.ytdlpPath);
        setWhisperCommand(data.whisperCommand);
        setWhisperModel(data.whisperModel);
        setWhisperDevice(data.whisperDevice);
        setOutputDir(data.outputDir);
        setOllamaUrl(data.ollamaUrl || 'http://127.0.0.1:11434');
        setOllamaModel(data.ollamaModel || aiStatus?.selectedModel || '');
        setOllamaStatus(aiStatus);
        setMcpInfo(mcpData);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Failed to load local settings.');
      })
      .finally(() => setLoading(false));
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSavedNotice(false);
    try {
      const updated = await updateLocalSettingsApi({
        ffmpegPath,
        ytdlpPath,
        whisperCommand,
        whisperModel,
        whisperDevice,
        outputDir,
        whopApiKey: clearApiKey ? null : newWhopApiKey.trim() || undefined,
        ollamaUrl,
        ollamaModel,
      });
      setSettings(updated);
      setOllamaUrl(updated.ollamaUrl);
      setOllamaModel(updated.ollamaModel);
      setNewWhopApiKey('');
      setClearApiKey(false);
      setSavedNotice(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save local settings.');
    } finally {
      setSaving(false);
    }
  }

  async function handleDetectOllama() {
    setDetectingOllama(true);
    setError(null);
    try {
      const status = await fetchOllamaStatusApi(ollamaUrl);
      setOllamaStatus(status);
      if (status.online && status.models.length > 0) {
        const chosenModel =
          ollamaModel && status.models.includes(ollamaModel)
            ? ollamaModel
            : status.models[0];
        setOllamaModel(chosenModel);
        const updated = await updateLocalSettingsApi({
          ollamaUrl: status.baseUrl,
          ollamaModel: chosenModel,
        });
        setSettings(updated);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to detect Ollama.');
    } finally {
      setDetectingOllama(false);
    }
  }

  async function handleInstallMcp(target: McpInstallTarget) {
    setInstallingTarget(target);
    setError(null);
    setMcpNotice(null);
    try {
      const result = await installMcpClientApi(target);
      setMcpNotice(result.notes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to install MCP configuration.');
    } finally {
      setInstallingTarget(null);
    }
  }

  async function handleTestAdapters() {
    setTestingAdapters(true);
    setError(null);
    try {
      const res = await testMediaAdaptersApi();
      setAdapterResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to test media interfaces.');
    } finally {
      setTestingAdapters(false);
    }
  }

  async function handleRestoreBackup(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setRestoringBackup(true);
    setError(null);
    setBackupNotice(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as WorkspaceBackupData;
      const result = await restoreWorkspaceBackupApi(parsed);
      await onWorkspaceChanged?.();
      setBackupNotice(
        `Restored ${result.restored.campaigns} campaigns, ${result.restored.clips} clips, ${result.restored.queueItems} queue items, and ${result.restored.submissions} submissions.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to restore workspace backup.');
    } finally {
      setRestoringBackup(false);
      if (backupInputRef.current) backupInputRef.current.value = '';
    }
  }

  const fallbackSnippet = JSON.stringify(
    {
      mcpServers: {
        'whop-clipper': {
          command: 'node',
          args: [mcpInfo?.mcpServerPath || 'dist-electron/mcp-server.cjs'],
          env: {
            WHOP_CLIPPER_DATA_DIR: mcpInfo?.dataDir || settings?.dataDir || '.data',
          },
        },
      },
    },
    null,
    2
  );

  const activeMcpSnippet =
    mcpTab === 'claude-cursor'
      ? mcpInfo?.claudeDesktopSnippet || fallbackSnippet
      : mcpTab === 'hermes'
        ? mcpInfo?.hermesSnippet || ''
        : mcpTab === 'codex'
          ? mcpInfo?.codexSnippet || ''
          : mcpInfo?.ollmcpCommand || '';

  async function handleCopyMcpConfig() {
    if (!activeMcpSnippet) return;
    try {
      await navigator.clipboard.writeText(activeMcpSnippet);
      setCopiedMcp(true);
      setTimeout(() => setCopiedMcp(false), 2000);
    } catch {
      setError('Could not copy MCP snippet to clipboard.');
    }
  }

  const availableOllamaModels = ollamaStatus?.models ?? [];
  const modelOptions = Array.from(
    new Set([...(ollamaModel ? [ollamaModel] : []), ...availableOllamaModels])
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className="fixed inset-0 bg-black/70 backdrop-blur-xs"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        className="relative z-10 flex max-h-[90vh] w-full max-w-2xl flex-col rounded-lg border border-slate-800 bg-[#111827] text-slate-100"
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <h2 id="settings-modal-title" className="font-display text-base font-semibold text-slate-100">
            Local Tool Paths & Settings
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSave} className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {error && (
            <div className="rounded-md border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-300">
              {error}
            </div>
          )}

          {savedNotice && (
            <div className="flex items-center gap-2 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-300">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>Saved to Git-ignored local settings file.</span>
            </div>
          )}

          {loading && !settings ? (
            <div className="py-10 text-center text-sm text-slate-400">Loading local configuration...</div>
          ) : (
            <>
              {/* Storage & Adapter Info */}
              {settings && (
                <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-4 space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Active Media Runtime</span>
                    <span className="font-mono-tabular font-medium text-blue-400">
                      {settings.mediaMode === 'mock' ? 'Mock Preview Adapter (Cloud Sandbox)' : 'Local Windows CLI Adapter'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-slate-400 shrink-0">SQLite Database</span>
                    <span className="font-mono-tabular text-slate-300 truncate">{settings.dbPath}</span>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-slate-400 shrink-0">Local Settings File</span>
                    <span className="font-mono-tabular text-slate-300 truncate">{settings.settingsPath}</span>
                  </div>
                  {settings.whisperCacheDir && (
                    <div className="flex items-center justify-between gap-4">
                      <span className="text-slate-400 shrink-0">Whisper Model Cache</span>
                      <span className="font-mono-tabular text-slate-300 truncate">{settings.whisperCacheDir}</span>
                    </div>
                  )}
                </div>
              )}

              {/* Tool Paths */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="set-ffmpeg" className="block text-xs font-medium text-slate-300 mb-1.5">
                    FFmpeg Executable
                  </label>
                  <input
                    id="set-ffmpeg"
                    type="text"
                    value={ffmpegPath}
                    onChange={(e) => setFfmpegPath(e.target.value)}
                    className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </div>

                <div>
                  <label htmlFor="set-whisper-cmd" className="block text-xs font-medium text-slate-300 mb-1.5">
                    faster-whisper Command
                  </label>
                  <input
                    id="set-whisper-cmd"
                    type="text"
                    value={whisperCommand}
                    onChange={(e) => setWhisperCommand(e.target.value)}
                    className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </div>

                <div>
                  <label htmlFor="set-device" className="block text-xs font-medium text-slate-300 mb-1.5">
                    Whisper Compute Device
                  </label>
                  <select
                    id="set-device"
                    value={whisperDevice}
                    onChange={(e) => setWhisperDevice(e.target.value as WhisperDevice)}
                    className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  >
                    <option value="auto">Auto (RTX 4050 CUDA, CPU fallback)</option>
                    <option value="cuda">CUDA GPU (RTX 4050)</option>
                    <option value="cpu">CPU only (int8)</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="set-model" className="block text-xs font-medium text-slate-300 mb-1.5">
                    Whisper Model Size
                  </label>
                  <select
                    id="set-model"
                    value={whisperModel}
                    onChange={(e) => setWhisperModel(e.target.value as WhisperModelSize)}
                    className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  >
                    <option value="tiny">tiny (fastest, lower accuracy)</option>
                    <option value="base">base (fast, light English)</option>
                    <option value="small">small (default — fast CPU &amp; 6GB GPU)</option>
                    <option value="medium">medium (CUDA recommended)</option>
                    <option value="large-v3">large-v3 (CUDA recommended, &gt;6GB VRAM)</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="set-ytdlp" className="block text-xs font-medium text-slate-300 mb-1.5">
                    yt-dlp Executable (URL Downloader)
                  </label>
                  <input
                    id="set-ytdlp"
                    type="text"
                    value={ytdlpPath}
                    onChange={(e) => setYtdlpPath(e.target.value)}
                    className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </div>

                <div>
                  <label htmlFor="set-output" className="block text-xs font-medium text-slate-300 mb-1.5">
                    Exported Clips Folder
                  </label>
                  <input
                    id="set-output"
                    type="text"
                    value={outputDir}
                    onChange={(e) => setOutputDir(e.target.value)}
                    className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </div>

                {/* API Key stored in local Git-ignored settings */}
                <div className="sm:col-span-2 border-t border-slate-800 pt-4">
                  <div className="flex items-center justify-between mb-1.5">
                    <label htmlFor="set-whop-key" className="text-xs font-medium text-slate-300">
                      Whop API Key (Optional, enables Whop API campaign sync)
                    </label>
                    {settings?.hasWhopApiKey && !clearApiKey && (
                      <div className="flex items-center gap-2 text-xs">
                        <span className="font-mono-tabular text-emerald-400">
                          Stored ({settings.whopApiKeyPreview})
                        </span>
                        <button
                          type="button"
                          onClick={() => setClearApiKey(true)}
                          className="text-slate-400 hover:text-red-400 underline"
                        >
                          Clear
                        </button>
                      </div>
                    )}
                    {clearApiKey && (
                      <span className="text-xs text-amber-400">Will clear key on save</span>
                    )}
                  </div>
                  <input
                    id="set-whop-key"
                    type="password"
                    autoComplete="off"
                    value={newWhopApiKey}
                    onChange={(e) => {
                      setNewWhopApiKey(e.target.value);
                      if (clearApiKey) setClearApiKey(false);
                    }}
                    placeholder={
                      settings?.hasWhopApiKey
                        ? 'Enter a new key to replace the stored key'
                        : 'Paste key (saved locally outside Git)'
                    }
                    className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </div>
              </div>

              {/* Local AI (Ollama) Setup */}
              <div className="border-t border-slate-800 pt-4 space-y-3">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div className="flex items-center gap-2">
                    <Bot className="h-4 w-4 text-blue-400 shrink-0" />
                    <div>
                      <h3 className="text-xs font-medium text-slate-200">
                        Built-in Local AI (Ollama — $0, Runs Offline)
                      </h3>
                      <p className="text-[11px] text-slate-500">
                        Powers one-click viral hooks in Clip Studio and platform captions/hashtags in Publish Queue.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={detectingOllama}
                    onClick={handleDetectOllama}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50 transition-colors whitespace-nowrap"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${detectingOllama ? 'animate-spin' : ''}`} />
                    <span>{detectingOllama ? 'Detecting...' : 'Detect Ollama'}</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="set-ollama-url" className="block text-xs font-medium text-slate-300 mb-1.5">
                      Ollama Local URL
                    </label>
                    <input
                      id="set-ollama-url"
                      type="text"
                      value={ollamaUrl}
                      onChange={(e) => setOllamaUrl(e.target.value)}
                      placeholder="http://127.0.0.1:11434"
                      className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                    />
                  </div>

                  <div>
                    <label htmlFor="set-ollama-model" className="block text-xs font-medium text-slate-300 mb-1.5">
                      Default AI Model
                    </label>
                    <select
                      id="set-ollama-model"
                      value={ollamaModel}
                      onChange={(e) => setOllamaModel(e.target.value)}
                      className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                    >
                      {modelOptions.length === 0 ? (
                        <option value="">Auto-pick first installed model</option>
                      ) : (
                        modelOptions.map((modelName) => (
                          <option key={modelName} value={modelName}>
                            {modelName}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                </div>

                {ollamaStatus && (
                  <div
                    className={`rounded-md border px-3 py-2 text-xs ${
                      ollamaStatus.online && ollamaStatus.models.length > 0
                        ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                        : 'border-slate-800 bg-[#0B0F17] text-slate-400'
                    }`}
                  >
                    {ollamaStatus.notes}
                  </div>
                )}
              </div>

              {/* FFmpeg & Whisper Boundary Verification */}
              <div className="border-t border-slate-800 pt-4 space-y-3">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div className="flex items-center gap-2 text-xs text-slate-400">
                    <Cpu className="h-4 w-4 text-slate-400" />
                    <span>Verify Stage 2 FFmpeg & Whisper interface boundary</span>
                  </div>
                  <button
                    type="button"
                    disabled={testingAdapters}
                    onClick={handleTestAdapters}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50 transition-colors"
                  >
                    <Terminal className="h-3.5 w-3.5" />
                    <span>{testingAdapters ? 'Testing...' : 'Test Media Interfaces'}</span>
                  </button>
                </div>

                {adapterResult && (
                  <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3.5 space-y-2 text-xs">
                    <div className="flex items-center justify-between text-slate-300">
                      <span>FFprobe ({adapterResult.probe.adapter}{adapterResult.probe.isEstimated ? ' · estimated' : ''})</span>
                      <span className="font-mono-tabular text-emerald-400">
                        {adapterResult.probe.width && adapterResult.probe.height
                          ? `${adapterResult.probe.width}x${adapterResult.probe.height}`
                          : 'Unknown res'}{' '}
                        @ {adapterResult.probe.fps ? `${adapterResult.probe.fps}fps` : 'Unknown fps'} (
                        {adapterResult.probe.durationSeconds ? `${adapterResult.probe.durationSeconds}s` : 'Unknown duration'})
                      </span>
                    </div>
                    <div className="text-slate-500">{adapterResult.probe.notes}</div>
                    <div className="border-t border-slate-800 pt-2 flex items-center justify-between text-slate-300">
                      <span>Whisper ({adapterResult.transcription.deviceUsed})</span>
                      <span className="font-mono-tabular text-blue-400">
                        {adapterResult.transcription.segments.length} suggested segments
                      </span>
                    </div>
                    <div className="text-slate-500">{adapterResult.transcription.notes}</div>
                  </div>
                )}
              </div>

              {/* Workspace Backup & Restore */}
              <div className="border-t border-slate-800 pt-4 space-y-3">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div>
                    <h3 className="text-xs font-medium text-slate-200">Local Workspace Backup</h3>
                    <p className="text-[11px] text-slate-500">
                      Export or restore campaigns, clips, publish queue, and earnings ledger as JSON.
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <a
                      href={getWorkspaceBackupDownloadUrl()}
                      download
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 transition-colors whitespace-nowrap"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>Export JSON</span>
                    </a>
                    <input
                      ref={backupInputRef}
                      type="file"
                      accept="application/json,.json"
                      onChange={handleRestoreBackup}
                      className="hidden"
                      id="restore-workspace-backup"
                    />
                    <label
                      htmlFor="restore-workspace-backup"
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 cursor-pointer transition-colors whitespace-nowrap"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      <span>{restoringBackup ? 'Restoring...' : 'Restore JSON'}</span>
                    </label>
                  </div>
                </div>
                {backupNotice && (
                  <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                    {backupNotice}
                  </div>
                )}
              </div>

              {/* Easy AI Assistant Connect (One-Click MCP) */}
              <div className="border-t border-slate-800 pt-4 space-y-3">
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="flex items-center gap-2">
                    <PlugZap className="h-4 w-4 text-blue-400 shrink-0" />
                    <div>
                      <h3 className="text-xs font-medium text-slate-200">
                        One-Click AI Assistant Connect (Local MCP)
                      </h3>
                      <p className="text-[11px] text-slate-500">
                        Let Claude Desktop, Cursor, Hermes Agent, or Codex manage your campaigns, clips, queue, and earnings.
                      </p>
                    </div>
                  </div>
                </div>

                {/* One-click buttons for Claude Desktop and Cursor */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    disabled={installingTarget !== null}
                    onClick={() => handleInstallMcp('claude-desktop')}
                    className="inline-flex items-center justify-center gap-2 rounded-md border border-blue-500/40 bg-blue-600/15 px-3 py-2 text-xs font-medium text-blue-300 hover:bg-blue-600/25 disabled:opacity-50 transition-colors"
                  >
                    <PlugZap className="h-3.5 w-3.5" />
                    <span>
                      {installingTarget === 'claude-desktop'
                        ? 'Connecting Claude Desktop...'
                        : '1-Click Connect Claude Desktop'}
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={installingTarget !== null}
                    onClick={() => handleInstallMcp('cursor')}
                    className="inline-flex items-center justify-center gap-2 rounded-md border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50 transition-colors"
                  >
                    <PlugZap className="h-3.5 w-3.5 text-emerald-400" />
                    <span>
                      {installingTarget === 'cursor'
                        ? 'Connecting Cursor...'
                        : '1-Click Connect Cursor'}
                    </span>
                  </button>
                </div>

                {mcpNotice && (
                  <div className="flex items-start gap-2 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                    <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{mcpNotice}</span>
                  </div>
                )}

                {/* Tabbed pre-filled config snippets with real resolved paths */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div
                      role="group"
                      aria-label="MCP client snippet"
                      className="flex items-center gap-1 rounded-md border border-slate-800 bg-[#0B0F17] p-1"
                    >
                      {(
                        [
                          { id: 'claude-cursor', label: 'Claude / Cursor' },
                          { id: 'hermes', label: 'Hermes' },
                          { id: 'codex', label: 'Codex' },
                          { id: 'ollmcp', label: 'ollmcp' },
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => {
                            setMcpTab(tab.id);
                            setCopiedMcp(false);
                          }}
                          className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors ${
                            mcpTab === tab.id
                              ? 'bg-blue-600 text-white'
                              : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    <button
                      type="button"
                      onClick={handleCopyMcpConfig}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 transition-colors whitespace-nowrap"
                    >
                      <Copy className="h-3.5 w-3.5" />
                      <span>{copiedMcp ? 'Copied Snippet' : 'Copy Config'}</span>
                    </button>
                  </div>

                  <pre className="rounded-md border border-slate-800 bg-[#0B0F17] p-3 font-mono-tabular text-[11px] text-slate-300 overflow-x-auto leading-relaxed">
                    {activeMcpSnippet}
                  </pre>

                  {mcpInfo && (
                    <div className="text-[11px] text-slate-500 flex items-center justify-between gap-3 flex-wrap">
                      <span>
                        Requires Node.js 22+ installed on this PC. Server file:{' '}
                        <code className="text-slate-400">{mcpInfo.mcpServerPath}</code>
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          <div className="flex items-center justify-end gap-3 border-t border-slate-800 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-slate-700 px-4 py-2 text-sm font-medium text-slate-300 hover:bg-slate-800 transition-colors"
            >
              Close
            </button>
            <button
              type="submit"
              disabled={saving || loading}
              className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50 transition-colors"
            >
              {saving ? 'Saving...' : 'Save Settings'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

