"""Pure analytics engine for Taiwan stock margin balance, maintenance ratio, and single stock futures."""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Any


def _to_float(val: Any, default: float = 0.0) -> float:
    if val is None or val == "":
        return default
    if isinstance(val, (int, float)):
        return float(val)
    s = str(val).replace(",", "").strip()
    if not s or s in {"-", "--", "N/A", "null", "None"}:
        return default
    try:
        return float(s)
    except ValueError:
        return default


def _to_int(val: Any, default: int = 0) -> int:
    return int(round(_to_float(val, float(default))))


def parse_contract_specs(
    ssf_csv_rows: list[dict[str, Any]],
    pos_limit_rows: list[dict[str, Any]],
    adj_info_rows: list[dict[str, Any]],
) -> dict[str, list[dict[str, Any]]]:
    """Build stock_id -> futures contract spec list from TAIFEX metadata."""
    # Map (stock_id, prefix2) -> ratio rule from PositionLimitEquity
    limit_by_key: dict[tuple[str, str], dict[str, Any]] = {}
    for row in pos_limit_rows or []:
        sid = str(row.get("StockCode", "")).strip()
        prefix = str(row.get("Contract", "")).strip()
        if sid and prefix:
            limit_by_key[(sid, prefix)] = row

    # Map full contract code (e.g. CM1) -> adjusted shares from SSFAdjustedInfo
    adj_shares_by_code: dict[str, float] = {}
    for row in adj_info_rows or []:
        kind = str(row.get("Futures/Options", "")).strip()
        if kind and kind != "股票期貨":
            continue
        code = str(row.get("Contract", "")).strip()
        shares = _to_float(row.get("UnderlyingSecurityShares"), 0.0)
        if code and shares > 0:
            adj_shares_by_code[code] = shares

    contracts_by_stock: dict[str, list[dict[str, Any]]] = defaultdict(list)
    seen: set[tuple[str, str]] = set()

    for row in ssf_csv_rows or []:
        code = str(row.get("Contract") or row.get("股票期貨商品代碼") or "").strip()
        sid = str(row.get("StockCode") or row.get("證券代號") or "").strip()
        short_name = str(row.get("StockName") or row.get("標的證券簡稱") or "").strip()
        if not code or not sid or (sid, code) in seen:
            continue
        seen.add((sid, code))

        prefix = code[:2]
        limit_row = limit_by_key.get((sid, prefix), {})
        indiv_text = str(limit_row.get("Individual", "")).strip()

        ctype = "standard"
        shares = 2000.0
        cname = f"{short_name}期貨" if short_name else f"{code}期貨"

        m = re.search(r"依(\d+)口.*等於1口", indiv_text)
        if m:
            ratio = int(m.group(1))
            if ratio > 0:
                shares = round(2000.0 / ratio, 4)
                ctype = "mini"
                cname = f"小型{short_name}期貨" if short_name else f"{code}小型期貨"

        if code in adj_shares_by_code:
            shares = adj_shares_by_code[code]
            ctype = "adjusted"
            cname = f"{short_name}調整期貨({code})" if short_name else f"{code}調整期貨"

        contracts_by_stock[sid].append(
            {
                "code": code,
                "name": cname,
                "type": ctype,
                "shares": int(shares) if shares == int(shares) else shares,
            }
        )

    order_rank = {"standard": 0, "mini": 1, "adjusted": 2}
    for sid in contracts_by_stock:
        contracts_by_stock[sid].sort(key=lambda c: (order_rank.get(c["type"], 9), c["code"]))

    return dict(contracts_by_stock)


def classify_maintenance_status(maint_ratio: float | None) -> tuple[str, str]:
    if maint_ratio is None:
        return "none", "無信用交易"
    if maint_ratio < 120.0:
        return "danger", "追繳警戒 (<120%)"
    if maint_ratio < 130.0:
        return "warning", "破舊制線 (120-130%)"
    if maint_ratio < 140.0:
        return "watch", "偏低注意 (130-140%)"
    return "safe", "穩健 (≥140%)"


def _percentile_rank(values: list[float], target: float | None) -> float | None:
    if target is None or not values:
        return None
    le_count = sum(1 for v in values if v <= target)
    return round(le_count / len(values) * 100.0, 1)


def compute_stock_analytics(
    stock_meta: dict[str, Any],
    price_rows: list[dict[str, Any]],
    margin_rows: list[dict[str, Any]],
    futures_rows: list[dict[str, Any]],
    inst_rows: list[dict[str, Any]],
) -> dict[str, Any]:
    """Compute complete time-series and latest snapshot analytics for one stock."""
    contracts: list[dict[str, Any]] = list(stock_meta.get("futures_contracts") or [])
    spec_by_code = {c["code"]: c for c in contracts if c.get("code")}
    has_futures = len(spec_by_code) > 0

    price_by_date: dict[str, dict[str, Any]] = {}
    for r in price_rows or []:
        d = str(r.get("date", "")).strip()
        c = _to_float(r.get("close"), 0.0)
        if d and c > 0:
            price_by_date[d] = r

    margin_by_date: dict[str, dict[str, Any]] = {}
    for r in margin_rows or []:
        d = str(r.get("date", "")).strip()
        if d:
            margin_by_date[d] = r

    # Group futures rows by date, filtering strictly to regular 'position' session & non-spread contracts
    fut_by_date: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in futures_rows or []:
        d = str(r.get("date", "")).strip()
        session = str(r.get("trading_session", "position")).strip()
        cdate = str(r.get("contract_date", "")).strip()
        fid = str(r.get("futures_id", "")).strip()
        if not d or session != "position" or "/" in cdate or fid not in spec_by_code:
            continue
        fut_by_date[d].append(r)

    # Group institutional buy/sell rows by date (shares -> lots / 1000.0)
    inst_by_date: dict[str, dict[str, float]] = defaultdict(
        lambda: {"foreign": 0.0, "trust": 0.0, "dealer": 0.0, "total": 0.0}
    )
    for r in inst_rows or []:
        d = str(r.get("date", "")).strip()
        if not d:
            continue
        net_lots = (_to_float(r.get("buy"), 0.0) - _to_float(r.get("sell"), 0.0)) / 1000.0
        name = str(r.get("name", "")).strip()
        if name in {"Foreign_Investor", "Foreign_Dealer_Self"}:
            inst_by_date[d]["foreign"] += net_lots
        elif name == "Investment_Trust":
            inst_by_date[d]["trust"] += net_lots
        elif name in {"Dealer_self", "Dealer_Hedging"}:
            inst_by_date[d]["dealer"] += net_lots
        inst_by_date[d]["total"] += net_lots

    all_dates = sorted(price_by_date.keys())
    history: list[dict[str, Any]] = []

    rolling_cost: float | None = None
    prev_close: float | None = None
    prev_equiv_std: float | None = None
    prev_margin_bal: int | None = None

    for d in all_dates:
        p = price_by_date[d]
        close = _to_float(p.get("close"), 0.0)
        high = _to_float(p.get("max"), 0.0)
        low = _to_float(p.get("min"), 0.0)
        spread = _to_float(p.get("spread"), 0.0)
        volume_shares = _to_float(p.get("Trading_Volume"), 0.0)
        ptyp = (high + low + close) / 3.0 if (high > 0 and low > 0) else close

        m = margin_by_date.get(d)
        margin_bal: int | None = None
        margin_yb: int | None = None
        margin_buy: int | None = None
        margin_sell: int | None = None
        margin_cash_repay: int | None = None
        margin_limit: int | None = None
        margin_change_1d: int | None = None
        margin_usage_pct: float | None = None
        short_bal: int | None = None
        short_margin_ratio_pct: float | None = None

        if rolling_cost is not None and prev_close and prev_close > 0:
            pref = close - spread
            if pref > 0 and abs(pref - prev_close) / prev_close > 0.005:
                rolling_cost *= pref / prev_close

        if m is not None:
            yb = _to_int(m.get("MarginPurchaseYesterdayBalance"), 0)
            buy = _to_int(m.get("MarginPurchaseBuy"), 0)
            sell = _to_int(m.get("MarginPurchaseSell"), 0)
            cash_repay = _to_int(m.get("MarginPurchaseCashRepayment"), 0)
            tb = _to_int(m.get("MarginPurchaseTodayBalance"), 0)
            limit = _to_int(m.get("MarginPurchaseLimit"), 0)
            sb = _to_int(m.get("ShortSaleTodayBalance"), 0)

            out = sell + cash_repay
            if rolling_cost is None:
                rolling_cost = ptyp
            elif tb > 0:
                rem = max(0.0, float(yb) - float(out))
                denom = rem + float(buy)
                rolling_cost = (rem * rolling_cost + float(buy) * ptyp) / denom if denom > 0 else ptyp
            else:
                rolling_cost = ptyp

            margin_bal = tb
            margin_yb = yb
            margin_buy = buy
            margin_sell = sell
            margin_cash_repay = cash_repay
            margin_limit = limit
            margin_change_1d = tb - yb if yb > 0 or prev_margin_bal is None else tb - prev_margin_bal
            margin_usage_pct = round(tb / limit * 100.0, 2) if limit > 0 else None
            short_bal = sb
            short_margin_ratio_pct = round(sb / tb * 100.0, 2) if tb > 0 else None
            prev_margin_bal = tb
        elif rolling_cost is None:
            rolling_cost = ptyp

        prev_close = close

        maint_ratio: float | None = None
        price_130: float | None = None
        price_120: float | None = None
        buffer_130_pct: float | None = None
        buffer_120_pct: float | None = None
        if margin_bal is not None and margin_bal > 0 and rolling_cost and rolling_cost > 0:
            maint_ratio = round(close / (0.6 * rolling_cost) * 100.0, 2)
            price_130 = round(0.78 * rolling_cost, 2)
            price_120 = round(0.72 * rolling_cost, 2)
            buffer_130_pct = round((price_130 - close) / close * 100.0, 2)
            buffer_120_pct = round((price_120 - close) / close * 100.0, 2)

        # Futures aggregation for date d
        f_rows = fut_by_date.get(d, [])
        std_oi = 0
        std_vol = 0
        mini_oi = 0
        mini_vol = 0
        adj_oi = 0
        adj_vol = 0
        equiv_lots = 0.0
        equiv_vol_contracts = 0.0
        contract_breakdown: dict[str, dict[str, Any]] = {}
        near_candidates: list[tuple[int, str, float]] = []

        for fr in f_rows:
            fid = str(fr.get("futures_id", "")).strip()
            spec = spec_by_code[fid]
            shares = float(spec["shares"])
            ctype = spec["type"]
            oi = _to_int(fr.get("open_interest"), 0)
            vol = _to_int(fr.get("volume"), 0)

            if ctype == "standard":
                std_oi += oi
                std_vol += vol
            elif ctype == "mini":
                mini_oi += oi
                mini_vol += vol
            else:
                adj_oi += oi
                adj_vol += vol

            equiv_lots += oi * (shares / 1000.0)
            equiv_vol_contracts += vol * (shares / 2000.0)

            if fid not in contract_breakdown:
                contract_breakdown[fid] = {
                    "code": fid,
                    "name": spec["name"],
                    "type": ctype,
                    "shares": spec["shares"],
                    "oi": 0,
                    "volume": 0,
                }
            contract_breakdown[fid]["oi"] += oi
            contract_breakdown[fid]["volume"] += vol

            cdate = str(fr.get("contract_date", "")).strip()
            if len(cdate) == 6 and cdate.isdigit() and (oi > 0 or vol > 0):
                px = _to_float(fr.get("close"), 0.0)
                if px <= 0:
                    px = _to_float(fr.get("settlement_price"), 0.0)
                if px > 0:
                    # Prefer standard contract (rank 0) over mini (rank 1) or adjusted (rank 2)
                    type_rank = 0 if shares >= 1000 else 1
                    near_candidates.append((type_rank, cdate, px))

        equiv_std_contracts: float | None = None
        equiv_lots_rounded: float | None = None
        equiv_vol_rounded: float | None = None
        fut_oi_change_1d: float | None = None
        fut_to_margin_pct: float | None = None
        near_fut_price: float | None = None
        basis: float | None = None
        basis_pct: float | None = None

        if has_futures and f_rows:
            equiv_lots_rounded = round(equiv_lots, 2)
            equiv_std_contracts = round(equiv_lots / 2.0, 2)
            equiv_vol_rounded = round(equiv_vol_contracts, 2)
            if prev_equiv_std is not None:
                fut_oi_change_1d = round(equiv_std_contracts - prev_equiv_std, 2)
            prev_equiv_std = equiv_std_contracts

            if margin_bal and margin_bal > 0:
                fut_to_margin_pct = round(equiv_lots / float(margin_bal) * 100.0, 2)

            if near_candidates:
                # Pick nearest delivery month first; among same month, standard contract first
                near_candidates.sort(key=lambda x: (x[1], x[0]))
                near_fut_price = round(near_candidates[0][2], 2)
                basis = round(near_fut_price - close, 2)
                basis_pct = round(basis / close * 100.0, 2)

        inst_info = inst_by_date.get(d)
        foreign_net = round(inst_info["foreign"], 1) if inst_info else None
        trust_net = round(inst_info["trust"], 1) if inst_info else None
        dealer_net = round(inst_info["dealer"], 1) if inst_info else None
        inst_total_net = round(inst_info["total"], 1) if inst_info else None

        prev_ref = close - spread
        change_pct = round(spread / prev_ref * 100.0, 2) if prev_ref > 0 else 0.0

        history.append(
            {
                "date": d,
                "close": round(close, 2),
                "spread": round(spread, 2),
                "change_pct": change_pct,
                "volume_lots": round(volume_shares / 1000.0, 1),
                "est_margin_cost": round(rolling_cost, 2) if rolling_cost else None,
                "maint_ratio": maint_ratio,
                "price_130": price_130,
                "price_120": price_120,
                "buffer_130_pct": buffer_130_pct,
                "buffer_120_pct": buffer_120_pct,
                "margin_bal": margin_bal,
                "margin_yb": margin_yb,
                "margin_buy": margin_buy,
                "margin_sell": margin_sell,
                "margin_cash_repay": margin_cash_repay,
                "margin_limit": margin_limit,
                "margin_change_1d": margin_change_1d,
                "margin_usage_pct": margin_usage_pct,
                "short_bal": short_bal,
                "short_margin_ratio_pct": short_margin_ratio_pct,
                "std_oi": std_oi if (has_futures and f_rows) else None,
                "std_vol": std_vol if (has_futures and f_rows) else None,
                "mini_oi": mini_oi if (has_futures and f_rows) else None,
                "mini_vol": mini_vol if (has_futures and f_rows) else None,
                "adj_oi": adj_oi if (has_futures and f_rows) else None,
                "adj_vol": adj_vol if (has_futures and f_rows) else None,
                "equiv_std_contracts": equiv_std_contracts,
                "equiv_lots": equiv_lots_rounded,
                "equiv_vol_contracts": equiv_vol_rounded,
                "fut_oi_change_1d": fut_oi_change_1d,
                "fut_to_margin_pct": fut_to_margin_pct,
                "near_fut_price": near_fut_price,
                "basis": basis,
                "basis_pct": basis_pct,
                "foreign_net": foreign_net,
                "trust_net": trust_net,
                "dealer_net": dealer_net,
                "inst_total_net": inst_total_net,
                "contracts_detail": list(contract_breakdown.values()),
            }
        )

    latest_rec: dict[str, Any] = {}
    if history:
        # Prefer latest row with margin or price data
        last = history[-1]
        valid_margin_rows = [r for r in history if r["margin_bal"] is not None]
        latest_margin_rec = valid_margin_rows[-1] if valid_margin_rows else last
        valid_fut_rows = [r for r in history if r["equiv_std_contracts"] is not None]
        latest_fut_rec = valid_fut_rows[-1] if valid_fut_rows else last

        # Multi-period margin changes
        m_series = [r["margin_bal"] for r in valid_margin_rows]
        m_latest = m_series[-1] if m_series else None
        margin_change_5d = (m_latest - m_series[-6]) if (m_latest is not None and len(m_series) >= 6) else None
        margin_change_20d = (m_latest - m_series[-21]) if (m_latest is not None and len(m_series) >= 21) else None
        margin_pr = _percentile_rank([float(x) for x in m_series if x is not None], float(m_latest) if m_latest is not None else None)

        # Multi-period futures OI changes
        f_series = [r["equiv_std_contracts"] for r in valid_fut_rows]
        f_latest = f_series[-1] if f_series else None
        fut_oi_change_5d = round(f_latest - f_series[-6], 2) if (f_latest is not None and len(f_series) >= 6) else None
        fut_oi_pr = _percentile_rank([float(x) for x in f_series if x is not None], float(f_latest) if f_latest is not None else None)

        # 5D institutional net total
        valid_inst_rows = [r for r in history if r["inst_total_net"] is not None]
        inst_net_5d = (
            round(sum(r["inst_total_net"] for r in valid_inst_rows[-5:]), 1)
            if valid_inst_rows
            else None
        )

        # Use latest margin ratio if margin exists on latest price date, else recompute against latest close
        maint_val = last["maint_ratio"]
        est_cost = last["est_margin_cost"]
        price_130 = last["price_130"]
        price_120 = last["price_120"]
        buf_130 = last["buffer_130_pct"]
        buf_120 = last["buffer_120_pct"]
        if maint_val is None and latest_margin_rec.get("margin_bal"):
            est_cost = latest_margin_rec.get("est_margin_cost")
            if est_cost and est_cost > 0:
                maint_val = round(last["close"] / (0.6 * est_cost) * 100.0, 2)
                price_130 = round(0.78 * est_cost, 2)
                price_120 = round(0.72 * est_cost, 2)
                buf_130 = round((price_130 - last["close"]) / last["close"] * 100.0, 2)
                buf_120 = round((price_120 - last["close"]) / last["close"] * 100.0, 2)

        status_code, status_label = classify_maintenance_status(maint_val)

        # Recompute fut_to_margin_pct using latest available futures & margin if dates differ slightly
        fut_to_margin = last["fut_to_margin_pct"]
        if fut_to_margin is None and latest_fut_rec.get("equiv_lots") is not None and latest_margin_rec.get("margin_bal"):
            fut_to_margin = round(
                latest_fut_rec["equiv_lots"] / float(latest_margin_rec["margin_bal"]) * 100.0, 2
            )

        signals: list[str] = []
        if inst_net_5d is not None and margin_change_5d is not None:
            if inst_net_5d > 0 and margin_change_5d < 0:
                signals.append("籌碼沉澱")
            elif inst_net_5d < 0 and margin_change_5d > 0 and maint_val is not None and maint_val < 140.0:
                signals.append("散戶接刀")
        if fut_oi_change_5d is not None and fut_oi_pr is not None and fut_oi_change_5d > 0 and fut_oi_pr >= 70.0:
            signals.append("期貨增倉")
        short_ratio = latest_margin_rec.get("short_margin_ratio_pct")
        if short_ratio is not None and short_ratio >= 20.0:
            signals.append("高券資比")

        latest_rec = {
            "price_date": last["date"],
            "margin_date": latest_margin_rec["date"] if valid_margin_rows else None,
            "futures_date": latest_fut_rec["date"] if valid_fut_rows else None,
            "close": last["close"],
            "spread": last["spread"],
            "change_pct": last["change_pct"],
            "volume_lots": last["volume_lots"],
            "est_margin_cost": est_cost,
            "maint_ratio": maint_val,
            "maint_status": status_code,
            "maint_label": status_label,
            "price_130": price_130,
            "price_120": price_120,
            "buffer_130_pct": buf_130,
            "buffer_120_pct": buf_120,
            "margin_bal": latest_margin_rec.get("margin_bal"),
            "margin_buy": latest_margin_rec.get("margin_buy"),
            "margin_sell": latest_margin_rec.get("margin_sell"),
            "margin_cash_repay": latest_margin_rec.get("margin_cash_repay"),
            "margin_limit": latest_margin_rec.get("margin_limit"),
            "margin_usage_pct": latest_margin_rec.get("margin_usage_pct"),
            "margin_change_1d": latest_margin_rec.get("margin_change_1d"),
            "margin_change_5d": margin_change_5d,
            "margin_change_20d": margin_change_20d,
            "margin_pr": margin_pr,
            "short_bal": latest_margin_rec.get("short_bal"),
            "short_margin_ratio_pct": short_ratio,
            "has_futures": has_futures,
            "std_oi": latest_fut_rec.get("std_oi") if valid_fut_rows else None,
            "std_vol": latest_fut_rec.get("std_vol") if valid_fut_rows else None,
            "mini_oi": latest_fut_rec.get("mini_oi") if valid_fut_rows else None,
            "mini_vol": latest_fut_rec.get("mini_vol") if valid_fut_rows else None,
            "adj_oi": latest_fut_rec.get("adj_oi") if valid_fut_rows else None,
            "adj_vol": latest_fut_rec.get("adj_vol") if valid_fut_rows else None,
            "equiv_std_contracts": latest_fut_rec.get("equiv_std_contracts") if valid_fut_rows else None,
            "equiv_lots": latest_fut_rec.get("equiv_lots") if valid_fut_rows else None,
            "equiv_vol_contracts": latest_fut_rec.get("equiv_vol_contracts") if valid_fut_rows else None,
            "fut_oi_change_1d": latest_fut_rec.get("fut_oi_change_1d") if valid_fut_rows else None,
            "fut_oi_change_5d": fut_oi_change_5d,
            "fut_oi_pr": fut_oi_pr,
            "fut_to_margin_pct": fut_to_margin,
            "near_fut_price": latest_fut_rec.get("near_fut_price") if valid_fut_rows else None,
            "basis": latest_fut_rec.get("basis") if valid_fut_rows else None,
            "basis_pct": latest_fut_rec.get("basis_pct") if valid_fut_rows else None,
            "contracts_detail": latest_fut_rec.get("contracts_detail", []) if valid_fut_rows else [],
            "foreign_net_1d": last["foreign_net"],
            "trust_net_1d": last["trust_net"],
            "dealer_net_1d": last["dealer_net"],
            "inst_net_1d": last["inst_total_net"],
            "inst_net_5d": inst_net_5d,
            "signals": signals,
        }

    # Trim history items to fields needed by UI charts
    compact_history = [
        {
            "date": h["date"],
            "close": h["close"],
            "spread": h["spread"],
            "change_pct": h["change_pct"],
            "est_margin_cost": h["est_margin_cost"],
            "maint_ratio": h["maint_ratio"],
            "price_130": h["price_130"],
            "price_120": h["price_120"],
            "margin_bal": h["margin_bal"],
            "margin_change_1d": h["margin_change_1d"],
            "margin_cash_repay": h["margin_cash_repay"],
            "short_bal": h["short_bal"],
            "std_oi": h["std_oi"],
            "mini_oi": h["mini_oi"],
            "equiv_std_contracts": h["equiv_std_contracts"],
            "equiv_lots": h["equiv_lots"],
            "fut_to_margin_pct": h["fut_to_margin_pct"],
            "basis": h["basis"],
            "inst_total_net": h["inst_total_net"],
            "foreign_net": h["foreign_net"],
            "trust_net": h["trust_net"],
            "dealer_net": h["dealer_net"],
        }
        for h in history
    ]

    return {
        "meta": stock_meta,
        "latest": latest_rec,
        "history": compact_history,
    }
