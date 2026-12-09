import { fetchLiveStockAnalytics, loadInitialSnapshots } from "./api.js";
import { DeepDiveCharts } from "./charts.js";

const WATCHLIST_STORAGE_KEY = "tw_watchlist_ids_v1";
const THEME_STORAGE_KEY = "tw_dashboard_theme_v1";

const state = {
  defaultStocks: [],
  watchlistIds: [],
  stocksIndex: [],
  indexById: new Map(),
  stockDataMap: new Map(),
  loadingIds: new Set(),
  selectedId: null,
  sortKey: "maint_ratio",
  sortDir: "asc",
  filterMode: "all",
  timeframeDays: 60,
  pane3Mode: "futures",
  theme: "dark",
  acSelectedIndex: -1,
  acMatches: [],
};

const charts = new DeepDiveCharts();

const dom = {
  badgeMarginDate: document.getElementById("badge-margin-date"),
  badgeFuturesDate: document.getElementById("badge-futures-date"),
  badgeGeneratedAt: document.getElementById("badge-generated-at"),
  searchInput: document.getElementById("stock-search-input"),
  addStockBtn: document.getElementById("add-stock-btn"),
  acMenu: document.getElementById("autocomplete-menu"),
  refreshBtn: document.getElementById("refresh-live-btn"),
  shareBtn: document.getElementById("share-watchlist-btn"),
  exportBtn: document.getElementById("export-json-btn"),
  importInput: document.getElementById("import-json-input"),
  resetBtn: document.getElementById("reset-watchlist-btn"),
  themeBtn: document.getElementById("theme-toggle-btn"),
  kpiTotalCount: document.getElementById("kpi-total-count"),
  kpiSsfCount: document.getElementById("kpi-ssf-count"),
  kpiAlertCount: document.getElementById("kpi-alert-count"),
  kpiAlertSub: document.getElementById("kpi-alert-sub"),
  kpiTopMargin: document.getElementById("kpi-top-margin"),
  kpiTopMarginSub: document.getElementById("kpi-top-margin-sub"),
  kpiTopFut: document.getElementById("kpi-top-fut"),
  kpiTopFutSub: document.getElementById("kpi-top-fut-sub"),
  kpiStableCount: document.getElementById("kpi-stable-count"),
  tbody: document.getElementById("watchlist-tbody"),
  detailTitle: document.getElementById("detail-stock-title"),
  detailMarketBadge: document.getElementById("detail-market-badge"),
  detailMaintBadge: document.getElementById("detail-maint-badge"),
  detailSignals: document.getElementById("detail-signals"),
  detailGrid: document.getElementById("detail-metrics-grid"),
  pane3Title: document.getElementById("pane3-title"),
  pane3ModeFutures: document.getElementById("pane3-mode-futures"),
  pane3ModeInst: document.getElementById("pane3-mode-inst"),
  toast: document.getElementById("toast"),
};

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtNum(val, digits = 0) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  return Number(val).toLocaleString("zh-TW", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function fmtSigned(val, digits = 0, suffix = "") {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  const prefix = val > 0 ? "+" : "";
  return `${prefix}${fmtNum(val, digits)}${suffix}`;
}

function signClass(val) {
  if (val === null || val === undefined || val === 0) return "";
  return val > 0 ? "text-up" : "text-down";
}

let toastTimer = null;
function showToast(msg, isError = false) {
  dom.toast.textContent = msg;
  dom.toast.className = `toast show${isError ? " error" : ""}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom.toast.classList.remove("show");
  }, 3200);
}

function applyTheme(theme) {
  state.theme = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", state.theme);
  dom.themeBtn.textContent = state.theme === "dark" ? "淺色主題" : "深色主題";
  try {
    localStorage.setItem(THEME_STORAGE_KEY, state.theme);
  } catch {
    // ignore storage restriction
  }
  renderSelectedCharts();
}

function saveWatchlistIds() {
  try {
    localStorage.setItem(WATCHLIST_STORAGE_KEY, JSON.stringify(state.watchlistIds));
  } catch {
    // ignore
  }
}

function resolveInitialWatchlistIds(defaultIds) {
  const params = new URLSearchParams(window.location.search);
  const urlStocks = params.get("stocks");
  if (urlStocks) {
    const parsed = urlStocks
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s && state.indexById.has(s));
    if (parsed.length > 0) {
      return Array.from(new Set(parsed));
    }
  }

  try {
    const saved = localStorage.getItem(WATCHLIST_STORAGE_KEY);
    if (saved) {
      const arr = JSON.parse(saved);
      if (Array.isArray(arr) && arr.length > 0) {
        const valid = arr.map((s) => String(s).trim()).filter((s) => state.indexById.has(s));
        if (valid.length > 0) return Array.from(new Set(valid));
      }
    }
  } catch {
    // ignore
  }

  return [...defaultIds];
}

function getFilteredAndSortedIds() {
  const rows = [];
  for (const sid of state.watchlistIds) {
    const data = state.stockDataMap.get(sid);
    const meta = data?.meta || state.indexById.get(sid);
    const lt = data?.latest || {};
    if (!meta) continue;

    if (state.filterMode === "alert") {
      if (lt.maint_ratio === null || lt.maint_ratio === undefined || lt.maint_ratio >= 140) continue;
    } else if (state.filterMode === "stable") {
      if (!Array.isArray(lt.signals) || !lt.signals.includes("籌碼沉澱")) continue;
    } else if (state.filterMode === "futures_up") {
      if (lt.fut_oi_change_1d === null || lt.fut_oi_change_1d === undefined || lt.fut_oi_change_1d <= 0) continue;
    }

    rows.push({ sid, meta, lt });
  }

  const key = state.sortKey;
  const dir = state.sortDir === "asc" ? 1 : -1;

  rows.sort((a, b) => {
    if (key === "stock_id") {
      return a.sid.localeCompare(b.sid) * dir;
    }
    const va = a.lt[key];
    const vb = b.lt[key];
    const aNull = va === null || va === undefined;
    const bNull = vb === null || vb === undefined;
    if (aNull && bNull) return a.sid.localeCompare(b.sid);
    if (aNull) return 1;
    if (bNull) return -1;
    if (va === vb) return a.sid.localeCompare(b.sid);
    return (va < vb ? -1 : 1) * dir;
  });

  return rows;
}

function renderKPIs() {
  const loaded = state.watchlistIds
    .map((sid) => state.stockDataMap.get(sid))
    .filter((d) => d && d.latest && d.latest.close);

  const total = state.watchlistIds.length;
  const ssfCount = loaded.filter((d) => d.latest.has_futures).length;
  dom.kpiTotalCount.textContent = `${total} 檔`;
  dom.kpiSsfCount.textContent = `含個股期貨標的：${ssfCount} 檔`;

  const under120 = loaded.filter((d) => d.latest.maint_ratio !== null && d.latest.maint_ratio < 120).length;
  const under130 = loaded.filter((d) => d.latest.maint_ratio !== null && d.latest.maint_ratio < 130).length;
  const under140 = loaded.filter((d) => d.latest.maint_ratio !== null && d.latest.maint_ratio < 140).length;

  dom.kpiAlertCount.innerHTML = `<span class="${under130 > 0 ? "text-up" : ""}">${under130}</span> <span class="text-muted" style="font-size:0.9rem">/ ${under120} 追繳</span>`;
  dom.kpiAlertSub.textContent = `低於 140% 注意警戒：${under140} 檔`;

  const withMarginChg = loaded.filter((d) => d.latest.margin_change_1d !== null && d.latest.margin_change_1d !== undefined);
  if (withMarginChg.length > 0) {
    const topM = [...withMarginChg].sort((a, b) => b.latest.margin_change_1d - a.latest.margin_change_1d)[0];
    dom.kpiTopMargin.textContent = `${topM.meta.stock_id} ${topM.meta.name}`;
    dom.kpiTopMarginSub.innerHTML = `<span class="${signClass(topM.latest.margin_change_1d)}">${fmtSigned(topM.latest.margin_change_1d, 0, " 張")}</span> (現償 ${fmtNum(topM.latest.margin_cash_repay)} 張)`;
  } else {
    dom.kpiTopMargin.textContent = "—";
    dom.kpiTopMarginSub.textContent = "—";
  }

  const withFutChg = loaded.filter((d) => d.latest.fut_oi_change_1d !== null && d.latest.fut_oi_change_1d !== undefined);
  if (withFutChg.length > 0) {
    const topF = [...withFutChg].sort((a, b) => b.latest.fut_oi_change_1d - a.latest.fut_oi_change_1d)[0];
    dom.kpiTopFut.textContent = `${topF.meta.stock_id} ${topF.meta.name}`;
    dom.kpiTopFutSub.innerHTML = `<span class="${signClass(topF.latest.fut_oi_change_1d)}">${fmtSigned(topF.latest.fut_oi_change_1d, 1, " 約當口")}</span>`;
  } else {
    dom.kpiTopFut.textContent = "—";
    dom.kpiTopFutSub.textContent = "—";
  }

  const stableCount = loaded.filter((d) => Array.isArray(d.latest.signals) && d.latest.signals.includes("籌碼沉澱")).length;
  dom.kpiStableCount.textContent = `${stableCount} 檔`;
}

function renderSortHeaders() {
  const headers = document.querySelectorAll("#watchlist-table th[data-sort]");
  headers.forEach((th) => {
    const key = th.dataset.sort;
    const baseLabel = th.textContent.replace(/\s*[▲▼]$/, "");
    if (key === state.sortKey) {
      th.classList.add("sort-active");
      th.textContent = `${baseLabel} ${state.sortDir === "asc" ? "▲" : "▼"}`;
    } else {
      th.classList.remove("sort-active");
      th.textContent = baseLabel;
    }
  });
}

function renderTable() {
  renderSortHeaders();
  const rows = getFilteredAndSortedIds();

  if (rows.length === 0) {
    dom.tbody.innerHTML = `
      <tr>
        <td colspan="8" style="text-align:center;padding:34px;color:var(--text-muted);">
          目前篩選條件下無符合標的，請切換上方篩選標籤或輸入股票代碼新增追蹤。
        </td>
      </tr>`;
    return;
  }

  const html = rows
    .map(({ sid, meta, lt }) => {
      const isSelected = sid === state.selectedId;
      const isLoading = state.loadingIds.has(sid);

      if (isLoading && !lt.close) {
        return `
          <tr data-sid="${escapeHtml(sid)}" class="${isSelected ? "selected" : ""}">
            <td>
              <div class="stock-cell">
                <div class="stock-main">
                  <div class="stock-title-line">
                    <span class="stock-code">${escapeHtml(sid)}</span>
                    <span class="stock-name">${escapeHtml(meta.name)}</span>
                    <span class="tag">${escapeHtml(meta.market)}</span>
                  </div>
                  <div class="stock-sub-line"><span class="text-muted">即時拉取 API 資料中...</span></div>
                </div>
                <button class="remove-row-btn" type="button" data-remove="${escapeHtml(sid)}" title="移除標的">×</button>
              </div>
            </td>
            <td colspan="7" style="text-align:center;color:var(--text-muted);">正在向 FinMind 下載近一年股價、融資與個股期貨資料...</td>
          </tr>`;
      }

      const signalHtml = (lt.signals || [])
        .map((sig) => {
          const cls = sig === "籌碼沉澱" ? "good" : sig === "散戶接刀" ? "warn" : "";
          return `<span class="tag-signal ${cls}">${escapeHtml(sig)}</span>`;
        })
        .join("");

      const chgCls = signClass(lt.spread);
      const prVal = lt.margin_pr ?? 0;

      const futBreakdownText = lt.has_futures
        ? lt.mini_oi > 0 || (meta.futures_contracts || []).some((c) => c.type === "mini")
          ? `標準 ${fmtNum(lt.std_oi)}口 / 小型 ${fmtNum(lt.mini_oi)}口`
          : `全月約當 ${fmtNum(lt.equiv_lots, 0)} 張`
        : "無個股期貨契約";

      const futMainHtml = lt.has_futures
        ? `<div class="cell-primary num">${fmtNum(lt.equiv_std_contracts, 1)} <span style="font-size:11px;font-weight:400">口</span></div>
           <div class="cell-sub num">${escapeHtml(futBreakdownText)} (<span class="${signClass(lt.fut_oi_change_1d)}">${fmtSigned(lt.fut_oi_change_1d, 1)}</span>)</div>`
        : `<div class="cell-primary text-muted">—</div><div class="cell-sub">無個股期貨</div>`;

      const basisStr =
        lt.basis !== null && lt.basis !== undefined
          ? `價差 <span class="${signClass(lt.basis)}">${fmtSigned(lt.basis, 2)}</span>`
          : "—";

      return `
        <tr data-sid="${escapeHtml(sid)}" class="${isSelected ? "selected" : ""}">
          <td>
            <div class="stock-cell">
              <div class="stock-main">
                <div class="stock-title-line">
                  <span class="stock-code">${escapeHtml(sid)}</span>
                  <span class="stock-name">${escapeHtml(meta.name)}</span>
                  <span class="tag">${escapeHtml(meta.market)}</span>
                </div>
                <div class="stock-sub-line">${signalHtml || `<span class="text-muted" style="font-size:11px">${escapeHtml(meta.industry || "")}</span>`}</div>
              </div>
              <button class="remove-row-btn" type="button" data-remove="${escapeHtml(sid)}" title="移除 ${escapeHtml(sid)}">×</button>
            </div>
          </td>
          <td>
            <div class="cell-primary num">${fmtNum(lt.close, 2)}</div>
            <div class="cell-sub num ${chgCls}">${fmtSigned(lt.spread, 2)} (${fmtSigned(lt.change_pct, 2, "%")})</div>
          </td>
          <td>
            <div class="cell-primary num">${fmtNum(lt.margin_bal)} <span style="font-size:11px;font-weight:400">張</span></div>
            <div class="cell-sub num">日 <span class="${signClass(lt.margin_change_1d)}">${fmtSigned(lt.margin_change_1d)}</span> · 5日 <span class="${signClass(lt.margin_change_5d)}">${fmtSigned(lt.margin_change_5d)}</span></div>
          </td>
          <td>
            <div class="pr-wrap">
              <div class="cell-primary num">${lt.margin_usage_pct !== null ? fmtNum(lt.margin_usage_pct, 2) + "%" : "—"} <span class="text-muted" style="font-size:11px">PR${fmtNum(lt.margin_pr, 0)}</span></div>
              <div class="pr-bar"><div class="pr-fill ${prVal >= 75 ? "high" : ""}" style="width:${Math.min(100, Math.max(0, prVal))}%"></div></div>
            </div>
          </td>
          <td>
            <div><span class="maint-badge ${escapeHtml(lt.maint_status || "none")} num">${lt.maint_ratio !== null ? fmtNum(lt.maint_ratio, 1) + "%" : "無融資"}</span></div>
            <div class="cell-sub num">均 ${fmtNum(lt.est_margin_cost, 1)} · 距120% ${lt.buffer_120_pct !== null ? fmtSigned(lt.buffer_120_pct, 1, "%") : "—"}</div>
          </td>
          <td>${futMainHtml}</td>
          <td>
            <div class="cell-primary num">${lt.fut_to_margin_pct !== null ? fmtNum(lt.fut_to_margin_pct, 1) + "%" : "—"}</div>
            <div class="cell-sub num">${basisStr}</div>
          </td>
          <td>
            <div class="cell-primary num">${lt.short_margin_ratio_pct !== null ? fmtNum(lt.short_margin_ratio_pct, 2) + "%" : "—"} <span class="text-muted" style="font-size:11px">(${fmtNum(lt.short_bal)}張)</span></div>
            <div class="cell-sub num">法人5日 <span class="${signClass(lt.inst_net_5d)}">${fmtSigned(lt.inst_net_5d, 0, "張")}</span></div>
          </td>
        </tr>`;
    })
    .join("");

  dom.tbody.innerHTML = html;
}

function renderSelectedDetails() {
  const data = state.stockDataMap.get(state.selectedId);
  if (!data || !data.latest) {
    dom.detailTitle.textContent = "請選擇個股檢視歷史走勢";
    dom.detailMarketBadge.textContent = "--";
    dom.detailMaintBadge.textContent = "--";
    dom.detailMaintBadge.className = "maint-badge none";
    dom.detailSignals.innerHTML = "";
    dom.detailGrid.innerHTML = "";
    return;
  }

  const { meta, latest: lt } = data;
  dom.detailTitle.textContent = `${meta.stock_id} ${meta.name}`;
  dom.detailMarketBadge.textContent = `${meta.market} · ${meta.industry || ""}`;
  dom.detailMaintBadge.textContent = lt.maint_ratio !== null ? `估算維持率 ${fmtNum(lt.maint_ratio, 2)}% (${lt.maint_label})` : "無信用交易資料";
  dom.detailMaintBadge.className = `maint-badge ${lt.maint_status || "none"} num`;

  dom.detailSignals.innerHTML = (lt.signals || [])
    .map((sig) => {
      const cls = sig === "籌碼沉澱" ? "good" : sig === "散戶接刀" ? "warn" : "";
      return `<span class="tag-signal ${cls}">${escapeHtml(sig)}</span>`;
    })
    .join("");

  const contractsHtml = (lt.contracts_detail || [])
    .map((c) => `${escapeHtml(c.code)}(${c.type === "mini" ? "小" : c.type === "adjusted" ? "調" : "標"}): ${fmtNum(c.oi)}口`)
    .join(" / ");

  const metrics = [
    {
      label: "收盤價 / 單日漲跌",
      val: `<span class="num">${fmtNum(lt.close, 2)}</span> <span class="num ${signClass(lt.spread)}" style="font-size:12px">${fmtSigned(lt.spread, 2)} (${fmtSigned(lt.change_pct, 2, "%")})</span>`,
      sub: `資料日期：${lt.price_date || "--"}`,
    },
    {
      label: "估算融資成本 ＆ 追繳防線",
      val: `<span class="num">${fmtNum(lt.est_margin_cost, 2)}</span>`,
      sub: `130%:${fmtNum(lt.price_130, 1)}(${fmtSigned(lt.buffer_130_pct, 1, "%")}) · 120%:${fmtNum(lt.price_120, 1)}(${fmtSigned(lt.buffer_120_pct, 1, "%")})`,
    },
    {
      label: "融資餘額 / 買賣與現償",
      val: `<span class="num">${fmtNum(lt.margin_bal)} 張</span> <span class="num ${signClass(lt.margin_change_1d)}" style="font-size:12px">(${fmtSigned(lt.margin_change_1d)})</span>`,
      sub: `買 ${fmtNum(lt.margin_buy)} · 賣 ${fmtNum(lt.margin_sell)} · 現償 ${fmtNum(lt.margin_cash_repay)} 張`,
    },
    {
      label: "融資水位 (使用率 / 20日變化)",
      val: `<span class="num">${lt.margin_usage_pct !== null ? fmtNum(lt.margin_usage_pct, 2) + "%" : "—"}</span> <span class="text-muted num" style="font-size:12px">(PR${fmtNum(lt.margin_pr, 0)})</span>`,
      sub: `5日 ${fmtSigned(lt.margin_change_5d)} 張 · 20日 ${fmtSigned(lt.margin_change_20d)} 張`,
    },
    {
      label: "個股期貨未平倉 (約當標準口)",
      val: lt.has_futures
        ? `<span class="num">${fmtNum(lt.equiv_std_contracts, 1)} 口</span> <span class="text-muted num" style="font-size:12px">(${fmtNum(lt.equiv_lots, 0)}張)</span>`
        : `<span class="text-muted">無個股期貨</span>`,
      sub: lt.has_futures ? `${contractsHtml || "—"} | 日成交約當 ${fmtNum(lt.equiv_vol_contracts, 1)} 口` : "此標的未掛牌個股期貨",
    },
    {
      label: "期資比 / 價差 / 法人(今日)",
      val: `<span class="num">${lt.fut_to_margin_pct !== null ? fmtNum(lt.fut_to_margin_pct, 1) + "%" : "—"}</span> <span class="num ${signClass(lt.basis)}" style="font-size:12px">價差 ${fmtSigned(lt.basis, 2)}</span>`,
      sub: `外資 ${fmtSigned(lt.foreign_net_1d, 0)} · 投信 ${fmtSigned(lt.trust_net_1d, 0)} · 自營 ${fmtSigned(lt.dealer_net_1d, 0)} 張`,
    },
  ];

  dom.detailGrid.innerHTML = metrics
    .map(
      (m) => `
      <div class="detail-stat">
        <span class="detail-stat-label">${m.label}</span>
        <div class="detail-stat-val">${m.val}</div>
        <span class="detail-stat-sub num">${m.sub}</span>
      </div>`
    )
    .join("");

  // Auto adjust Pane 3 mode availability if stock has no futures
  if (!lt.has_futures && state.pane3Mode === "futures") {
    dom.pane3ModeFutures.disabled = true;
    dom.pane3Title.textContent = "3. 三大法人現貨買賣超 vs 融資單日增減（此標的無個股期貨）";
  } else {
    dom.pane3ModeFutures.disabled = false;
    dom.pane3Title.textContent =
      state.pane3Mode === "futures"
        ? "3. 個股期貨未平倉約當標準口數（標準＋小型）＆ 期資比 (%)"
        : "3. 三大法人現貨買賣超 (張) vs 融資單日增減 (張)";
  }
}

function renderSelectedCharts() {
  const data = state.stockDataMap.get(state.selectedId);
  if (!data || !data.history?.length) return;
  try {
    charts.render(data, {
      days: state.timeframeDays,
      pane3Mode: state.pane3Mode,
      theme: state.theme,
    });
  } catch (err) {
    console.error("Chart render failed:", err);
  }
}

function renderAll() {
  renderKPIs();
  renderTable();
  renderSelectedDetails();
  renderSelectedCharts();
}

async function ensureStockLoaded(stockId, forceRefresh = false) {
  const meta = state.indexById.get(stockId);
  if (!meta) return;

  if (!forceRefresh && state.stockDataMap.has(stockId)) {
    return;
  }

  state.loadingIds.add(stockId);
  renderTable();
  try {
    const analytics = await fetchLiveStockAnalytics(meta, forceRefresh);
    state.stockDataMap.set(stockId, analytics);
  } catch (err) {
    showToast(`載入 ${stockId} ${meta.name} 失敗：${err.message}`, true);
    if (!state.stockDataMap.has(stockId)) {
      state.watchlistIds = state.watchlistIds.filter((id) => id !== stockId);
      saveWatchlistIds();
      if (state.selectedId === stockId) {
        state.selectedId = state.watchlistIds[0] || null;
      }
    }
  } finally {
    state.loadingIds.delete(stockId);
    renderAll();
  }
}

async function addStockById(stockId) {
  const sid = String(stockId || "").trim();
  const meta = state.indexById.get(sid);
  if (!meta) {
    showToast(`找不到代碼 ${sid}，請從下拉清單選擇上市櫃標的`, true);
    return;
  }

  dom.searchInput.value = "";
  closeAutocomplete();

  if (state.watchlistIds.includes(sid)) {
    state.selectedId = sid;
    renderAll();
    showToast(`${sid} ${meta.name} 已在追蹤清單中，已切換檢視`);
    return;
  }

  state.watchlistIds.unshift(sid);
  saveWatchlistIds();
  state.selectedId = sid;
  renderAll();
  await ensureStockLoaded(sid, false);
  showToast(`已新增 ${sid} ${meta.name} 至追蹤清單`);
}

function removeStockById(stockId) {
  if (state.watchlistIds.length <= 1) {
    showToast("至少須保留 1 檔追蹤標的", true);
    return;
  }
  state.watchlistIds = state.watchlistIds.filter((id) => id !== stockId);
  saveWatchlistIds();
  if (state.selectedId === stockId) {
    state.selectedId = state.watchlistIds[0] || null;
  }
  renderAll();
}

function searchStocks(query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return [];
  const exactCode = [];
  const prefixCode = [];
  const nameMatches = [];

  for (const item of state.stocksIndex) {
    const code = item.stock_id.toLowerCase();
    const name = item.name.toLowerCase();
    if (code === q) {
      exactCode.push(item);
    } else if (code.startsWith(q)) {
      prefixCode.push(item);
    } else if (name.includes(q) || code.includes(q)) {
      nameMatches.push(item);
    }
  }
  return [...exactCode, ...prefixCode, ...nameMatches].slice(0, 14);
}

function renderAutocomplete(matches) {
  state.acMatches = matches;
  state.acSelectedIndex = matches.length > 0 ? 0 : -1;

  if (matches.length === 0) {
    dom.acMenu.classList.remove("open");
    dom.acMenu.innerHTML = "";
    return;
  }

  dom.acMenu.innerHTML = matches
    .map((m, idx) => {
      const hasFut = Array.isArray(m.futures_contracts) && m.futures_contracts.length > 0;
      return `
        <button class="ac-item ${idx === 0 ? "active" : ""}" type="button" data-ac-id="${escapeHtml(m.stock_id)}" role="option">
          <span class="ac-left">
            <strong class="num">${escapeHtml(m.stock_id)}</strong>
            <span>${escapeHtml(m.name)}</span>
          </span>
          <span class="ac-badges">
            ${hasFut ? `<span class="tag tag-fut">個股期貨</span>` : ""}
            <span class="tag">${escapeHtml(m.market)}</span>
          </span>
        </button>`;
    })
    .join("");
  dom.acMenu.classList.add("open");
}

function closeAutocomplete() {
  state.acMatches = [];
  state.acSelectedIndex = -1;
  dom.acMenu.classList.remove("open");
}

function updateAutocompleteHighlight() {
  const items = dom.acMenu.querySelectorAll(".ac-item");
  items.forEach((el, i) => {
    el.classList.toggle("active", i === state.acSelectedIndex);
    if (i === state.acSelectedIndex) el.scrollIntoView({ block: "nearest" });
  });
}

function bindEvents() {
  // Search input & autocomplete
  dom.searchInput.addEventListener("input", () => {
    const matches = searchStocks(dom.searchInput.value);
    renderAutocomplete(matches);
  });

  dom.searchInput.addEventListener("keydown", (e) => {
    if (!dom.acMenu.classList.contains("open") && e.key === "Enter") {
      const matches = searchStocks(dom.searchInput.value);
      if (matches.length > 0) addStockById(matches[0].stock_id);
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (state.acMatches.length > 0) {
        state.acSelectedIndex = (state.acSelectedIndex + 1) % state.acMatches.length;
        updateAutocompleteHighlight();
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (state.acMatches.length > 0) {
        state.acSelectedIndex = (state.acSelectedIndex - 1 + state.acMatches.length) % state.acMatches.length;
        updateAutocompleteHighlight();
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (state.acSelectedIndex >= 0 && state.acMatches[state.acSelectedIndex]) {
        addStockById(state.acMatches[state.acSelectedIndex].stock_id);
      }
    } else if (e.key === "Escape") {
      closeAutocomplete();
    }
  });

  dom.acMenu.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-ac-id]");
    if (btn) addStockById(btn.dataset.acId);
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".search-box-wrap")) closeAutocomplete();
  });

  dom.addStockBtn.addEventListener("click", () => {
    const matches = searchStocks(dom.searchInput.value);
    if (matches.length > 0) {
      addStockById(matches[0].stock_id);
    } else {
      showToast("請輸入有效的上市櫃股票代碼或中文名稱", true);
    }
  });

  // Quick-add hint chips
  document.querySelectorAll("[data-quick-add]").forEach((btn) => {
    btn.addEventListener("click", () => addStockById(btn.dataset.quickAdd));
  });

  // Table row select, remove & column sorting
  dom.tbody.addEventListener("click", (e) => {
    const removeBtn = e.target.closest("[data-remove]");
    if (removeBtn) {
      e.stopPropagation();
      removeStockById(removeBtn.dataset.remove);
      return;
    }
    const row = e.target.closest("tr[data-sid]");
    if (row) {
      state.selectedId = row.dataset.sid;
      renderTable();
      renderSelectedDetails();
      renderSelectedCharts();
    }
  });

  document.querySelectorAll("#watchlist-table th[data-sort]").forEach((th) => {
    th.addEventListener("click", () => {
      const key = th.dataset.sort;
      if (state.sortKey === key) {
        state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
      } else {
        state.sortKey = key;
        state.sortDir = key === "maint_ratio" || key === "stock_id" ? "asc" : "desc";
      }
      renderTable();
    });
  });

  // Filter pills
  document.querySelectorAll("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-filter]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.filterMode = btn.dataset.filter;
      renderTable();
    });
  });

  // Timeframe buttons
  document.querySelectorAll("[data-days]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-days]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.timeframeDays = Number(btn.dataset.days);
      renderSelectedCharts();
    });
  });

  // Pane 3 mode toggle
  document.querySelectorAll("[data-pane3]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.disabled) return;
      document.querySelectorAll("[data-pane3]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.pane3Mode = btn.dataset.pane3;
      renderSelectedDetails();
      renderSelectedCharts();
    });
  });

  // Theme toggle
  dom.themeBtn.addEventListener("click", () => {
    applyTheme(state.theme === "dark" ? "light" : "dark");
  });

  // Refresh live API for all watchlist stocks
  dom.refreshBtn.addEventListener("click", async () => {
    dom.refreshBtn.disabled = true;
    dom.refreshBtn.textContent = "同步中...";
    try {
      await Promise.all(state.watchlistIds.map((sid) => ensureStockLoaded(sid, true)));
      showToast("已完成即時 API 同步更新");
    } finally {
      dom.refreshBtn.disabled = false;
      dom.refreshBtn.textContent = "同步最新即時 API";
    }
  });

  // Share link
  dom.shareBtn.addEventListener("click", async () => {
    const url = new URL(window.location.href);
    url.searchParams.set("stocks", state.watchlistIds.join(","));
    try {
      await navigator.clipboard.writeText(url.toString());
      showToast("已複製包含目前追蹤清單的分享網址！");
    } catch {
      window.history.replaceState({}, "", url.toString());
      showToast("已將目前清單寫入網址列，可直接複製網址分享！");
    }
  });

  // Export JSON
  dom.exportBtn.addEventListener("click", () => {
    const blob = new Blob(
      [JSON.stringify({ watchlist: state.watchlistIds, exported_at: new Date().toISOString() }, null, 2)],
      { type: "application/json" }
    );
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `tw-margin-futures-watchlist-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    showToast("已匯出追蹤清單 JSON");
  });

  // Import JSON
  dom.importInput.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const ids = Array.isArray(parsed) ? parsed : parsed.watchlist || parsed.default_stocks || [];
      const valid = ids.map((s) => String(s).trim()).filter((s) => state.indexById.has(s));
      if (valid.length === 0) throw new Error("檔案中無有效的台股代碼");
      state.watchlistIds = Array.from(new Set(valid));
      saveWatchlistIds();
      state.selectedId = state.watchlistIds[0];
      renderAll();
      await Promise.all(state.watchlistIds.map((sid) => ensureStockLoaded(sid, false)));
      showToast(`已成功匯入 ${state.watchlistIds.length} 檔標的`);
    } catch (err) {
      showToast(`匯入失敗：${err.message}`, true);
    } finally {
      dom.importInput.value = "";
    }
  });

  // Reset to default 10 stocks
  dom.resetBtn.addEventListener("click", async () => {
    state.watchlistIds = [...state.defaultStocks];
    saveWatchlistIds();
    window.history.replaceState({}, "", window.location.pathname);
    state.selectedId = state.watchlistIds[0] || null;
    renderAll();
    await Promise.all(state.watchlistIds.map((sid) => ensureStockLoaded(sid, false)));
    showToast("已恢復為預設 10 檔追蹤清單");
  });
}

async function init() {
  try {
    const savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
    if (savedTheme === "light" || savedTheme === "dark") {
      applyTheme(savedTheme);
    }
  } catch {
    // ignore
  }

  bindEvents();

  try {
    const { watchlistData, stocksIndex } = await loadInitialSnapshots();
    state.stocksIndex = stocksIndex.stocks || [];
    state.indexById = new Map(state.stocksIndex.map((s) => [s.stock_id, s]));
    state.defaultStocks = watchlistData.default_stocks || [];

    for (const [sid, payload] of Object.entries(watchlistData.stocks || {})) {
      state.stockDataMap.set(sid, payload);
    }

    dom.badgeMarginDate.textContent = watchlistData.latest_margin_date || "--";
    dom.badgeFuturesDate.textContent = watchlistData.latest_futures_date || "--";
    dom.badgeGeneratedAt.textContent = (watchlistData.generated_at || "").replace("T", " ").slice(0, 16) || "--";

    state.watchlistIds = resolveInitialWatchlistIds(state.defaultStocks);
    state.selectedId = state.watchlistIds[0] || null;
    renderAll();

    // Load any custom localStorage/URL stocks not included in prebuilt snapshot
    const missingIds = state.watchlistIds.filter((sid) => !state.stockDataMap.has(sid));
    if (missingIds.length > 0) {
      await Promise.all(missingIds.map((sid) => ensureStockLoaded(sid, false)));
    }
  } catch (err) {
    dom.tbody.innerHTML = `
      <tr>
        <td colspan="8" style="text-align:center;padding:34px;color:var(--risk-danger-fg);">
          儀表板初始化失敗：${escapeHtml(err.message)}
        </td>
      </tr>`;
    showToast(`初始化失敗：${err.message}`, true);
  }
}

init();
