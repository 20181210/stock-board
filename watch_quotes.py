"""Small quote snapshots for the watchlist, independent of chart aggregation."""
import datetime as dt
import json
import math
import re
import time
from functools import lru_cache

from cn_catalog import canonical
from market import fetch


def snapshot(price, previous, as_of, source):
    price, previous = float(price), float(previous)
    if not all(math.isfinite(v) and v > 0 for v in (price, previous)):
        raise ValueError("invalid quote")
    if not re.match(r"^\d{4}-\d{2}-\d{2}", as_of):
        raise ValueError("missing quote date")
    return dict(price=price, pct=(price / previous - 1) * 100, asOf=as_of, source=source)


def feed_code(market, symbol):
    if market == "cn" and re.fullmatch(r"(?:(?:SH|SZ|BJ))?\d{6}", symbol):
        return canonical(symbol)
    if market == "us" and re.fullmatch(r"\.?[A-Z][A-Z0-9.\-]{0,19}", symbol):
        symbol = re.sub(r"\.(OQ|N|A)$", "", symbol)
        return "us" + {"SPX": ".INX", ".SPX": ".INX"}.get(symbol, symbol)
    if market == "fx" and re.fullmatch(r"[A-Z]{6}", symbol):
        return "hf_XAU" if symbol == "XAUUSD" else "fx_s" + symbol.lower()
    if market == "crypto" and re.fullmatch(r"[A-Z0-9]{5,22}", symbol):
        return symbol
    raise ValueError("标的代码无效")


@lru_cache(maxsize=256)
def _short_quotes(market, codes, bucket):
    result = {}
    if market == "crypto":
        code, = codes
        rows = json.loads(fetch("https://data-api.binance.vision/api/v3/klines?interval=1d&limit=2&symbol=" + code))
        if isinstance(rows, list) and len(rows) == 2:
            date = dt.datetime.fromtimestamp(rows[-1][0]/1000, dt.timezone.utc).date().isoformat()
            result[code] = snapshot(rows[-1][4], rows[-2][4], date, "币安 · UTC 日线")
        return result
    fx = market == "fx"
    url = "https://hq.sinajs.cn/list=" if fx else "https://qt.gtimg.cn/q="
    pattern = r'(?:var hq_str_|v_)([A-Za-z0-9_.-]+)="([^"]*)";'
    for code, value in re.findall(pattern, fetch(url + ",".join(codes))):
        if code not in codes:
            continue
        fields = value.split("," if fx else "~")
        try:
            if code == "hf_XAU":
                q = snapshot(fields[0], fields[7], fields[12] + " " + fields[6], "新浪现货黄金")
            elif fx:
                price = float(fields[8])
                q = snapshot(price, price - float(fields[11]), fields[-1] + " " + fields[0], "新浪外汇")
            else:
                stamp = fields[30]
                if market == "cn":
                    stamp = dt.datetime.strptime(stamp[:14], "%Y%m%d%H%M%S").isoformat(" ")
                q = snapshot(fields[3], fields[4], stamp, "腾讯行情")
            result[code] = q
        except (IndexError, ValueError, OverflowError):
            continue
    return result


def quotes(market, symbols):
    if market not in ("us", "cn", "fx", "crypto") or not 1 <= len(symbols) <= (1 if market == "crypto" else 40):
        raise ValueError("报价请求范围无效")
    codes = {}
    for symbol in symbols:
        try:
            codes[symbol] = feed_code(market, symbol)
        except ValueError:
            continue
    if not codes:
        return {}
    batch = _short_quotes(market, tuple(sorted(set(codes.values()))), int(time.time() // 30))
    return {s: batch[code] for s, code in codes.items() if code in batch}
