# Automated Windows x64 Standalone Installer Build Script
# Produces: release\ExnessConfluenceTerminal-Setup-1.0.0.exe
# Target users require NO manual Python or Node.js installation.

$ErrorActionPreference = "Stop"

function Assert-LastExit {
    param([string]$StepName)
    if ($LASTEXITCODE -ne 0) {
        throw "$StepName failed with exit code $LASTEXITCODE"
    }
}

Write-Host "0/6 Cleaning previous installer artifacts..."
foreach ($dir in @("dist", "dist-server", "dist-bridge", "dist-runtime", "dist-electron", "release", ".venv-build")) {
    if (Test-Path $dir) {
        Remove-Item -Recurse -Force $dir
    }
}

Write-Host "1/6 Installing dependencies & building React frontend + standalone Express server..."
if (Test-Path "package-lock.json") {
    npm ci
    Assert-LastExit "npm ci"
} else {
    npm install
    Assert-LastExit "npm install"
}
npm run build
Assert-LastExit "npm run build"
New-Item -ItemType Directory -Force -Path dist-server | Out-Null
npx esbuild server.ts --bundle --platform=node --format=cjs --outfile=dist-server/server.cjs --external:vite --external:@tailwindcss/vite
Assert-LastExit "esbuild server bundle"
Copy-Item -Recurse -Force dist dist-server/dist
foreach ($folder in @("bridge", "desktop", "installer")) {
    if (Test-Path $folder) {
        Copy-Item -Recurse -Force $folder "dist-server/$folder"
    }
}
if (Test-Path "README_WINDOWS_BUILD.md") {
    Copy-Item -Force README_WINDOWS_BUILD.md dist-server/README_WINDOWS_BUILD.md
}

Write-Host "2/6 Building standalone mt5_bridge.exe with PyInstaller..."
python -m venv .venv-build
Assert-LastExit "python -m venv"
.\.venv-build\Scripts\python -m pip install --upgrade pip
Assert-LastExit "pip upgrade"
.\.venv-build\Scripts\pip install -r bridge/requirements.txt
Assert-LastExit "pip install bridge/requirements.txt"
.\.venv-build\Scripts\pyinstaller --clean --noconfirm --distpath dist-bridge installer/mt5_bridge.spec
Assert-LastExit "pyinstaller mt5_bridge.spec"
if (-not (Test-Path "dist-bridge\mt5_bridge.exe")) {
    throw "PyInstaller failed to produce dist-bridge\mt5_bridge.exe"
}

Write-Host "3/6 Bundling portable Node.js x64 runtime..."
New-Item -ItemType Directory -Force -Path dist-runtime | Out-Null
$nodePath = (Get-Command node).Source
Copy-Item -Force $nodePath dist-runtime/node.exe
if (-not (Test-Path "dist-runtime\node.exe")) {
    throw "Failed to bundle node.exe runtime"
}

Write-Host "4/6 Packaging Windows x64 Electron shell..."
npx --yes @electron/packager . ExnessConfluenceTerminal `
    --platform=win32 `
    --arch=x64 `
    --electron-version=34.3.0 `
    --out=dist-electron `
    --overwrite `
    --ignore="^/(node_modules|src|release|dist|dist-bridge|dist-runtime|dist-server|\.venv-build|\.git|\.github)"
Assert-LastExit "@electron/packager"
if (-not (Test-Path "dist-electron\ExnessConfluenceTerminal-win32-x64\ExnessConfluenceTerminal.exe")) {
    throw "Electron packager failed to produce ExnessConfluenceTerminal.exe"
}

Write-Host "5/6 Locating Inno Setup 6 compiler (ISCC.exe)..."
$isccCandidates = @(
    "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
    "C:\Program Files\Inno Setup 6\ISCC.exe"
)
$iscc = $isccCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) {
    $cmd = Get-Command iscc.exe -ErrorAction SilentlyContinue
    if ($cmd) { $iscc = $cmd.Source }
}
if (-not $iscc) {
    throw "Inno Setup 6 (ISCC.exe) not found. Install Inno Setup 6 before building the .exe installer."
}

Write-Host "6/6 Compiling release\ExnessConfluenceTerminal-Setup-1.0.0.exe..."
& $iscc installer/exness_terminal.iss
Assert-LastExit "ISCC installer build"

$installerPath = "release\ExnessConfluenceTerminal-Setup-1.0.0.exe"
if (-not (Test-Path $installerPath)) {
    throw "Expected installer was not created at $installerPath"
}

$sizeMb = [Math]::Round((Get-Item $installerPath).Length / 1MB, 2)
Write-Host "SUCCESS: Built $installerPath ($sizeMb MB)"
