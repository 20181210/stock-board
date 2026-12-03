"""Public daily market feeds and deterministic session-based aggregation."""
import bisect
import datetime as dt
import json
import math
import os
import shutil
import subprocess
import re
import urllib.parse
import urllib.request
from pathlib import Path
from cn_catalog import canonical, stock_name

ROOT = Path(__file__).resolve().parent
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler(
    {"https": os.environ["MARKET_PROXY"], "http": os.environ["MARKET_PROXY"]}
    if os.environ.get("MARKET_PROXY") else {}))


def fetch(url):
    request = urllib.request.Request(url, headers={
        "User-Agent": "Mozilla/5.0", "Referer": "https://finance.sina.com.cn/"})
    with HTTP.open(request, timeout=12) as response:
        # Sina is UTF-8, while Tencent's public quote endpoint declares GBK.
        # Respect the response charset so Chinese security names are preserved.
        charset = response.headers.get_content_charset() or "utf-8"
        return response.read().decode(charset, errors="replace")


def timestamp(day):
    return int(dt.datetime.strptime(day[:10], "%Y-%m-%d").replace(tzinfo=dt.timezone.utc).timestamp() * 1000)


def clean(rows):
    result = {}
    for row in rows:
        try:
            bar = {k: float(row[k]) for k in ("open", "high", "low", "close", "volume")}
            bar["timestamp"] = int(row["timestamp"])
            if not all(math.isfinite(v) for v in bar.values()):
                continue
            if min(bar[k] for k in ("open", "high", "low", "close")) <= 0 or bar["volume"] < 0:
                continue
            if bar["high"] < max(bar["open"], bar["close"], bar["low"]) or bar["low"] > min(bar["open"], bar["close"]):
                continue
            result[bar["timestamp"]] = bar
        except (KeyError, ValueError, TypeError):
            continue
    return sorted(result.values(), key=lambda b: b["timestamp"])


def tencent(symbol, us=False, count=None):
    endpoint = "usfqkline" if us else "fqkline"
    count = count or (640 if us else 1500)
    url = "https://web.ifzq.gtimg.cn/appstock/app/%s/get?" % endpoint
    payload = json.loads(fetch(url + urllib.parse.urlencode({"param": "%s,day,,,%s,qfq" % (symbol, count)})))
    data = payload.get("data", {}).get(symbol, {}) if isinstance(payload.get("data"), dict) else {}
    # qfqday is adjusted; do not silently mix adjusted and unadjusted history.
    key = "qfqday" if data.get("qfqday") else "day"
    bars = clean([dict(timestamp=timestamp(r[0]), open=r[1], close=r[2], high=r[3], low=r[4], volume=r[5])
                  for r in data.get(key, [])])
    quote = data.get("qt", {}).get(symbol, [])
    name = quote[1] if len(quote) > 1 else symbol
    return bars, name, "前复权" if key == "qfqday" else "原始价格（接口返回）"


def assigned_json(text):
    """Parse a JSON assignment without executing remote JavaScript."""
    start = text.find("{")
    if start < 0:
        raise ValueError("数据源没有返回有效JSON")
    return json.JSONDecoder().raw_decode(text[start:])[0]


def sina_stock(symbol, us=False):
    node = shutil.which("node")
    if not node:
        raise ValueError("完整历史解码需要Node.js，请安装Node.js后重启")
    url = ("https://finance.sina.com.cn/staticdata/us/" + symbol if us else
           "https://finance.sina.com.cn/realstock/company/" + symbol + "/hisdata/klc_kl.js")
    match = re.search(r'=\s*"([^"\n]+)"', fetch(url))
    if not match:
        raise ValueError("未找到该代码的历史数据")
    process = subprocess.run([node, str(ROOT / "sina-decoder.cjs")], input=json.dumps(match.group(1)),
                             capture_output=True, text=True, encoding="utf-8", timeout=30,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if process.returncode:
        raise ValueError("历史行情解码失败")
    rows = json.loads(process.stdout)
    if not rows:
        raise ValueError("该品种没有历史行情")
    factors = []
    if us and not symbol.startswith("."):
        factors = assigned_json(fetch("https://finance.sina.com.cn/us_stock/company/reinstatement/" + symbol + "_qfq.js")).get("data", [])
    elif not us:
        factors = assigned_json(fetch("https://finance.sina.com.cn/realstock/company/" + symbol + "/hfq.js")).get("data", [])
    factors = sorted([(item["d"], float(item["f"])) for item in factors])
    dates = [factor[0] for factor in factors]
    latest = factors[-1][1] if factors else 1
    bars = []
    for row in rows:
        date = row["date"][:10]
        index = bisect.bisect_right(dates, date) - 1
        factor = factors[max(0, index)][1] if factors else 1
        scale = factor if us else factor / latest
        bars.append(dict(timestamp=timestamp(date), volume=row.get("volume", 0),
                         **{key: float(row[key]) * scale for key in ("open", "high", "low", "close")}))
    return clean(bars), ("拆股复权（不含现金分红）" if factors and us else "比例前复权" if factors else "原始价格 / 指数点位")


def us_stock_name(symbol):
    """Resolve a US ticker to its Chinese display name via Tencent's quote.

    Mirrors the A-share lookup so watchlist entries show a name instead of the
    bare ticker. Returns None when the exchange suffix cannot be guessed.
    """
    raw = re.sub(r"\.(OQ|N|A)$", "", symbol.upper())
    raw = {"NDX": ".NDX", "IXIC": ".IXIC", "SPX": ".INX", "DJI": ".DJI"}.get(raw, raw)
    suffixes = ("",) if raw.startswith(".") else (".OQ", ".N", ".A")
    for suffix in suffixes:
        try:
            _, name, _ = tencent("us" + raw + suffix, us=True, count=2)
        except Exception:
            continue
        if name and not name.startswith("us"):
            return name
    return None


def cn_stock_name(code):
    """Look up an A-share's display name without making it part of the chart feed.

    The historical Sina endpoint only identifies a security by its exchange code.
    Tencent's public quote response includes the corresponding Chinese name, so a
    numeric code entered directly gets the same label as a name-search result.
    A failed name lookup must not prevent the historical chart from loading.
    """
    name = stock_name(code)
    if name:
        return name
    try:
        text = fetch("https://qt.gtimg.cn/q=" + urllib.parse.quote(code, safe=""))
        # Example: v_sh600519="1~贵州茅台~600519~...".  Do not execute it.
        match = re.search(r'=\s*"[^~]*~([^~]+)~', text)
        return match.group(1).strip() if match and match.group(1).strip() else None
    except Exception:
        return None


def cn_realtime_bar(symbol):
    """Return Tencent's current A-share daily bar, if its quote is valid.

    This is deliberately kept separate from the persisted Sina history: the
    quote is a provisional, in-session bar and must not become historical data.
    """
    code = symbol.lower()
    if not re.fullmatch(r"(?:(?:sh|sz|bj))?\d{6}", code):
        return None
    code = canonical(code)
    try:
        fields = fetch("https://qt.gtimg.cn/q=" + urllib.parse.quote(code, safe="")).split("~")
        date = fields[30][:8]
        if not re.fullmatch(r"\d{8}", date):
            return None
        day = f"{date[:4]}-{date[4:6]}-{date[6:]}"
        bar = dict(timestamp=timestamp(day), open=fields[5], high=fields[33], low=fields[34], close=fields[3], volume=float(fields[36]) * 100)
        bars = clean([bar])
        return bars[0] if bars else None
    except (IndexError, ValueError, TypeError):
        return None


def crypto_history(code):
    bars, cursor = [], timestamp("2010-01-01")
    for _ in range(30):
        query = urllib.parse.urlencode(dict(symbol=code, interval="1d", limit=1000, startTime=cursor))
        rows = json.loads(fetch("https://data-api.binance.vision/api/v3/klines?" + query))
        if not isinstance(rows, list):
            raise ValueError(rows.get("msg", "币安未返回K线"))
        if not rows:
            return clean(bars)
        bars.extend(dict(timestamp=r[0], open=r[1], high=r[2], low=r[3], close=r[4], volume=r[5]) for r in rows)
        next_cursor = int(rows[-1][0]) + 86400000
        if next_cursor <= cursor:
            raise ValueError("加密历史分页未前进，请稍后重试")
        cursor = next_cursor
        if len(rows) < 1000:
            return clean(bars)
    raise ValueError("历史分页超过上限，未将部分数据标记为完整")


def load_market(market, symbol):
    if market == "cn":
        if not re.fullmatch(r"(?:(?:sh|sz|bj))?\d{6}", symbol.lower()):
            raise ValueError("A股请输入6位代码，例如600519、000001，也可加sh/sz/bj前缀")
        code = symbol.lower()
        code = canonical(code)
        bars, adjustment = sina_stock(code)
        names = {"sh600519": "贵州茅台", "sz000001": "平安银行", "sh000001": "上证指数"}
        name = names.get(code) or cn_stock_name(code) or code.upper()
        return bars, dict(name=name, symbol=code.upper(), source="新浪财经完整历史", currency="CNY", adjustment=adjustment,
                          notice="已加载接口全部可用历史；成交量为股。比例前复权以最新价格为基准，可能与其他软件的复权算法不同。")
    if market == "us":
        code = symbol.upper()
        if not re.fullmatch(r"\.?[A-Z][A-Z0-9.\-]{0,19}", code):
            raise ValueError("美股请输入代码，例如AAPL、NVDA、NDX")
        raw = re.sub(r"\.(OQ|N|A)$", "", code)
        raw = {"NDX": ".NDX", "IXIC": ".IXIC", "SPX": ".INX", "DJI": ".DJI"}.get(raw, raw)
        # Sina's static US history lags roughly a day, so pull Tencent's current
        # series for the same symbol and append any sessions Sina has not yet
        # published. Indices use a leading-dot symbol without an exchange suffix.
        fresh, quote_name = None, None
        suffixes = ("",) if raw.startswith(".") else (".OQ", ".N", ".A")
        for suffix in suffixes:
            try:
                candidate, candidate_name, _ = tencent("us" + raw + suffix, us=True)
            except Exception:
                continue
            if candidate:
                fresh, quote_name = candidate, candidate_name
                break
        try:
            bars, adjustment = sina_stock(raw, True)
            if fresh:
                latest = bars[-1]["timestamp"] if bars else 0
                bars = clean(bars + [bar for bar in fresh if bar["timestamp"] > latest])
                adjustment += "（最新日线由腾讯补齐）"
        except Exception:
            if not fresh:
                raise
            bars, adjustment = fresh, "前复权（腾讯）"
        names = {"AAPL": "苹果", "NVDA": "英伟达", "SPY": "标普500 ETF", ".NDX": "纳斯达克100指数", ".IXIC": "纳斯达克综合指数", "TSLA": "特斯拉"}
        return bars, dict(name=names.get(raw) or quote_name or raw, symbol=code, source="新浪财经完整历史 + 腾讯最新日线", currency="USD", adjustment=adjustment,
                         notice="已加载接口全部可用日线，不同品种起始日期不同，不含盘前盘后；最新交易日由腾讯补齐，Sina 历史可能延迟一天。股票按拆股比例复权，不回溯现金分红。")
    if market == "fx":
        code = symbol.upper().replace("/", "").replace("=X", "")
        if not re.fullmatch(r"[A-Z]{6}", code):
            raise ValueError("外汇请输入货币对，例如EURUSD、USDJPY")
        if code == "XAUUSD":
            text = fetch("https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_gold=/GlobalFuturesService.getGlobalFuturesDailyKLine?symbol=XAU")
            match = re.search(r"=\s*\((\[.*\])\)", text, re.S)
            if not match:
                raise ValueError("黄金数据源暂时不可用")
            rows = json.loads(match.group(1))
            bars = clean([dict(timestamp=timestamp(r["date"]), open=r["open"], high=r["high"], low=r["low"], close=r["close"], volume=0) for r in rows])
            return bars, dict(name="现货黄金", symbol="XAUUSD", source="新浪国际现货黄金 XAU", currency="USD/盎司", adjustment="不适用",
                             notice="现货黄金XAUUSD参考日线，已加载接口全部可用历史；非COMEX黄金期货，报价和日切可能与经纪商不同。")
        text = fetch("https://vip.stock.finance.sina.com.cn/forex/api/jsonp.php/var%20_fx=/NewForexService.getDayKLine?symbol=fx_s" + code.lower())
        match = re.search(r'\("(.*?)"\)', text, re.S)
        if not match:
            raise ValueError("新浪未返回该货币对的日线")
        rows = [r.split(",") for r in match.group(1).split("|")]
        bars = clean([dict(timestamp=timestamp(r[0]), open=r[1], low=r[2], high=r[3], close=r[4], volume=0)
                      for r in rows if len(r) >= 5])
        return bars, dict(name=code[:3] + " / " + code[3:], symbol=code, source="新浪财经", currency=code[3:],
            adjustment="不适用", notice="外汇参考日线；不同报价商的收盘时间和价格可能不同，无真实成交量。")
    if market == "crypto":
        code = symbol.upper().replace("/", "").replace("-", "")
        if not re.fullmatch(r"[A-Z0-9]{5,22}", code):
            raise ValueError("加密货币请输入交易对，例如BTCUSDT、ETHUSDT")
        bars = crypto_history(code)
        return bars, dict(name=code, symbol=code, source="Binance Public Data", currency="USDT" if code.endswith("USDT") else "报价币",
            adjustment="不适用", notice="现货日线，以UTC 00:00分日；最新一根可能尚未收盘；已分页加载交易对上线以来的全部可用历史。")
    raise ValueError("不支持的市场")


def parse_period(period):
    match = re.fullmatch(r"([0-9]*)([WM]?)", str(period))
    if not match or not any(match.groups()):
        raise ValueError("无效周期")
    digits, suffix = match.groups()
    unit, size = suffix or "D", int(digits or "1")
    if not 1 <= size <= {"D": 250, "W": 52, "M": 120}[unit]:
        raise ValueError("周期范围：1–250日、1–52周、1–120月")
    return unit, size


def aggregate(bars, period="3", anchor="2025-01-01"):
    """N consecutive sessions, aligned to first session on/after a fixed anchor date.

    Bars before anchor are grouped backwards; adding earlier history never shifts
    the groups after anchor. Weekly/monthly bars use calendar periods instead.
    """
    unit, size = parse_period(period)
    bars = clean(bars)
    if not bars:
        return []
    anchor_index = 0
    if unit == "D" and size > 1:
        anchor_ts = timestamp(anchor)
        if anchor_ts > bars[-1]["timestamp"]:
            raise ValueError("对齐日期晚于最新数据，请选择更早日期")
        if anchor_ts < bars[0]["timestamp"]:
            raise ValueError("对齐日期早于当前数据范围，请选择首条数据日期或之后，以保证分组稳定")
        anchor_index = bisect.bisect_left([b["timestamp"] for b in bars], anchor_ts)
    grouped = {}
    for index, bar in enumerate(bars):
        date = dt.datetime.fromtimestamp(bar["timestamp"] / 1000, dt.timezone.utc)
        if unit == "W":
            # Fixed Monday origin keeps multi-week boundaries stable as history grows.
            key = (date.date() - dt.date(1970, 1, 5)).days // (size * 7)
        elif unit == "M":
            key = ((date.year - 1970) * 12 + date.month - 1) // size
        else:
            key = (index - anchor_index) // size
        if key not in grouped:
            grouped[key] = dict(bar, count=1, endTimestamp=bar["timestamp"])
        else:
            out = grouped[key]
            out.update(high=max(out["high"], bar["high"]), low=min(out["low"], bar["low"]),
                       close=bar["close"], volume=out["volume"] + bar["volume"],
                       count=out["count"] + 1, endTimestamp=bar["timestamp"])
    return list(grouped.values())
