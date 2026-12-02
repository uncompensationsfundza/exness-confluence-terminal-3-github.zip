# -*- mode: python ; coding: utf-8 -*-
import sys
from PyInstaller.utils.hooks import (
    collect_all,
    collect_delvewheel_libs_directory,
    collect_dynamic_libs,
    collect_submodules,
    copy_metadata,
)

block_cipher = None

datas = []
binaries = []
hiddenimports = [
    'numpy',
    'numpy._core',
    'numpy._core.multiarray',
    'numpy._core._multiarray_umath',
    'numpy._core._dtype_ctypes',
    'numpy._core._exceptions',
    'numpy._core._multiarray_tests',
    'numpy._core.umath',
    'numpy.core',
    'numpy.core.multiarray',
    'numpy.core._multiarray_umath',
    'numpy.linalg',
    'numpy.linalg._umath_linalg',
    'numpy.fft',
    'numpy.random',
    'MetaTrader5',
    'MetaTrader5._core',
    'fastapi',
    'starlette',
    'pydantic',
    'pydantic_core',
    'anyio',
    'anyio._backends._asyncio',
    'uvicorn',
    'uvicorn.logging',
    'uvicorn.loops',
    'uvicorn.loops.auto',
    'uvicorn.loops.asyncio',
    'uvicorn.protocols',
    'uvicorn.protocols.http',
    'uvicorn.protocols.http.auto',
    'uvicorn.protocols.http.h11_impl',
    'uvicorn.lifespan',
    'uvicorn.lifespan.on',
    'h11',
]

# Explicitly collect all modules, compiled C extensions (.pyd), data files, DLLs, and package metadata
for pkg in ('numpy', 'MetaTrader5', 'pydantic', 'pydantic_core', 'fastapi', 'starlette', 'uvicorn'):
    pkg_datas, pkg_binaries, pkg_hidden = collect_all(pkg)
    datas += pkg_datas
    binaries += pkg_binaries
    hiddenimports += pkg_hidden

datas += copy_metadata('numpy')
datas += copy_metadata('MetaTrader5')

binaries += collect_dynamic_libs('numpy')
binaries += collect_dynamic_libs('MetaTrader5')
hiddenimports += collect_submodules('numpy')
hiddenimports += collect_submodules('MetaTrader5')

if sys.platform == 'win32':
    datas, binaries = collect_delvewheel_libs_directory('numpy', datas=datas, binaries=binaries)

# Deduplicate while preserving order
hiddenimports = list(dict.fromkeys(hiddenimports))
datas = list(dict.fromkeys(datas))
binaries = list(dict.fromkeys(binaries))

a = Analysis(
    ['../bridge/mt5_bridge.py'],
    pathex=[],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)
pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='mt5_bridge',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.zipfiles,
    a.datas,
    strip=False,
    upx=False,
    name='mt5_bridge',
)
