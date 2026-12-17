# Whop Clipper

Personal desktop workspace for managing Whop clipping campaigns, producing vertical `9:16` clips (`1080x1920`) with burned-in ASS captions, reviewing posts in a manual publishing queue, and tracking views and payouts.

Your database, uploaded source videos, transcripts, and exported clips live on your machine in SQLite and local folders—no login or cloud video hosting required. Optional outbound network actions (only when you trigger or configure them) include Whop campaign sync, `yt-dlp` VOD downloads, Whisper model downloads on first run, GitHub release update checks, and any local or external MCP assistants you connect.

---

## Features

- **Campaigns & Dashboard:** Track active campaigns, remaining budgets, clips in progress, total views, and expected vs. received earnings. Store per-campaign rules, `Required On-Screen Text`, brand logo materials, `Terms / Jargon` hints, and `Transcript Corrections` dictionaries; prefill titles from `whop.com` links (`Prefill from URL`) or sync via an optional Whop API key in **Local Settings**.
- **Clip Studio (Clean Edit Defaults + Opt-In Effects):**
  - **Clean Edit Defaults:** New clips and Auto-Edit reset to single `9:16` layout, center crop (`cropFocusX: 0.5`), captions enabled with **Bold Bottom**, silence trimming off, zoom none, key-moment effects off, no hook banner, `-14 LUFS` / `-1.5 dBTP` loudness normalization on, and logo overlay applied only when required by campaign rules.
  - **Transcription, Hints & Corrections:** Transcribe locally via `faster-whisper` (RTX CUDA GPU with automatic CPU fallback and word-level timings) cached to your local Whisper model cache. Case-insensitive deduplicated campaign + per-video `Transcription Hints` prime Whisper prompts, and per-campaign `Corrections` fix common mishearings automatically.
  - **Auto-Find Candidate Plan Approval:** Scans long source footage using hybrid speech + FFmpeg peak-loudness candidate scoring, snaps start/end bounds on word/sentence boundaries (`boundaryService`), lets you approve, adjust timing/framing/prompt hints, or drop candidates before batch clip creation, and preserves progress across tabs.
  - **9:16 Framing Slider & Safe-Zone Preview:** Dial in exact horizontal framing anywhere from `0.00` (left) to `1.00` (right) with live TikTok / Reels / Shorts safe-zone guides and synchronized caption preview.
  - **Burned-in ASS Captions & Sidecars:** Renders styled captions (`Bold Bottom`, `Center Highlight`, `Word-by-Word Highlight`, `Minimal Clean`) using the bundled `Poppins ExtraBold` font (falling back to Arial Bold only if missing), and commits each export as a full 3-file set (`.mp4`, `.srt`, `.export.json`) by staging unique temp files, backing up any prior set during commit, rolling back the entire set if any step fails—and preserving `.bak_*` backup files on disk with recovery paths if a rollback restore also fails (or warning you if the `.mp4` is open in another player).
  - **Opt-In Advanced Edits:** Optional silence trimming (`-38 dB` / `0.7s+`), dynamic zoom (`slow-push` / `punch-in`), key-moment `1.3x` zoom / `0.75x`–`0.5x` slow-mo, split-screen layout, and top hook banner.
- **Publish Queue & Final Check:**
  - Every exported clip runs a **Deterministic Final Check** (`ffprobe` H.264/AAC & `1080x1920` check, silence-adjusted duration match, bitrate/size check, FFmpeg `-14 LUFS` loudness measurement, black/frozen opener detection, and `.srt` timing sync check) plus an optional local **Ollama Vision QA** pass when a vision-capable model is online.
  - Inspect `.mp4`, `.srt`, and `.export.json` artifacts directly from **Publish Queue**, require manual review and approval before posting, copy captions/hashtags, and save live post URLs.
- **Earnings Ledger & Backup:** Track views, submission status (`pending`, `approved`, `rejected`), and payouts per post; inspect breakdowns by campaign, platform, and month; export CSV reports; and export/restore full JSON workspace backups.
- **Portable Windows App & 1-Click MCP Connect:** Packaged with Electron (`electron-builder`) as a standalone portable `.exe` that extracts `%APPDATA%\Whop Clipper\mcp-server.cjs` and bundles `assets/fonts` (`Poppins ExtraBold`) automatically, with 1-click connect for **Claude Desktop** and **Cursor**, plus copyable configs for **Hermes Agent**, **Codex CLI**, and **`ollmcp`**.

---

## Download (GitHub Releases)

Pre-built Windows executables are published automatically to your repository's **Releases** page:

1. Open **Releases** on the right sidebar of your GitHub repository (the `latest` release or a version tag).
2. Download `Whop-Clipper-1.0.0-Portable-win-x64.exe`.
3. Double-click the `.exe`—no installer needed. (If Windows SmartScreen appears on an unsigned build, click **More info → Run anyway**.)

---

## Persistent Data Storage (Outside App Folder)

Rebuilding or replacing the `.exe` **never deletes your data**:

- **Windows Portable App (`.exe`):** Runs in `local` media mode automatically and stores SQLite + settings in Windows AppData:
  - `%APPDATA%\Whop Clipper\whop-clipper.db`
  - `%APPDATA%\Whop Clipper\settings.local.json`
- **Development Mode (`npm run dev`):** Stores files in `.data/` (or `WHOP_CLIPPER_DATA_DIR`, ignored by Git).
- **Exported Clips & Sidecars:** Saved by default to `%USERPROFILE%\Videos\WhopClipper` as `<NN>_<slug>.mp4`, `<NN>_<slug>.srt`, and `<NN>_<slug>.export.json` (configurable in **Local Settings**).
- **API Keys / Secrets:** Optional API keys entered in **Local Settings** are written only to `settings.local.json` (never hardcoded, never committed to Git).

---

## Installing FFmpeg, yt-dlp, and Whisper on Windows (HP Victus / RTX 4050)

The Electron `.exe` runs with **local CLI mode** enabled automatically so it calls your installed FFmpeg, `yt-dlp`, and `faster-whisper`.

### 1. Install FFmpeg and `yt-dlp`

Open PowerShell or Command Prompt and install via `winget`:

```powershell
winget install Gyan.FFmpeg
winget install yt-dlp.yt-dlp
```

Restart your terminal, then verify all binaries are on `PATH`:

```powershell
ffmpeg -version
ffprobe -version
yt-dlp --version
```

*(Alternatively, download the `ffmpeg-release-essentials.zip` build from [gyan.dev/ffmpeg/builds](https://www.gyan.dev/ffmpeg/builds/), extract it e.g. to `C:\ffmpeg`, and set `C:\ffmpeg\bin\ffmpeg.exe` in **Local Settings → FFmpeg Executable**.)*

### 2. Install Python and `faster-whisper` (GPU CUDA + CPU Fallback)

1. Install **Python 3.10–3.12** (64-bit) from [python.org](https://www.python.org/downloads/windows/) (check **"Add python.exe to PATH"** during setup).
2. Install `faster-whisper`:

   ```powershell
   pip install -U faster-whisper
   ```

3. **Optional RTX 4050 GPU Acceleration (CUDA):**
   - Make sure your NVIDIA GeForce RTX 4050 driver is up to date.
   - Install CUDA 12 runtime libraries in the same Python environment so CTranslate2 uses your GPU:

     ```powershell
     pip install nvidia-cublas-cu12 nvidia-cudnn-cu12
     ```

   - In **Local Settings**, keep **Whisper Compute Device** set to `Auto (RTX 4050 CUDA, CPU fallback)`.

4. Launch Whop Clipper, open **Local Settings**, and click **Test Media Interfaces** to verify FFmpeg and `faster-whisper`.

---

## Connecting Local AI (Ollama) & External AI Assistants (MCP)

### Option A: Built-in $0 Local AI with Ollama
1. Install Ollama on Windows:
   ```powershell
   winget install Ollama.Ollama
   ollama pull llama3.2
   ```
2. Open Whop Clipper → **Local Settings** → click **Detect Ollama** → pick your model → click **Save Settings**.
3. Use Auto-Find Candidate Scoring, **Auto-Edit Clip**, and Vision QA in **Clip Studio**, plus **Draft Caption & Tags (AI)** in **Publish Queue**.

### Option B: 1-Click MCP Connect (Claude Desktop, Cursor, Hermes Agent, Codex)
Whop Clipper automatically extracts its standalone MCP server to `%APPDATA%\Whop Clipper\mcp-server.cjs` every time the `.exe` starts (requires Node.js 22+ installed):

1. Open **Local Settings → One-Click AI Assistant Connect (Local MCP)**.
2. Click **1-Click Connect Claude Desktop** or **1-Click Connect Cursor**, then restart Claude/Cursor once.
3. For **Hermes Agent**, **Codex CLI**, or **`ollmcp`**, switch tabs in that panel and click **Copy Config** to get a pre-filled snippet with your exact paths.

---

## Building, Testing, and Running from Source

### Prerequisites

- **Node.js 22+** (required for built-in `node:sqlite`)
- **npm**
- **FFmpeg & ffprobe** on `PATH` (for full FFmpeg integration tests; tests skip cleanly if FFmpeg is missing)

### Install, Typecheck, Test, and Run

```bash
npm install
npm run lint
npm test
npm run dev
```

Open `http://localhost:3000`. To enable real local FFmpeg + `faster-whisper` while running `npm run dev` on Windows:

```powershell
$env:WHOP_CLIPPER_MEDIA_MODE="local"
npm run dev
```

### Build the Portable Windows `.exe` Locally

```powershell
npm run dist:win
```

Generates `release/Whop-Clipper-1.0.0-Portable-win-x64.exe` and `dist-electron/mcp-server.cjs`.

---

## Automated GitHub Actions Windows Build & Release

`.github/workflows/build-windows.yml` runs on `windows-latest`:

1. Triggers automatically on every push to `main` / `master`, version tags (`v*`), or manual **Actions → Build Windows Portable EXE → Run workflow**.
2. Installs dependencies and FFmpeg (`choco install ffmpeg`), runs `npm run lint` and `npm test`, and only builds `npm run dist:win` if both pass.
3. Uploads `Whop-Clipper-1.0.0-Portable-win-x64.exe` as a workflow artifact **and** attaches it directly to your GitHub **Releases** (`latest` or tag name).
