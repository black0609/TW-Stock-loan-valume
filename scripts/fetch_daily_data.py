"""Fetch daily Taiwan stock price, margin balance, institutional, and single stock futures data."""

from __future__ import annotations

import csv
import datetime as dt
import io
import json
import os
import sys
import time
from pathlib import Path
from typing import Any

import requests

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from scripts.calculator import compute_stock_analytics, parse_contract_specs

FINMIND_URL = "https://api.finmindtrade.com/api/v4/data"
FINMIND_TOKEN = os.environ.get("FINMIND_TOKEN", "").strip()
TAIFEX_SSF_LIST_URL = "https://openapi.taifex.com.tw/v1/SSFLists"
TAIFEX_POS_LIMIT_URL = "https://openapi.taifex.com.tw/v1/PositionLimitEquity"
TAIFEX_SSF_ADJ_URL = "https://openapi.taifex.com.tw/v1/SSFAdjustedInfo"
TAIFEX_DAILY_FUT_URL = "https://openapi.taifex.com.tw/v1/DailyMarketReportFut"
TWSE_STOCK_DAY_ALL_URL = "https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL"
TWSE_MI_MARGN_RWD_URL = "https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN?response=json&selectType=ALL"

TST = dt.timezone(dt.timedelta(hours=8))
SESSION = requests.Session()
SESSION.headers.update({"User-Agent": "TW-Stock-Loan-Futures-Dashboard/1.0"})


def _get_with_retry(
    url: str,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: int = 20,
    retries: int = 3,
) -> requests.Response:
    last_err: Exception | None = None
    for attempt in range(retries):
        try:
            resp = SESSION.get(url, params=params, headers=headers, timeout=timeout)
            # Fail fast on 402 (quota exhausted) so fallback logic runs without burning requests.
            if resp.status_code == 402:
                resp.raise_for_status()
            if resp.status_code == 429 or resp.status_code >= 500:
                last_err = requests.HTTPError(
                    f"{resp.status_code} Server/Rate Error for url: {resp.url}",
                    response=resp,
                )
                if attempt < retries - 1:
                    time.sleep(2.0 * (attempt + 1))
                    continue
                resp.raise_for_status()
            resp.raise_for_status()
            return resp
        except requests.HTTPError as exc:
            last_err = exc
            if exc.response is not None and exc.response.status_code == 402:
                raise
            if attempt < retries - 1:
                time.sleep(2.0 * (attempt + 1))
        except Exception as exc:  # noqa: BLE001
            last_err = exc
            if attempt < retries - 1:
                time.sleep(2.0 * (attempt + 1))
    assert last_err is not None
    raise last_err


def _roc_to_iso(roc_str: str) -> str | None:
    s = str(roc_str or "").strip()
    if len(s) == 7 and s.isdigit():
        year = int(s[:3]) + 1911
        return f"{year:04d}-{s[3:5]}-{s[5:7]}"
    if len(s) == 8 and s.isdigit():
        return f"{s[:4]}-{s[4:6]}-{s[6:8]}"
    return None


def _num(val: Any) -> float:
    s = str(val or "").replace(",", "").strip()
    if not s or s in {"-", "--", "X", "N/A"}:
        return 0.0
    try:
        return float(s)
    except ValueError:
        return 0.0


def _load_json_if_exists(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] Failed to read existing {path.name}: {exc}")
        return {}


def fetch_finmind_dataset(dataset: str, data_id: str | None = None, start_date: str | None = None) -> list[dict[str, Any]]:
    params: dict[str, Any] = {"dataset": dataset}
    if data_id:
        params["data_id"] = data_id
    if start_date:
        params["start_date"] = start_date
    headers = {"Authorization": f"Bearer {FINMIND_TOKEN}"} if FINMIND_TOKEN else None
    resp = _get_with_retry(FINMIND_URL, params=params, headers=headers, timeout=25)
    payload = resp.json()
    if payload.get("status") != 200:
        raise RuntimeError(f"FinMind error for {dataset} {data_id}: {payload.get('msg')}")
    return payload.get("data", [])


def fetch_taifex_contract_map(
    existing_index_stocks: list[dict[str, Any]] | None = None,
) -> dict[str, list[dict[str, Any]]]:
    ssf_rows: list[dict[str, Any]] = []
    pos_limits: list[dict[str, Any]] = []
    adj_info: list[dict[str, Any]] = []

    try:
        ssf_raw = _get_with_retry(TAIFEX_SSF_LIST_URL, timeout=20).content.decode("utf-8-sig").lstrip()
        if ssf_raw.startswith("[") or ssf_raw.startswith("{"):
            parsed = json.loads(ssf_raw)
            if isinstance(parsed, list):
                ssf_rows = parsed
            elif isinstance(parsed, dict):
                ssf_rows = parsed.get("data", [])
        else:
            ssf_rows = list(csv.DictReader(io.StringIO(ssf_raw)))
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] TAIFEX SSFLists fetch failed: {exc}")

    try:
        pos_limits = _get_with_retry(TAIFEX_POS_LIMIT_URL, timeout=20).json()
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] TAIFEX PositionLimitEquity fetch failed: {exc}")

    try:
        adj_info = _get_with_retry(TAIFEX_SSF_ADJ_URL, timeout=20).json()
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] TAIFEX SSFAdjustedInfo fetch failed: {exc}")

    contract_map = parse_contract_specs(ssf_rows, pos_limits, adj_info)
    if not contract_map and existing_index_stocks:
        fallback_map: dict[str, list[dict[str, Any]]] = {}
        for item in existing_index_stocks:
            sid = str(item.get("stock_id", "")).strip()
            contracts = item.get("futures_contracts") or []
            if sid and contracts:
                fallback_map[sid] = contracts
        if fallback_map:
            print(
                f"[warn] TAIFEX SSFLists returned 0 contracts! "
                f"Falling back to {len(fallback_map)} cached stock contract mappings."
            )
            return fallback_map
    return contract_map


def fetch_twse_latest_patches() -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    """Best-effort fetch of latest TWSE daily price & margin tables to patch FinMind lag."""
    price_patch: dict[str, dict[str, Any]] = {}
    margin_patch: dict[str, dict[str, Any]] = {}

    try:
        rows = _get_with_retry(TWSE_STOCK_DAY_ALL_URL, timeout=12).json()
        for r in rows:
            sid = str(r.get("Code", "")).strip()
            iso = _roc_to_iso(r.get("Date", ""))
            close = _num(r.get("ClosingPrice"))
            if sid and iso and close > 0:
                price_patch[sid] = {
                    "date": iso,
                    "stock_id": sid,
                    "Trading_Volume": _num(r.get("TradeVolume")),
                    "open": _num(r.get("OpeningPrice")) or close,
                    "max": _num(r.get("HighestPrice")) or close,
                    "min": _num(r.get("LowestPrice")) or close,
                    "close": close,
                    "spread": _num(r.get("Change")),
                }
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] TWSE STOCK_DAY_ALL patch skipped: {exc}")

    try:
        rwd = _get_with_retry(TWSE_MI_MARGN_RWD_URL, timeout=12).json()
        iso = _roc_to_iso(rwd.get("date", ""))
        if iso and rwd.get("stat") == "OK":
            for table in rwd.get("tables", []):
                data_rows = table.get("data", [])
                if len(data_rows) > 20:
                    for row in data_rows:
                        if not row or len(row) < 15:
                            continue
                        sid = str(row[0]).strip()
                        if not sid:
                            continue
                        margin_patch[sid] = {
                            "date": iso,
                            "stock_id": sid,
                            "MarginPurchaseBuy": int(_num(row[2])),
                            "MarginPurchaseSell": int(_num(row[3])),
                            "MarginPurchaseCashRepayment": int(_num(row[4])),
                            "MarginPurchaseYesterdayBalance": int(_num(row[5])),
                            "MarginPurchaseTodayBalance": int(_num(row[6])),
                            "MarginPurchaseLimit": int(_num(row[7])),
                            "ShortSaleBuy": int(_num(row[8])),
                            "ShortSaleSell": int(_num(row[9])),
                            "ShortSaleCashRepayment": int(_num(row[10])),
                            "ShortSaleYesterdayBalance": int(_num(row[11])),
                            "ShortSaleTodayBalance": int(_num(row[12])),
                            "ShortSaleLimit": int(_num(row[13])),
                        }
                    break
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] TWSE MI_MARGN patch skipped: {exc}")

    return price_patch, margin_patch


def fetch_taifex_daily_patch(contract_codes: set[str]) -> dict[str, list[dict[str, Any]]]:
    """Best-effort fetch of latest TAIFEX daily futures table for active stock futures codes."""
    by_contract: dict[str, list[dict[str, Any]]] = {}
    if not contract_codes:
        return by_contract
    try:
        rows = _get_with_retry(TAIFEX_DAILY_FUT_URL, timeout=15).json()
        for r in rows:
            fid = str(r.get("Contract", "")).strip()
            if fid not in contract_codes or r.get("TradingSession") != "一般":
                continue
            iso = _roc_to_iso(r.get("Date", ""))
            cmonth = str(r.get("ContractMonth(Week)", "")).strip()
            if not iso or not cmonth or "/" in cmonth:
                continue
            by_contract.setdefault(fid, []).append(
                {
                    "date": iso,
                    "futures_id": fid,
                    "contract_date": cmonth,
                    "open": _num(r.get("Open")),
                    "max": _num(r.get("High")),
                    "min": _num(r.get("Low")),
                    "close": _num(r.get("Last")),
                    "volume": int(_num(r.get("Volume"))),
                    "settlement_price": _num(r.get("SettlementPrice")),
                    "open_interest": int(_num(r.get("OpenInterest"))),
                    "trading_session": "position",
                }
            )
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] TAIFEX DailyMarketReportFut patch skipped: {exc}")
    return by_contract


def _is_index_fresh(existing_index: dict[str, Any], now_tst: dt.datetime, max_age_days: int = 7) -> bool:
    stocks = existing_index.get("stocks")
    gen = str(existing_index.get("generated_at", "")).strip()
    if not isinstance(stocks, list) or len(stocks) < 1500 or not gen:
        return False
    try:
        gen_dt = dt.datetime.fromisoformat(gen)
        if gen_dt.tzinfo is None:
            gen_dt = gen_dt.replace(tzinfo=TST)
        return (now_tst - gen_dt).total_seconds() < max_age_days * 86400
    except ValueError:
        return False


def build_stocks_index(
    contract_map: dict[str, list[dict[str, Any]]],
    existing_index: dict[str, Any],
    now_tst: dt.datetime,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]], bool]:
    force_refresh = os.environ.get("FORCE_INDEX_REFRESH", "").strip() == "1"
    existing_stocks = existing_index.get("stocks") if isinstance(existing_index.get("stocks"), list) else []

    if not force_refresh and _is_index_fresh(existing_index, now_tst):
        print("   Reusing fresh cached stocks_index.json (<7d old) and refreshing futures contract mappings...")
        refreshed: dict[str, dict[str, Any]] = {}
        for item in existing_stocks:
            sid = str(item.get("stock_id", "")).strip()
            if not sid:
                continue
            refreshed[sid] = {
                **item,
                "futures_contracts": contract_map.get(sid, []),
            }
        index_list = sorted(refreshed.values(), key=lambda x: x["stock_id"])
        return index_list, refreshed, False

    try:
        info_rows = fetch_finmind_dataset("TaiwanStockInfo")
    except Exception as exc:  # noqa: BLE001
        if len(existing_stocks) >= 1500:
            print(f"[warn] TaiwanStockInfo fetch failed ({exc}); reusing cached stocks_index.json.")
            refreshed = {}
            for item in existing_stocks:
                sid = str(item.get("stock_id", "")).strip()
                if not sid:
                    continue
                refreshed[sid] = {
                    **item,
                    "futures_contracts": contract_map.get(sid, []),
                }
            index_list = sorted(refreshed.values(), key=lambda x: x["stock_id"])
            return index_list, refreshed, False
        raise

    dedup: dict[str, dict[str, Any]] = {}
    for r in info_rows:
        sid = str(r.get("stock_id", "")).strip()
        mkt = str(r.get("type", "")).strip().lower()
        name = str(r.get("stock_name", "")).strip()
        if not sid or mkt not in {"twse", "tpex"} or not name:
            continue
        # Keep latest entry; filter out warrants/ETNs (>6 chars unless ETF like 00631L / 00940)
        if len(sid) > 6:
            continue
        market_label = "上市" if mkt == "twse" else "上櫃"
        dedup[sid] = {
            "stock_id": sid,
            "name": name,
            "market": market_label,
            "market_type": mkt,
            "industry": str(r.get("industry_category", "")).strip() or "其他",
            "futures_contracts": contract_map.get(sid, []),
        }

    index_list = sorted(dedup.values(), key=lambda x: x["stock_id"])
    return index_list, dedup, True


def _merge_by_date(base_rows: list[dict[str, Any]], patch_row: dict[str, Any] | None) -> list[dict[str, Any]]:
    if not patch_row:
        return base_rows
    pdate = patch_row["date"]
    existing_dates = {r.get("date") for r in base_rows}
    if pdate in existing_dates:
        return base_rows
    # Only append if patch date is newer than existing latest date
    max_date = max((r.get("date", "") for r in base_rows), default="")
    if pdate > max_date:
        return base_rows + [patch_row]
    return base_rows


def _merge_futures(base_rows: list[dict[str, Any]], patch_rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if not patch_rows:
        return base_rows
    pdate = patch_rows[0]["date"]
    # Check if FinMind already has position-session rows for pdate and same futures_id
    fid = patch_rows[0]["futures_id"]
    has_same = any(
        r.get("date") == pdate and r.get("futures_id") == fid and r.get("trading_session") == "position"
        for r in base_rows
    )
    if has_same:
        return base_rows
    return base_rows + patch_rows


def main() -> None:
    watchlist_cfg = json.loads((ROOT_DIR / "watchlist.json").read_text(encoding="utf-8"))
    default_stocks: list[str] = [str(s).strip() for s in watchlist_cfg.get("default_stocks", []) if str(s).strip()]

    data_dir = ROOT_DIR / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    now_tst = dt.datetime.now(TST)

    existing_index = _load_json_if_exists(data_dir / "stocks_index.json")
    existing_index_stocks = existing_index.get("stocks") if isinstance(existing_index.get("stocks"), list) else []
    existing_watchlist = _load_json_if_exists(data_dir / "watchlist_data.json")
    existing_stocks_map: dict[str, Any] = (
        existing_watchlist.get("stocks") if isinstance(existing_watchlist.get("stocks"), dict) else {}
    )

    print("1. Fetching TAIFEX contract specs (SSFLists, PositionLimitEquity, SSFAdjustedInfo)...")
    contract_map = fetch_taifex_contract_map(existing_index_stocks=existing_index_stocks)
    print(f"   Mapped {len(contract_map)} underlying stocks with single-stock futures.")

    print("2. Building stocks_index.json...")
    index_list, stock_lookup, fetched_fresh_index = build_stocks_index(contract_map, existing_index, now_tst)
    index_generated_at = (
        now_tst.isoformat(timespec="seconds")
        if fetched_fresh_index
        else (existing_index.get("generated_at") or now_tst.isoformat(timespec="seconds"))
    )

    (data_dir / "stocks_index.json").write_text(
        json.dumps(
            {
                "generated_at": index_generated_at,
                "count": len(index_list),
                "stocks": index_list,
            },
            ensure_ascii=False,
            separators=(",", ":"),
        ),
        encoding="utf-8",
    )
    print(f"   Saved data/stocks_index.json ({len(index_list)} stocks).")

    print("3. Fetching official TWSE & TAIFEX latest-day patches...")
    price_patch, margin_patch = fetch_twse_latest_patches()
    needed_fut_codes = {
        c["code"]
        for sid in default_stocks
        for c in stock_lookup.get(sid, {}).get("futures_contracts", [])
    }
    taifex_patch = fetch_taifex_daily_patch(needed_fut_codes)

    start_date = (now_tst.date() - dt.timedelta(days=395)).isoformat()
    stocks_output: dict[str, Any] = {}
    updated_count = 0
    preserved_count = 0

    print(f"4. Fetching 1Y historical data (since {start_date}) for {len(default_stocks)} default stocks...")
    for idx, sid in enumerate(default_stocks, start=1):
        meta = stock_lookup.get(sid)
        cached_entry = existing_stocks_map.get(sid)
        has_cached = isinstance(cached_entry, dict) and bool((cached_entry.get("latest") or {}).get("close"))
        if not meta:
            if has_cached:
                print(f"   [{idx:02d}/{len(default_stocks)}] [warn] {sid} missing from index; keeping cached snapshot.")
                stocks_output[sid] = cached_entry
                preserved_count += 1
                continue
            raise RuntimeError(f"Stock {sid} not found in TaiwanStockInfo")

        try:
            price_rows = fetch_finmind_dataset("TaiwanStockPrice", data_id=sid, start_date=start_date)
            margin_rows = fetch_finmind_dataset("TaiwanStockMarginPurchaseShortSale", data_id=sid, start_date=start_date)
            inst_rows = fetch_finmind_dataset("TaiwanStockInstitutionalInvestorsBuySell", data_id=sid, start_date=start_date)

            price_rows = _merge_by_date(price_rows, price_patch.get(sid))
            margin_rows = _merge_by_date(margin_rows, margin_patch.get(sid))

            futures_rows: list[dict[str, Any]] = []
            fut_contracts = meta.get("futures_contracts", [])
            fut_fetch_ok = 0
            fut_fetch_fail = 0
            for c in fut_contracts:
                code = c["code"]
                try:
                    f_rows = fetch_finmind_dataset("TaiwanFuturesDaily", data_id=code, start_date=start_date)
                    f_rows = _merge_futures(f_rows, taifex_patch.get(code, []))
                    futures_rows.extend(f_rows)
                    fut_fetch_ok += 1
                except Exception as fexc:  # noqa: BLE001
                    fut_fetch_fail += 1
                    print(f"   [warn] Futures fetch failed for {sid} {code}: {fexc}")
                    patch_rows = taifex_patch.get(code, [])
                    if patch_rows:
                        futures_rows.extend(patch_rows)
                time.sleep(0.15)

            cached_has_futures = (
                has_cached and (cached_entry.get("latest") or {}).get("equiv_std_contracts") is not None
            )
            if fut_contracts and fut_fetch_ok == 0 and fut_fetch_fail > 0 and cached_has_futures:
                raise RuntimeError(f"All {fut_fetch_fail} futures contract fetches failed while cached futures exist")

            analytics = compute_stock_analytics(meta, price_rows, margin_rows, futures_rows, inst_rows)
            stocks_output[sid] = analytics
            updated_count += 1
            lt = analytics["latest"]
            print(
                f"   [{idx:02d}/{len(default_stocks)}] {sid} {meta['name']:<6} | "
                f"Close:{lt.get('close')} | Margin:{lt.get('margin_bal')} | "
                f"Maint:{lt.get('maint_ratio')}% | SSF_Eq:{lt.get('equiv_std_contracts')}口"
            )
        except Exception as exc:  # noqa: BLE001
            if has_cached:
                print(
                    f"   [{idx:02d}/{len(default_stocks)}] [warn] Keeping cached snapshot for "
                    f"{sid} {meta['name']} due to API error: {exc}"
                )
                stocks_output[sid] = cached_entry
                preserved_count += 1
            else:
                raise

        time.sleep(0.2)

    latest_price_date = max((v["latest"].get("price_date") or "" for v in stocks_output.values()), default="")
    latest_margin_date = max((v["latest"].get("margin_date") or "" for v in stocks_output.values()), default="")
    latest_futures_date = max((v["latest"].get("futures_date") or "" for v in stocks_output.values()), default="")

    watchlist_payload = {
        "generated_at": (
            now_tst.isoformat(timespec="seconds")
            if updated_count > 0
            else (existing_watchlist.get("generated_at") or now_tst.isoformat(timespec="seconds"))
        ),
        "latest_price_date": latest_price_date,
        "latest_margin_date": latest_margin_date,
        "latest_futures_date": latest_futures_date,
        "default_stocks": default_stocks,
        "stocks": stocks_output,
    }

    (data_dir / "watchlist_data.json").write_text(
        json.dumps(watchlist_payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    print(
        f"5. Done! Updated {updated_count}/{len(default_stocks)} stocks, "
        f"preserved {preserved_count}/{len(default_stocks)} from cache "
        f"(margin_date={latest_margin_date}, futures_date={latest_futures_date})."
    )


if __name__ == "__main__":
    main()
