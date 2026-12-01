# Exness Confluence Terminal

Independent Windows x64 desktop trading application and local MetaTrader 5 execution bridge for Exness.

## Key Features
- **Independent Local MT5 Execution Bridge (`bridge/mt5_bridge.py`)**: Connects directly to your locally installed Exness MetaTrader 5 terminal via `MetaTrader5`, bound strictly to `127.0.0.1:8765` with automatic 256-bit `X-Bridge-Token` generation stored in `%LOCALAPPDATA%\ExnessConfluenceTerminal\bridge_token.key`.
- **Standalone Electron Desktop App (`desktop/main.cjs`)**: Automatically launches the bundled `mt5_bridge.exe` and standalone Express backend (`server.cjs`) on startup—requiring no manual Python or Node.js installation by end users.
- **Deterministic Multi-Timeframe Confluence Engine (`src/engine/`)**: Closed-candle evaluation combining configurable EMA trend filters, SMA confirmation, hourly/daily pivot points, daily range boxes, average daily range (ADR), candle-body momentum, and volume-confirmed engulfing candles (> each of prior 5 closed bars).
- **Autonomous Risk & Account Safeguards (`src/engine/risk.ts`)**: Configurable 1% default risk per trade, broker stop/volume validation, free-margin checks, spread/slippage/stale-price limits, duplicate-order prevention, break-even and trailing stops, daily loss/drawdown limits, emergency stop, and manual DEMO/REAL switching with explicit confirmation.
- **Optional External AI Advisory (`server.ts`)**: Optional Gemini review that cannot override deterministic rules or risk controls.
- **Windows x64 Standalone Installer (`.github/workflows/main.yml`)**: Automated GitHub Actions workflow compiling `release/ExnessConfluenceTerminal-Setup-1.0.0.exe` via PyInstaller, `@electron/packager`, `esbuild`, and Inno Setup 6.

---

## Publishing to GitHub

1. **Create a new GitHub repository**:
   - Sign in to GitHub and click **New repository** (e.g., `exness-confluence-terminal`).
   - Leave **Add a README**, **.gitignore**, and **License** unchecked (this project already includes them).
   - Click **Create repository** and copy the repository HTTPS URL (e.g., `https://github.com/<your-username>/exness-confluence-terminal.git`).

2. **Initialize Git, verify no secrets are included, and push**:
   Run these commands from the project root directory:
   ```bash
   git init -b main
   git status
   git add .
   git commit -m "Initial commit: Exness Confluence Terminal and Windows x64 installer workflow"
   git remote add origin https://github.com/<your-username>/exness-confluence-terminal.git
   git push -u origin main
   ```
   > Check `git status` before committing to verify `.env`, `node_modules/`, `*.key`, and build outputs are excluded by `.gitignore`.

---

## Building & Downloading the Windows x64 Installer (`ExnessConfluenceTerminal-Setup-1.0.0.exe`)

You do **not** need Python, Node.js, or Inno Setup installed on your Windows PC. GitHub Actions builds the installer cleanly on a `windows-latest` runner:

1. Open your repository on GitHub and select the **Actions** tab.
2. In the left sidebar, click **Build Windows x64 Standalone Installer** (`.github/workflows/main.yml`).
3. Note: Pushing to `main` triggers the workflow automatically. You can also start it manually anytime by clicking **Run workflow → Run workflow**.
4. Wait for the `build-windows-installer` job to complete with a green checkmark.
5. Scroll down to **Artifacts** on the completed workflow run page and click **`ExnessConfluenceTerminal-Setup-1.0.0-win64`** to download the ZIP containing **`ExnessConfluenceTerminal-Setup-1.0.0.exe`**.
6. *(Optional)* To publish it under GitHub **Releases**, push a version tag:
   ```bash
   git tag v1.0.0
   git push origin v1.0.0
   ```

---

## Installing & Running on Windows 10/11 (x64)

1. Extract and run **`ExnessConfluenceTerminal-Setup-1.0.0.exe`**.
2. Open your locally installed **Exness MetaTrader 5** terminal, log into your **DEMO** (or **REAL**) account, and enable **Algo Trading**.
3. Launch **Exness Confluence Terminal** from the Desktop or Start Menu:
   - The app automatically starts `mt5_bridge.exe` and the local backend.
   - It opens in **DEMO** mode by default. Switching to **REAL** requires manual confirmation and matching account verification in MT5.
