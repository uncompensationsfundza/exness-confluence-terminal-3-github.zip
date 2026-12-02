param(
    [string]$InstallDir = "$env:LOCALAPPDATA\Programs\ExnessConfluenceTerminal",
    [int]$BridgePort = 8765,
    [int]$ServerPort = 3000
)

$ErrorActionPreference = "Stop"

Write-Host "=== Exness Confluence Terminal — Windows Standalone & MT5 IPC Verification ==="

$electronExe = Join-Path $InstallDir "ExnessConfluenceTerminal.exe"
$bridgeExe = Join-Path $InstallDir "resources\bridge\mt5_bridge.exe"
$bridgeNumpy = Join-Path $InstallDir "resources\bridge\_internal\numpy\_core"
$bridgeMt5 = Join-Path $InstallDir "resources\bridge\_internal\MetaTrader5"
$nodeExe = Join-Path $InstallDir "resources\runtime\node.exe"
$serverEntry = Join-Path $InstallDir "resources\server\server.cjs"
$uiIndex = Join-Path $InstallDir "resources\server\dist\index.html"

foreach ($p in @($electronExe, $bridgeExe, $bridgeNumpy, $bridgeMt5, $nodeExe, $serverEntry, $uiIndex)) {
    if (-not (Test-Path $p)) {
        throw "Missing installed runtime component: $p"
    }
}
Write-Host "[1/6] Verified all installed standalone binaries & assets in $InstallDir"

# Run packaged bridge frozen import self-test
$selfTestJson = Join-Path $env:TEMP "ect_mt5_self_test.json"
if (Test-Path $selfTestJson) { Remove-Item -Force $selfTestJson }
$stProc = Start-Process -FilePath $bridgeExe -ArgumentList "--self-test", "--self-test-out", $selfTestJson -Wait -PassThru -WindowStyle Hidden
if ($stProc.ExitCode -ne 0 -or -not (Test-Path $selfTestJson)) {
    throw "Packaged mt5_bridge.exe --self-test failed (exit $($stProc.ExitCode))"
}
$stData = Get-Content -Raw $selfTestJson | ConvertFrom-Json
if (-not $stData.ok -or -not $stData.frozen) {
    throw "mt5_bridge.exe --self-test did not confirm frozen NumPy/MetaTrader5/FastAPI runtime"
}
Write-Host ("[2/6] Packaged mt5_bridge.exe --self-test PASSED (numpy={0}, MetaTrader5={1}, fastapi={2})" -f $stData.numpyVersion, $stData.mt5Version, $stData.fastapiVersion)

# Verify local bridge token file & log redaction
$appDataDir = Join-Path $env:LOCALAPPDATA "ExnessConfluenceTerminal"
$tokenPath = Join-Path $appDataDir "bridge_token.key"
$bridgeHeaders = @{}
if (Test-Path $tokenPath) {
    $token = (Get-Content -Raw $tokenPath).Trim()
    if ($token.Length -lt 32) {
        throw "Local bridge_token.key exists but is shorter than expected 256-bit hex secret"
    }
    $bridgeHeaders["X-Bridge-Token"] = $token
    Write-Host "[3/6] Verified local bridge token stored in $tokenPath ($($token.Length) chars)"

    $logsDir = Join-Path $appDataDir "logs"
    if (Test-Path $logsDir) {
        $leaks = Get-ChildItem -Path $logsDir -Filter "*.log" -ErrorAction SilentlyContinue | Select-String -SimpleMatch $token
        if ($leaks) {
            throw "SECURITY FAILURE: Raw bridge token found in log file $($leaks[0].Path)"
        }
        Write-Host "      Confirmed raw bridge token does not appear in $logsDir\*.log"
    }
} else {
    Write-Host "[3/6] bridge_token.key not yet created (launch ExnessConfluenceTerminal.exe once to generate it)"
}

# Verify live Windows MetaTrader 5 IPC endpoints on local bridge
if ($bridgeHeaders.Count -gt 0) {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$BridgePort/health" -Headers $bridgeHeaders -TimeoutSec 10
    if ($health.status -ne "CONNECTED" -or -not $health.terminalConnected) {
        throw "MT5 terminal is not connected on local bridge (/health status=$($health.status))"
    }
    Write-Host ("[4/6] Live Windows MT5 IPC /health CONNECTED: {0} (build {1}, mode={2})" -f $health.terminalPath, $health.terminalBuild, $health.accountTradeMode)

    $account = Invoke-RestMethod -Uri "http://127.0.0.1:$BridgePort/account" -Headers $bridgeHeaders -TimeoutSec 10
    Write-Host ("      Account #{0} ({1}): Balance={2} {3}, Equity={4}, RealizedToday={5}, Floating={6}" -f $account.login, $account.server, $account.balance, $account.currency, $account.equity, $account.realizedPnlToday, $account.floatingPnl)

    $symbolsRes = Invoke-RestMethod -Uri "http://127.0.0.1:$BridgePort/symbols?limit=20" -Headers $bridgeHeaders -TimeoutSec 15
    if (-not $symbolsRes.symbols -or $symbolsRes.symbols.Count -eq 0) {
        throw "MT5 /symbols returned 0 Market Watch symbols"
    }
    $firstSym = $symbolsRes.symbols[0]
    Write-Host ("      Market Watch symbols returned: {0} (first={1} bid={2} ask={3})" -f $symbolsRes.symbols.Count, $firstSym.symbol, $firstSym.bid, $firstSym.ask)

    $candlesRes = Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/candles/{1}?timeframe=H1&count=120" -f $BridgePort, [Uri]::EscapeDataString($firstSym.symbol)) -Headers $bridgeHeaders -TimeoutSec 15
    if (-not $candlesRes.candles -or $candlesRes.candles.Count -lt 30) {
        throw "MT5 /candles returned insufficient bars for $($firstSym.symbol)"
    }
    Write-Host ("      Historical H1 candles verified for {0}: {1} bars" -f $firstSym.symbol, $candlesRes.candles.Count)

    $posRes = Invoke-RestMethod -Uri "http://127.0.0.1:$BridgePort/positions" -Headers $bridgeHeaders -TimeoutSec 10
    Write-Host ("[5/6] Live MT5 positions queried successfully ({0} open positions, {1} pending orders)" -f $posRes.positions.Count, $posRes.orders.Count)

    # Verify bundled server scanner reflects MT5_LOCAL_BRIDGE and never silently falls back to sandbox
    $ws = Invoke-RestMethod -Uri "http://127.0.0.1:$ServerPort/api/workspace" -TimeoutSec 10
    if ($ws.risk.riskPerTradePct -ne 1.0) {
        throw "Expected riskPerTradePct=1.0, found $($ws.risk.riskPerTradePct)"
    }
    $scan = Invoke-RestMethod -Uri "http://127.0.0.1:$ServerPort/api/market/scan" -TimeoutSec 30
    if ($scan.dataSource -ne "MT5_LOCAL_BRIDGE") {
        throw "Expected scanner dataSource=MT5_LOCAL_BRIDGE, found $($scan.dataSource) (error=$($scan.dataError))"
    }
    Write-Host ("[6/6] Live Scanner verified: dataSource={0}, markets={1}, riskPerTradePct={2}%" -f $scan.dataSource, $scan.count, $ws.risk.riskPerTradePct)
}
