"""Daily aligned observations for the A-share closing-price deviation calculator."""
import datetime as dt
import functools
import json
import math
import re
import time
from urllib.parse import urlencode

from cn_catalog import canonical, stock_name
from cn_disclosures import automatic
from market import fetch

EFFECTIVE = "2026-07-06"
SSE = "https://www.sse.com.cn/lawandrules/sselawsrules2025/stocks/exchange/c/c_20260424_10816482.shtml"
SZSE = "https://www.szse.cn/lawrules/rule/trade/current/t20260424_620190.html"
BSE = "https://www.bse.cn/jygl_list/200028217.html"

# Board, index symbol, index name, ordinary threshold, repetitions and rule source.
BOARDS = {
    "sh": ("沪市主板", "sh000002", "上证A股指数", 20, 4, SSE),
    "sz": ("深市主板", "sz399107", "深证A股指数", 20, 4, SZSE),
    "star": ("科创板", "sh000688", "科创50", 30, 3, SSE),
    "gem": ("创业板", "sz399102", "创业板综", 30, 3, SZSE),
    "bj": ("北交所", "bj899050", "北证50", 40, 3, BSE),
}


def board_for(code):
    if re.fullmatch(r"sh688\d{3}", code):
        return "star"
    if re.fullmatch(r"sz30\d{4}", code):
        return "gem"
    if re.fullmatch(r"sh60\d{4}", code):
        return "sh"
    if re.fullmatch(r"sz00\d{4}", code):
        return "sz"
    if re.fullmatch(r"bj(?:92|4\d|8\d)\d{4}", code):
        return "bj"
    raise ValueError("请选择沪、深、北交易所的 A 股股票")


@functools.lru_cache(maxsize=32)
def index_closes(code, cache_period):
    query = urlencode(dict(symbol=code, scale=240, ma="no", datalen=120))
    raw = json.loads(fetch("https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?" + query))
    if not isinstance(raw, list) or not raw:
        raise RuntimeError("基准指数日线暂时不可用")
    points = {}
    for row in raw:
        day = dt.date.fromisoformat(row["day"]).isoformat()
        close = float(row["close"])
        if not math.isfinite(close) or close <= 0:
            raise RuntimeError("基准指数收盘数据无效")
        points[day] = close
    return points


def aligned(stock, index, now, ipo_days):
    prices, eligible = {}, set()
    for i, bar in enumerate(stock):
        day = dt.datetime.fromtimestamp(bar["timestamp"] / 1000, dt.timezone.utc).date().isoformat()
        if bar["volume"] > 0:
            prices[day] = bar["close"]
            if i >= ipo_days and day >= EFFECTIVE:
                eligible.add(day)
    today = now.date().isoformat()
    final = lambda d: d < today or (d == today and (now.hour, now.minute) >= (15, 10))
    dates = sorted(d for d in index if final(d))
    stock_dates = sorted(d for d in prices if final(d))
    if not dates or not stock_dates:
        raise RuntimeError("暂时没有已收盘的日线")
    end = min(stock_dates[-1], dates[-1])
    if end not in index or end not in prices:
        raise RuntimeError("最近收盘日缺少对应的股票或指数行情")
    # Stop at the first gap. Never compress missing/suspended dates into a window.
    rows = []
    for day in sorted({d for d in dates + stock_dates if d <= end}, reverse=True):
        if day not in prices or day not in index:
            break
        rows.append(dict(date=day, stock=prices[day], index=index[day], eligible=day in eligible))
        if len(rows) == 31 or day not in eligible:
            break
    return rows[::-1], dates[-1], stock_dates[-1]


def snapshot(symbol, history):
    code = canonical(symbol.strip().lower())
    board = board_for(code)
    name = stock_name(code)
    if not name or "退" in name:
        raise ValueError("仅支持名录中的在市 A 股，退市整理期不参与计算")
    title, bench, bench_name, ordinary, repeat, url = BOARDS[board]
    series = history("cn", code)
    index = index_closes(bench, int(time.time() // 120))
    now = dt.datetime.now(dt.timezone(dt.timedelta(hours=8)))
    rows, index_end, stock_end = aligned(series["bars"], index, now, 1 if board == "bj" else 5)
    rules = [[3, ordinary, -ordinary], [10, 150, -60], [30, 300, -75]] if board == "bj" else [
        [3, ordinary, -ordinary], [10, 100, -50], [30, 200, -70]]
    notes = []
    if series.get("stale"):
        notes.append("股票行情来自上次缓存")
    if index_end != stock_end:
        notes.append("股票与指数最新日期不同，已截至共同收盘日")
    if len(rows) < 31:
        notes.append("仅使用连续、有成交且资料齐全的交易日，较长窗口可能不完整")
    end_date = rows[-1]["date"]
    count = sum(1 for bar in series["bars"] if dt.datetime.fromtimestamp(bar["timestamp"]/1000, dt.timezone.utc).date().isoformat() <= end_date)
    auto = automatic(code, rows, series["bars"], index, ordinary, board in ("sh","sz"))
    return dict(automatic=auto, nextEligible=count >= (1 if board == "bj" else 5) and end_date >= EFFECTIVE, symbol=code.upper(), name=name, board=title, indexCode=bench.upper(), indexName=bench_name,
                dailyLimit=(30 if board == "bj" else 20 if board in ("star", "gem") else 10), rules=rules, repeats=repeat, turnover=board in ("sh", "sz"), source=url,
                rows=rows, notes=notes, adjustment=series["meta"]["adjustment"])

