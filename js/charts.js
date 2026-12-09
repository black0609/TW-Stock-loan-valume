// Synchronized 3-pane Apache ECharts renderer for stock deep-dive analytics.

const CHART_IDS = {
  priceCost: "chart-price-cost",
  marginMaint: "chart-margin-maint",
  futuresChip: "chart-futures-chip",
};

const CONNECT_GROUP = "twStockDeepDive";

function getPalette(theme) {
  const isLight = theme === "light";
  return {
    text: isLight ? "#1e293b" : "#cbd5e1",
    muted: isLight ? "#64748b" : "#8b9bb4",
    splitLine: isLight ? "rgba(15, 23, 42, 0.08)" : "rgba(148, 163, 184, 0.12)",
    axisLine: isLight ? "rgba(15, 23, 42, 0.16)" : "rgba(148, 163, 184, 0.22)",
    tooltipBg: isLight ? "rgba(255, 255, 255, 0.96)" : "rgba(15, 23, 36, 0.96)",
    tooltipBorder: isLight ? "rgba(15, 23, 42, 0.12)" : "rgba(148, 163, 184, 0.24)",
    priceLine: isLight ? "#0f172a" : "#f1f5f9",
    costLine: "#38bdf8",
    line130: "#f59e0b",
    line120: "#ef4444",
    marginBar: isLight ? "rgba(14, 165, 233, 0.26)" : "rgba(56, 189, 248, 0.28)",
    marginBarBorder: "#0ea5e9",
    maintLine: isLight ? "#0284c7" : "#60a5fa",
    stdOiBar: isLight ? "#0284c7" : "#38bdf8",
    miniOiBar: isLight ? "#0d9488" : "#2dd4bf",
    futMarginLine: "#f59e0b",
    upRed: isLight ? "#dc2626" : "#f87171",
    downGreen: isLight ? "#059669" : "#34d399",
  };
}

function fmtNum(val, digits = 0) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  return Number(val).toLocaleString("zh-TW", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export class DeepDiveCharts {
  constructor() {
    this.instances = {
      priceCost: null,
      marginMaint: null,
      futuresChip: null,
    };
    this.resizeObserver = null;
    this.lastRenderArgs = null;
  }

  ensureInstances() {
    if (typeof window.echarts === "undefined") {
      throw new Error("Apache ECharts 尚未載入");
    }
    for (const [key, domId] of Object.entries(CHART_IDS)) {
      const el = document.getElementById(domId);
      if (!el) continue;
      if (!this.instances[key]) {
        const chart = window.echarts.init(el);
        chart.group = CONNECT_GROUP;
        this.instances[key] = chart;
      }
    }
    window.echarts.connect(CONNECT_GROUP);

    if (!this.resizeObserver && typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => {
        this.resizeAll();
      });
      for (const domId of Object.values(CHART_IDS)) {
        const el = document.getElementById(domId);
        if (el) this.resizeObserver.observe(el);
      }
    }
  }

  resizeAll() {
    for (const chart of Object.values(this.instances)) {
      if (chart) chart.resize();
    }
  }

  render(stockData, { days = 60, pane3Mode = "futures", theme = "dark" } = {}) {
    if (!stockData || !Array.isArray(stockData.history)) return;
    this.lastRenderArgs = { stockData, days, pane3Mode, theme };
    this.ensureInstances();

    const palette = getPalette(theme);
    const fullHist = stockData.history;
    const sliced = days > 0 ? fullHist.slice(-days) : fullHist;
    const dates = sliced.map((r) => r.date);
    const hasFutures = Boolean(stockData.latest?.has_futures);
    const hasMini = sliced.some((r) => (r.mini_oi || 0) > 0);

    const commonGrid = { left: 58, right: 62, top: 44, bottom: 26 };
    const commonAxisPointer = {
      link: [{ xAxisIndex: "all" }],
      label: { backgroundColor: "#1e293b" },
    };
    const commonTooltip = {
      trigger: "axis",
      backgroundColor: palette.tooltipBg,
      borderColor: palette.tooltipBorder,
      borderWidth: 1,
      textStyle: { color: palette.text, fontSize: 12, fontFamily: "JetBrains Mono, Noto Sans TC, monospace" },
      axisPointer: { type: "cross" },
    };

    // Pane 1: Spot Close vs Rolling Margin Cost vs 130% & 120% Threshold Prices
    const priceOption = {
      animationDuration: 280,
      grid: commonGrid,
      tooltip: {
        ...commonTooltip,
        formatter: (params) => {
          if (!params?.length) return "";
          const idx = params[0].dataIndex;
          const row = sliced[idx];
          const chg = row.change_pct >= 0 ? `+${fmtNum(row.change_pct, 2)}%` : `${fmtNum(row.change_pct, 2)}%`;
          return [
            `<div style="font-weight:600;margin-bottom:4px">${row.date} (${chg})</div>`,
            `<div>收盤價：<b>${fmtNum(row.close, 2)}</b></div>`,
            `<div>估算融資成本：<b>${fmtNum(row.est_margin_cost, 2)}</b></div>`,
            `<div style="color:${palette.line130}">130% 傳統警戒價：<b>${fmtNum(row.price_130, 2)}</b></div>`,
            `<div style="color:${palette.line120}">120% 新制追繳價：<b>${fmtNum(row.price_120, 2)}</b></div>`,
          ].join("");
        },
      },
      axisPointer: commonAxisPointer,
      legend: {
        top: 4,
        left: "center",
        textStyle: { color: palette.muted, fontSize: 11 },
        itemWidth: 14,
        itemHeight: 8,
      },
      xAxis: {
        type: "category",
        data: dates,
        boundaryGap: false,
        axisLine: { lineStyle: { color: palette.axisLine } },
        axisLabel: { color: palette.muted, fontSize: 10 },
      },
      yAxis: {
        type: "value",
        scale: true,
        splitLine: { lineStyle: { color: palette.splitLine } },
        axisLabel: { color: palette.muted, fontSize: 10 },
      },
      series: [
        {
          name: "收盤價",
          type: "line",
          data: sliced.map((r) => r.close),
          showSymbol: false,
          lineStyle: { width: 2.2, color: palette.priceLine },
          itemStyle: { color: palette.priceLine },
          z: 4,
        },
        {
          name: "估算融資成本",
          type: "line",
          data: sliced.map((r) => r.est_margin_cost),
          showSymbol: false,
          lineStyle: { width: 1.8, type: "dashed", color: palette.costLine },
          itemStyle: { color: palette.costLine },
          z: 3,
        },
        {
          name: "130% 傳統警戒價",
          type: "line",
          data: sliced.map((r) => r.price_130),
          showSymbol: false,
          lineStyle: { width: 1.4, type: "dotted", color: palette.line130 },
          itemStyle: { color: palette.line130 },
          z: 2,
        },
        {
          name: "120% 新制追繳價",
          type: "line",
          data: sliced.map((r) => r.price_120),
          showSymbol: false,
          lineStyle: { width: 1.4, type: "dotted", color: palette.line120 },
          itemStyle: { color: palette.line120 },
          z: 1,
        },
      ],
    };

    // Pane 2: Historical Margin Balance & Maintenance Ratio
    const marginOption = {
      animationDuration: 280,
      grid: commonGrid,
      tooltip: {
        ...commonTooltip,
        formatter: (params) => {
          if (!params?.length) return "";
          const idx = params[0].dataIndex;
          const row = sliced[idx];
          const chg =
            row.margin_change_1d === null || row.margin_change_1d === undefined
              ? "—"
              : `${row.margin_change_1d >= 0 ? "+" : ""}${fmtNum(row.margin_change_1d)} 張`;
          return [
            `<div style="font-weight:600;margin-bottom:4px">${row.date}</div>`,
            `<div>融資餘額：<b>${fmtNum(row.margin_bal)} 張</b> (單日 ${chg})</div>`,
            `<div>現金償還：<b>${fmtNum(row.margin_cash_repay)} 張</b></div>`,
            `<div>估算維持率：<b>${row.maint_ratio !== null ? fmtNum(row.maint_ratio, 2) + "%" : "—"}</b></div>`,
            `<div>融券餘額：<b>${fmtNum(row.short_bal)} 張</b></div>`,
          ].join("");
        },
      },
      axisPointer: commonAxisPointer,
      legend: {
        top: 4,
        left: "center",
        textStyle: { color: palette.muted, fontSize: 11 },
        itemWidth: 14,
        itemHeight: 8,
      },
      xAxis: {
        type: "category",
        data: dates,
        axisLine: { lineStyle: { color: palette.axisLine } },
        axisLabel: { color: palette.muted, fontSize: 10 },
      },
      yAxis: [
        {
          type: "value",
          name: "餘額(張)",
          nameTextStyle: { color: palette.muted, fontSize: 10, padding: [0, 24, 0, 0] },
          scale: true,
          splitLine: { lineStyle: { color: palette.splitLine } },
          axisLabel: {
            color: palette.muted,
            fontSize: 10,
            formatter: (v) => (Math.abs(v) >= 10000 ? `${(v / 1000).toFixed(0)}k` : v),
          },
        },
        {
          type: "value",
          name: "維持率(%)",
          nameTextStyle: { color: palette.muted, fontSize: 10, padding: [0, 0, 0, 24] },
          scale: true,
          min: (val) => Math.min(112, Math.floor(val.min - 5)),
          splitLine: { show: false },
          axisLabel: { color: palette.muted, fontSize: 10, formatter: "{value}%" },
        },
      ],
      series: [
        {
          name: "融資餘額 (張)",
          type: "bar",
          yAxisIndex: 0,
          data: sliced.map((r) => r.margin_bal),
          itemStyle: { color: palette.marginBar, borderColor: palette.marginBarBorder, borderWidth: 0.6 },
          barMaxWidth: 14,
        },
        {
          name: "估算維持率 (%)",
          type: "line",
          yAxisIndex: 1,
          data: sliced.map((r) => r.maint_ratio),
          showSymbol: false,
          smooth: false,
          lineStyle: { width: 2.2, color: palette.maintLine },
          itemStyle: { color: palette.maintLine },
          markLine: {
            silent: true,
            symbol: "none",
            label: {
              position: "insideEndTop",
              fontSize: 10,
              formatter: "{b}",
            },
            data: [
              {
                name: "130% 舊制",
                yAxis: 130,
                lineStyle: { color: palette.line130, type: "dashed", width: 1.2 },
                label: { color: palette.line130 },
              },
              {
                name: "120% 新制追繳",
                yAxis: 120,
                lineStyle: { color: palette.line120, type: "dashed", width: 1.3 },
                label: { color: palette.line120 },
              },
            ],
          },
        },
      ],
    };

    // Pane 3: Single Stock Futures OI & Futures/Margin Ratio OR Institutional Flows
    const useFuturesMode = pane3Mode === "futures" && hasFutures;
    let pane3Option;

    if (useFuturesMode) {
      const futSeries = [];
      if (hasMini) {
        futSeries.push({
          name: "標準期貨未平倉 (口)",
          type: "bar",
          stack: "oi",
          yAxisIndex: 0,
          data: sliced.map((r) => r.std_oi ?? 0),
          itemStyle: { color: palette.stdOiBar },
          barMaxWidth: 14,
        });
        futSeries.push({
          name: "小型約當標準口 (÷20)",
          type: "bar",
          stack: "oi",
          yAxisIndex: 0,
          data: sliced.map((r) => (r.mini_oi !== null && r.mini_oi !== undefined ? roundTo2(r.mini_oi / 20) : 0)),
          itemStyle: { color: palette.miniOiBar },
          barMaxWidth: 14,
        });
      } else {
        futSeries.push({
          name: "個股期貨未平倉 (約當口)",
          type: "bar",
          yAxisIndex: 0,
          data: sliced.map((r) => r.equiv_std_contracts),
          itemStyle: { color: palette.stdOiBar },
          barMaxWidth: 14,
        });
      }
      futSeries.push({
        name: "期資比 (%)",
        type: "line",
        yAxisIndex: 1,
        data: sliced.map((r) => r.fut_to_margin_pct),
        showSymbol: false,
        lineStyle: { width: 2, color: palette.futMarginLine },
        itemStyle: { color: palette.futMarginLine },
      });

      pane3Option = {
        animationDuration: 280,
        grid: commonGrid,
        tooltip: {
          ...commonTooltip,
          formatter: (params) => {
            if (!params?.length) return "";
            const idx = params[0].dataIndex;
            const row = sliced[idx];
            const basisText =
              row.basis !== null && row.basis !== undefined
                ? `${row.basis >= 0 ? "+" : ""}${fmtNum(row.basis, 2)}`
                : "—";
            return [
              `<div style="font-weight:600;margin-bottom:4px">${row.date}</div>`,
              `<div>總約當標準口：<b>${fmtNum(row.equiv_std_contracts, 1)} 口</b> (${fmtNum(row.equiv_lots, 0)} 張)</div>`,
              row.std_oi !== null ? `<div>標準原始未平倉：<b>${fmtNum(row.std_oi)} 口</b></div>` : "",
              hasMini ? `<div>小型原始未平倉：<b>${fmtNum(row.mini_oi)} 口</b></div>` : "",
              `<div>期資比：<b>${row.fut_to_margin_pct !== null ? fmtNum(row.fut_to_margin_pct, 2) + "%" : "—"}</b></div>`,
              `<div>近月價差 (Basis)：<b>${basisText}</b></div>`,
            ].join("");
          },
        },
        axisPointer: commonAxisPointer,
        legend: {
          top: 4,
          left: "center",
          textStyle: { color: palette.muted, fontSize: 11 },
          itemWidth: 14,
          itemHeight: 8,
        },
        xAxis: {
          type: "category",
          data: dates,
          axisLine: { lineStyle: { color: palette.axisLine } },
          axisLabel: { color: palette.muted, fontSize: 10 },
        },
        yAxis: [
          {
            type: "value",
            name: "約當標準口",
            nameTextStyle: { color: palette.muted, fontSize: 10, padding: [0, 24, 0, 0] },
            scale: true,
            splitLine: { lineStyle: { color: palette.splitLine } },
            axisLabel: { color: palette.muted, fontSize: 10 },
          },
          {
            type: "value",
            name: "期資比(%)",
            nameTextStyle: { color: palette.muted, fontSize: 10, padding: [0, 0, 0, 24] },
            scale: true,
            splitLine: { show: false },
            axisLabel: { color: palette.muted, fontSize: 10, formatter: "{value}%" },
          },
        ],
        series: futSeries,
      };
    } else {
      pane3Option = {
        animationDuration: 280,
        grid: commonGrid,
        tooltip: {
          ...commonTooltip,
          formatter: (params) => {
            if (!params?.length) return "";
            const idx = params[0].dataIndex;
            const row = sliced[idx];
            return [
              `<div style="font-weight:600;margin-bottom:4px">${row.date}</div>`,
              `<div>三大法人合計：<b>${row.inst_total_net >= 0 ? "+" : ""}${fmtNum(row.inst_total_net, 1)} 張</b></div>`,
              `<div>外資買賣超：<b>${fmtNum(row.foreign_net, 1)} 張</b> | 投信：<b>${fmtNum(row.trust_net, 1)} 張</b></div>`,
              `<div>融資單日增減：<b>${row.margin_change_1d >= 0 ? "+" : ""}${fmtNum(row.margin_change_1d)} 張</b></div>`,
            ].join("");
          },
        },
        axisPointer: commonAxisPointer,
        legend: {
          top: 4,
          left: "center",
          textStyle: { color: palette.muted, fontSize: 11 },
          itemWidth: 14,
          itemHeight: 8,
        },
        xAxis: {
          type: "category",
          data: dates,
          axisLine: { lineStyle: { color: palette.axisLine } },
          axisLabel: { color: palette.muted, fontSize: 10 },
        },
        yAxis: [
          {
            type: "value",
            name: "法人買賣超(張)",
            nameTextStyle: { color: palette.muted, fontSize: 10, padding: [0, 12, 0, 0] },
            splitLine: { lineStyle: { color: palette.splitLine } },
            axisLabel: { color: palette.muted, fontSize: 10 },
          },
          {
            type: "value",
            name: "融資日增減(張)",
            nameTextStyle: { color: palette.muted, fontSize: 10, padding: [0, 0, 0, 12] },
            splitLine: { show: false },
            axisLabel: { color: palette.muted, fontSize: 10 },
          },
        ],
        series: [
          {
            name: "三大法人買賣超 (張)",
            type: "bar",
            yAxisIndex: 0,
            data: sliced.map((r) => ({
              value: r.inst_total_net ?? 0,
              itemStyle: { color: (r.inst_total_net ?? 0) >= 0 ? palette.upRed : palette.downGreen },
            })),
            barMaxWidth: 14,
          },
          {
            name: "融資單日增減 (張)",
            type: "line",
            yAxisIndex: 1,
            data: sliced.map((r) => r.margin_change_1d ?? 0),
            showSymbol: false,
            lineStyle: { width: 2, color: palette.costLine },
            itemStyle: { color: palette.costLine },
          },
        ],
      };
    }

    this.instances.priceCost?.setOption(priceOption, true);
    this.instances.marginMaint?.setOption(marginOption, true);
    this.instances.futuresChip?.setOption(pane3Option, true);
  }
}

function roundTo2(n) {
  return Math.round(n * 100) / 100;
}
