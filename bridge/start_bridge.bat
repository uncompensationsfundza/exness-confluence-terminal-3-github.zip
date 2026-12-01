@echo off
setlocal
title Exness Confluence - Independent MT5 Local Bridge

cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Python 3.10+ not found in PATH. Install Python or use the standalone Windows installer.
  pause
  exit /b 1
)

if not exist ".venv" (
  echo Creating isolated virtual environment for Exness Confluence MT5 Bridge...
  python -m venv .venv
  call .venv\Scripts\activate.bat
  pip install --upgrade pip
  pip install -r requirements.txt
) else (
  call .venv\Scripts\activate.bat
)

echo Starting independent Exness MT5 bridge on http://127.0.0.1:8765 ...
python mt5_bridge.py
pause
