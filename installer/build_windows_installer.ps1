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
foreach ($dir in @("build", "dist", "dist-server", "dist-bridge", "dist-runtime", "dist-electron", "release", ".venv-build")) {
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

Write-Host "2/6 Building standalone mt5_bridge.exe with PyInstaller (clean 64-bit Python venv)..."
python -c "import platform, struct; assert struct.calcsize('P') * 8 == 64, f'Expected 64-bit Python, got {platform.architecture()}'; print('Host Python:', platform.python_version(), platform.architecture()[0])"
Assert-LastExit "64-bit Python check"

python -m venv .venv-build
Assert-LastExit "python -m venv"
.\.venv-build\Scripts\python -m pip install --upgrade pip
Assert-LastExit "pip upgrade"
.\.venv-build\Scripts\pip install --no-cache-dir -r bridge/requirements.txt
Assert-LastExit "pip install bridge/requirements.txt"

.\.venv-build\Scripts\python -c "import numpy, numpy._core.multiarray, MetaTrader5, fastapi, uvicorn, pydantic; print('Pinned deps OK:', 'numpy=' + numpy.__version__, 'mt5=' + MetaTrader5.__version__, 'fastapi=' + fastapi.__version__, 'pydantic=' + pydantic.__version__)"
Assert-LastExit "pre-bundle Python import verification"

.\.venv-build\Scripts\pyinstaller --clean --noconfirm --distpath dist-bridge installer/mt5_bridge.spec
Assert-LastExit "pyinstaller mt5_bridge.spec"
$builtBridgeExe = "dist-bridge\mt5_bridge\mt5_bridge.exe"
$builtBridgeInternal = "dist-bridge\mt5_bridge\_internal"
if (-not (Test-Path $builtBridgeExe)) {
    throw "PyInstaller failed to produce $builtBridgeExe"
}
if (-not (Test-Path (Join-Path $builtBridgeInternal "numpy\_core"))) {
    throw "PyInstaller output missing NumPy _internal\numpy\_core directory"
}
if (-not (Test-Path (Join-Path $builtBridgeInternal "MetaTrader5"))) {
    throw "PyInstaller output missing MetaTrader5 _internal\MetaTrader5 directory"
}

Write-Host "2b/6 Smoke-testing packaged mt5_bridge.exe (frozen imports + /health endpoint)..."
$smokeJson = Join-Path $env:TEMP "mt5_bridge_smoke.json"
if (Test-Path $smokeJson) { Remove-Item -Force $smokeJson }
$selfTestProc = Start-Process -FilePath (Resolve-Path $builtBridgeExe).Path `
    -ArgumentList "--self-test", "--self-test-out", $smokeJson `
    -Wait -PassThru -WindowStyle Hidden
if ($selfTestProc.ExitCode -ne 0 -or -not (Test-Path $smokeJson)) {
    throw "Packaged mt5_bridge.exe --self-test failed (exit code $($selfTestProc.ExitCode))"
}
$smokeData = Get-Content -Raw $smokeJson | ConvertFrom-Json
if (-not $smokeData.ok -or -not $smokeData.frozen) {
    throw "Packaged mt5_bridge.exe self-test JSON did not confirm frozen runtime success"
}
Write-Host ("Packaged frozen imports verified: numpy={0}, MetaTrader5={1}, fastapi={2}" -f $smokeData.numpyVersion, $smokeData.mt5Version, $smokeData.fastapiVersion)

$smokePort = 8765
$portInUse = $false
try {
    $tcpCheck = [System.Net.Sockets.TcpClient]::new()
    $iar = $tcpCheck.BeginConnect("127.0.0.1", $smokePort, $null, $null)
    if ($iar.AsyncWaitHandle.WaitOne(250, $false) -and $tcpCheck.Connected) {
        $portInUse = $true
    }
    $tcpCheck.Close()
} catch {}

if ($portInUse) {
    if ($env:GITHUB_ACTIONS -eq "true") {
        throw "Authoritative bridge port 127.0.0.1:8765 is unexpectedly in use on CI runner."
    }
    $ephemeral = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $ephemeral.Start()
    $smokePort = $ephemeral.LocalEndpoint.Port
    $ephemeral.Stop()
    Write-Host "[WARN] Port 8765 is currently occupied by an active local session; smoke-testing on temporary free port $smokePort (installed app always uses 8765)."
}

$smokeToken = -join ((1..32) | ForEach-Object { "{0:x2}" -f (Get-Random -Maximum 256) })
$env:MT5_BRIDGE_TOKEN = $smokeToken
$bridgeProc = Start-Process -FilePath (Resolve-Path $builtBridgeExe).Path `
    -ArgumentList "--host", "127.0.0.1", "--port", "$smokePort" `
    -PassThru -WindowStyle Hidden
try {
    $bridgeReady = $false
    for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Milliseconds 500
        if ($bridgeProc.HasExited) {
            throw "Packaged mt5_bridge.exe exited prematurely with code $($bridgeProc.ExitCode)"
        }
        try {
            $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$smokePort/health?allow_offline=1" `
                -Headers @{ "X-Bridge-Token" = $smokeToken } `
                -UseBasicParsing
            if ($resp.StatusCode -eq 200) {
                $body = $resp.Content | ConvertFrom-Json
                Write-Host ("Packaged mt5_bridge.exe /health?allow_offline=1 responded 200 on 127.0.0.1:{0}: status={1}, numpy={2}, mt5={3}" -f $smokePort, $body.status, $body.numpyVersion, $body.mt5PackageVersion)
                $bridgeReady = $true
                break
            }
        } catch {}
    }
    if (-not $bridgeReady) {
        throw "Packaged mt5_bridge.exe failed to respond on /health within timeout"
    }

    # Verify /health rejects missing auth token (401) and responds cleanly with token
    $authRejected = $false
    try {
        Invoke-WebRequest -Uri "http://127.0.0.1:$smokePort/health" -UseBasicParsing | Out-Null
    } catch {
        if ($_.Exception.Response.StatusCode.value__ -eq 401) {
            $authRejected = $true
        }
    }
    if (-not $authRejected) {
        throw "Expected unauthenticated /health request to return HTTP 401"
    }

    try {
        $liveResp = Invoke-WebRequest -Uri "http://127.0.0.1:$smokePort/health" `
            -Headers @{ "X-Bridge-Token" = $smokeToken } `
            -UseBasicParsing
        Write-Host "Packaged mt5_bridge.exe /health responded 200 (MT5 terminal connected)."
    } catch {
        $code = $_.Exception.Response.StatusCode.value__
        if ($code -ne 503) {
            throw "Unexpected /health status code without MT5 terminal: $code"
        }
        Write-Host "Packaged mt5_bridge.exe /health responded HTTP 503 (expected when Exness MT5 desktop is not installed on CI runner)."
    }
} finally {
    if ($bridgeProc -and -not $bridgeProc.HasExited) {
        Stop-Process -Id $bridgeProc.Id -Force
    }
    Remove-Item Env:MT5_BRIDGE_TOKEN -ErrorAction SilentlyContinue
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
