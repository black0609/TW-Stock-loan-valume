import { computeStockAnalytics } from "./calculator.js";

const FINMIND_URL = "https://api.finmindtrade.com/api/v4/data";
const CACHE_PREFIX = "tw_stock_cache_v1_";

function getStartDateISO(daysBack = 395) {
  const now = new Date();
  const past = new Date(now.getTime() - daysBack * 86400 * 1000);
  return past.toISOString().slice(0, 10);
}

function getTaipeiDateKey() {
  const now = new Date();
  const taipei = new Date(now.getTime() + 8 * 3600 * 1000);
  return taipei.toISOString().slice(0, 10);
}

async function fetchFinMind(dataset, dataId, startDate) {
  const params = new URLSearchParams({
    dataset,
    data_id: dataId,
    start_date: startDate,
  });
  const resp = await fetch(`${FINMIND_URL}?${params.toString()}`);
  if (!resp.ok) {
    throw new Error(`FinMind HTTP ${resp.status} for ${dataset}`);
  }
  const payload = await resp.json();
  if (payload.status !== 200) {
    throw new Error(payload.msg || `FinMind API error (${dataset})`);
  }
  return Array.isArray(payload.data) ? payload.data : [];
}

export async function loadInitialSnapshots(bustCache = false) {
  const q = bustCache ? `?t=${Date.now()}` : "";
  const [watchlistResp, indexResp] = await Promise.all([
    fetch(`./data/watchlist_data.json${q}`),
    fetch(`./data/stocks_index.json${q}`),
  ]);
  if (!watchlistResp.ok) {
    throw new Error(`無法載入預設監控資料 (${watchlistResp.status})`);
  }
  if (!indexResp.ok) {
    throw new Error(`無法載入台股清單索引 (${indexResp.status})`);
  }
  const [watchlistData, stocksIndex] = await Promise.all([
    watchlistResp.json(),
    indexResp.json(),
  ]);
  return { watchlistData, stocksIndex };
}

function readCachedStock(stockId, minDateKey) {
  try {
    const raw = localStorage.getItem(`${CACHE_PREFIX}${stockId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.cachedAt || !parsed.payload) return null;
    if (minDateKey && parsed.cachedDateKey !== minDateKey) return null;
    return parsed.payload;
  } catch {
    return null;
  }
}

function writeCachedStock(stockId, payload) {
  const entry = JSON.stringify({
    cachedAt: Date.now(),
    cachedDateKey: getTaipeiDateKey(),
    payload,
  });
  try {
    localStorage.setItem(`${CACHE_PREFIX}${stockId}`, entry);
  } catch {
    // Evict older stock cache keys on QuotaExceededError
    try {
      const keysToRemove = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.startsWith(CACHE_PREFIX)) keysToRemove.push(k);
      }
      for (const k of keysToRemove.slice(0, Math.ceil(keysToRemove.length / 2))) {
        localStorage.removeItem(k);
      }
      localStorage.setItem(`${CACHE_PREFIX}${stockId}`, entry);
    } catch {
      // Ignore if storage still unavailable
    }
  }
}

export async function fetchLiveStockAnalytics(stockMeta, forceRefresh = false) {
  const stockId = stockMeta.stock_id;
  const todayKey = getTaipeiDateKey();
  if (!forceRefresh) {
    const cached = readCachedStock(stockId, todayKey);
    if (cached) return cached;
  }

  const startDate = getStartDateISO(395);
  const contracts = Array.isArray(stockMeta.futures_contracts) ? stockMeta.futures_contracts : [];

  const requests = [
    fetchFinMind("TaiwanStockPrice", stockId, startDate),
    fetchFinMind("TaiwanStockMarginPurchaseShortSale", stockId, startDate),
    fetchFinMind("TaiwanStockInstitutionalInvestorsBuySell", stockId, startDate),
    ...contracts.map((c) => fetchFinMind("TaiwanFuturesDaily", c.code, startDate)),
  ];

  const results = await Promise.all(requests);
  const [priceRows, marginRows, instRows, ...futLists] = results;
  const futuresRows = futLists.flat();

  const analytics = computeStockAnalytics(stockMeta, priceRows, marginRows, futuresRows, instRows);
  if (!analytics.latest || !analytics.latest.close) {
    throw new Error(`${stockId} ${stockMeta.name} 目前查無近一年交易資料`);
  }
  writeCachedStock(stockId, analytics);
  return analytics;
}
