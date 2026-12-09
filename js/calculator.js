// Pure ES Module port of scripts/calculator.py — keeps browser-fetched stock analytics 100% consistent with Python ETL.

function toFloat(val, fallback = 0.0) {
  if (val === null || val === undefined || val === "") return fallback;
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const s = String(val).replace(/,/g, "").trim();
  if (!s || s === "-" || s === "--" || s === "N/A" || s === "null" || s === "None") {
    return fallback;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

function toInt(val, fallback = 0) {
  return Math.round(toFloat(val, fallback));
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

export function classifyMaintenanceStatus(maintRatio) {
  if (maintRatio === null || maintRatio === undefined) {
    return { code: "none", label: "無信用交易" };
  }
  if (maintRatio < 120.0) {
    return { code: "danger", label: "追繳警戒 (<120%)" };
  }
  if (maintRatio < 130.0) {
    return { code: "warning", label: "破舊制線 (120-130%)" };
  }
  if (maintRatio < 140.0) {
    return { code: "watch", label: "偏低注意 (130-140%)" };
  }
  return { code: "safe", label: "穩健 (≥140%)" };
}

function percentileRank(values, target) {
  if (target === null || target === undefined || !values.length) return null;
  let le = 0;
  for (const v of values) {
    if (v <= target) le += 1;
  }
  return round1((le / values.length) * 100.0);
}

export function computeStockAnalytics(stockMeta, priceRows, marginRows, futuresRows, instRows) {
  const contracts = Array.isArray(stockMeta?.futures_contracts) ? stockMeta.futures_contracts : [];
  const specByCode = new Map();
  for (const c of contracts) {
    if (c?.code) specByCode.set(c.code, c);
  }
  const hasFutures = specByCode.size > 0;

  const priceByDate = new Map();
  for (const r of priceRows || []) {
    const d = String(r?.date || "").trim();
    const c = toFloat(r?.close, 0.0);
    if (d && c > 0) priceByDate.set(d, r);
  }

  const marginByDate = new Map();
  for (const r of marginRows || []) {
    const d = String(r?.date || "").trim();
    if (d) marginByDate.set(d, r);
  }

  const futByDate = new Map();
  for (const r of futuresRows || []) {
    const d = String(r?.date || "").trim();
    const session = String(r?.trading_session || "position").trim();
    const cdate = String(r?.contract_date || "").trim();
    const fid = String(r?.futures_id || "").trim();
    if (!d || session !== "position" || cdate.includes("/") || !specByCode.has(fid)) {
      continue;
    }
    if (!futByDate.has(d)) futByDate.set(d, []);
    futByDate.get(d).push(r);
  }

  const instByDate = new Map();
  for (const r of instRows || []) {
    const d = String(r?.date || "").trim();
    if (!d) continue;
    if (!instByDate.has(d)) {
      instByDate.set(d, { foreign: 0, trust: 0, dealer: 0, total: 0 });
    }
    const bucket = instByDate.get(d);
    const netLots = (toFloat(r?.buy, 0) - toFloat(r?.sell, 0)) / 1000.0;
    const name = String(r?.name || "").trim();
    if (name === "Foreign_Investor" || name === "Foreign_Dealer_Self") {
      bucket.foreign += netLots;
    } else if (name === "Investment_Trust") {
      bucket.trust += netLots;
    } else if (name === "Dealer_self" || name === "Dealer_Hedging") {
      bucket.dealer += netLots;
    }
    bucket.total += netLots;
  }

  const allDates = Array.from(priceByDate.keys()).sort();
  const history = [];

  let rollingCost = null;
  let prevClose = null;
  let prevEquivStd = null;
  let prevMarginBal = null;

  for (const d of allDates) {
    const p = priceByDate.get(d);
    const close = toFloat(p.close, 0);
    const high = toFloat(p.max, 0);
    const low = toFloat(p.min, 0);
    const spread = toFloat(p.spread, 0);
    const volumeShares = toFloat(p.Trading_Volume, 0);
    const ptyp = high > 0 && low > 0 ? (high + low + close) / 3.0 : close;

    if (rollingCost !== null && prevClose && prevClose > 0) {
      const pref = close - spread;
      if (pref > 0 && Math.abs(pref - prevClose) / prevClose > 0.005) {
        rollingCost *= pref / prevClose;
      }
    }

    const m = marginByDate.get(d) || null;
    let marginBal = null;
    let marginYb = null;
    let marginBuy = null;
    let marginSell = null;
    let marginCashRepay = null;
    let marginLimit = null;
    let marginChange1d = null;
    let marginUsagePct = null;
    let shortBal = null;
    let shortMarginRatioPct = null;

    if (m) {
      const yb = toInt(m.MarginPurchaseYesterdayBalance, 0);
      const buy = toInt(m.MarginPurchaseBuy, 0);
      const sell = toInt(m.MarginPurchaseSell, 0);
      const cashRepay = toInt(m.MarginPurchaseCashRepayment, 0);
      const tb = toInt(m.MarginPurchaseTodayBalance, 0);
      const limit = toInt(m.MarginPurchaseLimit, 0);
      const sb = toInt(m.ShortSaleTodayBalance, 0);

      const out = sell + cashRepay;
      if (rollingCost === null) {
        rollingCost = ptyp;
      } else if (tb > 0) {
        const rem = Math.max(0, yb - out);
        const denom = rem + buy;
        rollingCost = denom > 0 ? (rem * rollingCost + buy * ptyp) / denom : ptyp;
      } else {
        rollingCost = ptyp;
      }

      marginBal = tb;
      marginYb = yb;
      marginBuy = buy;
      marginSell = sell;
      marginCashRepay = cashRepay;
      marginLimit = limit;
      marginChange1d = yb > 0 || prevMarginBal === null ? tb - yb : tb - prevMarginBal;
      marginUsagePct = limit > 0 ? round2((tb / limit) * 100.0) : null;
      shortBal = sb;
      shortMarginRatioPct = tb > 0 ? round2((sb / tb) * 100.0) : null;
      prevMarginBal = tb;
    } else if (rollingCost === null) {
      rollingCost = ptyp;
    }

    prevClose = close;

    let maintRatio = null;
    let price130 = null;
    let price120 = null;
    let buffer130Pct = null;
    let buffer120Pct = null;

    if (marginBal !== null && marginBal > 0 && rollingCost && rollingCost > 0) {
      maintRatio = round2((close / (0.6 * rollingCost)) * 100.0);
      price130 = round2(0.78 * rollingCost);
      price120 = round2(0.72 * rollingCost);
      buffer130Pct = round2(((price130 - close) / close) * 100.0);
      buffer120Pct = round2(((price120 - close) / close) * 100.0);
    }

    const fRows = futByDate.get(d) || [];
    let stdOi = 0;
    let stdVol = 0;
    let miniOi = 0;
    let miniVol = 0;
    let adjOi = 0;
    let adjVol = 0;
    let equivLots = 0.0;
    let equivVolContracts = 0.0;
    const contractBreakdown = new Map();
    const nearCandidates = [];

    for (const fr of fRows) {
      const fid = String(fr.futures_id || "").trim();
      const spec = specByCode.get(fid);
      const shares = Number(spec.shares);
      const ctype = spec.type;
      const oi = toInt(fr.open_interest, 0);
      const vol = toInt(fr.volume, 0);

      if (ctype === "standard") {
        stdOi += oi;
        stdVol += vol;
      } else if (ctype === "mini") {
        miniOi += oi;
        miniVol += vol;
      } else {
        adjOi += oi;
        adjVol += vol;
      }

      equivLots += oi * (shares / 1000.0);
      equivVolContracts += vol * (shares / 2000.0);

      if (!contractBreakdown.has(fid)) {
        contractBreakdown.set(fid, {
          code: fid,
          name: spec.name,
          type: ctype,
          shares: spec.shares,
          oi: 0,
          volume: 0,
        });
      }
      const bd = contractBreakdown.get(fid);
      bd.oi += oi;
      bd.volume += vol;

      const cdate = String(fr.contract_date || "").trim();
      if (/^\d{6}$/.test(cdate) && (oi > 0 || vol > 0)) {
        let px = toFloat(fr.close, 0);
        if (px <= 0) px = toFloat(fr.settlement_price, 0);
        if (px > 0) {
          nearCandidates.push({
            typeRank: shares >= 1000 ? 0 : 1,
            cdate,
            px,
          });
        }
      }
    }

    let equivStdContracts = null;
    let equivLotsRounded = null;
    let equivVolRounded = null;
    let futOiChange1d = null;
    let futToMarginPct = null;
    let nearFutPrice = null;
    let basis = null;
    let basisPct = null;

    if (hasFutures && fRows.length > 0) {
      equivLotsRounded = round2(equivLots);
      equivStdContracts = round2(equivLots / 2.0);
      equivVolRounded = round2(equivVolContracts);
      if (prevEquivStd !== null) {
        futOiChange1d = round2(equivStdContracts - prevEquivStd);
      }
      prevEquivStd = equivStdContracts;

      if (marginBal && marginBal > 0) {
        futToMarginPct = round2((equivLots / marginBal) * 100.0);
      }

      if (nearCandidates.length > 0) {
        nearCandidates.sort((a, b) => (a.cdate !== b.cdate ? a.cdate.localeCompare(b.cdate) : a.typeRank - b.typeRank));
        nearFutPrice = round2(nearCandidates[0].px);
        basis = round2(nearFutPrice - close);
        basisPct = round2((basis / close) * 100.0);
      }
    }

    const instInfo = instByDate.get(d);
    const foreignNet = instInfo ? round1(instInfo.foreign) : null;
    const trustNet = instInfo ? round1(instInfo.trust) : null;
    const dealerNet = instInfo ? round1(instInfo.dealer) : null;
    const instTotalNet = instInfo ? round1(instInfo.total) : null;

    const prevRef = close - spread;
    const changePct = prevRef > 0 ? round2((spread / prevRef) * 100.0) : 0.0;

    history.push({
      date: d,
      close: round2(close),
      spread: round2(spread),
      change_pct: changePct,
      volume_lots: round1(volumeShares / 1000.0),
      est_margin_cost: rollingCost ? round2(rollingCost) : null,
      maint_ratio: maintRatio,
      price_130: price130,
      price_120: price120,
      buffer_130_pct: buffer130Pct,
      buffer_120_pct: buffer120Pct,
      margin_bal: marginBal,
      margin_yb: marginYb,
      margin_buy: marginBuy,
      margin_sell: marginSell,
      margin_cash_repay: marginCashRepay,
      margin_limit: marginLimit,
      margin_change_1d: marginChange1d,
      margin_usage_pct: marginUsagePct,
      short_bal: shortBal,
      short_margin_ratio_pct: shortMarginRatioPct,
      std_oi: hasFutures && fRows.length ? stdOi : null,
      std_vol: hasFutures && fRows.length ? stdVol : null,
      mini_oi: hasFutures && fRows.length ? miniOi : null,
      mini_vol: hasFutures && fRows.length ? miniVol : null,
      adj_oi: hasFutures && fRows.length ? adjOi : null,
      adj_vol: hasFutures && fRows.length ? adjVol : null,
      equiv_std_contracts: equivStdContracts,
      equiv_lots: equivLotsRounded,
      equiv_vol_contracts: equivVolRounded,
      fut_oi_change_1d: futOiChange1d,
      fut_to_margin_pct: futToMarginPct,
      near_fut_price: nearFutPrice,
      basis,
      basis_pct: basisPct,
      foreign_net: foreignNet,
      trust_net: trustNet,
      dealer_net: dealerNet,
      inst_total_net: instTotalNet,
      contracts_detail: Array.from(contractBreakdown.values()),
    });
  }

  let latest = {};
  if (history.length > 0) {
    const last = history[history.length - 1];
    const validMarginRows = history.filter((r) => r.margin_bal !== null);
    const latestMarginRec = validMarginRows.length ? validMarginRows[validMarginRows.length - 1] : last;
    const validFutRows = history.filter((r) => r.equiv_std_contracts !== null);
    const latestFutRec = validFutRows.length ? validFutRows[validFutRows.length - 1] : last;

    const mSeries = validMarginRows.map((r) => r.margin_bal);
    const mLatest = mSeries.length ? mSeries[mSeries.length - 1] : null;
    const marginChange5d = mLatest !== null && mSeries.length >= 6 ? mLatest - mSeries[mSeries.length - 6] : null;
    const marginChange20d = mLatest !== null && mSeries.length >= 21 ? mLatest - mSeries[mSeries.length - 21] : null;
    const marginPr = percentileRank(mSeries, mLatest);

    const fSeries = validFutRows.map((r) => r.equiv_std_contracts);
    const fLatest = fSeries.length ? fSeries[fSeries.length - 1] : null;
    const futOiChange5d = fLatest !== null && fSeries.length >= 6 ? round2(fLatest - fSeries[fSeries.length - 6]) : null;
    const futOiPr = percentileRank(fSeries, fLatest);

    const validInstRows = history.filter((r) => r.inst_total_net !== null);
    const instNet5d = validInstRows.length
      ? round1(validInstRows.slice(-5).reduce((acc, r) => acc + r.inst_total_net, 0))
      : null;

    let maintVal = last.maint_ratio;
    let estCost = last.est_margin_cost;
    let price130 = last.price_130;
    let price120 = last.price_120;
    let buf130 = last.buffer_130_pct;
    let buf120 = last.buffer_120_pct;

    if (maintVal === null && latestMarginRec.margin_bal) {
      estCost = latestMarginRec.est_margin_cost;
      if (estCost && estCost > 0) {
        maintVal = round2((last.close / (0.6 * estCost)) * 100.0);
        price130 = round2(0.78 * estCost);
        price120 = round2(0.72 * estCost);
        buf130 = round2(((price130 - last.close) / last.close) * 100.0);
        buf120 = round2(((price120 - last.close) / last.close) * 100.0);
      }
    }

    const { code: statusCode, label: statusLabel } = classifyMaintenanceStatus(maintVal);

    let futToMargin = last.fut_to_margin_pct;
    if (futToMargin === null && latestFutRec.equiv_lots !== null && latestMarginRec.margin_bal) {
      futToMargin = round2((latestFutRec.equiv_lots / latestMarginRec.margin_bal) * 100.0);
    }

    const signals = [];
    if (instNet5d !== null && marginChange5d !== null) {
      if (instNet5d > 0 && marginChange5d < 0) {
        signals.push("籌碼沉澱");
      } else if (instNet5d < 0 && marginChange5d > 0 && maintVal !== null && maintVal < 140.0) {
        signals.push("散戶接刀");
      }
    }
    if (futOiChange5d !== null && futOiPr !== null && futOiChange5d > 0 && futOiPr >= 70.0) {
      signals.push("期貨增倉");
    }
    const shortRatio = latestMarginRec.short_margin_ratio_pct;
    if (shortRatio !== null && shortRatio >= 20.0) {
      signals.push("高券資比");
    }

    latest = {
      price_date: last.date,
      margin_date: validMarginRows.length ? latestMarginRec.date : null,
      futures_date: validFutRows.length ? latestFutRec.date : null,
      close: last.close,
      spread: last.spread,
      change_pct: last.change_pct,
      volume_lots: last.volume_lots,
      est_margin_cost: estCost,
      maint_ratio: maintVal,
      maint_status: statusCode,
      maint_label: statusLabel,
      price_130: price130,
      price_120: price120,
      buffer_130_pct: buf130,
      buffer_120_pct: buf120,
      margin_bal: latestMarginRec.margin_bal,
      margin_buy: latestMarginRec.margin_buy,
      margin_sell: latestMarginRec.margin_sell,
      margin_cash_repay: latestMarginRec.margin_cash_repay,
      margin_limit: latestMarginRec.margin_limit,
      margin_usage_pct: latestMarginRec.margin_usage_pct,
      margin_change_1d: latestMarginRec.margin_change_1d,
      margin_change_5d: marginChange5d,
      margin_change_20d: marginChange20d,
      margin_pr: marginPr,
      short_bal: latestMarginRec.short_bal,
      short_margin_ratio_pct: shortRatio,
      has_futures: hasFutures,
      std_oi: validFutRows.length ? latestFutRec.std_oi : null,
      std_vol: validFutRows.length ? latestFutRec.std_vol : null,
      mini_oi: validFutRows.length ? latestFutRec.mini_oi : null,
      mini_vol: validFutRows.length ? latestFutRec.mini_vol : null,
      adj_oi: validFutRows.length ? latestFutRec.adj_oi : null,
      adj_vol: validFutRows.length ? latestFutRec.adj_vol : null,
      equiv_std_contracts: validFutRows.length ? latestFutRec.equiv_std_contracts : null,
      equiv_lots: validFutRows.length ? latestFutRec.equiv_lots : null,
      equiv_vol_contracts: validFutRows.length ? latestFutRec.equiv_vol_contracts : null,
      fut_oi_change_1d: validFutRows.length ? latestFutRec.fut_oi_change_1d : null,
      fut_oi_change_5d: futOiChange5d,
      fut_oi_pr: futOiPr,
      fut_to_margin_pct: futToMargin,
      near_fut_price: validFutRows.length ? latestFutRec.near_fut_price : null,
      basis: validFutRows.length ? latestFutRec.basis : null,
      basis_pct: validFutRows.length ? latestFutRec.basis_pct : null,
      contracts_detail: validFutRows.length ? latestFutRec.contracts_detail || [] : [],
      foreign_net_1d: last.foreign_net,
      trust_net_1d: last.trust_net,
      dealer_net_1d: last.dealer_net,
      inst_net_1d: last.inst_total_net,
      inst_net_5d: instNet5d,
      signals,
    };
  }

  const compactHistory = history.map((h) => ({
    date: h.date,
    close: h.close,
    spread: h.spread,
    change_pct: h.change_pct,
    est_margin_cost: h.est_margin_cost,
    maint_ratio: h.maint_ratio,
    price_130: h.price_130,
    price_120: h.price_120,
    margin_bal: h.margin_bal,
    margin_change_1d: h.margin_change_1d,
    margin_cash_repay: h.margin_cash_repay,
    short_bal: h.short_bal,
    std_oi: h.std_oi,
    mini_oi: h.mini_oi,
    equiv_std_contracts: h.equiv_std_contracts,
    equiv_lots: h.equiv_lots,
    fut_to_margin_pct: h.fut_to_margin_pct,
    basis: h.basis,
    inst_total_net: h.inst_total_net,
    foreign_net: h.foreign_net,
    trust_net: h.trust_net,
    dealer_net: h.dealer_net,
  }));

  return {
    meta: stockMeta,
    latest,
    history: compactHistory,
  };
}
