"""
Exness MetaTrader 5 Local Execution Bridge
------------------------------------------
Binds strictly to 127.0.0.1 (loopback) and requires X-Bridge-Token authentication.
Connects directly to the locally installed Exness MetaTrader 5 terminal via the
official MetaTrader5 Python package.

Packaged into a standalone mt5_bridge.exe via PyInstaller so end users do NOT
need Python installed on Windows.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hmac
import json
import os
import secrets
import sys
import threading
import time
from typing import Dict, List, Literal, Optional

for _stream_name in ("stdout", "stderr"):
    _stream = getattr(sys, _stream_name, None)
    if _stream is not None and hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

import numpy as np
import numpy._core
import numpy._core.multiarray
import numpy._core._multiarray_umath
import MetaTrader5 as mt5
import fastapi
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from pydantic import BaseModel, Field
import uvicorn


def get_token_file_path() -> str:
    app_data = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    token_dir = os.path.join(app_data, "ExnessConfluenceTerminal")
    os.makedirs(token_dir, exist_ok=True)
    return os.path.join(token_dir, "bridge_token.key")


def load_or_create_bridge_token(rotate: bool = False) -> str:
    env_token = os.environ.get("MT5_BRIDGE_TOKEN", "").strip()
    if env_token and not rotate:
        return env_token

    token_path = get_token_file_path()
    if not rotate and os.path.exists(token_path):
        with open(token_path, "r", encoding="utf-8") as fh:
            existing = fh.read().strip()
            if existing:
                return existing

    generated = secrets.token_hex(32)  # 256-bit cryptographic secret (64 hex chars)
    with open(token_path, "w", encoding="utf-8") as fh:
        fh.write(generated)
    return generated


def resolve_default_bridge_port() -> int:
    raw = os.environ.get("MT5_BRIDGE_PORT", "").strip()
    if not raw:
        return 8765
    try:
        parsed = int(raw)
        if 1 <= parsed <= 65535:
            return parsed
    except ValueError:
        pass
    return 8765


BRIDGE_TOKEN = load_or_create_bridge_token()
BRIDGE_HOST = "127.0.0.1"
BRIDGE_PORT = resolve_default_bridge_port()
ACTIVE_BRIDGE_HOST = BRIDGE_HOST
ACTIVE_BRIDGE_PORT = BRIDGE_PORT
ARMED_BRIDGE_MODE: Literal["DEMO", "REAL"] = "DEMO"

# In-memory idempotency guard against duplicate order requests
RECENT_IDEMPOTENCY_KEYS: Dict[str, float] = {}
IDEMPOTENCY_TTL_SEC = 300.0

TIMEFRAME_MAP = {
    "M5": mt5.TIMEFRAME_M5,
    "M15": mt5.TIMEFRAME_M15,
    "M30": mt5.TIMEFRAME_M30,
    "H1": mt5.TIMEFRAME_H1,
    "H4": mt5.TIMEFRAME_H4,
    "D1": mt5.TIMEFRAME_D1,
}

TF_SECONDS = {
    "M5": 300,
    "M15": 900,
    "M30": 1800,
    "H1": 3600,
    "H4": 14400,
    "D1": 86400,
}


# MetaTrader5's Windows IPC pipe is not thread-safe across concurrent FastAPI threadpool workers.
MT5_IPC_LOCK = threading.RLock()


def verify_local_auth(
    request: Request,
    x_bridge_token: Optional[str] = Header(default=None),
) -> None:
    client_host = request.client.host if request.client else ""
    if client_host not in ("127.0.0.1", "::1", "localhost"):
        raise HTTPException(status_code=403, detail="Loopback connections only")
    if not x_bridge_token or not hmac.compare_digest(x_bridge_token, BRIDGE_TOKEN):
        raise HTTPException(status_code=401, detail="Invalid or missing X-Bridge-Token")


def ensure_mt5_initialized() -> None:
    terminal_path = os.environ.get("MT5_TERMINAL_PATH", "").strip()
    with MT5_IPC_LOCK:
        if mt5.terminal_info() is not None:
            return
        ok = mt5.initialize(path=terminal_path) if terminal_path else mt5.initialize()
        if not ok:
            code, msg = mt5.last_error()
            raise HTTPException(
                status_code=503,
                detail=f"MT5 initialize failed ({code}): {msg}. Ensure Exness MT5 terminal is installed and running.",
            )


def classify_symbol(name: str, path: str) -> str:
    upper = f"{name} {path}".upper()
    if "XAU" in upper or "XAG" in upper or "METAL" in upper:
        return "METALS"
    if "BTC" in upper or "ETH" in upper or "LTC" in upper or "XRP" in upper or "CRYPTO" in upper:
        return "CRYPTO"
    if "OIL" in upper or "XTI" in upper or "XBR" in upper or "NGAS" in upper or "ENERG" in upper:
        return "ENERGIES"
    if "US30" in upper or "US500" in upper or "USTEC" in upper or "DE40" in upper or "UK100" in upper or "IND" in upper:
        return "INDICES"
    return "FOREX"


def map_trade_mode(mode_int: int) -> Literal["DEMO", "REAL"]:
    if mode_int == mt5.ACCOUNT_TRADE_MODE_REAL:
        return "REAL"
    return "DEMO"


from contextlib import asynccontextmanager


@asynccontextmanager
async def bridge_lifespan(_app: FastAPI):
    if sys.stdout is not None:
        print(
            f"[INFO] Exness MT5 HTTP bridge listening on http://{ACTIVE_BRIDGE_HOST}:{ACTIVE_BRIDGE_PORT} (pid={os.getpid()})",
            flush=True,
        )
    yield


app = FastAPI(
    title="Exness MT5 Local Execution Bridge",
    version="1.0.0",
    lifespan=bridge_lifespan,
)


class OrderSendRequest(BaseModel):
    symbol: str
    direction: Literal["BUY", "SELL"]
    volume: float = Field(gt=0)
    stopLoss: float = Field(gt=0)
    takeProfit: float = Field(gt=0)
    maxSlippagePoints: int = Field(default=15, ge=0, le=500)
    maxSpreadPoints: int = Field(default=50, ge=0, le=5000)
    expectedAccountMode: Literal["DEMO", "REAL"]
    magic: int = Field(default=20261201)
    comment: str = Field(default="ExnessConfluence", max_length=31)
    idempotencyKey: str = Field(min_length=8, max_length=128)


class ModifyPositionRequest(BaseModel):
    ticket: int
    stopLoss: float = Field(gt=0)
    takeProfit: float = Field(gt=0)


class ClosePositionRequest(BaseModel):
    ticket: int
    deviation: int = Field(default=20, ge=0, le=500)


class SwitchAccountRequest(BaseModel):
    mode: Literal["DEMO", "REAL"]
    confirmPhrase: str = Field(default="")
    login: Optional[int] = None
    password: Optional[str] = None
    server: Optional[str] = None


def build_offline_health_payload(
    *,
    terminal_path: str = "",
    terminal_build: int = 0,
    mt5_trade_allowed: bool = False,
    algo_trading_enabled: bool = False,
    account_login: Optional[int] = None,
    account_server: Optional[str] = None,
    account_trade_mode: Literal["DEMO", "REAL"] = ARMED_BRIDGE_MODE,
    mt5_init_in_progress: bool = False,
) -> dict:
    return {
        "status": "BRIDGE_READY_MT5_OFFLINE",
        "bridgeReady": True,
        "terminalConnected": False,
        "mt5InitInProgress": mt5_init_in_progress,
        "bridgeHost": ACTIVE_BRIDGE_HOST,
        "bridgePort": ACTIVE_BRIDGE_PORT,
        "terminalPath": terminal_path,
        "terminalBuild": terminal_build,
        "mt5TradeAllowed": mt5_trade_allowed,
        "algoTradingEnabledInMt5": algo_trading_enabled,
        "accountLogin": account_login,
        "accountServer": account_server,
        "accountTradeMode": account_trade_mode,
        "armedBridgeMode": ARMED_BRIDGE_MODE,
        "numpyVersion": getattr(np, "__version__", "unknown"),
        "mt5PackageVersion": getattr(mt5, "__version__", "unknown"),
        "serverTimeMs": int(time.time() * 1000),
    }


@app.get("/health", dependencies=[Depends(verify_local_auth)])
def health(allow_offline: bool = Query(default=False)):
    if allow_offline:
        # Startup / liveness probes must respond immediately without blocking on Windows MT5 IPC startup.
        acquired = MT5_IPC_LOCK.acquire(blocking=False)
        if not acquired:
            return build_offline_health_payload(mt5_init_in_progress=True)
        try:
            term = mt5.terminal_info()
            acc = mt5.account_info() if term is not None else None
            if term is None or acc is None:
                return build_offline_health_payload(
                    terminal_path=term.path if term else "",
                    terminal_build=term.build if term else 0,
                )
            if not bool(term.connected):
                return build_offline_health_payload(
                    terminal_path=term.path,
                    terminal_build=term.build,
                    mt5_trade_allowed=bool(acc.trade_allowed),
                    algo_trading_enabled=bool(term.trade_allowed),
                    account_login=int(acc.login),
                    account_server=str(acc.server),
                    account_trade_mode=map_trade_mode(acc.trade_mode),
                )
            return {
                "status": "CONNECTED",
                "bridgeReady": True,
                "terminalConnected": True,
                "bridgeHost": ACTIVE_BRIDGE_HOST,
                "bridgePort": ACTIVE_BRIDGE_PORT,
                "terminalPath": term.path,
                "terminalBuild": term.build,
                "mt5TradeAllowed": bool(acc.trade_allowed),
                "algoTradingEnabledInMt5": bool(term.trade_allowed),
                "accountLogin": int(acc.login),
                "accountServer": str(acc.server),
                "accountTradeMode": map_trade_mode(acc.trade_mode),
                "armedBridgeMode": ARMED_BRIDGE_MODE,
                "numpyVersion": getattr(np, "__version__", "unknown"),
                "mt5PackageVersion": getattr(mt5, "__version__", "unknown"),
                "serverTimeMs": int(time.time() * 1000),
            }
        finally:
            MT5_IPC_LOCK.release()

    with MT5_IPC_LOCK:
        ensure_mt5_initialized()
        term = mt5.terminal_info()
        acc = mt5.account_info()
        if term is None or acc is None:
            raise HTTPException(status_code=503, detail="MT5 terminal or account unavailable (not signed in)")
        if not bool(term.connected):
            raise HTTPException(
                status_code=503,
                detail=f"MT5 terminal at {term.path} is disconnected from broker server {acc.server} (account #{acc.login}).",
            )
        return {
            "status": "CONNECTED",
            "bridgeReady": True,
            "terminalConnected": True,
            "bridgeHost": ACTIVE_BRIDGE_HOST,
            "bridgePort": ACTIVE_BRIDGE_PORT,
            "terminalPath": term.path,
            "terminalBuild": term.build,
            "mt5TradeAllowed": bool(acc.trade_allowed),
            "algoTradingEnabledInMt5": bool(term.trade_allowed),
            "accountLogin": int(acc.login),
            "accountServer": str(acc.server),
            "accountTradeMode": map_trade_mode(acc.trade_mode),
            "armedBridgeMode": ARMED_BRIDGE_MODE,
            "numpyVersion": getattr(np, "__version__", "unknown"),
            "mt5PackageVersion": getattr(mt5, "__version__", "unknown"),
            "serverTimeMs": int(time.time() * 1000),
        }


@app.post("/account/switch", dependencies=[Depends(verify_local_auth)])
def switch_account(req: SwitchAccountRequest):
    global ARMED_BRIDGE_MODE
    with MT5_IPC_LOCK:
        ensure_mt5_initialized()

        if req.mode == "REAL" and req.confirmPhrase.strip() != "ENABLE REAL EXECUTION":
            raise HTTPException(
                status_code=400,
                detail='Switching bridge to REAL requires confirmPhrase="ENABLE REAL EXECUTION".',
            )

        if req.login is not None and req.password is not None and req.server is not None:
            ok = mt5.login(login=req.login, password=req.password, server=req.server)
            if not ok:
                code, msg = mt5.last_error()
                raise HTTPException(status_code=400, detail=f"MT5 login failed ({code}): {msg}")

        acc = mt5.account_info()
        if acc is None:
            raise HTTPException(status_code=503, detail="MT5 account unavailable after switch")

        actual_mode = map_trade_mode(acc.trade_mode)
        if actual_mode != req.mode:
            raise HTTPException(
                status_code=409,
                detail=f"Connected Exness MT5 account #{acc.login} is {actual_mode}, not {req.mode}. Switch accounts in MT5 or provide {req.mode} login credentials.",
            )

        ARMED_BRIDGE_MODE = req.mode
        return {
            "armedBridgeMode": ARMED_BRIDGE_MODE,
            "login": acc.login,
            "server": acc.server,
            "tradeMode": actual_mode,
        }


@app.get("/account", dependencies=[Depends(verify_local_auth)])
def account():
    with MT5_IPC_LOCK:
        ensure_mt5_initialized()
        term = mt5.terminal_info()
        acc = mt5.account_info()
        if term is None or acc is None:
            raise HTTPException(status_code=503, detail="MT5 account_info() returned None")
        if not bool(term.connected):
            raise HTTPException(
                status_code=503,
                detail=f"MT5 terminal is offline from broker server {acc.server} (account #{acc.login}).",
            )

        realized_pnl_today = 0.0
        try:
            now_utc = datetime.now(timezone.utc)
            day_start_utc = now_utc.replace(hour=0, minute=0, second=0, microsecond=0)
            deals = mt5.history_deals_get(day_start_utc, now_utc)
            if deals:
                out_entries = {getattr(mt5, "DEAL_ENTRY_OUT", 1), getattr(mt5, "DEAL_ENTRY_INOUT", 2)}
                trade_types = {getattr(mt5, "DEAL_TYPE_BUY", 0), getattr(mt5, "DEAL_TYPE_SELL", 1)}
                for d in deals:
                    if getattr(d, "entry", None) in out_entries and getattr(d, "type", None) in trade_types:
                        realized_pnl_today += (
                            float(getattr(d, "profit", 0.0) or 0.0)
                            + float(getattr(d, "swap", 0.0) or 0.0)
                            + float(getattr(d, "commission", 0.0) or 0.0)
                            + float(getattr(d, "fee", 0.0) or 0.0)
                        )
        except Exception:
            realized_pnl_today = 0.0

        balance = float(acc.balance)
        equity = float(acc.equity)
        floating_pnl = float(getattr(acc, "profit", equity - balance) or (equity - balance))

        return {
            "login": acc.login,
            "server": acc.server,
            "name": acc.name,
            "currency": acc.currency,
            "leverage": acc.leverage,
            "balance": balance,
            "equity": equity,
            "margin": float(acc.margin),
            "freeMargin": float(acc.margin_free),
            "marginLevel": float(acc.margin_level or 0.0),
            "realizedPnlToday": round(realized_pnl_today, 2),
            "floatingPnl": round(floating_pnl, 2),
            "tradeMode": map_trade_mode(acc.trade_mode),
        }


DEFAULT_STARTER_SYMBOLS = (
    "XAUUSDm", "XAUUSD", "XAUUSDc", "XAUUSDz",
    "EURUSDm", "GBPUSDm", "USDJPYm", "USDCHFm", "AUDUSDm", "USDCADm", "NZDUSDm",
    "EURJPYm", "GBPJPYm", "XAGUSDm", "BTCUSDm", "US500m", "USOILm",
    "EURUSD", "GBPUSD", "USDJPY", "BTCUSD",
)


def is_xauusd_symbol(sym_info) -> bool:
    name_upper = str(getattr(sym_info, "name", "") or "").upper()
    if name_upper == "XAUUSD" or name_upper.startswith("XAUUSD"):
        return True
    base = str(getattr(sym_info, "currency_base", "") or "").upper()
    profit = str(getattr(sym_info, "currency_profit", "") or "").upper()
    return base == "XAU" and profit == "USD"


def symbol_priority_key(sym_info) -> tuple:
    name = str(getattr(sym_info, "name", "") or "")
    name_upper = name.upper()
    if is_xauusd_symbol(sym_info):
        # Put exact XAUUSDm / XAUUSD / shortest XAUUSD match right at the top
        return (0, len(name), name_upper)
    for idx, starter in enumerate(DEFAULT_STARTER_SYMBOLS):
        if name_upper == starter.upper():
            return (1, idx, name_upper)
    return (2, 0, name_upper)


@app.get("/symbols", dependencies=[Depends(verify_local_auth)])
def symbols(limit: int = Query(default=60, ge=1, le=500)):
    with MT5_IPC_LOCK:
        ensure_mt5_initialized()
        term = mt5.terminal_info()
        acc = mt5.account_info()
        if term is None or acc is None or not bool(term.connected):
            raise HTTPException(status_code=503, detail="MT5 terminal is disconnected from Exness server.")

        all_syms = mt5.symbols_get()
        if all_syms is None:
            code, msg = mt5.last_error()
            raise HTTPException(
                status_code=503,
                detail=f"mt5.symbols_get() failed ({code}): {msg}",
            )

        tradable = [s for s in all_syms if s.trade_mode != mt5.SYMBOL_TRADE_MODE_DISABLED]
        visible_syms = [s for s in tradable if s.visible]
        hidden_by_name = {s.name: s for s in tradable if not s.visible}
        newly_selected = False

        # Always guarantee at least one live Exness XAUUSD* symbol is selected & visible in Market Watch
        # regardless of broker suffix (e.g., XAUUSDm, XAUUSD, XAUUSDc, XAUUSDz) or Market Watch size.
        visible_xau = [s for s in visible_syms if is_xauusd_symbol(s)]
        if not visible_xau:
            hidden_xau = sorted(
                [s for s in tradable if not s.visible and is_xauusd_symbol(s)],
                key=lambda item: (
                    0 if item.trade_mode == mt5.SYMBOL_TRADE_MODE_FULL else 1,
                    len(item.name),
                    item.name.upper(),
                ),
            )
            for xau_cand in hidden_xau:
                if mt5.symbol_select(xau_cand.name, True):
                    newly_selected = True
                    hidden_by_name.pop(xau_cand.name, None)
                    refreshed = mt5.symbol_info(xau_cand.name) or xau_cand
                    visible_syms.append(refreshed)
                    break

        # Auto-select curated starter majors when Market Watch has fewer than 12 visible symbols.
        auto_selected = 0
        if len(visible_syms) < 12:
            for starter_name in DEFAULT_STARTER_SYMBOLS:
                if len(visible_syms) + auto_selected >= 12:
                    break
                if starter_name in hidden_by_name:
                    if mt5.symbol_select(starter_name, True):
                        newly_selected = True
                        auto_selected += 1
                        s_added = hidden_by_name.pop(starter_name)
                        visible_syms.append(mt5.symbol_info(s_added.name) or s_added)

            if len(visible_syms) < 12:
                for s in sorted(hidden_by_name.values(), key=lambda item: item.name):
                    if len(visible_syms) >= 12:
                        break
                    if mt5.symbol_select(s.name, True):
                        newly_selected = True
                        visible_syms.append(mt5.symbol_info(s.name) or s)

        if newly_selected:
            # Allow MT5 terminal one brief moment to populate initial live quotes for newly selected symbols
            time.sleep(0.15)

        # Deduplicate and sort with XAUUSD* & core majors prioritized before alphabetical remainder
        unique_visible = {s.name: s for s in visible_syms}
        ordered_visible = sorted(unique_visible.values(), key=symbol_priority_key)

        fetched_at_ms = int(time.time() * 1000)
        results = []
        xauusd_symbols = []
        for s in ordered_visible:
            tick = mt5.symbol_info_tick(s.name)
            if (tick is None or tick.bid <= 0 or tick.ask <= 0) and is_xauusd_symbol(s):
                time.sleep(0.15)
                tick = mt5.symbol_info_tick(s.name)
            if tick is None or tick.bid <= 0 or tick.ask <= 0:
                continue
            trade_mode = (
                "FULL"
                if s.trade_mode == mt5.SYMBOL_TRADE_MODE_FULL
                else "CLOSEONLY"
                if s.trade_mode == mt5.SYMBOL_TRADE_MODE_CLOSEONLY
                else "DISABLED"
            )
            margin_init = mt5.order_calc_margin(mt5.ORDER_TYPE_BUY, s.name, 1.0, tick.ask) or 0.0
            tick_ms = int(getattr(tick, "time_msc", 0) or 0) or (int(getattr(tick, "time", 0) or 0) * 1000)
            if is_xauusd_symbol(s):
                xauusd_symbols.append(s.name)
            results.append(
                {
                    "symbol": s.name,
                    "description": s.description,
                    "category": classify_symbol(s.name, s.path),
                    "digits": int(s.digits),
                    "point": float(s.point),
                    "tickSize": float(s.trade_tick_size or s.point),
                    "tickValue": float(s.trade_tick_value or 1.0),
                    "contractSize": float(s.trade_contract_size or 100000.0),
                    "volumeMin": float(s.volume_min),
                    "volumeMax": float(s.volume_max),
                    "volumeStep": float(s.volume_step),
                    "stopsLevel": int(s.trade_stops_level),
                    "freezeLevel": int(s.trade_freeze_level),
                    "spreadPoints": int(s.spread),
                    "bid": float(tick.bid),
                    "ask": float(tick.ask),
                    "tickTimestampMs": tick_ms,
                    "tickTimeSec": int(tick.time),
                    "bridgeFetchedAtMs": fetched_at_ms,
                    "tradeMode": trade_mode,
                    "marginInitial": float(margin_init),
                    "baseCurrency": s.currency_base,
                    "quoteCurrency": s.currency_profit,
                }
            )
            if len(results) >= limit:
                break

        return {
            "symbols": results,
            "xauusdSymbols": xauusd_symbols,
            "totalBrokerSymbols": len(all_syms),
            "marketWatchVisibleCount": len(unique_visible),
            "accountLogin": int(acc.login),
            "accountServer": str(acc.server),
            "accountTradeMode": map_trade_mode(acc.trade_mode),
            "bridgeFetchedAtMs": fetched_at_ms,
        }


@app.get("/candles/{symbol}", dependencies=[Depends(verify_local_auth)])
def candles(
    symbol: str,
    timeframe: Literal["M5", "M15", "M30", "H1", "H4", "D1"] = "H1",
    count: int = Query(default=300, ge=30, le=2000),
):
    with MT5_IPC_LOCK:
        ensure_mt5_initialized()
        term = mt5.terminal_info()
        acc = mt5.account_info()
        if term is None or acc is None or not bool(term.connected):
            raise HTTPException(
                status_code=503,
                detail="MT5 terminal is offline or not logged into an Exness account.",
            )

        sym_info = mt5.symbol_info(symbol)
        if sym_info is None:
            similar = [s.name for s in (mt5.symbols_get(group=f"*{symbol[:6]}*") or [])[:5]]
            hint = f" Similar broker symbols: {', '.join(similar)}" if similar else ""
            raise HTTPException(
                status_code=404,
                detail=f"Symbol '{symbol}' not found in broker catalogue on #{acc.login} ({acc.server}).{hint}",
            )

        if not sym_info.visible:
            if not mt5.symbol_select(symbol, True):
                code, msg = mt5.last_error()
                raise HTTPException(
                    status_code=422,
                    detail=f"Symbol '{symbol}' exists in catalogue but failed Market Watch selection ({code}): {msg}",
                )
            sym_info = mt5.symbol_info(symbol) or sym_info

        tf_const = TIMEFRAME_MAP[timeframe]
        rates = mt5.copy_rates_from_pos(symbol, tf_const, 0, count)
        if rates is None or len(rates) == 0:
            # One brief hydration retry when MT5 is downloading history for a newly selected symbol/TF
            time.sleep(0.25)
            rates = mt5.copy_rates_from_pos(symbol, tf_const, 0, count)

        if rates is None or len(rates) == 0:
            code, msg = mt5.last_error()
            raise HTTPException(
                status_code=502,
                detail=f"MT5 returned 0 {timeframe} candles for {symbol} (visible={bool(sym_info.visible)}, account=#{acc.login}, mt5_error={code}: {msg})",
            )

        tf_sec = TF_SECONDS[timeframe]
        now_sec = int(time.time())
        fetched_at_ms = int(time.time() * 1000)

        # Normalize broker bar timestamps to true UTC if broker server clock has a timezone offset.
        # Exness MT5 runs at UTC+0 (offset=0), while snapping >=10m offsets to 15m increments avoids network jitter.
        tick = mt5.symbol_info_tick(symbol)
        server_offset_sec = 0
        if tick is not None and int(getattr(tick, "time", 0) or 0) > 0:
            raw_diff = int(tick.time) - now_sec
            if abs(raw_diff) >= 600:
                server_offset_sec = int(round(raw_diff / 900.0) * 900)

        normalized_by_time: Dict[int, dict] = {}
        for r in rates:
            raw_bar_time = int(r["time"])
            utc_bar_time = raw_bar_time - server_offset_sec
            normalized_by_time[utc_bar_time] = {
                "time": utc_bar_time,
                "open": float(r["open"]),
                "high": float(r["high"]),
                "low": float(r["low"]),
                "close": float(r["close"]),
                "tickVolume": int(r["tick_volume"]),
                "spreadPoints": int(r["spread"]),
            }

        sorted_times = sorted(normalized_by_time.keys())
        out = []
        last_idx = len(sorted_times) - 1
        for idx, bar_time in enumerate(sorted_times):
            row = normalized_by_time[bar_time]
            # A bar is closed if its timeframe window has already finished in UTC, or if a newer bar has opened after it
            is_closed = (bar_time + tf_sec <= now_sec - 2) or (
                idx < last_idx and (bar_time + tf_sec <= now_sec + 5)
            )
            row["isClosed"] = bool(is_closed)
            out.append(row)

        closed_bars = [c for c in out if c["isClosed"]]
        latest_closed_bar_time = closed_bars[-1]["time"] if closed_bars else None
        latest_bar_time = out[-1]["time"] if out else None
        next_boundary_time = ((now_sec // tf_sec) + 1) * tf_sec

        return {
            "symbol": symbol,
            "timeframe": timeframe,
            "timeframeSec": tf_sec,
            "count": len(out),
            "closedCount": len(closed_bars),
            "visible": bool(sym_info.visible),
            "serverOffsetSec": server_offset_sec,
            "latestClosedBarTime": latest_closed_bar_time,
            "latestBarTime": latest_bar_time,
            "nextBoundaryTime": next_boundary_time,
            "accountLogin": int(acc.login),
            "accountServer": str(acc.server),
            "accountTradeMode": map_trade_mode(acc.trade_mode),
            "bridgeFetchedAtMs": fetched_at_ms,
            "candles": out,
        }


@app.get("/positions", dependencies=[Depends(verify_local_auth)])
def positions():
    with MT5_IPC_LOCK:
        ensure_mt5_initialized()
        term = mt5.terminal_info()
        acc = mt5.account_info()
        if term is None or acc is None or not bool(term.connected):
            raise HTTPException(
                status_code=503,
                detail="MT5 terminal is offline or not logged into an Exness account.",
            )
        mode = map_trade_mode(acc.trade_mode)
        pos_list = mt5.positions_get() or []
        orders_list = mt5.orders_get() or []
        return {
            "positions": [
                {
                    "ticket": str(p.ticket),
                    "symbol": p.symbol,
                    "direction": "BUY" if p.type == mt5.POSITION_TYPE_BUY else "SELL",
                    "volume": float(p.volume),
                    "openPrice": float(p.price_open),
                    "currentPrice": float(p.price_current),
                    "stopLoss": float(p.sl),
                    "takeProfit": float(p.tp),
                    "initialStopLoss": float(p.sl),
                    "openTime": int(p.time),
                    "profit": float(p.profit),
                    "swap": float(p.swap),
                    "commission": 0.0,
                    "magic": int(p.magic),
                    "comment": p.comment,
                    "breakEvenApplied": False,
                    "trailingStopActive": False,
                    "currentR": 0.0,
                    "accountMode": mode,
                }
                for p in pos_list
            ],
            "orders": [
                {
                    "ticket": str(o.ticket),
                    "symbol": o.symbol,
                    "type": str(o.type),
                    "volume": float(o.volume_current),
                    "priceOpen": float(o.price_open),
                    "stopLoss": float(o.sl),
                    "takeProfit": float(o.tp),
                    "setupTime": int(o.time_setup),
                    "comment": o.comment,
                    "accountMode": mode,
                }
                for o in orders_list
            ],
        }


@app.post("/order/send", dependencies=[Depends(verify_local_auth)])
def order_send(req: OrderSendRequest):
    with MT5_IPC_LOCK:
        ensure_mt5_initialized()
        now = time.time()
        for k in [key for key, ts in RECENT_IDEMPOTENCY_KEYS.items() if now - ts > IDEMPOTENCY_TTL_SEC]:
            del RECENT_IDEMPOTENCY_KEYS[k]

        if req.idempotencyKey in RECENT_IDEMPOTENCY_KEYS:
            raise HTTPException(status_code=409, detail="Duplicate idempotencyKey blocked")

        acc = mt5.account_info()
        term = mt5.terminal_info()
        if acc is None or term is None or not bool(term.connected):
            raise HTTPException(status_code=503, detail="MT5 terminal/account offline")
        if not term.trade_allowed or not acc.trade_allowed:
            raise HTTPException(status_code=403, detail="AlgoTrading disabled in MT5 terminal")

        actual_mode = map_trade_mode(acc.trade_mode)
        if actual_mode != req.expectedAccountMode:
            raise HTTPException(
                status_code=409,
                detail=f"Account mode mismatch: expected {req.expectedAccountMode}, MT5 is {actual_mode}",
            )

        sym = mt5.symbol_info(req.symbol)
        tick = mt5.symbol_info_tick(req.symbol)
        if sym is None or tick is None:
            raise HTTPException(status_code=404, detail=f"Symbol {req.symbol} unavailable")
        if sym.spread > req.maxSpreadPoints:
            raise HTTPException(status_code=400, detail=f"Spread {sym.spread} exceeds max {req.maxSpreadPoints}")

        order_type = mt5.ORDER_TYPE_BUY if req.direction == "BUY" else mt5.ORDER_TYPE_SELL
        price = tick.ask if req.direction == "BUY" else tick.bid

        request_dict = {
            "action": mt5.TRADE_ACTION_DEAL,
            "symbol": req.symbol,
            "volume": req.volume,
            "type": order_type,
            "price": price,
            "sl": req.stopLoss,
            "tp": req.takeProfit,
            "deviation": req.maxSlippagePoints,
            "magic": req.magic,
            "comment": req.comment,
            "type_time": mt5.ORDER_TIME_GTC,
            "type_filling": mt5.ORDER_FILLING_IOC,
        }

        check = mt5.order_check(request_dict)
        if check is None or check.retcode != 0:
            raise HTTPException(
                status_code=400,
                detail=f"MT5 order_check rejected: {check.comment if check else mt5.last_error()}",
            )

        result = mt5.order_send(request_dict)
        if result is None or result.retcode not in (mt5.TRADE_RETCODE_DONE, mt5.TRADE_RETCODE_PLACED):
            raise HTTPException(
                status_code=400,
                detail=f"MT5 order_send failed ({result.retcode if result else 'None'}): {result.comment if result else mt5.last_error()}",
            )

        RECENT_IDEMPOTENCY_KEYS[req.idempotencyKey] = now
        return {
            "ticket": str(result.order),
            "deal": str(result.deal),
            "price": float(result.price),
            "volume": float(result.volume),
            "accountMode": actual_mode,
        }


@app.post("/position/modify", dependencies=[Depends(verify_local_auth)])
def modify_position(req: ModifyPositionRequest):
    with MT5_IPC_LOCK:
        ensure_mt5_initialized()
        pos_list = mt5.positions_get(ticket=req.ticket)
        if not pos_list:
            raise HTTPException(status_code=404, detail=f"Position {req.ticket} not found")
        pos = pos_list[0]
        res = mt5.order_send(
            {
                "action": mt5.TRADE_ACTION_SLTP,
                "symbol": pos.symbol,
                "position": pos.ticket,
                "sl": req.stopLoss,
                "tp": req.takeProfit,
            }
        )
        if res is None or res.retcode != mt5.TRADE_RETCODE_DONE:
            raise HTTPException(status_code=400, detail=f"Modify SL/TP failed: {res.comment if res else mt5.last_error()}")
        return {"ticket": str(req.ticket), "stopLoss": req.stopLoss, "takeProfit": req.takeProfit}


@app.post("/position/close", dependencies=[Depends(verify_local_auth)])
def close_position(req: ClosePositionRequest):
    with MT5_IPC_LOCK:
        ensure_mt5_initialized()
        pos_list = mt5.positions_get(ticket=req.ticket)
        if not pos_list:
            raise HTTPException(status_code=404, detail=f"Position {req.ticket} not found")
        pos = pos_list[0]
        tick = mt5.symbol_info_tick(pos.symbol)
        if tick is None:
            raise HTTPException(status_code=503, detail=f"Tick unavailable for {pos.symbol}")
        close_type = mt5.ORDER_TYPE_SELL if pos.type == mt5.POSITION_TYPE_BUY else mt5.ORDER_TYPE_BUY
        price = tick.bid if pos.type == mt5.POSITION_TYPE_BUY else tick.ask
        res = mt5.order_send(
            {
                "action": mt5.TRADE_ACTION_DEAL,
                "symbol": pos.symbol,
                "volume": pos.volume,
                "type": close_type,
                "position": pos.ticket,
                "price": price,
                "deviation": req.deviation,
                "magic": pos.magic,
                "comment": "ExnessClose",
                "type_time": mt5.ORDER_TIME_GTC,
                "type_filling": mt5.ORDER_FILLING_IOC,
            }
        )
        if res is None or res.retcode != mt5.TRADE_RETCODE_DONE:
            raise HTTPException(status_code=400, detail=f"Close failed: {res.comment if res else mt5.last_error()}")
        return {"closedTicket": str(req.ticket), "closePrice": float(res.price)}


@app.post("/emergency/flatten", dependencies=[Depends(verify_local_auth)])
def emergency_flatten():
    with MT5_IPC_LOCK:
        ensure_mt5_initialized()
        cancelled_orders: List[str] = []
        closed_positions: List[str] = []
        for o in mt5.orders_get() or []:
            res = mt5.order_send({"action": mt5.TRADE_ACTION_REMOVE, "order": o.ticket})
            if res and res.retcode == mt5.TRADE_RETCODE_DONE:
                cancelled_orders.append(str(o.ticket))
        for p in mt5.positions_get() or []:
            tick = mt5.symbol_info_tick(p.symbol)
            if not tick:
                continue
            close_type = mt5.ORDER_TYPE_SELL if p.type == mt5.POSITION_TYPE_BUY else mt5.ORDER_TYPE_BUY
            price = tick.bid if p.type == mt5.POSITION_TYPE_BUY else tick.ask
            res = mt5.order_send(
                {
                    "action": mt5.TRADE_ACTION_DEAL,
                    "symbol": p.symbol,
                    "volume": p.volume,
                    "type": close_type,
                    "position": p.ticket,
                    "price": price,
                    "deviation": 50,
                    "magic": p.magic,
                    "comment": "EmergencyStop",
                    "type_time": mt5.ORDER_TIME_GTC,
                    "type_filling": mt5.ORDER_FILLING_IOC,
                }
            )
            if res and res.retcode == mt5.TRADE_RETCODE_DONE:
                closed_positions.append(str(p.ticket))
        return {"cancelledOrders": cancelled_orders, "closedPositions": closed_positions}


def print_startup_banner(host: str, port: int, token: str, show_token: bool = False) -> None:
    if sys.stdout is None:
        return

    masked = f"{token[:6]}...{token[-4:]}" if len(token) >= 12 else "<redacted>"
    can_display_raw = bool(show_token and sys.stdout.isatty())
    token_display = token if can_display_raw else f"{masked} (redacted from logs)"

    print("=" * 72)
    print(" Exness Confluence Terminal - Independent Local MT5 Bridge")
    print("=" * 72)
    print(f" Process PID        : {os.getpid()}")
    print(f" Local Bridge URL   : http://{host}:{port}")
    print(f" Token File         : {get_token_file_path()}")
    print(f" MT5_BRIDGE_TOKEN   : {token_display}")
    print(" MT5 IPC Init Mode  : Lazy attach after HTTP bind (prevents startup IPC stalls)")
    print("-" * 72)
    print(" For Google AI Studio Cloud Preview:")
    print(f"   1. Run: cloudflared tunnel --url http://{host}:{port}")
    print("   2. Set MT5_BRIDGE_URL   = https://<your-tunnel>.trycloudflare.com")
    print("   3. Read local token from: %LOCALAPPDATA%\\ExnessConfluenceTerminal\\bridge_token.key")
    print("=" * 72, flush=True)


def check_existing_bridge(host: str, port: int, token: str) -> int:
    """Returns 0 if an authentic healthy bridge is already listening, 1 if port is free/unreachable, 2 if port conflict/auth mismatch."""
    import urllib.error
    import urllib.request

    url = f"http://{host}:{port}/health?allow_offline=1"
    req = urllib.request.Request(url, headers={"X-Bridge-Token": token}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=2.0) as resp:
            if resp.status == 200:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
                print(
                    f"[INFO] Existing authenticated MT5 bridge detected on http://{host}:{port} "
                    f"(status={data.get('status')}). Reusing existing bridge."
                )
                return 0
            return 2
    except urllib.error.HTTPError as err:
        print(
            f"[WARN] Port {host}:{port} responded with HTTP {err.code} during pre-flight check (not reusing).",
            file=sys.stderr,
        )
        return 2
    except Exception:
        return 1


def run_packaged_self_test(out_path: Optional[str] = None) -> int:
    import importlib
    import importlib.metadata as importlib_metadata

    required_modules = [
        "numpy",
        "numpy._core",
        "numpy._core.multiarray",
        "numpy._core._multiarray_umath",
        "MetaTrader5",
        "fastapi",
    ]
    loaded = {}
    for mod_name in required_modules:
        mod = importlib.import_module(mod_name)
        loaded[mod_name] = getattr(mod, "__file__", "built-in")

    # Exercise NumPy array creation & dtypes inside frozen runtime
    arr = np.zeros(4, dtype=np.float64)
    arr2 = np.asarray([1.0, 2.0, 3.0], dtype=np.float64)
    if float(arr.sum()) != 0.0 or float(arr2.sum()) != 6.0:
        raise RuntimeError("NumPy runtime array check failed")
    if not callable(getattr(mt5, "initialize", None)):
        raise RuntimeError("MetaTrader5.initialize missing")

    metadata_versions = {}
    for dist_name in ("numpy", "MetaTrader5"):
        try:
            metadata_versions[dist_name] = importlib_metadata.version(dist_name)
        except Exception:
            metadata_versions[dist_name] = "missing-metadata"

    report = {
        "ok": True,
        "pid": os.getpid(),
        "python": sys.version,
        "executable": sys.executable,
        "bundleDir": os.path.dirname(sys.executable),
        "frozen": bool(getattr(sys, "frozen", False)),
        "numpyVersion": getattr(np, "__version__", "unknown"),
        "mt5Version": getattr(mt5, "__version__", "unknown"),
        "fastapiVersion": getattr(fastapi, "__version__", "unknown"),
        "metadata": metadata_versions,
        "appTitle": app.title,
        "modules": loaded,
    }
    payload = json.dumps(report, indent=2)
    if out_path:
        with open(out_path, "w", encoding="utf-8") as fh:
            fh.write(payload)
    if sys.stdout is not None:
        print(payload, flush=True)
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Exness MT5 Local Execution Bridge")
    parser.add_argument("--host", type=str, default=BRIDGE_HOST, help="Loopback bind host (127.0.0.1 only)")
    parser.add_argument("--port", type=int, default=BRIDGE_PORT, help="Local bridge HTTP port (default: 8765)")
    parser.add_argument("--rotate-token", action="store_true", help="Generate a fresh 256-bit bridge token")
    parser.add_argument("--show-token", action="store_true", help="Display raw bridge token on interactive TTY only")
    parser.add_argument("--self-test", action="store_true", help="Verify frozen NumPy, MetaTrader5, and FastAPI imports and exit")
    parser.add_argument("--self-test-out", type=str, default=None, help="Optional JSON output path for --self-test")
    parser.add_argument("--check-existing", action="store_true", help="Exit 0 if a healthy authenticated bridge is already listening on this port")
    args = parser.parse_args()

    if args.host not in ("127.0.0.1", "localhost", "::1"):
        if sys.stderr is not None:
            print(
                f"[ERROR] Refusing non-loopback host '{args.host}'. Local MT5 bridge may only bind to 127.0.0.1.",
                file=sys.stderr,
                flush=True,
            )
        sys.exit(2)

    if not (1 <= int(args.port) <= 65535):
        if sys.stderr is not None:
            print(
                f"[ERROR] Invalid bridge port {args.port}. Must be between 1 and 65535.",
                file=sys.stderr,
                flush=True,
            )
        sys.exit(2)

    ACTIVE_BRIDGE_HOST = "127.0.0.1" if args.host == "localhost" else args.host
    ACTIVE_BRIDGE_PORT = int(args.port)

    if args.self_test:
        sys.exit(run_packaged_self_test(args.self_test_out))

    if args.rotate_token:
        BRIDGE_TOKEN = load_or_create_bridge_token(rotate=True)

    if args.check_existing:
        sys.exit(check_existing_bridge(ACTIVE_BRIDGE_HOST, ACTIVE_BRIDGE_PORT, BRIDGE_TOKEN))

    print_startup_banner(ACTIVE_BRIDGE_HOST, ACTIVE_BRIDGE_PORT, BRIDGE_TOKEN, show_token=args.show_token)
    uvicorn_kwargs = {
        "host": ACTIVE_BRIDGE_HOST,
        "port": ACTIVE_BRIDGE_PORT,
        "log_level": "warning",
        "loop": "asyncio",
        "http": "h11",
    }
    if getattr(sys, "frozen", False) or sys.stderr is None or sys.stdout is None:
        uvicorn_kwargs["log_config"] = None
    try:
        uvicorn.run(app, **uvicorn_kwargs)
    except OSError as bind_err:
        err_msg = (
            f"[ERROR] Failed to bind Exness MT5 Bridge (pid={os.getpid()}) on {ACTIVE_BRIDGE_HOST}:{ACTIVE_BRIDGE_PORT}: "
            f"{bind_err}. Another process is already using port {ACTIVE_BRIDGE_PORT}."
        )
        if sys.stderr is not None:
            print(err_msg, file=sys.stderr, flush=True)
        sys.exit(1)
    except Exception as exc:
        err_msg = (
            f"[ERROR] Unexpected startup failure in Exness MT5 Bridge (pid={os.getpid()}) on "
            f"{ACTIVE_BRIDGE_HOST}:{ACTIVE_BRIDGE_PORT}: {exc}"
        )
        if sys.stderr is not None:
            print(err_msg, file=sys.stderr, flush=True)
        sys.exit(1)
