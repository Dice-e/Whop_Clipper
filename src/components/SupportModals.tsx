import {
  Bug,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  HelpCircle,
  RefreshCw,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { checkAppUpdatesApi, fetchLocalSettings } from '../api/client';
import type { AppUpdateCheckResult, LocalSettingsPublic } from '../types/clipper';

interface ModalBaseProps {
  open: boolean;
  onClose: () => void;
}

const GITHUB_RELEASES_URL = 'https://github.com/Dice-e/Whop_Clipper/releases';
const GITHUB_NEW_ISSUE_URL = 'https://github.com/Dice-e/Whop_Clipper/issues/new';

export function UpdatesModal({ open, onClose }: ModalBaseProps) {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<AppUpdateCheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function runCheck() {
    setChecking(true);
    setError(null);
    try {
      const res = await checkAppUpdatesApi();
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not check for updates.');
    } finally {
      setChecking(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    runCheck();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/70 backdrop-blur-xs" onClick={onClose} aria-hidden="true" />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="updates-modal-title"
        className="relative z-10 w-full max-w-lg rounded-lg border border-slate-800 bg-[#111827] text-slate-100"
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <div className="flex items-center gap-2">
            <RefreshCw className="h-4 w-4 text-blue-400" />
            <h2 id="updates-modal-title" className="font-display text-base font-semibold">
              App Updates & Releases
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close updates dialog"
            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-6 space-y-4 text-sm">
          {error && (
            <div className="rounded-md border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-300">
              {error}
            </div>
          )}

          <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-4 space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-slate-400">Installed App Version</span>
              <span className="font-mono-tabular font-medium text-slate-100">
                v{result?.currentVersion ?? '1.0.0'}
              </span>
            </div>
            {result?.latestTag && (
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Latest GitHub Release</span>
                <span className="font-mono-tabular font-medium text-emerald-400">
                  {result.latestTag}
                </span>
              </div>
            )}
            {result?.publishedAt && (
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Published</span>
                <span className="font-mono-tabular text-slate-300">
                  {new Date(result.publishedAt).toLocaleDateString('en-US', {
                    month: 'short',
                    day: 'numeric',
                    year: 'numeric',
                  })}
                </span>
              </div>
            )}
          </div>

          {checking ? (
            <div className="py-4 text-center text-xs text-slate-400">Checking GitHub Releases...</div>
          ) : result ? (
            <div
              className={`rounded-md border px-4 py-3 text-xs leading-relaxed ${
                result.updateAvailable
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                  : 'border-slate-800 bg-[#0B0F17] text-slate-300'
              }`}
            >
              {result.notes}
            </div>
          ) : null}

          <p className="text-xs text-slate-400 leading-relaxed">
            Replacing the portable <span className="font-mono-tabular text-slate-200">.exe</span> never touches your SQLite database or settings in <span className="font-mono-tabular text-slate-200">%APPDATA%\Whop Clipper</span>.
          </p>
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-slate-800 px-6 py-4 flex-wrap">
          <button
            type="button"
            disabled={checking}
            onClick={runCheck}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} />
            <span>{checking ? 'Checking...' : 'Check Again'}</span>
          </button>

          <a
            href={result?.downloadUrl || GITHUB_RELEASES_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-500"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            <span>{result?.assetName ? `Download ${result.assetName}` : 'Open GitHub Releases'}</span>
          </a>
        </div>
      </div>
    </div>
  );
}

export function HelpModal({ open, onClose }: ModalBaseProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/70 backdrop-blur-xs" onClick={onClose} aria-hidden="true" />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="help-modal-title"
        className="relative z-10 flex max-h-[88vh] w-full max-w-2xl flex-col rounded-lg border border-slate-800 bg-[#111827] text-slate-100"
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <div className="flex items-center gap-2">
            <HelpCircle className="h-4 w-4 text-blue-400" />
            <h2 id="help-modal-title" className="font-display text-base font-semibold">
              Whop Clipper Quick Guide
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close help dialog"
            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5 text-xs text-slate-300 leading-relaxed">
          <section className="space-y-1.5">
            <h3 className="font-display text-sm font-semibold text-slate-100">1. Workflow</h3>
            <p>
              Add campaigns in <strong className="text-slate-100">Campaigns</strong> (or paste a <span className="font-mono-tabular text-blue-400">whop.com</span> link and click <strong className="text-slate-100">Prefill from URL</strong>). Import local footage or download a VOD via <strong className="text-slate-100">yt-dlp</strong> in <strong className="text-slate-100">Clip Studio</strong>, transcribe and trim, check off required campaign rules, export `1080×1920`, review in <strong className="text-slate-100">Publish Queue</strong>, and log views/payouts in <strong className="text-slate-100">Earnings</strong>.
            </p>
          </section>

          <section className="space-y-2 border-t border-slate-800 pt-4">
            <h3 className="font-display text-sm font-semibold text-slate-100">
              2. Windows Tools (FFmpeg, yt-dlp, faster-whisper)
            </h3>
            <p>
              The portable <span className="font-mono-tabular">.exe</span> runs in local CLI mode automatically. Install tools once in PowerShell:
            </p>
            <pre className="rounded-md border border-slate-800 bg-[#0B0F17] p-3 font-mono-tabular text-[11px] text-slate-200 overflow-x-auto">
{`winget install Gyan.FFmpeg
winget install yt-dlp.yt-dlp
pip install -U faster-whisper`}
            </pre>
            <p className="text-slate-400">
              For RTX 4050 GPU acceleration: <span className="font-mono-tabular text-slate-200">pip install nvidia-cublas-cu12 nvidia-cudnn-cu12</span>. Verify inside <strong className="text-slate-200">Local Settings → Test Media Interfaces</strong>.
            </p>
          </section>

          <section className="space-y-1.5 border-t border-slate-800 pt-4">
            <h3 className="font-display text-sm font-semibold text-slate-100">3. Whop API Sync vs. URL Prefill</h3>
            <p>
              Whop API keys in <strong className="text-slate-100">Local Settings</strong> authenticate against Whop&apos;s <span className="font-mono-tabular">api/v1</span> company/app endpoints (<span className="font-mono-tabular">/accounts/me</span> &amp; <span className="font-mono-tabular">/bounties</span>). For public creator campaigns you browse on <span className="font-mono-tabular">whop.com</span>, paste the campaign URL in <strong className="text-slate-100">New Campaign</strong> and click <strong className="text-slate-100">Prefill from URL</strong>.
            </p>
          </section>

          <section className="space-y-1.5 border-t border-slate-800 pt-4">
            <h3 className="font-display text-sm font-semibold text-slate-100">4. Data Storage, Backups & MCP</h3>
            <p>
              All records live locally in <span className="font-mono-tabular text-slate-200">%APPDATA%\Whop Clipper</span>. Open <strong className="text-slate-100">Local Settings</strong> anytime to export/restore JSON backups or copy the MCP server config for Claude Desktop, Cursor, Hermes Agent, or Codex.
            </p>
          </section>
        </div>

        <div className="flex justify-end border-t border-slate-800 px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-500"
          >
            Got it
          </button>
        </div>
      </div>
    </div>
  );
}

export function BugReportModal({ open, onClose }: ModalBaseProps) {
  const [section, setSection] = useState('Clip Studio');
  const [summary, setSummary] = useState('');
  const [details, setDetails] = useState('');
  const [settings, setSettings] = useState<LocalSettingsPublic | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    setCopied(false);
    fetchLocalSettings()
      .then(setSettings)
      .catch(() => {});
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const safeDiagnostics = {
    appVersion: '1.0.0',
    section,
    mediaMode: settings?.mediaMode ?? 'unknown',
    whisperModel: settings?.whisperModel ?? 'unknown',
    whisperDevice: settings?.whisperDevice ?? 'unknown',
    hasWhopApiKey: settings?.hasWhopApiKey ?? false,
    platform: typeof navigator !== 'undefined' ? navigator.platform : 'unknown',
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
    timestamp: new Date().toISOString(),
  };

  const issueBody = [
    `### Area`,
    section,
    '',
    `### What happened`,
    details.trim() || '_Describe what happened and any error banner shown._',
    '',
    `### Safe Environment Info (no keys or DB data included)`,
    '```json',
    JSON.stringify(safeDiagnostics, null, 2),
    '```',
  ].join('\n');

  const githubIssueUrl = `${GITHUB_NEW_ISSUE_URL}?title=${encodeURIComponent(
    `[Bug] ${summary.trim() || `${section} issue`}`
  )}&body=${encodeURIComponent(issueBody)}`;

  async function handleCopyReport() {
    try {
      await navigator.clipboard.writeText(`# [Bug] ${summary.trim() || `${section} issue`}\n\n${issueBody}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore clipboard denial
    }
  }

  function handleDownloadDiagnostics() {
    const blob = new Blob(
      [JSON.stringify({ summary: summary.trim(), details: details.trim(), diagnostics: safeDiagnostics }, null, 2)],
      { type: 'application/json' }
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `whop-clipper-bug-report-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/70 backdrop-blur-xs" onClick={onClose} aria-hidden="true" />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="bug-modal-title"
        className="relative z-10 flex max-h-[90vh] w-full max-w-xl flex-col rounded-lg border border-slate-800 bg-[#111827] text-slate-100"
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <div className="flex items-center gap-2">
            <Bug className="h-4 w-4 text-amber-400" />
            <h2 id="bug-modal-title" className="font-display text-base font-semibold">
              Report a Bug
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close bug report dialog"
            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label htmlFor="bug-section" className="block text-xs font-medium text-slate-300 mb-1.5">
                Area
              </label>
              <select
                id="bug-section"
                value={section}
                onChange={(e) => setSection(e.target.value)}
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              >
                <option value="Campaigns">Campaigns</option>
                <option value="Clip Studio">Clip Studio</option>
                <option value="Publish Queue">Publish Queue</option>
                <option value="Earnings">Earnings</option>
                <option value="Local Settings / MCP">Local Settings / MCP</option>
                <option value="Windows EXE">Windows EXE</option>
              </select>
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="bug-summary" className="block text-xs font-medium text-slate-300 mb-1.5">
                Short Summary
              </label>
              <input
                id="bug-summary"
                type="text"
                value={summary}
                onChange={(e) => setSummary(e.target.value)}
                placeholder="e.g. Export fails when silence trim is enabled"
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>
          </div>

          <div>
            <label htmlFor="bug-details" className="block text-xs font-medium text-slate-300 mb-1.5">
              Steps to Reproduce / Error Message
            </label>
            <textarea
              id="bug-details"
              rows={4}
              value={details}
              onChange={(e) => setDetails(e.target.value)}
              placeholder="Paste any error banner or explain what you clicked..."
              className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>

          <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3 text-[11px] text-slate-400">
            <div className="font-medium text-slate-300 mb-1">Safe Diagnostics Attached</div>
            <div className="font-mono-tabular">
              v{safeDiagnostics.appVersion} · {safeDiagnostics.mediaMode} mode · Whisper {safeDiagnostics.whisperModel} ({safeDiagnostics.whisperDevice}) — zero API keys or campaign data included.
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-slate-800 px-6 py-4 flex-wrap">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleCopyReport}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              {copied ? <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
              <span>{copied ? 'Copied' : 'Copy Report'}</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadDiagnostics}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Save JSON</span>
            </button>
          </div>

          <a
            href={githubIssueUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-500"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            <span>Open GitHub Issue</span>
          </a>
        </div>
      </div>
    </div>
  );
}
