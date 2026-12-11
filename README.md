# Whop Clipper

Personal local desktop workspace for managing Whop clipping campaigns, producing vertical 9:16 clips with burned-in captions, reviewing posts in a manual publishing queue, and tracking views and payouts.

All data stays strictly local in a SQLite database—no login, no cloud database, and no external hosting.

---

## Features

- **Stage 1 — Campaigns & Dashboard:** Track active campaigns, remaining budgets, clips in progress, total views, and expected vs. received earnings. Add, edit, delete, sort, and filter campaigns with checklist rules, prefill names from `whop.com` links, or sync directly when a Whop API key is saved in Local Settings.
- **Stage 2 — Clip Studio:** Import local videos or download source VODs via `yt-dlp`, transcribe speech with `faster-whisper` (CUDA GPU with automatic CPU fallback and word-level timings), choose `left | center | right` 9:16 crop focus, optionally trim dead-air pauses, check off campaign rules, and export `1080x1920` (9:16) MP4 clips with burned-in `.ass` / word-highlight captions via FFmpeg.
- **Stage 3 — Publish Queue:** Store post title, caption, hashtags, target platform, and planned date. Every clip requires manual review and approval before posting, with quick folder open, caption copy, and post link capture.
- **Stage 4 — Earnings Ledger & Backup:** Track views, submission status (`pending`, `approved`, `rejected`), and payouts per post, inspect totals by campaign, platform, and month, export filtered CSV reports, and export/restore full JSON workspace backups.
- **Stage 5 — Portable Windows App & Local MCP Server:** Wrapped in Electron (`electron-builder`) as a standalone portable `.exe` with persistent user data stored outside the app folder, plus a local stdio MCP server (`npm run mcp` or `dist-electron/mcp-server.cjs`) for Claude Desktop / Cursor.

---

## Persistent Data Storage (Outside App Folder)

Rebuilding or replacing the `.exe` **never deletes your data**:

- **Windows Portable App (`.exe`):** Stores SQLite and local settings in your Windows AppData folder:
  - `%APPDATA%\Whop Clipper\whop-clipper.db`
  - `%APPDATA%\Whop Clipper\settings.local.json`
- **Development Mode (`npm run dev`):** Stores files in `.data/` inside the project folder (ignored by Git).
- **Exported Clips:** Saved by default to `%USERPROFILE%\Videos\WhopClipper` (configurable inside **Local Settings**).
- **API Keys / Secrets:** Optional API keys entered in **Local Settings** are written only to `settings.local.json` (never hardcoded, never committed to Git).

---

## Installing FFmpeg, yt-dlp, and Whisper on Windows (HP Victus / RTX 4050)

The Electron `.exe` runs with **local CLI mode** enabled automatically so it calls your installed FFmpeg, `yt-dlp`, and `faster-whisper`.

### 1. Install FFmpeg (and optional `yt-dlp`)

Open PowerShell or Command Prompt and install via `winget`:

```powershell
winget install Gyan.FFmpeg
winget install yt-dlp.yt-dlp
```

Restart your terminal, then verify both binaries are on `PATH`:

```powershell
ffmpeg -version
ffprobe -version
yt-dlp --version
```

*(Alternatively, download the `ffmpeg-release-essentials.zip` build from [gyan.dev/ffmpeg/builds](https://www.gyan.dev/ffmpeg/builds/), extract it e.g. to `C:\ffmpeg`, and set `C:\ffmpeg\bin\ffmpeg.exe` in **Local Settings → FFmpeg Path**.)*

### 2. Install Python and `faster-whisper` (GPU CUDA + CPU Fallback)

1. Install **Python 3.10–3.12** (64-bit) from [python.org](https://www.python.org/downloads/windows/) (check **"Add python.exe to PATH"** during setup).
2. Install `faster-whisper`:

   ```powershell
   pip install -U faster-whisper
   ```

3. **Optional RTX 4050 GPU Acceleration (CUDA):**
   - Make sure your NVIDIA GeForce RTX 4050 driver is up to date.
   - Install PyTorch with CUDA or `nvidia-cublas-cu12` + `nvidia-cudnn-cu12` in the same Python environment so CTranslate2 finds CUDA 12 DLLs:

     ```powershell
     pip install nvidia-cublas-cu12 nvidia-cudnn-cu12
     ```

   - In **Local Settings**, keep **Whisper Device** set to `Auto (GPU CUDA -> CPU fallback)`. If CUDA libraries are present, transcription runs in `float16` on your RTX 4050; if not, it falls back cleanly to CPU `int8`.

4. Launch Whop Clipper, open **Local Settings**, and click **Test Media Interfaces** to verify FFmpeg and `faster-whisper`.

### 3. Local MCP Server (Claude Desktop / Cursor)

Whop Clipper includes a local stdio Model Context Protocol (MCP) server (`mcp/server.ts` / `dist-electron/mcp-server.cjs`) exposing workspace summary, campaigns, clips, publish queue, earnings ledger, submission logging, and CSV export tools directly over your local SQLite database. Open **Local Settings** inside the app to copy the ready-to-paste MCP client configuration snippet, or run manually with:

```bash
npm run mcp
```

---

## Building and Running Locally

### Prerequisites

- **Node.js 22+** (required for built-in `node:sqlite`)
- **npm**

### Install Dependencies

```bash
npm install
```

### Run in Development (Web + API Server)

Mock media mode (safe in environments without FFmpeg/Whisper):

```bash
npm run dev
```

Open `http://localhost:3000`.

To enable real local FFmpeg + `faster-whisper` while running the Node server directly on Windows:

```powershell
$env:WHOP_CLIPPER_MEDIA_MODE="local"
npm run dev
```

### Build the Portable Windows `.exe` Locally

On Windows:

```powershell
npm run dist:win
```

This builds the React UI (`dist/`), bundles the Electron main process + Express/SQLite backend (`dist-electron/`), and generates:

```text
release/Whop-Clipper-1.0.0-Portable-win-x64.exe
```

You can also inspect your current data folder path anytime in the app under **Local Settings**.

---

## Automated GitHub Actions Windows Build

This repository includes `.github/workflows/build-windows.yml`, which runs on a `windows-latest` GitHub Actions runner:

1. Triggers automatically on every push to `main` (or manually via **Actions → Build Windows Portable EXE → Run workflow**).
2. Runs `npm install`, `npm run lint`, and `npm run dist:win`.
3. Uploads `Whop-Clipper-1.0.0-Portable-win-x64.exe` as a downloadable build artifact named `whop-clipper-windows-portable`.
