import unittest

from scripts.calculator import (
    classify_maintenance_status,
    compute_stock_analytics,
    parse_contract_specs,
)


class TestCalculator(unittest.TestCase):
    def test_parse_contract_specs_standard_mini_and_adjusted(self):
        ssf_csv = [
            {
                "股票期貨商品代碼": "CDF",
                "標的證券": "台灣積體電路製造股份有限公司",
                "證券代號": "2330",
                "標的證券簡稱": "台積電",
                "標的證券種類": "上市普通股標的證券",
            },
            {
                "股票期貨商品代碼": "QFF",
                "標的證券": "台灣積體電路製造股份有限公司",
                "證券代號": "2330",
                "標的證券簡稱": "台積電",
                "標的證券種類": "上市普通股標的證券",
            },
            {
                "股票期貨商品代碼": "CM1",
                "標的證券": "台新新光金",
                "證券代號": "2887",
                "標的證券簡稱": "台新新光金",
                "標的證券種類": "上市普通股標的證券",
            },
        ]
        pos_limits = [
            {
                "Contract": "CD",
                "StockCode": "2330",
                "Individual": "8000",
            },
            {
                "Contract": "QF",
                "StockCode": "2330",
                "Individual": "與台積電期貨合併計算(依20口小型台積電期貨等於1口台積電期貨合併計算)",
            },
        ]
        adj_info = [
            {
                "Contract": "CM1",
                "StockCode": "2887",
                "UnderlyingSecurityShares": "2020",
            }
        ]
        specs = parse_contract_specs(ssf_csv, pos_limits, adj_info)
        self.assertEqual(len(specs["2330"]), 2)
        self.assertEqual(specs["2330"][0], {"code": "CDF", "name": "台積電期貨", "type": "standard", "shares": 2000})
        self.assertEqual(specs["2330"][1], {"code": "QFF", "name": "小型台積電期貨", "type": "mini", "shares": 100})
        self.assertEqual(specs["2887"][0]["shares"], 2020)
        self.assertEqual(specs["2887"][0]["type"], "adjusted")

    def test_parse_contract_specs_taifex_json_schema(self):
        ssf_json = [
            {
                "Contract": "CDF",
                "UnderlyingStock": "台灣積體電路製造股份有限公司",
                "StockCode": "2330",
                "StockName": "台積電",
                "Type": "上市普通股標的證券",
            },
            {
                "Contract": "QFF",
                "UnderlyingStock": "台灣積體電路製造股份有限公司",
                "StockCode": "2330",
                "StockName": "台積電",
                "Type": "上市普通股標的證券",
            },
            {
                "Contract": "CD1",
                "UnderlyingStock": "台灣積體電路製造股份有限公司",
                "StockCode": "2330",
                "StockName": "台積電",
                "Type": "上市普通股標的證券",
            },
        ]
        pos_limits = [
            {"Contract": "CD", "StockCode": "2330", "Individual": "8000"},
            {
                "Contract": "QF",
                "StockCode": "2330",
                "Individual": "與台積電期貨合併計算(依20口小型台積電期貨等於1口台積電期貨合併計算)",
            },
        ]
        adj_info = [
            {
                "Contract": "CDF",
                "StockCode": "2330",
                "Futures/Options": "股票選擇權",
                "UnderlyingSecurityShares": "2050",
            },
            {
                "Contract": "CD1",
                "StockCode": "2330",
                "Futures/Options": "股票期貨",
                "UnderlyingSecurityShares": "2020",
            },
        ]
        specs = parse_contract_specs(ssf_json, pos_limits, adj_info)
        self.assertEqual(len(specs["2330"]), 3)
        self.assertEqual(specs["2330"][0], {"code": "CDF", "name": "台積電期貨", "type": "standard", "shares": 2000})
        self.assertEqual(specs["2330"][1], {"code": "QFF", "name": "小型台積電期貨", "type": "mini", "shares": 100})
        self.assertEqual(specs["2330"][2]["code"], "CD1")
        self.assertEqual(specs["2330"][2]["type"], "adjusted")
        self.assertEqual(specs["2330"][2]["shares"], 2020)

    def test_rolling_cost_split_adjustment_and_thresholds(self):
        meta = {
            "stock_id": "2327",
            "name": "國巨",
            "market": "上市",
            "industry": "電子零組件業",
            "futures_contracts": [
                {"code": "LXF", "name": "國巨期貨", "type": "standard", "shares": 2000},
                {"code": "QEF", "name": "小型國巨期貨", "type": "mini", "shares": 100},
            ],
        }
        # Day 1: close=1000, Day 2: 1-for-4 stock split (ref price 250, spread +10 -> close 260)
        prices = [
            {"date": "2026-12-07", "open": 1000, "max": 1000, "min": 1000, "close": 1000, "spread": 0, "Trading_Volume": 1000000},
            {"date": "2026-12-08", "open": 250, "max": 260, "min": 250, "close": 260, "spread": 10, "Trading_Volume": 4000000},
        ]
        margins = [
            {
                "date": "2026-12-07",
                "MarginPurchaseBuy": 500,
                "MarginPurchaseSell": 100,
                "MarginPurchaseCashRepayment": 0,
                "MarginPurchaseYesterdayBalance": 10000,
                "MarginPurchaseTodayBalance": 10400,
                "MarginPurchaseLimit": 50000,
                "ShortSaleTodayBalance": 2600,
            },
            {
                "date": "2026-12-08",
                "MarginPurchaseBuy": 0,
                "MarginPurchaseSell": 0,
                "MarginPurchaseCashRepayment": 0,
                "MarginPurchaseYesterdayBalance": 41600,
                "MarginPurchaseTodayBalance": 41600,
                "MarginPurchaseLimit": 200000,
                "ShortSaleTodayBalance": 10400,
            },
        ]
        futures = [
            # Standard: 1000 OI (should be counted)
            {"date": "2026-12-08", "futures_id": "LXF", "contract_date": "202612", "close": 262.0, "settlement_price": 262.0, "volume": 500, "open_interest": 1000, "trading_session": "position"},
            # Mini: 4000 OI = 200 equivalent standard contracts (should be counted)
            {"date": "2026-12-08", "futures_id": "QEF", "contract_date": "202612", "close": 262.5, "settlement_price": 262.5, "volume": 2000, "open_interest": 4000, "trading_session": "position"},
            # After-market & spread rows (must be ignored!)
            {"date": "2026-12-08", "futures_id": "LXF", "contract_date": "202612", "close": 263.0, "settlement_price": 0, "volume": 999, "open_interest": 9999, "trading_session": "after_market"},
            {"date": "2026-12-08", "futures_id": "LXF", "contract_date": "202612/202701", "close": 1.0, "settlement_price": 0, "volume": 100, "open_interest": 500, "trading_session": "position"},
        ]
        inst = [
            # 1,000,000 shares net buy = 1,000 lots
            {"date": "2026-12-08", "name": "Foreign_Investor", "buy": 2500000, "sell": 1500000},
            {"date": "2026-12-08", "name": "Investment_Trust", "buy": 500000, "sell": 0},
        ]

        res = compute_stock_analytics(meta, prices, margins, futures, inst)
        latest = res["latest"]

        # Cost adjusted from 1000 * (250/1000) = 250.0; close=260 => maint = 260 / (0.6 * 250) = 173.33%
        self.assertAlmostEqual(latest["est_margin_cost"], 250.0, places=2)
        self.assertAlmostEqual(latest["maint_ratio"], 173.33, places=2)
        self.assertAlmostEqual(latest["price_130"], 195.0, places=2)
        self.assertAlmostEqual(latest["price_120"], 180.0, places=2)
        self.assertEqual(latest["maint_status"], "safe")

        # Futures: 1000 std + 4000 mini * (100/2000) = 1200 equiv std contracts = 2400 lots
        self.assertEqual(latest["std_oi"], 1000)
        self.assertEqual(latest["mini_oi"], 4000)
        self.assertAlmostEqual(latest["equiv_std_contracts"], 1200.0, places=2)
        self.assertAlmostEqual(latest["equiv_lots"], 2400.0, places=2)
        self.assertAlmostEqual(latest["basis"], 2.0, places=2)
        self.assertAlmostEqual(latest["fut_to_margin_pct"], round(2400.0 / 41600.0 * 100.0, 2), places=2)

        # Institutional shares -> lots
        self.assertAlmostEqual(latest["foreign_net_1d"], 1000.0, places=1)
        self.assertAlmostEqual(latest["trust_net_1d"], 500.0, places=1)
        self.assertAlmostEqual(latest["inst_net_1d"], 1500.0, places=1)
        self.assertAlmostEqual(latest["short_margin_ratio_pct"], 25.0, places=2)
        self.assertIn("高券資比", latest["signals"])

    def test_maintenance_status_thresholds(self):
        self.assertEqual(classify_maintenance_status(145.0)[0], "safe")
        self.assertEqual(classify_maintenance_status(135.0)[0], "watch")
        self.assertEqual(classify_maintenance_status(125.0)[0], "warning")
        self.assertEqual(classify_maintenance_status(118.5)[0], "danger")
        self.assertEqual(classify_maintenance_status(None)[0], "none")


if __name__ == "__main__":
    unittest.main()
