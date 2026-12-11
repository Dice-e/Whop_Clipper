# Whop Clipper

Personal local desktop workspace for managing Whop clipping campaigns, producing vertical `9:16` clips with burned-in captions, reviewing posts in a manual publishing queue, and tracking views and payouts.

All data stays strictly local in a SQLite database—no login, no cloud database, and no external hosting.

---

## Features

- **Campaigns & Dashboard:** Track active campaigns, remaining budgets, clips in progress, total views, and expected vs. received earnings. Add, edit, search, sort, and filter campaigns with checklist rules, prefill titles from `whop.com` links (`Prefill from URL`), or sync directly using an optional Whop API key saved in **Local Settings**.
- **Clip Studio:** Import local videos or download source VODs directly from URLs via `yt-dlp`, transcribe speech with `faster-whisper` (RTX CUDA GPU with automatic CPU fallback and word-level timings), choose `left | center | right` `9:16` crop focus, optionally trim dead-air pauses, check off campaign rules, and export `1080x1920` MP4 clips with burned-in captions (`Bold Bottom`, `Center Highlight`, `Word-by-Word Highlight`, or `Minimal Clean`) via FFmpeg.
- **Publish Queue:** Store post title, caption, hashtags, target platform (`TikTok`, `YouTube Shorts`, `Instagram Reels`, `X`), and planned date. Every clip requires manual review and approval before posting, with quick export-folder open, caption/hashtag copy, and live post link capture.
- **Earnings Ledger & Backup:** Track views, submission status (`pending`, `approved`, `rejected`), and payouts per post, inspect breakdowns by campaign, platform, and month, export filtered CSV reports, and export/restore full JSON workspace backups.
- **Portable Windows App & Local MCP Server:** Packaged with Electron (`electron-builder`) as a standalone portable `.exe` with persistent user data stored outside the app folder, plus a local stdio MCP server (`npm run mcp` or `dist-electron/mcp-server.cjs`) for desktop AI assistants.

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

## Local MCP Server (Claude Desktop, Cursor, Hermes Agent, Codex, Ollama Clients)

Whop Clipper includes a local stdio Model Context Protocol (MCP) server (`mcp/server.ts` / `dist-electron/mcp-server.cjs`) exposing 8 workspace tools (`get_workspace_summary`, `list_campaigns`, `create_campaign`, `list_clips`, `list_publish_queue`, `get_earnings_ledger`, `log_submission_earnings`, `export_earnings_csv`) and the `whop-clipper://workspace/overview` resource directly over your local SQLite database.

### Prerequisites for MCP

- **Node.js 22+** installed locally
- Synced repo folder built once with `npm install && npm run build:electron` (to produce `dist-electron/mcp-server.cjs`)

### Example Configs

- **Hermes Agent (`~/.hermes/config.yaml`):**
  ```yaml
  mcp_servers:
    whop_clipper:
      command: "node"
      args:
        - "C:\\path\\to\\Whop_Clipper\\dist-electron\\mcp-server.cjs"
      env:
        WHOP_CLIPPER_DATA_DIR: "C:\\Users\\YOUR_NAME\\AppData\\Roaming\\Whop Clipper"
      enabled: true
  ```
- **Codex CLI (`~/.codex/config.toml`):**
  ```toml
  [mcp_servers.whop-clipper]
  command = "node"
  args = ["C:\\path\\to\\Whop_Clipper\\dist-electron\\mcp-server.cjs"]

  [mcp_servers.whop-clipper.env]
  WHOP_CLIPPER_DATA_DIR = "C:\\Users\\YOUR_NAME\\AppData\\Roaming\\Whop Clipper"
  ```
- **Ollama:** Raw Ollama does not run an MCP client directly; use an Ollama-compatible MCP client such as **Hermes Agent** (with Ollama as provider), **`ollmcp`**, or **Goose** with the stdio command above.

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
