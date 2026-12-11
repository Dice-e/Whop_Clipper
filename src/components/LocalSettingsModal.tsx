import { CheckCircle2, Cpu, Terminal, X } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import {
  fetchLocalSettings,
  testMediaAdaptersApi,
  updateLocalSettingsApi,
} from '../api/client';
import type {
  LocalSettingsPublic,
  MediaProbeResult,
  TranscriptionPreviewResult,
  WhisperDevice,
  WhisperModelSize,
} from '../types/clipper';

interface LocalSettingsModalProps {
  open: boolean;
  onClose: () => void;
}

export function LocalSettingsModal({ open, onClose }: LocalSettingsModalProps) {
  const [settings, setSettings] = useState<LocalSettingsPublic | null>(null);
  const [ffmpegPath, setFfmpegPath] = useState('');
  const [whisperCommand, setWhisperCommand] = useState('');
  const [whisperModel, setWhisperModel] = useState<WhisperModelSize>('medium');
  const [whisperDevice, setWhisperDevice] = useState<WhisperDevice>('auto');
  const [outputDir, setOutputDir] = useState('');
  const [newWhopApiKey, setNewWhopApiKey] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [testingAdapters, setTestingAdapters] = useState(false);
  const [adapterResult, setAdapterResult] = useState<{
    probe: MediaProbeResult;
    transcription: TranscriptionPreviewResult;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSavedNotice(false);
    setAdapterResult(null);
    setNewWhopApiKey('');
    setClearApiKey(false);

    setLoading(true);
    fetchLocalSettings()
      .then((data) => {
        setSettings(data);
        setFfmpegPath(data.ffmpegPath);
        setWhisperCommand(data.whisperCommand);
        setWhisperModel(data.whisperModel);
        setWhisperDevice(data.whisperDevice);
        setOutputDir(data.outputDir);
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
        whisperCommand,
        whisperModel,
        whisperDevice,
        outputDir,
        whopApiKey: clearApiKey ? null : newWhopApiKey.trim() || undefined,
      });
      setSettings(updated);
      setNewWhopApiKey('');
      setClearApiKey(false);
      setSavedNotice(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save local settings.');
    } finally {
      setSaving(false);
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
                    <option value="tiny">tiny (fastest)</option>
                    <option value="base">base</option>
                    <option value="small">small</option>
                    <option value="medium">medium (recommended for 6 GB VRAM)</option>
                    <option value="large-v3">large-v3</option>
                  </select>
                </div>

                <div className="sm:col-span-2">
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
                      Whop API Key (Optional, for future discovery)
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
                      <span>FFprobe ({adapterResult.probe.adapter})</span>
                      <span className="font-mono-tabular text-emerald-400">
                        {adapterResult.probe.width}x{adapterResult.probe.height} @ {adapterResult.probe.fps}fps ({adapterResult.probe.durationSeconds}s)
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
