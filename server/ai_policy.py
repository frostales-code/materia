"""Unified privacy, strict-free mode, and durable daily budget gate for all cloud AI calls."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
from decimal import Decimal
import os
from pathlib import Path
import sqlite3
from threading import Lock
from typing import Iterator

from fastapi import HTTPException

_BUDGET_LOCK = Lock()


def is_strict_free() -> bool:
    """Return True only when AURORA_STRICT_FREE is explicitly enabled."""
    return os.getenv("AURORA_STRICT_FREE", "").strip().lower() in ("1", "true", "yes", "on")


def daily_cap_usd() -> Decimal:
    raw = os.getenv("AURORA_DAILY_AI_CAP_USD", "3.00").strip()
    try:
        val = Decimal(raw)
        return val if val >= 0 else Decimal("3.00")
    except Exception:
        return Decimal("3.00")


def require_cloud_ai_allowed(feature_name: str) -> None:
    if is_strict_free():
        raise HTTPException(
            403,
            f"当前处于离线免付费模式（AURORA_STRICT_FREE），已拦截云端 {feature_name} 请求。",
        )


def _today_key() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _budget_db_path() -> Path:
    root = Path(os.getenv("MATERIAL_ALPHA_DATA_DIR") or ".data")
    root.mkdir(parents=True, exist_ok=True)
    return root / "ai_budget_ledger.sqlite3"


def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(_budget_db_path(), timeout=15.0, isolation_level=None)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS ai_daily_spend (
            day TEXT PRIMARY KEY,
            spent_usd TEXT NOT NULL
        )
        """
    )
    return conn


def current_daily_spend_usd() -> Decimal:
    today = _today_key()
    with _BUDGET_LOCK:
        conn = _connect()
        try:
            row = conn.execute(
                "SELECT spent_usd FROM ai_daily_spend WHERE day = ?",
                (today,),
            ).fetchone()
            return Decimal(row[0]) if row else Decimal("0")
        finally:
            conn.close()


def check_and_reserve_budget(estimated_cost_usd: Decimal, max_cost_usd: Decimal) -> str:
    """Validate single-request cap and durable daily spend cap; returns reserved UTC day key."""
    if estimated_cost_usd < 0 or max_cost_usd < 0:
        raise HTTPException(422, "预算上限不能为负数。")
    if estimated_cost_usd > max_cost_usd:
        raise HTTPException(
            403,
            f"本次预估费用 ${estimated_cost_usd:.4f} 超出单次预算上限 ${max_cost_usd:.2f}。",
        )
    cap = daily_cap_usd()
    today = _today_key()
    with _BUDGET_LOCK:
        conn = _connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT spent_usd FROM ai_daily_spend WHERE day = ?",
                (today,),
            ).fetchone()
            spent = Decimal(row[0]) if row else Decimal("0")
            if spent + estimated_cost_usd > cap:
                conn.execute("ROLLBACK")
                raise HTTPException(
                    429,
                    f"今日云端 AI 预算已达上限（已用 ${spent:.2f} / 上限 ${cap:.2f}），本地三维基准证据卡仍可免费使用。",
                )
            new_spent = format(spent + estimated_cost_usd, "f")
            conn.execute(
                "INSERT INTO ai_daily_spend(day, spent_usd) VALUES (?, ?) "
                "ON CONFLICT(day) DO UPDATE SET spent_usd = excluded.spent_usd",
                (today, new_spent),
            )
            conn.execute("COMMIT")
            return today
        except Exception:
            try:
                conn.execute("ROLLBACK")
            except Exception:
                pass
            raise
        finally:
            conn.close()


def release_budget(amount_usd: Decimal, day: str | None = None) -> None:
    if amount_usd <= 0:
        return
    target_day = day or _today_key()
    with _BUDGET_LOCK:
        conn = _connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT spent_usd FROM ai_daily_spend WHERE day = ?",
                (target_day,),
            ).fetchone()
            spent = Decimal(row[0]) if row else Decimal("0")
            new_spent = format(max(Decimal("0"), spent - amount_usd), "f")
            conn.execute(
                "INSERT INTO ai_daily_spend(day, spent_usd) VALUES (?, ?) "
                "ON CONFLICT(day) DO UPDATE SET spent_usd = excluded.spent_usd",
                (target_day, new_spent),
            )
            conn.execute("COMMIT")
        finally:
            conn.close()


@contextmanager
def guard_paid_call(
    feature_name: str,
    estimated_cost_usd: Decimal,
    max_cost_usd: Decimal | None = None,
) -> Iterator[None]:
    """Unified strict-free + durable daily cap reservation wrapper with automatic rollback on failure."""
    require_cloud_ai_allowed(feature_name)
    limit = max_cost_usd if max_cost_usd is not None else max(daily_cap_usd(), estimated_cost_usd)
    reserved_day = check_and_reserve_budget(estimated_cost_usd, limit)
    try:
        yield
    except Exception:
        release_budget(estimated_cost_usd, day=reserved_day)
        raise


def reset_daily_spend_for_tests() -> None:
    with _BUDGET_LOCK:
        conn = _connect()
        try:
            conn.execute("DELETE FROM ai_daily_spend")
        finally:
            conn.close()
