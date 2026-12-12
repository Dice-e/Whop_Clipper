# Whop Clipper

Personal local desktop workspace for managing Whop clipping campaigns, producing vertical `9:16` clips with burned-in captions, reviewing posts in a manual publishing queue, and tracking views and payouts.

All data stays strictly local in a SQLite database—no login, no cloud database, and no external hosting.

---

## Features

- **Campaigns & Dashboard:** Track active campaigns, remaining budgets, clips in progress, total views, and expected vs. received earnings. Add, edit, search, sort, and filter campaigns with checklist rules, prefill titles from `whop.com` links (`Prefill from URL`), or sync directly using an optional Whop API key saved in **Local Settings**.
- **Clip Studio:** Import local videos or download source VODs directly from URLs via `yt-dlp`, transcribe speech with `faster-whisper` (RTX CUDA GPU with automatic CPU fallback and word-level timings), choose `left | center | right` `9:16` crop focus, optionally trim dead-air pauses, check off campaign rules, and export `1080x1920` MP4 clips with burned-in captions (`Bold Bottom`, `Center Highlight`, `Word-by-Word Highlight`, or `Minimal Clean`) via FFmpeg.
- **Publish Queue:** Store post title, caption, hashtags, target platform (`TikTok`, `YouTube Shorts`, `Instagram Reels`, `X`), and planned date. Every clip requires manual review and approval before posting, with quick export-folder open, caption/hashtag copy, and live post link capture.
- **Built-in Local AI (Ollama):** Detect your local Ollama installation with one click in **Local Settings**, then draft viral clip hook titles in **Clip Studio** and platform-tailored captions + hashtags in **Publish Queue** completely free and offline.
- **Earnings Ledger & Backup:** Track views, submission status (`pending`, `approved`, `rejected`), and payouts per post, inspect breakdowns by campaign, platform, and month, export filtered CSV reports, and export/restore full JSON workspace backups.
- **Portable Windows App & 1-Click MCP Connect:** Packaged with Electron (`electron-builder`) as a standalone portable `.exe` that extracts `%APPDATA%\Whop Clipper\mcp-server.cjs` automatically and includes 1-click connect buttons for **Claude Desktop** and **Cursor**, plus copyable configs for **Hermes Agent**, **Codex CLI**, and **`ollmcp`**.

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
- **Exported Clips:** Saved by default to `%USERPROFILE%\Videos\WhopClipper` (configurable inside **Local Settings**).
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
3. Use **Draft Viral Hooks (AI)** in **Clip Studio** and **Draft Caption & Tags (AI)** in **Publish Queue**.

### Option B: 1-Click MCP Connect (Claude Desktop, Cursor, Hermes Agent, Codex)
Whop Clipper automatically extracts its standalone MCP server to `%APPDATA%\Whop Clipper\mcp-server.cjs` every time the `.exe` starts (requires Node.js 22+ installed):

1. Open **Local Settings → One-Click AI Assistant Connect (Local MCP)**.
2. Click **1-Click Connect Claude Desktop** or **1-Click Connect Cursor**, then restart Claude/Cursor once.
3. For **Hermes Agent**, **Codex CLI**, or **`ollmcp`**, switch tabs in that panel and click **Copy Config** to get a pre-filled snippet with your exact paths.

---

## Building and Running from Source

### Prerequisites

- **Node.js 22+** (required for built-in `node:sqlite`)
- **npm**

### Install & Run in Development

```bash
npm install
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
2. Runs `npm install`, `npm run lint`, and `npm run dist:win`.
3. Uploads `Whop-Clipper-1.0.0-Portable-win-x64.exe` as a workflow artifact **and** attaches it directly to your GitHub **Releases** (`latest` or tag name).
