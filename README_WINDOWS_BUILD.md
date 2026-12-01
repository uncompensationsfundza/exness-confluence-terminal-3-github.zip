# Exness Confluence Terminal — Windows Desktop & Installer Guide

This repository contains the complete independent Windows x64 desktop trading application, local MT5 execution bridge, and automated standalone Windows installer pipeline.

## Option 1 (Zero Local Setup): Automated GitHub Actions Windows Installer Build
You do **not** need Python, Node.js, or Inno Setup installed on your PC to produce `ExnessConfluenceTerminal-Setup-1.0.0.exe`:

1. Push this project repository to GitHub (including `.github/workflows/main.yml`).
2. Open your GitHub repository → **Actions** → **Build Windows x64 Standalone Installer** → click **Run workflow** (or push to `main`).
3. When the `windows-latest` job completes, download the **`ExnessConfluenceTerminal-Setup-1.0.0-win64`** artifact containing **`ExnessConfluenceTerminal-Setup-1.0.0.exe`**.
4. Run `ExnessConfluenceTerminal-Setup-1.0.0.exe` on Windows 10/11 x64 — it installs the Electron desktop app, bundled `node.exe` + `server.cjs`, React frontend, and standalone `mt5_bridge.exe` with **no manual Python or Node.js installation** required.

## Option 2: Building Directly on a Windows 10/11 x64 Build Machine
Prerequisites (build machine only):
- Node.js 20+
- Python 3.11 (x64)
- Inno Setup 6 (`C:\Program Files (x86)\Inno Setup 6\ISCC.exe`)

Run from PowerShell in the project root:
```powershell
powershell -ExecutionPolicy Bypass -File installer\build_windows_installer.ps1
```
Output: `release\ExnessConfluenceTerminal-Setup-1.0.0.exe`

## Running After Installation on Windows
1. Open your locally installed **Exness MetaTrader 5** terminal and sign in to your **DEMO** or **REAL** account.
2. Enable **Algo Trading** in the MT5 toolbar.
3. Launch **Exness Confluence Terminal** from the Desktop or Start Menu:
   - Automatically generates/loads your persistent 256-bit token in `%LOCALAPPDATA%\ExnessConfluenceTerminal\bridge_token.key`.
   - Automatically starts `mt5_bridge.exe` on `127.0.0.1:8765` and the bundled local Express server on `127.0.0.1:3000`.
   - Opens the responsive trading workstation in DEMO mode by default, with manual confirmation required to switch to REAL mode.
